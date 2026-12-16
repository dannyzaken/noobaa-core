/* Copyright (C) 2026 NooBaa */
'use strict';

// PERF PROTOTYPE (RHSTOR-9608): the S3 endpoint reads BLOCK_STORE_FS block
// files from a shared filesystem mount (CephFS) instead of asking the agent
// over RPC. Writes, deletes, space and health stay on the agent.
//
// Deployment shape (see the perf campaigns for the ODF setup script):
//   - every pv-pool agent stores its blocks on one shared RWX CephFS volume,
//     each agent in its own subdirectory;
//   - the same volume is mounted on the endpoints, at BLOCK_STORE_FS_DELEGATE_ROOT.
//
// How a block read finds its file:
//   1. Identity. An agent with BLOCK_STORE_FS_DELEGATE_IDENTITY (or _READ) writes
//      <storage_path>/noobaa_node_identity.json with its node id once it knows it
//      (agent.js _publish_fs_delegate_identity).
//   2. Mapping. The endpoint walks ROOT (depth <= MAX_SCAN_DEPTH, skipping the
//      block trees) and maps node id -> agent storage dir from those files
//      (refresh_mapping). A block_md.node that is not in the map triggers a rescan,
//      rate-limited to one per BLOCK_STORE_FS_DELEGATE_RESCAN_MIN_MS.
//   3. Read. The block file path comes from the same helper BlockStoreFs uses
//      (block_store_path.get_block_data_path). The file is read with nb_native
//      readFile (on the libuv pool) together with its block md xattr, and checked
//      against the block_md the endpoint got from the DB: id, size, digest metadata
//      (verify_block). The data digest itself is checked by the chunk decoder
//      (frag sha1); BLOCK_STORE_FS_DELEGATE_VERIFY_DIGEST=true adds an extra sha1
//      on the main thread here.
//   4. Fallback. Any failure (no mapping, ENOENT, EACCES, missing xattr, a mismatch,
//      timeout) is counted by reason and the block is read from the agent over RPC
//      as before (read_with_rpc_fallback). So a wrong or partial setup is slow,
//      never wrong.
//
// Permissions: the endpoint process must be able to traverse the agent's node
// directory. The agent creates it 0700, so the prototype setup opens it (0755);
// a product version needs a shared group.
//
// Concurrency: map_client.read_block already holds IO_READ_CONCURRENCY_AGENT
// (keyed by node id) and IO_READ_CONCURRENCY_GLOBAL around
// block_store_client.read_block. This delegate runs inside that call, same
// as the cloud read delegates, so it does not take those semaphores again.
// A fallback RPC read stays inside the same permits.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const config = require('../../../config');
const P = require('../../util/promise');
const { RPC_BUFFERS } = require('../../rpc/rpc_buffers');
const block_read_buffer_pool = require('../../util/block_read_buffer_pool');
const {
    get_block_data_path,
    get_block_meta_path,
} = require('./block_store_path');

const IDENTITY_FILE_NAME = 'noobaa_node_identity.json';
const MAX_SCAN_DEPTH = 4;

const REASONS = Object.freeze({
    NO_MAPPING: 'no_mapping',
    ENOENT: 'enoent',
    EIO: 'eio',
    EACCES: 'eacces',
    XATTR_MISSING: 'xattr_missing',
    SIZE_MISMATCH: 'size_mismatch',
    ID_MISMATCH: 'id_mismatch',
    DIGEST_MISMATCH: 'digest_mismatch',
    TIMEOUT: 'timeout',
    OTHER: 'other',
});

const REASON_LIST = Object.values(REASONS);

class DelegateReadError extends Error {
    constructor(reason, cause) {
        const detail = cause && cause.message ? ': ' + cause.message : '';
        super(reason + detail);
        this.name = 'DelegateReadError';
        this.delegate_reason = reason;
        if (cause && cause.code) this.code = cause.code;
    }
}

function is_read_enabled() {
    return config.BLOCK_STORE_FS_DELEGATE_READ === true && delegate_root() !== '';
}

function identity_writes_enabled() {
    return config.BLOCK_STORE_FS_DELEGATE_IDENTITY === true ||
        config.BLOCK_STORE_FS_DELEGATE_READ === true;
}

// '/' would walk the host. An empty root is the stock (off) setting.
function delegate_root() {
    const root = config.BLOCK_STORE_FS_DELEGATE_ROOT;
    if (typeof root !== 'string') return '';
    if (root === '' || root === '/') return '';
    return root;
}

function empty_stats() {
    return {
        reads: 0,
        bytes: 0,
        fallbacks: {},
    };
}

