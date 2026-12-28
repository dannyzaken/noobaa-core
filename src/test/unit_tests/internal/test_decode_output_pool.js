/* Copyright (C) 2026 NooBaa */
'use strict';

/**
 * PERF PROTOTYPE (RHSTOR-9608): tests for the decode output pool.
 * Design: docs/design/decode-output-pool-prototype.md
 *
 * One describe per layer, in the order of the read flow:
 *   pool            ReusableBufferPool: free lists, poison, discard
 *   map_client      decode_chunk lends and returns buffers, and skips the LRU
 *   leases          slices -> refcount -> release or discard
 *   pipe_releasing  the writer, with a fake response and with a real HTTP response
 *   object_io       the reader, including abort
 *   native          the decoder writes into the lent buffer
 *
 * The map_client tests replace nb_native().chunk_coder with a fake. The native tests use the
 * real addon, and are skipped if it was built without decode_output support
 * (run `npm run build:native` on this branch).
 */

const mocha = require('mocha');
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const stream = require('stream');
const { EventEmitter } = require('events');
const config = require('../../../../config');
const nb_native = require('../../../util/nb_native');
const ObjectIO = require('../../../sdk/object_io');
const { MapClient } = require('../../../sdk/map_client');
const decode_output_pool = require('../../../util/decode_output_pool');
const { ReusableBufferPool } = require('../../../util/reusable_buffer_pool');

const MiB = 1024 * 1024;
const CFG_KEYS = [
    'DECODE_OUTPUT_POOL', 'DECODE_OUTPUT_POOL_STATS_INTERVAL_MS', 'IO_POOL_POISON',
    'IO_CHUNK_READ_CACHE_BYPASS', 'IO_DECODE_OUTPUT_WRITER',
];
const TIER_CONFIG = Object.freeze({
    compress_type: 'snappy',
    cipher_type: 'aes-256-gcm',
    data_frags: 1,
    parity_frags: 0,
});

/** @returns {any} */
function encode_chunk(data, chunk_coder_config) {
    /** @type {any} */
    const chunk = { size: data.length, data, chunk_coder_config };
    nb_native().chunk_coder('enc', chunk);
    delete chunk.data;
    return chunk;
}

function native_supports_decode_output() {
    const plain = crypto.randomBytes(4096);
    const chunk = encode_chunk(plain, { ...TIER_CONFIG });
    const out = Buffer.alloc(plain.length);
    chunk.decode_output = out;
    nb_native().chunk_coder('dec', chunk);
    return chunk.data === out;
}

/**
 * a pooled chunk buffer filled with `fill`, as decode_chunk leaves it
 * @returns {any}
 */
function pooled_chunk(size, fill) {
    const data = decode_output_pool.get_pool().get(size);
    data.fill(fill);
    return { data };
}

/** fake http response: records writes, keeps callbacks for the test to run */
function make_dest({ ret = /** @type {any} */ (true) } = {}) {
    /** @type {any} */
    const dest = new EventEmitter();
    dest.writes = [];
    dest.callbacks = [];
    dest.destroyed = false;
    dest.writableEnded = false;
    dest.ended = false;
    dest.write = (buf, cb) => {
        dest.writes.push(buf);
        if (cb) dest.callbacks.push(cb);
        return typeof ret === 'function' ? ret(buf) : ret;
    };
    dest.end = () => {
        dest.ended = true;
        dest.writableEnded = true;
        dest.emit('ended');
    };
    dest.complete_writes = err => {
        const cbs = dest.callbacks.splice(0);
        for (const cb of cbs) cb(err);
    };
    return dest;
}

/**
 * @param {any[]} chunks
 * @param {any[]} buffers
 */
function lease(chunks, buffers) {
    decode_output_pool.lease_chunk_slices(chunks, buffers);
}

/** @param {any} fn */
function set_chunk_coder(fn) {
    /** @type {any} */ (nb_native()).chunk_coder = fn;
}

function snapshot() {
    const pool = decode_output_pool.get_pool();
    return { ...decode_output_pool.stats, ...pool.stats, outstanding: pool.outstanding };
}

