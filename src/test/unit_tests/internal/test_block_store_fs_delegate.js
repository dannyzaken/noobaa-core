/* Copyright (C) 2026 NooBaa */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mocha = require('mocha');

const config = require('../../../../config');
const { RPC_BUFFERS } = require('../../../rpc/rpc_buffers');
const { get_block_data_path, get_block_meta_path } = require('../../../agent/block_store_services/block_store_path');
const fs_delegate = require('../../../agent/block_store_services/block_store_fs_delegate');

const {
    IDENTITY_FILE_NAME,
    REASONS,
    FsBlockDelegate,
    is_read_enabled,
    identity_writes_enabled,
    node_id_from_auth_token,
    write_node_identity,
    read_with_rpc_fallback,
    format_stats_line,
} = fs_delegate;

const CONFIG_KEYS = [
    'BLOCK_STORE_FS_DELEGATE_READ',
    'BLOCK_STORE_FS_DELEGATE_ROOT',
    'BLOCK_STORE_FS_DELEGATE_IDENTITY',
    'BLOCK_STORE_FS_DELEGATE_STATS_INTERVAL_MS',
    'BLOCK_STORE_FS_DELEGATE_RESCAN_MIN_MS',
];

const silent_log = {
    warn() { return undefined; },
    log0() { return undefined; },
};

function saved_config() {
    const saved = {};
    for (const key of CONFIG_KEYS) saved[key] = config[key];
    return saved;
}

function restore_config(saved) {
    for (const key of CONFIG_KEYS) config[key] = saved[key];
}

function sha256_b64(data) {
    return crypto.createHash('sha256').update(data).digest('base64');
}

function jwt_with(payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return 'e30.' + body + '.sig';
}

function block_md(id, data, extra) {
    return {
        id,
        node: 'node-1',
        node_type: 'BLOCK_STORE_FS',
        size: data.length,
        digest_type: 'sha256',
        digest_b64: sha256_b64(data),
        ...extra,
    };
}

function xattr_of(stored) {
    const xattr = {};
    xattr[config.BLOCK_STORE_FS_XATTR_BLOCK_MD] = JSON.stringify(stored);
    return xattr;
}

function stored_md(id, data) {
    return {
        id,
        digest_type: 'sha256',
        digest_b64: sha256_b64(data),
    };
}

function make_delegate(read_file, log) {
    return new FsBlockDelegate({
        read_file,
        log: log || silent_log,
    });
}

function scripted_read(steps) {
    return async function read_file() {
        const step = steps.shift();
        if (!step) throw new Error('unexpected read');
        if (step.throw) throw step.throw;
        return step.res;
    };
}

function coded_error(code, message) {
    const err = new Error(message || code);
    err.code = code;
    return err;
}

function enable_read(root) {
    config.BLOCK_STORE_FS_DELEGATE_READ = true;
    config.BLOCK_STORE_FS_DELEGATE_ROOT = root;
}

async function with_temp(fn) {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'nb-fs-delegate-'));
    try {
        await fn(root);
    } finally {
        await fs.promises.rm(root, { recursive: true, force: true });
    }
}

function disk_read_file() {
    return async function read_file(file_fs_context, file_path, options) {
        const data = await fs.promises.readFile(file_path);
        if (!(options && options.read_xattr)) return { data, stat: {} };
        let xattr = {};
        try {
            const text = await fs.promises.readFile(file_path + '.xattr.json', 'utf8');
            xattr = JSON.parse(text);
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
        }
        return { data, stat: { xattr } };
    };
}

async function plant_block(agent_root, block_id, data) {
    const block_path = get_block_data_path(agent_root, block_id);
    await fs.promises.mkdir(path.dirname(block_path), { recursive: true });
    await fs.promises.writeFile(block_path, data);
    await fs.promises.writeFile(
        block_path + '.xattr.json',
        JSON.stringify(xattr_of(stored_md(block_id, data))),
    );
    return block_path;
}

