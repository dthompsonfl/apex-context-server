# Apex Code Intelligence V2 — authoritative migration and acceptance ledger

**Base:** `dthompsonfl/apex-context-server` `main` at `e1980ee6c3c9e71516a9af495a5959153eed5c9b`, confirmed through the GitHub connector on December 11, 2026. The base tree has none of the added paths. This consolidated patch replaces the earlier 0.1.0 preview patch. Use the separate upgrade patch only if the exact earlier preview is already applied. Do not apply both. Existing V1/MCP source, lockfile, installer, tests and CI are preserved.

**Version:** native package 0.2.0; pinned target OpenCode 2.5.0 and plugin SDK 2.5.0; OpenTUI 0.9.13 and Solid 1.9.17 from the tagged host catalog. Node 22.13+ with SQLite FTS5; Git. OpenCode 2.4.6 was additionally verified in the staging environment for native server tools, TUI sidebar/footer rendering, the `/indexing` menu, RPC status, the dual-format raw-search guard, and dense retrieval against a local Ollama embedding endpoint; the full manual TUI checklist is still required. The newer 2.5.1 release was observed, but its compatibility is not established here. The local installer rejects other host versions by default. The root V1 package retains Node 20/22 support.

## Scope and architecture

The engine is a single dedicated Node worker per canonical workspace, with SQLite metadata, chunks, FTS5, compiler edges, durable dirty markers and optional dense vectors. The native server adapter, TUI and CLI share the V2 engine. No remote embedding or reranking is enabled by default. No global configuration is changed by applying this patch. The original V1 engine remains independent until its existing 15-tool contract can be migrated and fully regression-tested; do not advertise a shared V1/V2 core yet.

The host plugin and TUI are fully wired: the TUI manages index status, search, outline, pause/resume/rebuild, and runtime settings (watcher cadence, compiler graph, exclusions, embedding/reranker endpoints, resource budgets) through an RPC `settings` method. Settings are validated with the worker's own bounds before being applied and persisted via host storage; the engine reconfigures live (purging excluded files, invalidating incompatible vector profiles, restarting the watcher). Search policy (default modes, scope, limit, response budget, graph depth) is stored in the TUI's durable local store. Secrets are never settings: only loopback endpoints and bounded integers are editable, and the worker environment is still filtered by an allowlist.

| Capability | Actual implementation |
|---|---|
| Incremental indexing | Per-file transactional replacement, recursive watcher dirty journal, debounced incremental reconciliation, periodic full content-hash reconciliation, manual refresh, pause/resume/rebuild. New or removed files handled by Git membership. Compiler graph is rebuilt on source/config change. |
| Structural extraction | TypeScript/JavaScript syntax, qualified declarations, source ranges, bounded syntax parsing; optional tree-sitter grammars for non-TS languages; embedded Vue/Svelte/Astro scripts/frontmatter with source coordinates; explicitly labeled declaration heuristics for Prisma/Python/GraphQL/SQL/Rust/Go; plain-text fallback. |
| Semantic graph | Bounded TypeScript compiler program over authorized, redacted, in-memory sources. Supports relative resolution, selected tsconfig paths/baseUrl/relative inheritance and workspace package exports/entry fallbacks. Call/reference edges include source and target lines. No external libraries, repository plugins, build execution or arbitrary compiler filesystem reads. |
| Retrieval | Exact declaration/path, literal punctuation-sensitive search, code-aware FTS5 BM25 (porter-stemmed, so morphological forms match), optional dense retrieval (streamed int8 sketches, IVF candidate index, exact rescore), weighted reciprocal rank fusion, graph expansion, enclosing-symbol context expansion and optional local reranking. Scope filters precede candidate ranking. Source/path/hash checks before return; context character and result limits. |
| Native OpenCode | Six registered tools, location-scoped RPC, status sidebar/footer, native fullscreen and side panel, search laboratory with lexical/dense/hybrid comparison and source detail, confirmed rebuild and pause/resume controls. Source reviewed against the 2.5.1 SDK, host execution still gated. |
| Setup | Default global installer (opt-in `--project` for project scope) with migration of an owned project-local entry; JSONC insertion preserving comments and existing settings; ownership/recovery manifest; conflict refusal; exact uninstall when unchanged. |
| Verification | Engine/worker/installer tests including budget-usage, skip-reason and default CPU/no-embedding coverage, synthetic retrieval and 500-file scale benchmarks, syntax checks; `verify-local.sh`, prerequisite doctor, real native agent smoke on 2.5.0/2.5.1, separate CI workflow. |

