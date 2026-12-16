import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../install.mjs', import.meta.url));
const wrapper = fileURLToPath(new URL('../../../scripts/setup-opencode-v2.mjs', import.meta.url));
const plugin = await realpath(path.dirname(installer));

async function temp(t) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'apex-install-scope-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
}

// The installer verifies the host unless dry-run/uninstall; a fake host keeps
// these tests hermetic and independent of the developer's OpenCode version.
async function fakeHost(t) {
    if (process.platform === 'win32')
        t.skip('POSIX shell fake host');
    const bin = await temp(t);
    await writeFile(path.join(bin, 'opencode'), '#!/bin/sh\necho "opencode v2.5.0"\n', { mode: 0o755 });
    return bin;
}

function run(nodeScript, args, { cwd, bin, env }) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [nodeScript, ...args], {
            cwd,
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '', stderr = '';
        child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
        child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
        child.on('error', reject);
        child.on('close', code => code === 0
            ? resolve({ stdout, stderr })
            : reject(new Error(`exit ${code}\n${stdout}\n${stderr}`)));
    });
}

async function setup(t) {
    const root = await temp(t);
    const project = path.join(root, 'project');
    const configDir = path.join(root, 'home', '.config', 'opencode');
    await mkdir(project, { recursive: true });
    await mkdir(configDir, { recursive: true });
    const bin = await fakeHost(t);
    return { root, project, configDir, bin };
}

async function readJson(file) {
    return JSON.parse(await readFile(file, 'utf8'));
}

test('default install targets the user config and leaves the project alone', async (t) => {
    const { project, configDir, bin } = await setup(t);
    await run(installer, ['install'], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });
    assert.deepEqual((await readJson(path.join(configDir, 'opencode.json'))).plugins, [plugin]);
    await assert.rejects(readFile(path.join(project, 'opencode.json')), { code: 'ENOENT' });
});

test('default global install migrates an owned project-local install', async (t) => {
    const { project, configDir, bin } = await setup(t);
    await run(installer, ['install', '--project', project], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });
    assert.deepEqual((await readJson(path.join(project, 'opencode.json'))).plugins, [plugin]);

    await run(installer, ['install'], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });

    assert.deepEqual((await readJson(path.join(configDir, 'opencode.json'))).plugins, [plugin]);
    await assert.rejects(readFile(path.join(project, 'opencode.json')), { code: 'ENOENT' });
    await assert.rejects(readFile(path.join(project, '.apex-v2-install.json')), { code: 'ENOENT' });
});

test('explicit --user adds global without migrating the project entry', async (t) => {
    const { project, configDir, bin } = await setup(t);
    await run(installer, ['install', '--project', project], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });
    await run(installer, ['install', '--user'], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });

    assert.deepEqual((await readJson(path.join(configDir, 'opencode.json'))).plugins, [plugin]);
    assert.deepEqual((await readJson(path.join(project, 'opencode.json'))).plugins, [plugin]);
    assert.ok(await readFile(path.join(project, '.apex-v2-install.json')).then(() => true, () => false));
});

test('--project installs project-local only', async (t) => {
    const { project, configDir, bin } = await setup(t);
    await run(installer, ['install', '--project', project], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });

    assert.deepEqual((await readJson(path.join(project, 'opencode.json'))).plugins, [plugin]);
    await assert.rejects(readFile(path.join(configDir, 'opencode.json')), { code: 'ENOENT' });
});

test('default uninstall removes the global entry and leaves a project entry', async (t) => {
    const { project, configDir, bin } = await setup(t);
    await run(installer, ['install', '--project', project], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });
    await run(installer, ['install', '--user'], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });

    await run(installer, ['uninstall'], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });

    await assert.rejects(readFile(path.join(configDir, 'opencode.json')), { code: 'ENOENT' });
    assert.deepEqual((await readJson(path.join(project, 'opencode.json'))).plugins, [plugin]);
});

test('npm run setup:opencode:v2 defaults to global and migrates a project install', async (t) => {
    const { project, configDir, bin } = await setup(t);
    await run(installer, ['install', '--project', project], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });
    assert.deepEqual((await readJson(path.join(project, 'opencode.json'))).plugins, [plugin]);

    await run(wrapper, [], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });

    assert.deepEqual((await readJson(path.join(configDir, 'opencode.json'))).plugins, [plugin]);
    await assert.rejects(readFile(path.join(project, 'opencode.json')), { code: 'ENOENT' });
    await assert.rejects(readFile(path.join(project, '.apex-v2-install.json')), { code: 'ENOENT' });
});

test('npm run setup:opencode:v2 -- --project installs project-local', async (t) => {
    const { project, configDir, bin } = await setup(t);
    await run(wrapper, ['--project', project], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });

    assert.deepEqual((await readJson(path.join(project, 'opencode.json'))).plugins, [plugin]);
    await assert.rejects(readFile(path.join(configDir, 'opencode.json')), { code: 'ENOENT' });
});

test('default dry-run previews the global target without writing or migrating', async (t) => {
    const { project, configDir, bin } = await setup(t);
    await run(installer, ['install', '--project', project], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });
    await run(installer, ['install', '--dry-run'], { cwd: project, bin, env: { OPENCODE_CONFIG_DIR: configDir } });
    assert.deepEqual((await readJson(path.join(project, 'opencode.json'))).plugins, [plugin]);
    assert.ok(await readFile(path.join(project, '.apex-v2-install.json')).then(() => true, () => false));
    await assert.rejects(readFile(path.join(configDir, 'opencode.json')), { code: 'ENOENT' });
});