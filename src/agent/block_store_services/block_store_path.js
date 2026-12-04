/* Copyright (C) 2026 NooBaa */
'use strict';

const path = require('path');

// Block ids are hex. The directory is the last 3 hex digits so one folder
// does not hold every block. Non-hex ids (and the literal 'other') share
// other.blocks. BlockStoreFs and the CephFS read delegate both call these
// helpers so the hash is not duplicated.
const hex_str_regex = /^[0-9a-fA-F]+$/;

function get_block_internal_dir(block_id) {
    const internal_dir = hex_str_regex.test(block_id) ?
        block_id.substring(block_id.length - 3) + '.blocks' :
        'other.blocks';
    return internal_dir;
}

function get_block_data_path(root_path, block_id) {
    const block_dir = get_block_internal_dir(block_id);
    return path.join(root_path, 'blocks_tree', block_dir, block_id + '.data');
}

function get_block_meta_path(root_path, block_id) {
    const block_dir = get_block_internal_dir(block_id);
    return path.join(root_path, 'blocks_tree', block_dir, block_id + '.meta');
}

exports.get_block_internal_dir = get_block_internal_dir;
exports.get_block_data_path = get_block_data_path;
exports.get_block_meta_path = get_block_meta_path;
