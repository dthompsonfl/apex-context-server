# Apex V2 Settings Reference

This page explains every `APEX_V2_*` setting read by the Apex Code Intelligence V2 plugin. It is written for someone who has installed the plugin but has never used a code-index tool before.

Apex builds a private, local search index of a repository, then answers code searches from that index. Most settings control one of four things:

1. **What gets indexed** (excluded folders, file/size/line/chunk budgets).
2. **How fresh the index is** (file watcher and polling).
3. **How much the compiler graph can analyze** (cross-file references and calls).
4. **Whether optional local AI models are used** for semantic embeddings and reranking.

Everything runs locally. No setting accepts a hosted or remote inference server.

---

## Where settings go

There are three ways to set them, and they are all read the same way.

**1. Environment of the OpenCode server process** (the fallback):

```sh
export APEX_V2_POLL_MS=30000
```

Set variables on the **server process**, not just a remote terminal UI, or the worker will not see them.

**2. Plugin options in `opencode.json` / `opencode.jsonc`:**

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode/v2",
      "options": {
        "env": {
          "APEX_V2_EMBED_MODEL": "local-embed",
          "APEX_V2_EMBED_REVISION": "pinned-revision",
          "APEX_V2_EMBED_DIM": "1024",
          "APEX_V2_EMBED_URL": "http://127.0.0.1:11434/api/embed"
        }
      }
    }
  ]
}
```

Only `APEX_V2_*` keys are forwarded to the worker. Process environment values remain the fallback for keys you leave out.

**3. The TUI settings editor** (`/apex-settings`, also reachable from `/apex-controls`):

Runtime edits are validated against the same bounds as worker startup and persisted so they survive restarts. Two rules matter:

- A **blank field** falls back to the engine's built-in default.
- **Reset all TUI overrides** returns to the host/plugin configuration.

`APEX_V2_NODE_BIN` is startup-only and is not editable in the TUI. Restart the host after changing environment or model configuration outside the TUI.

### Value format

- Every value is ultimately a string. Numeric settings must be **whole numbers** (integers) inside their range; anything else fails startup with `Invalid bounded integer (min-max)`.
- Boolean-style switches (`APEX_V2_AUTO`, `APEX_V2_SEMANTIC`, `APEX_V2_ANN`) are **on unless the value is `0` or `false`** (case-insensitive). An unset or blank value keeps the default.
- Sizes are in **bytes**. `MiB` means mebibytes: 1 MiB = 1024 × 1024 = 1,048,576 bytes.
- Paths in `APEX_V2_EXCLUDE` are **relative** to the workspace root and must use forward slashes.

---

## Glossary

You do not need to understand these to use the defaults, but they make the settings sections clearer.

| Term | Plain-language meaning |
|---|---|
| **Index** | A local database built from your repository so searches are fast. Apex stores it outside the repo, under `~/.cache/apex-code-intelligence-v2/<hash-of-workspace>/`. It is derived data and can always be rebuilt. |
| **Chunk** | A small slice of a source file (roughly a function, class or block) that Apex indexes and returns as a search result. One file becomes many chunks. |
| **Lexical search / BM25** | Classic keyword search. BM25 is a ranking formula that favors chunks containing your words, weighting rare words more heavily and adjusting for document length. It does not "understand" meaning; it matches text. |
| **Symbol** | A named declaration such as a function, class, method or variable. Exact symbol lookup finds `validateSession` even when the surrounding text is complex. |
| **Compiler graph** | A map of relationships between code, built by the TypeScript compiler: "this function calls that one", "this file imports that file". Apex uses it to answer "who calls this?" (impact) and "where does this flow?" (trace). It is bounded and reflects the indexed snapshot, not runtime behavior. |
| **Embedding** | A list of numbers produced by a local AI model that represents the *meaning* of a piece of text. Texts with similar meaning get similar numbers. |
| **Vector** | The actual list of numbers for one chunk (or one query). "Embedding" is the concept; "vector" is the stored value. Apex stores each vector as a compact binary blob. |
| **Dimension** | How many numbers are in each vector. A model that outputs 768 numbers has dimension 768. All vectors in an index must have the same dimension. |
| **Dense search** | Searching by comparing vectors (cosine similarity) instead of keywords. It can find conceptually related code that shares no words, but needs an embedding model. |
| **Reranker** | A second, optional model that re-scores an initial list of results and puts the best ones first. Slower than the first pass, so it is applied to a short list.
| **Hybrid search** | Combining keyword, symbol, graph and (optionally) dense results into one ranked list. This is Apex's default for natural-language queries. |

---

## Quick reference

Defaults and ranges below match `engine/inference.mjs`; the README table describes the same values.

| Setting | Default | Accepted range / format |
|---|---|---|
| `APEX_V2_NODE_BIN` | `node` | Path or executable name |
| `APEX_V2_AUTO` | `1` (on) | `0` turns watcher/polling off |
| `APEX_V2_POLL_MS` | `15000` | Integer 1000–120000 (milliseconds) |
| `APEX_V2_SEMANTIC` | `1` (on) | `0` turns the compiler graph off |
| `APEX_V2_ANN` | `1` (on) | `0` turns the IVF dense candidate index off |
| `APEX_V2_EXCLUDE` | empty | Comma-separated relative prefixes |
| `APEX_V2_CACHE_KEEP` | `8` | Integer 1–64 |
| `APEX_V2_CACHE_MAX_AGE_DAYS` | `30` | Integer 1–365 |
| `APEX_V2_EMBED_MODEL` | unset | Model ID string; unset means dense search off |
| `APEX_V2_EMBED_REVISION` | required when enabled | Immutable revision label |
| `APEX_V2_EMBED_DIM` | required when enabled | Integer 1–4096 |
| `APEX_V2_EMBED_API` | `ollama` | `ollama`, `openai` or `tei` |
| `APEX_V2_EMBED_URL` | `http://127.0.0.1:11434/api/embed` (Ollama) or `http://127.0.0.1:11434/v1/embeddings` (OpenAI mode) | HTTP loopback URL |
| `APEX_V2_DOC_PREFIX` | empty | String, up to 2048 characters |
| `APEX_V2_QUERY_PREFIX` | empty | String, up to 2048 characters |
| `APEX_V2_BATCH` | `16` | Integer 1–128 |
| `APEX_V2_MAX_VECTORS` | `10000` | Integer 1–200000 |
| `APEX_V2_RERANK_URL` | unset | HTTP loopback URL; unset means no reranker |
| `APEX_V2_RERANK_MODEL` | required when reranking | Model ID, up to 512 characters |
| `APEX_V2_INFER_DEVICE` | `auto` | `auto`, `gpu` or `cpu` (Ollama embeddings only) |
| `APEX_V2_INFER_TIMEOUT_MS` | `30000` | Integer 5000–300000 (milliseconds) |
| `APEX_V2_INFER_FALLBACK` | `cpu` | `cpu` or `off` |
| `APEX_V2_INFER_KEEP_ALIVE` | unset | Optional Ollama duration such as `5m` or `0` |
| `APEX_V2_MAX_FILES` | `30000` | Integer 100–200000 |
| `APEX_V2_MAX_SOURCE_BYTES` | 64 MiB (`67108864`) | Integer 1 MiB–512 MiB |
| `APEX_V2_MAX_LINES` | `250000` | Integer 10000–5000000 |
| `APEX_V2_MAX_CHUNKS` | `100000` | Integer 1000–1000000 |
| `APEX_V2_SEMANTIC_FILES` | `1800` | Integer 100–20000 |
| `APEX_V2_SEMANTIC_BYTES` | 12 MiB (`12582912`) | Integer 1 MiB–128 MiB |
| `APEX_V2_SEMANTIC_EDGES` | `60000` | Integer 1000–500000 |
| `APEX_V2_SEMANTIC_VISITS` | `900000` | Integer 10000–10000000 |

