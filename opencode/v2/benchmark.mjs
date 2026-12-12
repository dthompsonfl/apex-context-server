#!/usr/bin/env node
// Run on a frozen repository or an isolated synthetic corpus. Never claim task success from retrieval alone.
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { ApexIndex } from './engine/index.mjs';
import { configFromEnv } from './engine/inference.mjs';
import { parserVersion } from './engine/parser.mjs';
const temp = await mkdtemp(path.join(os.tmpdir(), 'apex-v2-bench-'));
let index;
try {
    let root, queries, corpus;
    if (process.argv.length === 4) {
        root = path.resolve(process.argv[2]);
        queries = JSON.parse(await readFile(process.argv[3], 'utf8'));
        corpus = 'user-supplied';
    }
    else if (process.argv.length === 2) {
        root = path.join(temp, 'repo');
        await mkdir(root);
        execFileSync('git', ['init', '-q', root]);
        corpus = 'synthetic';
        const files = {
            'src/auth/session.ts': 'import {verifyToken} from "./token";\nexport function validateSession(token: string) { return verifyToken(token); }',
            'src/auth/token.ts': 'export function verifyToken(token: string) { if (!token) throw new Error("Invalid token"); return true; }',
            'src/api/profile.ts': 'import {validateSession} from "../auth/session";\nexport function profileRoute(token: string) {return validateSession(token);}',
            'src/db/users.ts': 'export function persistUser(email: string) { return {email}; }',
            'src/billing/invoice.ts': 'export function calculateInvoiceTotal(prices: number[]) { return prices.reduce((a,b)=>a+b,0); }',
            'test/session.test.ts': 'import {validateSession} from "../src/auth/session";\nexport function sessionTest() { return validateSession("fixture"); }',
            'src/ui/Button.tsx': 'export function Button() { return <button>Save</button>; }',
            'docs/guide.md': '# User guide\nCreate a profile with your email address.'
        };
        for (const [f, s] of Object.entries(files)) {
            await mkdir(path.dirname(path.join(root, f)), { recursive: true });
            await writeFile(path.join(root, f), s);
        }
        queries = [{ query: 'validateSession()', relevant: ['src/auth/session.ts'] }, { query: 'verifyToken', relevant: ['src/auth/token.ts'] }, { query: 'Invalid token', relevant: ['src/auth/token.ts'] }, { query: 'calculate invoice total', relevant: ['src/billing/invoice.ts'] }, { query: 'persist user email', relevant: ['src/db/users.ts'] }, { query: 'validateSession', relevant: ['src/auth/session.ts', 'src/api/profile.ts', 'test/session.test.ts'], mode: 'impact' }];
    }
    else
        throw new Error('Usage: node benchmark.mjs [repo judgments.json]');
    if (!Array.isArray(queries) || !queries.length || queries.length > 1000 || queries.some(q => typeof q.query !== 'string' || !Array.isArray(q.relevant) || !q.relevant.length || q.relevant.some(p => typeof p !== 'string')))
        throw new Error('Judgments must be an array of {query,relevant:[repo-relative paths],mode?}');
    const cfg = configFromEnv({ ...process.env, APEX_V2_AUTO: '0' });
    const t0 = performance.now();
    index = await ApexIndex.open(root, cfg, { cacheDir: path.join(temp, 'cache') });
    const cold = await index.refresh(), coldMs = performance.now() - t0;
    const t1 = performance.now();
    await index.refresh();
    const warmMs = performance.now() - t1;
    const modes = ['lexical', 'hybrid', 'auto', ...(cfg.embed ? ['dense'] : [])], results = [];
    const percentile = (xs, p) => [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(xs.length * p) - 1)];
    for (const mode of modes) {
        const rows = [];
        for (const q of queries) {
            const start = performance.now();
            const res = await index.search({ query: q.query, mode: mode === 'auto' ? (q.mode ?? 'auto') : mode, limit: 10 });
            const hits = [...new Set(res.results.map(r => r.path))], rel = new Set(q.relevant), dcg = hits.reduce((sum, p, i) => sum + (rel.has(p) ? 1 / Math.log2(i + 2) : 0), 0), idcg = [...rel].slice(0, 10).reduce((sum, _p, i) => sum + 1 / Math.log2(i + 2), 0), first = hits.findIndex(p => rel.has(p));
            rows.push({ query: q.query, mode: res.mode, hit1: +rel.has(hits[0]), hit5: +hits.slice(0, 5).some(p => rel.has(p)), mrr: first < 0 ? 0 : 1 / (first + 1), recall10: hits.filter(p => rel.has(p)).length / rel.size, ndcg10: dcg / idcg, ms: performance.now() - start, bytes: Buffer.byteLength(JSON.stringify(res)), notes: res.notes });
        }
        const mean = key => rows.reduce((s, r) => s + r[key], 0) / rows.length;
        results.push({ mode, hit1: mean('hit1'), hit5: mean('hit5'), mrr: mean('mrr'), recall10: mean('recall10'), ndcg10: mean('ndcg10'), p50Ms: percentile(rows.map(r => r.ms), .5), p95Ms: percentile(rows.map(r => r.ms), .95), meanResponseBytes: mean('bytes'), rows });
    }
    console.log(JSON.stringify({ corpus, warning: 'Retrieval-only; small synthetic corpus is a smoke test, not evidence of superiority. Dense results require a real local model; degraded runs must be excluded from claims.', node: process.version, platform: process.platform, parserVersion, revision: cold.revision, profile: cfg.embed?.profile ?? null, files: cold.files, chunks: cold.chunks, phase: cold.phase, coldMs, warmReconcileMs: warmMs, rssBytes: process.memoryUsage().rss, results }, null, 2));
}
finally {
    await index?.close();
    await rm(temp, { recursive: true, force: true });
}