mocha.describe('block store fs delegate', function() {
    let saved;

    mocha.beforeEach(function() {
        saved = saved_config();
        config.BLOCK_STORE_FS_DELEGATE_STATS_INTERVAL_MS = 0;
        config.BLOCK_STORE_FS_DELEGATE_RESCAN_MIN_MS = 0;
    });

    mocha.afterEach(function() {
        restore_config(saved);
    });

    mocha.describe('path mapping', function() {
        mocha.it('uses the last 3 hex digits and other.blocks', function() {
            const hex_id = '0123456789abcdef01234567';
            assert.strictEqual(hex_id.slice(-3), '567');
            assert.strictEqual(
                get_block_data_path('/agent', hex_id),
                path.join('/agent', 'blocks_tree', '567.blocks', hex_id + '.data'),
            );
            assert.strictEqual(
                get_block_meta_path('/agent', hex_id),
                path.join('/agent', 'blocks_tree', '567.blocks', hex_id + '.meta'),
            );
            assert.strictEqual(
                get_block_data_path('/agent', 'ab'),
                path.join('/agent', 'blocks_tree', 'ab.blocks', 'ab.data'),
            );
            assert.strictEqual(
                get_block_data_path('/agent', 'not-hex'),
                path.join('/agent', 'blocks_tree', 'other.blocks', 'not-hex.data'),
            );
        });

        mocha.it('BlockStoreFs calls the shared helper', function() {
            const src = fs.readFileSync(
                path.join(__dirname, '../../../agent/block_store_services/block_store_fs.js'),
                'utf8',
            );
            assert.ok(src.includes('return get_block_data_path(this.root_path, block_id);'));
            assert.ok(src.includes('return get_block_meta_path(this.root_path, block_id);'));
            const base = fs.readFileSync(
                path.join(__dirname, '../../../agent/block_store_services/block_store_base.js'),
                'utf8',
            );
            assert.ok(base.includes("require('./block_store_path')"));
        });
    });

    mocha.describe('identity file and scan', function() {
        mocha.it('decodes node_id from the agent token payload', function() {
            assert.strictEqual(node_id_from_auth_token(''), '');
            assert.strictEqual(node_id_from_auth_token('not-a-jwt'), '');
            assert.strictEqual(node_id_from_auth_token(jwt_with({ role: 'agent' })), '');
            const id = '507f1f77bcf86cd799439011';
            const token = jwt_with({ extra: { node_id: id } }) + '\n';
            assert.strictEqual(node_id_from_auth_token(Buffer.from(token)), id);
            assert.strictEqual(
                node_id_from_auth_token(jwt_with({ extra: { node_id: { $oid: id } } })),
                id,
            );
        });

        mocha.it('does not write an identity file when the flags are off', async function() {
            await with_temp(async function(root) {
                config.BLOCK_STORE_FS_DELEGATE_READ = false;
                config.BLOCK_STORE_FS_DELEGATE_IDENTITY = false;
                assert.strictEqual(identity_writes_enabled(), false);
                const wrote = await write_node_identity(root, 'node-1', 'agent-a');
                assert.strictEqual(wrote, false);
                const names = await fs.promises.readdir(root);
                assert.deepStrictEqual(names, []);
            });
        });

        mocha.it('writes and scans identity files, skipping blocks_tree', async function() {
            await with_temp(async function(root) {
                config.BLOCK_STORE_FS_DELEGATE_IDENTITY = true;
                config.BLOCK_STORE_FS_DELEGATE_READ = false;
                assert.strictEqual(identity_writes_enabled(), true);
                const node_a = path.join(root, 'pod-a', 'node-a');
                const node_b = path.join(root, 'pod-b');
                const hidden = path.join(node_a, 'blocks_tree', '567.blocks');
                await fs.promises.mkdir(node_a, { recursive: true });
                await fs.promises.mkdir(node_b, { recursive: true });
                await fs.promises.mkdir(hidden, { recursive: true });
                assert.strictEqual(await write_node_identity(node_a, 'id-a', 'agent-a'), true);
                assert.strictEqual(await write_node_identity(node_a, 'id-a', 'agent-a'), false);
                assert.strictEqual(await write_node_identity(node_b, 'id-b', 'agent-b'), true);
                const hidden_body = JSON.stringify({ node_id: 'id-hidden', node_name: 'nope' });
                await fs.promises.writeFile(path.join(hidden, IDENTITY_FILE_NAME), hidden_body);
                const bad = path.join(root, 'bad');
                await fs.promises.mkdir(bad);
                await fs.promises.writeFile(path.join(bad, IDENTITY_FILE_NAME), '{');
                const dup = path.join(root, 'dup');
                await fs.promises.mkdir(dup);
                await fs.promises.writeFile(
                    path.join(dup, IDENTITY_FILE_NAME),
                    JSON.stringify({ node_id: 'id-a', node_name: 'other' }),
                );

                config.BLOCK_STORE_FS_DELEGATE_ROOT = root;
                const warnings = [];
                const delegate = make_delegate(null, {
                    warn(msg) { warnings.push(String(msg)); },
                    log0: silent_log.log0,
                });
                await delegate.refresh_mapping(true);
                const mapped_a = delegate.node_dirs.get('id-a');
                assert.ok(mapped_a === node_a || mapped_a === dup);
                assert.strictEqual(delegate.node_dirs.get('id-b'), node_b);
                assert.strictEqual(delegate.node_dirs.has('id-hidden'), false);
                assert.strictEqual(delegate.node_dirs.size, 2);
                assert.ok(warnings.some(msg => msg.includes('bad identity')));
                assert.ok(warnings.some(msg => msg.includes('duplicate node_id')));

                const text = await fs.promises.readFile(path.join(node_a, IDENTITY_FILE_NAME), 'utf8');
                assert.deepStrictEqual(JSON.parse(text), { node_id: 'id-a', node_name: 'agent-a' });
            });
        });

        mocha.it('rate-limits a rescan and still rescans when forced', async function() {
            await with_temp(async function(root) {
                config.BLOCK_STORE_FS_DELEGATE_IDENTITY = true;
                config.BLOCK_STORE_FS_DELEGATE_ROOT = root;
                config.BLOCK_STORE_FS_DELEGATE_RESCAN_MIN_MS = 60 * 1000;
                const first = path.join(root, 'first');
                await fs.promises.mkdir(first);
                await write_node_identity(first, 'id-1', 'first');
                const delegate = make_delegate();
                await delegate.refresh_mapping(true);
                assert.strictEqual(delegate.node_dirs.get('id-1'), first);

                const second = path.join(root, 'second');
                await fs.promises.mkdir(second);
                await write_node_identity(second, 'id-2', 'second');
                await delegate.refresh_mapping(false);
                assert.strictEqual(delegate.node_dirs.has('id-2'), false);
                await delegate.refresh_mapping(true);
                assert.strictEqual(delegate.node_dirs.get('id-2'), second);
            });
        });
    });
});

