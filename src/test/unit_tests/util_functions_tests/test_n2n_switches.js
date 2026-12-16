/* Copyright (C) 2026 NooBaa */
'use strict';

// PERF PROTOTYPE (RHSTOR-9608): env-only N2N switches for the ICE transport
// (ROLLBACK_N2N_TO_ICE=true). See config.N2N_TCP_TLS and config.N2N_ONREAD_POOL.

const mocha = require('mocha');
const assert = require('assert');
const config = require('../../../../config');

function save_config(keys) {
    const saved = {};
    for (const k of keys) saved[k] = config[k];
    return () => Object.assign(config, saved);
}

mocha.describe('N2N prototype switches (RHSTOR-9608)', function() {

    mocha.describe('N2N_TCP_TLS: core n2n_config override (nodes_monitor)', function() {
        const { apply_n2n_config_overrides } = require('../../../server/node_services/nodes_monitor');
        const restore = save_config(['N2N_TCP_TLS']);
        mocha.afterEach(restore);

        mocha.it('default: keeps tcp_tls from the system n2n_config', function() {
            config.N2N_TCP_TLS = true;
            assert.strictEqual(apply_n2n_config_overrides({ tcp_tls: true }).tcp_tls, true);
            assert.strictEqual(apply_n2n_config_overrides({ tcp_tls: false }).tcp_tls, false);
        });

        mocha.it('N2N_TCP_TLS=false: forces tcp_tls=false and keeps the other fields', function() {
            config.N2N_TCP_TLS = false;
            const out = apply_n2n_config_overrides({ tcp_tls: true, tcp_active: true, public_ips: ['1.2.3.4'] });
            assert.deepStrictEqual(out, { tcp_tls: false, tcp_active: true, public_ips: ['1.2.3.4'] });
        });
    });

    mocha.describe('N2N_TCP_TLS: endpoint side (RpcN2NAgent)', function() {
        const RpcN2NAgent = require('../../../rpc/rpc_n2n_agent');
        const restore = save_config(['N2N_TCP_TLS']);
        mocha.afterEach(restore);

        mocha.it('follows the env switch', function() {
            config.N2N_TCP_TLS = true;
            assert.strictEqual(new RpcN2NAgent({ send_signal: () => undefined }).n2n_config.tcp_tls, true);
            config.N2N_TCP_TLS = false;
            assert.strictEqual(new RpcN2NAgent({ send_signal: () => undefined }).n2n_config.tcp_tls, false);
        });
    });

    mocha.describe('N2N_ONREAD_POOL: endpoint passive TCP candidates (RpcN2NAgent)', function() {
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

        mocha.it('TLS on, pool on: the pool is inert, passive offered', function() {
            assert.deepStrictEqual(passive(true, true), { min: 60101, max: 60600 });
        });

        mocha.it('TLS off, pool on: no passive candidates (every socket is an active connect with onread)', function() {
            assert.strictEqual(passive(false, true), false);
        });
    });
});