function normalize_node_id(id) {
    if (!id) return '';
    if (typeof id === 'string') return id;
    if (typeof id === 'object' && id.$oid) return String(id.$oid);
    return String(id);
}

// The agent token is a JWT. We only need the payload the server just wrote;
// the read path still checks the block digest, so a bad id only causes a fallback.
function node_id_from_auth_token(token) {
    if (!token) return '';
    const raw = (Buffer.isBuffer(token) ? token.toString('utf8') : String(token)).trim();
    const parts = raw.split('.');
    if (parts.length < 2 || !parts[1]) return '';
    try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        return normalize_node_id(payload && payload.extra && payload.extra.node_id);
    } catch (err) {
        return '';
    }
}

function try_parse_block_md(raw) {
    if (!raw) return null;
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    if (!text) return null;
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object') return null;
        return parsed;
    } catch (err) {
        return null;
    }
}

function classify_fs_error(err) {
    if (err instanceof DelegateReadError) return err;
    const code = err && err.code;
    if (code === 'ENOENT') return new DelegateReadError(REASONS.ENOENT, err);
    if (code === 'EIO' || code === 'EREMOTEIO' || code === 'ENXIO') {
        return new DelegateReadError(REASONS.EIO, err);
    }
    if (code === 'EACCES' || code === 'EPERM') {
        return new DelegateReadError(REASONS.EACCES, err);
    }
    return new DelegateReadError(REASONS.OTHER, err);
}

function should_skip_dir(name) {
    return name === 'blocks_tree' || name === 'blocks' || name.endsWith('.blocks');
}

function fs_context() {
    return { do_ctime_check: !config.BLOCK_STORE_FS_TMFS_ENABLED };
}

function default_read_file(file_fs_context, file_path, options) {
    // Lazy so unit tests that inject read_file do not load the native addon.
    const nb_native = require('../../util/nb_native');
    return nb_native().fs.readFile(file_fs_context, file_path, options);
}

let cached_dbg;

function load_dbg() {
    if (cached_dbg) return cached_dbg;
    try {
        cached_dbg = require('../../util/debug_module')(__filename);
    } catch (err) {
        cached_dbg = {
            warn: msg => console.warn(msg),
            log0: msg => console.log(msg),
        };
    }
    return cached_dbg;
}

function format_fallbacks(fallbacks) {
    const parts = [];
    for (const reason of REASON_LIST) {
        parts.push(reason + ':' + (fallbacks[reason] || 0));
    }
    return parts.join(',');
}

function format_stats_line(delegate) {
    const stats = delegate.stats;
    return 'PERF PROTOTYPE fs-delegate reads=' + stats.reads +
        ' bytes=' + stats.bytes +
        ' mapped_nodes=' + delegate.node_dirs.size +
        ' fallbacks=' + format_fallbacks(stats.fallbacks);
}

class FsBlockDelegate {

    constructor(options = {}) {
        this._read_file = options.read_file || default_read_file;
        this._log = options.log || null;
        this.node_dirs = new Map();
        this.last_scan_ms = 0;
        this._scan_promise = null;
        this.stats = empty_stats();
        this._logged_reasons = new Set();
        this._warned = new Set();
        this._announced = false;
    }

    logger() {
        if (this._log) return this._log;
        return load_dbg();
    }

    warn_once(key, message) {
        if (this._warned.has(key)) return;
        this._warned.add(key);
        const logger = this.logger();
        if (logger.warn) logger.warn(message);
    }

    log_line(message) {
        const logger = this.logger();
        if (logger.log0) logger.log0(message);
        else if (logger.log) logger.log(message);
    }

    note_fallback(reason, err) {
        const key = REASON_LIST.includes(reason) ? reason : REASONS.OTHER;
        this.stats.fallbacks[key] = (this.stats.fallbacks[key] || 0) + 1;
        if (this._logged_reasons.has(key)) return;
        this._logged_reasons.add(key);
        const detail = err && err.message ? ' ' + err.message : '';
        this.logger().warn('PERF PROTOTYPE fs-delegate fallback reason=' + key + detail);
    }

    async refresh_mapping(force) {
        const now = Date.now();
        const min_ms = Number(config.BLOCK_STORE_FS_DELEGATE_RESCAN_MIN_MS) || 0;
        const recent = this.last_scan_ms && (now - this.last_scan_ms) < min_ms;
        if (!force && recent) return this.node_dirs;
        if (this._scan_promise) return this._scan_promise;
        this._scan_promise = this._scan_now().finally(() => {
            this._scan_promise = null;
        });
        return this._scan_promise;
    }

    async _scan_now() {
        const map = new Map();
        const root = delegate_root();
        if (root) await walk_identity_dirs(root, 0, map, this);
        this.node_dirs = map;
        this.last_scan_ms = Date.now();
        return map;
    }

