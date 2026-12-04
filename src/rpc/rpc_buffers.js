/* Copyright (C) 2026 NooBaa */
'use strict';

// The buffers key is a module of its own so a caller can tag reply buffers
// without loading the RPC stack (and the native addon it pulls in).
const RPC_BUFFERS = Symbol('RPC_BUFFERS');

exports.RPC_BUFFERS = RPC_BUFFERS;
