/* Copyright (C) 2016 NooBaa */
'use strict';

const _ = require('lodash');
const util = require('util');
const stream = require('stream');

const dbg = require('../util/debug_module')(__filename);
const config = require('../../config');
const semaphore = require('../util/semaphore');
const ChunkCoder = require('../util/chunk_coder');
const range_utils = require('../util/range_utils');
const buffer_utils = require('../util/buffer_utils');
const stream_utils = require('../util/stream_utils');
const ChunkSplitter = require('../util/chunk_splitter');
const CoalesceStream = require('../util/coalesce_stream');
const system_store = require('../server/system_services/system_store').get_instance();

const { MapClient, DECODE_OUTPUT_RELEASE, DECODE_OUTPUT_DISCARD } = require('./map_client');
const { ChunkAPI } = require('./map_api_types');
const { RpcError } = require('../rpc');
const { get_create_object_upload_params, CREATE_MULTIPART_PARAMS, COMPLETE_MULTIPART_PARAMS } = require('../util/object_utils');

Object.isFrozen(RpcError); // otherwise unused

/**
 * PERF TEST ONLY (#3): write one read window to the destination, in order, and settle every pool lease:
 * written buffers settle from their write callback, the rest (abort/error) are released here.
 * @param {Array<{ start: number, end: number, data: Buffer | null }>} buffers
 * @param {import('stream').Writable} dest
 * @param {AbortSignal} signal
 * @param {(start: number, end: number) => Promise<Buffer>} [missing_part_getter]
 * @returns {Promise<number>} bytes written
 */
async function write_buffers_to_dest(buffers, dest, signal, missing_part_getter) {
    if (!buffers || !buffers.length) return 0;
    let written = 0;
    let next = 0;
    try {
        while (next < buffers.length && !signal.aborted) {
            const buffer = buffers[next];
            next += 1;
            let data = buffer.data;
            if (!data) {
                if (!missing_part_getter) throw new Error('missing_part_getter not set for getting missing part');
                data = await missing_part_getter(buffer.start, buffer.end);
                if (!data || !data.length) throw new Error('missing buffer should not be empty');
            }
            await write_pooled_buffer_to_dest(dest, data, signal);
            written += data.length;
        }
    } finally {
        for (; next < buffers.length; next++) {
            const release = buffers[next].data?.[DECODE_OUTPUT_RELEASE];
            if (release) release();
        }
    }
    return written;
}

/**
 * PERF TEST ONLY (#3): write one buffer to an HTTP destination and settle the pool lease from
 * the write callback only (Readable end/close is NOT safe — ServerResponse may still own queued writes).
 * In-flight uncertain abort → discard; never-dispatched → release.
 * @param {import('stream').Writable} dest
 * @param {Buffer} buf
 * @param {AbortSignal} signal
 */
function write_pooled_buffer_to_dest(dest, buf, signal) {
    const release = buf[DECODE_OUTPUT_RELEASE];
    const discard = buf[DECODE_OUTPUT_DISCARD];
    if (signal.aborted) {
        if (typeof release === 'function') release();
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const abort = () => {
            if (settled) return;
            settled = true;
            if (typeof discard === 'function') discard();
            resolve();
        };
        const finish = err => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', abort);
            if (err || signal.aborted) {
                if (typeof discard === 'function') discard();
                if (err && !signal.aborted) reject(err);
                else resolve();
                return;
            }
            if (typeof release === 'function') release();
            resolve();
        };
        signal.addEventListener('abort', abort, { once: true });
        try {
            dest.write(buf, finish);
        } catch (err) {
            finish(err);
        }
    });
}

// dbg.set_module_level(5, 'core');

/**
 * @typedef {Object} UploadParams
 * @property {Object} client
 * @property {string} bucket
 * @property {string} key
 * @property {number} size
 * @property {stream.Readable} source_stream
 * @property {string} [content_type]
 * @property {number} [num] multipart number
 * @property {string} [md5_b64]
 * @property {string} [sha256_b64]
 * @property {Object} [xattr]
 * @property {Object} [md_conditions]
 * @property {Object} [copy_source]
 * @property {string} [obj_id]
 * @property {string} [tier_id]
 * @property {string} [bucket_id]
 * @property {string} [multipart_id]
 * @property {Object} [desc]
 * @property {number} [start]
 * @property {number} [end]
 * @property {number} [seq]
 * @property {Object} [chunk_split_config]
 * @property {Object} [chunk_coder_config]
 * @property {Object} [encryption]
 * @property {boolean} [complete_upload]
 * @property {number} [last_modified_time]
 * @property {function} [async_get_last_modified_time]
 * @property {function} [upload_chunks_hook]
 * @property {string} [bucket_master_key_id]
 * @property {boolean} [defer_put_mapping]
 *
 * @typedef {Object} ReadParams
 * @property {Object} client
 * @property {nb.ObjectInfo} object_md
 * @property {number} [start]
 * @property {number} [end]
 * @property {number} [watermark]
 * @property {function} [missing_part_getter]
 * @property {nb.ChunkInfo[]} [prefetched_chunks]
 * @property {boolean} [allow_decode_output_pool]
 *
 * @typedef {Object} CachedRead
 * @property {nb.ObjectInfo} object_md
 * @property {Buffer} buffer
 *
 *
 */

class ObjectReadable extends stream.Readable {

    /**
     *
     * @param {number} [start]
     * @param {(size:number) => void} read
     * @param {number} [watermark]
     */
    constructor(start, read, watermark) {
        super({
            // highWaterMark Number - The maximum number of bytes to store
            // in the internal buffer before ceasing to read
            // from the underlying resource. Default=16kb
            highWaterMark: watermark || config.IO_OBJECT_RANGE_ALIGN,
            // encoding String - If specified, then buffers will be decoded to strings
            // using the specified encoding. Default=null
            encoding: null,
            // objectMode Boolean - Whether this stream should behave as a stream of objects.
            // Meaning that stream.read(n) returns a single value
            // instead of a Buffer of size n. Default=false
            objectMode: false,
        });
        this.pos = start;
        this.pending = [];
        this._read = read;
    }
}

