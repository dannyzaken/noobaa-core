/* Copyright (C) 2016 NooBaa */
'use strict';

/** @typedef {typeof import('./nb')} nb */

const fs = require('fs');
const util = require('util');
const crypto = require('crypto');
const assert = require('assert');
const _ = require('lodash');

const P = require('../util/promise');
const dbg = require('../util/debug_module')(__filename);
const config = require('../../config');
const MDStore = require('../server/object_services/md_store').MDStore;
const LRUCache = require('../util/lru_cache');
const s3_utils = require('../endpoint/s3/s3_utils');
const db_client = require('../util/db_client');
const nb_native = require('../util/nb_native');
const semaphore = require('../util/semaphore');
const KeysSemaphore = require('../util/keys_semaphore');
const block_store_client = require('../agent/block_store_services/block_store_client').instance();
const system_store = require('../server/system_services/system_store').get_instance();

const { ChunkAPI } = require('./map_api_types');
const { RpcError, RPC_BUFFERS } = require('../rpc');
const { RPC_BUFFERS_IOV } = require('../rpc/rpc_buffers');
const block_read_buffer_pool = require('../util/block_read_buffer_pool');
const decode_output_pool = require('../util/decode_output_pool');
const FrameStream = require('../util/frame_stream');

// PERF PROTOTYPE (RHSTOR-9608): read lazily, so tests can flip the switch.
const n2n_onread_pool = () => config.N2N_ONREAD_POOL === true;
const read_skip_digests = () => config.IO_READ_SKIP_DIGESTS === true;

// PERF PROTOTYPE (RHSTOR-9608): one startup line per endpoint process with the
// effective read-path switches, whenever any of them is not stock, so a tester can
// check with `oc logs ... | grep IO_SWITCHES` that the env vars took effect.
if (config.GC_STATS || config.RPC_IOV_BUFFERS || config.N2N_ONREAD_POOL || config.N2N_TCP_TLS === false ||
    config.DECODE_OUTPUT_POOL || config.IO_DECODE_OUTPUT_WRITER || config.IO_CHUNK_READ_CACHE_BYPASS ||
    config.IO_POOL_POISON || config.BLOCK_STORE_FS_DELEGATE_READ || config.BLOCK_READ_BUFFER_POOL ||
    config.IO_READ_SKIP_DIGESTS || config.IO_READ_BLOCK_TEST_MODE) {
    dbg.log0('IO_SWITCHES', JSON.stringify({
        // N2N_TCP_TLS and N2N_ONREAD_POOL act only on the ICE transport; on WSS they are
        // logged as null so the line shows what is really in effect
        ice: config.ROLLBACK_N2N_TO_ICE,
        tls: config.ROLLBACK_N2N_TO_ICE ? config.N2N_TCP_TLS : null,
        onread: config.ROLLBACK_N2N_TO_ICE ? (config.N2N_ONREAD_POOL && !config.N2N_TCP_TLS) : null,
        iov: config.RPC_IOV_BUFFERS,
        writer: config.IO_DECODE_OUTPUT_WRITER || config.DECODE_OUTPUT_POOL,
        decpool: config.DECODE_OUTPUT_POOL,
        cache_bypass: config.IO_CHUNK_READ_CACHE_BYPASS || config.DECODE_OUTPUT_POOL,
        fs_delegate: config.BLOCK_STORE_FS_DELEGATE_READ && Boolean(config.BLOCK_STORE_FS_DELEGATE_ROOT),
        fs_delegate_root: config.BLOCK_STORE_FS_DELEGATE_ROOT || undefined,
        fs_delegate_verify_digest: config.BLOCK_STORE_FS_DELEGATE_VERIFY_DIGEST,
        read_pool: config.BLOCK_READ_BUFFER_POOL,
        poison: config.IO_POOL_POISON,
        gc_stats: config.GC_STATS,
        skip_digests: config.IO_READ_SKIP_DIGESTS,
        test_mode: config.IO_READ_BLOCK_TEST_MODE || undefined,
    }));
}

// PERF PROTOTYPE (RHSTOR-9608, GC_STATS): count V8 major GCs and their time per 30 s.
// The buffer pools in this branch exist to cut fresh external (off-heap) Buffer
// allocations; those drive major GCs, whose marking runs on the V8 worker threads.
// So majors / major_ms and `external` are the mechanism metrics to watch next to
// CPU per MiB. The read and decode pools log their own counters.
if (config.GC_STATS) {
    const { PerformanceObserver, constants } = require('perf_hooks');
    let majors = 0;
    let major_ms = 0;
    new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
            const detail = /** @type {any} */ (entry).detail;
            if (detail && detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR) {
                majors += 1;
                major_ms += entry.duration;
            }
        }
    }).observe({ entryTypes: ['gc'] });
    setInterval(() => {
        const { external, arrayBuffers, rss, heapUsed } = process.memoryUsage();
        dbg.log0('GC_STATS 30s:', JSON.stringify({
            majors, major_ms, external, arrayBuffers, rss, heapUsed,
            receive: FrameStream.pool.stats,
        }));
        majors = 0;
        major_ms = 0;
    }, 30_000).unref();
}

