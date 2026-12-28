# Decode output pool (prototype)

**This is a performance prototype for reference (RHSTOR-9608). It is not for merge.**
It is off by default. With the switch off, the S3 GET path behaves like stock.

This branch has only the decode output pool, on top of `master` (`be4ef98fe`). The code comes from the
[RHSTOR-9608 reference branch](https://github.com/dannyzaken/noobaa-core/tree/danny/rhstor-9608-read-path-reference),
commit `1b24f4db0`, which also has other read-path prototypes. The logic is the same as there. The changes are the
documentation, the removal of the other prototypes, and the name of the shared pool class (`BlockReadBufferPool` is now
`ReusableBufferPool`).

- [The problem](#the-problem)
- [The idea](#the-idea)
- [Where to start reading](#where-to-start-reading)
- [Read flow](#read-flow)
- [Buffer ownership](#buffer-ownership)
- [Which reads use the pool](#which-reads-use-the-pool)
- [Configuration](#configuration)
- [How to try it](#how-to-try-it)
- [Results](#results)
- [Known limitations](#known-limitations)

## The problem

An object is stored in chunks, usually 3-5 MiB each. On GET, the native decoder decrypts and uncompresses each chunk.
In the stock code it allocates the output with `malloc`, and gives it to JS as a new external `Buffer`. After the HTTP
write, that buffer is garbage.

At high throughput this has two costs:

- **V8 major GCs.** V8 counts the memory behind Buffers as "external memory", and starts a major GC when it grows
  enough. A few hundred MiB/s of new buffers means frequent major GCs.
- **Page faults.** The first write to each page of new memory is a page fault.

## The idea

Keep the output buffers in a pool and reuse them:

1. JS lends a buffer to the native decoder.
2. The decoder writes the plaintext into it.
3. JS sends it to the client, and returns it to the pool **after** the HTTP write is done.

Steps 1 and 2 are simple. Most of the code is about step 3, because a mistake there is serious: if a buffer is reused
too early, one client can receive the data of another object.

## Where to start reading

| Order | File | What it has |
|---|---|---|
| 1 | `src/util/decode_output_pool.js` | The main file. The header describes the flow. Leases, `pipe_releasing()`, counters |
| 2 | `src/util/reusable_buffer_pool.js` | The pool itself: free lists, `get` / `release` / `discard` |
| 3 | `src/sdk/map_client.js` | `decode_chunk()` lends the buffer. `read_chunk()` skips the LRU |
| 4 | `src/sdk/object_io.js` | `read_object()` creates the leases. `read_object_stream()` handles abort |
| 5 | `src/sdk/namespace_nb.js`, `src/endpoint/s3/ops/s3_get_object.js` | Which reads are allowed to use the pool |
| 6 | `src/native/chunk/coder_napi.cpp`, `coder.cpp`, `src/native/util/snappy.cpp` | The decoder writes into the lent buffer |
| 7 | `src/test/unit_tests/internal/test_decode_output_pool.js` | One test group per layer |

All the changes are marked with `PERF PROTOTYPE` in the code.

## Read flow

```mermaid
sequenceDiagram
    participant G as s3_get_object
    participant O as object_io
    participant M as map_client
    participant P as pool
    participant N as native decoder

    G->>O: read_object_stream (through namespace_nb)
    O->>M: read_object: read the chunks of the range
    M->>M: read the encrypted blocks (stock)
    M->>P: get(chunk.size)
    P-->>M: buffer (reused or new)
    M->>N: chunk_coder('dec'), chunk.decode_output = buffer
    N-->>M: chunk.data = buffer, with the plaintext
    M-->>O: chunks
    O->>O: slice to the range, lease each slice, clear chunk.data
    O-->>G: stream of slices
    G->>G: pipe_releasing: res.write(slice, callback)
    Note over G,P: the write callback of the last slice of the chunk
    G->>P: release(buffer)
```

Some details:

- **Decrypt is not pooled.** The decoder still allocates a temporary buffer for the decrypted, compressed data. It is
  native memory only. It is freed inside the decode, and V8 never sees it.
- **Native holds its own reference** to the buffer during the async decode. So GC cannot free the memory, even if JS
  drops `chunk.decode_output` in the middle.
- **Fallback.** If native does not use the lent buffer, `chunk.data` is a stock buffer. JS sees that
  `chunk.data !== out` and returns the pooled buffer at once. The read is still correct.
- **`pipe_releasing()` replaces `pipe()`** because `pipe()` does not tell when a specific buffer was written. It keeps
  the same backpressure and read-ahead as `pipe()`.

## Buffer ownership

```mermaid
stateDiagram-v2
    [*] --> Idle: allocated
    Idle --> Lent: get()
    Lent --> Leased: decode OK, slices created
    Lent --> Idle: decode or read failed,<br/>native did not use it,<br/>or no slice in the range
    Leased --> Idle: all slices written OK (release)
    Leased --> GC: a write failed or was aborted (discard)
    Idle --> GC: over the idle cap (after release)
    GC --> [*]
```

| Term | Meaning |
|---|---|
| Lent | The buffer is out of the pool, between `get()` and `release()` / `discard()` |
| Slice | The part of a chunk that is inside the requested range. It points to the same memory, without a copy |
| Lease | Links the slices of one chunk to its pooled buffer, with a count of slices that are not done |
| Settle | Mark one slice as done: written OK, or failed. The last slice decides between release and discard |

The rules:

1. **Release only with proof.** After the slices exist, the only proof is a `res.write` callback without an error.
2. **If not sure, discard.** After a client disconnect, a socket write may still read the memory. The buffer goes to
   GC and is never reused.
3. **Forgetting a buffer is safe.** The pool tracks lent buffers in a `WeakMap`, so GC frees a buffer that nobody
   returned. The cost is one lost reuse, and a wrong `outstanding` counter.

## Which reads use the pool

All of these must be true. Any other read uses the stock buffers.

| Condition | Where it is checked |
|---|---|
| `DECODE_OUTPUT_POOL` is on | `s3_get_object`, `namespace_nb`, `MapClient` |
| The consumer is the S3 GET handler. Not copy, replication, S3 Select, or internal reads | `namespace_nb.read_object_stream` |
| The bucket uses `NamespaceNB` directly | same (needs `res`) |
| The chunk is encrypted with `aes-256-gcm` and compressed with `snappy` | `can_use()`, and `_nb_decode()` in native |
| One data frag, no EC and no LRC | same |
| Not in verification mode | `MapClient` constructor |

There are two flags in `params`, with different meanings:

- `decode_output_writer`: set by the consumer. "I will write with `pipe_releasing()`".
- `allow_decode_output_pool`: set by `namespace_nb`. "Decode into pooled buffers".

They are separate because of the `IO_DECODE_OUTPUT_WRITER` test switch, which uses the writer without the pool.

## Configuration

Set these on the endpoint, as env variables with the `CONFIG_JS_` prefix.

| Config | Default | Meaning |
|---|---|---|
| `DECODE_OUTPUT_POOL` | `false` | The main switch |
| `DECODE_OUTPUT_POOL_CLASS_BYTES` | 1 MiB | Buffer capacity is the chunk size, rounded up to a multiple of this |
| `DECODE_OUTPUT_POOL_MAX_IDLE_BYTES` | 256 MiB | Cap on idle buffers, **per process** |
| `DECODE_OUTPUT_POOL_STATS_INTERVAL_MS` | 30 s | How often to log the counters. 0 disables it |

Only for tests:

| Config | Default | Meaning |
|---|---|---|
| `IO_DECODE_OUTPUT_WRITER` | `false` | Use `pipe_releasing()` without the pool, to measure the writer alone |
| `IO_CHUNK_READ_CACHE_BYPASS` | `false` | Skip the chunk read LRU on all reads, so the control arm has the same cache policy |
| `IO_POOL_POISON` | `false` | Fill released buffers with `0xDB`. A buffer that is reused too early then corrupts the data, and a checksum test finds it |

## How to try it

The native code changed, so rebuild it. Then run the unit tests (they don't need a DB):

```bash
npm run build:native
node ./node_modules/.bin/_mocha src/test/unit_tests/internal/test_decode_output_pool.js
```

If the last test group is skipped, the native addon was built from another branch.

On a cluster, with an image built from this branch:

```bash
oc set env deployment/noobaa-endpoint -n openshift-storage -c endpoint CONFIG_JS_DECODE_OUTPUT_POOL=true
```

After the first pooled GET, the endpoint log has a `PERF PROTOTYPE decode-output-pool enabled` line, and then the
counters every 30 seconds. What to look at:

| Counter | Expected |
|---|---|
| `hits` / `gets` | High after warm-up. It was 93-97% in the CephFS test below |
| `decodes` | Grows with the traffic. If it stays 0, the reads do not match the [conditions](#which-reads-use-the-pool) |
| `fallbacks` | 0. Otherwise the native addon is old, or decodes fail |
| `outstanding` | Returns to about 0 when there is no traffic. Aborted GETs make it stay higher, see the limitations |
| `lease_drops` | Only from failed or aborted GETs |
| `dropped` | Low. If it is high, the idle cap is too small for the load |

For an integrity test, also set `CONFIG_JS_IO_POOL_POISON=true` and compare the checksums of the objects. Turn it off
before you measure performance.

## Results

All the results are from the reference branch, before the move to the current `master`. **The performance of this branch
was not measured.**

**The decode pool alone.** Blocks were read directly from a CephFS mount, without RPC to an agent. One endpoint
process, warm cache, 24 concurrent GETs of 146.6 MB objects, digests on, chunk LRU off in all arms. Medians of 3 runs:

| Arm | Endpoint CPU, ms/MiB | V8 worker threads (mostly GC), ms/MiB | Page faults per MiB | MiB/s |
|---|---|---|---|---|
| No pool | 8.4 | 2.7 | 174 | 650 |
| Only the new writer (`IO_DECODE_OUTPUT_WRITER`) | 8.1 | 2.6 | 188 | 636 |
| **Decode pool** | **7.3 (-12.9%)** | 1.9 (-30%) | 135 (-23%) | 626 |
| Decode pool + a pool for the encrypted blocks | 5.3 (-36%) | 0.3 (-89%) | 31 (-83%) | 634 |

- The saving comes from the pool, not from the writer.
- It saves CPU. The throughput did not change (the differences are inside the noise), because the endpoint was not
  limited by CPU in this test.
- Compared to an arm with the chunk LRU on, like stock (8.1 ms/MiB), the decode pool saves about 10%.
- The two pools together save more than the sum of each one alone. With only one pool, the other buffer still triggers
  major GCs. The second pool is not in this branch.

**Integrity.** With poisoning on, and the two pools together: 1128 whole and range reads, 0 mismatches.

**Not measured: the decode pool alone with the current N2N transport (WSS).** With WSS, the `ws` library also allocates
a new buffer for each block that arrives, and TLS allocates more. So the decode pool removes a smaller part of the
garbage, and the saving can be smaller than above. Measure this first, before a decision to build the feature.

## Known limitations

These are known gaps in the prototype. A product version needs a decision or a fix for each one.

| # | Limitation | Effect | Possible direction |
|---|---|---|---|
| 1 | Pooled reads skip the chunk read LRU | No cache hits. Concurrent GETs of the same object read and decode each chunk separately | Use the pool only for large chunks that are read in full, or share the lease with the LRU |
| 2 | The reader asks for windows of up to 32 MiB, and a window can end in the middle of a chunk | Without the LRU, that chunk is read and decoded twice. In a simulation of a 146.6 MB object: 44-45 decodes for 41 chunks | End the read window on a chunk boundary |
| 3 | On abort, slices that are already in the internal buffer of the `Readable` are not settled | `outstanding` stays too high. It is not a memory leak, GC frees the buffers | Count these slices as well when the reader is destroyed |
| 4 | Cache, merge, multi-storage-class and multipart namespaces do not pass `res` to `NamespaceNB` | Their buckets never use the pool | Pass only the `params` flag. The cache namespace also pipes the data through another stream, which must keep the write callback |
| 5 | Small chunks use at least a 1 MiB buffer | A 64 KiB chunk holds 1 MiB | Use the pool only for chunks of 1 MiB or more |
| 6 | The idle cap is per process, and does not depend on the memory limit | With 4 forks, up to 1 GiB of idle buffers in one pod | Calculate it from the memory limit and `ENDPOINT_FORKS` |
| 7 | Only encrypted snappy chunks with one data frag | EC, LRC, zlib and uncompressed chunks get no benefit | Extend the native path if there is a need |
| 8 | The counters are only in the log | No metrics or alerts | Prometheus metrics |
