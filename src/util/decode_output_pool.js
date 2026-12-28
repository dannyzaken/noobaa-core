/* Copyright (C) 2026 NooBaa */
'use strict';

/**
 * PERF PROTOTYPE (RHSTOR-9608), not for merge: reuse the chunk decoder output on S3 GET.
 * Full design, results and limitations: docs/design/decode-output-pool-prototype.md
 *
 * Stock: for each chunk (usually 3-5 MiB) the native decoder mallocs the plaintext and
 * hands it to JS as a new external Buffer. After the HTTP write it is garbage.
 *
 * With CONFIG_JS_DECODE_OUTPUT_POOL=true, one S3 GET works like this:
 *
 *   1. s3_get_object    sets params.decode_output_writer: "I will write with pipe_releasing()".
 *      namespace_nb     turns it into params.allow_decode_output_pool. Any other reader
 *                       (copy, replication, internal reads) gets stock buffers.
 *   2. map_client       decode_chunk() gets a buffer of chunk.size from the pool and lends it
 *                       to the native decoder as chunk.decode_output.
 *      native           uncompresses straight into it, and sets chunk.data to it.
 *                       If it cannot use the buffer, it returns a stock buffer, and
 *                       decode_chunk() releases the pooled one at once.
 *   3. object_io        read_object() slices the chunks to the requested range.
 *                       lease_chunk_slices() links each slice to its chunk buffer (a "lease")
 *                       and clears chunk.data. Now only the slices reference the buffer.
 *   4. s3_get_object    pipe_releasing() writes each slice to the HTTP response, and settles
 *                       the slice in the res.write callback.
 *   5. settle_slice()   when all the slices of a chunk are settled:
 *                       all written OK -> release, the pool reuses the buffer.
 *                       any failure    -> discard, GC frees it. A socket write that did not
 *                                         finish may still read the memory.
 *
 * The rule behind all of this: a buffer goes back to the pool only after proof that nobody
 * uses it (the write callback). In every other case it is discarded, or simply forgotten.
 * A mistake in that direction costs one allocation. A mistake in the other direction
 * sends the data of one object to the client of another object.
 *
 * Pooled reads skip the chunk read LRU (map_client.read_chunk). The LRU would keep a
 * reference to a buffer that the pool gives to another chunk.
 */

const config = require('../../config');
const { ReusableBufferPool, format_stats_line } = require('./reusable_buffer_pool');

const stats = {
    decodes: 0, // decodes with the output in a pooled buffer
    fallbacks: 0, // a buffer was lent, but native did not use it (old addon, unsupported chunk) or the decode failed
    leased_chunks: 0,
    slices: 0,
    released_after_write: 0, // the normal end of a lease
    released_unsliced: 0, // released without a lease: no slice in the range, or the read failed
    lease_drops: 0, // a slice failed or was aborted, so the buffer was discarded
};

/**
 * The state of one pooled chunk buffer from the slicing until its last write.
 * data: the view from the pool. refs: slices not settled yet. failed: any slice was not written OK.
 * @typedef {{ data: Buffer, refs: number, failed: boolean }} ChunkLease
 */

/**
 * slice -> the lease of its chunk buffer. The key is the slice object itself, so it works
 * only if the stream delivers the same Buffer object that was pushed (see pipe_releasing).
 * @type {WeakMap<Buffer, ChunkLease>}
 */
const slice_leases = new WeakMap();

/** @type {ReusableBufferPool} one pool per process, created on first use */
let instance;
let stats_timer;

/**
 * @returns {ReusableBufferPool|null} the process pool, or null when disabled
 */
function get_pool() {
    if (!config.DECODE_OUTPUT_POOL) return null;
    if (!instance) {
        instance = new ReusableBufferPool({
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

/**
 * @returns {string} the pool and lease counters as one log line
 */
function format_decode_stats_line() {
    const s = stats;
    return format_stats_line(instance, 'decode-output-pool') +
        ` decodes=${s.decodes} fallbacks=${s.fallbacks} leased_chunks=${s.leased_chunks}` +
        ` slices=${s.slices} released_after_write=${s.released_after_write}` +
        ` released_unsliced=${s.released_unsliced} lease_drops=${s.lease_drops}`;
}

/**
 * Can the native decoder write this chunk into a lent buffer?
 * Only encrypted snappy chunks with a single data frag, no EC and no LRC. This is what the
 * default tier config creates. Digests may be on or off.
 * It must stay in line with use_decode_output in src/native/chunk/coder.cpp. If this
 * returns true for a chunk that native does not support, the read is still correct, but
 * each decode takes a buffer for nothing (counted in stats.fallbacks).
 * @param {nb.Chunk} chunk
 * @returns {boolean}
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
 * For a failed read: return the chunk buffers that were already decoded.
 * It is safe to reuse them. The decodes are finished, and no slice left read_object().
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
 * Create one lease per pooled chunk buffer, shared by the slices that point into it.
 *
 * A slice is matched to its chunk by ArrayBuffer, because every pool buffer has its own.
 * chunk.data is cleared, so from here only the slices reference the buffer.
 * A pooled chunk without any slice in the range is released at once.
 * Chunks and slices that are not pooled are ignored.
 *
 * Today slice_buffers_in_range() creates one slice per chunk entry, so refs starts at 1.
 * The count is here so that slicing a chunk into several buffers stays safe.
 *
 * @param {nb.Chunk[]} chunks
 * @param {Array<{ data: Buffer | null }>} buffers the slices from slice_buffers_in_range().
 *      data is null for a missing part of a partial object.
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
 * @returns {boolean} true if the slice is part of a pooled chunk and not settled yet
 */
function has_lease(slice) {
    return Boolean(slice) && slice_leases.has(slice);
}

/**
 * Mark one slice as done. The last slice of the chunk decides what happens to the buffer:
 * release if all the slices were written OK, discard otherwise.
 * Does nothing for a slice without a lease, or on a second call for the same slice.
 * @param {Buffer} slice
 * @param {boolean} ok true only when the write callback reported success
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
 * src.pipe(dest), plus a write callback that settles each leased slice.
 *
 * Why not pipe()? It gives no signal when dest is done with a specific buffer.
 * The flowing mode and the pause/drain handling are the same as in pipe(), so src keeps
 * its read-ahead. (An earlier version waited for each write before the next read, and cost
 * about 5% of the throughput.)
 *
 * When dest closes, the writes in flight are settled as failed, so their buffers are never
 * reused. A late callback is then ignored, because the slice is no longer in `inflight`.
 *
 * Like pipe(), it does not handle src errors. s3_get_object destroys the response on error.
 *
 * @param {import('stream').Readable} src must not use setEncoding(). In flowing mode each
 *      'data' event then has the exact Buffer that was pushed, which slice_leases needs.
 * @param {import('stream').Writable} dest
 * @returns {import('stream').Writable} dest
 */
function pipe_releasing(src, dest) {
    /** @type {Set<Buffer>} leased slices with a write callback that did not run yet */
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
 * Settle as failed the slices that will never be written, when a reader is aborted.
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
