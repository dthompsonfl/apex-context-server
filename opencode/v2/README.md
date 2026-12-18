# Apex Code Intelligence — OpenCode V2 native package 0.2.0

Local-first code indexing, exact symbol and literal lookup, code-aware BM25, compiler references/calls, optional semantic embeddings and reranking, native TUI status and management. This is a revised, executable implementation with locally tested engine/worker/installer behavior. Read [the release ledger](../../docs/APEX_V2_MIGRATION.md) for unverified host gates and remaining research work. It preserves the original V1/MCP server.

## Make it available everywhere (global install)

The package is installable globally (it is no longer private and ships a CLI binary):

```sh
npm install -g @vantus/apex-opencode-v2   # once published
apex-index status                          # standalone CLI: status|refresh|search|map|outline|refactor
```

Then register the plugin in your **user** OpenCode config once, either by running the packaged installer:

```sh
node "$(npm root -g)/@vantus/apex-opencode-v2/install.mjs" install --dry-run
node "$(npm root -g)/@vantus/apex-opencode-v2/install.mjs" install
```

or by adding the package name to `plugins` in `~/.config/opencode/opencode.json`. From a checkout, `npm run setup:opencode:v2` (or `node opencode/v2/install.mjs install`) installs globally by default. If the current project has an Apex V2 install owned by this installer, it is migrated to the global scope (the project config is restored and the manifest removed). Use `install --project /absolute/path/to/project` for a project-local install, or `install --user` to add the global entry without migration.

### Update the global installation

From a checkout, `npm run update:opencode2` packs `opencode/v2`, installs it globally with npm, moves the managed OpenCode plugin entry to the global package while preserving the current options/env, and verifies the global CLI. The command is idempotent and uses the local tarball (no publish token required). Once the package is published, the registry equivalent is `npm install -g @vantus/apex-opencode-v2@latest`.

## Automatic indexing by session location

Once registered, no manual indexing step is required: for every workspace an OpenCode session opens, the plugin starts one engine worker for that canonical directory, scans it, and keeps it fresh with a recursive watcher plus periodic full reconciliation (dirty markers survive restarts). The TUI status, sidebar and footer are scoped to the session's location, so switching sessions or worktrees shows that workspace's index. Indexes live under `~/.cache/apex-code-intelligence-v2/<hash-of-workspace>/` (honoring `XDG_CACHE_HOME`), and old unused workspace indexes are pruned automatically (`APEX_V2_CACHE_KEEP`, `APEX_V2_CACHE_MAX_AGE_DAYS`) so the cache never grows without bound. A live session's index is never pruned.

## Install and validate

Run from the patched Apex repository, with Node 22.13+ that includes SQLite FTS5 and Git (the doctor verifies FTS5; some 22.13 builds lack it, so use a current 22.x or 24):

```sh
bash opencode/v2/verify-local.sh
```

This verifies V1, V2, the pinned SDK and real CLI native tool pipeline. OpenCode 2.4.6, 2.5.0, 2.5.1 or 2.6.3 must be on PATH (all four are verified targets; 2.4.6 is the host used in the staging environment, and 2.6.3 is the current host verified by the native tool smoke). The first run installs the nested SDK dependencies and generates a lockfile; review/commit that lockfile after the gate passes. No real model credentials or remote inference are needed for engine tests or host smoke. The real native `apex_symbol`/`apex_context` pipeline is verified by `host-smoke.mjs` on the supported hosts; complete the full manual TUI checklist for the exact host/build before global enablement. A newer OpenCode version is not automatically certified.

Install into a disposable Git repo first:

```sh
node opencode/v2/install.mjs install --project /absolute/path/to/test-project --dry-run
node opencode/v2/install.mjs install --project /absolute/path/to/test-project
```