function setup_hooks() {
    let saved;
    let saved_chunk_coder;

    mocha.beforeEach(function() {
        saved = {};
        for (const key of CFG_KEYS) saved[key] = config[key];
        config.DECODE_OUTPUT_POOL_STATS_INTERVAL_MS = 0;
        config.DECODE_OUTPUT_POOL = true;
        saved_chunk_coder = nb_native().chunk_coder;
    });

    mocha.afterEach(function() {
        for (const key of CFG_KEYS) config[key] = saved[key];
        set_chunk_coder(saved_chunk_coder);
    });
}

mocha.describe('decode output pool (PERF PROTOTYPE): pool', function() {
    setup_hooks();

    mocha.it('keeps separate free lists per size class', function() {
        const pool = new ReusableBufferPool({ class_bytes: MiB, max_idle_bytes: 64 * MiB });
        const a = pool.get(4.3 * MiB); // 5 MiB class
        const b = pool.get(8 * MiB); // 8 MiB class
        pool.release(b);
        pool.release(a);
        const c = pool.get(7.5 * MiB);
        assert.strictEqual(c.buffer, b.buffer, '8 MiB class reused for an 8 MiB chunk');
        const d = pool.get(4.5 * MiB);
        assert.strictEqual(d.buffer, a.buffer, '5 MiB class reused, not the 8 MiB one');
        const e = pool.get(4 * MiB);
        assert.notStrictEqual(e.buffer, a.buffer);
        assert.notStrictEqual(e.buffer, b.buffer);
        assert.strictEqual(pool.stats.hits, 2);
    });

    mocha.it('poisons released buffers when IO_POOL_POISON is set', function() {
        const pool = new ReusableBufferPool({ class_bytes: 1024, max_idle_bytes: MiB });
        config.IO_POOL_POISON = false;
        const a = pool.get(100);
        a.fill(0x11);
        pool.release(a);
        assert.ok(a.every(x => x === 0x11));
        config.IO_POOL_POISON = true;
        const b = pool.get(100);
        b.fill(0x22);
        pool.release(b);
        assert.ok(Buffer.from(b.buffer, b.byteOffset, 1024).every(x => x === 0xdb), 'whole base poisoned');
    });

    mocha.it('discard never reuses and is counted out of outstanding', function() {
        const pool = new ReusableBufferPool({ class_bytes: 1024, max_idle_bytes: MiB });
        const a = pool.get(100);
        assert.strictEqual(pool.outstanding, 1);
        assert.strictEqual(pool.discard(a), true);
        assert.strictEqual(pool.discard(a), false);
        assert.strictEqual(pool.release(a), false);
        assert.strictEqual(pool.outstanding, 0);
        assert.notStrictEqual(pool.get(100).buffer, a.buffer);
    });

    mocha.it('get_pool follows the config flag', function() {
        config.DECODE_OUTPUT_POOL = false;
        assert.strictEqual(decode_output_pool.get_pool(), null);
        config.DECODE_OUTPUT_POOL = true;
        assert.ok(decode_output_pool.get_pool());
    });

    mocha.it('the stats line has the pool and lease counters', function() {
        decode_output_pool.get_pool();
        const line = decode_output_pool.format_decode_stats_line();
        assert.match(line, /^PERF PROTOTYPE decode-output-pool gets=\d+ hits=\d+ misses=\d+ releases=\d+/);
        assert.match(line, / outstanding=\d+ /);
        assert.match(line, / decodes=\d+ fallbacks=\d+ leased_chunks=\d+ slices=\d+/);
        assert.match(line, / released_after_write=\d+ released_unsliced=\d+ lease_drops=\d+$/);
    });
});