/**
 *
 * OBJECT IO
 *
 * the object io is a "heavy" instance with data caches.
 *
 * extends object_api which is plain REST api with logic to provide access
 * to remote object storage, and does the necessary distributed of io.
 * the client functions usually have the signature function(params), and return a promise.
 *
 * this is the client side (web currently) that sends the commands
 * defined in object_api to the web server.
 *
 */
class ObjectIO {

    /**
     *
     * @param {nb.LocationInfo} [location_info]
     */
    constructor(location_info) {
        this._last_io_bottleneck_report = 0;
        this.location_info = location_info;

        this._io_buffers_sem = new semaphore.Semaphore(config.IO_SEMAPHORE_CAP, {
            timeout: config.IO_STREAM_SEMAPHORE_TIMEOUT,
            timeout_error_code: 'IO_STREAM_ITEM_TIMEOUT'
        });

        dbg.log0('ObjectIO Configurations:', util.inspect({
            location_info,
            CONTAINER_MEM_LIMIT: config.CONTAINER_MEM_LIMIT,
            BUFFERS_MEM_LIMIT: config.BUFFERS_MEM_LIMIT,
            IO_SEMAPHORE_CAP: config.IO_SEMAPHORE_CAP,
        }));
    }

    set_verification_mode() {
        this._verification_mode = true;
    }

    clear_verification_mode() {
        this._verification_mode = false;
    }



    ////////////////////////////////////////////////////////////////////////////
    // UPLOAD FLOW /////////////////////////////////////////////////////////////
    ////////////////////////////////////////////////////////////////////////////

    /**
     *
     * upload_object_range
     *
     * upload object range
     *
     * @param {UploadParams} params
     */
    async upload_object_range(params) {
        const complete_params = _.pick(params, 'obj_id', 'bucket', 'key');
        const upload_params = _.pick(params, 'bucket', 'key', 'obj_id', 'start', 'end');

        const obj_upload = await params.client.object.get_upload_object_range_info(upload_params);

        params.chunk_split_config = obj_upload.chunk_split_config;
        params.chunk_coder_config = obj_upload.chunk_coder_config;
        params.bucket_id = obj_upload.bucket_id;
        params.tier_id = obj_upload.tier_id;
        params.complete_upload = true;
        params.size = upload_params.end - upload_params.start;
        params.seq = params.seq ?? 0;
        params.bucket_master_key_id = obj_upload.bucket_master_key_id;

        try {
            dbg.log1('upload_object_range: start upload stream', upload_params);
            return this._upload_stream(params, complete_params);
        } catch (err) {
            dbg.error('upload_object_range: object part upload failed', upload_params, err);
            throw err;
        }
    }

    /**
     *
     * upload_object
     *
     * upload the entire source_stream as a new object
     *
     * @param {UploadParams} params
     */
    async upload_object(params) {
        const create_params = get_create_object_upload_params(params);
        if (!params.copy_source) {
            // Server may return objectmd in the reply and skip insert (see create_object_upload);
            // _upload_chunks then defers or flushes put_mapping by size.
            create_params.defer_put_mapping = true;
        }
        /** @type {Object} */
        const complete_params = _.pick(params,
            'obj_id',
            'bucket',
            'key',
            'md_conditions',
            'last_modified_time',
        );
        try {
            dbg.log1('upload_object: start upload', create_params);
            const create_reply = await params.client.object.create_object_upload(create_params);
            params.obj_id = create_reply.obj_id;
            params.tier_id = create_reply.tier_id;
            params.bucket_id = create_reply.bucket_id;
            params.chunk_split_config = create_reply.chunk_split_config;
            params.chunk_coder_config = create_reply.chunk_coder_config;
            params.bucket_master_key_id = create_reply.bucket_master_key_id;
            complete_params.obj_id = create_reply.obj_id;
            if (create_reply.deferred_object_md) {
                // Only set when server actually deferred (e.g. DISABLED versioning); else object is in DB.
                params.defer_put_mapping = true;
                complete_params.deferred_object_md = create_reply.deferred_object_md;
            }
            if (params.copy_source) {
                await this._upload_copy(params, complete_params);
            } else {
                await this._upload_stream(params, complete_params);
            }

            dbg.log1('upload_object: complete upload', complete_params);

            if (params.async_get_last_modified_time) {
                complete_params.last_modified_time = await params.async_get_last_modified_time();
            }

            const complete_result = await params.client.object.complete_object_upload(complete_params);
            if (params.copy_source) {
                complete_result.copy_source = params.copy_source;
            }
            return complete_result;
        } catch (err) {
            dbg.warn('upload_object: failed upload', complete_params, err);
            // Deferred create skipped insert_object; abort would no-op / error on missing row.
            if (params.obj_id && !params.defer_put_mapping) {
                try {
                    await params.client.object.abort_object_upload(_.pick(params, 'bucket', 'key', 'obj_id'));
                    dbg.log0('upload_object: aborted object upload', complete_params);
                } catch (err2) {
                    dbg.warn('upload_object: Failed to abort object upload', complete_params, err2);
                }
            }
            throw err; // throw the original error
        }
    }