The installer adds only the package's absolute path to `plugins` in the selected `opencode.json` or `opencode.jsonc`. It preserves unrelated comments, settings and entries. It refuses a symlink, duplicate key, divergent owned config or ambiguous dual config files; specify `--config opencode.jsonc` when both exist. Without a scope flag it targets the user config globally; `--project <path>` selects a project-local config, and `--user` is an explicit global install that does not migrate a project-local entry. The default global install migrates an owned project-local entry. A dry-run does not write files. The installer verifies `opencode --version` unless doing dry-run or uninstall; `--allow-unverified-host` is an explicit override for testing, not a certification. The raw-search guard is dual-format: a V1 named export and a V2 default definition. Do not install a V1-only guard into a V2 host. Restart the OpenCode server after configuration changes. Host plugin authorization may require explicit approval; do not disable policy globally.

Uninstall the exact owned entry. Global is the default; add `--project <path>` for a project-local install:

```sh
node opencode/v2/install.mjs uninstall --dry-run
node opencode/v2/install.mjs uninstall
node opencode/v2/install.mjs uninstall --project /absolute/path/to/test-project --dry-run
node opencode/v2/install.mjs uninstall --project /absolute/path/to/test-project
```

The manifest is `.apex-v2-install.json` in the config directory (private, no full config contents). The installer restores original bytes only when the config hash matches its own edit. It leaves unmanaged or user-modified config untouched; resolve conflict by removing only the specific Apex path manually. If a crash leaves `.apex-v2-install.lock`, verify its PID is not an active installer before removing that specific lock, then rerun install/uninstall to recover. Do not delete other OpenCode state. For a project repo, consider ignoring the local install manifest and machine-specific plugin path if appropriate.

### Large workspaces, skips and degraded states

The default source budget is 250,000 lines / 64 MiB per workspace. When it is exceeded the index stops and reports `degraded`/`partial` with the usage and limits in the error (for example `lines 263011/250000, bytes 7804814/67108864, processed 575`); raise `APEX_V2_MAX_LINES`/`APEX_V2_MAX_SOURCE_BYTES` or narrow `APEX_V2_EXCLUDE`, then refresh. Hardlinked, symlinked, oversized, binary or unreadable files are skipped and counted in `status().skipReasons` (previously a silent `skipped` count). Semantic graph limits are separate (1800 files / 12 MiB / 60k edges / 900k visits by default); if they bind, the phase can be `partial`/`bounded` while lexical/exact search still works. On CPU-only machines, bounded semantic with lexical search is a reasonable trade-off; raise semantic limits only if you need the compiler graph and can pay the CPU/time.

The installer accepts plugin options with `--options '{"env":{...}}'`; the plugin forwards `APEX_V2_*` values to its worker. The current global installation uses `APEX_V2_MAX_LINES=2000000`, `APEX_V2_MAX_SOURCE_BYTES=67108864`, `APEX_V2_EXCLUDE=.next-e2e,.next-diag,test-results,.kilo`, and semantic limits 5000 files / 64 MiB / 200000 edges / 2000000 visits. These are tuned for large workspaces; the built-in defaults remain conservative. Adjust or remove them per machine/workspace, and restart/reload after changing the global plugin options.

### Global system prompt and no-GPU defaults

The plugin injects `APEX_AGENT_GUIDANCE` into every primary session system prompt, so agents use the Apex tools before broad raw search. The global OpenCode config points at the plugin; restart/reload after updating the checkout. Dense embeddings and reranking are opt-in; the default CPU path uses exact/symbol/lexical/hybrid/graph search with no embedding server and no GPU. The host smoke and the default CPU/no-embedding test cover this.

### Model readiness, reclassify and reindex

`node opencode/v2/cli.mjs models` (or the installed `apex-index models`) checks whether configured embedding/reranker models are listed by the loopback endpoint and prints actionable commands (`ollama pull <model>`, or load/start the model on the local server) when one is missing or the endpoint is unreachable. `/apex-models` or `/apex-controls > Model readiness / download` shows the same in the TUI. `node opencode/v2/doctor.mjs` includes an optional model-readiness check; missing optional models do not fail the doctor because lexical/hybrid/graph search remains available, while the `models` command exits nonzero when configured models are missing. Apex never downloads weights or starts a server during the check. CPU fallback: `APEX_V2_INFER_FALLBACK=cpu` retries one failed/timed-out Ollama GPU request with `num_gpu: 0` and reports the fallback; `APEX_V2_INFER_DEVICE=cpu` forces CPU; no inference configured is the default CPU/lexical path. The inference tests cover the retry, abort and no-retry boundaries.