mocha.describe('decode output pool (PERF PROTOTYPE): map_client', function() {
    setup_hooks();

    mocha.it('can_use matches only encrypted snappy with one data frag', function() {
        const can = cfg => decode_output_pool.can_use(/** @type {any} */ ({ size: 10, chunk_coder_config: cfg }));
        assert.strictEqual(can({ ...TIER_CONFIG }), true);
        assert.strictEqual(can({ ...TIER_CONFIG, digest_type: 'sha384', frag_digest_type: 'sha1' }), true);
        assert.strictEqual(can({ ...TIER_CONFIG, data_frags: 2, parity_frags: 2 }), false);
        assert.strictEqual(can({ ...TIER_CONFIG, lrc_frags: 1 }), false);
        assert.strictEqual(can({ ...TIER_CONFIG, cipher_type: undefined }), false);
        assert.strictEqual(can({ ...TIER_CONFIG, compress_type: 'zlib' }), false);
        assert.strictEqual(can({ ...TIER_CONFIG, compress_type: undefined }), false);
    });

    function make_mc(allow) {
        return new MapClient({
            rpc_client: {},
            report_error: async () => undefined,
            allow_decode_output_pool: allow,
        });
    }

    mocha.it('decode_chunk lends a pooled buffer and native output lands in it', async function() {
        const plain = Buffer.from('plaintext-of-the-chunk');
        set_chunk_coder((type, chunk, cb) => {
            assert.strictEqual(type, 'dec');
            const out = chunk.decode_output;
            plain.copy(out);
            chunk.data = out;
            setImmediate(cb);
        });
        const before = snapshot();
        /** @type {any} */
        const chunk = { size: plain.length, chunk_coder_config: { ...TIER_CONFIG } };
        await make_mc(true).decode_chunk(chunk);
        assert.ok(decode_output_pool.get_pool().owns(chunk.data));
        assert.ok(chunk.data.equals(plain));
        assert.ok(!('decode_output' in chunk));
        assert.strictEqual(decode_output_pool.stats.decodes, before.decodes + 1);
    });

    mocha.it('decode_chunk releases the buffer when native falls back or fails', async function() {
        const plain = Buffer.from('stock-decoder-output');
        set_chunk_coder((type, chunk, cb) => {
            chunk.data = Buffer.from(plain); // stock external buffer
            setImmediate(cb);
        });
        const before = snapshot();
        /** @type {any} */
        const chunk = { size: plain.length, chunk_coder_config: { ...TIER_CONFIG } };
        await make_mc(true).decode_chunk(chunk);
        assert.ok(!decode_output_pool.get_pool().owns(chunk.data));
        let after = snapshot();
        assert.strictEqual(after.fallbacks, before.fallbacks + 1);
        assert.strictEqual(after.releases, before.releases + 1);
        assert.strictEqual(after.outstanding, before.outstanding);

        set_chunk_coder((type, c, cb) => setImmediate(() => cb(new Error('decode error'))));
        await assert.rejects(make_mc(true).decode_chunk(/** @type {any} */ ({ size: 10, chunk_coder_config: { ...TIER_CONFIG } })));
        after = snapshot();
        assert.strictEqual(after.fallbacks, before.fallbacks + 2);
        assert.strictEqual(after.outstanding, before.outstanding);
    });

    mocha.it('decode_chunk does not pool without the flag, config, or a fitting chunk', async function() {
        let seen;
        set_chunk_coder((type, chunk, cb) => {
            seen = chunk.decode_output;
            chunk.data = Buffer.alloc(chunk.size);
            setImmediate(cb);
        });
        await make_mc(false).decode_chunk(/** @type {any} */ ({ size: 10, chunk_coder_config: { ...TIER_CONFIG } }));
        assert.strictEqual(seen, undefined);
        await make_mc(true).decode_chunk(/** @type {any} */ ({ size: 10, chunk_coder_config: { ...TIER_CONFIG, cipher_type: undefined } }));
        assert.strictEqual(seen, undefined);
        config.DECODE_OUTPUT_POOL = false;
        await make_mc(true).decode_chunk(/** @type {any} */ ({ size: 10, chunk_coder_config: { ...TIER_CONFIG } }));
        assert.strictEqual(seen, undefined);
    });

    mocha.it('pooled reads bypass the chunk read LRU', async function() {
        let loads = 0;
        class CountingMapClient extends MapClient {
            async read_chunk_data(chunk) {
                loads += 1;
                chunk.data = Buffer.from('x');
            }
        }
        const make = allow => new CountingMapClient({
            rpc_client: {}, report_error: async () => undefined, allow_decode_output_pool: allow,
        });
        const hex = crypto.randomBytes(12).toString('hex');
        const new_chunk = () => /** @type {any} */ ({ _id: { toHexString: () => hex } });
        await make(false).read_chunk(new_chunk());
        await make(false).read_chunk(new_chunk());
        assert.strictEqual(loads, 1, 'stock path is served from the LRU');
        await make(true).read_chunk(new_chunk());
        await make(true).read_chunk(new_chunk());
        assert.strictEqual(loads, 3, 'pooled path reads every time');
    });
});

