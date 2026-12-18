import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm, realpath, access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ApexIndex } from '../engine/index.mjs';
import { configFromEnv } from '../engine/inference.mjs';
import { sha } from '../engine/policy.mjs';

async function fixture(t) {
    const base = await mkdtemp(path.join(os.tmpdir(), 'apex-cache-link-'));
    t.after(() => rm(base, { recursive: true, force: true }));
    const real = path.join(base, 'real');
    const link = path.join(base, 'link');
    await mkdir(real, { recursive: true, mode: 0o700 });
    await symlink(real, link, 'dir');
    const realRoot = path.join(real, 'repo');
    const root = path.join(link, 'repo');       // symlinked parent, real final component
    const cacheDir = path.join(link, 'cache');  // symlinked parent, real final component
    await mkdir(realRoot, { recursive: true, mode: 0o700 });
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(realRoot, 'alpha.ts'), 'export function alpha() { return 1; }\nexport function beta() { return 2; }\n');
    const open = (overrides = {}) => ApexIndex.open(root, configFromEnv({ APEX_V2_AUTO: '0', ...overrides }), { cacheDir: overrides.cacheDir ?? cacheDir });
    return { base, real, link, realRoot, root, cacheDir, open };
}

test('cache and workspace paths through symlinked parents use canonical paths', async (t) => {
    if (process.platform === 'win32')
        t.skip('symlinked directory parents are POSIX-only in this regression');
    const f = await fixture(t);
    const index = await f.open();
    t.after(() => index.close());
    const status = await index.refresh();
    assert.equal(status.phase, 'ready');
    assert.equal(index.root, f.realRoot, 'workspace is canonicalized');
    assert.equal(index.folder, path.join(f.real, 'cache', sha(f.realRoot)), 'cache folder is canonical');
    assert.equal(await realpath(index.folder), index.folder, 'folder has no symlink components left');
    assert.ok(existsSync(path.join(index.folder, 'index.sqlite')));
    const result = await index.search({ query: 'alpha', mode: 'lexical' });
    assert.equal(result.results[0]?.path, 'alpha.ts');

    // Reopening through the same symlinked paths must find the canonical index,
    // not create a second one or fail the canonicality check.
    await index.close();
    const reopened = await f.open();
    t.after(() => reopened.close());
    const again = await reopened.refresh();
    assert.equal(again.changed, 0);
    assert.equal(reopened.folder, index.folder);
    assert.equal(reopened.root, f.realRoot);

    // A cache directory that does not exist yet must be created through the
    // symlinked parent and still recorded under the canonical path.
    const fresh = path.join(f.link, 'fresh-cache');
    const created = await f.open({ cacheDir: fresh });
    t.after(() => created.close());
    await created.refresh();
    assert.equal(created.folder, path.join(f.real, 'fresh-cache', sha(f.realRoot)));
    assert.equal(await realpath(created.folder), created.folder);
    assert.ok(existsSync(path.join(created.folder, 'index.sqlite')));
});

test('a symlinked cache directory as the final component is rejected', async (t) => {
    if (process.platform === 'win32')
        t.skip('symlinked directory parents are POSIX-only in this regression');
    const f = await fixture(t);
    const finalLink = path.join(f.base, 'cache-link');
    await symlink(f.cacheDir, finalLink, 'dir');
    await assert.rejects(f.open({ cacheDir: finalLink }), /Index directory must be canonical/);
});

test('a symlinked workspace root is canonicalized while a real cache directory is accepted', async (t) => {
    if (process.platform === 'win32')
        t.skip('symlinked directory parents are POSIX-only in this regression');
    const f = await fixture(t);
    const rootLink = path.join(f.base, 'root-link');
    await symlink(f.realRoot, rootLink, 'dir');
    const cacheDir = path.join(f.real, 'cache-direct');
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const index = await ApexIndex.open(rootLink, configFromEnv({ APEX_V2_AUTO: '0' }), { cacheDir });
    t.after(() => index.close());
    await index.refresh();
    assert.equal(index.root, f.realRoot);
    assert.equal(index.folder, path.join(f.real, 'cache-direct', sha(f.realRoot)));
    await access(path.join(index.folder, 'index.sqlite'));
});