## Scale measurements (2026-12-11)

Synthetic 1M-line corpus (5,000 files x 200 lines), Node 24.21.0, Linux x64, tmpfs, semantic graph enabled unless noted. These are measurements of retrieval mechanics, not evidence of agent productivity or real-repository quality.

| Metric | Before | After |
|---|---:|---:|
| Cold index, 1M lines | 588 s | 77 s |
| Warm full reconciliation | 1.5 s | 1.5 s |
| Incremental refresh after one-file edit (graph rebuilt) | ~13.2 s | ~12.9 s |
| Scoped symbol query p50 | 165 ms | 162 ms |
| Scoped literal query p50 | 215 ms | 215 ms |
| Scoped lexical query p50 | 3.2 s | 1.4 s |
| Scoped hybrid query p50 | 3.4 s | 1.5 s |

The cold-index and lexical gains came from addressing FTS5 rows by rowid instead of the `UNINDEXED` id column (`removeFile` and the lexical join), which removed an FTS5 full-index scan per file and per query. Lexical ranking over very common terms is still bounded by FTS5 scoring every match; rowid-keyed deletes and joins are in place. The incremental refresh is dominated by the full compiler-graph rebuild, which keeps correctness after any source change; the DDL cascade (`chunks` -> `files` -> `edges`) still protects against edges that reference removed files.

## Evidence at delivery

Container: Linux, Node 22.16.0, Git 2.47.3, SQLite 3.49.1, TypeScript 5.8.3. The prior patch was recovered, applied and its original eight tests reproduced. The final revised suite passes 16/16, including real Git worktree isolation, nested watcher events, exact scoped candidate selection after 150 distractors, compiler-resolved aliases and internal package calls, stale source rejection, hardlink and symlink rejection, loopback inference stubs, worker transport, pause/resume/rebuild, JSONC preservation and recovery/conflict refusal. Native TS/TSX parsed/transpiled, not SDK typechecked. Eight-file and 500-file synthetic benchmarks executed; they are not evidence of real repository superiority or actual model quality. The scale benchmark injects one dirty path and measures graph rebuild as part of incremental refresh.

### Inference device policy (2026-12-11)

`APEX_V2_INFER_DEVICE`, `APEX_V2_INFER_TIMEOUT_MS`, `APEX_V2_INFER_FALLBACK` and `APEX_V2_INFER_KEEP_ALIVE` are implemented in `engine/inference.mjs`, validated through the same bounds as other settings, exposed in `publicSettings` and the TUI, and documented in `opencode/v2/README.md`. Device policy is excluded from the vector profile so changing it never invalidates vectors. One bounded CPU retry runs only for Ollama embeddings after an HTTP 5xx or timeout, never after a 4xx or cancellation, and is surfaced in status and dense-search notes. `doctor.mjs` probes `/api/ps` and `nvidia-smi` read-only.

Verified on the staging host (Node 24.21.0, Ollama 0.32.15, RTX 2060 6 GB, driver 580.196.07): doctor reported `gpu` for both loaded models; a forced `num_gpu: 0` request against the unused `nomic-embed-text` model moved it to CPU (`size_vram` 0, 5,279 ms) and a `num_gpu: 999` request restored full GPU offload (569 ms, `size_vram` = `size`). The V2 suite passes 40/40 including seven new inference tests, and the V2 TypeScript typecheck is clean. No inference concurrency limiter was added because no measured VRAM contention justified one; indexing batches are already sequential. These are device-selection measurements, not retrieval-quality or agent-outcome benchmarks.

The full Git checkout, npm registry access, real `opencode` binary, `@opencode/plugin` and OpenTUI dependencies were unavailable in the authoring container. A full clean checkout and actual SDK/CLI/TUI acceptance have **not** occurred. A generated dependency lockfile is therefore not included; direct versions are pinned but transitive resolution must be reviewed and locked on the target machine. The new workflow intentionally fails on typecheck or native tool smoke failures rather than asserting unsupported compatibility. No remote Git push occurred.

## Release gates