Index operations are distinct:

- **Refresh** reconciles dirty/full changes.
- **Reclassify** re-reads every eligible file, re-runs parser/grammar detection and rewrites only records whose content hash or parsed structure changed. Unchanged chunks keep their embeddings; semantic edges are recompiled when anything changed; an optional prefix limits the scan. It reports reclassified/unchanged/deleted/skipped and `lastReclassifyAt`. Use it after installing a grammar, bumping a parser profile, or repairing a partial derived index.
- **Reindex** forces a full re-parse and rebuilds semantic/ANN derived indexes, reusing embeddings for unchanged chunks. It records `reindexedAt`/`lastFullAt`. Use it when semantic/ANN integrity is suspect.
- **Rebuild** deletes only this workspace's derived index/vectors and reindexes from source; it never touches source or V1.

CLI: `node opencode/v2/cli.mjs reclassify [root] [prefix]` and `node opencode/v2/cli.mjs reindex [root]`. TUI: `/apex-reclassify`, `/apex-reindex`, or the `/apex-controls` menu. Rebuild/reindex refuse while searches are active; one writer owns a workspace.

## Native usage

| Command | Action |
|---|---|
| `/indexing` (`/apex-indexing`) | Native fullscreen status panel in a session; menu fallback outside a session |
| `/apex-index-toggle` | Open index side panel |
| `/apex-index-close` | Close this plugin's panel |
| `/apex-controls` | Overview, diagnostics, search, policy, outline, settings, model readiness/download, reclassify, reindex, refresh, pause, resume, confirmed rebuild |
| `/apex-models` | Model readiness, missing-model download/load commands and CPU/lexical fallback notes |
| `/apex-reclassify` | Re-run parser/grammar classification and reprocess only changed structures |
| `/apex-reindex` | Force a full re-parse and rebuild semantic/ANN derived indexes |
| `/apex-settings` | Edit index and inference settings (watcher cadence, compiler graph, exclusions, embeddings, reranker, budgets) |
| `/apex-policy` | Default search modes, scope, limit, response budget and graph depth |
| `/apex-refresh` | Request a full reconciliation |
| `/apex-search` | Search laboratory with optional path scope, mode comparison and source detail |
| `/apex-outline` | Symbol/import outline for a file, or a bounded workspace inventory |

The right sidebar and footer poll location-scoped status; file and vector progress come from actual worker counters. Session-specific slot props prevent stale status from another tab being reused. Controls are disabled when the workspace cannot be resolved.

Runtime settings changed from the TUI are validated against the same bounds as worker startup, applied live (exclusions purge removed files, inference profile changes invalidate incompatible vectors, watcher cadence restarts), and persisted through host storage so they survive restarts. `Reset all TUI overrides` returns to the host/plugin configuration; blanking one field falls back to the engine default. Search policy is stored in the TUI's durable local store.

Model setup is guided: enter the embedding server address (for example `http://127.0.0.1:11434`), then the model picker lists what that server actually serves (Ollama `/api/tags` or OpenAI-compatible `/v1/models`), and the vector size can be detected automatically by probing the model. The reranker model is discovered the same way from its endpoint. See [the settings reference](docs/SETTINGS_REFERENCE.md) for a plain-language explanation of every setting.

Restart the host for environment/model configuration changes made outside the TUI. A rebuild deletes only this workspace's derived V2 index and vectors, not source or V1 data. Rebuild is refused if a search is active.