// semphores global to the client
const block_write_sem_global = new semaphore.Semaphore(config.IO_WRITE_CONCURRENCY_GLOBAL);
const block_replicate_sem_global = new semaphore.Semaphore(config.IO_REPLICATE_CONCURRENCY_GLOBAL);
const block_read_sem_global = new semaphore.Semaphore(config.IO_READ_CONCURRENCY_GLOBAL);

// semphores specific to an agent
const block_write_sem_agent = new KeysSemaphore(config.IO_WRITE_CONCURRENCY_AGENT);
const block_write_sem_agent_cloud = new KeysSemaphore(config.IO_WRITE_CONCURRENCY_AGENT_CLOUD);
const block_replicate_sem_agent = new KeysSemaphore(config.IO_REPLICATE_CONCURRENCY_AGENT);
const block_read_sem_agent = new KeysSemaphore(config.IO_READ_CONCURRENCY_AGENT);

const chunk_read_cache = new LRUCache({
    name: 'ChunkReadCache',
    max_usage: config.IO_CHUNK_READ_CACHE_SIZE,

    /**
     * @param {Buffer} data
     * @returns {number}
     */
    item_usage(data) {
        return (data && data.length) || 1024;
    },

    /**
     * @param {{ key: string, load_chunk: () => Promise<Buffer> }} params
     * @returns {string}
     */
    make_key({ key }) {
        return key;
    },

    /**
     * @param {{ key: string, load_chunk: () => Promise<Buffer> }} params
     * @returns {Promise<Buffer>}
     */
    async load({ load_chunk }) {
        return load_chunk();
    },
});

/////////////////////////////////////////////////////////////////////////////////
// PERF PROTOTYPE (RHSTOR-9608): config.IO_READ_BLOCK_TEST_MODE, test-only modes //
// that bypass the agent RPC in MapClient.read_block                           //
/////////////////////////////////////////////////////////////////////////////////

const test_stats = { calls: 0, rpc_reads: 0, local_reads: 0, bytes: 0, errors: 0 };
let test_stats_timer;
/** @type {LRUCache} */
let test_memo_cache;
/** @type {Array<import('../agent/block_store_services/block_store_fs').BlockStoreFs>} */
let test_local_stores;
/** @type {Map<string, Promise<import('../agent/block_store_services/block_store_fs').BlockStoreFs>>} */
const test_local_store_by_node = new Map();

/**
 * Returns the same reply shape as the block_store.read_block RPC:
 * { block_md, [RPC_BUFFERS]: { data } }, so the rest of read_block does not change.
 * It runs inside the caller's semaphores (read_block surrounds it), so the in-flight
 * limits are the same as on the RPC path and only the transport differs.
 * @param {nb.Block} block
 * @param {nb.BlockMD} block_md
 * @param {() => Promise<any>} rpc_read
 * @param {boolean} [skip_digest] IO_READ_SKIP_DIGESTS: 'local' passes it to BlockStoreFs
 */
async function read_block_test_mode(block, block_md, rpc_read, skip_digest = false) {
    const mode = config.IO_READ_BLOCK_TEST_MODE;
    test_stats.calls += 1;
    if (!test_stats_timer && config.IO_READ_BLOCK_TEST_LOG_INTERVAL > 0) {
        test_stats_timer = setInterval(
            () => dbg.log0('IO_READ_BLOCK_TEST_MODE', mode, test_stats),
            config.IO_READ_BLOCK_TEST_LOG_INTERVAL
        );
        test_stats_timer.unref();
    }
    try {
        let res;
        if (mode === 'memo') {
            res = await read_block_test_memo(block_md, rpc_read);
        } else if (mode === 'local') {
            res = await read_block_test_local(block, block_md, skip_digest);
        } else {
            throw new Error(`IO_READ_BLOCK_TEST_MODE: unknown mode ${mode}`);
        }
        test_stats.bytes += reply_data_length(res);
        return res;
    } catch (err) {
        test_stats.errors += 1;
        throw err;
    }
}

/**
 * Byte length of a read_block reply's data, without touching the lazy `data` getter
 * that RPC_IOV_BUFFERS installs (reading it would join the slices into a second copy).
 * @param {any} res
 * @returns {number}
 */
function reply_data_length(res) {
    const buffers = res[RPC_BUFFERS];
    const iov = buffers[RPC_BUFFERS_IOV] && buffers[RPC_BUFFERS_IOV].data;
    if (iov) return iov.reduce((sum, b) => sum + b.length, 0);
    return buffers.data.length;
}

/**
 * The first read of a block goes over RPC; later reads of the same block id return the
 * same reply object from memory.
 *
 * Sharing the reply buffer between reads is safe only while nothing writes into it or
 * returns it to a pool:
 * - For replicated chunks the native decoder decrypts and uncompresses into new
 *   buffers and does not modify its input. Erasure-code recovery (cm256) does write
 *   into its input buffers, so this mode is valid only for non-EC tiers.
 * - N2N_ONREAD_POOL and BLOCK_READ_BUFFER_POOL return the block's input buffer to their
 *   pool after every decode; the memo would then hand out memory that the next read
 *   overwrites. Both combinations are refused.
 * @param {nb.BlockMD} block_md
 * @param {() => Promise<any>} rpc_read
 */