mocha.describe('block store fs delegate reads', function() {
    let saved;

    mocha.beforeEach(function() {
        saved = saved_config();
        config.BLOCK_STORE_FS_DELEGATE_STATS_INTERVAL_MS = 0;
        config.BLOCK_STORE_FS_DELEGATE_RESCAN_MIN_MS = 0;
        enable_read('/mnt/nb-blocks');
    });

    mocha.afterEach(function() {
        restore_config(saved);
    });

    mocha.it('stays on the rpc path when the env is off', async function() {
        config.BLOCK_STORE_FS_DELEGATE_READ = false;
        assert.strictEqual(is_read_enabled(), false);
        let reads = 0;
        let rpc_calls = 0;
        const delegate = make_delegate(async function read_file() {
            reads += 1;
            return { data: Buffer.alloc(0), stat: {} };
        });
        const rpc_body = { via: 'rpc' };
        const res = await read_with_rpc_fallback(
            block_md('abc', Buffer.from('x')),
            async function rpc_read() {
                rpc_calls += 1;
                return rpc_body;
            },
            { timeout: 1000 },
            delegate,
        );
        assert.strictEqual(res, rpc_body);
        assert.strictEqual(rpc_calls, 1);
        assert.strictEqual(reads, 0);
        assert.strictEqual(delegate.stats.reads, 0);

        config.BLOCK_STORE_FS_DELEGATE_READ = true;
        config.BLOCK_STORE_FS_DELEGATE_ROOT = '';
        assert.strictEqual(is_read_enabled(), false);
        config.BLOCK_STORE_FS_DELEGATE_ROOT = '/';
        assert.strictEqual(is_read_enabled(), false);
        config.BLOCK_STORE_FS_DELEGATE_IDENTITY = true;
        config.BLOCK_STORE_FS_DELEGATE_READ = false;
        assert.strictEqual(identity_writes_enabled(), true);
        config.BLOCK_STORE_FS_DELEGATE_READ = true;
        config.BLOCK_STORE_FS_DELEGATE_ROOT = '/mnt/nb-blocks';
        assert.strictEqual(is_read_enabled(), true);
    });

    mocha.it('returns the rpc buffer shape and counts bytes', async function() {
        const data = Buffer.from('block-bytes');
        const md = block_md('0123456789abcdef01234567', data);
        const delegate = make_delegate(scripted_read([
            { res: { data, stat: { xattr: xattr_of(stored_md(md.id, data)) } } },
        ]));
        delegate.node_dirs.set(md.node, '/agent');
        const res = await delegate.read_block(md);
        assert.strictEqual(res.block_md, md);
        assert.ok(res[RPC_BUFFERS].data.equals(data));
        assert.strictEqual(delegate.stats.reads, 1);
        assert.strictEqual(delegate.stats.bytes, data.length);
        const line = format_stats_line(delegate);
        assert.ok(line.includes('reads=1'));
        assert.ok(line.includes('bytes=' + data.length));
        assert.ok(line.includes('enoent:0'));
        assert.ok(line.includes('no_mapping:0'));
    });

    mocha.it('accepts a legacy .meta file when the xattr is missing', async function() {
        const data = Buffer.from('meta-bytes');
        const md = block_md('aabbccddeeff001122334455', data);
        const stored = stored_md(md.id, data);
        const delegate = make_delegate(scripted_read([
            { res: { data, stat: { xattr: {} } } },
            { res: { data: Buffer.from(JSON.stringify(stored)), stat: {} } },
        ]));
        delegate.node_dirs.set(md.node, '/agent');
        const res = await delegate.read_block(md);
        assert.ok(res[RPC_BUFFERS].data.equals(data));
    });

    mocha.it('retries without xattr on ENOTSUP', async function() {
        const data = Buffer.from('nosup');
        const md = block_md('aabbccddeeff001122334456', data);
        const delegate = make_delegate(scripted_read([
            { throw: coded_error('ENOTSUP') },
            { res: { data, stat: { xattr: xattr_of(stored_md(md.id, data)) } } },
        ]));
        delegate.node_dirs.set(md.node, '/agent');
        const res = await delegate.read_block(md);
        assert.ok(res[RPC_BUFFERS].data.equals(data));
        assert.strictEqual(delegate.stats.reads, 1);
    });

    async function expect_reason(read_file, md, reason) {
        const warnings = [];
        const delegate = make_delegate(read_file, {
            warn(msg) { warnings.push(String(msg)); },
            log0: silent_log.log0,
        });
        delegate.node_dirs.set('node-1', '/agent');
        const rpc_body = Buffer.from('rpc-fallback-bytes');
        let rpc_calls = 0;
        const res = await read_with_rpc_fallback(md, async function rpc_read() {
            rpc_calls += 1;
            return rpc_body;
        }, { timeout: 1000 }, delegate);
        assert.strictEqual(res, rpc_body);
        assert.strictEqual(rpc_calls, 1);
        assert.strictEqual(delegate.stats.reads, 0);
        assert.strictEqual(delegate.stats.fallbacks[reason], 1);
        assert.strictEqual(warnings.length, 1);
        assert.ok(warnings[0].includes('reason=' + reason));
        return delegate;
    }

    mocha.it('falls back on each error class and logs the class once', async function() {
        const data = Buffer.from('abcd');
        const good = block_md('0123456789abcdef01234567', data);
        const cases = [
            {
                reason: REASONS.ENOENT,
                read_file: scripted_read([{ throw: coded_error('ENOENT') }]),
                md: good,
            },
            {
                reason: REASONS.EIO,
                read_file: scripted_read([{ throw: coded_error('EIO') }]),
                md: good,
            },
            {
                reason: REASONS.EACCES,
                read_file: scripted_read([{ throw: coded_error('EACCES') }]),
                md: good,
            },
            {
                reason: REASONS.OTHER,
                read_file: scripted_read([{ throw: new Error('boom') }]),
                md: good,
            },
            {
                reason: REASONS.XATTR_MISSING,
                read_file: scripted_read([
                    { res: { data, stat: { xattr: {} } } },
                    { throw: coded_error('ENOENT') },
                ]),
                md: good,
            },
            {
                reason: REASONS.ID_MISMATCH,
                read_file: scripted_read([{
                    res: { data, stat: { xattr: xattr_of({ id: 'other-id', digest_b64: good.digest_b64 }) } },
                }]),
                md: good,
            },
            {
                reason: REASONS.SIZE_MISMATCH,
                read_file: scripted_read([{
                    res: { data, stat: { xattr: xattr_of(stored_md(good.id, data)) } },
                }]),
                md: block_md(good.id, data, { size: data.length + 5 }),
            },
            {
                reason: REASONS.DIGEST_MISMATCH,
                read_file: scripted_read([{
                    res: { data, stat: { xattr: xattr_of(stored_md(good.id, Buffer.from('zzzz'))) } },
                }]),
                md: block_md(good.id, data, { digest_b64: sha256_b64(Buffer.from('zzzz')) }),
            },
        ];
        for (const item of cases) {
            await expect_reason(item.read_file, item.md, item.reason);
        }

        const warnings = [];
        const delegate = make_delegate(scripted_read([
            { throw: coded_error('ENOENT') },
            { throw: coded_error('ENOENT') },
        ]), {
            warn(msg) { warnings.push(String(msg)); },
            log0: silent_log.log0,
        });
        delegate.node_dirs.set('node-1', '/agent');
        await read_with_rpc_fallback(good, async function rpc_read() {
            return Buffer.from('a');
        }, { timeout: 1000 }, delegate);
        await read_with_rpc_fallback(good, async function rpc_read() {
            return Buffer.from('b');
        }, { timeout: 1000 }, delegate);
        assert.strictEqual(delegate.stats.fallbacks[REASONS.ENOENT], 2);
        assert.strictEqual(warnings.length, 1);
    });

    mocha.it('falls back when the node is not mapped, and on timeout', async function() {
        await with_temp(async function(root) {
            enable_read(root);
            const delegate = make_delegate(async function read_file() {
                throw new Error('should not read');
            });
            const md = block_md('0123456789abcdef01234567', Buffer.from('x'), { node: 'missing' });
            const res = await read_with_rpc_fallback(md, async function rpc_read() {
                return 'rpc-miss';
            }, { timeout: 1000 }, delegate);
            assert.strictEqual(res, 'rpc-miss');
            assert.strictEqual(delegate.stats.fallbacks[REASONS.NO_MAPPING], 1);

            const no_node = block_md('0123456789abcdef01234567', Buffer.from('x'), { node: '' });
            await assert.rejects(
                () => delegate.read_block(no_node),
                err => err.delegate_reason === REASONS.NO_MAPPING,
            );
        });

        const hanging = make_delegate(function read_file() {
            return new Promise(function hang() { return undefined; });
        });
        hanging.node_dirs.set('node-1', '/agent');
        const started = Date.now();
        const res = await read_with_rpc_fallback(
            block_md('0123456789abcdef01234567', Buffer.from('x')),
            async function rpc_read() { return 'rpc-timeout'; },
            { timeout: 30 },
            hanging,
        );
        assert.strictEqual(res, 'rpc-timeout');
        assert.strictEqual(hanging.stats.fallbacks[REASONS.TIMEOUT], 1);
        assert.ok(Date.now() - started < 2000);
    });

    mocha.it('propagates an rpc failure after counting the delegate fallback', async function() {
        const delegate = make_delegate(scripted_read([{ throw: coded_error('EIO') }]));
        delegate.node_dirs.set('node-1', '/agent');
        await assert.rejects(
            () => read_with_rpc_fallback(
                block_md('0123456789abcdef01234567', Buffer.from('x')),
                async function rpc_read() { throw new Error('rpc down'); },
                { timeout: 1000 },
                delegate,
            ),
            /rpc down/,
        );
        assert.strictEqual(delegate.stats.fallbacks[REASONS.EIO], 1);
        assert.strictEqual(delegate.stats.reads, 0);
    });
});