---

## 1. Runtime and freshness

### `APEX_V2_NODE_BIN`

- **Purpose:** Tells the plugin which Node.js executable to launch the background worker with.
- **Default:** `node` (whatever is first on `PATH`).
- **Format:** An executable name or absolute path. Not range-checked.
- **Raising / lowering:** Not applicable; set it only when the server's `PATH` resolves an old Node. V2 needs Node 22.13 or newer.
- **Example:** `APEX_V2_NODE_BIN=/usr/local/bin/node22`

### `APEX_V2_AUTO`

- **Purpose:** Turns the automatic file watcher and periodic polling on or off after the initial scan.
- **Default:** `1` (on).
- **Format:** Off when the value is `0` or `false`; any other value is on.
- **Raising / lowering:** With `0`, the index is built once and then only refreshed when you ask (manual refresh, `/apex-refresh`, or a search-triggered reconcile). That saves CPU and disk churn on very large repos or slow machines, at the cost of freshness. Leave it on for normal use.
- **Example:** `APEX_V2_AUTO=0`

### `APEX_V2_POLL_MS`

- **Purpose:** How often a full reconciliation runs to catch changes the file watcher missed.
- **Default:** `15000` (15 seconds).
- **Format:** Integer milliseconds, 1000–120000.
- **Raising / lowering:** Lower values mean fresher results after branch switches or bulk edits, but more CPU and disk I/O, especially on large workspaces. Higher values reduce churn but let the index lag behind. The watcher already handles ordinary edits within a 250 ms debounce, so this interval is a safety net, not the main freshness mechanism.
- **Example:** `APEX_V2_POLL_MS=60000` for a big monorepo on a laptop; `5000` on a small repo where you want near-immediate consistency.

