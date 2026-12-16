/* Copyright (C) 2016 NooBaa */
'use strict';

const _ = require('lodash');
const buffer_utils = require('./buffer_utils');
const nb_config = require('../../config');

const DEFAULT_MSG_MAGIC = "FramStrm";
const DEFAULT_MAX_MSG_LEN = 64 * 1024 * 1024;
const MAX_SEQ = 256 * 256; // 16 bit

// PERF PROTOTYPE (RHSTOR-9608, CONFIG_JS_N2N_ONREAD_POOL=true): receive path that reads
// N2N frames straight into pooled buffers.
//
// Stock receive path, per 4 MiB block reply:
//   socket 'data' events (~64 KiB each, a new Buffer per read) -> this._buffers list ->
//   extract the frame -> RPC decodes it -> buffer_utils.extract_join() copies the block
//   bytes into one new 4 MiB Buffer. So: many small allocations + one 4 MiB copy + one
//   4 MiB allocation, all garbage after the chunk decode.
//
// On-read path (plain TCP only; Node ignores `onread` on a TLS-wrapped socket):
//   1. ice.js connects with net.connect({ onread: FrameStream.onread_options(...) }).
//   2. Before each socket read, Node calls onread.buffer(): we return _read_target(),
//      i.e. the rest of the current frame header, or the rest of the current message
//      buffer. A read can therefore never cross a frame boundary, and the kernel copies
//      straight into the final buffer (no join).
//   3. When the header is complete, _on_read() takes a message buffer of the frame's
//      length from `pool` (1 MiB size classes) and the next reads fill it.
//   4. When the message is complete, it goes to msg_handler like a stock frame. The block
//      bytes the RPC layer hands to map_client are views on that pooled buffer.
//   5. map_client.read_chunk_data() returns the buffer with pool.release() after the
//      chunk decode (release_frag_input_buffers).
//
// Pool rules: buffers >= POOL_MIN come from per-1 MiB size classes. release() puts one
// back only if it came from the pool and is still checked out (at most once per
// ArrayBuffer). A buffer that is never released is simply collected by GC, so a missed
// release cannot leak the free list; a double release is a no-op.
const ONREAD_PENDING = Symbol('onread_pending');
const ONREAD_MARK = Symbol('onread_mark'); // set on a socket created with onread_options()
const POOL_MIN = 256 * 1024;
const POOL_CLASS = 1024 * 1024;
const POOL_MAX_FREE_PER_CLASS = 64;
const POOL_MAX_FREE_BYTES = 256 * 1024 * 1024;
const pool_free = new Map(); // class size -> ArrayBuffer[]
const pool_out = new WeakSet(); // pooled ArrayBuffers currently checked out (release only these, once)
const pool_stats = { get: 0, reuse: 0, alloc: 0, small: 0, release: 0, dropped: 0, free_bytes: 0 };
const pool = {
    stats: pool_stats,
    /** @param {number} len */
    get(len) {
        pool_stats.get += 1;
        if (len < POOL_MIN) {
            pool_stats.small += 1;
            return Buffer.allocUnsafe(len);
        }
        const size = Math.ceil(len / POOL_CLASS) * POOL_CLASS;
        const list = pool_free.get(size);
        let ab;
        if (list && list.length) {
            pool_stats.reuse += 1;
            ab = list.pop();
            pool_stats.free_bytes -= ab.byteLength;
        } else {
            pool_stats.alloc += 1;
            ab = Buffer.allocUnsafeSlow(size).buffer;
        }
        pool_out.add(ab);
        return Buffer.from(ab);
    },
    /** @param {Buffer} buf any view of a pooled buffer */
    release(buf) {
        const ab = buf && buf.buffer;
        if (!ab || !pool_out.has(ab)) return;
        pool_out.delete(ab);
        pool_stats.release += 1;
        let list = pool_free.get(ab.byteLength);
        if (!list) {
            list = [];
            pool_free.set(ab.byteLength, list);
        }
        if (list.length < POOL_MAX_FREE_PER_CLASS && pool_stats.free_bytes + ab.byteLength <= POOL_MAX_FREE_BYTES) {
            if (nb_config.IO_POOL_POISON) Buffer.from(ab).fill(0xdb);
            list.push(ab);
            pool_stats.free_bytes += ab.byteLength;
        } else {
            pool_stats.dropped += 1;
        }
    },
};

/**
 * message framing for byte streams
 * loosely based on https://tools.ietf.org/html/rfc4571
 * insead of a 16bit length we use a frame header with:
 * - magic string to detect if the stream is out of sync
 * - sequence number to detect if the stream is out of sync
 * - optional message type
 * - 32bit length for messages (to support messages larger than 64KB)
 */