async function read_block_test_memo(block_md, rpc_read) {
    if (n2n_onread_pool() || config.BLOCK_READ_BUFFER_POOL === true) {
        throw new Error('IO_READ_BLOCK_TEST_MODE=memo cannot be used with N2N_ONREAD_POOL or BLOCK_READ_BUFFER_POOL');
    }
    if (!test_memo_cache) {
        test_memo_cache = new LRUCache({
            name: 'ReadBlockTestMemo',
            max_usage: config.IO_READ_BLOCK_TEST_MEMO_SIZE,
            make_key: params => params.id,
            item_usage: reply_data_length,
            load: async params => {
                test_stats.rpc_reads += 1;
                return params.rpc_read();
            },
        });
    }
    return test_memo_cache.get_with_cache({ id: String(block_md.id), rpc_read });
}

/**
 * Reads the block in-process with the agent's own BlockStoreFs code (agent block cache
 * and verification included), from agent storage mounted into the endpoint pod.
 * The agent block cache hands the same buffer to repeated reads, so like 'memo' this
 * is valid only for non-EC tiers (see read_block_test_memo).
 * @param {nb.Block} block
 * @param {nb.BlockMD} block_md
 */
async function read_block_test_local(block, block_md, skip_digest = false) {
    const node_id = String(block.node_id);
    let store_promise = test_local_store_by_node.get(node_id);
    if (!store_promise) {
        store_promise = find_test_local_store(node_id, block_md);
        test_local_store_by_node.set(node_id, store_promise);
        store_promise.catch(() => test_local_store_by_node.delete(node_id));
    }
    const store = await store_promise;
    test_stats.local_reads += 1;
    return store.read_block({ rpc_params: skip_digest ? { block_md, skip_digest } : { block_md } });
}

/**
 * Maps a node to the mounted storage root that holds its block files: the first root
 * that has this block's file wins, and the result is cached per node id. A failed
 * lookup is not cached, so it is retried on the next read.
 * @param {string} node_id
 * @param {nb.BlockMD} block_md
 */
async function find_test_local_store(node_id, block_md) {
    if (!test_local_stores) {
        const { BlockStoreFs } = require('../agent/block_store_services/block_store_fs');
        test_local_stores = config.IO_READ_BLOCK_TEST_LOCAL_ROOTS.split(',')
            .map(root_path => root_path.trim())
            .filter(Boolean)
            .map(root_path => new BlockStoreFs({ node_name: `test-local:${root_path}`, root_path }));
    }
    for (const store of test_local_stores) {
        try {
            await fs.promises.stat(store._get_block_data_path(block_md.id));
            dbg.log0('IO_READ_BLOCK_TEST_MODE local: node', node_id, '-> root', store.root_path);
            return store;
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
        }
    }
    throw new Error(`IO_READ_BLOCK_TEST_MODE local: block ${block_md.id} of node ${node_id} ` +
        `not found under IO_READ_BLOCK_TEST_LOCAL_ROOTS=${config.IO_READ_BLOCK_TEST_LOCAL_ROOTS}`);
}


/**
 * @param {nb.Chunk[]} res_chunks
 * @param {nb.Chunk[]} chunks
 */
function map_frag_data(res_chunks, chunks) {
    for (let i = 0; i < res_chunks.length; ++i) {
        const res_chunk = res_chunks[i];
        const chunk = chunks[i];
        for (const res_frag of res_chunk.frags) {
            const frag = chunk.frag_by_index[res_frag.frag_index];
            // get the buffer from the input chunks
            res_frag.data = frag.data;
        }
    }
}

class MapClient {

    /**
     * @param {Object} props
     * @param {nb.Chunk[]} [props.chunks]
     * @param {Partial<nb.ObjectInfo>} [props.object_md]
     * @param {number} [props.read_start]
     * @param {number} [props.read_end]
     * @param {nb.ChunkInfo[]} [props.prefetched_chunks]
     * @param {nb.LocationInfo} [props.location_info]
     * @param {nb.Tier} [props.move_to_tier]
     * @param {boolean} [props.check_dups]
     * @param {boolean} [props.skip_put_mapping]
     * @param {boolean} [props.verification_mode]
     * @param {boolean} [props.allow_decode_output_pool] PERF PROTOTYPE: only the S3 GET path with the releasing writer
     * @param {Object} props.rpc_client
     * @param {string} [props.desc]
     * @param {nb.Tier[]} [props.current_tiers]
     * @param { (block_md: nb.BlockMD, action: 'write'|'replicate'|'read', err: Error) => Promise<void> } props.report_error
     */
    constructor(props) {
        this.chunks = props.chunks;
        this.object_md = props.object_md;
        this.read_start = props.read_start;
        this.read_end = props.read_end;
        this.prefetched_chunks = props.prefetched_chunks;
        this.location_info = props.location_info;
        this.move_to_tier = props.move_to_tier;
        this.check_dups = Boolean(props.check_dups);
        this.skip_put_mapping = Boolean(props.skip_put_mapping);
        this.rpc_client = props.rpc_client;
        this.desc = props.desc;
        this.report_error = props.report_error;
        this.had_errors = false;
        this.current_tiers = props.current_tiers;
        this.verification_mode = props.verification_mode || false;
        // PERF PROTOTYPE (RHSTOR-9608): decode into pooled buffers. Only set by
        // object_io for a reader whose consumer releases after the HTTP write.
        this.allow_decode_output_pool = Boolean(props.allow_decode_output_pool) &&
            config.DECODE_OUTPUT_POOL === true && !this.verification_mode;
        Object.seal(this);
    }