### `APEX_V2_SEMANTIC`

- **Purpose:** Enables the compiler-backed relationship graph (imports, references, calls) used by `trace`, `impact`, `context` and hybrid ranking.
- **Default:** `1` (on).
- **Format:** Off when the value is `0` or `false`.
- **Raising / lowering:** Despite the name, this does **not** control embeddings; it controls the compiler graph. `0` skips graph building (faster indexing, less memory) while keeping exact symbol search, literal search and keyword search. `1` gives you cross-file "who calls this" answers. If the graph is disabled, trace/impact modes fall back to syntactic and import-based relationships.
- **Example:** `APEX_V2_SEMANTIC=0`

### `APEX_V2_ANN`

- **Purpose:** Enables the IVF candidate index for dense (embedding) search.
- **Default:** `1` (on).
- **Format:** Off when the value is `0` or `false`.
- **Raising / lowering:** On, Apex clusters int8 sketches and probes only the nearest clusters before exactly rescoring the candidates. It falls back to a full sketch scan whenever the probed set is too small or too large, so recall never silently collapses to an empty result. Off forces the full scan, which is simpler but linear in the number of vectors. This does not change stored vectors or their profile.
- **Example:** `APEX_V2_ANN=0`

### `APEX_V2_EXCLUDE`

- **Purpose:** A list of workspace-relative files or folders to keep out of the index.
- **Default:** Empty.
- **Format:** Comma-separated relative prefixes using `/`, e.g. `vendor,fixtures,generated`. Whitespace is trimmed, duplicates are removed, and order is normalized. Absolute paths, backslashes, and empty, `.` or `..` path segments are rejected with `Invalid exclusion prefix`. A prefix excludes the exact path and everything beneath it (`foo` covers `foo/` and `foo/bar.ts`).
- **Raising / lowering:** More exclusions mean faster indexing, a smaller index, and less sensitive content touched; fewer exclusions mean broader coverage. Apex already refuses hidden/credential directories, lockfiles, minified files and common build output, so use this for project-specific noise.
- **Example:** `APEX_V2_EXCLUDE=test/fixtures,generated,vendor`

### `APEX_V2_CACHE_KEEP`

- **Purpose:** How many recent workspace indexes are kept on disk.
- **Default:** `8`.
- **Format:** Integer 1–64.
- **Raising / lowering:** Every workspace you open gets its own private index. Raising keeps more of them for instant reopening; lowering reclaims disk sooner. Old ones are rebuilt automatically when needed, so pruning is never data loss (source is untouched). Indexes with a running session are always kept.
- **Example:** `APEX_V2_CACHE_KEEP=4`

### `APEX_V2_CACHE_MAX_AGE_DAYS`

- **Purpose:** Workspace indexes unused for this many days are pruned even within the keep count.
- **Default:** `30`.
- **Format:** Integer 1–365 (days).
- **Raising / lowering:** Raise if you revisit projects rarely and want their index warm; lower to keep the cache small. A pruned workspace is simply reindexed the next time you open it.
- **Example:** `APEX_V2_CACHE_MAX_AGE_DAYS=14`

---

## 2. Index budgets