mocha.describe('block store fs delegate local layout', function() {
    let saved;

    mocha.beforeEach(function() {
        saved = saved_config();
        config.BLOCK_STORE_FS_DELEGATE_STATS_INTERVAL_MS = 0;
        config.BLOCK_STORE_FS_DELEGATE_RESCAN_MIN_MS = 0;
        config.BLOCK_STORE_FS_DELEGATE_IDENTITY = true;
    });

    mocha.afterEach(function() {
        restore_config(saved);
    });

    mocha.it('reads distinct blocks and falls back when an agent dir is removed', async function() {
        await with_temp(async function(root) {
            enable_read(root);
            const agent_a = path.join(root, 'pod-a', 'node-a');
            const agent_b = path.join(root, 'pod-b', 'node-b');
            await fs.promises.mkdir(agent_a, { recursive: true });
            await fs.promises.mkdir(agent_b, { recursive: true });
            await write_node_identity(agent_a, 'id-a', 'agent-a');
            await write_node_identity(agent_b, 'id-b', 'agent-b');
            const data_a = Buffer.from('content-aaa-unique');
            const data_b = Buffer.from('content-bbb-other');
            const id_a = '111111111111111111111aaa';
            const id_b = '222222222222222222222bbb';
            await plant_block(agent_a, id_a, data_a);
            await plant_block(agent_b, id_b, data_b);
            assert.notStrictEqual(data_a.equals(data_b), true);

            const delegate = make_delegate(disk_read_file());
            const md_a = block_md(id_a, data_a, { node: 'id-a' });
            const md_b = block_md(id_b, data_b, { node: 'id-b' });
            const got_a = await delegate.read_block(md_a);
            const got_b = await delegate.read_block(md_b);
            assert.ok(got_a[RPC_BUFFERS].data.equals(data_a));
            assert.ok(got_b[RPC_BUFFERS].data.equals(data_b));
            assert.strictEqual(delegate.stats.reads, 2);
            assert.strictEqual(delegate.stats.bytes, data_a.length + data_b.length);

            // Removing the directory (not renaming it inside the mount) is what
            // drops the mapping: a rescan follows the identity file wherever it
            // still sits under the delegate root.
            await fs.promises.rm(agent_a, { recursive: true, force: true });
            const rpc_a = await read_with_rpc_fallback(md_a, async function rpc_read() {
                return { via: 'rpc', id: id_a };
            }, { timeout: 1000 }, delegate);
            assert.deepStrictEqual(rpc_a, { via: 'rpc', id: id_a });
            assert.strictEqual(delegate.stats.fallbacks[REASONS.ENOENT], 1);
            assert.strictEqual(delegate.stats.reads, 2);

            delegate.last_scan_ms = 0;
            delegate.node_dirs.clear();
            const rpc_again = await read_with_rpc_fallback(md_a, async function rpc_read() {
                return { via: 'rpc-after-scan' };
            }, { timeout: 1000 }, delegate);
            assert.deepStrictEqual(rpc_again, { via: 'rpc-after-scan' });
            assert.strictEqual(delegate.stats.fallbacks[REASONS.NO_MAPPING], 1);

            const still_b = await delegate.read_block(md_b);
            assert.ok(still_b[RPC_BUFFERS].data.equals(data_b));
            assert.strictEqual(delegate.stats.reads, 3);
        });
    });

    mocha.it('reads blocks written by BlockStoreFs when the native addon is built', async function() {
        this.timeout(120000); // eslint-disable-line no-invalid-this
        let BlockStoreFs;
        try {
            require('../../../util/nb_native')();
            BlockStoreFs = require('../../../agent/block_store_services/block_store_fs').BlockStoreFs;
        } catch (err) {
            console.log('skip native BlockStoreFs check:', err.message);
            this.skip(); // eslint-disable-line no-invalid-this
        }
        await with_temp(async function(root) {
            enable_read(root);
            const agent_root = path.join(root, 'agent-native');
            await fs.promises.mkdir(agent_root, { recursive: true });
            await write_node_identity(agent_root, 'native-node', 'native-agent');
            const store = new BlockStoreFs({
                root_path: agent_root,
                node_name: 'native-agent',
                rpc_client: {},
            });
            await store.init();
            const data_a = Buffer.from('native-block-alpha');
            const data_b = Buffer.from('native-block-beta-different');
            const id_a = 'aaaaaaaaaaaaaaaaaaaaaaaa';
            const id_b = 'bbbbbbbbbbbbbbbbbbbbbbbb';
            const md_a = block_md(id_a, data_a, { node: 'native-node' });
            const md_b = block_md(id_b, data_b, { node: 'native-node' });
            await store._write_block(md_a, data_a, { ignore_usage: true });
            await store._write_block(md_b, data_b, { ignore_usage: true });
            assert.ok(fs.existsSync(get_block_data_path(agent_root, id_a)));

            const delegate = new FsBlockDelegate({
                read_file: fs_delegate.default_read_file,
                log: silent_log,
            });
            const got_a = await delegate.read_block(md_a);
            const got_b = await delegate.read_block(md_b);
            assert.ok(got_a[RPC_BUFFERS].data.equals(data_a));
            assert.ok(got_b[RPC_BUFFERS].data.equals(data_b));
            assert.strictEqual(delegate.stats.reads, 2);
            assert.strictEqual(delegate.stats.bytes, data_a.length + data_b.length);

            await fs.promises.rm(agent_root, { recursive: true, force: true });
            delegate.last_scan_ms = 0;
            delegate.node_dirs.clear();
            const rpc = await read_with_rpc_fallback(md_a, async function rpc_read() {
                return { via: 'rpc' };
            }, { timeout: 1000 }, delegate);
            assert.deepStrictEqual(rpc, { via: 'rpc' });
            assert.strictEqual(delegate.stats.fallbacks[REASONS.NO_MAPPING], 1);
            assert.strictEqual(delegate.stats.reads, 2);
        });
    });

    mocha.it('wires the client and the agent to the delegate', function() {
        const client_src = fs.readFileSync(
            path.join(__dirname, '../../../agent/block_store_services/block_store_client.js'),
            'utf8',
        );
        assert.ok(client_src.includes("case 'BLOCK_STORE_FS':"));
        assert.ok(client_src.includes('fs_delegate.is_read_enabled()'));
        assert.ok(client_src.includes('fs_delegate.read_with_rpc_fallback('));
        const agent_src = fs.readFileSync(
            path.join(__dirname, '../../../agent/agent.js'),
            'utf8',
        );
        const publishes = agent_src.split('_publish_fs_delegate_identity(').length - 1;
        assert.strictEqual(publishes, 4);
        assert.ok(agent_src.includes('fs_delegate.node_id_from_auth_token(token)'));
        assert.ok(agent_src.includes('fs_delegate.node_id_from_auth_token(auth_token)'));
        assert.ok(agent_src.includes('fs_delegate.write_node_identity('));
    });
});