mocha.describe('decode output pool (PERF PROTOTYPE): leases', function() {
    setup_hooks();

    mocha.it('releases only after the last slice of a chunk settles (refcount)', function() {
        const chunk = pooled_chunk(100, 0x41);
        const data = chunk.data;
        const s1 = data.slice(0, 40);
        const s2 = data.slice(40, 100);
        const before = snapshot();
        lease([chunk], [{ data: s1 }, { data: s2 }]);
        assert.strictEqual(chunk.data, undefined, 'chunk no longer references the buffer');
        assert.ok(decode_output_pool.has_lease(s1) && decode_output_pool.has_lease(s2));
        decode_output_pool.settle_slice(s1, true);
        assert.ok(decode_output_pool.get_pool().owns(data), 'still lent after the first slice');
        decode_output_pool.settle_slice(s1, true); // second settle of the same slice is a no-op
        assert.ok(decode_output_pool.get_pool().owns(data));
        decode_output_pool.settle_slice(s2, true);
        assert.ok(!decode_output_pool.get_pool().owns(data));
        const after = snapshot();
        assert.strictEqual(after.released_after_write, before.released_after_write + 1);
        assert.strictEqual(after.slices, before.slices + 2);
        assert.strictEqual(after.outstanding, before.outstanding - 1);
    });

    mocha.it('one failed slice discards the chunk buffer instead of releasing it', function() {
        const chunk = pooled_chunk(100, 0x42);
        const data = chunk.data;
        const s1 = data.slice(0, 50);
        const s2 = data.slice(50, 100);
        const before = snapshot();
        lease([chunk], [{ data: s1 }, { data: s2 }]);
        decode_output_pool.settle_slice(s1, false);
        decode_output_pool.settle_slice(s2, true);
        const after = snapshot();
        assert.strictEqual(after.lease_drops, before.lease_drops + 1);
        assert.strictEqual(after.discards, before.discards + 1);
        assert.strictEqual(after.releases, before.releases);
        assert.notStrictEqual(decode_output_pool.get_pool().get(100).buffer, data.buffer, 'not reused');
    });

    mocha.it('a pooled chunk with no slice in range is released at once', function() {
        const chunk = pooled_chunk(100, 0x43);
        const other = pooled_chunk(100, 0x44);
        const before = snapshot();
        const s = other.data.slice(0, 10);
        lease([chunk, other, { data: Buffer.alloc(5) }],
            [{ data: s }, { data: null }, { data: Buffer.alloc(3) }]);
        const after = snapshot();
        assert.strictEqual(after.released_unsliced, before.released_unsliced + 1);
        assert.strictEqual(after.leased_chunks, before.leased_chunks + 1);
        decode_output_pool.settle_slice(s, true);
    });

    mocha.it('release_chunks returns decoded buffers after a read error', function() {
        const chunk = pooled_chunk(100, 0x45);
        const before = snapshot();
        decode_output_pool.release_chunks([chunk, { data: Buffer.alloc(1) }, {}]);
        assert.strictEqual(chunk.data, undefined);
        assert.strictEqual(snapshot().releases, before.releases + 1);
    });
});