    async run() {
        await system_store.refresh();
        const chunks = await this.get_mapping();
        this.chunks = chunks;
        await this.process_mapping();
        await this.move_blocks_to_storage_class();
        // Deferred simple upload: caller persists mappings (complete_object_upload or staged put_mapping).
        if (!this.skip_put_mapping) {
            await this.put_mapping();
        }
    }

    /**
     * object_server.put_mapping will handle:
     * - allocations
     * - make_room_in_tier
     * @param {nb.Chunk[]} chunks
     * @returns {Promise<nb.Chunk[]>}
     */
    async get_mapping(chunks = this.chunks) {

        const res = await this.rpc_client.object.get_mapping({
            chunks: chunks.map(chunk => chunk.to_api()),
            location_info: this.location_info,
            move_to_tier: this.move_to_tier && this.move_to_tier._id,
            check_dups: this.check_dups,
        });
        /** @type {nb.Chunk[]} */
        const res_chunks = res.chunks.map(chunk_info => new ChunkAPI(chunk_info, system_store));
        map_frag_data(res_chunks, chunks);
        return res_chunks;
    }

    /**
     * object_server.put_mapping will handle:
     * - deletions
     * - update_db
     */
    async put_mapping() {
        // TODO should we filter out chunk.had_errors from put mapping?
        await this.rpc_client.object.put_mapping({
            chunks: this.chunks.filter(chunk => !chunk.had_errors).map(chunk => chunk.to_api()),
            move_to_tier: this.move_to_tier && this.move_to_tier._id,
        });
    }

    /**
     * @returns {Promise<void>}
     */
    async process_mapping() {
        /** @type {nb.Chunk[]} */
        const chunks = await P.map(this.chunks, async chunk => {
            try {
                return await this.process_chunk(chunk);
            } catch (err) {
                chunk.had_errors = true;
                this.had_errors = true;
                dbg.warn('MapClient.process_mapping: chunk ERROR',
                    err.stack || err, 'chunk', chunk,
                    err.chunks ? 'err.chunks ' + util.inspect(err.chunks) : '',
                );
                return chunk;
            }
        });
        this.chunks = chunks;
    }

    /**
     * @param {nb.Chunk} chunk 
     * @returns {Promise<nb.Chunk>}
     */
    async process_chunk(chunk) {
        dbg.log1('MapClient.process_chunk:', chunk);

        if (chunk.dup_chunk_id) return chunk;

        if (chunk.is_building_frags) {
            await this.read_chunk(chunk);
            await this.encode_chunk(chunk);
        }

        const call_process_frag = frag => this.process_frag(chunk, frag);
        const start_time = Date.now();
        let done = false;
        while (!done) {
            try {
                await P.map(chunk.frags, call_process_frag);
                done = true;
            } catch (err) {
                if (chunk.had_errors) throw err;
                if (Date.now() - start_time > config.IO_WRITE_PART_ATTEMPTS_EXHAUSTED) {
                    dbg.error('UPLOAD:', 'write part attempts exhausted', err);
                    throw err;
                }
                dbg.warn('UPLOAD:', 'write part reallocate on ERROR', err);
                const [chunk_map] = await this.get_mapping([chunk]);
                chunk = chunk_map;
                if (chunk.dup_chunk_id) return chunk;
            }
        }
        return chunk;
    }

    /**
     * @param {nb.Chunk} chunk 
     * @param {nb.Frag} frag 
     */
    async process_frag(chunk, frag) {
        if (!frag.allocations || !frag.allocations.length) return;

        // upload case / fragment rebuild case
        if (frag.data) {
            const first_alloc = frag.allocations[0];
            const rest_allocs = frag.allocations.slice(1);
            this.add_mapping_info_to_block_md(chunk, frag, first_alloc.block_md);
            await this.retry_write_block(first_alloc.block_md, frag.data);
            await P.map(rest_allocs, alloc => this.retry_replicate_blocks(alloc.block_md, first_alloc.block_md));
            return;
        }

        const accessible_blocks = frag.blocks.filter(block => block.is_accessible);
        if (accessible_blocks && accessible_blocks.length) {
            let next_source = Math.floor(Math.random() * accessible_blocks.length);
            await P.map(frag.allocations, async alloc => {
                const source_block = accessible_blocks[next_source];
                next_source = (next_source + 1) % accessible_blocks.length;
                return this.retry_replicate_blocks(alloc.block_md, source_block.to_block_md());
            });
            return;
        }

        // we already know that this chunk cannot be read here
        // because we already handled missing frags 
        // and now we still have a frag without data source.
        // so we mark the chunk.had_errors to break from the process_frag loop.
        chunk.had_errors = true;
        this.had_errors = true;
        throw new Error(`No data source for frag ${frag._id}`);
    }