mocha.describe('block read buffer pool', function() {
    const block_read_buffer_pool = require('../../../util/block_read_buffer_pool');
    const POOL_KEYS = ['BLOCK_READ_BUFFER_POOL', 'BLOCK_READ_BUFFER_POOL_STATS_INTERVAL_MS'];
    let saved;
    let saved_pool;

    mocha.beforeEach(function() {
        saved = saved_config();
        saved_pool = {};
        for (const key of POOL_KEYS) saved_pool[key] = config[key];
        config.BLOCK_STORE_FS_DELEGATE_STATS_INTERVAL_MS = 0;
        config.BLOCK_STORE_FS_DELEGATE_RESCAN_MIN_MS = 0;
        config.BLOCK_READ_BUFFER_POOL_STATS_INTERVAL_MS = 0;
        enable_read('/mnt/nb-blocks');
    });

    mocha.afterEach(function() {
        restore_config(saved);
        for (const key of POOL_KEYS) config[key] = saved_pool[key];
    });

    mocha.it('reuses released buffers by size class and ignores foreign buffers', function() {
        const pool = new block_read_buffer_pool.BlockReadBufferPool({ class_bytes: 1024, max_idle_bytes: 4096 });
        const a = pool.get(1000);
        assert.strictEqual(a.length, 1000);
        assert.strictEqual(pool.release(Buffer.alloc(1000)), false);
        assert.strictEqual(pool.release(a), true);
        assert.strictEqual(pool.release(a), false, 'a second release is a no-op');
        const b = pool.get(700);
        assert.strictEqual(b.length, 700);
        assert.strictEqual(b.buffer, a.buffer, 'same 1024 class reuses the base');
        const c = pool.get(1500);
        assert.notStrictEqual(c.buffer, a.buffer, '2048 class is a new base');
        assert.deepStrictEqual(
            { hits: pool.stats.hits, misses: pool.stats.misses, releases: pool.stats.releases },
            { hits: 1, misses: 2, releases: 1 },
        );
    });

    mocha.it('drops buffers above the idle cap', function() {
        const pool = new block_read_buffer_pool.BlockReadBufferPool({ class_bytes: 1024, max_idle_bytes: 1024 });
        const a = pool.get(1024);
        const b = pool.get(1024);
        pool.release(a);
        pool.release(b);
        assert.strictEqual(pool.idle_bytes, 1024);
        assert.strictEqual(pool.stats.dropped, 1);
    });

    mocha.it('get_pool follows the config flag', function() {
        config.BLOCK_READ_BUFFER_POOL = false;
        assert.strictEqual(block_read_buffer_pool.get_pool(), null);
        config.BLOCK_READ_BUFFER_POOL = true;
        const pool = block_read_buffer_pool.get_pool();
        assert.ok(pool);
        assert.strictEqual(block_read_buffer_pool.get_pool(), pool);
    });

    mocha.it('the delegate reads into a pooled buffer of the block size', async function() {
        config.BLOCK_READ_BUFFER_POOL = true;
        const data = Buffer.from('pooled-block-bytes');
        const md = block_md('0123456789abcdef01234567', data);
        let seen;
        const delegate = make_delegate(async function read_file(ctx, file_path, options) {
            seen = options;
            data.copy(options.buffer);
            return {
                data: options.buffer,
                stat: { size: data.length, xattr: xattr_of(stored_md(md.id, data)) },
            };
        });
        delegate.node_dirs.set(md.node, '/agent');
        const res = await delegate.read_block(md);
        const out = res[RPC_BUFFERS].data;
        assert.ok(seen && seen.read_xattr && Buffer.isBuffer(seen.buffer));
        assert.strictEqual(out, seen.buffer);
        assert.ok(out.equals(data));
        assert.strictEqual(block_read_buffer_pool.get_pool().release(out), true);
    });

    mocha.it('a short file in a pooled buffer is a size mismatch', async function() {
        config.BLOCK_READ_BUFFER_POOL = true;
        const data = Buffer.from('pooled-block-bytes');
        const md = block_md('0123456789abcdef01234567', data);
        const delegate = make_delegate(async function read_file(ctx, file_path, options) {
            data.copy(options.buffer);
            return {
                data: options.buffer,
                stat: { size: data.length - 1, xattr: xattr_of(stored_md(md.id, data)) },
            };
        });
        delegate.node_dirs.set(md.node, '/agent');
        const res = await read_with_rpc_fallback(md, async function rpc_read() {
            return { via: 'rpc' };
        }, { timeout: 1000 }, delegate);
        assert.deepStrictEqual(res, { via: 'rpc' });
        assert.strictEqual(delegate.stats.fallbacks[REASONS.SIZE_MISMATCH], 1);
    });
});
