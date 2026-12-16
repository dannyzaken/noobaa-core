# RHSTOR-9608: read-path CPU prototypes (reference branch)

**Prototypes for reference. Not for merge.** Every switch is off by default, and with no switch set the code behaves
like stock. Each feature is one commit on this branch; the commit message has the measured results. The flows are
documented in the code at the places listed below.

Context: large-object S3 GETs (MLPerf U-Net3D, 146.6 MB objects) on ODF. One endpoint process capped at
~330 MiB/s, and the endpoint CPU per MiB was dominated by buffer handling (fresh 4 MiB buffers → page faults and V8
major GCs), N2N receive copies, and digests.

## Features

| Commit (in order) | Switch (endpoint env unless noted) | What it changes | Where the flow is documented |
|---|---|---|---|
| Share the block file path helper | — | Refactor: `block_store_path.get_block_data_path` used by BlockStoreFs and the delegate | `block_store_path.js` |
| Move the RPC buffer symbol into its own module | — | Refactor: `rpc_buffers.js` | `rpc_buffers.js` |
| CephFS delegate | `CONFIG_JS_BLOCK_STORE_FS_DELEGATE_READ`, `_ROOT`, `_VERIFY_DIGEST`; agents: `_IDENTITY` | The endpoint reads pv-pool block files from a shared CephFS volume instead of the agent RPC, with RPC fallback | header of `block_store_fs_delegate.js` |
| Block read buffer pool | `CONFIG_JS_BLOCK_READ_BUFFER_POOL` (+ `_MAX_IDLE_BYTES`) | Delegate reads land in reused buffers, returned after the chunk decode | header of `util/block_read_buffer_pool.js` |
| Decode output pool | `CONFIG_JS_DECODE_OUTPUT_POOL` (+ `IO_DECODE_OUTPUT_WRITER`, `IO_CHUNK_READ_CACHE_BYPASS`, `IO_POOL_POISON`) | Native decoder writes into reused buffers; released after the HTTP write | header of `util/decode_output_pool.js` |
| N2N TCP TLS switch | `CONFIG_JS_N2N_TCP_TLS=false` on **core and endpoints** | ICE TCP without TLS | `nodes_monitor.apply_n2n_config_overrides`, `config.js` |
| N2N on-read receive pool | `CONFIG_JS_N2N_ONREAD_POOL` (needs TLS off) | N2N frames read straight into pooled buffers | header of `util/frame_stream.js` |
| RPC IOV buffers | `CONFIG_JS_RPC_IOV_BUFFERS` | Decoder takes the received reply slices; no 4 MiB join (ICE) | `RpcRequest._set_response`, `map_client.read_block` |
| IO_SWITCHES + GC_STATS | `CONFIG_JS_GC_STATS` | Startup line with the effective switches; major GC / memory every 30 s | top of `sdk/map_client.js` |
| read_block test modes | `CONFIG_JS_IO_READ_BLOCK_TEST_MODE=memo\|local` | Bypass the agent RPC to find the endpoint's own ceiling (test only; non-EC tiers; `memo` refuses the input-buffer pools) | `map_client.js` test-mode section |
| Skip read-path digests | `CONFIG_JS_IO_READ_SKIP_DIGESTS` | No digest checks at all on reads (measurement only; unit-tested only). With the delegate, also set `_DELEGATE_VERIFY_DIGEST=false` | `config.js`, `block_store_base.read_block` |
| CephFS setup script | — | ODF setup for the delegate, with operators running | `src/tools/perf/cfs_delegate_setup.sh` |

Important:
- **Upstream now uses WSS for N2N.** The TLS switch, the on-read pool and IOV were measured on the ICE transport.
  The TLS switch and the on-read pool are ICE TCP code and work only with `ROLLBACK_N2N_TO_ICE=true`; TLS-off for WSS
  is a separate PR. IOV runs on any transport but saves a copy only on ICE: on WSS the ws library already assembles
  each message into one Buffer (that copy happens inside ws, not in the RPC layer).
- The CephFS delegate does not use N2N for reads, so the N2N switches don't affect delegated reads (only writes and
  fallback reads).
- Set the switches on the endpoint deployment with `oc set env`; the operator keeps `CONFIG_JS_*` env vars. Check the
  `IO_SWITCHES` log line.

## Results (summary)

| Change | Endpoint CPU per MiB | Notes |
|---|---|---|
| N2N on-read pool (TLS off) | −25% (lab) / −27.7% (84×4 endpoints) | ICE |
| IOV (TLS on) | −18.8% (84×4) | |
| On-read + IOV + decode pool (TLS off) | −48% (84×4) | 6.0 variant with a serial writer: −5% throughput |
| CephFS delegate, `VERIFY_DIGEST=false` | −23%, **1.96× MiB/s**, agents ~0 | vs the stock read path, 1 process |
| + read buffer pool | −12.7% | safe with the LRU on |
| + read pool + decode pool | −36% (V8 GC −89%) | read-ahead writer, no throughput cost |

Endpoint memory: the pools keep buffers (up to the idle caps per process). With `ENDPOINT_FORKS=4`, size the endpoint
memory limit for that or lower the caps; at the default 3 GiB limit, 4 forks were OOMKilled even without the pools.

## CephFS delegate setup (ODF)

`src/tools/perf/cfs_delegate_setup.sh <pv-pool backing store>...` creates a shared RWX CephFS PVC, mounts it on every
endpoint through an NSFS NamespaceStore (the operator keeps that mount), and recreates each agent pod with its storage
on the shared volume. An init container copies the agent's RBD data once, so the agent keeps its identity and its
blocks. Then set on the endpoints:

```bash
oc set env deployment/noobaa-endpoint -n openshift-storage -c endpoint \
  CONFIG_JS_BLOCK_STORE_FS_DELEGATE_READ=true \
  CONFIG_JS_BLOCK_STORE_FS_DELEGATE_ROOT=/nsfs/nb-blocks \
  CONFIG_JS_BLOCK_STORE_FS_DELEGATE_VERIFY_DIGEST=false \
  CONFIG_JS_BLOCK_READ_BUFFER_POOL=true
```

The read switch is global (all pv-pool reads); pools that were not converted fall back to the agent RPC
(`no_mapping`). Validated on ODF 5.0.3 with the operators running, including an operator restart and an agent pod
that the operator put back on RBD. Not tested at scale (16+ agents per pool, TB-size copies, cold-cache MDS load).
