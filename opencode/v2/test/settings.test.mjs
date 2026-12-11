import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { WorkerClient } from '../client.mjs';
import { ALLOWED_SETTINGS, configFromOverrides, envWithOverrides, publicSettings, sanitizeOverrides } from '../engine/settings.mjs';
import { configFromEnv } from '../engine/inference.mjs';
async function waitFor(fn, timeout = 10000) { const end = Date.now() + timeout; while (Date.now() < end) {
    if (fn())
        return;
    await sleep(25);
} throw new Error('Worker did not reach expected state'); }
test('settings validation rejects unknown keys, non-scalars and out-of-range values', () => {
    assert.deepEqual(sanitizeOverrides({ APEX_V2_POLL_MS: 5000, APEX_V2_SEMANTIC: false }), { APEX_V2_POLL_MS: '5000', APEX_V2_SEMANTIC: 'false' });
    assert.throws(() => sanitizeOverrides({ APEX_V2_UNKNOWN: '1' }), /Unknown Apex setting/);
    assert.throws(() => sanitizeOverrides({ APEX_V2_AUTO: { nested: true } }), /must be a string, number or boolean/);
    assert.throws(() => sanitizeOverrides({ APEX_V2_EXCLUDE: 'x'.repeat(2049) }), /at most 2048/);
    assert.throws(() => sanitizeOverrides([['APEX_V2_AUTO', '1']]), /must be an object/);
    assert.throws(() => configFromOverrides({}, { APEX_V2_POLL_MS: '10' }), /Invalid Apex setting/);
    assert.throws(() => configFromOverrides({}, { APEX_V2_EMBED_URL: 'http://example.com/api/embed', APEX_V2_EMBED_MODEL: 'm', APEX_V2_EMBED_REVISION: 'r', APEX_V2_EMBED_DIM: '4' }), /Invalid Apex setting/);
    assert.ok(ALLOWED_SETTINGS.has('APEX_V2_RERANK_URL'));
});
test('overrides layer over the base environment without mutating it and can be cleared', () => {
    const base = { APEX_V2_POLL_MS: '15000', APEX_V2_AUTO: '0' };
    const env = envWithOverrides(base, { APEX_V2_POLL_MS: 4000, APEX_V2_EXCLUDE: 'vendor' });
    assert.equal(env.APEX_V2_POLL_MS, '4000');
    assert.equal(env.APEX_V2_EXCLUDE, 'vendor');
    assert.equal(base.APEX_V2_POLL_MS, '15000', 'base environment must not be mutated');
    const cleared = envWithOverrides(base, { APEX_V2_POLL_MS: '' });
    assert.equal(cleared.APEX_V2_POLL_MS, undefined, 'a blank field falls back to the engine default');
    assert.equal(configFromOverrides(base, { APEX_V2_POLL_MS: '' }).pollMs, 15000);
    const cfg = configFromOverrides(base, { APEX_V2_POLL_MS: 4000 });
    assert.equal(cfg.pollMs, 4000);
    const snapshot = publicSettings(cfg);
    assert.equal(snapshot.pollMs, 4000);
    assert.equal(snapshot.dense, false);
    assert.doesNotMatch(JSON.stringify(snapshot), /api[_-]?key|token|secret/i);
});
test('real worker applies, persists across requests and resets runtime settings', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'apex-settings-test-')), root = path.join(dir, 'repo'), home = path.join(dir, 'home');
    await mkdir(root);
    await mkdir(home);
    execFileSync('git', ['init', '-q', root]);
    await writeFile(path.join(root, 'example.ts'), 'export function settingsLookup() { return 1; }');
    await writeFile(path.join(root, 'vendor.ts'), 'export function vendorOnly() { return 2; }');
    const env = { ...process.env, HOME: home, USERPROFILE: home, APEX_V2_AUTO: '0', APEX_V2_EMBED_MODEL: '', APEX_V2_SEMANTIC: '1' };
    const client = new WorkerClient(root, { node: process.execPath, env, onStatus: () => { } });
    t.after(async () => { await client.close(); await rm(dir, { recursive: true, force: true }); });
    await waitFor(() => ['ready', 'partial', 'degraded', 'unavailable'].includes(client.status.phase));
    assert.equal(client.status.phase, 'ready', client.status.error ?? '');
    assert.equal(client.status.settings.pollMs, 15000);
    const applied = await client.call('settings', { patch: { APEX_V2_POLL_MS: 4000, APEX_V2_EXCLUDE: 'vendor.ts', APEX_V2_SEMANTIC: '0' } });
    assert.equal(applied.settings.pollMs, 4000);
    assert.deepEqual(applied.settings.excludes, ['vendor.ts']);
    assert.equal(applied.settings.semantic, false);
    await waitFor(() => client.status.phase === 'ready');
    assert.equal((await client.call('search', { query: 'vendorOnly', mode: 'symbol' })).results.length, 0, 'excluded file must be purged');
    assert.equal((await client.call('search', { query: 'settingsLookup', mode: 'symbol' })).results[0].path, 'example.ts');
    // The next request sees the persisted engine configuration, not just the reply.
    assert.equal(client.status.settings.pollMs, 4000);
    const reset = await client.call('settings', { reset: true });
    assert.equal(reset.settings.pollMs, 15000);
    assert.deepEqual(reset.settings.excludes, []);
    await waitFor(() => client.status.phase === 'ready');
    assert.equal((await client.call('search', { query: 'vendorOnly', mode: 'symbol' })).results.length, 1, 'clearing the exclusion reindexes the file');
    await assert.rejects(client.call('settings', { patch: { APEX_V2_NOPE: '1' } }), /Unknown Apex setting/);
});