    /**
     * We add mapping info to block_md before sending to block_store
     * in order to provide recovery info in case the database is not available.
     * @param {nb.Chunk} chunk 
     * @param {nb.Frag} frag 
     * @param {nb.BlockMD} block_md 
     */
    add_mapping_info_to_block_md(chunk, frag, block_md) {
        if (!config.BLOCK_STORE_FS_MAPPING_INFO_ENABLED) return;
        const part = chunk.parts[0];
        block_md.mapping_info = {
            obj_id: this.object_md.obj_id,
            multipart_id: part.multipart_id?.toHexString(),
            part_id: part._id?.toHexString(),
            chunk_id: chunk._id?.toHexString(),
            frag_id: frag._id?.toHexString(),
            bucket: this.object_md.bucket,
            key: this.object_md.key,
            part_start: part.start,
            part_end: part.end,
            part_seq: part.seq,
            data_index: frag.data_index,
            parity_index: frag.parity_index,
            lrc_index: frag.lrc_index,
        };
    }

    /**
     * retry the write operation
     * once retry exhaust we report and throw an error
     * @param {nb.BlockMD} block_md
     * @param {Buffer} buffer
     */
    async retry_write_block(block_md, buffer) {
        let done = false;
        let retries = 0;
        while (!done) {
            try {
                await this.write_block(block_md, buffer);
                done = true;
            } catch (err) {
                await this.report_error(block_md, 'write', err);
                if (err.rpc_code === 'NO_BLOCK_STORE_SPACE') throw err;
                retries += 1;
                if (retries > config.IO_WRITE_BLOCK_RETRIES) throw err;
                await P.delay(config.IO_WRITE_RETRY_DELAY_MS);
            }
        }
    }

    /**
     * retry the replicate operations
     * once any retry exhaust we report and throw an error
     * @param {nb.BlockMD} block_md
     * @param {nb.BlockMD} source_block_md
     */
    async retry_replicate_blocks(block_md, source_block_md) {
        let done = false;
        let retries = 0;
        while (!done) {
            try {
                await this.replicate_block(block_md, source_block_md);
                done = true;
            } catch (err) {
                await this.report_error(block_md, 'replicate', err);
                if (err.rpc_code === 'NO_BLOCK_STORE_SPACE') throw err;
                retries += 1;
                if (retries > config.IO_REPLICATE_BLOCK_RETRIES) throw err;
                await P.delay(config.IO_REPLICATE_RETRY_DELAY_MS);
            }
        }
    }

    /**
     * write a block to the storage node
     * limit writes per agent + global IO semaphore to limit concurrency
     * @param {nb.BlockMD} block_md
     * @param {Buffer} buffer
     */
    async write_block(block_md, buffer) {
        const write_sem_agent = block_md.node_type === 'BLOCK_STORE_FS' ? block_write_sem_agent : block_write_sem_agent_cloud;
        await write_sem_agent.surround_key(String(block_md.node), async () =>
            block_write_sem_global.surround(async () => {
                dbg.log1('UPLOAD:', this.desc, 'write block',
                    'buffer', buffer.length,
                    'to', block_md.id, 'node', block_md.node, block_md.address);

                this._error_injection_on_write();

                return block_store_client.write_block(this.rpc_client, {
                    block_md,
                    [RPC_BUFFERS]: { data: buffer },
                }, {
                    address: block_md.address,
                    timeout: config.IO_WRITE_BLOCK_TIMEOUT,
                    auth_token: null // ignore the client options when talking to agents
                });
            }));
    }

    /**
     * write a block to the storage node
     * limit replicates per agent + Global IO semaphore to limit concurrency
     * @param {nb.BlockMD} block_md
     * @param {nb.BlockMD} source_block_md
     */
    async replicate_block(block_md, source_block_md) {
        await block_replicate_sem_agent.surround_key(String(block_md.node), async () =>
            block_replicate_sem_global.surround(async () => {
                dbg.log1('UPLOAD:', this.desc, 'replicate block',
                    'from', source_block_md.id, 'node', source_block_md.node, source_block_md.address,
                    'to', block_md.id, 'node', block_md.node, block_md.address);

                this._error_injection_on_write();

                return this.rpc_client.block_store.replicate_block({
                    target: block_md,
                    source: source_block_md,
                }, {
                    address: block_md.address,
                    timeout: config.IO_REPLICATE_BLOCK_TIMEOUT,
                });
            }));
    }

    async run_read_object() {
        this.chunks = await this.read_object_mapping();
        await this.read_chunks();
    }

