/* Copyright (C) 2026 NooBaa */
'use strict';

/**
 * PERF PROTOTYPE (RHSTOR-9608): pooled chunk decoder output for the S3 GET path.
 *
 * Stock: the native decoder mallocs the chunk plaintext and hands it to JS as a
 * new external Buffer, one per chunk (up to 4 MiB), garbage after the HTTP write.
 *
 * With CONFIG_JS_DECODE_OUTPUT_POOL=true, for one S3 GET:
 *   1. s3_get_object sets params.decode_output_writer; namespace_nb passes
 *      allow_decode_output_pool only for that consumer. Every other reader
 *      (copy, replication, internal reads) gets stock buffers.
 *   2. map_client.decode_chunk lends a pooled buffer of chunk.size to the native
 *      decoder (chunk.decode_output). Native holds its own strong reference during
 *      the async work and writes the plaintext into it (snappy uncompress straight
 *      into the target). If native cannot use it (unsupported shape, old addon),
 *      the buffer goes straight back and the stock output is used.
 *   3. object_io.read_object slices the decoded chunks to the requested range
 *      (one chunk can back several slices, e.g. parts that share a chunk through
 *      dedup) and lease_chunk_slices() turns each pooled chunk into a refcounted
 *      lease over its slices, then clears chunk.data. From here only the slices
 *      reference the buffer.
 *   4. The ObjectReadable stream keeps its stock read-ahead. pipe_releasing() is
 *      src.pipe(res) with the same flowing mode and backpressure, except that a
 *      leased slice is written with a callback that settles it.
 *   5. When the last slice of a chunk settles OK, the buffer goes back to the pool.
 *      If any slice fails, is aborted, or is never written (client disconnect,
 *      reader destroyed), the buffer is discarded: left to GC, never reused,
 *      because a socket write may still read from it.
 *
 * Pooled reads skip the chunk read LRU: the LRU would keep a reference to a
 * buffer that the pool hands out again. Keeping the LRU would need a refcounted
 * lease shared with the cache.
 *
 * Off by default (config.DECODE_OUTPUT_POOL).
 */

const config = require('../../config');
const { BlockReadBufferPool, format_stats_line } = require('./block_read_buffer_pool');

const stats = {
    decodes: 0, // decodes whose output landed in a pooled buffer
    fallbacks: 0, // native did not use it (old addon, unsupported shape) or decode error
    leased_chunks: 0,
    slices: 0,
    released_after_write: 0,
    released_unsliced: 0, // pooled chunk with no slice in the range, or read error
    lease_drops: 0, // a slice failed / aborted: buffer discarded
};

/**
 * @typedef {{ data: Buffer, refs: number, failed: boolean }} ChunkLease
 */

/** @type {WeakMap<Buffer, ChunkLease>} slice -> lease of its chunk buffer */
const slice_leases = new WeakMap();

/** @type {BlockReadBufferPool} */
let instance;
let stats_timer;

/**
 * @returns {BlockReadBufferPool|null} the process pool, or null when disabled
 */
function get_pool() {
    if (!config.DECODE_OUTPUT_POOL) return null;
    if (!instance) {
        instance = new BlockReadBufferPool({
            class_bytes: config.DECODE_OUTPUT_POOL_CLASS_BYTES,
            max_idle_bytes: config.DECODE_OUTPUT_POOL_MAX_IDLE_BYTES,
        });
        console.log(`PERF PROTOTYPE decode-output-pool enabled class_bytes=${instance.class_bytes}` +
            ` max_idle_bytes=${instance.max_idle_bytes} poison=${Boolean(config.IO_POOL_POISON)}`);
        if (config.DECODE_OUTPUT_POOL_STATS_INTERVAL_MS > 0) {
            stats_timer = setInterval(() => console.log(format_decode_stats_line()),
                config.DECODE_OUTPUT_POOL_STATS_INTERVAL_MS);
            stats_timer.unref();
        }
    }
    return instance;
}

function format_decode_stats_line() {
    const s = stats;
    return format_stats_line(instance, 'decode-output-pool') +
        ` decodes=${s.decodes} fallbacks=${s.fallbacks} leased_chunks=${s.leased_chunks}` +
        ` slices=${s.slices} released_after_write=${s.released_after_write}` +
        ` released_unsliced=${s.released_unsliced} lease_drops=${s.lease_drops}`;
}

/**
 * Narrow native fast path: encrypted snappy, single data frag, no EC/LRC.
 * Digests are optional (checked over the output when set).
 * @param {nb.Chunk} chunk
 */
function can_use(chunk) {
    const cfg = chunk.chunk_coder_config;
    return Boolean(
        cfg &&
        cfg.cipher_type === 'aes-256-gcm' &&
        cfg.compress_type === 'snappy' &&
        (cfg.data_frags || 1) === 1 &&
        !(cfg.parity_frags > 0) &&
        !(cfg.lrc_frags > 0) &&
        chunk.size > 0
    );
}

/**
 * After a failed read the slices never left read_object: return the decoded
 * chunk buffers (the decodes are finished) and clear chunk.data.
 * @param {nb.Chunk[]} chunks
 */