    /**
     * @param {UploadParams} params
     */
    async upload_multipart(params) {
        const create_params = _.pick(params, CREATE_MULTIPART_PARAMS);
        const complete_params = _.pick(params, COMPLETE_MULTIPART_PARAMS);
        try {
            dbg.log1('upload_multipart: start upload', complete_params);
            const multipart_reply = await params.client.object.create_multipart(create_params);
            params.tier_id = multipart_reply.tier_id;
            params.bucket_id = multipart_reply.bucket_id;
            params.multipart_id = multipart_reply.multipart_id;
            params.chunk_split_config = multipart_reply.chunk_split_config;
            params.chunk_coder_config = multipart_reply.chunk_coder_config;
            params.bucket_master_key_id = multipart_reply.bucket_master_key_id;
            complete_params.multipart_id = multipart_reply.multipart_id;
            if (params.copy_source) {
                await this._upload_copy(params, complete_params);
            } else {
                await this._upload_stream(params, complete_params);
            }
            dbg.log1('upload_multipart: complete upload', complete_params);
            const multipart_params = await params.client.object.complete_multipart(complete_params);
            multipart_params.multipart_id = complete_params.multipart_id;
            return multipart_params;
        } catch (err) {
            dbg.warn('upload_multipart: failed', complete_params, err);
            // we leave the cleanup of failed multiparts to complete_object_upload or abort_object_upload
            throw err;
        }
    }

    /**
     * @param {UploadParams} params
     * @param {Object} complete_params
     */
    async _upload_copy(params, complete_params) {
        const { obj_id, bucket, key, version_id, ranges, encryption } = params.copy_source;
        if (bucket === params.bucket && !ranges && !(encryption || params.encryption)) {
            /** @type {{ object_md: nb.ObjectInfo, num_parts: number }} */
            const { object_md, num_parts } = await params.client.object.copy_object_mapping({
                bucket: params.bucket,
                key: params.key,
                obj_id: params.obj_id,
                multipart_id: params.multipart_id,
                copy_source: { obj_id },
            });
            complete_params.size = object_md.size;
            complete_params.num_parts = num_parts;
            complete_params.md5_b64 = object_md.md5_b64;
            complete_params.sha256_b64 = object_md.sha256_b64;
            complete_params.etag = object_md.etag;
        } else {
            const object_md = await params.client.object.read_object_md({
                bucket,
                key,
                obj_id,
                version_id,
                encryption
            });
            if (ranges) {
                params.source_stream = this.read_object_stream({
                    client: params.client,
                    object_md,
                    start: ranges[0].start,
                    end: ranges[0].end
                });
            } else {
                params.source_stream = this.read_object_stream({
                    client: params.client,
                    object_md,
                });
            }
            return this._upload_stream(params, complete_params, true);
        }
    }

    /**
     *
     * _upload_stream
     *
     * upload the source_stream parts to object in upload mode
     * by reading large portions from the stream and call _upload_chunks()
     *
     * @param {UploadParams} params
     * @param {Object} complete_params
     */
    async _upload_stream(params, complete_params, is_copy) {
        try {
            // on non server side copy the buffer will be taken when called to read_object_stream
            const res = await this._io_buffers_sem.surround_count(
                _get_io_semaphore_size(is_copy ? 0 : params.size),
                () => this._upload_stream_internal(params, complete_params)
            );
            return res;
        } catch (err) {
            this._handle_semaphore_errors(params.client, err);
            dbg.error('_upload_stream error', err, err.stack);
            throw err;
        }
    }

    /**
     * @param {UploadParams} params
     * @param {Object} complete_params
     */
    async _upload_stream_internal(params, complete_params) {

        params.desc = _.pick(params, 'obj_id', 'num', 'bucket', 'key');
        dbg.log1('UPLOAD:', params.desc, 'streaming to', params.bucket, params.key);

        // start and seq are set to zero even for multiparts and will be fixed
        // when multiparts are combined to object in complete_object_upload
        if (!params.complete_upload) {
            params.start = 0;
            params.seq = 0;
        }
        complete_params.size = 0;
        complete_params.num_parts = 0;

        // The splitter transformer is responsible for splitting the stream into chunks
        // and also calculating the md5/sha256 of the entire stream as needed for the protocol.
        const splitter = new ChunkSplitter({
            watermark: 50,
            calc_md5: Boolean(config.IO_CALC_MD5_ENABLED),
            calc_sha256: Boolean(config.IO_CALC_SHA256_ENABLED && params.sha256_b64),
            chunk_split_config: params.chunk_split_config,
        });
        splitter.on('error', err1 => dbg.error('object_io._upload_stream_internal: error occured on stream Splitter: ', err1));

        // The coder transformer is responsible for digest & compress & encrypt & erasure coding
        const coder = new ChunkCoder({
            watermark: 50,
            concurrency: 20,
            coder: 'enc',
            chunk_coder_config: params.chunk_coder_config,
            // TODO: Load the key from KMS as well
            cipher_key_b64: params.encryption && params.encryption.key_b64
        });
        coder.on('error', err1 => dbg.error('object_io._upload_stream_internal: error occured on stream ChunkCoder: ', err1));

        const coalescer = new CoalesceStream({
            objectMode: true,
            max_length: 50,
            max_wait_ms: 1000,
        });
        coalescer.on('error', err1 => dbg.error('object_io._upload_stream_internal: error occured on stream Coalescer: ', err1));

        // The uploader transformer takes chunks after processed by the coder and uploads them
        // by doing allocate(md) + write(data) + finalize(md).
        const uploader = new stream.Transform({
            objectMode: true,
            allowHalfOpen: false,
            highWaterMark: 4,
            transform: (chunks, encoding, callback) =>
                this._upload_chunks(params, complete_params, chunks, callback)
        });
        uploader.on('error', err1 => dbg.error('object_io._upload_stream_internal: error occured on stream Uploader: ', err1));

        const transforms = [params.source_stream,
            splitter,
            coder,
            coalescer,
            uploader,
        ];

        await stream_utils.pipeline(transforms);
        // Explicitly wait for finish as a defensive measure although pipeline should do it
        await stream.promises.finished(uploader);

        if (splitter.md5) complete_params.md5_b64 = splitter.md5.toString('base64');
        if (splitter.sha256) complete_params.sha256_b64 = splitter.sha256.toString('base64');
    }