| Gate | Required evidence | Status |
|---|---|---|
| G0 | Exact base/clean paths, patch check on actual repo | Base tree confirmed; additive patch/upgrade verified on isolated fixtures; full repo local check required |
| G1 | Original V1 locked dependencies, build, typecheck, all tests, integration, security, installer, guard and package smoke | Required on actual repo |
| G2 | V2 engine/worker/installer regression suite | 16/16 passed in authoring container |
| G3 | Real SDK install, lockfile, native typecheck and CLI smoke | Required; missing host/dependencies in container |
| G4 | Real TUI panel/sidebar, commands and actual tool invocation | Required on installed host |
| G5 | Cross-session/location permissions, worker cleanup, source/secret policy, crash recovery | Engine fixtures pass selected cases; real host acceptance required |
| G6 | Representative real-code held-out retrieval and agent task benchmarks | Not established; only synthetic results |
| G7 | Review dependency lock, run CI exact commit, reversible rollout | Required before main promotion |

From a real patched checkout run `bash opencode/v2/verify-local.sh`. It runs the original test ladder, V2 tests/benchmark, SDK installation, actual typecheck, doctor and deterministic local-provider native agent smoke. The smoke creates a temporary Git repo with no user credentials, isolated HOME/XDG config, and a local stub model. It requires actual native `apex_symbol` and `apex_context` results to reach the model through the real OpenCode tool pipeline. A missing tool, failed SDK typecheck, denied plugin authorization, timeout or absent binary is a release failure, not a pass. If `OPENCODE_BIN` is set for the smoke, doctor still checks the `opencode` on PATH; ensure PATH points to the same version.

### Manual TUI acceptance (not replaceable by syntax checks)

1. Use a disposable Git repository, install root/SDK dependencies, and run the project-scoped installer dry-run followed by install. Authorize only this local reviewed plugin through the host's normal policy if required. Do not bypass permissions. Start OpenCode using the actual 2.5.0 binary in that workspace.
2. Confirm six native agent tools exist and real source appears in `apex_symbol`/`apex_context`. Confirm source lines and hashes match actual files. Enable optional inference only against the intended local endpoint and pinned weights.
3. In an active session, verify `/indexing` opens the full native panel; `/apex-index-toggle` opens the side panel; `/apex-index-close` closes it. Inspect right sidebar and prompt/footer at narrow and wide terminal sizes. Status must match the current session location.
4. Run `/apex-controls` and verify pause, nested file edit, stale result rejection, resume, manual refresh and confirmed rebuild. Run `/apex-settings` and change the poll interval, add an exclusion and toggle the compiler graph; confirm the status panel reflects each change, exclusions purge removed files and a reset restores host configuration. Run `/apex-policy` and confirm search defaults persist across restarts. Run `/apex-search`, compare modes and open a source snippet; run `/apex-outline` for a file and for the workspace. Ensure no source files or V1 files/cache are deleted. Switch session/worktree while a dialog or RPC is pending; no cross-location snippets or wrong-workspace rebuild may occur.
5. Test disabled inference, unavailable endpoint, no Git project, unavailable worker, plugin unload/reload, external edit/rename/delete, new branch/worktree, and restart. Verify writer-lock ownership and normal recovery. Uninstall in the fixture and confirm the original config bytes are restored; repeat with intervening user edits and verify conflict refusal.
6. Record exact CLI, SDK, dependency lock, host platform, patch commit, test evidence and screenshots/terminal observations. Resolve every failure before enabling globally or merging into main.

## Current additions (2026-12-16)

On top of the historical base above:

