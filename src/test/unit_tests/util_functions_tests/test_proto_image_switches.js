/* Copyright (C) 2016 NooBaa */
'use strict';

// PERF TEST ONLY (RHSTOR-9608 prototype image): env switch behavior for the perf team image.

const mocha = require('mocha');
const assert = require('assert');
const { EventEmitter } = require('events');
const config = require('../../../../config');

const DECODE_OUTPUT_RELEASE = Symbol.for('nb_decode_output_release');
const DECODE_OUTPUT_DISCARD = Symbol.for('nb_decode_output_discard');

function save_config(keys) {
    const saved = {};
    for (const k of keys) saved[k] = config[k];
    return () => Object.assign(config, saved);
}

mocha.describe('prototype image switches (PERF TEST ONLY)', function() {

    mocha.describe('C1: core n2n_config override (nodes_monitor)', function() {
        const { apply_n2n_config_overrides } = require('../../../server/node_services/nodes_monitor');
        const restore = save_config(['N2N_TCP_TLS']);
        mocha.afterEach(restore);

        mocha.it('default: keeps tcp_tls from the system n2n_config', function() {
            config.N2N_TCP_TLS = true;
            assert.strictEqual(apply_n2n_config_overrides({ tcp_tls: true }).tcp_tls, true);
            assert.strictEqual(apply_n2n_config_overrides({ tcp_tls: false }).tcp_tls, false);
        });

        mocha.it('N2N_TCP_TLS=false: forces tcp_tls=false and keeps other fields', function() {
            config.N2N_TCP_TLS = false;
            const out = apply_n2n_config_overrides({ tcp_tls: true, tcp_active: true, public_ips: ['1.2.3.4'] });
            assert.deepStrictEqual(out, { tcp_tls: false, tcp_active: true, public_ips: ['1.2.3.4'] });
        });
    });

    mocha.describe('C2: endpoint passive TCP candidates (RpcN2NAgent)', function() {
        const RpcN2NAgent = require('../../../rpc/rpc_n2n_agent');
        const restore = save_config(['N2N_TCP_TLS', 'N2N_ONREAD_POOL']);
        mocha.afterEach(restore);

        function passive(tls, onread) {
            config.N2N_TCP_TLS = tls;
            config.N2N_ONREAD_POOL = onread;
            return new RpcN2NAgent({ send_signal: () => undefined }).n2n_config.tcp_permanent_passive;
        }

        mocha.it('stock (TLS on, pool off): passive port range offered', function() {
            assert.deepStrictEqual(passive(true, false), { min: 60101, max: 60600 });
        });

        mocha.it('TLS off, pool off: passive port range offered', function() {
            assert.deepStrictEqual(passive(false, false), { min: 60101, max: 60600 });
        });

        mocha.it('TLS on, pool on: pool is inert, passive offered', function() {
            assert.deepStrictEqual(passive(true, true), { min: 60101, max: 60600 });
        });

        mocha.it('TLS off, pool on: no passive candidates', function() {
            assert.strictEqual(passive(false, true), false);
        });
    });

    mocha.describe('C4: one pool lease never backs two slices (slice_buffers_in_range)', function() {
        const { slice_buffers_in_range } = require('../../../sdk/object_io');

        function leased_buffer(bytes) {
            const buf = Buffer.from(bytes);
            const calls = { release: 0, discard: 0 };
            buf[DECODE_OUTPUT_RELEASE] = () => { calls.release += 1; };
            buf[DECODE_OUTPUT_DISCARD] = () => { calls.discard += 1; };
            return { buf, calls };
        }

        mocha.it('distinct buffers: each slice carries its own lease, nothing discarded', function() {
            const a = leased_buffer('aaaa');
            const b = leased_buffer('bbbb');
            const chunks = [
                { parts: [{ start: 0, end: 4 }], data: a.buf },
                { parts: [{ start: 4, end: 8 }], data: b.buf },
            ];
            const out = slice_buffers_in_range(chunks, 1, 7);
            assert.strictEqual(out.length, 2);
            assert.strictEqual(out[0].data.toString(), 'aaa');
            assert.strictEqual(out[1].data.toString(), 'bbb');
            assert.strictEqual(out[0].data[DECODE_OUTPUT_RELEASE], a.buf[DECODE_OUTPUT_RELEASE]);
            assert.strictEqual(out[1].data[DECODE_OUTPUT_RELEASE], b.buf[DECODE_OUTPUT_RELEASE]);
            assert.deepStrictEqual([a.calls, b.calls], [{ release: 0, discard: 0 }, { release: 0, discard: 0 }]);
        });

        mocha.it('shared buffer (dedup: two parts, one chunk buffer): the lease is discarded', function() {
            const s = leased_buffer('abcdefgh');
            const chunks = [
                { parts: [{ start: 0, end: 4 }], data: s.buf },
                { parts: [{ start: 4, end: 8, chunk_offset: 4 }], data: s.buf },
            ];
            const out = slice_buffers_in_range(chunks, 0, 8);
            assert.strictEqual(out.length, 2);
            assert.strictEqual(Buffer.concat(out.map(x => x.data)).toString(), 'abcdefgh');
            assert.strictEqual(s.calls.discard, 1);
            assert.strictEqual(s.calls.release, 0);
        });
    });

    mocha.describe('C3: IO semaphore covers the read only (read_object_to_streaming_writer)', function() {
        const ObjectIO = require('../../../sdk/object_io');

        mocha.it('semaphore is fully released while the client write is pending', async function() {
            const io = new ObjectIO();
            const cap = io._io_buffers_sem.value;
            const data = Buffer.from('x'.repeat(1024));
            io.read_object = async params => [{ start: params.start, end: params.end, data }];

            const dest = new EventEmitter();
            dest.destroyed = false;
            const written = [];
            let pending_cb;
            let sem_value_during_write;
            dest.write = (buf, cb) => {
                written.push(buf);
                sem_value_during_write = io._io_buffers_sem.value;
                pending_cb = cb;
                return true;
            };
            let ended = false;
            dest.end = () => { ended = true; };

            const done = io.read_object_to_streaming_writer({
                object_md: { size: data.length },
                start: 0,
                end: data.length,
                streaming_writer: dest,
                abort_signal: new AbortController().signal,
            });
            // let the read and the first write start
            for (let i = 0; i < 10; i++) {
                if (pending_cb) break;
                await new Promise(r => setImmediate(r));
            }
            assert.ok(pending_cb, 'write was not called');
            assert.strictEqual(sem_value_during_write, cap);
            pending_cb();
            await done;
            assert.strictEqual(written.length, 1);
            assert.ok(ended);
            assert.strictEqual(io._io_buffers_sem.value, cap);
        });
    });
});