    /**
     *
     * _upload_chunks
     *
     * upload parts to object in upload mode
     * where data is buffer or array of buffers in memory.
     * @param {Object} params
     * @param {Object} complete_params
     * @param {nb.ChunkInfo[]} chunks
     * @param {(err?: Error) => void} callback
     */
    async _upload_chunks(params, complete_params, chunks, callback) {
        try {
            const is_using_encryption = params.encryption || (params.copy_source && params.copy_source.encryption);
            params.range = {
                start: params.start,
                end: params.start,
            };
            const map_chunks = chunks.map(chunk_info => {
                /** @type {nb.PartInfo} */
                const part = {
                    obj_id: params.obj_id,
                    chunk_id: undefined,
                    multipart_id: params.multipart_id,
                    start: params.start,
                    end: params.start + chunk_info.size,
                    seq: params.seq,
                    // Multipart uploads need part positions finalized at complete_object_upload;
                    // simple uploads stream sequential start/end/seq here, so leave uncommitted unset.
                    uncommitted: Boolean(!params.complete_upload && params.multipart_id),
                    // millistamp: time_utils.millistamp(),
                    // bucket: params.bucket,
                    // key: params.key,
                    // desc: { ...params.desc, start: params.start },
                };
                // nullify the chunk's data to release the memory buffers
                // since we already coded it into the fragments
                chunk_info.data = undefined;
                chunk_info.tier_id = params.tier_id;
                chunk_info.bucket_id = params.bucket_id;
                chunk_info.parts = [part];
                chunk_info.master_key_id = params.bucket_master_key_id;
                for (const frag of chunk_info.frags) frag.blocks = [];
                const chunk = new ChunkAPI(chunk_info, system_store);
                params.seq += 1;
                params.start += chunk.size;
                params.range.end = params.start;
                complete_params.size += chunk.size;
                complete_params.num_parts += 1;
                dbg.log1('UPLOAD: part', { ...params.desc, start: part.start, end: part.end, seq: part.seq });

                if (chunk.size > config.MAX_OBJECT_PART_SIZE) {
                    throw new Error(`Chunk size=${chunk.size} exceeds ` +
                        `config.MAX_OBJECT_PART_SIZE=${config.MAX_OBJECT_PART_SIZE}`);
                }

                return chunk;
            });

            /**
             * passing partial object info we have in this context which will be sent to block_stores
             * as block_md.mapping_info so it can be used for recovery in case the db is not available.
             * @type {Partial<nb.ObjectInfo>}
             */
            const object_md = {
                obj_id: params.obj_id,
                bucket: params.bucket,
                key: params.key,
            };

            // Defer DB put_mapping: either buffer chunks for small objects (complete),
            // or flush first batch with deferred_object_md for large objects (see below).
            const is_deferred = Boolean(params.defer_put_mapping);
            // skip dedup for small objects and if using encryption
            const check_dups = !is_using_encryption && params.size > config.DEDUP_MIN_OBJ_SIZE;
            const mc = new MapClient({
                object_md,
                chunks: map_chunks,
                location_info: params.location_info,
                check_dups,
                skip_put_mapping: is_deferred,
                rpc_client: params.client,
                desc: params.desc,
                report_error: (block_md, action, err) => this._report_error_on_object_upload(params, block_md, action, err),
            });
            await mc.run();
            if (mc.had_errors) throw new Error('Upload map errors');

            if (is_deferred) {
                const api_chunks = mc.chunks
                    .filter(chunk => !chunk.had_errors)
                    .map(chunk => chunk.to_api());
                if (!complete_params.deferred_chunks) complete_params.deferred_chunks = [];
                complete_params.deferred_chunks.push(...api_chunks);
                if (complete_params.deferred_chunks.length >= config.DEFERRED_PUT_MAPPING_MAX_PARTS) {
                    const deferred_object_md = complete_params.deferred_object_md;
                    delete complete_params.deferred_object_md;
                    params.defer_put_mapping = false;
                    await params.client.object.put_mapping({
                        chunks: complete_params.deferred_chunks,
                        deferred_object_md,
                    });
                    complete_params.deferred_chunks = [];
                }
            }

            if (params.upload_chunks_hook) params.upload_chunks_hook(params.range.end - params.range.start);
            return callback();
        } catch (err) {
            dbg.error('UPLOAD: _upload_chunks', err.stack || err);
            return callback(err);
        }
    }

    async _report_error_on_object_upload(params, block_md, action, err) {
        try {
            await params.client.object.report_error_on_object({
                action: 'upload',
                obj_id: params.obj_id,
                bucket: params.bucket,
                key: params.key,
                blocks_report: [{
                    block_md: block_md,
                    action: action,
                    rpc_code: err.rpc_code || '',
                    error_message: err.message || '',
                }]
            });
        } catch (reporting_err) {
            // reporting failed, we don't have much to do with it now
            // so will drop it, and wait for next failure to retry reporting
            dbg.warn('_report_error_on_object_upload:',
                'will throw original upload error',
                'and ignore this reporting error -', reporting_err);
        }
    }



    ////////////////////////////////////////////////////////////////////////////
    // READ FLOW ///////////////////////////////////////////////////////////////
    ////////////////////////////////////////////////////////////////////////////


    /**
     *
     * read entire object to memory buffer.
     * for testing.
     * @param {ReadParams} params
     * @returns {Promise<Buffer>}
     */
    async read_entire_object(params) {
        return buffer_utils.read_stream_join(this.read_object_stream(params));
    }