mocha.describe('decode output pool (PERF PROTOTYPE): pipe_releasing', function() {
    setup_hooks();

    mocha.it('writes the exact slices and releases after the write callbacks', async function() {
        const a = pooled_chunk(64, 0x61);
        const b = pooled_chunk(32, 0x62);
        const a_data = a.data;
        const b_data = b.data;
        const slices = [a_data.slice(0, 30), a_data.slice(30, 64), b_data.slice(0, 32)];
        lease([a, b], slices.map(data => ({ data })));
        const plain = Buffer.from('not-pooled');
        const src = new stream.Readable({ read() { /* pushed below */ } });
        const dest = make_dest();
        decode_output_pool.pipe_releasing(src, /** @type {any} */ (dest));
        for (const s of slices) src.push(s);
        src.push(plain);
        src.push(null);
        await new Promise(resolve => dest.once('ended', resolve));
        assert.deepStrictEqual(dest.writes.length, 4);
        for (let i = 0; i < slices.length; ++i) assert.strictEqual(dest.writes[i], slices[i]);
        assert.strictEqual(dest.writes[3], plain);
        assert.strictEqual(dest.callbacks.length, 3, 'only leased slices get a callback');
        const pool = decode_output_pool.get_pool();
        assert.ok(pool.owns(a_data) && pool.owns(b_data), 'nothing released before callbacks');
        const cbs = dest.callbacks.splice(0);
        cbs[0]();
        assert.ok(pool.owns(a_data));
        cbs[2]();
        assert.ok(!pool.owns(b_data));
        cbs[1]();
        assert.ok(!pool.owns(a_data));
    });

    mocha.it('pauses on backpressure and resumes on drain like pipe', async function() {
        const src = new stream.Readable({ read() { /* pushed below */ } });
        const dest = make_dest({ ret: false });
        decode_output_pool.pipe_releasing(src, /** @type {any} */ (dest));
        src.push(Buffer.from('a'));
        src.push(Buffer.from('b'));
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(dest.writes.length, 1);
        assert.strictEqual(src.isPaused(), true);
        dest.emit('drain');
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(dest.writes.length, 2);
    });

    mocha.it('drops in-flight slices when the response closes, ignores late callbacks', async function() {
        const a = pooled_chunk(64, 0x63);
        const a_data = a.data;
        const s1 = a_data.slice(0, 32);
        const s2 = a_data.slice(32, 64);
        lease([a], [{ data: s1 }, { data: s2 }]);
        const src = new stream.Readable({ read() { /* pushed below */ } });
        const dest = make_dest();
        decode_output_pool.pipe_releasing(src, /** @type {any} */ (dest));
        src.push(s1);
        await new Promise(resolve => setImmediate(resolve));
        const before = snapshot();
        dest.destroyed = true;
        dest.emit('close');
        dest.complete_writes(); // late success callback after close
        src.push(s2); // never written
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(dest.writes.length, 1);
        decode_output_pool.drop_slices([s2]);
        const after = snapshot();
        assert.strictEqual(after.releases, before.releases, 'never released');
        assert.strictEqual(after.lease_drops, before.lease_drops + 1);
        assert.ok(!decode_output_pool.get_pool().owns(a_data));
    });

    mocha.it('a failed write discards the chunk buffer', async function() {
        const a = pooled_chunk(16, 0x64);
        const s = a.data.slice(0, 16);
        lease([a], [{ data: s }]);
        const src = new stream.Readable({ read() { /* pushed below */ } });
        const dest = make_dest();
        decode_output_pool.pipe_releasing(src, /** @type {any} */ (dest));
        src.push(s);
        await new Promise(resolve => setImmediate(resolve));
        const before = snapshot();
        dest.complete_writes(new Error('EPIPE'));
        const after = snapshot();
        assert.strictEqual(after.discards, before.discards + 1);
        assert.strictEqual(after.releases, before.releases);
    });
});

