# AGENTS.md

This directory is the OpenCode-native Apex Code Intelligence V2 package (plugin, TUI, CLI, worker engine). Node 22.13+ is required here because the engine uses `node:sqlite` with FTS5.

- Tests: `node --test test/*.test.mjs` (run from this directory, or `node --test opencode/v2/test/*.test.mjs` from the repo root).
- Typecheck: `./node_modules/.bin/tsc -p tsconfig.json` after installing dependencies here (`npm ci --prefix opencode/v2` or `npm install --prefix opencode/v2`). The root TypeScript build does not cover this package.
- The engine lives in `engine/`: `index.mjs` (index, search, ranking fusion), `parser.mjs`, `semantic.mjs` (compiler graph), `inference.mjs` (local embedding/rerank, model discovery, dimension probing), `policy.mjs` (limits, redaction, path policy), `settings.mjs` (runtime settings validation and snapshots), `cache.mjs` (bounded workspace cache pruning), `worker.mjs` (per-workspace child worker).
- One writer per workspace cache (`writer.lock`). Stop a running plugin worker before running `cli.mjs` against the same workspace.
- Optional inference is loopback-only; every `APEX_V2_*` setting is documented in `README.md`. Read it before adding config.
- `host-smoke.mjs` and `verify-local.sh` need a real pinned OpenCode binary (`OPENCODE_BIN`); they are host gates, not unit tests.
- The authoritative release ledger is `../../docs/APEX_V2_MIGRATION.md`. Do not claim host/TUI acceptance from syntax tests alone.