    /**
     * PERF TEST ONLY (#3): NamespaceNB S3 GET with a real HTTP destination.
     * Writes decoded ranges via dest.write callbacks (lease release/discard), then ends dest.
     * Returns null so the S3 handler does not pipe a Readable onto the same response.
     *
     * @param {ReadParams & { streaming_writer: import('http').ServerResponse, abort_signal: AbortSignal }} params
     * @returns {Promise<null>}
     */
    async read_object_to_streaming_writer(params) {
        const dest = params.streaming_writer;
        params.start = Number(params.start) || 0;
        params.end = params.end === undefined ? params.object_md.size : Math.min(params.end, params.object_md.size);
        const controller = new AbortController();
        const signal = controller.signal;
        const abort = () => controller.abort();
        if (params.abort_signal.aborted || dest.destroyed) abort();
        params.abort_signal.addEventListener('abort', abort, { once: true });
        dest.once('error', abort);
        dest.once('close', abort);

        let pos = params.start;
        try {
            while (pos < params.end && !signal.aborted) {
                const range_start = pos;
                const requested_end = Math.min(params.end, range_start + (params.watermark || config.IO_OBJECT_RANGE_ALIGN));
                const { chunks: prefetched_chunks, effective_end } =
                    _take_prefetched_chunks_for_range(params.object_md, range_start, requested_end);
                const io_sem_size = _get_io_semaphore_size(effective_end - range_start);
                // The IO semaphore covers the read only, as in the stock ObjectReadable path: the client
                // writes below run after it is released, so slow clients do not hold it (review R3).
                const buffers = await this._io_buffers_sem.surround_count(io_sem_size, () =>
                    this.read_object({
                        ...params,
                        start: range_start,
                        end: effective_end,
                        prefetched_chunks,
                    })
                );
                pos = range_start + await write_buffers_to_dest(buffers, dest, signal, params.missing_part_getter);
                if (pos <= range_start && !signal.aborted) throw new Error('Object range read made no progress');
            }
            if (!signal.aborted) dest.end();
        } catch (err) {
            this._handle_semaphore_errors(params.client, err);
            dbg.error('READ streaming writer error', err.stack || err);
            if (dest.headersSent) dest.destroy(err);
            throw err;
        } finally {
            params.abort_signal.removeEventListener('abort', abort);
            dest.removeListener('error', abort);
            dest.removeListener('close', abort);
        }
        return null;
    }

    /**
     *
     * returns a readable stream to the object.
     * see ObjectReader.
     * Stock path only — does not lease decode-output pool buffers (copy/direct/LRU safe).
     * @param {ReadParams} params
     * @returns {ObjectReadable}
     */
    read_object_stream(params) {
        params.start = Number(params.start) || 0;
        params.end = params.end === undefined ? params.object_md.size : Math.min(params.end, params.object_md.size);
        // PERF PROTOTYPE (RHSTOR-9608): bounded read-ahead of whole windows, see _read_object_stream_ahead
        const read_ahead = Number(config.IO_READ_AHEAD_WINDOWS) || 0;
        if (read_ahead > 0 && !params.missing_part_getter) return this._read_object_stream_ahead(params, read_ahead);
        const reader = new ObjectReadable(params.start, requested_size => {
            if (reader.closed) {
                dbg.log1('READ reader closed', reader.pos);
                reader.push(null);
                return;
            }
            if (reader.pending.length) {
                reader.push(reader.pending.shift());
                return;
            }

            // TODO we dont want to use requested_size as end, because we read entire chunks
            // and we are better off return the data to the stream buffer
            // instead of getting multiple calls from the stream with small slices to return.

            const requested_end = Math.min(params.end, reader.pos + requested_size);
            if (requested_end <= reader.pos) {
                dbg.log1(`READ reader finished. requested end is less than reader pos. requested_end=${requested_end} reader.pos=${reader.pos}`);
                reader.push(null);
                return;
            }
            const { chunks: prefetched_chunks, effective_end } =
            _take_prefetched_chunks_for_range(params.object_md, reader.pos, requested_end);
            const io_sem_size = _get_io_semaphore_size(effective_end - reader.pos);
            this._io_buffers_sem.surround_count(io_sem_size, async () => {
                try {
                    const buffers = await this.read_object({
                        ...params,
                        start: reader.pos,
                        end: effective_end,
                        prefetched_chunks,
                        allow_decode_output_pool: false,
                    });
                    if (buffers && buffers.length) {
                        for (const buffer of buffers) {
                            if (buffer.data) {
                                reader.pos += buffer.data.length;
                                reader.pending.push(buffer.data);
                            } else {
                                if (!params.missing_part_getter) {
                                    throw new Error('missing_part_getter not set for getting missing part');
                                }

                                // Handle missing buffer part
                                // If performance is needed, we can potentially perform concurrency on missing_part_getter
                                // calls using promise.
                                const missing_buf = await params.missing_part_getter(buffer.start, buffer.end);
                                if (!missing_buf || missing_buf.length === 0) {
                                    throw new Error('missing buffer should not be empty');
                                }
                                reader.pos += missing_buf.length;
                                reader.pending.push(missing_buf);
                            }
                        }
                        dbg.log1('READ reader pos', reader.pos);
                        reader.push(reader.pending.shift());
                    } else {
                        reader.push(null);
                        dbg.log1('READ reader finished', reader.pos);
                    }
                } catch (err) {
                    this._handle_semaphore_errors(params.client, err);
                    dbg.error('READ reader error', err.stack || err);
                    reader.emit('error', err || 'reader error');
                }
            }).catch(err => {
                dbg.error('Semaphore reader error', (err && err.stack) || err);
                reader.emit('error', err || 'Semaphore reader error');
            });

            // when starting to stream also prefrech the last part of the file
            // since some video encodings put a chunk of video metadata in the end
            // and it is often requested once doing a video time seek.
            // see https://trac.ffmpeg.org/wiki/Encode/H.264#faststartforwebvideo
            if (!params.start &&
                params.object_md &&
                params.object_md.size > 1024 * 1024 &&
                params.object_md.content_type.startsWith('video') &&
                this._io_buffers_sem.waiting_time < config.VIDEO_READ_STREAM_PRE_FETCH_LOAD_CAP) {
                const tail_io_sem_size = _get_io_semaphore_size(1024);
                setTimeout(async () => {
                    try {
                        await this._io_buffers_sem.surround_count(tail_io_sem_size, async () => {
                            await this.read_object({
                                ...params,
                                start: params.object_md.size - 1024,
                                end: params.object_md.size,
                                allow_decode_output_pool: false,
                            });
                        });
                    } catch (err) {
                        this._handle_semaphore_errors(params.client, err);
                        dbg.error('READ prefetch end of file error', err);
                    }
                }, 10);
            }
        }, params.watermark);
        return reader;
    }