These cap how much source Apex will index for one workspace. When a budget is exceeded the index reports a partial/degraded state instead of silently truncating (`File budget exceeded`, `Source budget exceeded`, or `Chunk budget exceeded`). Raise them for very large repositories; lower them to bound memory, disk and indexing time.

One separate limit is fixed and not configurable: a single source file larger than **1 MiB** is always skipped.

### `APEX_V2_MAX_FILES`

- **Purpose:** Maximum number of eligible files in the workspace.
- **Default:** `30000`.
- **Format:** Integer 100–200000.
- **Raising / lowering:** Raise for huge monorepos; lower to fail fast and force tighter exclusions. More files mean more index size and longer scans.
- **Example:** `APEX_V2_MAX_FILES=100000`

### `APEX_V2_MAX_SOURCE_BYTES`

- **Purpose:** Total bytes of source text processed in one reconciliation.
- **Default:** 64 MiB (`67108864`).
- **Format:** Integer bytes, 1 MiB (1048576) to 512 MiB (536870912).
- **Raising / lowering:** Raise if a large codebase trips the byte budget; lower to cap memory and I/O. Because the per-file cap is 1 MiB, this effectively bounds how many large files can be handled per run.
- **Example:** `APEX_V2_MAX_SOURCE_BYTES=134217728` (128 MiB)

### `APEX_V2_MAX_LINES`

- **Purpose:** Total number of source lines processed in one reconciliation.
- **Default:** `250000`.
- **Format:** Integer 10000–5000000.
- **Raising / lowering:** Raise for very line-heavy repos (lots of small files); lower to bound parsing work. Exceeding it also produces a partial index.
- **Example:** `APEX_V2_MAX_LINES=1000000`

### `APEX_V2_MAX_CHUNKS`

- **Purpose:** Maximum number of chunks stored in the index.
- **Default:** `100000`.
- **Format:** Integer 1000–1000000.
- **Raising / lowering:** Raise if you get `Chunk budget exceeded`; lower to keep the database small. Chunks drive both keyword search and vector storage, so this interacts with `APEX_V2_MAX_VECTORS`.
- **Example:** `APEX_V2_MAX_CHUNKS=250000`

---

## 3. Compiler graph budgets

The compiler graph is intentionally bounded: a full TypeScript program over a giant repo would be slow and memory-hungry. When a budget is hit, the status reports **bounded** or **partial** and Apex falls back to syntactic and lexical relationships for the rest. These settings only matter when `APEX_V2_SEMANTIC=1`.

Raise them for more complete call/reference data on big projects (slower relationship phase, more memory); lower them to keep indexing light.

### `APEX_V2_SEMANTIC_FILES`

- **Purpose:** Maximum number of TypeScript/JavaScript source files handed to the compiler graph.
- **Default:** `1800`.
- **Format:** Integer 100–20000.
- **Raising / lowering:** More files mean broader cross-file reference coverage but a slower, heavier compile step. Fewer files mean faster indexing and an earlier "bounded" status.
- **Example:** `APEX_V2_SEMANTIC_FILES=5000`

### `APEX_V2_SEMANTIC_BYTES`

- **Purpose:** Maximum total bytes of source in the compiler corpus.
- **Default:** 12 MiB (`12582912`).
- **Format:** Integer bytes, 1 MiB–128 MiB.
- **Raising / lowering:** Raise for large TS/JS projects; lower to cap memory. This is independent of `APEX_V2_MAX_SOURCE_BYTES`, which governs the search index.
- **Example:** `APEX_V2_SEMANTIC_BYTES=33554432` (32 MiB)

### `APEX_V2_SEMANTIC_EDGES`

- **Purpose:** Maximum number of graph edges (references, calls, imports) stored.
- **Default:** `60000`.
- **Format:** Integer 1000–500000.
- **Raising / lowering:** More edges mean richer impact/trace results and a larger database; fewer edges mean earlier truncation of the graph.
- **Example:** `APEX_V2_SEMANTIC_EDGES=200000`

### `APEX_V2_SEMANTIC_VISITS`

- **Purpose:** Maximum compiler node visits, the hard work budget for graph construction.
- **Default:** `900000`.
- **Format:** Integer 10000–10000000.
- **Raising / lowering:** This is the main guard against a pathological compile. Raise it if the graph is cut short on a repo you care about; lower it if relationship building takes too long or uses too much CPU.
- **Example:** `APEX_V2_SEMANTIC_VISITS=2000000`