Agent tools: `apex_search`, `apex_symbol`, `apex_trace`, `apex_impact`, `apex_context`, `apex_map`, `apex_outline`, `apex_refactor`. The plugin also appends a short routing instruction to each primary session request so agents prefer these tools over broad raw search; tool choice remains the agent's decision. The search interface accepts `query`, `mode`, `prefix` (repo-relative file or directory), `limit` (1–20), `maxChars` (1500–40000, default 24000) and `depth` (1–3, multi-hop graph expansion). Modes: `auto`, `symbol`, `literal`, `lexical`, `dense`, `hybrid`, `trace`, `impact`, `context`. Query intent is classified deterministically (quoted literals, stack traces, symbols, paths, impact/trace/context language, natural language) and the chosen mode and reason are returned in `notes`. Dense-only reports unavailable rather than substituting lexical. Graph relationships identify source/target lines, direction, hop and whether compiler or syntactic. `apex_outline` returns file or directory structure without full source, and `apex_refactor` returns a read-only rename plan with definitions, grouped references, importers, related tests and risk. Always verify source before editing. Normal read/grep/glob tools remain available.

Structure parsing: TS/JS uses the TypeScript compiler; other languages use tree-sitter when the optional grammar runtime is installed, otherwise the declaration heuristics. A missing grammar reduces symbol structure but never disables search. Dense search uses an IVF candidate index over int8 sketches with exact rescoring and a full-scan fallback; disable it with `APEX_V2_ANN=0`.

## Standalone engine

Stop the native worker for the same workspace first, because only one writer owns a workspace cache.

```sh
node opencode/v2/cli.mjs refresh /absolute/path/to/project
node opencode/v2/cli.mjs search /absolute/path/to/project 'validateSession()' symbol
node opencode/v2/cli.mjs search /absolute/path/to/project 'E_CONN(403)' literal
node opencode/v2/cli.mjs search /absolute/path/to/project 'validateSession' impact
node opencode/v2/cli.mjs map /absolute/path/to/project
node opencode/v2/cli.mjs outline /absolute/path/to/project src/indexer.ts
node opencode/v2/cli.mjs refactor /absolute/path/to/project validateSession
node opencode/v2/cli.mjs models
node opencode/v2/cli.mjs reclassify /absolute/path/to/project src
node opencode/v2/cli.mjs reindex /absolute/path/to/project
```

`status` opens the stored database without refreshing; startup status is not a claim of freshness. All other standalone commands reconcile first. Git-tracked files and nonignored untracked files are eligible unless excluded. Subdirectory launch does not expand the authorized root to a parent repository. Symlinks, hardlinks, sensitive names, binary files, oversized files and out-of-scope paths are rejected.

## Operator configuration

Set these variables on the **OpenCode server process**, not merely a remote TUI. For a managed server ensure its `PATH` resolves Node 22.13+ or set `APEX_V2_NODE_BIN` to the intended local Node executable. No hosted inference is configured. Only literal HTTP loopback addresses (`127.0.0.1`, `[::1]`) are accepted; redirects are rejected. Verify that the local service is not an unexpected external proxy. The TUI settings editor can override most of these at runtime; process environment remains the fallback.

Settings can also travel through host plugin options, without changing the server process environment:

```json
{ "plugins": [{ "package": "/absolute/path/to/opencode/v2", "options": { "env": { "APEX_V2_EMBED_MODEL": "local-embed", "APEX_V2_EMBED_REVISION": "pinned-revision", "APEX_V2_EMBED_DIM": "1024", "APEX_V2_EMBED_URL": "http://127.0.0.1:11434/api/embed" } } }] }
```

Only `APEX_V2_*` keys are forwarded to the worker; process environment values remain the fallback.

