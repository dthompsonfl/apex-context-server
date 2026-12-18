import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, symlink, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { manage } from '../install.mjs';

test('installer canonicalizes parent path symlinks but rejects a final symlink', async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'apex-install-paths-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const real = path.join(root, 'real');
    const parentLink = path.join(root, 'parent-link');
    await mkdir(real);
    try {
        await symlink(real, parentLink);
    }
    catch (error) {
        if (['EPERM', 'EACCES', 'ENOSYS', 'EINVAL'].includes(error.code))
            t.skip('symlinks unavailable on this platform');
        throw error;
    }
    const config = path.join(parentLink, 'config');
    const canonicalConfig = path.join(real, 'config');
    await mkdir(config);
    const plugin = path.join(real, 'plugin');
    const result = await manage({ directory: config, plugin, command: 'install' });
    assert.equal(result.state, 'installed');
    assert.ok(result.file.startsWith(canonicalConfig + path.sep), result.file);
    assert.ok((await readFile(path.join(canonicalConfig, 'opencode.json'), 'utf8')).includes(plugin));

    const finalLink = path.join(root, 'final-link');
    await symlink(real, finalLink);
    await assert.rejects(manage({ directory: finalLink, plugin, command: 'install' }), /symbolic link/);
});