#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parserVersion } from './engine/parser.mjs';
import { configFromEnv, modelReadiness, probeInferenceDevice } from './engine/inference.mjs';
const require = createRequire(import.meta.url);
export const SUPPORTED_HOSTS = ['2.4.6', '2.5.0', '2.5.1', '2.6.3'];
export function isSupportedHost(version) { return SUPPORTED_HOSTS.includes(version); }
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
const checks = [];
function check(name, fn, required = true) { try {
    checks.push({ name, ok: true, detail: fn(), required });
}
catch (e) {
    checks.push({ name, ok: false, detail: String(e.message ?? e).slice(0, 300), required });
} }
check('Node 22.13+', () => { const [major, minor] = process.versions.node.split('.').map(Number); if (major < 22 || major === 22 && minor < 13)
    throw new Error('Node 22.13+ required'); return process.version; });
check('Git', () => execFileSync('git', ['--version'], { encoding: 'utf8', timeout: 10000 }).trim());
check('NVIDIA GPU (optional)', () => { try {
    return execFileSync('nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader'], { encoding: 'utf8', timeout: 10000 }).trim() || 'not reported';
}
catch {
    return 'not detected (CPU inference remains available)';
} }, false);
check('SQLite and FTS5', () => { const db = new DatabaseSync(':memory:'); try {
    db.exec("CREATE VIRTUAL TABLE probe USING fts5(text); INSERT INTO probe VALUES('apex');");
    if (db.prepare("SELECT count(*) n FROM probe WHERE probe MATCH 'apex'").get().n !== 1)
        throw new Error('FTS5 query failed');
    return db.prepare('SELECT sqlite_version() version').get().version;
}
finally {
    db.close();
} });
check('TypeScript parser', () => { if (!parserVersion.startsWith('typescript-'))
    throw new Error('Install root dependencies'); return parserVersion; });
check('OpenCode host', () => { const raw = execFileSync('opencode', ['--version'], { encoding: 'utf8', timeout: 10000 }).trim(); const v = raw.replace(/^opencode\s+/i, '').replace(/^v/i, ''); if (!isSupportedHost(v))
        throw new Error(`Found ${raw}; verified targets are ${SUPPORTED_HOSTS.join(' or ')}`); return raw; });
check('OpenCode SDK resolvable', () => import.meta.resolve('@opencode/plugin'));
check('OpenTUI resolvable', () => require.resolve('@opentui/solid'));
try {
    const inference = configFromEnv();
    const target = inference.embed?.url ?? inference.rerank?.url;
    if (!target)
        checks.push({ name: 'Inference device (optional)', ok: true, detail: 'not configured', required: false });
    else {
        try {
            const probe = await probeInferenceDevice(target);
            checks.push({ name: 'Inference device (optional)', ok: true, detail: `${probe.device} via ${probe.url}${probe.models.length ? ` (${probe.models.map(m => `${m.name}: ${m.device}`).join(', ')})` : ''}`, required: false });
        }
        catch (error) {
            checks.push({ name: 'Inference device (optional)', ok: false, detail: String(error?.message ?? error).slice(0, 300), required: false });
        }
    }
}
catch (error) {
    checks.push({ name: 'Inference configuration', ok: false, detail: String(error?.message ?? error).slice(0, 300), required: true });
}
let models = { configured: false, ready: true, mode: 'lexical', note: 'No embedding or reranker configured.' };
try { models = await modelReadiness(configFromEnv()); }
catch (error) { models = { configured: false, ready: false, error: String(error?.message ?? error).slice(0, 300) }; }
checks.push({ name: 'Model readiness (optional)', ok: !models.configured || models.ready, required: false, detail: models.configured ? (models.ready ? 'Configured models are available.' : `Missing/unreachable: ${(models.missing ?? []).map(m => `${m.kind}:${m.model}`).join(', ')}${(models.commands ?? []).length ? `; commands: ${models.commands.join(' | ')}` : ''}`) : 'not configured; lexical-only', models });
console.log(JSON.stringify({ ok: checks.every(c => c.ok || !c.required), checks, models, note: 'Doctor checks prerequisites, not real native tool/TUI behavior.' }, null, 2));
if (checks.some(c => !c.ok && c.required))
    process.exitCode = 1;
}