class FrameStream {

    constructor(stream, msg_handler, config) {
        this.stream = stream;
        this.msg_handler = msg_handler || function(msg, msg_type) {
            stream.emit('message', msg, msg_type);
        };
        this._magic = (config && config.magic) || DEFAULT_MSG_MAGIC;
        this._magic_len = this._magic.length;
        this._max_len = (config && config.max_len) || DEFAULT_MAX_MSG_LEN;
        // eslint-disable-next-line no-bitwise
        this._send_seq = (MAX_SEQ * Math.random()) | 0;
        this._recv_seq = NaN;
        this._header_len = this._magic_len + 8;
        this._buffers = [];
        this._buffers_length = 0;
        if (stream[ONREAD_MARK]) {
            // PERF PROTOTYPE (RHSTOR-9608): the socket was created with onread_options(), so there are no 'data' events.
            // the kernel reads straight into this._read_target() (header buffer, then the pooled message buffer).
            this._onread = true;
            this._hdr = Buffer.allocUnsafe(this._header_len);
            this._hdr_pos = 0;
            this._msg = null;
            this._msg_pos = 0;
            this._msg_len = 0;
            this._msg_type = 0;
            const pending = stream[ONREAD_PENDING] || [];
            stream[ONREAD_PENDING] = null;
            for (const b of pending) this._on_data_copy(b);
        } else {
            stream.on('data', data => this._on_data(data));
        }
    }

    /**
     * PERF PROTOTYPE (RHSTOR-9608) (CONFIG_JS_N2N_ONREAD_POOL=true, plain TCP only).
     * net.connect() options that make the socket read directly into the frame stream buffers.
     * Each read is bounded to the rest of the current header or message, so a read never crosses a frame.
     * @param {() => any} get_stream returns the socket (once created)
     */
    static onread_options(get_stream) {
        const scratch = Buffer.allocUnsafe(64 * 1024);
        const fs_of = () => {
            const s = get_stream();
            return s && s.frame_stream && s.frame_stream._onread ? s.frame_stream : null;
        };
        // the buffer handed to the next read: a frame target (zero copy) or the scratch buffer.
        // Node asks for the first buffer when the socket is created (before the frame stream exists),
        // so data can also land in scratch - then it goes through the copy path.
        let last = null;
        return {
            buffer: () => {
                const fs = fs_of();
                last = fs ? fs._read_target() : scratch;
                return last;
            },
            callback: (nread, buf) => {
                const s = get_stream();
                const fs = fs_of();
                if (fs && buf === last && buf !== scratch) {
                    fs._on_read(nread, buf);
                } else if (fs) {
                    fs._on_data_copy(buf.subarray(0, nread));
                } else if (s) {
                    // data before the frame stream exists (should not happen): keep a copy for the constructor
                    s[ONREAD_PENDING] = s[ONREAD_PENDING] || [];
                    s[ONREAD_PENDING].push(Buffer.from(buf.subarray(0, nread)));
                }
            },
        };
    }

    _read_target() {
        if (this._msg) return this._msg.subarray(this._msg_pos, this._msg_len);
        return this._hdr.subarray(this._hdr_pos);
    }

    // copy path for data that arrived before the frame stream was attached, or via scratch
    _on_data_copy(data) {
        let pos = 0;
        while (pos < data.length) {
            const target = this._read_target();
            const n = Math.min(target.length, data.length - pos);
            data.copy(target, 0, pos, pos + n);
            pos += n;
            this._on_read(n, target);
        }
    }

    _on_read(nread, buf) {
        if (this._msg) {
            this._msg_pos += nread;
            if (this._msg_pos < this._msg_len) return;
            const msg = this._msg;
            this._msg = null;
            // odd-sized payloads: hand a precise subarray (msg may be a larger pooled class buffer)
            this.msg_handler([msg.subarray(0, this._msg_len)], this._msg_type);
            return;
        }
        this._hdr_pos += nread;
        if (this._hdr_pos < this._header_len) return;
        this._hdr_pos = 0;
        const hdr = this._hdr;
        const magic = hdr.toString('latin1', 0, this._magic_len);
        if (magic !== this._magic) {
            this.stream.emit('error', new Error('received magic mismatch ' + magic + ' expected ' + this._magic));
            return;
        }
        const seq = hdr.readUInt16BE(this._magic_len);
        if (!isNaN(this._recv_seq)) {
            let recv_seq = this._recv_seq + 1;
            if (recv_seq >= MAX_SEQ) recv_seq = 0;
            if (recv_seq !== seq) {
                this.stream.emit('error', new Error('received seq mismatch ' + seq + ' expected ' + recv_seq));
                return;
            }
        }
        this._recv_seq = seq;
        this._msg_type = hdr.readUInt16BE(this._magic_len + 2);
        const msg_len = hdr.readUInt32BE(this._magic_len + 4);
        if (msg_len > this._max_len) {
            this.stream.emit('error', new Error('received message too big ' + msg_len + ' expected up to ' + this._max_len));
            return;
        }
        if (msg_len === 0) {
            this.msg_handler([], this._msg_type);
            return;
        }
        this._msg_len = msg_len;
        this._msg_pos = 0;
        this._msg = FrameStream.pool.get(msg_len);
    }

