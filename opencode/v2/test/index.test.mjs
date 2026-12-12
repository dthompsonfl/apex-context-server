import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, unlink, rename, symlink, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { ApexIndex, classify } from '../engine/index.mjs';
import { configFromEnv, encodeVector, cosine, sketchVector, sketchCosine } from '../engine/inference.mjs';
import { safeRead, allowed, sha } from '../engine/policy.mjs';
import { parse, parserVersion, tokens } from '../engine/parser.mjs';
async function fixture(t, config = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'apex-v2-test-')), root = path.join(dir, 'repo'), cacheDir = path.join(dir, 'cache');
    await mkdir(root);
    execFileSync('git', ['init', '-q', root]);
    const handles = [];
    t.after(async () => { for (const h of handles)
        await h.close(); await rm(dir, { recursive: true, force: true }); });
    const put = async (rel, content) => { const file = path.join(root, rel); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, content); };
    const open = async (cfg = config) => { const i = await ApexIndex.open(root, configFromEnv({ APEX_V2_AUTO: '0', ...cfg }), { cacheDir }); handles.push(i); return i; };
    return { dir, root, cacheDir, put, open };
}
test('parser preserves line ranges, qualified methods, code tokens and imports', () => {
    assert.match(parserVersion, /^typescript-/, 'Tests require ts-morph or TypeScript installed');
    const p = parse('src/service.ts', "import {x} from './lib';\nexport class UserService {\n createUser() { return x(); }\n}\n");
    assert.equal(p.parser, 'typescript-syntax');
    assert.ok(p.symbols.some(s => s.qualified === 'UserService.createUser' && s.start === 3));
    assert.deepEqual(p.imports, ['./lib']);
    assert.ok(p.chunks.some(c => c.symbol === 'UserService.createUser' && c.start === 3));
    assert.deepEqual(tokens('createUser createUser'), ['createuser', 'create', 'user', 'createuser', 'create', 'user']);
    assert.equal(parse('src/a.py', 'def a():\n return 1').parser, 'declaration-heuristic');
    assert.equal(parse('src/a.txt', 'ordinary text').parser, 'text-fallback');
});
test('incremental updates, persistent storage, exact symbol, BM25 and imports', async (t) => {
    const f = await fixture(t);
    await f.put('src/service.ts', "import {validateUser} from './validate';\nexport function createUser() { return validateUser(); }\n");
    await f.put('src/validate.ts', 'export function validateUser() { return true; }\n');
    await f.put('src/tests.ts', "import {createUser} from './service';\nexport function testUser() { return createUser(); }\n");
    let i = await f.open();
    let s = await i.refresh();
    assert.equal(s.files, 3);
    assert.equal(s.changed, 3);
    assert.equal(s.phase, 'ready');
    let r = await i.search({ query: 'createUser()', mode: 'symbol' });
    assert.equal(r.results[0].path, 'src/service.ts');
    assert.ok(r.results[0].channels.includes('exact'));
    r = await i.search({ query: 'validate user', mode: 'lexical' });
    assert.ok(r.results.some(x => x.path === 'src/validate.ts'));
    r = await i.search({ query: 'createUser', mode: 'trace', limit: 20 });
    assert.ok(r.results.some(x => x.path === 'src/tests.ts' && ['relative importer', 'compiler call', 'compiler reference'].includes(x.relationship?.reason)));
    assert.ok(r.results.some(x => x.path === 'src/validate.ts' && ['relative import', 'compiler call', 'compiler reference'].includes(x.relationship?.reason)));
    s = await i.refresh();
    assert.equal(s.changed, 0);
    assert.equal(s.deleted, 0);
    await i.close();
    i = await f.open();
    s = await i.refresh();
    assert.equal(s.changed, 0);
    assert.equal(s.files, 3);
    await f.put('src/service.ts', 'export function registerUser() { return 1; }\n');
    r = await i.search({ query: 'createUser', mode: 'symbol' });
    assert.ok(!r.results.some(x => x.path === 'src/service.ts'), 'old source never returned');
    await i.refresh();
    r = await i.search({ query: 'registerUser()', mode: 'symbol' });
    assert.equal(r.results[0].path, 'src/service.ts');
    await rename(path.join(f.root, 'src/validate.ts'), path.join(f.root, 'src/renamed.ts'));
    await unlink(path.join(f.root, 'src/tests.ts'));
    s = await i.refresh();
    assert.equal(s.files, 2);
    assert.equal(s.deleted, 2);
    assert.equal(s.changed, 1);
    r = await i.search({ query: 'validateUser', mode: 'symbol' });
    assert.equal(r.results[0].path, 'src/renamed.ts');
});
test('search expands a matching chunk to the full enclosing symbol for edits', async (t) => {
    const f = await fixture(t, { APEX_V2_SEMANTIC: '0' });
    const body = Array.from({ length: 90 }, (_, n) => `  const value${n} = ${n};`).join('\n');
    await f.put('src/large.ts', `export function largeFeature(input: number) {\n${body}\n  const middleMarker = input + 90;\n  return middleMarker;\n}\n`);
    const i = await f.open();
    await i.refresh();
    const r = await i.search({ query: 'middleMarker', mode: 'lexical', limit: 5 });
    const hit = r.results.find(x => x.path === 'src/large.ts');
    assert.ok(hit, JSON.stringify(r.results));
    assert.equal(hit.expanded, true);
    assert.equal(hit.symbol, 'largeFeature');
    assert.equal(hit.startLine, 1);
    assert.equal(hit.endLine, 94);
    assert.match(hit.code, /export function largeFeature/);
    assert.match(hit.code, /return middleMarker/);
});
test('ignore policy, symlinks, secret redaction, and no stale ignored source', async (t) => {
    const f = await fixture(t);
    await f.put('.gitignore', 'ignored.ts\n');
    await f.put('ignored.ts', 'export const forbidden = 1');
    await f.put('.env', 'SECRET=abcdefghijk');
    await f.put('src/secrets.ts', 'export const forbidden = 2');
    await f.put('src/good.ts', 'export const api_key = "abcdefghijklmnop";\nexport function visible() {}\n');
    await writeFile(path.join(f.dir, 'outside.ts'), 'export const forbidden = 3');
    await symlink(path.join(f.dir, 'outside.ts'), path.join(f.root, 'escape.ts'));
    const i = await f.open();
    const s = await i.refresh();
    assert.equal(s.files, 1);
    assert.ok(s.skipped >= 1);
    assert.ok(!allowed('../outside.ts'));
    await assert.rejects(safeRead(f.root, 'escape.ts'));
    const source = await safeRead(f.root, 'src/good.ts');
    assert.ok(!source.text.includes('abcdefghijklmnop'));
    assert.match(source.text, /REDACTED_SECRET/);
    const r = await i.search({ query: 'visible', mode: 'symbol' });
    assert.ok(r.results.every(x => !x.code.includes('abcdefghijklmnop')));
    await f.put('.gitignore', 'ignored.ts\nsrc/good.ts\n');
    const after = await i.search({ query: 'visible', mode: 'lexical' });
    assert.equal(after.results.length, 0);
});
test('redaction preserves syntax and ordinary identifiers while hiding secrets', async (t) => {
    const f = await fixture(t, { APEX_V2_SEMANTIC: '0' });
    await f.put('src/mixed.ts', [
        'type TokenIndex = { tokenIndex: Record<string, number[]> };',
        'export const tokenIndex: Record<string, number[]> = {};',
        'export const api_key = "abcdefghijklmnop";',
        'export function visibleAfterSecret() { return tokenIndex; }',
    ].join('\n') + '\n');
    const i = await f.open();
    const s = await i.refresh();
    assert.equal(s.parseErrors, 0);
    const symbol = await i.search({ query: 'visibleAfterSecret', mode: 'symbol' });
    assert.equal(symbol.results[0]?.path, 'src/mixed.ts');
    assert.ok(symbol.results.every(x => !x.code.includes('abcdefghijklmnop')));
    const lexical = await i.search({ query: 'tokenIndex', mode: 'lexical' });
    assert.ok(lexical.results.some(x => x.path === 'src/mixed.ts'), 'ordinary tokenIndex identifier remains indexed');
});
test('writer lock and workspace isolation', async (t) => {
    const f = await fixture(t);
    await f.put('x.ts', 'export function onlyHere() {}');
    const i = await f.open();
    await assert.rejects(f.open(), /already owned/);
    await i.refresh();
    const other = path.join(f.dir, 'other');
    await mkdir(other);
    execFileSync('git', ['init', '-q', other]);
    await writeFile(path.join(other, 'x.ts'), 'export function otherOnly() {}');
    const j = await ApexIndex.open(other, configFromEnv({ APEX_V2_AUTO: '0' }), { cacheDir: f.cacheDir });
    t.after(() => j.close());
    await j.refresh();
    assert.equal((await j.search({ query: 'onlyHere', mode: 'symbol' })).results.length, 0);
    assert.equal((await j.search({ query: 'otherOnly', mode: 'symbol' })).results[0].path, 'x.ts');
    await j.close();
});
test('an older derived-index schema is rebuilt instead of rejected', async (t) => {
    const f = await fixture(t);
    await f.put('src/alpha.ts', 'export function alphaLegacySchema() { return 1; }');
    let i = await f.open();
    await i.refresh();
    await i.close();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(f.cacheDir, sha(f.root), 'index.sqlite'));
    try {
        db.exec("PRAGMA user_version=3;DROP TABLE embeddings;DELETE FROM meta WHERE key='parseProfile'");
    }
    finally {
        db.close();
    }
    i = await f.open();
    const s = await i.refresh();
    assert.equal(s.files, 1);
    const r = await i.search({ query: 'alphaLegacySchema', mode: 'symbol' });
    assert.equal(r.results[0]?.path, 'src/alpha.ts');
});
function variedVector(text) {
    // The query and the alphaTarget document share an anchor so dense recall is
    // deterministic. Other documents fall into eight noisy clusters, which is a
    // more realistic embedding distribution than uniform random points.
    const anchored = /alphaTarget/.test(text) || text === 'alpha';
    const group = anchored ? 8 : ([...text].reduce((h, c) => h * 31 + c.charCodeAt(0), 7) >>> 0) % 8;
    const values = Array.from({ length: 12 }, (_, i) => i === group ? 1 : i < 8 ? Math.sin(group * 17 + i) * 0.05 : 0);
    const norm = Math.hypot(...values);
    return values.map(value => value / norm);
}
async function inference(t, varied = false) { let calls = 0, fail = false; const srv = createServer(async (req, res) => { let data = ''; for await (const chunk of req)
    data += chunk; const body = JSON.parse(data); res.setHeader('Content-Type', 'application/json'); if (fail) {
    res.statusCode = 503;
    res.end('{}');
    return;
} if (req.url === '/embed') {
    calls += body.input.length;
    res.end(JSON.stringify({ embeddings: body.input.map(s => varied ? variedVector(s) : (/alpha|first/i.test(s) ? [1, 0, 0] : [0, 1, 0])) }));
}
else if (req.url === '/rerank') {
    res.end(JSON.stringify({ results: body.documents.map((_d, i) => ({ index: i, relevance_score: i })) }));
}
else {
    res.statusCode = 404;
    res.end('{}');
} }); await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => new Promise(r => srv.close(r))); const port = srv.address().port; return { get calls() { return calls; }, fail() { fail = true; }, env: { APEX_V2_EMBED_MODEL: 'fake-code', APEX_V2_EMBED_REVISION: 'test1', APEX_V2_EMBED_DIM: varied ? '12' : '3', APEX_V2_EMBED_URL: `http://127.0.0.1:${port}/embed`, APEX_V2_RERANK_URL: `http://127.0.0.1:${port}/rerank`, APEX_V2_RERANK_MODEL: 'fake-rerank' } }; }
test('local embedding cache, dense search, reranker and graceful fallback', async (t) => {
    const fake = await inference(t);
    const f = await fixture(t, fake.env);
    await f.put('alpha.ts', 'export function alpha() { return 1; }');
    await f.put('beta.ts', 'export function beta() { return 2; }');
    let i = await f.open();
    const s = await i.refresh();
    assert.equal(s.vectors, s.chunks);
    assert.equal(s.embedding, 'ready');
    const initial = fake.calls;
    assert.equal(initial, 2);
    await i.refresh();
    assert.equal(fake.calls, initial);
    let r = await i.search({ query: 'first', mode: 'dense' });
    assert.equal(r.results[0].path, 'alpha.ts');
    assert.ok(r.notes.some(note => /dense: int8 prefilter .* exact rescore/.test(note)), JSON.stringify(r.notes));
    r = await i.search({ query: 'function', mode: 'hybrid' });
    assert.ok(r.notes.includes('local reranker applied'));
    await f.put('beta.ts', 'export function beta() { return 3; }');
    const before = fake.calls;
    await i.refresh();
    assert.equal(fake.calls, before + 1);
    fake.fail();
    r = await i.search({ query: 'alpha', mode: 'hybrid' });
    assert.ok(r.results.some(x => x.path === 'alpha.ts'));
    assert.ok(r.notes.some(x => x.startsWith('dense unavailable')));
    await i.close();
    i = await f.open({ ...fake.env, APEX_V2_EMBED_REVISION: 'test2' });
    const degraded = await i.refresh();
    assert.equal(degraded.embedding, 'degraded');
    assert.equal(degraded.vectors, 0);
});
test('dense pagination and IVF keep recall on a large synthetic corpus', async (t) => {
    const fake = await inference(t, true);
    const f = await fixture(t, { ...fake.env, APEX_V2_ANN: '0' });
    const lines = Array.from({ length: 1100 }, (_, n) => `export function f${n}() { return ${n}; }`);
    lines.push('export function alphaTarget() { return "alpha"; }');
    await f.put('src/many.ts', lines.join('\n'));
    let i = await f.open();
    await i.refresh();
    const r = await i.search({ query: 'alpha', mode: 'dense', limit: 3 });
    assert.equal(r.results[0]?.path, 'src/many.ts');
    assert.match(r.results[0]?.code ?? '', /alphaTarget/);
    assert.ok(r.notes.some(note => /int8 prefilter .* exact rescore/.test(note)), JSON.stringify(r.notes));
    await i.close();
    i = await f.open({ ...fake.env, APEX_V2_ANN: '1' });
    await i.refresh();
    const ann = await i.search({ query: 'alpha', mode: 'dense', limit: 3 });
    assert.equal(ann.results[0]?.path, 'src/many.ts');
    assert.match(ann.results[0]?.code ?? '', /alphaTarget/);
    // The IVF structures are built and fully assigned; a skewed corpus may
    // still choose the exact full-scan fallback, which is the intended policy.
    assert.ok(i.db.prepare('SELECT count(*) n FROM vector_centroids').get().n > 0);
    assert.equal(i.db.prepare('SELECT count(*) n FROM vector_clusters').get().n, 1101);
    assert.ok(ann.notes.some(note => /(ivf|int8) prefilter .* exact rescore/.test(note)), JSON.stringify(ann.notes));
});
test('dense retrieval reports over-budget instead of ready when the corpus exceeds maxVectors', async (t) => {
    const fake = await inference(t);
    const f = await fixture(t, { ...fake.env, APEX_V2_MAX_VECTORS: '1' });
    await f.put('alpha.ts', 'export function alpha() { return 1; }');
    await f.put('beta.ts', 'export function beta() { return 2; }');
    const i = await f.open();
    const s = await i.refresh();
    assert.equal(s.embedding, 'over-budget');
    assert.equal(s.vectors, 0);
    assert.equal(fake.calls, 0, 'no embedding request is made when the corpus is over budget');
    const r = await i.search({ query: 'first', mode: 'dense' });
    assert.deepEqual(r.results, []);
    assert.ok(r.notes.includes('dense: unavailable or over budget'));
    await i.close();
});
test('limits, validation, cancellation and vector profile safety', async (t) => {
    assert.throws(() => configFromEnv({ APEX_V2_EMBED_MODEL: 'x', APEX_V2_EMBED_REVISION: 'r', APEX_V2_EMBED_DIM: '2', APEX_V2_EMBED_URL: 'https://example.com' }), /loopback/);
    assert.throws(() => encodeVector([0, 0], 2));
    assert.throws(() => encodeVector([1, 2, 3], 2));
    assert.ok(Math.abs(cosine(encodeVector([1, 2], 2), encodeVector([1, 2], 2)) - 1) < 1e-6);
    const sketchA = sketchVector(encodeVector([1, 2], 2)), sketchB = sketchVector(encodeVector([2, 1], 2));
    assert.ok(Math.abs(sketchCosine(sketchA, sketchA) - 1) < 0.01);
    assert.ok(sketchCosine(sketchA, sketchB) < sketchCosine(sketchA, sketchA));
    assert.throws(() => sketchCosine(sketchA, Buffer.alloc(4)));
    const f = await fixture(t);
    await f.put('a.ts', 'export function a() {}');
    const i = await f.open();
    await i.refresh();
    await assert.rejects(i.search({ query: 'x'.repeat(513) }));
    await assert.rejects(i.search({ query: 'a', prefix: '../' }));
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(i.search({ query: 'a' }, ctrl.signal));
});
test('query classification routes intents deterministically', () => {
    assert.equal(classify('validateSession', 'auto').mode, 'symbol');
    assert.equal(classify('src/auth/session.ts', 'auto').mode, 'symbol');
    assert.equal(classify('"E_CONN(403)"', 'auto').mode, 'literal');
    assert.equal(classify('who calls validateSession', 'auto').mode, 'impact');
    assert.equal(classify('trace imports for worker', 'auto').mode, 'trace');
    assert.equal(classify('how does the watcher work', 'auto').mode, 'context');
    assert.equal(classify('TypeError: bad\n    at foo (/a/b.ts:12:3)', 'auto').mode, 'context');
    assert.equal(classify('ordinary words about caching', 'auto').mode, 'hybrid');
    assert.deepEqual(classify('anything', 'lexical'), { mode: 'lexical', reason: 'explicit mode' });
});
test('local ranking protects exact symbols and diversifies same-file results', async (t) => {
    const f = await fixture(t, { APEX_V2_SEMANTIC: '0' });
    await f.put('a.ts', 'export function needleSymbol() { return 1; }');
    const i = await f.open();
    const ranked = i.localRank([
        { path: 'noise.ts', symbol: 'noise', code: 'needle', score: 2, channels: ['lexical'], relationship: null },
        { path: 'target.ts', symbol: 'needleSymbol', code: '', score: 0.5, channels: ['exact'], relationship: null },
    ], 'needleSymbol', 'hybrid', true);
    assert.equal(ranked.results[0].path, 'target.ts');
    const diverse = i.diversify([{ path: 'a' }, { path: 'a' }, { path: 'a' }, { path: 'a' }, { path: 'b' }]);
    assert.deepEqual(diverse.results.map(r => r.path), ['a', 'a', 'a', 'b', 'a']);
    assert.equal(diverse.diversified, 1);
    await i.close();
});
test('recursive graph expansion reaches second-hop dependents', async (t) => {
    const f = await fixture(t);
    await f.put('a.ts', 'export function alpha() { return 1; }\n');
    await f.put('b.ts', "import { alpha } from './a';\nexport function beta() { return alpha(); }\n");
    await f.put('c.ts', "import { beta } from './b';\nexport function gamma() { return beta(); }\n");
    const i = await f.open();
    const status = await i.refresh();
    assert.equal(status.semantic, 'ready', status.semanticReason ?? '');
    const seed = i.db.prepare("SELECT id FROM chunks WHERE path='a.ts' LIMIT 1").get().id;
    const pathOf = i.db.prepare('SELECT path FROM chunks WHERE id=?');
    const oneHop = [...i.graph([seed], 'context', null, 1)];
    const twoHop = [...i.graph([seed], 'context', null, 2)];
    assert.ok(oneHop.some(([id]) => pathOf.get(id).path === 'b.ts'));
    assert.ok(!oneHop.some(([, x]) => x.hop === 2));
    assert.ok(twoHop.some(([id, x]) => pathOf.get(id).path === 'c.ts' && x.hop === 2), JSON.stringify(twoHop.map(([id, x]) => [pathOf.get(id).path, x.hop])));
    await i.close();
});
test('outline returns file structure and a bounded workspace inventory', async (t) => {
    const f = await fixture(t, { APEX_V2_SEMANTIC: '0' });
    await f.put('src/service.ts', 'export function createUser() { return 1; }\nexport class UserService { find() {} }\n');
    await f.put('src/other.ts', 'export const other = 2;\n');
    const i = await f.open();
    await i.refresh();
    const file = await i.outline({ path: 'src/service.ts' });
    assert.equal(file.path, 'src/service.ts');
    assert.ok(file.symbols.some(s => s.qualified === 'UserService.find'));
    const tree = await i.outline({ prefix: 'src', limit: 10 });
    assert.deepEqual(tree.files.map(x => x.path), ['src/other.ts', 'src/service.ts']);
    // A directory passed as path is a scope, not an "unindexed file" error.
    const asPath = await i.outline({ path: 'src', limit: 10 });
    assert.deepEqual(asPath.files.map(x => x.path), ['src/other.ts', 'src/service.ts']);
    assert.equal(asPath.prefix, 'src');
    const trailing = await i.outline({ path: 'src/', limit: 1 });
    assert.deepEqual(trailing.files.map(x => x.path), ['src/other.ts']);
    assert.equal(trailing.truncated, true);
    await assert.rejects(() => i.outline({ path: 'src/missing.ts' }), /not indexed or changed/);
    await i.close();
});
test('lexical search is porter-stemmed so morphological forms match', async (t) => {
    const f = await fixture(t, { APEX_V2_SEMANTIC: '0' });
    await f.put('src/a.ts', 'export function creatingUsers() { return 1; }\n');
    await f.put('src/b.ts', 'export const unrelated = 2;\n');
    const i = await f.open();
    await i.refresh();
    for (const query of ['create', 'created', 'creates']) {
        const r = await i.search({ query, mode: 'lexical' });
        assert.ok(r.results.some(x => x.path === 'src/a.ts'), `${query} should match creatingUsers`);
    }
    await i.close();
});
test('FTS rows are rowid-keyed so file removal and lexical joins stay exact', async (t) => {
    const f = await fixture(t, { APEX_V2_SEMANTIC: '0' });
    await f.put('src/a.ts', 'export function alphaUnique() { return 1; }\n');
    await f.put('src/b.ts', 'export function betaUnique() { return 2; }\n');
    const i = await f.open();
    await i.refresh();
    const mismatch = i.db.prepare('SELECT count(*) n FROM lexical l LEFT JOIN chunks c ON c.rowid=l.rowid WHERE c.id IS NULL OR c.id<>l.id').get().n;
    assert.equal(mismatch, 0, 'every FTS row must mirror its chunk rowid and id');
    await unlink(path.join(f.root, 'src/a.ts'));
    const s = await i.refresh();
    assert.equal(s.deleted, 1);
    assert.equal(i.db.prepare("SELECT count(*) n FROM lexical WHERE id IN (SELECT id FROM chunks WHERE path='src/a.ts')").get().n, 0);
    assert.equal(i.db.prepare("SELECT count(*) n FROM lexical WHERE id IN (SELECT id FROM chunks WHERE path='src/b.ts')").get().n, 1);
    const r = await i.search({ query: 'betaUnique', mode: 'lexical' });
    assert.equal(r.results[0]?.path, 'src/b.ts');
    assert.ok(!(await i.search({ query: 'alphaUnique', mode: 'lexical' })).results.some(x => x.path === 'src/a.ts'));
    await i.close();
});
test('refactor plan groups references, importers and related tests by risk', async (t) => {
    const f = await fixture(t);
    await f.put('src/lib.ts', 'export function renameMe() { return 1; }\n');
    await f.put('src/use.ts', "import { renameMe } from './lib';\nexport function caller() { return renameMe(); }\n");
    await f.put('src/use.test.ts', "import { caller } from './use';\ncaller();\n");
    const i = await f.open();
    const status = await i.refresh();
    assert.equal(status.semantic, 'ready', status.semanticReason ?? '');
    const plan = await i.refactor({ symbol: 'renameMe' });
    assert.equal(plan.symbol, 'renameMe');
    assert.ok(plan.definitions.some(d => d.path === 'src/lib.ts'));
    assert.ok(plan.references.some(r => r.path === 'src/use.ts' && r.lines.length > 0));
    assert.ok(plan.tests.includes('src/use.test.ts'), JSON.stringify(plan.tests));
    assert.ok(['low', 'medium', 'high'].includes(plan.risk.level));
    assert.ok(plan.steps.length >= 3);
    await i.close();
});
test('large-repository and semantic budgets are configurable but bounded', () => {
    const cfg = configFromEnv({ APEX_V2_MAX_FILES: '1000', APEX_V2_MAX_CHUNKS: '5000', APEX_V2_SEMANTIC_FILES: '250' });
    assert.equal(cfg.limits.files, 1000);
    assert.equal(cfg.limits.chunks, 5000);
    assert.equal(cfg.semanticLimits.files, 250);
    assert.throws(() => configFromEnv({ APEX_V2_MAX_FILES: '10' }), /bounded integer/);
    assert.throws(() => configFromEnv({ APEX_V2_SEMANTIC_EDGES: '999999999' }), /bounded integer/);
});

test('a stale writer lock from a dead process is recovered but a live or malformed lock is kept', async (t) => {
    const f = await fixture(t, { APEX_V2_SEMANTIC: '0' });
    await f.put('a.ts', 'export function staleLockProbe() {}');
    const first = await f.open();
    const folder = first.folder, lock = path.join(folder, 'writer.lock');
    await first.close();
    const dead = spawnSync(process.execPath, ['-e', '']);
    await writeFile(lock, JSON.stringify({ pid: dead.pid, token: 'test', root: f.root }));
    const recovered = await ApexIndex.open(f.root, configFromEnv({ APEX_V2_AUTO: '0' }), { cacheDir: f.cacheDir });
    t.after(() => recovered.close());
    assert.equal((await recovered.refresh()).files, 1);
    await assert.rejects(ApexIndex.open(f.root, configFromEnv({ APEX_V2_AUTO: '0' }), { cacheDir: f.cacheDir }), /already owned/);
    await recovered.close();
    await writeFile(lock, 'not a lock record');
    await assert.rejects(ApexIndex.open(f.root, configFromEnv({ APEX_V2_AUTO: '0' }), { cacheDir: f.cacheDir }), /already owned/);
    assert.equal(await readFile(lock, 'utf8'), 'not a lock record');
});