---

## 4. Embeddings (optional dense search)

Dense search is **off by default**. It turns on only when `APEX_V2_EMBED_MODEL` is set, and then `APEX_V2_EMBED_REVISION` and `APEX_V2_EMBED_DIM` become required.

Apex sends text to your local embedding server, receives vectors, and stores them next to the chunks. At query time it embeds your query and compares vectors with cosine similarity. If the embedding server fails, exact and keyword search keep working; the status shows `embedding: degraded`.

### `APEX_V2_EMBED_MODEL`

- **Purpose:** The model ID served by your local embedding endpoint.
- **Default:** Unset (dense search disabled).
- **Format:** A non-empty string up to 2048 characters, exactly as your server names the model.
- **Raising / lowering:** Not numeric. Setting it enables dense search; clearing it disables dense search and deletes stored vectors. Use the exact ID your server reports.
- **Example:** `APEX_V2_EMBED_MODEL=nomic-embed-text`

### `APEX_V2_EMBED_REVISION`

- **Purpose:** An immutable label for the exact model weights, so vectors from different model versions are never mixed.
- **Default:** Required when embeddings are enabled.
- **Format:** A string up to 2048 characters. It is a label you choose (a git revision, a digest, a release tag); it is not validated against the server.
- **Raising / lowering:** Change it whenever the weights change. A changed value invalidates stored vectors and triggers re-embedding.
- **Example:** `APEX_V2_EMBED_REVISION=2024-11-weights`

### `APEX_V2_EMBED_DIM`

- **Purpose:** The number of numbers in each vector the model returns.
- **Default:** Required when embeddings are enabled.
- **Format:** Integer 1–4096. It must exactly match the model's real output size, or Apex rejects every response (`Invalid embedding dimension or values`).
- **Raising / lowering:** Higher dimensions mean larger vectors, more disk use and slower comparisons, and may improve accuracy depending on the model. Lower dimensions save space and time. Do not guess: inspect the model metadata from your server.
- **Example:** `APEX_V2_EMBED_DIM=1024`

### `APEX_V2_EMBED_API`

- **Purpose:** The request/response shape used to talk to your embedding server.
- **Default:** `ollama`.
- **Format:** `ollama`, `openai` or `tei`.
- **Raising / lowering:** Not numeric. `ollama` uses Ollama's native `/api/embed` shape; `openai` uses the OpenAI-compatible `/v1/embeddings` shape (`{ model, input, encoding_format: "float" }` and `data[].embedding`); `tei` uses HuggingFace Text Embeddings Inference's `/embed` shape (`{ inputs }` and a top-level array or `embeddings`). Any other value is rejected.
- **Example:** `APEX_V2_EMBED_API=openai`

### `APEX_V2_EMBED_URL`

- **Purpose:** The exact local endpoint that receives embedding requests.
- **Default:** `http://127.0.0.1:11434/api/embed` for `ollama`; `http://127.0.0.1:11434/v1/embeddings` for `openai`; `http://127.0.0.1:8080/embed` for `tei`.
- **Format:** An HTTP URL whose host is literally `127.0.0.1` or `[::1]`, with no username, password, query string or fragment. Redirects are rejected.
- **Raising / lowering:** Not numeric. Point it at whatever port your local server uses.
- **Example:** `APEX_V2_EMBED_URL=http://127.0.0.1:8080/v1/embeddings`

### `APEX_V2_DOC_PREFIX`

- **Purpose:** Text prepended to every document before embedding.
- **Default:** Empty.
- **Format:** String up to 2048 characters.
- **Raising / lowering:** Not numeric. Some models are trained with instruction prefixes such as `search_document: `. Adding the wrong prefix hurts accuracy; the right one can help. It participates in the embedding profile, so changing it invalidates vectors.
- **Example:** `APEX_V2_DOC_PREFIX=search_document: `

### `APEX_V2_QUERY_PREFIX`

- **Purpose:** Text prepended to the search query before embedding.
- **Default:** Empty.
- **Format:** String up to 2048 characters.
- **Raising / lowering:** Not numeric. Often the counterpart of the document prefix (e.g. `search_query: `). Also part of the embedding profile, so changing it invalidates vectors.
- **Example:** `APEX_V2_QUERY_PREFIX=search_query: `

