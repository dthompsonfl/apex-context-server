import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, unlink, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { ApexIndex } from '../engine/index.mjs';
import { configFromEnv } from '../engine/inference.mjs';

async function fixture(t) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'apex-v2-reindex-'));
    const root = path.join(dir, 'repo'), cacheDir = path.join(dir, 'cache');
    await mkdir(root);
    execFileSync('git', ['init', '-q', root]);
    const handles = [];
    t.after(async () => { for (const h of handles)
        await h.close(); await rm(dir, { recursive: true, force: true }); });
    const put = async (rel, content) => {
        const file = path.join(root, rel);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content);
    };
    const open = async () => {
        const i = await ApexIndex.open(root, configFromEnv({ APEX_V2_AUTO: '0' }), { cacheDir });
        handles.push(i);
        return i;
    };
    return { dir, root, cacheDir, put, open };
}

test('reclassify reprocesses only changed/invalid structures and preserves untouched files', async t => {
    const f = await fixture(t);
    await f.put('src/a.ts', 'export const a = 1;\n');
    await f.put('src/b.ts', 'export const b = 2;\n');
    const i = await f.open();
    let s = await i.refresh();
    assert.equal(s.files, 2);
    assert.equal(s.phase, 'ready');

    // Force a classification-only mismatch on an otherwise unchanged file.
    i.db.prepare("UPDATE fileSignatures SET signature='stale' WHERE path='src/a.ts'").run();
    s = await i.control('reclassify');
    assert.equal(s.reclassified, 1);
    assert.equal(s.unchanged, 1);
    assert.equal(s.files, 2);
    assert.notEqual(i.db.prepare("SELECT signature FROM fileSignatures WHERE path='src/a.ts'").get().signature, 'stale');

    s = await i.control('reclassify');
    assert.equal(s.reclassified, 0);
    assert.equal(s.unchanged, 2);

    await f.put('src/b.ts', 'export const b = 3;\n');
    s = await i.control('reclassify');
    assert.equal(s.reclassified, 1);
    assert.equal(s.unchanged, 1);
    const updated = await i.search({ query: 'b = 3', mode: 'literal' });
    assert.ok(updated.results.some(x => x.path === 'src/b.ts'), JSON.stringify(updated.results));

    await unlink(path.join(f.root, 'src/a.ts'));
    s = await i.control('reclassify');
    assert.equal(s.deleted, 1);
    const gone = await i.search({ query: 'export const a', mode: 'literal' });
    assert.ok(!gone.results.some(x => x.path === 'src/a.ts'));
});

test('reindex rebuilds derived indexes, records lastFullAt and drops stale chunks', async t => {
    const f = await fixture(t);
    await f.put('src/a.ts', 'export const a = 1;\n');
    await f.put('src/b.ts', 'export const b = 2;\n');
    const i = await f.open();
    let s = await i.refresh();
    assert.equal(s.files, 2);

    await f.put('src/a.ts', 'export const a = 10;\n');
    s = await i.control('reindex');
    assert.equal(s.refreshKind, 'reindex');
    assert.ok(s.lastFullAt);
    assert.equal(s.files, 2);
    assert.equal(s.semantic, 'ready');
    const updated = await i.search({ query: 'a = 10', mode: 'literal' });
    assert.ok(updated.results.some(x => x.path === 'src/a.ts'), JSON.stringify(updated.results));
    const stale = await i.search({ query: 'export const a = 1;', mode: 'literal' });
    assert.ok(!stale.results.some(x => x.path === 'src/a.ts'));
});

test('CLI models reports lexical-only and exits 0 without inference', t => {
    const env = { ...process.env };
    for (const key of Object.keys(env))
        if (key.startsWith('APEX_V2_'))
            delete env[key];
    const repo = path.resolve(import.meta.dirname, '../..');
    const cli = path.resolve(import.meta.dirname, '..', 'cli.mjs');
    const out = execFileSync(process.execPath, [cli, 'models'], { cwd: repo, env, encoding: 'utf8' });
    const r = JSON.parse(out);
    assert.equal(r.configured, false);
    assert.equal(r.ready, true);
    assert.equal(r.mode, 'lexical');
    assert.deepEqual(r.commands, []);
});