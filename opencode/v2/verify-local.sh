#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
# Run in the actual patched repository. Any failure stops the release gate.
node -e 'const [a,b]=process.versions.node.split(".").map(Number);if(a<22||a===22&&b<13)throw Error("Node 22.13+ required")'
npm ci --ignore-scripts --no-fund
npm run typecheck
npm run build
npm test
npm run test:integration
npm run test:security
npm run test:installer
npm run test:guard
npm run smoke:package
node --test opencode/v2/test/*.test.mjs
node opencode/v2/benchmark.mjs
node opencode/v2/scale-benchmark.mjs 500
# Resolve pinned direct SDK/peer dependencies. Review and retain the generated lock.
if [ -f opencode/v2/package-lock.json ]; then
  npm ci --prefix opencode/v2 --ignore-scripts --no-fund
else
  npm install --prefix opencode/v2 --ignore-scripts --no-fund
fi
./node_modules/.bin/tsc --project opencode/v2/tsconfig.json
node opencode/v2/doctor.mjs
node opencode/v2/host-smoke.mjs
printf '\nAutomated gates passed. Complete the manual real TUI acceptance checklist in docs/APEX_V2_MIGRATION.md before enabling globally.\n'
