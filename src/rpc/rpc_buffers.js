/* Copyright (C) 2026 NooBaa */
'use strict';

// The buffers key is a module of its own so a caller can tag reply buffers
// without loading the RPC stack (and the native addon it pulls in).
const RPC_BUFFERS = Symbol('RPC_BUFFERS');

// PERF PROTOTYPE (RHSTOR-9608, RPC_IOV_BUFFERS, matters on the ICE transport): with the
// switch on, the reply's buffers object also carries the received slices of each buffer under this key
// ({ [name]: Buffer[] }), so a consumer that accepts a list of buffers can skip
// the join. See RpcRequest._set_response().
const RPC_BUFFERS_IOV = Symbol('RPC_BUFFERS_IOV');

exports.RPC_BUFFERS = RPC_BUFFERS;
exports.RPC_BUFFERS_IOV = RPC_BUFFERS_IOV;
