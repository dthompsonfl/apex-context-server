import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CACHE_DIR_NAME, defaultCacheDir, pruneWorkspaceCaches } from '../engine/cache.mjs';
import { configFromEnv } from '../engine/inference.mjs';

const name = n => String(n).padStart(64, 'a');
async function workspace(cacheDir, n, { ageDays = 0, lock = null } = {}) {
    const dir = path.join(cacheDir, name(n));
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'index.sqlite'), 'fixture');
    if (lock !== null)
        await writeFile(path.join(dir, 'writer.lock'), lock);
    const when = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
    await utimes(dir, when, when);
    return dir;
}

test('cache pruning keeps the current workspace, live locks and the most recent indexes', async (t) => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'apex-cache-test-'));
    t.after(() => rm(cacheDir, { recursive: true, force: true }));
    const current = await workspace(cacheDir, 0);
    const live = await workspace(cacheDir, 1, { ageDays: 20, lock: JSON.stringify({ pid: process.pid }) });
    const stale = await workspace(cacheDir, 2, { ageDays: 10, lock: JSON.stringify({ pid: 999999 }) });
    const malformed = await workspace(cacheDir, 3, { ageDays: 25, lock: 'not json' });
    const recent = [];
    for (let n = 4; n <= 7; n++)
        recent.push(await workspace(cacheDir, n, { ageDays: n - 3 }));
    const old = await workspace(cacheDir, 8, { ageDays: 90 });
    // Foreign entries must never be touched.
    const foreign = path.join(cacheDir, 'not-an-apex-index');
    await mkdir(foreign);
    const result = await pruneWorkspaceCaches(cacheDir, { current, keep: 4, maxAgeMs: 30 * 24 * 60 * 60 * 1000 });
    const remaining = new Set(await readdir(cacheDir));
    assert.ok(remaining.has(path.basename(current)), 'current workspace must be kept');
    assert.ok(remaining.has(path.basename(live)), 'a live writer lock must be kept');
    assert.ok(remaining.has(path.basename(malformed)), 'an unreadable lock must be kept');
    for (const dir of recent)
        assert.ok(remaining.has(path.basename(dir)), 'recent indexes within the keep count must be kept');
    assert.ok(!remaining.has(path.basename(stale)), 'a stale lock beyond the keep count must be pruned');
    assert.ok(!remaining.has(path.basename(old)), 'an index older than the age cap must be pruned');
    assert.ok(remaining.has('not-an-apex-index'), 'foreign directories must never be pruned');
    assert.ok(result.pruned >= 2);
});

test('cache pruning treats a directory without an index or lock as foreign', async (t) => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'apex-cache-foreign-'));
    t.after(() => rm(cacheDir, { recursive: true, force: true }));
    const empty = path.join(cacheDir, name(9));
    await mkdir(empty);
    const result = await pruneWorkspaceCaches(cacheDir, { keep: 1, maxAgeMs: 1 });
    assert.equal(result.pruned, 0);
    assert.ok((await readdir(cacheDir)).includes(path.basename(empty)));
});

test('cache settings are bounded and the cache root honors XDG_CACHE_HOME', () => {
    assert.equal(configFromEnv({}).cacheKeep, 8);
    assert.equal(configFromEnv({}).cacheMaxAgeDays, 30);
    assert.equal(configFromEnv({ APEX_V2_CACHE_KEEP: '2', APEX_V2_CACHE_MAX_AGE_DAYS: '7' }).cacheKeep, 2);
    assert.throws(() => configFromEnv({ APEX_V2_CACHE_KEEP: '0' }), /Invalid bounded integer/);
    assert.throws(() => configFromEnv({ APEX_V2_CACHE_MAX_AGE_DAYS: '400' }), /Invalid bounded integer/);
    assert.equal(defaultCacheDir({ XDG_CACHE_HOME: '/tmp/xdg' }), path.join('/tmp/xdg', CACHE_DIR_NAME));
    assert.equal(defaultCacheDir({ APEX_V2_CACHE_DIR: '/tmp/custom' }), '/tmp/custom');
});
