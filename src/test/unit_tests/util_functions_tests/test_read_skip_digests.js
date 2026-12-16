/* Copyright (C) 2026 NooBaa */
'use strict';

// PERF PROTOTYPE (RHSTOR-9608): config.IO_READ_SKIP_DIGESTS (measurement only).

const mocha = require('mocha');
const assert = require('assert');
const config = require('../../../../config');

function save_config(keys) {
    const saved = {};
    for (const k of keys) saved[k] = config[k];
    return () => Object.assign(config, saved);
}

mocha.describe('IO_READ_SKIP_DIGESTS (PERF PROTOTYPE, RHSTOR-9608)', function() {

    mocha.describe('IO_READ_SKIP_DIGESTS: endpoint decode skips chunk + frag digests', function() {
        const crypto = require('crypto');
        const nb_native = require('../../../util/nb_native');
        const MapClient = require('../../../sdk/map_client').MapClient;
        const restore = save_config(['IO_READ_SKIP_DIGESTS']);
        mocha.afterEach(restore);

        const coder_config = {
            digest_type: 'sha384',
            frag_digest_type: 'sha1',
            compress_type: 'snappy',
            cipher_type: 'aes-256-gcm',
            data_frags: 1,
            parity_frags: 0,
        };

        // encode, then corrupt one stored digest; the frag data stays correct
        function encoded_chunk(corrupt) {
            const data = crypto.randomBytes(256 * 1024);
            const chunk = { size: data.length, data, chunk_coder_config: coder_config };
            nb_native().chunk_coder('enc', chunk);
            delete chunk.data;
            const bad = crypto.randomBytes(8).toString('base64');
            if (corrupt === 'chunk') chunk.digest_b64 = bad;
            if (corrupt === 'frag') chunk.frags[0].digest_b64 = bad;
            return { chunk, data };
        }

        // MapClient.decode_chunk with only the fields it reads
        function decode(chunk, verification_mode = false) {
            const mc = { verification_mode, allow_decode_output_pool: false };
            return MapClient.prototype.decode_chunk.call(mc, chunk);
        }

        for (const corrupt of ['chunk', 'frag']) {
            mocha.it(`stock: a wrong ${corrupt} digest fails the decode`, async function() {
                config.IO_READ_SKIP_DIGESTS = false;
                const { chunk } = encoded_chunk(corrupt);
                await assert.rejects(decode(chunk));
            });

            mocha.it(`on: a wrong ${corrupt} digest is not checked, data is correct`, async function() {
                config.IO_READ_SKIP_DIGESTS = true;
                const { chunk, data } = encoded_chunk(corrupt);
                await decode(chunk);
                assert.ok(chunk.data.equals(data));
                assert.strictEqual(chunk.skip_digests, undefined, 'flag must not stay on the chunk');
            });
        }

        mocha.it('on, verification mode: digests are still checked', async function() {
            config.IO_READ_SKIP_DIGESTS = true;
            const { chunk } = encoded_chunk('chunk');
            await assert.rejects(decode(chunk, true));
        });

        mocha.it('on: correct digests still decode (flag does not break the normal case)', async function() {
            config.IO_READ_SKIP_DIGESTS = true;
            const { chunk, data } = encoded_chunk();
            await decode(chunk);
            assert.ok(chunk.data.equals(data));
        });

        mocha.it('the shared chunk_coder_config is never changed', async function() {
            config.IO_READ_SKIP_DIGESTS = true;
            const before = { ...coder_config };
            const { chunk } = encoded_chunk('frag');
            await decode(chunk);
            assert.deepStrictEqual(coder_config, before);
        });
    });

    mocha.describe('IO_READ_SKIP_DIGESTS: agent read_block skips the block data digest on request', function() {
        const crypto = require('crypto');
        const BlockStoreBase = require('../../../agent/block_store_services/block_store_base').BlockStoreBase;

        function store_with(data, stored_digest_b64) {
            const store = new BlockStoreBase({ node_name: 'test-node' });
            store.reads = 0;
            store._read_block = async block_md => {
                store.reads += 1;
                return { data, block_md: { id: block_md.id, digest_type: 'sha1', digest_b64: stored_digest_b64 } };
            };
            return store;
        }

        function req(id, digest_b64, skip_digest) {
            const block_md = { id, digest_type: 'sha1', digest_b64 };
            return { rpc_params: skip_digest === undefined ? { block_md } : { block_md, skip_digest } };
        }

        mocha.it('stock request: a data digest mismatch is TAMPERING', async function() {
            const data = crypto.randomBytes(4096);
            const wrong = crypto.createHash('sha1').update('other').digest('base64');
            const store = store_with(data, wrong);
            await assert.rejects(store.read_block(req('b1', wrong)), err => err.rpc_code === 'TAMPERING');
        });

        mocha.it('skip_digest request: the data digest is not computed, data is returned', async function() {
            const data = crypto.randomBytes(4096);
            const wrong = crypto.createHash('sha1').update('other').digest('base64');
            const store = store_with(data, wrong);
            const reply = await store.read_block(req('b2', wrong, true));
            const { RPC_BUFFERS } = require('../../../rpc');
            assert.ok(reply[RPC_BUFFERS].data.equals(data));
            assert.deepStrictEqual(Object.getOwnPropertySymbols(reply.block_md).length, 1,
                'only the internal marker symbol; not part of the encoded reply');
        });

        mocha.it('skip_digest request: the block md check stays on', async function() {
            const data = crypto.randomBytes(4096);
            const digest = crypto.createHash('sha1').update(data).digest('base64');
            const store = store_with(data, digest);
            const r = req('b3', digest, true);
            r.rpc_params.block_md.digest_b64 = crypto.createHash('sha1').update('x').digest('base64');
            await assert.rejects(store.read_block(r), err => err.rpc_code === 'TAMPERING');
        });

        mocha.it('read_block schema accepts skip_digest', function() {
            const api = require('../../../api/block_store_api');
            assert.deepStrictEqual(api.methods.read_block.params.properties.skip_digest, { type: 'boolean' });
        });
    });

});
