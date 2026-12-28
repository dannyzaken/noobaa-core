/* Copyright (C) 2026 NooBaa */
'use strict';

/**
 * PERF PROTOTYPE (RHSTOR-9608), not for merge.
 *
 * ReusableBufferPool keeps large buffers for reuse, instead of a new allocation each time.
 * A new multi-MiB buffer has two costs:
 * - new memory pages: the first write to each page is a page fault.
 * - new V8 "external memory": when it grows enough, V8 starts a major GC.
 *
 * This file only stores and hands out buffers. It does not know who uses them.
 * The rules for when a decoder output may be reused are in decode_output_pool.js.
 *
 * Terms:
 * - base:     the real allocation. Its length is the capacity (a multiple of class_bytes).
 * - view:     what get(size) returns: the first `size` bytes of a base.
 * - lent out: after get(), until release() or discard().
 *
 * Ownership rules:
 * - The caller of get() must call exactly one of these when it is done:
 *     release(view) - nothing references the memory any more, it can be reused.
 *     discard(view) - something may still reference it. Never reuse it, leave it to GC.
 * - A caller that forgets does not leak memory. `lent` is a WeakMap, so GC frees the buffer.
 *   The cost is a lost reuse, and `outstanding` stays too high.
 * - release() and discard() must get the same view object that get() returned. For any other
 *   buffer, or on a second call, they do nothing and return false.
 *
 * Why not BuffersPool from buffer_utils.js? It has one fixed buffer size, get_buffer() is
 * async and waits on a semaphore, and it has no way to give up a buffer without reuse.
 * Here chunk sizes vary, the read path already has its own semaphore, and an aborted
 * HTTP write needs discard().
 */

const config = require('../../config');

class ReusableBufferPool {

    /**
     * @param {{ class_bytes: number, max_idle_bytes: number }} options
     *      class_bytes: capacities are rounded up to a multiple of this
     *      max_idle_bytes: cap on the total size of idle buffers (not on buffers in use)
     */
    constructor({ class_bytes, max_idle_bytes }) {
        this.class_bytes = class_bytes;
        this.max_idle_bytes = max_idle_bytes;
        /**
         * Idle base buffers by capacity. One list per capacity, because with a single list
         * a returned 4 MiB buffer is useless for the next 5 MiB chunk.
         * @type {Map<number, Buffer[]>}
         */
        this.free = new Map();
        /** @type {WeakMap<Buffer, Buffer>} view -> base, only while lent out */
        this.lent = new WeakMap();
        this.idle_bytes = 0;
        this.stats = {
            gets: 0,
            hits: 0, // get() served from an idle buffer
            misses: 0, // get() had to allocate
            releases: 0,
            dropped: 0, // released, but over max_idle_bytes, so left to GC
            discards: 0,
        };
    }

    /**
     * @param {Buffer} view
     * @returns {boolean} true while the view is lent out by this pool
     */
    owns(view) {
        return Boolean(view) && this.lent.has(view);
    }

    /** @returns {number} buffers lent out and not yet released or discarded */
    get outstanding() {
        return this.stats.gets - this.stats.releases - this.stats.discards;
    }

    /**
     * Never waits and never fails for lack of idle buffers: it allocates a new one.
     * The content is not cleared, so the caller must overwrite all `size` bytes.
     * @param {number} size
     * @returns {Buffer} a view of exactly `size` bytes
     */
    get(size) {
        this.stats.gets += 1;
        const capacity = Math.max(1, Math.ceil(size / this.class_bytes)) * this.class_bytes;
        const list = this.free.get(capacity);
        // LIFO: the last buffer returned is the most likely to still be in the CPU cache
        let base = list && list.pop();
        if (base) {
            this.stats.hits += 1;
            this.idle_bytes -= capacity;
        } else {
            this.stats.misses += 1;
            // allocUnsafeSlow and not allocUnsafe: allocUnsafe can return a slice of the small
            // Buffer pool that Node shares between callers. Each base needs its own ArrayBuffer:
            // native code writes into it from another thread, and lease_chunk_slices()
            // finds the chunk of a slice by its ArrayBuffer.
            base = Buffer.allocUnsafeSlow(capacity);
        }
        const view = base.subarray(0, size);
        this.lent.set(view, base);
        return view;
    }

    /**
     * Return a buffer for reuse. Call it only when nothing can read or write the memory.
     * @param {Buffer} view
     * @returns {boolean} true if the buffer was lent out by this pool
     */
    release(view) {
        if (!view) return false;
        const base = this.lent.get(view);
        if (!base) return false;
        this.lent.delete(view);
        this.stats.releases += 1;
        // Integrity tests: a use after release now reads 0xDB bytes, and the object data
        // no longer matches its checksum.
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

    /**
     * Give up a buffer without reuse, because something may still reference it
     * (for example a socket write that was aborted). GC frees it later.
     * @param {Buffer} view
     * @returns {boolean} true if the buffer was lent out by this pool
     */
    discard(view) {
        if (!view || !this.lent.has(view)) return false;
        this.lent.delete(view);
        this.stats.discards += 1;
        return true;
    }
}

/**
 * @param {ReusableBufferPool} pool
 * @param {string} name
 * @returns {string} the pool counters as one log line
 */
function format_stats_line(pool, name) {
    const s = pool.stats;
    return `PERF PROTOTYPE ${name} gets=${s.gets} hits=${s.hits} misses=${s.misses}` +
        ` releases=${s.releases} dropped=${s.dropped} discards=${s.discards}` +
        ` outstanding=${pool.outstanding} idle_bytes=${pool.idle_bytes}`;
}

exports.ReusableBufferPool = ReusableBufferPool;
exports.format_stats_line = format_stats_line;
