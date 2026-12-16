/* Copyright (C) 2026 NooBaa */
'use strict';

// PERF PROTOTYPE (RHSTOR-9608): ObjectIO._read_object_stream_ahead (config.IO_READ_AHEAD_WINDOWS).
// read_object is stubbed: each window returns its bytes after a random delay, so windows finish
// out of order and the tests check ordering, the concurrency bound, errors, abort and the
// semaphore accounting.

const mocha = require('mocha');
const assert = require('assert');
const config = require('../../../../config');
const semaphore = require('../../../util/semaphore');
const ObjectIO = require('../../../sdk/object_io');

const KB = 1024;
const WINDOW = 64 * KB;

function byte_at(pos) {
    return (pos * 31 + 7) % 251;
}

function expected_bytes(start, end) {
    const b = Buffer.alloc(end - start);
    for (let i = 0; i < b.length; i++) b[i] = byte_at(start + i);
    return b;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @param {{ size: number, sem_cap?: number, delay?: (start: number) => number,
 *      fail_at?: number, missing?: number[] }} opts
 */
function make_io(opts) {
    const io = new ObjectIO();
    io._io_buffers_sem = new semaphore.Semaphore(opts.sem_cap || 64 * WINDOW);
    io.stats = { calls: [], inflight: 0, max_inflight: 0 };
    io.read_object = async params => {
        io.stats.calls.push([params.start, params.end]);
        assert.strictEqual(params.allow_decode_output_pool, false);
        io.stats.inflight += 1;
        io.stats.max_inflight = Math.max(io.stats.max_inflight, io.stats.inflight);
        try {
            await sleep(opts.delay ? opts.delay(params.start) : Math.floor(Math.random() * 15));
            if (opts.fail_at !== undefined && params.start === opts.fail_at) {
                throw new Error('injected read error at ' + params.start);
            }
            if (opts.missing && opts.missing.includes(params.start)) {
                return [{ start: params.start, end: params.end }]; // a missing part (no data)
            }
            // two buffers per window, to check that pending keeps their order
            const mid = params.start + Math.floor((params.end - params.start) / 2);
            return [
                { data: expected_bytes(params.start, mid) },
                { data: expected_bytes(mid, params.end) },
            ];
        } finally {
            io.stats.inflight -= 1;
        }
    };
    return io;
}

function make_params(size, extra) {
    return {
        object_md: { size },
        start: 0,
        end: size,
        watermark: WINDOW,
        client: undefined,
        ...extra,
    };
}

async function read_all(readable, delay_per_chunk = 0) {
    const parts = [];
    for await (const chunk of readable) {
        parts.push(chunk);
        if (delay_per_chunk) await sleep(delay_per_chunk);
    }
    return Buffer.concat(parts);
}

mocha.describe('ObjectIO read-ahead stream (IO_READ_AHEAD_WINDOWS)', function() {
    this.timeout(20000); // eslint-disable-line no-invalid-this

    const saved = config.IO_READ_AHEAD_WINDOWS;
    mocha.afterEach(() => { config.IO_READ_AHEAD_WINDOWS = saved; });

    for (const k of [1, 2, 4]) {
        mocha.it(`k=${k}: returns all bytes in order although windows finish out of order`, async function() {
            config.IO_READ_AHEAD_WINDOWS = k;
            const size = 10 * WINDOW + 1234;
            const io = make_io({ size });
            const out = await read_all(io.read_object_stream(make_params(size)));
            assert.ok(out.equals(expected_bytes(0, size)));
            assert.strictEqual(io.stats.calls.length, 11);
            assert.ok(io.stats.max_inflight <= 1 + k, `max inflight ${io.stats.max_inflight} > ${1 + k}`);
            assert.strictEqual(io._io_buffers_sem.value, 64 * WINDOW, 'semaphore fully released');
        });
    }

    mocha.it('reads ahead: with a slow consumer, 1 + k windows are in flight', async function() {
        config.IO_READ_AHEAD_WINDOWS = 3;
        const size = 12 * WINDOW;
        const io = make_io({ size, delay: () => 30 });
        const out = await read_all(io.read_object_stream(make_params(size)), 20);
        assert.ok(out.equals(expected_bytes(0, size)));
        assert.strictEqual(io.stats.max_inflight, 4);
    });

    mocha.it('a sub-range read (start/end) returns exactly that range', async function() {
        config.IO_READ_AHEAD_WINDOWS = 2;
        const size = 8 * WINDOW;
        const io = make_io({ size });
        const params = make_params(size, { start: WINDOW + 100, end: 5 * WINDOW + 7 });
        const out = await read_all(io.read_object_stream(params));
        assert.ok(out.equals(expected_bytes(WINDOW + 100, 5 * WINDOW + 7)));
    });

    mocha.it('an error in a later window fails the stream only after the data before it', async function() {
        config.IO_READ_AHEAD_WINDOWS = 4;
        const size = 8 * WINDOW;
        // window 3 fails fast, the windows before it are slow: the error is held until they are delivered
        const io = make_io({ size, fail_at: 3 * WINDOW, delay: start => (start < 3 * WINDOW ? 40 : 1) });
        const readable = io.read_object_stream(make_params(size));
        const parts = [];
        await assert.rejects(async () => {
            for await (const chunk of readable) parts.push(chunk);
        }, /injected read error/);
        const got = Buffer.concat(parts);
        assert.ok(got.equals(expected_bytes(0, 3 * WINDOW)), `got ${got.length} bytes`);
        await sleep(100);
        assert.strictEqual(io._io_buffers_sem.value, 64 * WINDOW, 'semaphore fully released');
    });

    mocha.it('destroy: windows still waiting for a permit never read; nothing is pushed after', async function() {
        config.IO_READ_AHEAD_WINDOWS = 4;
        const size = 20 * WINDOW;
        // the semaphore admits 2 windows at a time, so 3 of the 5 started windows wait for a permit
        const io = make_io({ size, sem_cap: 2 * WINDOW, delay: () => 30 });
        const readable = io.read_object_stream(make_params(size));
        const first = await new Promise(resolve => readable.once('data', resolve));
        assert.ok(first.equals(expected_bytes(0, first.length)));
        readable.destroy();
        const calls_at_destroy = io.stats.calls.length;
        await sleep(200);
        // only windows that already held a permit could still call read_object
        assert.ok(io.stats.calls.length <= calls_at_destroy + 2,
            `${io.stats.calls.length - calls_at_destroy} reads started after destroy`);
        assert.ok(io.stats.calls.length < 20);
        assert.strictEqual(io._io_buffers_sem.value, 2 * WINDOW, 'semaphore fully released');
    });

    mocha.it('missing parts are filled in order from missing_part_getter', async function() {
        config.IO_READ_AHEAD_WINDOWS = 2;
        const size = 6 * WINDOW;
        const io = make_io({ size, missing: [2 * WINDOW, 4 * WINDOW] });
        const params = make_params(size, {
            missing_part_getter: async (start, end) => {
                await sleep(5);
                return expected_bytes(start, end);
            },
        });
        const out = await read_all(io.read_object_stream(params));
        assert.ok(out.equals(expected_bytes(0, size)));
    });

    mocha.it('k=0 keeps the stock stream (one window per _read)', async function() {
        config.IO_READ_AHEAD_WINDOWS = 0;
        const size = 6 * WINDOW;
        const io = make_io({ size, delay: () => 10 });
        const out = await read_all(io.read_object_stream(make_params(size)), 5);
        assert.ok(out.equals(expected_bytes(0, size)));
        assert.strictEqual(io.stats.max_inflight, 1);
    });
});
