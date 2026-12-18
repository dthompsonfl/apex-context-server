#!/usr/bin/env node
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, lstat, realpath, open, rename, unlink, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { sha } from './engine/policy.mjs';
const require = createRequire(import.meta.url);
let ts;
try {
    ts = require('ts-morph').ts;
}
catch {
    ts = require('typescript');
}
const manifestName = '.apex-v2-install.json', lockName = '.apex-v2-install.lock';
const maxBytes = 1024 * 1024;
const supportedHosts = ['2.4.6', '2.5.0', '2.5.1', '2.6.3'];
const own = info => typeof process.getuid !== 'function' || info.uid === process.getuid();
const exists = async (p) => { try {
    return await lstat(p);
}
catch (e) {
    if (e.code === 'ENOENT')
        return null;
    throw e;
} };
async function readSafe(file, { privateFile = false } = {}) {
    const before = await exists(file);
    if (!before)
        return null;
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || !own(before) || before.size > maxBytes || await realpath(file) !== file || privateFile && process.platform !== 'win32' && (before.mode & 0o077))
        throw new Error(`Unsafe managed file: ${file}`);
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const s = await handle.stat();
        if (s.ino !== before.ino || s.dev !== before.dev || s.size !== before.size || s.nlink !== 1)
            throw new Error('Managed file changed during open');
        const bytes = await handle.readFile();
        const after = await handle.stat();
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || bytes.length !== before.size || await realpath(file) !== file)
            throw new Error('Managed file changed during read');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (Buffer.from(text).compare(bytes) !== 0)
            throw new Error('Managed file must be UTF-8 without a byte-order mark');
        return { text, hash: sha(bytes), mode: before.mode & 0o777 };
    }
    finally {
        await handle.close();
    }
}
async function syncDirectory(dir) { if (process.platform === 'win32')
    return; const fd = await open(dir, constants.O_RDONLY); try {
    await fd.sync();
}
finally {
    await fd.close();
} }
async function writeAtomic(file, text, mode, expected) { const dir = path.dirname(file), temp = path.join(dir, `.apex-v2-stage-${randomUUID()}`); const fd = await open(temp, 'wx', mode); try {
    await fd.writeFile(text);
    await fd.chmod(mode);
    await fd.sync();
    await fd.close();
    const current = await readSafe(file);
    if ((current?.hash ?? null) !== expected)
        throw new Error('Managed file changed; refusing to overwrite');
    await rename(temp, file);
    await syncDirectory(dir);
}
finally {
    await fd.close().catch(() => { });
    await unlink(temp).catch(e => { if (e.code !== 'ENOENT')
        throw e; });
} }
export function planInsertion(raw, entry) {
    const plugin = typeof entry === 'string' ? entry : entry?.package;
    if (typeof plugin !== 'string' || !plugin)
        throw new Error('Invalid plugin entry');
    const text = raw ?? '{}\n';
    const parsed = ts.parseConfigFileTextToJson('opencode.jsonc', text);
    const ast = ts.parseJsonText('opencode.jsonc', text);
    if (parsed.error || ast.parseDiagnostics?.length || ast.statements.length !== 1 || !ts.isExpressionStatement(ast.statements[0]) || !ts.isObjectLiteralExpression(ast.statements[0].expression))
        throw new Error('OpenCode config must be a valid JSONC object');
    const object = ast.statements[0].expression, fields = object.properties.filter(p => ts.isPropertyAssignment(p) && p.name?.text === 'plugins');
    if (fields.length > 1)
        throw new Error('Duplicate plugins properties');
    if (fields.length) {
        const array = fields[0].initializer;
        if (!ts.isArrayLiteralExpression(array))
            throw new Error('plugins must be an array');
        const entries = parsed.config.plugins;
        if (!Array.isArray(entries) || entries.some(x => typeof x !== 'string' && !(x && typeof x === 'object' && typeof x.package === 'string')))
            throw new Error('Unsupported plugin entries');
        if (entries.some(x => (typeof x === 'string' ? x : x.package) === plugin))
            return { unmanaged: true };
        const last = array.elements.at(-1), offset = last ? last.end : array.end - 1;
        return { offset, insert: (last ? ',\n    ' : '\n    ') + JSON.stringify(entry) + (last ? '' : '\n  ') };
    }
    const last = object.properties.at(-1), offset = last ? last.end : object.end - 1;
    return { offset, insert: (last ? ',\n  ' : '\n  ') + `"plugins": [${JSON.stringify(entry)}]` + (last ? '' : '\n') };
}
function validateRecord(record, plugin, filename) {
    if (!record || record.version !== 1 || record.plugin !== plugin || record.filename !== filename || typeof record.offset !== 'number' || record.offset < 0 || !Number.isInteger(record.offset) || typeof record.insert !== 'string' || record.insert.length > 8192 || typeof record.afterHash !== 'string' || !/^([a-f0-9]{64})$/.test(record.afterHash) || record.beforeHash !== null && !/^[a-f0-9]{64}$/.test(record.beforeHash))
        throw new Error('Invalid or foreign Apex installation manifest');
}
export async function manage({ directory, plugin, command = 'install', dryRun = false, filename }) {
    if (!['install', 'uninstall'].includes(command))
        throw new Error('Unknown installation command');
    const spec = typeof plugin === 'string' ? plugin : plugin?.package;
    if (typeof spec !== 'string' || !spec)
        throw new Error('Invalid plugin entry');
    directory = path.resolve(directory);
    const dirInfo = await exists(directory);
    if (!dirInfo) {
        if (command === 'uninstall')
            return { state: 'not-installed', directory };
        if (dryRun)
            return { state: 'would-create-directory', directory, plugin: spec };
        await mkdir(directory, { recursive: true, mode: 0o700 });
    }
    const initial = await lstat(directory);
    if (initial.isSymbolicLink())
        throw new Error('Configuration directory must not be a symbolic link');
    directory = await realpath(directory);
    const stat = await lstat(directory);
    if (!stat.isDirectory() || !own(stat))
        throw new Error('Configuration directory must be canonical and owner-controlled');
    const candidates = ['opencode.json', 'opencode.jsonc'];
    const present = [];
    for (const f of candidates)
        if (await exists(path.join(directory, f)))
            present.push(f);
    if (filename && !candidates.includes(filename))
        throw new Error('Invalid config filename');
    const manifestPath = path.join(directory, manifestName);
    const recordFile = await readSafe(manifestPath, { privateFile: true });
    const record = recordFile ? JSON.parse(recordFile.text) : null;
    if (record && filename && filename !== record.filename)
        throw new Error('Requested config differs from owned config');
    if (!filename && !record && present.length > 1)
        throw new Error('Both OpenCode configs exist; specify --config opencode.json or opencode.jsonc');
    filename = filename ?? record?.filename ?? present[0] ?? 'opencode.json';
    if (!candidates.includes(filename))
        throw new Error('Invalid manifest filename');
    const file = path.join(directory, filename);
    if (record) {
        try {
            validateRecord(record, spec, filename);
        }
        catch (error) {
            throw new Error(`${error.message} at ${manifestPath}; remove it and the Apex plugin entry, or run uninstall from the original checkout`);
        }
    }
    const current = await readSafe(file);
    const currentHash = current?.hash ?? null;
    let state, action;
    if (command === 'install') {
        if (record) {
            if (currentHash === record.afterHash)
                return { state: 'already-installed', file, plugin: spec };
            if (currentHash !== record.beforeHash)
                throw new Error('Config was edited after Apex installation; resolve manually without overwriting changes');
            const base = current?.text ?? '{}\n';
            const next = base.slice(0, record.offset) + record.insert + base.slice(record.offset);
            if (sha(next) !== record.afterHash)
                throw new Error('Invalid recovery manifest');
            state = 'recovered-install';
            action = { record, next };
        }
        else {
            const plan = planInsertion(current?.text ?? null, plugin);
            if (plan.unmanaged)
                return { state: 'already-present-unmanaged', file, plugin: spec };
            const base = current?.text ?? '{}\n', next = base.slice(0, plan.offset) + plan.insert + base.slice(plan.offset);
            const verified = ts.parseConfigFileTextToJson(filename, next);
            if (verified.error || !verified.config.plugins.some(x => (typeof x === 'string' ? x : x?.package) === spec))
                throw new Error('Resulting configuration is invalid');
            state = 'installed';
            action = { record: { version: 1, filename, plugin: spec, beforeHash: currentHash, afterHash: sha(next), offset: plan.offset, insert: plan.insert }, next };
        }
    }
    else {
        if (!record)
            return { state: 'not-owned', file, plugin: spec };
        if (currentHash === record.beforeHash)
            state = 'recovered-uninstall';
        else if (currentHash !== record.afterHash)
            throw new Error('Config was edited after Apex installation; remove only the Apex entry manually and retain other edits. Manifest retained.');
        else {
            const next = current.text.slice(0, record.offset) + current.text.slice(record.offset + record.insert.length);
            if (current.text.slice(record.offset, record.offset + record.insert.length) !== record.insert || record.beforeHash !== null && sha(next) !== record.beforeHash)
                throw new Error('Invalid uninstall evidence');
            state = 'uninstalled';
            action = { next };
        }
    }
    if (dryRun)
        return { state: `would-${state}`, file, plugin };
    const lock = path.join(directory, lockName);
    let fd;
    try {
        fd = await open(lock, 'wx', 0o600);
    }
    catch (e) {
        if (e.code === 'EEXIST')
            throw new Error('Apex install lock exists. Confirm no installer is active before removing only the lock.');
        throw e;
    }
    try {
        await fd.writeFile(JSON.stringify({ pid: process.pid }));
        await fd.sync();
        const freshManifest = await readSafe(manifestPath, { privateFile: true }), fresh = await readSafe(file);
        if ((freshManifest?.hash ?? null) !== (recordFile?.hash ?? null) || (fresh?.hash ?? null) !== currentHash)
            throw new Error('Configuration or ownership changed; retry');
        if (command === 'install') {
            if (!record)
                await writeAtomic(manifestPath, JSON.stringify(action.record) + '\n', 0o600, null);
            await writeAtomic(file, action.next, current?.mode ?? 0o600, currentHash);
        }
        else {
            if (action) {
                if (record.beforeHash === null) {
                    if ((await readSafe(file))?.hash !== currentHash)
                        throw new Error('Configuration changed');
                    await unlink(file);
                    await syncDirectory(directory);
                }
                else
                    await writeAtomic(file, action.next, current.mode, currentHash);
            }
            await unlink(manifestPath);
            await syncDirectory(directory);
        }
        return { state, file, plugin };
    }
    finally {
        await fd.close();
        await unlink(lock).catch(() => { });
    }
}
async function main() {
    const argv = process.argv.slice(2), command = argv.shift() ?? 'install';
    let directory = process.cwd(), filename, dryRun = false, unverified = false;
    let scopeExplicit = false, scope = 'project', pluginOptions;
    const userConfigDirectory = () => path.resolve(process.env.OPENCODE_CONFIG_DIR ?? path.join(os.homedir(), '.config', 'opencode'));
    while (argv.length) {
        const arg = argv.shift();
        if (arg === '--dry-run')
            dryRun = true;
        else if (arg === '--allow-unverified-host')
            unverified = true;
        else if (arg === '--options') {
            const value = argv.shift();
            if (!value)
                throw new Error('--options requires a JSON object');
            pluginOptions = JSON.parse(value);
            if (!pluginOptions || typeof pluginOptions !== 'object' || Array.isArray(pluginOptions))
                throw new Error('--options must be a JSON object');
        }
        else if (arg === '--project') {
            if (scopeExplicit)
                throw new Error('Choose only one scope');
            scopeExplicit = true;
            scope = 'project';
            const v = argv.shift();
            if (!v)
                throw new Error('--project requires a path');
            directory = v;
        }
        else if (arg === '--user') {
            if (scopeExplicit)
                throw new Error('Choose only one scope');
            scopeExplicit = true;
            scope = 'user';
            directory = userConfigDirectory();
        }
        else if (arg === '--config') {
            filename = argv.shift();
            if (!filename)
                throw new Error('--config requires a filename');
        }
        else
            throw new Error(`Unknown option ${arg}`);
    }
    // Global is the default: the plugin should be available to every OpenCode
    // workspace, not only the directory that happens to contain the checkout.
    if (!scopeExplicit) {
        scope = 'user';
        directory = userConfigDirectory();
    }
    if (command === 'install' && !dryRun) {
        const rawVersion = execFileSync('opencode', ['--version'], { encoding: 'utf8', timeout: 10000 }).trim();
        const version = rawVersion.replace(/^opencode\s+/i, '').replace(/^v/i, '');
        if (!supportedHosts.includes(version) && !unverified)
            throw new Error(`OpenCode ${rawVersion} is not a verified target (${supportedHosts.join(' or ')}). Validate the host first or explicitly use --allow-unverified-host.`);
    }
    const plugin = await realpath(fileURLToPath(new URL('.', import.meta.url)));
    const entry = pluginOptions === undefined ? plugin : { package: plugin, options: pluginOptions };
    const result = await manage({ directory, plugin: entry, command, dryRun, filename });
    console.log(JSON.stringify(result, null, 2));
    // The default global install migrates an owned project-local entry instead
    // of registering the plugin twice. An explicit --user is additive and leaves
    // the project entry alone; --project never touches the global config.
    if (command === 'install' && !dryRun && scope === 'user' && !scopeExplicit) {
        const projectDirectory = path.resolve(process.cwd());
        if (projectDirectory !== directory) {
            const recordFile = await readSafe(path.join(projectDirectory, manifestName), { privateFile: true }).catch(() => null);
            let owned = false;
            if (recordFile) {
                try {
                    const record = JSON.parse(recordFile.text);
                    owned = record.version === 1 && record.plugin === plugin && ['opencode.json', 'opencode.jsonc'].includes(record.filename);
                }
                catch {
                    owned = false;
                }
            }
            if (owned) {
                try {
                    const removed = await manage({ directory: projectDirectory, plugin: entry, command: 'uninstall' });
                    if (removed.state === 'uninstalled' || removed.state === 'recovered-uninstall')
                        console.log(`Removed project-local Apex entry from ${projectDirectory} (migrated to global).`);
                    else
                        console.warn(`Project-local Apex install in ${projectDirectory} was not removed (${removed.state}).`);
                }
                catch (error) {
                    console.warn(`Could not remove the project-local Apex entry: ${error.message}`);
                }
            }
        }
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch(e => { console.error(String(e.message ?? e)); process.exitCode = 1; });
}
