/* Copyright (C) 2026 NooBaa */
'use strict';

const mocha = require('mocha');
const assert = require('assert');
const config = require('../../../../config');
const buffer_utils = require('../../../util/buffer_utils');
const RpcRequest = require('../../../rpc/rpc_request');
const Defer = require('../../../util/defer');

const RPC_BUFFERS = RpcRequest.RPC_BUFFERS;
const { RPC_BUFFERS_IOV } = require('../../../rpc/rpc_buffers');

mocha.describe('RpcRequest RPC_IOV_BUFFERS (PERF PROTOTYPE, RHSTOR-9608)', function() {

    const prev = config.RPC_IOV_BUFFERS;

    mocha.afterEach(function() {
        config.RPC_IOV_BUFFERS = prev;
    });

    function make_response_msg(parts, total_len) {
        const meta = [{ name: 'data', len: total_len }];
        return {
            body: {
                took: 1,
                reply: {},
                buffers: meta,
            },
            buffers: parts.slice(),
        };
    }

    mocha.it('default off: joins into a single Buffer', function() {
        config.RPC_IOV_BUFFERS = false;
        const req = new RpcRequest();
        req._response_defer = new Defer();
        const p1 = Buffer.from('aaaa');
        const p2 = Buffer.from('bbbb');
        req._set_response(make_response_msg([p1, p2], 8));
        const data = req.reply[RPC_BUFFERS].data;
        assert.ok(Buffer.isBuffer(data));
        assert.strictEqual(data.toString(), 'aaaabbbb');
        assert.strictEqual(req.reply[RPC_BUFFERS][RPC_BUFFERS_IOV], undefined);
    });

    mocha.it('iov on: lazy join for generic callers, raw slices via IOV symbol', function() {
        config.RPC_IOV_BUFFERS = true;
        const req = new RpcRequest();
        req._response_defer = new Defer();
        const p1 = Buffer.from('cccc');
        const p2 = Buffer.from('dddd');
        req._set_response(make_response_msg([p1, p2], 8));
        const buffers = req.reply[RPC_BUFFERS];
        const iov = buffers[RPC_BUFFERS_IOV];
        assert.ok(iov);
        assert.ok(Array.isArray(iov.data));
        assert.strictEqual(iov.data.length, 2);
        assert.strictEqual(buffer_utils.join(iov.data, 8).toString(), 'ccccdddd');
        // getter joins once and caches
        const joined = buffers.data;
        assert.ok(Buffer.isBuffer(joined));
        assert.strictEqual(joined.toString(), 'ccccdddd');
        assert.strictEqual(buffers.data, joined);
    });
});