- OpenCode 2.6.3 is accepted by the installer, doctor, host smoke and CI, and passes the real native `apex_symbol`/`apex_context` smoke; the pinned SDK remains ^2.5.1.
- Reclassify (targeted parser/grammar reclassification that rewrites only changed structures and preserves unchanged chunks/vectors) and reindex (full re-parse with rebuilt semantic/ANN indexes and embedding reuse) are first-class operations with CLI/TUI controls and tests.
- Model readiness reports configured embedding/reranker models against the loopback endpoint and prints pull/load commands without downloading weights or changing the index; the TUI, CLI and doctor expose it. CPU fallback and no-inference/lexical paths are covered by tests.
- TLA+ and SystemRDL grammars are loaded and declaration-extracted (generic extraction, not Kilo's per-language queries).
- A synthetic retrieval smoke gate runs in CI, and the V2 engine job runs on Ubuntu/macOS/Windows with current 22.x/24 (22.13+ is required only with SQLite FTS5; some 22.13 builds lack FTS5, so the matrix tests current 22 and 24); the native-host matrix includes 2.6.3.
- The current suite passes 79/79 (including reclassify/reindex/model-readiness/doctor/TLA-RDL/quality-gate tests), the V2 typecheck is clean, the 2.6.3 host smoke passes, and the global installer dry-run/real install accepts the current host.

These additions are operational/quality work; they do not close Kilo's worktree overlay/ANN scale/provider-breadth differences and do not establish a retrieval-quality win. The full manual TUI checklist for the exact host/build remains the release gate.

## Known limits and next decision points

- No Tree-sitter grammar suite or full multilingual language-server semantics; fallback declaration recognition is not a compiler. TypeScript graph excludes external libraries, dynamic dispatch completeness, template references and full conditional export/config semantics. Relationships are index-snapshot evidence, not a guarantee that all transitively related files remain unchanged. Endpoints are reverified before return. A changed intermediate re-export/config may require reconciliation before graph completeness returns.
- Dense retrieval uses an IVF index over int8 sketches, exact rescoring of candidates and a full-scan fallback; there is no LanceDB/Qdrant/HNSW adapter, shared cross-worktree vector cache or 100k-vector recall benchmark yet. Separate worktree stores avoid unauthorized sharing. Real code-specific embedding/reranking models must be benchmarked against local hardware; no hosted endpoint is configured by default.
- A source-level comparison with Kilo Code's indexing package is recorded in [RETRIEVAL_COMPARISON.md](RETRIEVAL_COMPARISON.md). It is not a retrieval-quality benchmark; no head-to-head result exists yet.
- File watchers and polling are bounded but recursive native watch can be costly on very large ignored trees. A periodic full reconciliation remains necessary; compiler graph rebuilds may dominate incremental time. The 500-file synthetic run observed an incremental refresh slower than warm full reconciliation, so no blanket speedup claim is justified. Optimize from representative measured traces.
- No migration of existing 15 V1 tools to V2 core. The plugin injects routing guidance into session context, but nothing forces an agent to choose a tool and there are no agentic evaluation results or guarantees that smaller models choose correctly. Preserve native grep/read and compiler tools. Benchmark actual coding-task completion before changing defaults.
- Source redaction is heuristic; local endpoint may proxy elsewhere; retrieved snippets sent to the agent's model follow that provider's policy. No public network service or OS sandbox. A private cache contains sensitive source-derived data; old cached pages can survive deletion, so do not treat rebuild as secure erasure.
- Installer config writes use an atomic rename and an owner journal, but arbitrary concurrent external edits cannot be fully serialized. Do not edit config while installer is active; divergent files are refused. Crash lock cleanup requires explicit owner verification.

Do not mark the complete research roadmap or production release finished merely because a patch applies or engine tests pass. Maintain this ledger as the canonical evidence record, add the exact verified host and benchmark results, and use a reviewed branch before main.

## Primary references

- [OpenCode plugin packaging](https://opencode.ai/docs/build/plugins), [native tools](https://opencode.ai/docs/build/plugins/server/), [RPC](https://opencode.ai/docs/build/plugins/rpc/), [TUI](https://opencode.ai/docs/build/plugins/cli/)
- [Tagged 2.5.0 plugin manifest](https://github.com/anomalyco/opencode/blob/v2.5.0/packages/plugin/package.json), [tagged TUI context](https://github.com/anomalyco/opencode/blob/v2.5.0/packages/plugin/src/tui/context.ts), [tool context](https://github.com/anomalyco/opencode/blob/v2.5.0/packages/plugin/src/promise/tool.ts), [tool schema](https://github.com/anomalyco/opencode/blob/v2.5.0/packages/schema/src/tool.ts)
- [Kilo indexing architecture and source](https://github.com/Kilo-Org/kilocode/tree/main/packages/kilo-indexing), [worktree overlay](https://github.com/Kilo-Org/kilocode/blob/main/packages/kilo-indexing/src/indexing/worktree-overlay.ts). Design inspiration only; no Kilo code vendored.