    /**
     * support iovecs
     */
    send_message(buffers, message_type_code_16bit) {
        try {
            this._send_message(buffers, message_type_code_16bit);
        } catch (err) {
            this.stream.emit('error', err);
            throw err;
        }
    }

    /**
     * optimized version of send_message - without try-catch that forces v8 deoptimization
     */
    _send_message(buffers, message_type_code_16bit) {
        const msg_len = _.sumBy(buffers, 'length');
        if (msg_len > this._max_len) {
            throw new Error('message too big' + msg_len);
        }
        const msg_header = Buffer.allocUnsafe(this._header_len);
        msg_header.write(this._magic, 0, this._magic_len, 'ascii');
        msg_header.writeUInt16BE(this._send_seq, this._magic_len);
        msg_header.writeUInt16BE(message_type_code_16bit || 0, this._magic_len + 2);
        msg_header.writeUInt32BE(msg_len, this._magic_len + 4);
        this._send_seq += 1;
        if (this._send_seq >= MAX_SEQ) {
            this._send_seq = 0;
        }

        // when writing we ignore 'false' return value
        // that indicates that the internal buffer is full, since the data here
        // is already in memory waiting to be sent, so we don't really need
        // another level of buffering and just prefer to push it forward.
        //
        // in addition, we also don't pass a callback function to write,
        // because we prefer the errors to be handled by the stream error event.
        //
        // we tried to use stream.cork()/uncork() surrounding the writes,
        // but there was no noticeable effect.
        this.stream.write(msg_header);
        for (let i = 0; i < buffers.length; ++i) {
            this.stream.write(buffers[i]);
        }
    }

    _on_data(data) {
        this._buffers.push(data);
        this._buffers_length += data.length;
        let run = true;
        while (run) {
            // read the message header if not already read
            if (!this._msg_header) {

                // check if we have enough bytes to extract the header
                if (this._buffers_length < this._header_len) {
                    run = false;
                    return;
                }

                this._buffers_length -= this._header_len;
                this._msg_header = buffer_utils.extract_join(this._buffers, this._header_len);
                const magic = this._msg_header.slice(0, this._magic_len).toString();
                const seq = this._msg_header.readUInt16BE(this._magic_len);

                // verify the magic
                if (magic !== this._magic) {
                    this.stream.emit('error', new Error('received magic mismatch ' +
                        magic + ' expected ' + this._magic));
                    run = false;
                    return;
                }

                // verify the sequence
                if (isNaN(this._recv_seq)) {
                    this._recv_seq = seq;
                } else {
                    let recv_seq = this._recv_seq + 1;
                    if (recv_seq >= MAX_SEQ) {
                        recv_seq = 0;
                    }
                    if (recv_seq === seq) {
                        this._recv_seq = seq;
                    } else {
                        this.stream.emit('error', new Error('received seq mismatch ' +
                            seq + ' expected ' + (this._recv_seq + 1)));
                        run = false;
                        return;
                    }
                }
            }

            // get the expected message length from the header
            const msg_len = this._msg_header.readUInt32BE(this._magic_len + 4);

            // verify it doesn't exceed the maximum to avoid errors
            // that will cost in lots of memory
            if (msg_len > this._max_len) {
                this.stream.emit('error', new Error('received message too big ' +
                    msg_len + ' expected up to ' + this._max_len));
                run = false;
                return;
            }

            // check if we have enough bytes to extract the message
            if (this._buffers_length < msg_len) {
                run = false;
                return;
            }

            // got a complete message, remove the previous header and emit
            this._buffers_length -= msg_len;
            const msg = buffer_utils.extract(this._buffers, msg_len);
            const msg_type = this._msg_header.readUInt16BE(this._magic_len + 2);
            this._msg_header = null;
            this.msg_handler(msg, msg_type);
        }
    }
}

FrameStream.pool = pool; // PERF PROTOTYPE (RHSTOR-9608)
FrameStream.ONREAD_MARK = ONREAD_MARK; // PERF PROTOTYPE (RHSTOR-9608)

module.exports = FrameStream;