    async read_block(block_md) {
        const node_id = block_md && block_md.node ? String(block_md.node) : '';
        if (!block_md || !block_md.id || !node_id) {
            throw new DelegateReadError(REASONS.NO_MAPPING);
        }
        let agent_root = this.node_dirs.get(node_id);
        if (!agent_root) {
            await this.refresh_mapping(false);
            agent_root = this.node_dirs.get(node_id);
        }
        if (!agent_root) throw new DelegateReadError(REASONS.NO_MAPPING);
        const data = await this._read_verified(agent_root, block_md);
        this.stats.reads += 1;
        this.stats.bytes += data.length;
        return {
            block_md,
            [RPC_BUFFERS]: { data },
        };
    }

    async _read_verified(agent_root, block_md) {
        const block_path = get_block_data_path(agent_root, block_md.id);
        // PERF PROTOTYPE: read into a pooled buffer when the size is known.
        // Never released on errors here (see block_read_buffer_pool.js).
        const pool = typeof block_md.size === 'number' ? block_read_buffer_pool.get_pool() : null;
        const target = pool ? pool.get(block_md.size) : undefined;
        const loaded = await this._load_block_file(block_path, target);
        const data = loaded && loaded.data;
        if (!Buffer.isBuffer(data)) {
            throw new DelegateReadError(REASONS.OTHER, new Error('block data is not a buffer'));
        }
        // with a caller buffer, stat.size is the valid length
        if (target && (!loaded.stat || loaded.stat.size !== target.length)) {
            throw new DelegateReadError(REASONS.SIZE_MISMATCH);
        }
        let stored_md = stored_md_from_xattr(loaded);
        if (!stored_md) stored_md = await this._read_meta_md(agent_root, block_md.id);
        if (!stored_md || (!stored_md.id && !stored_md.digest_b64)) {
            throw new DelegateReadError(REASONS.XATTR_MISSING);
        }
        verify_block(block_md, data, stored_md);
        return data;
    }

    async _load_block_file(file_path, buffer) {
        try {
            return await this._read_file(fs_context(), file_path, buffer ? { read_xattr: true, buffer } : { read_xattr: true });
        } catch (err) {
            if (!err || err.code !== 'ENOTSUP') throw classify_fs_error(err);
        }
        try {
            return await this._read_file(fs_context(), file_path, buffer ? { buffer } : undefined);
        } catch (err) {
            throw classify_fs_error(err);
        }
    }

    async _read_meta_md(agent_root, block_id) {
        const meta_path = get_block_meta_path(agent_root, block_id);
        try {
            const res = await this._read_file(fs_context(), meta_path);
            return try_parse_block_md(res && res.data);
        } catch (err) {
            if (err && err.code === 'ENOENT') return null;
            throw classify_fs_error(err);
        }
    }
}

function stored_md_from_xattr(loaded) {
    const xattr = loaded && loaded.stat && loaded.stat.xattr;
    if (!xattr) return null;
    return try_parse_block_md(xattr[config.BLOCK_STORE_FS_XATTR_BLOCK_MD]);
}

function verify_block(block_md, data, stored_md) {
    if (stored_md.id && String(stored_md.id) !== String(block_md.id)) {
        throw new DelegateReadError(REASONS.ID_MISMATCH);
    }
    if (stored_md.digest_b64 && block_md.digest_b64 &&
        stored_md.digest_b64 !== block_md.digest_b64) {
        throw new DelegateReadError(REASONS.DIGEST_MISMATCH);
    }
    if (stored_md.digest_type && block_md.digest_type &&
        stored_md.digest_type !== block_md.digest_type) {
        throw new DelegateReadError(REASONS.DIGEST_MISMATCH);
    }
    if (typeof block_md.size === 'number' && data.length !== block_md.size) {
        throw new DelegateReadError(REASONS.SIZE_MISMATCH);
    }
    // PERF PROTOTYPE: this hash runs synchronously on the endpoint main thread
    // (stock: the agent hashes on its main thread). Toggle so the test can
    // measure its cost; the native decoder still checks the frag digest.
    if (config.BLOCK_STORE_FS_DELEGATE_VERIFY_DIGEST !== false &&
        block_md.digest_type && block_md.digest_b64) {
        const digest_b64 = crypto.createHash(block_md.digest_type).update(data).digest('base64');
        if (digest_b64 !== block_md.digest_b64) {
            throw new DelegateReadError(REASONS.DIGEST_MISMATCH);
        }
    }
}