### `APEX_V2_BATCH`

- **Purpose:** How many chunks are sent to the embedding server per request.
- **Default:** `16`.
- **Format:** Integer 1–128.
- **Raising / lowering:** Higher values mean fewer HTTP round trips and faster embedding on a capable server, but each request needs more memory and may hit server limits. Lower values are gentler on small machines. This does not affect stored vectors, so it can be changed without re-embedding.
- **Example:** `APEX_V2_BATCH=64`

### `APEX_V2_MAX_VECTORS`

- **Purpose:** Maximum number of chunks that may store a vector.
- **Default:** `10000`.
- **Format:** Integer 1–200000.
- **Raising / lowering:** Raise to enable dense search over bigger workspaces; lower to bound disk and query time. Dense search streams compact int8 sketches and rescoring is exact only for the surviving candidates, so query memory stays bounded while latency still grows with the corpus. If the corpus exceeds this bound, vector filling stops with `Dense corpus exceeds exact-vector budget; lexical remains available`, and dense search reports unavailable rather than silently degrading. Changing it does not invalidate stored vectors.
- **Example:** `APEX_V2_MAX_VECTORS=25000`

---

## 5. Reranker (optional)

The reranker is a second-pass model. When configured, Apex applies it to hybrid/context results (more than one candidate, no exact symbol hit) and puts the best matches first. If it fails or times out, the original order is kept and a note is added to the result.

### `APEX_V2_RERANK_URL`

- **Purpose:** The local endpoint that receives rerank requests.
- **Default:** Unset (no reranking).
- **Format:** HTTP loopback URL (`127.0.0.1` or `[::1]`), no credentials/query/fragment. Apex POSTs `{ model, query, documents, top_n }` and expects `{ results: [{ index, relevance_score }, ...] }` covering every document.
- **Raising / lowering:** Not numeric. Setting it enables reranking only if `APEX_V2_RERANK_MODEL` is also set.
- **Example:** `APEX_V2_RERANK_URL=http://127.0.0.1:8080/v1/rerank`

### `APEX_V2_RERANK_MODEL`

- **Purpose:** The model ID served by the rerank endpoint.
- **Default:** Required whenever `APEX_V2_RERANK_URL` is set.
- **Format:** String up to 512 characters.
- **Raising / lowering:** Not numeric.
- **Example:** `APEX_V2_RERANK_MODEL=bge-reranker-v2-m3`

---

## 6. Inference runtime (device, timeout, fallback, keep-alive)

These control *how* embedding and rerank requests are served. They do not change what a vector means, so changing them never forces re-embedding.

Apex itself only calls the local server; the model runs in that server, so GPU/CPU selection is ultimately the server's decision.

### `APEX_V2_INFER_DEVICE`

- **Purpose:** Asks the Ollama embedding server to use the GPU, the CPU, or whatever it prefers.
- **Default:** `auto`.
- **Format:** `auto`, `gpu` or `cpu`. Only valid with the `ollama` embedding API; reranking stays server-side.
- **Raising / lowering:** `auto` (recommended) lets Ollama use the GPU when the model fits and fall back otherwise. `gpu` requests full GPU offload (the server may still partially offload a model that does not fit); `cpu` forces CPU, which is slower but predictable and frees VRAM for other tools.
- **Example:** `APEX_V2_INFER_DEVICE=cpu`

### `APEX_V2_INFER_TIMEOUT_MS`

- **Purpose:** How long one embedding or rerank HTTP request may take before it is treated as failed.
- **Default:** `30000` (30 seconds).
- **Format:** Integer milliseconds, 5000–300000.
- **Raising / lowering:** Raise for CPU-only servers or very large batches; lower to fail fast when a server is hung. A timeout is what can trigger the CPU fallback below.
- **Example:** `APEX_V2_INFER_TIMEOUT_MS=120000`

### `APEX_V2_INFER_FALLBACK`

- **Purpose:** What happens after one inference request fails with an HTTP 5xx or a timeout.
- **Default:** `cpu`.
- **Format:** `cpu` or `off`.
- **Raising / lowering:** With `cpu`, Apex retries the same batch once on CPU and reports `embeddingDevice: "cpu"` in status plus a `cpu fallback` note in dense search. `off` reports the failure instead. A cancellation or a 4xx is never retried.
- **Example:** `APEX_V2_INFER_FALLBACK=off`