    /**
     * PERF PROTOTYPE (RHSTOR-9608, CONFIG_JS_IO_READ_AHEAD_WINDOWS=k > 0): read_object_stream
     * with a bounded read-ahead.
     *
     * Stock read_object_stream reads one window (IO_OBJECT_RANGE_ALIGN bytes) per _read() call,
     * and the stream calls _read() again only after the consumer drained the buffer below its
     * highWaterMark. So a GET has at most one window in flight, and the next one starts only
     * when the client has nearly caught up: each GET waits for every window's full read latency
     * in turn, which makes a single GET latency-bound.
     *
     * Here the object is split into fixed windows (window = params.watermark ||
     * IO_OBJECT_RANGE_ALIGN). The window the consumer waits for (the head) is read as in stock;
     * up to k windows after it are read speculatively at the same time.
     *
     * Memory accounting (_io_buffers_sem, the endpoint's IO buffer cap):
     *   - The head window waits for its permit like stock (blocking, with the stock timeout).
     *   - A speculative window starts only if its permit is free right now
     *     (try_acquire_nonblocking, which also yields to any waiter). It never queues, so it can
     *     never time out or delay other GETs; under memory pressure the read-ahead just turns
     *     itself off.
     *   - A window keeps its permit until its data is handed to the stream (moved to
     *     reader.pending), so finished-but-unconsumed windows of a slow client stay accounted.
     *     Outside the semaphore a stream holds the same as stock: the stream buffer + pending.
     *   - Errors, destroy and dropped windows release their permits (once; see release()).
     *
     * Ordering: windows finish in any order but are pushed strictly in order (_read() always
     * takes the head). An error in a window is emitted when the consumer reaches it, after all
     * data before it, the same way stock emits it. A window that returns fewer bytes than its
     * range drops the windows after it, and reading continues from the real position.
     *
     * Not used (stock path instead) when params.missing_part_getter is set (namespace cache):
     * its reads can wait on streams whose cache writes need the same semaphore.
     * The decode output pool stays off (allow_decode_output_pool: false, as in the stock stream);
     * the block read buffer pool is unaffected (released inside read_object). The stock video
     * tail prefetch is not done in this mode.
     *
     * @param {ReadParams} params with start/end already normalized
     * @param {number} read_ahead k, the number of windows to read beyond the head
     * @returns {ObjectReadable}
     */
    _read_object_stream_ahead(params, read_ahead) {
        const sem = this._io_buffers_sem;
        const window_size = params.watermark || config.IO_OBJECT_RANGE_ALIGN;
        /**
         * @typedef {{ start: number, end: number, size: number, holds: boolean, released: boolean,
         *      cancelled: boolean, done: boolean, buffers?: Buffer[], err?: Error,
         *      promise?: Promise<void> }} ReadWindow
         */
        /** @type {ReadWindow[]} windows in object order, [0] = head */
        const windows = [];
        let next_start = params.start;
        let destroyed = false;

        const new_window = () => {
            const requested_end = Math.min(params.end, next_start + window_size);
            // only the first window can use the mappings prefetched with the object md
            const { chunks: prefetched_chunks, effective_end } =
                _take_prefetched_chunks_for_range(params.object_md, next_start, requested_end);
            /** @type {ReadWindow & { prefetched_chunks?: any }} */
            const w = {
                start: next_start, end: effective_end, size: _get_io_semaphore_size(effective_end - next_start),
                holds: false, released: false, cancelled: false, done: false, prefetched_chunks,
            };
            next_start = effective_end;
            windows.push(w);
            return w;
        };

        // return the permit of a window exactly once (only if it took one)
        const release = w => {
            if (!w.holds || w.released) return;
            w.released = true;
            sem.release(w.size);
        };

        // read a window that already holds its permit. Never rejects: the result or the error
        // stays on the window for in-order delivery.
        const launch = w => {
            w.holds = true;
            w.promise = (async () => {
                try {
                    const buffers = await this.read_object({
                        ...params,
                        start: w.start,
                        end: w.end,
                        prefetched_chunks: /** @type {any} */ (w).prefetched_chunks,
                        allow_decode_output_pool: false,
                    });
                    w.buffers = (buffers || []).map(b => {
                        if (!b.data) throw new Error('READ read-ahead: missing part without missing_part_getter');
                        return b.data;
                    });
                } catch (err) {
                    this._handle_semaphore_errors(params.client, err);
                    w.err = err;
                } finally {
                    w.done = true;
                    // nobody will consume this window: give the permit back now
                    if (destroyed || w.cancelled || w.err) release(w);
                }
            })();
        };

        // start speculative windows after the head, only with permits that are free right now
        const top_up = () => {
            if (destroyed || !windows.length) return;
            while (windows.length < 1 + read_ahead && next_start < params.end) {
                const size = _get_io_semaphore_size(Math.min(params.end, next_start + window_size) - next_start);
                if (!sem.try_acquire_nonblocking(size)) return;
                const w = new_window();
                if (w.size !== size) {
                    // only the first window can come out shorter (prefetched mappings), and the
                    // first window is always the head; keep the accounting exact anyway
                    sem.release(size);
                    windows.pop();
                    next_start = w.start;
                    return;
                }
                launch(w);
            }
        };

        // drop every window after the head (short read): their data would start at the wrong offset
        const drop_queued = () => {
            for (const w of windows) {
                w.cancelled = true;
                if (w.done) release(w); // still-reading windows release in their finally
            }
            windows.length = 0;
        };

        const reader = new ObjectReadable(params.start, async () => {
            if (destroyed || reader.closed) return;
            if (reader.pending.length) {
                reader.push(reader.pending.shift());
                return;
            }
            if (!windows.length) {
                if (next_start >= params.end) {
                    reader.push(null); // all windows delivered
                    return;
                }
                // the head waits for its permit like the stock stream does
                const head = new_window();
                try {
                    await sem.wait(head.size);
                } catch (err) {
                    windows.shift();
                    this._handle_semaphore_errors(params.client, err);
                    dbg.error('Semaphore reader error', (err && err.stack) || err);
                    reader.emit('error', err || 'Semaphore reader error');
                    return;
                }
                if (destroyed) {
                    sem.release(head.size);
                    return;
                }
                launch(head);
            }
            top_up();
            const w = windows[0];
            if (!w.done) await w.promise;
            if (destroyed) return; // destroyed while waiting: the window released its permit itself
            windows.shift();
            if (w.err) {
                dbg.error('READ reader error', w.err.stack || w.err);
                reader.emit('error', w.err);
                return;
            }
            // the data moves to the stream now: from here it is accounted like stock pending buffers
            release(w);
            const got = _.sumBy(w.buffers, 'length');
            if (!got) {
                reader.push(null); // nothing more to read (same as stock on an empty result)
                return;
            }
            if (got < w.end - w.start) {
                dbg.warn('READ read-ahead: short window', w.start, w.end, 'got', got);
                drop_queued();
                next_start = w.start + got;
            }
            for (const b of w.buffers) {
                reader.pos += b.length;
                reader.pending.push(b);
            }
            top_up();
            dbg.log1('READ reader pos (read-ahead)', reader.pos, 'windows in flight', windows.length);
            reader.push(reader.pending.shift());
        }, window_size);

        reader._destroy = (err, callback) => {
            destroyed = true;
            for (const w of windows) {
                w.cancelled = true;
                if (w.done) release(w); // still-reading windows release in their finally
            }
            windows.length = 0;
            reader.pending = [];
            callback(err);
        };
        return reader;
    }