async function walk_identity_dirs(dir, depth, map, delegate) {
    if (depth > MAX_SCAN_DEPTH) return;
    let entries;
    try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
        const code = err && err.code ? err.code : '';
        delegate.warn_once('scan_readdir',
            'PERF PROTOTYPE fs-delegate scan failed dir=' + dir + ' code=' + code);
        return;
    }
    for (const ent of entries) {
        if (ent.name === IDENTITY_FILE_NAME && ent.isFile()) {
            await consider_identity(dir, map, delegate);
        } else if (ent.isDirectory() && !should_skip_dir(ent.name) && depth < MAX_SCAN_DEPTH) {
            await walk_identity_dirs(path.join(dir, ent.name), depth + 1, map, delegate);
        }
    }
}

async function consider_identity(dir, map, delegate) {
    const file_path = path.join(dir, IDENTITY_FILE_NAME);
    let parsed;
    try {
        parsed = JSON.parse(await fs.promises.readFile(file_path, 'utf8'));
    } catch (err) {
        delegate.warn_once('bad_identity',
            'PERF PROTOTYPE fs-delegate bad identity file ' + file_path);
        return;
    }
    const node_id = normalize_node_id(parsed && parsed.node_id);
    if (!node_id) {
        delegate.warn_once('bad_identity',
            'PERF PROTOTYPE fs-delegate identity missing node_id ' + file_path);
        return;
    }
    const prev = map.get(node_id);
    if (prev && prev !== dir) {
        delegate.warn_once('duplicate_identity',
            'PERF PROTOTYPE fs-delegate duplicate node_id=' + node_id +
            ' kept=' + prev + ' ignored=' + dir);
        return;
    }
    map.set(node_id, dir);
}

async function atomic_write_file(file_path, data) {
    const tmp_name = file_path + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp';
    try {
        await fs.promises.writeFile(tmp_name, data);
        await fs.promises.rename(tmp_name, file_path);
    } catch (err) {
        await fs.promises.unlink(tmp_name).catch(() => undefined);
        throw err;
    }
}

async function write_node_identity(storage_path, node_id, node_name) {
    if (!identity_writes_enabled()) return false;
    const id = normalize_node_id(node_id);
    if (!storage_path || !id) return false;
    const body = JSON.stringify({
        node_id: id,
        node_name: node_name || '',
    }) + '\n';
    const file_path = path.join(storage_path, IDENTITY_FILE_NAME);
    let current = '';
    try {
        current = await fs.promises.readFile(file_path, 'utf8');
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }
    if (current === body) return false;
    await atomic_write_file(file_path, body);
    return true;
}

let singleton;
let stats_timer;

function get_delegate() {
    if (!singleton) singleton = new FsBlockDelegate();
    return singleton;
}

function ensure_stats_logger() {
    if (stats_timer) return;
    const interval = Number(config.BLOCK_STORE_FS_DELEGATE_STATS_INTERVAL_MS) || 0;
    if (interval <= 0) return;
    stats_timer = setInterval(() => {
        if (!singleton || !is_read_enabled()) return;
        singleton.log_line(format_stats_line(singleton));
    }, interval);
    if (typeof stats_timer.unref === 'function') stats_timer.unref();
}

async function read_with_rpc_fallback(block_md, rpc_read, options, delegate) {
    if (!is_read_enabled()) return rpc_read();
    const impl = delegate || get_delegate();
    if (!delegate) ensure_stats_logger();
    if (!impl._announced) {
        impl._announced = true;
        impl.log_line('PERF PROTOTYPE fs-delegate enabled root=' + delegate_root());
    }
    const timeout_ms = (options && options.timeout) || config.IO_READ_BLOCK_TIMEOUT;
    try {
        return await P.timeout(timeout_ms, impl.read_block(block_md));
    } catch (err) {
        let reason = err && err.delegate_reason;
        if (!reason && err instanceof P.TimeoutError) reason = REASONS.TIMEOUT;
        if (!reason) reason = REASONS.OTHER;
        impl.note_fallback(reason, err);
        return rpc_read();
    }
}

exports.IDENTITY_FILE_NAME = IDENTITY_FILE_NAME;
exports.MAX_SCAN_DEPTH = MAX_SCAN_DEPTH;
exports.REASONS = REASONS;
exports.DelegateReadError = DelegateReadError;
exports.FsBlockDelegate = FsBlockDelegate;
exports.is_read_enabled = is_read_enabled;
exports.identity_writes_enabled = identity_writes_enabled;
exports.node_id_from_auth_token = node_id_from_auth_token;
exports.write_node_identity = write_node_identity;
exports.read_with_rpc_fallback = read_with_rpc_fallback;
exports.format_stats_line = format_stats_line;
exports.get_delegate = get_delegate;
exports.default_read_file = default_read_file;
exports.get_block_data_path = get_block_data_path;
