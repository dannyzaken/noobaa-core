/* Copyright (C) 2016 NooBaa */
'use strict';

const net = require('net');
const mocha = require('mocha');
const assert = require('assert');
const FrameStream = require('../../../util/frame_stream');

const MAGIC = 'TestMagc'; // 8 chars

mocha.describe('FrameStream onread pool (PERF PROTOTYPE (RHSTOR-9608))', function() {

    mocha.it('reuses pooled buffers and releases at most once', function() {
        const pool = FrameStream.pool;
        const before = { ...pool.stats };
        const a = pool.get(400 * 1024);
        const b = pool.get(400 * 1024);
        assert.strictEqual(a.length, 1024 * 1024);
        assert.strictEqual(b.length, 1024 * 1024);
        pool.release(a);
        pool.release(a); // second release must be a no-op
        pool.release(b.subarray(0, 100)); // view of same AB
        pool.release(b); // already released via view — no-op
        const c = pool.get(400 * 1024);
        assert.ok(pool.stats.reuse > before.reuse);
        pool.release(c);
        // small buffers are not pooled
        const small = pool.get(1024);
        assert.strictEqual(small.length, 1024);
        pool.release(small); // no-op for non-pooled
    });

    mocha.it('handles odd-sized payloads and partial frames over onread TCP', async function() {
        this.timeout(10000); // eslint-disable-line no-invalid-this
        const payload_odd = Buffer.alloc(1000 * 1024 + 17, 0xab); // odd size across class
        const payload_small = Buffer.from('hello-frame');

        const server = net.createServer(sock => {
            const fs = new FrameStream(sock, null, { magic: MAGIC, max_len: 8 * 1024 * 1024 });
            // echo nothing — just accept; client is the onread side under test
            sock.on('error', () => undefined);
            setTimeout(() => {
                fs.send_message([payload_odd], 7);
                fs.send_message([payload_small], 9);
            }, 20);
        });

        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const port = server.address().port;

        const messages = [];
        let client = null;
        client = net.connect({
            port,
            host: '127.0.0.1',
            onread: FrameStream.onread_options(() => client),
        });
        client[FrameStream.ONREAD_MARK] = true;

        await new Promise((resolve, reject) => {
            client.once('connect', () => {
                // Attach frame stream after connect (same order as ICE)
                // eslint-disable-next-line no-new
                client.frame_stream = new FrameStream(client, (buffers, type) => {
                    messages.push({ data: Buffer.concat(buffers), type });
                    if (messages.length === 2) resolve();
                }, { magic: MAGIC, max_len: 8 * 1024 * 1024 });
            });
            client.once('error', reject);
            setTimeout(() => reject(new Error('timeout waiting for frames')), 5000);
        });

        assert.strictEqual(messages[0].type, 7);
        assert.strictEqual(messages[0].data.length, payload_odd.length);
        assert.ok(messages[0].data.equals(payload_odd));
        assert.strictEqual(messages[1].type, 9);
        assert.ok(messages[1].data.equals(payload_small));

        // release pooled message buffer(s)
        for (const m of messages) FrameStream.pool.release(m.data);

        client.destroy();
        await new Promise(r => server.close(r));
    });

    mocha.it('survives concurrent receives on two onread sockets', async function() {
        this.timeout(10000); // eslint-disable-line no-invalid-this
        const N = 20;
        const server = net.createServer(sock => {
            const fs = new FrameStream(sock, null, { magic: MAGIC });
            sock.on('error', () => undefined);
            let i = 0;
            const send = () => {
                if (i >= N) return;
                fs.send_message([Buffer.from('x'.repeat(300 * 1024) + String(i))], 1);
                i += 1;
                setImmediate(send);
            };
            setTimeout(send, 10);
        });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const port = server.address().port;

        async function client_run() {
            let sock = null;
            sock = net.connect({
                port,
                host: '127.0.0.1',
                onread: FrameStream.onread_options(() => sock),
            });
            sock[FrameStream.ONREAD_MARK] = true;
            const got = [];
            await new Promise((resolve, reject) => {
                sock.once('connect', () => {
                    sock.frame_stream = new FrameStream(sock, buffers => {
                        const b = Buffer.concat(buffers);
                        got.push(b);
                        FrameStream.pool.release(b);
                        if (got.length >= N) resolve();
                    }, { magic: MAGIC });
                });
                sock.once('error', reject);
                setTimeout(() => reject(new Error('client timeout')), 8000);
            });
            sock.destroy();
            return got.length;
        }

        const [a, b] = await Promise.all([client_run(), client_run()]);
        assert.strictEqual(a, N);
        assert.strictEqual(b, N);
        await new Promise(r => server.close(r));
    });
});