    /**
     * @returns {Promise<nb.Chunk[]>}
     */
    async read_object_mapping() {
        const res = await this.rpc_client.object.read_object_mapping({
            obj_id: this.object_md.obj_id,
            bucket: this.object_md.bucket,
            key: this.object_md.key,
            size: this.object_md.size,
            start: this.read_start,
            end: this.read_end,
            location_info: this.location_info,
            prefetched_chunks: this.prefetched_chunks,
        });
        return res.chunks.map(chunk_info => {
            // TODO: Maybe move this to map_reader?
            if (this.object_md.encryption && this.object_md.encryption.key_b64) {
                chunk_info.cipher_key_b64 = this.object_md.encryption.key_b64;
            }
            return new ChunkAPI(chunk_info, system_store);
        });
    }
    /**
     * @returns {Promise<void>}
     */
    async read_chunks() {
        await P.map(this.chunks, async chunk => {
            try {
                return await this.read_chunk(chunk);
            } catch (err) {
                chunk.had_errors = true;
                this.had_errors = true;
                dbg.warn('MapClient.read_chunks: chunk ERROR',
                    err.stack || err, 'chunk', chunk,
                    err.chunks ? 'err.chunks ' + util.inspect(err.chunks) : '',
                );
            }
        });
    }

    /**
     * @param {nb.Chunk} chunk
     */
    async read_chunk(chunk) {
        // PERF PROTOTYPE: pooled decode output must not be pinned by the LRU
        // (the writer releases it), so pooled reads skip the cache.
        if (this.verification_mode || this.allow_decode_output_pool || config.IO_CHUNK_READ_CACHE_BYPASS) {
            await this.read_chunk_data(chunk);
        } else {
            const cached_data = await chunk_read_cache.get_with_cache({
                key: chunk._id.toHexString(),
                load_chunk: async () => {
                    await this.read_chunk_data(chunk);
                    return chunk.data;
                },
            });
            if (!chunk.data) chunk.data = cached_data;
        }
    }

    async read_chunk_data(chunk) {
        const all_frags = chunk.frags;
        try {
            await this._read_chunk_data(chunk, all_frags);
        } finally {
            // PERF PROTOTYPE (RHSTOR-9608, N2N_ONREAD_POOL): frag buffers that the N2N socket
            // received straight into pooled memory go back to the receive pool here, once the
            // decode (and any retry) is done with them. Unlike the block read buffer pool, this is
            // safe on error paths too: a frame buffer is complete before it is handed to the RPC
            // layer, and the socket never writes into it again, so no read can still be in flight.
            // Verification mode compares buffers after decode, so it keeps them.
            if (n2n_onread_pool() && !this.verification_mode) release_frag_input_buffers(all_frags);
        }
    }

    async _read_chunk_data(chunk, all_frags) {
        const data_frags = all_frags.filter(frag => frag.data_index >= 0);

        // start by reading from the data fragments of the chunk
        // because this is most effective and does not require decoding
        await Promise.all(data_frags.map(frag => this.read_frag(frag, chunk)));
        try {
            await this.decode_chunk(chunk);
            if (!this.verification_mode) release_frag_buffers(data_frags);
        } catch (err) {
            // verification mode will error if data fragments cannot be decoded
            if (this.verification_mode) throw err;
            if (data_frags.length === all_frags.length) throw err;
            dbg.warn('READ _read_part: failed to read data frags, trying all frags',
                err.stack || err,
                'err.chunks', util.inspect(err.chunks, true, null, true)
            );

            await Promise.all(all_frags.map(frag => this.read_frag(frag, chunk)));
            await this.decode_chunk(chunk);
            release_frag_buffers(all_frags);
        }

        // verification mode will also read the parity frags and decode it
        // by adding the minimum number of data fragments needed
        if (this.verification_mode) {
            const saved_data = chunk.data;
            chunk.data = undefined;
            for (const frag of data_frags) frag.data = undefined;
            const parity_frags = all_frags.filter(frag => frag.parity_index >= 0);
            const verify_frags = parity_frags.concat(data_frags.slice(0, data_frags.length - parity_frags.length));
            await Promise.all(verify_frags.map(frag => this.read_frag(frag, chunk)));
            await this.decode_chunk(chunk);
            assert(chunk.data.equals(saved_data));
        }
    }

    async decode_chunk(chunk) {
        // PERF PROTOTYPE (RHSTOR-9608): lend a pooled output buffer to the native
        // decoder. Native keeps its own reference to it during the async work.
        const pool = this.allow_decode_output_pool && decode_output_pool.can_use(chunk) ?
            decode_output_pool.get_pool() : null;
        const out = pool ? pool.get(chunk.size) : undefined;
        if (out) /** @type {any} */ (chunk).decode_output = out;
        // PERF PROTOTYPE (RHSTOR-9608, IO_READ_SKIP_DIGESTS): the native decoder skips the
        // chunk and frag digests. Never in verification mode, which exists to check them.
        const skip_digests = read_skip_digests() && !this.verification_mode;
        if (skip_digests) /** @type {any} */ (chunk).skip_digests = true;
        try {
            await new Promise((resolve, reject) =>
                nb_native().chunk_coder('dec', chunk, err => (err ? reject(err) : resolve()))
            );
        } catch (err) {
            // the native callback ran, so native no longer touches `out`
            if (out) {
                decode_output_pool.stats.fallbacks += 1;
                pool.release(out);
            }
            throw err;
        } finally {
            if (out) delete /** @type {any} */ (chunk).decode_output;
            if (skip_digests) delete /** @type {any} */ (chunk).skip_digests;
        }
        if (out) {
            if (chunk.data === out) {
                decode_output_pool.stats.decodes += 1;
            } else {
                // native used its own buffer (old addon or unsupported shape)
                decode_output_pool.stats.fallbacks += 1;
                pool.release(out);
            }
        }
    }