    /**
     *
     * read_object
     * If object is partial object, it also returns info about missing parts.
     *
     * @param {ReadParams} params
     * @returns {Promise<Array<{ start: number, end: number, data: Buffer | null }>>} a portion of data.
     *      this is mostly likely shorter than requested, and the reader should repeat.
     *      null is returned on empty range or EOF.
     */
    async read_object(params) {
        dbg.log1('READ read_object: range', range_utils.human_range(params));

        if (params.end <= params.start) {
            // empty read range
            return null;
        }

        const mc = new MapClient({
            object_md: params.object_md,
            read_start: params.start,
            read_end: params.end,
            prefetched_chunks: params.prefetched_chunks,
            location_info: this.location_info,
            rpc_client: params.client,
            verification_mode: this._verification_mode,
            allow_decode_output_pool: Boolean(params.allow_decode_output_pool),
            report_error: (block_md, action, err) => this._report_error_on_object_read(params, block_md, err),
        });
        let buffers;
        try {
            await mc.run_read_object();
            if (mc.had_errors) throw new Error('Read map errors');
            buffers = slice_buffers_in_range(mc.chunks, params.start, params.end);
            return buffers;
        } finally {
            if (mc.allow_decode_output_pool && mc.chunks) {
                const transferred = new Set(buffers?.map(buffer => buffer.data?.[DECODE_OUTPUT_RELEASE]));
                for (const chunk of mc.chunks) {
                    const release = chunk.data?.[DECODE_OUTPUT_RELEASE];
                    if (release && !transferred.has(release)) release();
                }
            }
        }
    }



    /**
     * @param {ReadParams} params
     * @param {nb.BlockMD} block_md
     * @param {Error} err
     */
    async _report_error_on_object_read(params, block_md, err) {
        try {
            await params.client.object.report_error_on_object({
                action: 'read',
                bucket: params.object_md.bucket,
                key: params.object_md.key,
                start: params.start,
                end: params.end,
                blocks_report: [{
                    block_md: block_md,
                    action: 'read',
                    rpc_code: /** @type {RpcError} */ (err).rpc_code || '',
                    error_message: err.message || '',
                }]
            });
        } catch (reporting_err) {
            // reporting failed, we don't have much to do with it now
            // so will drop it, and wait for next failure to retry reporting
            dbg.warn('report_error_on_object_read:',
                'will throw original upload error',
                'and ignore this reporting error -', reporting_err);
        }
    }

    _handle_semaphore_errors(client, err) {
        if (err.code !== 'IO_STREAM_ITEM_TIMEOUT') return;
        const curr_date = Date.now();
        const HOUR_IN_MILI = 3600000;
        if (curr_date - this._last_io_bottleneck_report < HOUR_IN_MILI) return;
        this._last_io_bottleneck_report = curr_date;
        // Not interested in waiting for the response in order to not choke the upload
        setImmediate(async () => {
            try {
                await client.object.report_endpoint_problems({
                    problem: 'STRESS',
                    node_id: this.location_info && this.location_info.node_id,
                    host_id: this.location_info && this.location_info.host_id,
                });
            } catch (reporting_err) {
                dbg.error('_handle_semaphore_errors: had an error', reporting_err);
            }
        });
    }

}



// INTERNAL ///////////////////////////////////////////////////////////////////


/**
 * slice_buffers_in_range
 * It also returns missing parts in addition to found parts(chunks)
 *
 * @param {nb.Chunk[]} chunks
 * @param {number} start
 * @param {number} end
 * @return {Array<{ start: number, end: number, data: Buffer | null }>}
 */