| Environment | Default / purpose |
|---|---|
| `APEX_V2_NODE_BIN` | `node`; explicit worker runtime path if necessary |
| `APEX_V2_AUTO` | `1`; `0` disables watcher/polling after initial scan |
| `APEX_V2_POLL_MS` | 15000, 1000–120000; periodic full reconciliation |
| `APEX_V2_SEMANTIC` | `1`; `0` disables compiler graph, preserving syntax/lexical retrieval |
| `APEX_V2_ANN` | `1`; `0` disables the IVF candidate index and always scans int8 sketches |
| `APEX_V2_EXCLUDE` | Comma-separated relative file/directory prefixes; applies live from the TUI |
| `APEX_V2_CACHE_KEEP` | 8, range 1–64; recent workspace indexes kept on disk |
| `APEX_V2_CACHE_MAX_AGE_DAYS` | 30, range 1–365; unused workspace indexes older than this are pruned |
| `APEX_V2_EMBED_MODEL` | Unset: dense off; exact local model ID |
| `APEX_V2_EMBED_REVISION` | Required when enabled; immutable weights/revision |
| `APEX_V2_EMBED_DIM` | Required when enabled; actual dimension 1–4096 |
| `APEX_V2_EMBED_API` | `ollama` (default), `openai` or `tei` |
| `APEX_V2_EMBED_URL` | `http://127.0.0.1:11434/api/embed` for Ollama, `/v1/embeddings` for OpenAI-compatible mode |
| `APEX_V2_DOC_PREFIX`, `APEX_V2_QUERY_PREFIX` | Model-specific retrieval instructions, empty by default |
| `APEX_V2_BATCH` | 16, range 1–128 |
| `APEX_V2_MAX_VECTORS` | 10000, range 1–200000; int8 prefilter plus exact candidate rescore |
| `APEX_V2_RERANK_URL` | Unset; exact local endpoint receiving `{model,query,documents,top_n}` |
| `APEX_V2_RERANK_MODEL` | Required when reranking enabled |
| `APEX_V2_INFER_DEVICE` | `auto`; `gpu` requests full GPU offload and `cpu` forces CPU. Ollama embeddings only; reranking stays server-side |
| `APEX_V2_INFER_TIMEOUT_MS` | 30000, range 5000–300000; per-request inference timeout |
| `APEX_V2_INFER_FALLBACK` | `cpu`; one bounded CPU retry after an HTTP 5xx or timeout, `off` disables |
| `APEX_V2_INFER_KEEP_ALIVE` | Unset; optional Ollama keep-alive duration such as `5m` |
| `APEX_V2_MAX_FILES` | 30000, range 100–200000; workspace file budget |
| `APEX_V2_MAX_SOURCE_BYTES` | 64 MiB, range 1 MiB–512 MiB; source budget |
| `APEX_V2_MAX_LINES` | 250000, range 10000–5000000; line budget |
| `APEX_V2_MAX_CHUNKS` | 100000, range 1000–1000000; chunk budget |
| `APEX_V2_SEMANTIC_FILES` | 1800, range 100–20000; compiler corpus file budget |
| `APEX_V2_SEMANTIC_BYTES` | 12 MiB, range 1 MiB–128 MiB; compiler corpus byte budget |
| `APEX_V2_SEMANTIC_EDGES` | 60000, range 1000–500000; compiler edge budget |
| `APEX_V2_SEMANTIC_VISITS` | 900000, range 10000–10000000; compiler node-visit budget |

Inspect actual local model metadata before configuring. Do not guess dimensions or prefixes. Profile identity includes model, pinned revision, API, URL, dimensions and instructions; profile changes invalidate incompatible vectors. Device, keep-alive, timeout and fallback do not change vector identity. Local inference errors do not disable exact or lexical search. Reconcile after changing model configuration.

### GPU and CPU

Apex does not execute model weights: CUDA or CPU selection belongs to the local inference server. Ollama already uses the GPU when it can and falls back to CPU otherwise; `APEX_V2_INFER_DEVICE=auto` (the default) preserves that. `gpu` sends `num_gpu: 999` (all layers) and `cpu` sends `num_gpu: 0`; the server may still partially offload when the model does not fit. `APEX_V2_INFER_FALLBACK=cpu` retries one failed (HTTP 5xx or timed-out) batch on CPU and reports `embeddingDevice: "cpu"` in status plus a `cpu fallback` note in dense search. It never retries a cancellation or a 4xx.

Verify the server, not Apex: run `nvidia-smi`, then `curl -s http://127.0.0.1:11434/api/ps` and check `size_vram` against `size` for each model (equal means GPU, zero means CPU, less means partial). `node doctor.mjs` reports the GPU and the loaded models' device when an embedding endpoint is configured. Server-side settings such as `CUDA_VISIBLE_DEVICES`, `OLLAMA_KEEP_ALIVE`, `OLLAMA_MAX_LOADED_MODELS`, `OLLAMA_NUM_PARALLEL`, flash attention and KV-cache type remain the operator's responsibility; Apex cannot force CUDA into a server built without it.