    async encode_chunk(chunk) {
        await new Promise((resolve, reject) =>
            nb_native().chunk_coder('enc', chunk, err => (err ? reject(err) : resolve()))
        );
    }

    /**
     * @param {nb.Frag} frag 
     * @param {nb.Chunk} chunk
     * @returns {Promise<void>}
     */
    async read_frag(frag, chunk) {

        if (frag.data) return;
        if (!frag.blocks) return;

        // verification mode reads all the blocks instead of just one
        if (this.verification_mode) {
            const block_md0 = frag.blocks[0].to_block_md();
            try {
                const buffers = await P.map(frag.blocks, block => this.read_block(block));
                frag.data = buffers[0];
                for (let i = 1; i < buffers.length; ++i) {
                    const buffer = buffers[i];
                    if (block_md0.digest_type !== chunk.chunk_coder_config.frag_digest_type ||
                        block_md0.digest_b64 !== frag.digest_b64) {
                        throw new Error('READ _read_frag: (verification_mode) inconsistent replica digests');
                    }
                    assert(buffer.equals(frag.data), 'READ _read_frag: (verification_mode) inconsistent data');
                }
            } catch (err) {
                await this.report_error(block_md0, 'read', err);
            }
        } else {
            for (const block of frag.blocks) {
                try {
                    frag.data = await this.read_block(block);
                    return;
                } catch (err) {
                    await this.report_error(block.to_block_md(), 'read', err);
                }
            }
        }
    }

    /**
     * @param {nb.Block} block
     * @returns {Promise<Buffer>}
     */
    async read_block(block) {
        // use semaphore to surround the IO
        return block_read_sem_agent.surround_key(block.node_id.toHexString(), async () =>
            block_read_sem_global.surround(async () => {
                const block_md = block.to_block_md();
                dbg.log1('read_block:', block._id, 'from', block.address);

                if (!block.address) throw new Error('No block address for node ' + block.node);
                this._error_injection_on_read();

                const rpc_read = () => block_store_client.read_block(this.rpc_client, {
                    block_md,
                    // PERF PROTOTYPE (RHSTOR-9608, IO_READ_SKIP_DIGESTS): the agent skips the block data digest
                    ...(read_skip_digests() && !this.verification_mode ? { skip_digest: true } : undefined),
                }, {
                    address: block.address,
                    timeout: config.IO_READ_BLOCK_TIMEOUT,
                    auth_token: null // ignore the client options when talking to agents
                });
                // PERF PROTOTYPE (RHSTOR-9608): IO_READ_BLOCK_TEST_MODE replaces the transport only
                const res = config.IO_READ_BLOCK_TEST_MODE ?
                    await read_block_test_mode(block, block_md, rpc_read,
                        read_skip_digests() && !this.verification_mode) :
                    await rpc_read();

                // PERF PROTOTYPE (RHSTOR-9608, RPC_IOV_BUFFERS): return the received slices
                // as is. The native decoder takes frag.data as a Buffer or a list of Buffers,
                // so the 4 MiB join is skipped (ICE transport; on WSS there is one slice). Verification mode hashes and compares whole
                // buffers below, so it keeps the joined Buffer. Replies that did not come over
                // RPC (CephFS delegate, cloud stores) have no slices and take the stock path.
                const iov = !this.verification_mode && res[RPC_BUFFERS][RPC_BUFFERS_IOV];
                if (iov && iov.data) return iov.data;

                /** @type {Buffer} */
                const data = res[RPC_BUFFERS].data;

                // verification mode checks here the block digest.
                // this detects tampering which the agent did not report which means the agent is hacked.
                // we don't do this in normal mode because our native decoding checks it,
                // however the native code does not return a TAMPERING error that the system understands.
                // TODO GUY OPTIMIZE translate tampering errors from native decode (also for normal mode)
                if (this.verification_mode) {
                    const digest_b64 = crypto.createHash(block_md.digest_type).update(data).digest('base64');
                    if (digest_b64 !== block_md.digest_b64) {
                        throw new RpcError('TAMPERING', 'Block digest varification failed ' + block_md.id);
                    }
                }

                return data;
            }));
    }

