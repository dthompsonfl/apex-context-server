# AGENTS.md

Apex is a local TypeScript MCP server for AST-aware code search plus a separate OpenCode-native V2 code-intelligence engine. Two systems share this repo; know which one you are changing.

## Layout: two systems, one repo

- **V1 (root package, `src/` → `dist/`):** MCP stdio server, 15 tools, JSON index, ts-morph/TypeScript. Entry: `src/index.ts`. Node >= 20.
- **V2 (`opencode/v2/`):** OpenCode plugin + SQLite FTS5 engine (worker, parser, semantic graph, optional dense/rerank inference). Entry: `opencode/v2/index.ts` (plugin), `opencode/v2/engine/index.mjs` (engine), `opencode/v2/cli.mjs` (standalone). Requires Node >= 22.13 (uses `node:sqlite`). Never assume V1 and V2 share a core; the ledger says they don't yet.
- `opencode/v2` TS is typechecked with its own `tsconfig.json` (bundler resolution, `noEmit`); the root `tsc` only covers `src/`.
- Docs that are authoritative over prose guesses: `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/VERIFICATION.md`, `docs/APEX_V2_MIGRATION.md` (V2 release ledger), `opencode/v2/README.md` (V2 env vars and commands).

## Commands

Root (V1):

```bash
npm ci --ignore-scripts --no-fund
npm run typecheck && npm run build   # tests import from dist/, so build before testing
npm test                            # node --test dist/*.test.js
npm run test:unit                   # dist/indexer.test.js only
npm run smoke:mcp                   # same file as test:integration
npm run test:security test:installer test:guard
npm run demo                        # real stdio SDK client against examples/demo-workspace
npm run bench
npm run smoke:package               # packs tarball, installs it, invokes its binary
```

Single test by name (tests are plain `node --test`, no framework):

```bash
node --test --test-name-pattern "recursive graph" dist/indexer.test.js
```

V2:

```bash
node --test opencode/v2/test/*.test.mjs
node opencode/v2/benchmark.mjs
node opencode/v2/scale-benchmark.mjs 500
node opencode/v2/cli.mjs search /abs/project 'query' hybrid
bash opencode/v2/verify-local.sh    # full V1+V2+SDK+host gate; needs OpenCode on PATH
```

## Gotchas

- Root tests run compiled output in `dist/`, not `src/`. Edit `src/`, rebuild, then test; stale `dist` silently tests old code.
- `dist/` and `node_modules/` are gitignored but required for tests and the installer. `npm run setup:opencode` refuses to run without a built `dist` and installed `node_modules`.
- Do not hand-edit `dist/`; it is `tsc` output (`rootDir: src`, Node16 module resolution, strict).
- V2 engines require Node 22.13+ (`node:sqlite`, FTS5). Root V1 supports Node 20/22. Do not run V2 code under Node 20.
- The workspace root is authorization-sensitive: `APEX_CONTEXT_ROOT` (V1) or canonical launch dir defines what can be read; tool roots may narrow but never escape it. Keep that invariant when touching `src/safety.ts` or `opencode/v2/engine/policy.mjs`.
- Only one V2 writer owns a workspace cache (`writer.lock`). Stop the plugin worker before standalone `cli.mjs` runs against the same workspace.
- V2 inference is opt-in and loopback-only (`127.0.0.1`/`[::1]`); do not add hosted endpoints by default.
- The repo's `opencode.json` is machine-specific installer output: it points at an absolute path under `.opencode/apex-context-server` (a local install whose `dist/` and `node_modules/` are gitignored). Don't commit another machine's paths. `opencode.json` and `.apex-v2-install.json` are tracked here but are transactional installer artifacts; change them through `scripts/setup-opencode.mjs` / `scripts/uninstall-opencode.mjs` (V1) or `opencode/v2/install.mjs` (V2), not by hand.
- Supported OpenCode client is V1.19.5 for the MCP adapter. OpenCode V2 MCP support is deliberately unadvertised (upstream catalog bug); the V2 native plugin is a separate product. Don't "fix" this by claiming V2 MCP works.
- `apex-code-intelligence-v2-complete.patch` is a delivery artifact, not source. Don't apply it on top of the already-applied tree.
- Tests use temporary directories and fake homes; never point installer tests at a real `~/.config/opencode`.
- CI (`.github/workflows/ci.yml`, `apex-v2.yml`) is the executable contract: Node 20/22 matrix, pinned real OpenCode V1.19.5 smoke, V2 engine + native host smoke on Node 22.