mocha.describe('decode output pool (PERF PROTOTYPE): pipe_releasing over a real http response', function() {
    setup_hooks();

    /**
     * serve `slices` through a Readable piped with pipe_releasing.
     * @param {Buffer[]} slices
     * @param {(res: http.IncomingMessage, req: http.ClientRequest) => any} on_response
     */
    async function serve(slices, on_response) {
        let server_res;
        const res_closed = new Promise(resolve => {
            server_res = resolve;
        });
        const server = http.createServer((req, res) => {
            const total = slices.reduce((n, b) => n + b.length, 0);
            res.setHeader('Content-Length', total);
            const src = new stream.Readable({ read() { /* pushed below */ } });
            res.once('close', () => setImmediate(() => server_res(res)));
            decode_output_pool.pipe_releasing(src, res);
            for (const sl of slices) src.push(sl);
            src.push(null);
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        try {
            const port = /** @type {any} */ (server.address()).port;
            let client_done;
            const client = new Promise(resolve => {
                client_done = resolve;
            });
            const req = http.get({ host: '127.0.0.1', port, agent: false }, res => client_done(on_response(res, req)));
            req.on('error', () => undefined);
            const [server_result] = await Promise.all([res_closed, client]);
            return server_result;
        } finally {
            server.closeAllConnections();
            server.close();
        }
    }

    mocha.it('releases every chunk after the response is written', async function() {
        const chunks = [pooled_chunk(3 * MiB, 0x81), pooled_chunk(2 * MiB, 0x82)];
        const datas = chunks.map(c => c.data);
        const slices = [datas[0].slice(0, MiB), datas[0].slice(MiB), datas[1].slice(0)];
        lease(chunks, slices.map(data => ({ data })));
        const expected = Buffer.concat(slices.map(b => Buffer.from(b)));
        /** @type {Buffer} */
        let body;
        await serve(slices, res => new Promise(resolve => {
            const parts = [];
            res.on('data', d => parts.push(d));
            res.on('end', () => {
                body = Buffer.concat(parts);
                resolve();
            });
        }));
        assert.ok(body && body.equals(expected));
        const pool = decode_output_pool.get_pool();
        assert.ok(datas.every(d => !pool.owns(d)), 'all released');
    });

    mocha.it('a client abort never releases a chunk whose write did not complete', async function() {
        // big enough that the socket cannot take it all before the abort
        const chunk = pooled_chunk(64 * MiB, 0x83);
        const data = chunk.data;
        const slices = [data.slice(0, 32 * MiB), data.slice(32 * MiB)];
        lease([chunk], slices.map(d => ({ data: d })));
        const before = snapshot();
        await serve(slices, (res, req) => {
            res.once('data', () => req.destroy());
        });
        await new Promise(resolve => setTimeout(resolve, 50));
        const after = snapshot();
        assert.strictEqual(after.releases, before.releases, 'not released');
        assert.ok(!decode_output_pool.get_pool().owns(data) || decode_output_pool.has_lease(slices[1]),
            'discarded, or the unwritten slice still holds the lease (left to GC)');
    });
});

mocha.describe('decode output pool (PERF PROTOTYPE): object_io reader', function() {
    setup_hooks();

    mocha.it('streams leased slices to the releasing writer and releases all', async function() {
        const io = new ObjectIO();
        const a = pooled_chunk(8, 0x71);
        const b = pooled_chunk(8, 0x72);
        const a_data = a.data;
        const b_data = b.data;
        const buffers = [{ start: 0, end: 8, data: a_data.slice(0, 8) }, { start: 8, end: 16, data: b_data.slice(0, 8) }];
        lease([a, b], buffers);
        io.read_object = async params => {
            assert.strictEqual(params.allow_decode_output_pool, true);
            return params.start === 0 ? buffers : null;
        };
        const reader = io.read_object_stream(/** @type {any} */ ({
            object_md: { size: 16 }, client: {}, allow_decode_output_pool: true, decode_output_writer: true,
        }));
        assert.strictEqual(reader.decode_output_writer, true);
        const dest = make_dest();
        decode_output_pool.pipe_releasing(reader, /** @type {any} */ (dest));
        await new Promise(resolve => dest.once('ended', resolve));
        assert.ok(Buffer.concat(dest.writes).equals(Buffer.concat([Buffer.alloc(8, 0x71), Buffer.alloc(8, 0x72)])));
        dest.complete_writes();
        const pool = decode_output_pool.get_pool();
        assert.ok(!pool.owns(a_data) && !pool.owns(b_data));
    });

    mocha.it('an aborted reader drops the slices it still holds', async function() {
        const io = new ObjectIO();
        const a = pooled_chunk(8, 0x73);
        const b = pooled_chunk(8, 0x74);
        const buffers = [{ start: 0, end: 8, data: a.data.slice(0, 8) }, { start: 8, end: 16, data: b.data.slice(0, 8) }];
        lease([a, b], buffers);
        io.read_object = async () => buffers;
        const reader = io.read_object_stream(/** @type {any} */ ({
            // watermark 1: one pushed slice fills the reader, the next stays pending
            object_md: { size: 16 }, client: {}, allow_decode_output_pool: true, watermark: 1,
        }));
        const before = snapshot();
        reader.read(0); // first range: pushes slice 1, keeps slice 2 pending
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(reader.pending.length, 1);
        reader.destroy();
        await new Promise(resolve => setImmediate(resolve));
        const after = snapshot();
        assert.strictEqual(after.lease_drops, before.lease_drops + 1, 'pending slice dropped');
        assert.strictEqual(after.releases, before.releases);
    });

    mocha.it('the stock reader has no releasing writer and no destroy hook', function() {
        const io = new ObjectIO();
        const reader = io.read_object_stream(/** @type {any} */ ({ object_md: { size: 16 }, client: {} }));
        assert.strictEqual(reader.decode_output_writer, false);
        assert.ok(!Object.hasOwn(reader, '_destroy'));
    });
});

mocha.describe('decode output pool (PERF PROTOTYPE): native decode_output (skipped unless the addon has it)', function() {
    setup_hooks();

    mocha.before(function() {
        if (!native_supports_decode_output()) this.skip(); // eslint-disable-line no-invalid-this
    });

    for (const digests of [{}, { digest_type: 'sha384', frag_digest_type: 'sha1' }]) {
        const label = digests.digest_type ? 'with digests' : 'without digests';

        mocha.it(`writes plaintext into the caller buffer (${label})`, function() {
            const plain = crypto.randomBytes(64 * 1024);
            const encoded = encode_chunk(plain, { ...TIER_CONFIG, ...digests });
            const out = Buffer.alloc(plain.length, 0x5a);
            encoded.decode_output = out;
            nb_native().chunk_coder('dec', encoded);
            assert.strictEqual(encoded.data, out);
            assert.ok(encoded.data.equals(plain));
        });
    }

    mocha.it('publishes an exact-length view of an oversized buffer', function() {
        const plain = crypto.randomBytes(32 * 1024);
        const encoded = encode_chunk(plain, { ...TIER_CONFIG });
        const out = Buffer.alloc(plain.length + 1024, 0x3c);
        encoded.decode_output = out;
        nb_native().chunk_coder('dec', encoded);
        assert.strictEqual(encoded.data.length, plain.length);
        assert.strictEqual(encoded.data.buffer, out.buffer);
        assert.ok(encoded.data.equals(plain));
    });

    mocha.it('async decode keeps its own reference if decode_output is deleted', function(done) {
        const plain = crypto.randomBytes(48 * 1024);
        const encoded = encode_chunk(plain, { ...TIER_CONFIG });
        encoded.decode_output = Buffer.allocUnsafe(plain.length);
        nb_native().chunk_coder('dec', encoded, err => {
            try {
                assert.ifError(err);
                assert.ok(encoded.data.equals(plain));
                done();
            } catch (e) {
                done(e);
            }
        });
        delete encoded.decode_output;
    });

    mocha.it('an undersized buffer falls back to the stock path', function() {
        const plain = crypto.randomBytes(32 * 1024);
        const encoded = encode_chunk(plain, { ...TIER_CONFIG });
        const tiny = Buffer.alloc(8, 0xee);
        encoded.decode_output = tiny;
        nb_native().chunk_coder('dec', encoded);
        assert.notStrictEqual(encoded.data, tiny);
        assert.ok(encoded.data.equals(plain));
        assert.ok(tiny.every(x => x === 0xee));
    });

    mocha.it('a chunk without cipher ignores decode_output', function() {
        const plain = crypto.randomBytes(16 * 1024);
        const encoded = encode_chunk(plain, { ...TIER_CONFIG, cipher_type: undefined });
        const out = Buffer.alloc(plain.length, 0x11);
        encoded.decode_output = out;
        nb_native().chunk_coder('dec', encoded);
        assert.notStrictEqual(encoded.data, out);
        assert.ok(encoded.data.equals(plain));
        assert.ok(out.every(x => x === 0x11));
    });
});