function slice_buffers_in_range(chunks, start, end) {
    if (end <= start) {
        // empty read range
        return null;
    }
    if (!chunks || !chunks.length) {
        // null data means that the part is missing.
        return [{ start, end, data: null }];
    }
    let pos = start;
    const buffers = [];
    /** @type {Set<Function>} pool leases already attached to a slice in this call */
    const leased = new Set();
    for (const chunk of chunks) {
        const part = chunk.parts[0];
        const part_range = range_utils.intersection(part.start, part.end, pos, end);
        if (!part_range) {
            if (end <= part.start) {
                // --- start ------------- pos --------- end ---
                //       |                  |             |
                //       |[  buf  ][  buf  ]|             |[  part  ]
                //       |                  |             |
                //       |                  |[  missing  ]|

                // null data means that the part is missing.
                buffers.push({ start: pos, end, data: null });
                pos = end;
                break;
            }

            // In this case, we silently ignore this chunk which might
            // be duplicated if occur.
            // ------ start ------------- pos --------- end ---
            //          |                  |             |
            //          |[  buf  ][  buf  ]|             |
            //          |                  |             |
            //          |   [   part   ]   |             |
            //
            // or
            //
            // All the chunks are on the left of the read range.
            // The missing part will be added at the end of the
            // function.
            // ----- start/pos ------------------------ end ---
            //          |                                |
            // [ part ] |                                |

            continue;
        }

        if (pos < part_range.start) {
            // --- start ------------- pos -------------- end ---
            //       |                  |                  |
            //       |[  buf  ][  buf  ]|         [  part  |  ...  ]
            //       |                  |                  |
            //       |                  |[  mis  ][  buf  ]|

            // null data means that the part is missing.
            buffers.push({ start: pos, end: part_range.start, data: null });
        }

        let buffer_start = part_range.start - part.start;
        let buffer_end = part_range.end - part.start;
        if (part.chunk_offset) {
            buffer_start += part.chunk_offset;
            buffer_end += part.chunk_offset;
        }
        pos = part_range.end;
        const sliced = chunk.data.slice(buffer_start, buffer_end);
        // PERF TEST ONLY (#3): propagate once-only pool lease onto range slices (shared ArrayBuffer).
        const release = chunk.data[DECODE_OUTPUT_RELEASE];
        const discard = chunk.data[DECODE_OUTPUT_DISCARD];
        if (typeof release === 'function') sliced[DECODE_OUTPUT_RELEASE] = release;
        if (typeof discard === 'function') sliced[DECODE_OUTPUT_DISCARD] = discard;
        // Guard (review R1): one lease is once-only, so it must not back two slices. The first slice's
        // write callback would return the buffer to the pool while the second is still queued. Not
        // reachable today (one slice per chunk object, and the pool bypasses the chunk LRU), but if it
        // happens, discard the lease now: the buffer never returns to the pool and GC frees it.
        if (typeof release === 'function') {
            if (leased.has(release)) {
                if (typeof discard === 'function') discard();
            } else {
                leased.add(release);
            }
        }
        buffers.push({ start: part_range.start, end: part_range.end, data: sliced });

        if (pos >= end) break;
    }
    if (pos !== end) {
        // --- start ------------- pos -------------- end ---
        //       |                  |                  |
        //       |[  buf  ][  buf  ]|<-- no more parts |
        //       |                  |                  |
        //       |                  |[    missing     ]|
        //
        // or
        //
        // all chunks are on the left of the read range.
        // ----------------------start/pos ---------- end ---
        //                           |                 |
        //   ... [ part ][ part ] <--|--- last part    |
        //                           |                 |
        //                           |[    missing    ]|

        buffers.push({ start: pos, end, data: null });
    }
    // const buffer = buffer_utils.join(buffers);
    // if (buffer.length !== end - start) {
    //     dbg.error('short buffer from parts',
    //         range_utils.human_range({ start, end }),
    //         'pos', pos, chunks
    //     );
    //     throw new Error('short buffer from parts');
    // }
    return buffers;
}

/**
 * Filters prefetched chunk mappings to those overlapping [read_start, read_end) and
 * clears object_md.prefetched_mappings once all entries are consumed.
 * Returns the filtered chunks and the effective end the caller should use for the read range.
 * When matching mappings exist, effective_end is coverage_end capped to read_end.
 * When there are no mappings or none match, chunks is undefined and effective_end is read_end
 * so the normal DB path is used.
 * @param {Partial<nb.ObjectInfo>} object_md
 * @param {number} read_start - current stream position
 * @param {number} read_end - watermark-based requested end
 * @returns {{ chunks: nb.ChunkInfo[] | undefined, effective_end: number }}
 */
function _take_prefetched_chunks_for_range(object_md, read_start, read_end) {
    const { prefetched_mappings } = object_md;
    if (!prefetched_mappings || !prefetched_mappings.length) return { chunks: undefined, effective_end: read_end };

    let coverage_end = read_start;
    const chunks = prefetched_mappings.filter(chunk_info => {
        const part = chunk_info.parts?.[0];
        if (!part || part.end <= read_start || part.start >= read_end) return false;
        if (part.end > coverage_end) coverage_end = part.end;
        return true;
    });

    object_md.prefetched_mappings = undefined;

    if (!chunks.length) return { chunks: undefined, effective_end: read_end };
    return { chunks, effective_end: Math.min(coverage_end, read_end) };
}

function _get_io_semaphore_size(size) {
    // TODO: Currently we have a gap regarding chunked uploads
    // We assume that the chunked upload will take 1MB
    // This is done as a temporary quick fix and is not a good one
    return _.isNumber(size) ? Math.min(config.IO_STREAM_SEMAPHORE_SIZE_CAP, size) :
        config.IO_STREAM_MINIMAL_SIZE_LOCK;
}

module.exports = ObjectIO;
// PERF TEST ONLY: exported for unit tests
module.exports.slice_buffers_in_range = slice_buffers_in_range;