### `APEX_V2_INFER_KEEP_ALIVE`

- **Purpose:** How long Ollama keeps the embedding model loaded after a request.
- **Default:** Unset (server default).
- **Format:** An Ollama duration such as `5m`, `1h`, or `0` to unload immediately.
- **Raising / lowering:** Keeping a small model loaded avoids reload delays between queries at the cost of memory; `0` frees memory right away.
- **Example:** `APEX_V2_INFER_KEEP_ALIVE=10m`

---

## Loopback endpoints only

`APEX_V2_EMBED_URL` and `APEX_V2_RERANK_URL` accept only literal loopback hosts: `127.0.0.1` or `[::1]` (IPv6 must be bracketed). The scheme must be `http:`, and credentials, query strings and fragments are rejected. Apex also refuses HTTP redirects.

Why: Apex indexes **your source code** and sends chunks, queries and file paths to these endpoints. Restricting them to the local machine prevents accidentally shipping private code to a remote service or an unexpected proxy. It also keeps the plugin's promise of local-first operation: there is no hosted inference option.

If you need a remote model, run it behind a local proxy that you control, and make sure that proxy is really local. Apex cannot verify what a local process does with the data; it only verifies the address.

---

## Changing the embedding model invalidates vectors

The embedding profile is a hash of:

- model ID,
- revision,
- API shape (`ollama`/`openai`/`tei`),
- URL,
- dimension,
- document prefix and query prefix.

`APEX_V2_BATCH` and `APEX_V2_MAX_VECTORS` are deliberately **not** part of it.

When any profile field changes, Apex deletes stored vectors from other profiles and re-embeds the corpus on the next reconciliation. That is expected and necessary: vectors from different models or dimensions cannot be compared. Practical consequences:

- Expect a one-time slowdown after changing these settings, then normal speed.
- Changing only `APEX_V2_BATCH` or `APEX_V2_MAX_VECTORS` does **not** trigger re-embedding.
- Changing `APEX_V2_EXCLUDE`, the parser, or the schema also invalidates derived records, including vectors.
- A full **rebuild** deletes the workspace's derived index and vectors. It never touches your source or the V1 index.
- After changing model configuration, run a refresh/reconcile (or restart the host, then let the watcher run).

---

## Common setups

### (a) Ollama local embeddings

Ollama is the default API shape, so this is the shortest path.

1. Install and start Ollama, then pull an embedding model:

   ```sh
   ollama pull nomic-embed-text
   ```

2. Inspect the model metadata to learn its real output dimension and name. Do not guess:

   ```sh
   curl -s http://127.0.0.1:11434/api/show -d '{"model":"nomic-embed-text"}'
   ```

   The response includes model details; look for the embedding length/dimension. Use that number for `APEX_V2_EMBED_DIM`.

3. Configure the plugin (environment shown; the same keys work under `options.env`):

   ```sh
   export APEX_V2_EMBED_API=ollama
   export APEX_V2_EMBED_MODEL=nomic-embed-text
   export APEX_V2_EMBED_REVISION=<your-pinned-revision-label>
   export APEX_V2_EMBED_DIM=<actual-dimension-from-step-2>
   export APEX_V2_EMBED_URL=http://127.0.0.1:11434/api/embed
   ```

4. Restart the OpenCode host, open `/apex-controls` and check that the embedding status moves from pending to ready. Run a hybrid search.

### (b) OpenAI-compatible local server

This works with local servers that expose `/v1/embeddings` (for example llama.cpp server, LM Studio or vLLM). Use the port your server actually prints.

1. Start your local server with an embedding model loaded. Suppose it listens on `127.0.0.1:8080`.
2. Find the served model ID and its dimension from the server's startup log or its `/v1/models` endpoint:

   ```sh
   curl -s http://127.0.0.1:8080/v1/models
   ```

3. Configure:

   ```sh
   export APEX_V2_EMBED_API=openai
   export APEX_V2_EMBED_MODEL=<served-model-id>
   export APEX_V2_EMBED_REVISION=<your-pinned-revision-label>
   export APEX_V2_EMBED_DIM=<actual-dimension>
   export APEX_V2_EMBED_URL=http://127.0.0.1:8080/v1/embeddings
   ```