    async move_blocks_to_storage_class() {
        // Block movement is not done if move_to_tier was not requested or if insufficient
        // previous tier information is provided.
        dbg.log1('MapClient.move_blocks_to_storage_class',
            'chunks.length', this.chunks.length,
            'move_to_tier', this.move_to_tier?.name, this.move_to_tier?.storage_class,
            'current_tiers.length', this.current_tiers?.length,
        );
        if (!this.move_to_tier || !this.current_tiers || this.current_tiers?.length === 0) return;
        if (this.current_tiers.length !== this.chunks.length) {
            throw new Error('current_tiers length does not match chunks length');
        }

        const blocks = [];
        const parts = [];

        const target_storage_class = s3_utils.parse_storage_class(this.move_to_tier.storage_class);
        const target_attached_pools = this.move_to_tier.mirrors.map(mirror => mirror.spread_pools.map(pool => String(pool._id))).flat();

        for (const [idx, chunk] of this.chunks.entries()) {
            const current_tier = this.current_tiers[idx];
            const current_storage_class = s3_utils.parse_storage_class(current_tier.storage_class);
            const is_same_class = current_storage_class === target_storage_class;

            // skip if the same class and no change is needed
            if (is_same_class) continue;

            // we need to update the object(s) class anyhow, so collect the parts
            for (const part of chunk.parts) {
                parts.push(part);
            }

            const current_attached_pools = current_tier.mirrors.map(mirror => mirror.spread_pools.map(pool => String(pool._id))).flat();
            const is_same_pools = _.xor(target_attached_pools, current_attached_pools).length === 0;

            // only update the blocks storage class if the new tier uses the same pools,
            // because when moving to different pools the blocks will eventually be replaced anyway.
            if (is_same_pools) {
                for (const frag of chunk.frags) {
                    for (const block of frag.blocks) {
                        blocks.push(block);
                    }
                }
            }
        }

        await Promise.all([
            this._move_blocks_to_storage_class(blocks, target_storage_class),
            this._set_objects_storage_class(parts, target_storage_class),
        ]);
    }

    /**
     * @param {nb.Part[]} parts 
     * @param {nb.StorageClass} storage_class 
     */
    async _set_objects_storage_class(parts, storage_class) {
        const object_ids = db_client.instance().uniq_ids(parts, 'obj_id');
        if (storage_class && storage_class !== s3_utils.STORAGE_CLASS_STANDARD) {
            await MDStore.instance().update_objects_by_ids(object_ids, { storage_class });
        } else {
            // unset the storage_class field
            await MDStore.instance().update_objects_by_ids(object_ids, undefined, { storage_class: 1 });
        }
    }

    /**
     * @param {nb.Block[]} blocks 
     * @param {nb.StorageClass} storage_class 
     */
    async _move_blocks_to_storage_class(blocks, storage_class) {
        if (!blocks.length) return;
        const blocks_by_agent = _.groupBy(blocks, 'address');
        await P.map(_.keys(blocks_by_agent), async agent_address => {
            const blocks_for_agent = blocks_by_agent[agent_address];
            const block_ids = _.map(blocks_for_agent, block => block._id?.toString()).filter(Boolean);

            try {
                const moved = await this.rpc_client.block_store.move_blocks_to_storage_class({
                    block_ids,
                    storage_class
                }, {
                    address: agent_address
                });
                dbg.log1('MapClient: move_blocks_to_storage_class SUCCEEDED', 'ADDR:', agent_address, 'MOVED:', moved);
            } catch (err) {
                dbg.error('MapClient: move_blocks_to_storage_class FAILED', 'ADDR:', agent_address, 'ERROR', err);
            }
        });
    }

    _error_injection_on_write() {
        if (config.ERROR_INJECTON_ON_WRITE &&
            config.ERROR_INJECTON_ON_WRITE > Math.random()) {
            throw new RpcError('ERROR_INJECTON_ON_WRITE');
        }
    }

    _error_injection_on_read() {
        if (config.ERROR_INJECTON_ON_READ &&
            config.ERROR_INJECTON_ON_READ > Math.random()) {
            throw new RpcError('ERROR_INJECTON_ON_READ');
        }
    }

}


/**
 * PERF PROTOTYPE (RHSTOR-9608): after a successful decode the frag buffers are
 * no longer needed (the decoder output is always a new buffer, see
 * nb_bufs_detach), so pooled ones go back to the block read buffer pool.
 * @param {nb.Frag[]} frags
 */
function release_frag_buffers(frags) {
    for (const frag of frags) {
        if (frag.data && block_read_buffer_pool.get_pool()?.release(frag.data)) {
            frag.data = undefined;
        }
    }
}

/**
 * PERF PROTOTYPE (RHSTOR-9608, N2N_ONREAD_POOL): return frag input buffers that came from
 * the N2N on-read receive pool (FrameStream.pool) after the decode is done with them.
 *
 * frag.data can be one Buffer, or an array of slices when RPC_IOV_BUFFERS is on. Each
 * slice is a view on the pooled frame buffer; FrameStream.pool.release() resolves the
 * view to its ArrayBuffer and returns it at most once, and ignores buffers that are not
 * from the pool, so calling it for every frag is safe. frag.data is cleared either way,
 * so nothing keeps a view on memory that the pool may hand out again.
 * @param {nb.Frag[]} frags
 */
function release_frag_input_buffers(frags) {
    for (const frag of frags) {
        const d = frag.data;
        if (!d) continue;
        if (Array.isArray(d)) {
            for (const b of d) FrameStream.pool.release(b);
        } else {
            FrameStream.pool.release(d);
        }
        frag.data = undefined;
    }
}

exports.MapClient = MapClient;
