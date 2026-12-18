#!/usr/bin/env node
/**
 * Update the global OpenCode V2 Apex installation from this checkout.
 *
 *   npm run update:opencode2
 *
 * Packs opencode/v2, installs it globally with npm, moves the managed
 * OpenCode plugin entry to the global package, preserves the current
 * options/env, and verifies the global binary/config.
 *
 * The install is intentionally local/tarball-based: no publish token is
 * required. Once the package is published, `npm install -g
 * @vantus/apex-opencode-v2@latest` is the equivalent registry update.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, access } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { manage } from '../opencode/v2/install.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const v2 = path.join(repo, 'opencode/v2');
const installCli = path.join(v2, 'install.mjs');
const globalPackage = '@vantus/apex-opencode-v2';
const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
const globalDir = path.join(globalRoot, globalPackage);
const configDir = path.resolve(process.env.OPENCODE_CONFIG_DIR ?? path.join(process.env.HOME ?? '~', '.config/opencode'));
const manifestFile = path.join(configDir, '.apex-v2-install.json');
const DEFAULT_OPTIONS = {
    env: {
        APEX_V2_MAX_LINES: '2000000',
        APEX_V2_MAX_SOURCE_BYTES: '67108864',
        APEX_V2_EXCLUDE: '.next-e2e,.next-diag,test-results,.kilo',
        APEX_V2_SEMANTIC_FILES: '5000',
        APEX_V2_SEMANTIC_BYTES: '67108864',
        APEX_V2_SEMANTIC_EDGES: '200000',
        APEX_V2_SEMANTIC_VISITS: '2000000',
    },
};

const exists = async (f) => { try { await access(f); return true; } catch { return false; } };
const readJson = async (f) => JSON.parse(await readFile(f, 'utf8'));
const run = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
    if (r.status !== 0)
        throw new Error(`${cmd} ${args.join(' ')} failed (${r.status})\n${r.stdout ?? ''}${r.stderr ?? ''}`);
    return r;
};
const parseConfig = (file) => ts.parseConfigFileTextToJson(file, readFileSync(file, 'utf8')).config;
const isApex = (entry) => {
    const spec = typeof entry === 'string' ? entry : entry?.package;
    return typeof spec === 'string' && (spec === path.join(v2) || spec === globalDir || spec === globalPackage || spec.includes('apex-opencode-v2'));
};
const apexEntry = (config) => (config.plugins ?? []).find(isApex);
const specOf = (entry) => (typeof entry === 'string' ? entry : entry?.package);
const optionsOf = (entry) => (typeof entry === 'string' ? undefined : entry?.options);

const main = async () => {
    const manifest = await readFile(manifestFile, 'utf8').then(JSON.parse).catch(() => null);
    const filename = manifest?.filename ?? (await exists(path.join(configDir, 'opencode.jsonc')) ? 'opencode.jsonc' : 'opencode.json');
    const configFile = path.join(configDir, filename);
    const config = exists(configFile) ? parseConfig(configFile) : {};
    const current = apexEntry(config);
    const oldEntry = current ?? (manifest ? { package: manifest.plugin, options: undefined } : undefined);
    const options = optionsOf(oldEntry) ?? DEFAULT_OPTIONS;
    console.log(`current plugin: ${specOf(oldEntry) ?? '(none)'}`);
    console.log(`preserved options: ${JSON.stringify(options)}`);

    if (manifest || current) {
        const un = await manage({ directory: configDir, plugin: oldEntry, command: 'uninstall', filename });
        console.log(`uninstall: ${JSON.stringify(un)}`);
        if (!['uninstalled', 'recovered-uninstall', 'not-installed'].includes(un.state))
            throw new Error('failed to remove the old managed Apex entry');
    }

    const tmp = await mkdtemp(path.join(tmpdir(), 'apex-update-'));
    try {
        const pack = run('npm', ['pack', '--pack-destination', tmp], { cwd: v2 });
        const tarball = path.join(tmp, pack.stdout.trim().split('\n').filter(Boolean).at(-1));
        console.log(`tarball: ${tarball}`);
        run('npm', ['install', '-g', '--force', tarball]);
        const result = await manage({
            directory: configDir,
            plugin: { package: globalDir, options },
            command: 'install',
            filename,
        });
        console.log(`managed install: ${JSON.stringify(result)}`);

        const pkg = JSON.parse(await readFile(path.join(globalDir, 'package.json'), 'utf8'));
        const after = parseConfig(configFile);
        const entry = apexEntry(after);
        console.log(`global: ${globalDir} (version ${pkg.version})`);
        console.log(`config entry: ${JSON.stringify(entry)}`);
        if (!entry || specOf(entry) !== globalDir)
            throw new Error('OpenCode config does not point at the global package');
        if (JSON.stringify(optionsOf(entry)) !== JSON.stringify(options))
            console.warn('warning: options were not preserved exactly');

        const cli = spawnSync(process.execPath, [path.join(globalDir, 'cli.mjs'), 'models'], { encoding: 'utf8' });
        console.log(`global cli: ${cli.status === 0 ? 'ok' : 'failed'}`);
        if (cli.status !== 0)
            throw new Error(`global apex-index models failed\n${cli.stdout ?? ''}${cli.stderr ?? ''}`);
        console.log('update:opencode2 complete');
    }
    finally {
        await rm(tmp, { recursive: true, force: true });
    }
};

main().catch((e) => { console.error(e.message ?? e); process.exitCode = 1; });