4. Optionally add a reranker if the same server exposes a compatible rerank route:

   ```sh
   export APEX_V2_RERANK_URL=http://127.0.0.1:8080/v1/rerank
   export APEX_V2_RERANK_MODEL=<served-reranker-id>
   ```

5. Restart the host and verify in `/apex-controls`.

### (c) No inference at all (lexical-only)

This is the default and needs no model server.

1. Make sure no embedding or rerank settings are set:

   ```sh
   unset APEX_V2_EMBED_MODEL APEX_V2_EMBED_REVISION APEX_V2_EMBED_DIM
   unset APEX_V2_EMBED_API APEX_V2_EMBED_URL APEX_V2_RERANK_URL APEX_V2_RERANK_MODEL
   ```

2. Keep the compiler graph on (the default) for impact/trace:

   ```sh
   export APEX_V2_SEMANTIC=1
   ```

3. Restart the host. You still get:

   - exact symbol lookup (`apex_symbol`),
   - literal search (`apex_search` with a quoted string or `mode: "literal"`),
   - BM25 keyword search (`mode: "lexical"`),
   - compiler references and imports (`trace`, `impact`),
   - outlines and refactor plans.

   Dense and hybrid modes will report dense as unavailable rather than pretending keyword results are semantic.

---

## Model readiness and missing models

Apex can check whether configured embedding/reranker models are actually served by the loopback endpoint without starting a server or downloading weights. `node opencode/v2/cli.mjs models` (or `apex-index models`) prints JSON with `present`, `reachable`, `missing` and `commands` per model; `/apex-models` or `/apex-controls > Model readiness / download` shows a dialog; `node opencode/v2/doctor.mjs` includes an optional model-readiness check. For Ollama the command is `ollama pull <model>`; for other local servers, load or start the model on the configured endpoint. Missing/unreachable models do not disable lexical/hybrid/graph search. The `models` command exits nonzero when configured models are missing; the doctor treats them as optional warnings because the default CPU/lexical path remains available. `APEX_V2_INFER_FALLBACK=cpu` retries one failed/timed-out Ollama GPU request with `num_gpu: 0` and reports the fallback; `APEX_V2_INFER_DEVICE=cpu` forces CPU; no inference is the default CPU/lexical path. Tests cover the retry, abort and no-retry boundaries.

## Reclassify, reindex, rebuild and refresh

Refresh reconciles dirty/full changes. Reclassify re-reads every eligible file, re-runs parser/grammar detection and rewrites only records whose content hash or parsed structure changed; unchanged chunks keep their embeddings, semantic edges are recompiled when anything changed, and an optional prefix limits the scan. It reports reclassified/unchanged/deleted/skipped and `lastReclassifyAt`. Use it after installing a grammar, bumping a parser profile, or repairing a partial derived index. Reindex forces a full re-parse and rebuilds semantic/ANN derived indexes while reusing embeddings for unchanged chunks; it records `reindexedAt` and `lastFullAt`. Use it when semantic/ANN integrity is suspect. Rebuild deletes the workspace derived index/vectors and reindexes from source (never source/V1). Rebuild/reindex refuse while searches are active; one writer per workspace. CLI/TUI: `node opencode/v2/cli.mjs reclassify [root] [prefix]`, `reindex [root]`, `/apex-reclassify`, `/apex-reindex`, or the `/apex-controls` menu.

## Practical notes

- **Start with defaults.** Most users only need `APEX_V2_EXCLUDE` and, on very large repos, one or two budget increases.
- **Budgets fail loudly.** A partial index shows up in status as partial/degraded with a reason; it is not silently truncated.
- **Freshness has two layers:** the watcher (immediate, 250 ms debounce) and polling (`APEX_V2_POLL_MS`). Polling also catches branch switches and missed events.
- **Runtime vs. startup:** the TUI can change most settings live, including embedding/reranker endpoints and models; `APEX_V2_NODE_BIN` requires a host restart. In the TUI, enter the server address first, then pick a discovered model and use "Detect automatically" for the vector size.
- **One writer per workspace.** Stop the plugin worker before running the standalone CLI against the same workspace.
