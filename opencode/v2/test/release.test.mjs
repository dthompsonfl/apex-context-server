import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, link, symlink, stat, unlink } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { ApexIndex } from '../engine/index.mjs';
import { configFromEnv } from '../engine/inference.mjs';
import { parse } from '../engine/parser.mjs';
import { manage, planInsertion } from '../install.mjs';
import { WorkerClient } from '../client.mjs';
async function temp(t) { const d = await mkdtemp(path.join(os.tmpdir(), 'apex-release-')); t.after(() => rm(d, { recursive: true, force: true })); return d; }
async function repo(t, env = {}) { const dir = await temp(t), root = path.join(dir, 'repo'); await mkdir(root); execFileSync('git', ['init', '-q', root]); const put = async (p, s) => { await mkdir(path.dirname(path.join(root, p)), { recursive: true }); await writeFile(path.join(root, p), s); }; const open = async () => { const i = await ApexIndex.open(root, configFromEnv({ APEX_V2_AUTO: '0', ...env }), { cacheDir: path.join(dir, 'cache') }); t.after(() => i.close()); return i; }; return { dir, root, put, open }; }
async function waitFor(fn, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) {
    if (await fn())
        return;
    await sleep(30);
} throw new Error('Timed out waiting for expected state'); }
test('compiler graph resolves alias and workspace package calls with source-line evidence', async (t) => {
    const f = await repo(t);
    await f.put('tsconfig.json', '{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["src/*"]}}}');
    await f.put('src/service.ts', 'export function validatePayload(x: number) {\n return x > 0;\n}\n');
    await f.put('src/api.ts', "import {validatePayload as check} from '@lib/service';\nexport function handle() {\n return check(2);\n}\n");
    await f.put('packages/core/package.json', '{"name":"@workspace/core","exports":{".":"./src/index.ts"}}');
    await f.put('packages/core/src/index.ts', 'export function buildResult() { return 3; }');
    await f.put('apps/web/src/main.ts', "import {buildResult} from '@workspace/core';\nexport function render(){ return buildResult(); }\n");
    const i = await f.open();
    const status = await i.refresh();
    assert.equal(status.semantic, 'ready', status.semanticReason ?? '');
    assert.ok(status.edges > 0);
    const a = await i.search({ query: 'validatePayload', mode: 'impact', limit: 20 });
    assert.ok(a.results.some(r => r.path === 'src/api.ts' && r.relationship?.reason === 'compiler call' && r.relationship?.direction === 'reverse' && r.relationship?.line === 3), JSON.stringify(a.results));
    const b = await i.search({ query: 'buildResult', mode: 'impact', limit: 20 });
    assert.ok(b.results.some(r => r.path === 'apps/web/src/main.ts' && r.relationship?.reason === 'compiler call'), JSON.stringify(b.results));
    await f.put('src/api.ts', 'export function handle() { return false; }');
    const stale = await i.search({ query: 'validatePayload', mode: 'impact', limit: 20 });
    assert.ok(stale.results.every(r => r.path !== 'src/api.ts'));
    await i.refresh();
    const next = await i.search({ query: 'validatePayload', mode: 'impact', limit: 20 });
    assert.ok(next.results.every(r => r.path !== 'src/api.ts'));
});
test('scope is applied before candidate limits and literal mode respects punctuation', async (t) => {
    const f = await repo(t, { APEX_V2_SEMANTIC: '0' });
    for (let n = 0; n < 150; n++)
        await f.put(`aaa/${String(n).padStart(3, '0')}.ts`, 'export function uniqueNeedle() { return "E_CONN(403): refused"; }');
    await f.put('zzz/scope.ts', 'export function uniqueNeedle() { return "E_CONN(403): refused"; }\nexport function alsoHere() {}');
    await f.put('zzz/other.ts', 'export function notLiteral() { return "E_CONN 403 refused"; }');
    const i = await f.open();
    await i.refresh();
    for (const mode of ['symbol', 'lexical', 'literal']) {
        const r = await i.search({ query: mode === 'literal' ? 'E_CONN(403): refused' : 'uniqueNeedle', mode, prefix: 'zzz', limit: 3 });
        assert.equal(r.results[0]?.path, 'zzz/scope.ts', mode);
        assert.ok(r.results.every(r => r.path.startsWith('zzz/')));
        if (mode === 'literal')
            assert.equal(r.results.length, 1);
    }
    const r = await i.search({ query: '"E_CONN(403): refused"', prefix: 'zzz', mode: 'auto', maxChars: 1500 });
    assert.equal(r.mode, 'literal');
    assert.equal(r.results[0]?.path, 'zzz/scope.ts');
    assert.ok(JSON.stringify(r.results).length <= 1502);
});
test('embedded script source coordinates and declaration fallback are explicit', () => {
    const vue = parse('src/Widget.vue', '<template>\n  <div />\n</template>\n<script setup lang="ts">\nfunction openWidget() {\n  return true;\n}\n</script>\n');
    assert.equal(vue.parser, 'embedded-script-syntax');
    assert.equal(vue.symbols.find(s => s.name === 'openWidget').start, 5);
    const prisma = parse('schema.prisma', 'model Customer {\n id Int @id\n}\n');
    assert.equal(prisma.parser, 'declaration-heuristic');
    assert.equal(prisma.symbols[0].name, 'Customer');
    assert.equal(parse('readme.md', '# hello').parser, 'markdown-section');
});
test('markdown sections become chunk boundaries without splitting fenced code', () => {
    const markdown = ['# Top', 'intro', '## Install', 'step one', '```sh', '# not a heading', '```', '## Usage', 'use it'].join('\n');
    const parsed = parse('README.md', markdown);
    const starts = parsed.chunks.map(chunk => chunk.start);
    assert.ok(starts.includes(1), JSON.stringify(starts));
    assert.ok(starts.includes(3), JSON.stringify(starts));
    assert.ok(starts.includes(8), JSON.stringify(starts));
    assert.ok(!starts.includes(6), JSON.stringify(starts));
    assert.equal(parsed.parser, 'markdown-section');
});
test('nested watcher incremental journal, pause/resume and rebuild controls', async (t) => {
    const f = await repo(t, { APEX_V2_AUTO: '1', APEX_V2_POLL_MS: '120000', APEX_V2_SEMANTIC: '0' });
    await f.put('src/deep/a.ts', 'export const initial = 1;');
    const i = await f.open();
    i.start();
    await waitFor(() => i.status().phase === 'ready');
    assert.match(i.status().watcher, /recursive/);
    await f.put('src/deep/a.ts', 'export const changedNested = 2;');
    await waitFor(() => i.status().phase === 'ready' && i.status().refreshKind === 'incremental' && i.status().changed === 1);
    assert.equal((await i.search({ query: 'changedNested', mode: 'symbol' })).results[0]?.path, 'src/deep/a.ts');
    await i.control('pause');
    assert.equal(i.status().phase, 'paused');
    await f.put('src/deep/a.ts', 'export const afterPause = 3;');
    await waitFor(() => i.status().dirtyFiles > 0);
    assert.equal(i.status().phase, 'paused');
    assert.equal((await i.search({ query: 'changedNested', mode: 'symbol' })).results.length, 0);
    await assert.rejects(i.control('refresh'), /paused/);
    await i.control('resume');
    await waitFor(() => i.status().phase === 'ready');
    assert.equal((await i.search({ query: 'afterPause', mode: 'symbol' })).results[0]?.path, 'src/deep/a.ts');
    await i.control('rebuild');
    await waitFor(() => i.status().phase === 'ready');
    assert.equal(i.status().files, 1);
    assert.equal(i.status().changed, 1);
});
test('hardlinks cannot import external content and sensitive filenames stay excluded', async (t) => {
    const f = await repo(t, { APEX_V2_SEMANTIC: '0' });
    const outside = path.join(f.dir, 'outside.ts');
    await writeFile(outside, 'export const externalSecret = 77');
    await link(outside, path.join(f.root, 'hard.ts'));
    await f.put('.netrc', 'machine example password hidden');
    await f.put('good.ts', 'export const good = 1');
    const i = await f.open();
    await i.refresh();
    assert.equal((await i.search({ query: 'externalSecret', mode: 'symbol' })).results.length, 0);
    assert.equal(i.status().files, 1);
    assert.equal(i.status().skipped, 1);
    assert.equal(i.status().skipReasons['Unsupported file: hard link (nlink=2)'], 1);
    const reasonSum = (s) => Object.values(s.skipReasons).reduce((n, c) => n + c, 0);
    assert.equal(reasonSum(i.status()), i.status().skipped);
    await unlink(path.join(f.root, 'hard.ts'));
    await f.put('hard.ts', 'export const hard = 3;');
    await i.refresh();
    const after = i.status();
    assert.equal(after.skipped, 0);
    assert.deepEqual(after.skipReasons, {});
    assert.equal(reasonSum(after), after.skipped);
});
test('source budget failure reports usage and limits', async (t) => {
    const f = await repo(t, { APEX_V2_SEMANTIC: '0', APEX_V2_MAX_CHUNKS: '1000000' });
    for (let i = 0; i < 30; i++) {
        const body = Array.from({ length: 10000 }, (_, n) => `export const value${i}_${n} = ${n};`).join('\n');
        await f.put(`big/${String(i).padStart(2, '0')}.ts`, body + '\n');
    }
    const i = await f.open();
    await assert.rejects(
        i.refresh(),
        /Source budget exceeded \(lines \d+\/250000, bytes \d+\/67108864, processed \d+\)/,
    );
});
test('default CPU/no-embedding configuration is ready and searchable', async (t) => {
    const f = await repo(t);
    await f.put('src/alpha.ts', 'export const alpha = 1;');
    const i = await f.open();
    const s = await i.refresh();
    assert.equal(s.embedding, 'disabled');
    assert.equal(s.phase, 'ready');
    assert.ok(s.files >= 1);
    assert.ok((await i.search({ query: 'alpha', mode: 'symbol' })).results.length > 0);
});
test('installer preserves JSONC comments, existing plugins, dry run and exact rollback', async (t) => {
    const dir = await temp(t), file = path.join(dir, 'opencode.jsonc'), plugin = '/opt/example/apex';
    const original = '// config\n{\n  "model": "local/example", // preserve\n  "plugins": [\n    "other-plugin", // keep\n  ],\n}\n';
    await writeFile(file, original, { mode: 0o640 });
    assert.match((await manage({ directory: dir, plugin, dryRun: true })).state, /would-installed/);
    assert.equal(await readFile(file, 'utf8'), original);
    assert.equal((await manage({ directory: dir, plugin })).state, 'installed');
    const after = await readFile(file, 'utf8');
    assert.ok(after.includes('other-plugin'));
    assert.ok(after.includes('// keep'));
    assert.ok(after.includes(plugin));
    assert.equal((await stat(file)).mode & 0o777, 0o640);
    assert.equal((await manage({ directory: dir, plugin })).state, 'already-installed');
    assert.equal((await manage({ directory: dir, plugin, command: 'uninstall' })).state, 'uninstalled');
    assert.equal(await readFile(file, 'utf8'), original);
    assert.throws(() => planInsertion('{"plugins":[],"plugins":[]}', plugin), /Duplicate/);
});
test('installer refuses foreign changes, unmanaged entries, and symlink paths', async (t) => {
    const dir = await temp(t), plugin = '/opt/example/apex', file = path.join(dir, 'opencode.json');
    await writeFile(file, JSON.stringify({ plugins: [plugin] }));
    assert.equal((await manage({ directory: dir, plugin })).state, 'already-present-unmanaged');
    assert.equal((await manage({ directory: dir, plugin, command: 'uninstall' })).state, 'not-owned');
    await writeFile(file, '{}\n');
    await manage({ directory: dir, plugin });
    await writeFile(file, '{"userEdit":true}\n');
    await assert.rejects(manage({ directory: dir, plugin, command: 'uninstall' }), /edited/);
    assert.equal(await readFile(file, 'utf8'), '{"userEdit":true}\n');
    const dir2 = path.join(dir, 'sub');
    await mkdir(dir2);
    await symlink(file, path.join(dir2, 'opencode.json'));
    await assert.rejects(manage({ directory: dir2, plugin }), /Unsafe/);
});
test('installer creates and removes only owned config, recovers interrupted install', async (t) => {
    const dir = await temp(t), plugin = '/opt/example/apex', file = path.join(dir, 'opencode.json');
    await manage({ directory: dir, plugin });
    const after = await readFile(file, 'utf8');
    await unlink(file);
    assert.equal((await manage({ directory: dir, plugin })).state, 'recovered-install');
    assert.equal(await readFile(file, 'utf8'), after);
    assert.equal((await manage({ directory: dir, plugin, command: 'uninstall' })).state, 'uninstalled');
    await assert.rejects(readFile(file), { code: 'ENOENT' });
});
test('installer carries plugin options and restores the exact original config', async (t) => {
    const dir = await temp(t), plugin = '/opt/example/apex', file = path.join(dir, 'opencode.json');
    const entry = { package: plugin, options: { env: { APEX_V2_EMBED_MODEL: 'local-embed', APEX_V2_EMBED_DIM: 8 } } };
    assert.equal((await manage({ directory: dir, plugin: entry })).state, 'installed');
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).plugins[0], entry);
    assert.equal((await manage({ directory: dir, plugin: entry })).state, 'already-installed');
    assert.equal((await manage({ directory: dir, plugin: { package: plugin }, command: 'uninstall' })).state, 'uninstalled');
    await assert.rejects(readFile(file), { code: 'ENOENT' });
});
