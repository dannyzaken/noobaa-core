/* Copyright (C) 2016 NooBaa */
'use strict';

const mocha = require('mocha');
const assert = require('assert');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const config = require('../../../../config');
const nb_native = require('../../../util/nb_native');
const ObjectIO = require('../../../sdk/object_io');
const {
    DECODE_OUTPUT_RELEASE,
    DECODE_OUTPUT_DISCARD,
    decode_out_stats,
    _test_decode_output_pool,
} = require('../../../sdk/map_client');

function encode_chunk(data, chunk_coder_config) {
    const chunk = {
        size: data.length,
        data,
        chunk_coder_config,
    };
    nb_native().chunk_coder('enc', chunk);
    // drop plaintext; keep frags for decode
    delete chunk.data;
    return chunk;
}

mocha.describe('DECODE_OUTPUT_POOL (PERF TEST ONLY)', function() {

    const prev = {
        pool: config.DECODE_OUTPUT_POOL,
        bypass: config.IO_CHUNK_READ_CACHE_BYPASS,
    };

    mocha.afterEach(function() {
        config.DECODE_OUTPUT_POOL = prev.pool;
        config.IO_CHUNK_READ_CACHE_BYPASS = prev.bypass;
    });

    mocha.it('pool get/release is at-most-once and reusable; discard does not reuse', function() {
        const a = _test_decode_output_pool.get(1024);
        const lease = _test_decode_output_pool.attach(a);
        assert.strictEqual(typeof a[DECODE_OUTPUT_RELEASE], 'function');
        assert.strictEqual(typeof a[DECODE_OUTPUT_DISCARD], 'function');
        lease.release();
        lease.release(); // no-op
        const b = _test_decode_output_pool.get(1024);
        assert.ok(decode_out_stats.reuse >= 1);
        const lease_b = _test_decode_output_pool.attach(b);
        lease_b.discard();
        lease_b.release(); // no-op after discard
        assert.ok(decode_out_stats.discard >= 1);
    });

    mocha.it('discards a blocked HTTP write on disconnect and releases undispatched buffers', async function() {
        const io = new ObjectIO();
        const first = _test_decode_output_pool.get(8);
        const second = _test_decode_output_pool.get(8);
        _test_decode_output_pool.attach(first);
        _test_decode_output_pool.attach(second);
        io.read_object = async () => [{ start: 0, end: 8, data: first }, { start: 8, end: 16, data: second }];

        const dest = new EventEmitter();
        let notify_write;
        const writing = new Promise(resolve => { notify_write = resolve; });
        let complete_write;
        dest.write = (data, callback) => {
            assert.strictEqual(data, first);
            complete_write = callback;
            notify_write();
            return false;
        };
        dest.end = () => assert.fail('aborted response ended normally');

        const counts = { ...decode_out_stats };
        const read = io.read_object_to_streaming_writer({
            object_md: { size: 16 },
            streaming_writer: dest,
            abort_signal: new AbortController().signal,
        });
        await writing;
        assert.strictEqual(decode_out_stats.release, counts.release);
        dest.emit('close');
        await read;
        complete_write();
        assert.strictEqual(decode_out_stats.discard, counts.discard + 1);
        assert.strictEqual(decode_out_stats.release, counts.release + 1);
    });

    mocha.it('can_use matches narrow encrypted-snappy single-frag shape', function() {
        assert.strictEqual(_test_decode_output_pool.can_use({
            chunk_coder_config: {
                cipher_type: 'aes-256-gcm',
                compress_type: 'snappy',
                data_frags: 1,
                parity_frags: 0,
            },
        }), true);
        assert.strictEqual(_test_decode_output_pool.can_use({
            chunk_coder_config: {
                cipher_type: 'aes-256-gcm',
                compress_type: 'snappy',
                data_frags: 2,
                parity_frags: 2,
                parity_type: 'cm256',
            },
        }), false);
        assert.strictEqual(_test_decode_output_pool.can_use({
            chunk_coder_config: {
                compress_type: 'snappy',
                data_frags: 1,
            },
        }), false);
    });

    mocha.it('native writes plaintext into caller buffer without external alloc path', function() {
        this.timeout(10000); // eslint-disable-line no-invalid-this
        const plain = crypto.randomBytes(64 * 1024);
        const chunk_coder_config = {
            digest_type: 'sha384',
            frag_digest_type: 'sha1',
            compress_type: 'snappy',
            cipher_type: 'aes-256-gcm',
            data_frags: 1,
            parity_frags: 0,
        };
        const encoded = encode_chunk(plain, chunk_coder_config);
        assert.ok(encoded.frags && encoded.frags.length === 1);

        const out = Buffer.allocUnsafe(plain.length);
        // sentinel so we can detect full overwrite
        out.fill(0x5a);
        encoded.decode_output = out;

        nb_native().chunk_coder('dec', encoded);

        assert.strictEqual(encoded.data, out);
        assert.ok(encoded.data.equals(plain));
        // digest / frag digest path kept (no errors)
        assert.ok(!encoded.errors || !encoded.errors.length);
    });

    mocha.it('native publishes exact-length subarray for oversized decode_output', function() {
        this.timeout(10000); // eslint-disable-line no-invalid-this
        const plain = crypto.randomBytes(32 * 1024);
        const chunk_coder_config = {
            digest_type: 'sha384',
            frag_digest_type: 'sha1',
            compress_type: 'snappy',
            cipher_type: 'aes-256-gcm',
            data_frags: 1,
            parity_frags: 0,
        };
        const encoded = encode_chunk(plain, chunk_coder_config);
        const out = Buffer.allocUnsafe(plain.length + 1024);
        out.fill(0x3c);
        encoded.decode_output = out;
        const held = encoded.decode_output;
        nb_native().chunk_coder('dec', encoded);
        // Property may be cleared by callers; published data must still be exact-length view.
        delete encoded.decode_output;
        assert.strictEqual(encoded.data.length, plain.length);
        assert.ok(encoded.data.equals(plain));
        assert.notStrictEqual(encoded.data.length, held.length);
        assert.strictEqual(encoded.data.buffer, held.buffer);
    });

    mocha.it('async decode keeps strong ref if chunk.decode_output is deleted mid-flight', function(done) {
        this.timeout(10000); // eslint-disable-line no-invalid-this
        const plain = crypto.randomBytes(48 * 1024);
        const chunk_coder_config = {
            digest_type: 'sha384',
            frag_digest_type: 'sha1',
            compress_type: 'snappy',
            cipher_type: 'aes-256-gcm',
            data_frags: 1,
            parity_frags: 0,
        };
        const encoded = encode_chunk(plain, chunk_coder_config);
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
        // Mutate/remove the property while native work may still be running.
        delete encoded.decode_output;
    });

    mocha.it('undersized decode_output falls back to stock path (no overrun)', function() {
        this.timeout(10000); // eslint-disable-line no-invalid-this
        const plain = crypto.randomBytes(32 * 1024);
        const chunk_coder_config = {
            digest_type: 'sha384',
            frag_digest_type: 'sha1',
            compress_type: 'snappy',
            cipher_type: 'aes-256-gcm',
            data_frags: 1,
            parity_frags: 0,
        };
        const encoded = encode_chunk(plain, chunk_coder_config);
        const tiny = Buffer.alloc(8, 0xee);
        encoded.decode_output = tiny;
        nb_native().chunk_coder('dec', encoded);
        assert.ok(Buffer.isBuffer(encoded.data));
        assert.notStrictEqual(encoded.data, tiny);
        assert.ok(encoded.data.equals(plain));
        assert.ok(tiny.every(b => b === 0xee));
    });

    mocha.it('unsuitable chunks (no cipher) ignore decode_output and use stock path', function() {
        this.timeout(10000); // eslint-disable-line no-invalid-this
        const plain = crypto.randomBytes(16 * 1024);
        const chunk_coder_config = {
            digest_type: 'sha384',
            frag_digest_type: 'sha1',
            compress_type: 'snappy',
            cipher_type: undefined,
            data_frags: 1,
            parity_frags: 0,
        };
        const encoded = encode_chunk(plain, chunk_coder_config);
        const out = Buffer.alloc(plain.length, 0x11);
        encoded.decode_output = out;
        nb_native().chunk_coder('dec', encoded);
        assert.ok(Buffer.isBuffer(encoded.data));
        assert.notStrictEqual(encoded.data, out);
        assert.ok(encoded.data.equals(plain));
        assert.ok(out.every(b => b === 0x11));
    });
});