function release_chunks(chunks) {
    const pool = instance;
    if (!pool || !chunks) return;
    for (const chunk of chunks) {
        if (pool.release(chunk.data)) {
            stats.released_unsliced += 1;
            chunk.data = undefined;
        }
    }
}

/**
 * Turn each pooled chunk buffer into a refcounted lease over the slices that
 * point into it. A pool base buffer is never shared, so a slice belongs to the
 * chunk with the same ArrayBuffer. chunk.data is cleared, so after this only
 * the slices reference the buffer.
 * @param {nb.Chunk[]} chunks
 * @param {Array<{ data: Buffer | null }>} buffers
 */
function lease_chunk_slices(chunks, buffers) {
    const pool = instance;
    if (!pool || !chunks) return;
    /** @type {Map<ArrayBufferLike, { data: Buffer, slices: Buffer[] }>} */
    const by_ab = new Map();
    for (const chunk of chunks) {
        const data = chunk.data;
        if (!pool.owns(data)) continue;
        by_ab.set(data.buffer, { data, slices: [] });
        chunk.data = undefined;
    }
    if (!by_ab.size) return;
    for (const b of buffers || []) {
        const entry = b.data && by_ab.get(b.data.buffer);
        if (entry) entry.slices.push(b.data);
    }
    for (const { data, slices } of by_ab.values()) {
        if (!slices.length) {
            pool.release(data);
            stats.released_unsliced += 1;
            continue;
        }
        stats.leased_chunks += 1;
        stats.slices += slices.length;
        /** @type {ChunkLease} */
        const lease = { data, refs: slices.length, failed: false };
        for (const slice of slices) slice_leases.set(slice, lease);
    }
}

/**
 * @param {Buffer} slice
 */
function has_lease(slice) {
    return Boolean(slice) && slice_leases.has(slice);
}

/**
 * Settle one slice. ok=true only when its write completed. The chunk buffer
 * is released when the last slice settles and all were ok, else discarded.
 * Settling a slice twice or a slice without a lease is a no-op.
 * @param {Buffer} slice
 * @param {boolean} ok
 * @returns {boolean} true if the slice had a lease
 */
function settle_slice(slice, ok) {
    const lease = slice && slice_leases.get(slice);
    if (!lease) return false;
    slice_leases.delete(slice);
    if (!ok) lease.failed = true;
    lease.refs -= 1;
    if (lease.refs > 0) return true;
    const pool = instance;
    if (lease.failed) {
        stats.lease_drops += 1;
        if (pool) pool.discard(lease.data);
    } else if (pool && pool.release(lease.data)) {
        stats.released_after_write += 1;
    }
    lease.data = undefined;
    return true;
}

/**
 * Like src.pipe(dest) (same flowing mode and drain backpressure, so the same
 * read-ahead as stock), but a leased slice is written with a callback that
 * settles it. When dest closes, writes still in flight are dropped (their
 * buffers are never reused); a late callback is ignored.
 * In flowing mode each 'data' chunk is the exact Buffer that was pushed.
 * @param {import('stream').Readable} src
 * @param {import('stream').Writable} dest
 */
function pipe_releasing(src, dest) {
    /** @type {Set<Buffer>} */
    const inflight = new Set();
    let waiting_drain = false;
    let closed = false;

    const on_drain = () => {
        waiting_drain = false;
        if (!closed) src.resume();
    };
    const on_data = buf => {
        if (closed || dest.destroyed || dest.writableEnded) {
            settle_slice(buf, false);
            return;
        }
        let ret;
        if (has_lease(buf)) {
            inflight.add(buf);
            ret = dest.write(buf, err => {
                if (inflight.delete(buf)) settle_slice(buf, !err);
            });
        } else {
            ret = dest.write(buf);
        }
        if (ret === false && !waiting_drain) {
            waiting_drain = true;
            src.pause();
            dest.once('drain', on_drain);
        }
    };
    const on_end = () => {
        src.removeListener('data', on_data);
        dest.end();
    };
    const on_close = () => {
        closed = true;
        src.removeListener('data', on_data);
        src.removeListener('end', on_end);
        dest.removeListener('drain', on_drain);
        for (const buf of inflight) settle_slice(buf, false);
        inflight.clear();
    };

    dest.once('close', on_close);
    src.on('end', on_end);
    src.on('data', on_data);
    return dest;
}

/**
 * Discard the leases of slices that will never be written (aborted reader).
 * @param {Iterable<Buffer|null|undefined>} slices
 */
function drop_slices(slices) {
    for (const slice of slices) settle_slice(slice, false);
}

exports.stats = stats;
exports.get_pool = get_pool;
exports.can_use = can_use;
exports.release_chunks = release_chunks;
exports.lease_chunk_slices = lease_chunk_slices;
exports.has_lease = has_lease;
exports.settle_slice = settle_slice;
exports.drop_slices = drop_slices;
exports.pipe_releasing = pipe_releasing;
exports.format_decode_stats_line = format_decode_stats_line;