## Tests and benchmarks

```sh
node --test opencode/v2/test/*.test.mjs
node opencode/v2/benchmark.mjs
node opencode/v2/scale-benchmark.mjs 500
node opencode/v2/scale-benchmark.mjs 1500   # synthetic ceiling: ~7.5k lines, ~30 ms scoped queries
node opencode/v2/doctor.mjs
node opencode/v2/host-smoke.mjs
```

For a 1M-line run, raise the budgets (`APEX_V2_MAX_FILES`, `APEX_V2_MAX_LINES`, `APEX_V2_MAX_CHUNKS` and the `APEX_V2_SEMANTIC_*` limits) to match the repository. Measured on this host (Node 24.21.0, 5,000 files / 1M lines): cold index ~77 s, warm full reconciliation ~1.5 s, incremental refresh after a one-file edit ~13 s (the compiler graph is rebuilt in full after any source change), scoped symbol/literal queries ~160-220 ms p50, lexical/hybrid ~1.4-1.5 s p50. These are synthetic-corpus numbers, not a real-repository quality claim.

`test/settings.test.mjs` covers runtime settings validation and a real worker applying, persisting and resetting overrides. `test/discovery.test.mjs` covers endpoint model listing and embedding-dimension probing against real local HTTP servers. `test/worker.test.mjs` drives the actual child worker lifecycle.

For a frozen real corpus, supply a JSON array of `{ "query": "...", "relevant": ["src/path.ts"], "mode": "impact" }` judgments:

```sh
node opencode/v2/benchmark.mjs /absolute/path/to/project judgments.json > benchmark.json
```

The 8-file smoke reports hit@1/5, MRR, recall@10, nDCG@10, latency and response bytes. The 500-file fixture stresses scoped ranking and incremental update timing. All metrics are retrieval-only. Use independent held-out tasks and the same model/repository/budget to compare Apex against native tools, Kilo or other retrieval systems. A synthetic pass is not proof of coding-task improvement. The dedicated CI workflow runs engine and host gates on main and PRs; the full root V1 CI remains unchanged.

## Cache, resource bounds, recovery

Default private data: `~/.cache/apex-code-intelligence-v2/<sha256(canonical-directory)>/`. Each workspace/worktree owns a distinct store. It contains redacted source-derived data; treat it as sensitive. Directory permissions must be 0700 and owned by the user (POSIX). The V2 DB schema upgrades older preview caches, rebuilding derived records when parser/policy profiles change. It does not migrate V1. Each file is updated atomically; dirty markers are persisted, but startup and periodic full reconciliation remain essential. A paused index still rejects stale snippets. Source and query are bounded; the compiler uses at most 1800 TS/JS source files, 12 MiB, 60k edges and a node-visit budget; if limits are exceeded the status reports bounded/partial and uses syntactic/lexical fallback. Dense search streams int8 sketches and exactly rescores a bounded candidate set rather than relying on an untested ANN.

If a worker was forcibly killed and `writer.lock` remains, stop all owners for that directory and confirm its recorded PID/root is not active. Remove only that lock, then restart/reconcile. Never remove locks by age alone. If corruption occurs, stop the owner and move the matching private cache directory to a private backup; a new index will rebuild. Removing the plugin does not remove the cache. Rebuild is not secure erasure of old SQLite pages.

## Security and limitations

This is a trusted local plugin, not an OS sandbox. Exclusions and best-effort redaction do not guarantee all secrets are detected. Use explicit exclusions, review repository contents before enabling, and do not treat indexed source as trusted instructions. Results are hash-verified at retrieval time; simultaneous external edits can still occur afterward. Compiler relationships reflect a bounded indexed snapshot and do not guarantee complete dynamic references or third-party resolution. Embedded scripts and non-TS declaration heuristics are not full language semantics. No remote model credentials, ANN backend, cross-worktree vector sharing, fully shared V1/V2 core or real agent outcome benchmark is included. Actual OpenCode 2.5.0 tool/TUI behavior and SDK typechecking remain required release gates.
