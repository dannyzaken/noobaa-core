/* Copyright (C) 2026 NooBaa */
'use strict';

/**
 * PERF PROTOTYPE (RHSTOR-9608): reuse the buffers that endpoint-side block
 * reads (the CephFS delegate here; the RADOS block store prototype on another
 * branch) fill, instead of a fresh allocation per block. A fresh multi-MiB buffer
 * means new pages (the first write to each page faults) and new external memory
 * (which drives V8 major GCs). Off by default (config.BLOCK_READ_BUFFER_POOL).
 *
 * Flow for one block (CephFS delegate):
 *   1. block_store_fs_delegate._read_verified() takes get(block_md.size) and
 *      nb_native readFile fills it on a libuv thread (options.buffer).
 *   2. The buffer becomes frag.data and goes through the native chunk decoder,
 *      which always writes its output to a different buffer (decrypt + uncompress),
 *      so after the decode nothing references the frag buffer.
 *   3. map_client.read_chunk_data() calls release_frag_buffers() after a
 *      successful decode, and the buffer goes back to the free list.
 * The chunk read LRU caches chunk.data (the decoder output), never frag buffers,
 * so this pool is safe with the LRU on.
 *
 * Ownership rule: a buffer from get() is returned with release() only by the
 * code that saw the read complete and the chunk decode finish
 * (map_client.read_chunk_data). Error and timeout paths never release: a
 * timed-out read may still be writing into the buffer, so it is dropped and
 * left to GC.
 *
 * get(size) returns a view of exactly `size` bytes on a base buffer whose
 * capacity is `size` rounded up to the class size. release() of anything that
 * did not come from get() is a no-op, so callers can release unconditionally.
 *
 * The same class also backs the decode output pool (util/decode_output_pool.js).
 * Free lists are per size class, so 4 MiB and 8 MiB chunks never share one.
 */

const config = require('../../config');

class BlockReadBufferPool {

    /**
     * @param {{ class_bytes?: number, max_idle_bytes?: number }} [options]
     */
    constructor(options = {}) {
        this.class_bytes = options.class_bytes || config.BLOCK_READ_BUFFER_POOL_CLASS_BYTES;
        this.max_idle_bytes = options.max_idle_bytes ?? config.BLOCK_READ_BUFFER_POOL_MAX_IDLE_BYTES;
        /** @type {Map<number, Buffer[]>} capacity -> idle base buffers */
        this.free = new Map();
        /** @type {WeakMap<Buffer, Buffer>} view -> base, only while lent out */
        this.lent = new WeakMap();
        this.idle_bytes = 0;
        this.stats = { gets: 0, hits: 0, misses: 0, releases: 0, dropped: 0, discards: 0 };
    }

    /**
     * @param {Buffer} view
     * @returns {boolean} true while the view is lent out by this pool
     */
    owns(view) {
        return Boolean(view) && this.lent.has(view);
    }

    /**
     * Forget a lent buffer without reusing it (something may still reference
     * it, e.g. an aborted write). It is left to GC.
     * @param {Buffer} view
     * @returns {boolean} true if the buffer was a pooled one
     */
    discard(view) {
        if (!view || !this.lent.has(view)) return false;
        this.lent.delete(view);
        this.stats.discards += 1;
        return true;
    }

    /** lent out and not yet released or discarded */
    get outstanding() {
        return this.stats.gets - this.stats.releases - this.stats.discards;
    }

    /**
     * @param {number} size
     * @returns {Buffer}
     */
    get(size) {
        this.stats.gets += 1;
        const capacity = Math.max(1, Math.ceil(size / this.class_bytes)) * this.class_bytes;
        const list = this.free.get(capacity);
        let base = list && list.pop();
        if (base) {
            this.stats.hits += 1;
            this.idle_bytes -= capacity;
        } else {
            this.stats.misses += 1;
            // allocUnsafeSlow: never a slice of the shared small-buffer pool,
            // because native code writes into it off the main thread.
            base = Buffer.allocUnsafeSlow(capacity);
        }
        const view = base.subarray(0, size);
        this.lent.set(view, base);
        return view;
    }

    /**
     * @param {Buffer} view
     * @returns {boolean} true if the buffer was a pooled one
     */
    release(view) {
        if (!view) return false;
        const base = this.lent.get(view);
        if (!base) return false;
        this.lent.delete(view);
        this.stats.releases += 1;
        // PERF PROTOTYPE: integrity runs poison released memory so a use after
        // release shows up as 0xDB bytes in the object data.
        if (config.IO_POOL_POISON) base.fill(0xdb);
        if (this.idle_bytes + base.length > this.max_idle_bytes) {
            this.stats.dropped += 1;
            return true;
        }
        let list = this.free.get(base.length);
        if (!list) {
            list = [];
            this.free.set(base.length, list);
        }
        list.push(base);
        this.idle_bytes += base.length;
        return true;
    }
}

let instance;
let stats_timer;

/**
 * @returns {BlockReadBufferPool|null} the process pool, or null when disabled
 */
function get_pool() {
    if (!config.BLOCK_READ_BUFFER_POOL) return null;
    if (!instance) {
        instance = new BlockReadBufferPool();
        console.log(`PERF PROTOTYPE read-buffer-pool enabled class_bytes=${instance.class_bytes}` +
            ` max_idle_bytes=${instance.max_idle_bytes}`);
        if (config.BLOCK_READ_BUFFER_POOL_STATS_INTERVAL_MS > 0) {
            stats_timer = setInterval(() => console.log(format_stats_line(instance)),
                config.BLOCK_READ_BUFFER_POOL_STATS_INTERVAL_MS);
            stats_timer.unref();
        }
    }
    return instance;
}

/**
 * @param {Buffer} buf
 */
function release(buf) {
    if (instance && buf) instance.release(buf);
}

/**
 * @param {BlockReadBufferPool} pool
 * @param {string} [name]
 */
function format_stats_line(pool, name = 'read-buffer-pool') {
    const s = pool.stats;
    return `PERF PROTOTYPE ${name} gets=${s.gets} hits=${s.hits} misses=${s.misses}` +
        ` releases=${s.releases} dropped=${s.dropped} discards=${s.discards}` +
        ` outstanding=${pool.outstanding} idle_bytes=${pool.idle_bytes}`;
}

exports.BlockReadBufferPool = BlockReadBufferPool;
exports.get_pool = get_pool;
exports.release = release;
exports.format_stats_line = format_stats_line;
