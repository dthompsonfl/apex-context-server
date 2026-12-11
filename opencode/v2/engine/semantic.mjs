import { createRequire } from 'node:module';
import path from 'node:path';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { safeRead, contains } from './policy.mjs';
const require = createRequire(import.meta.url);
let ts;
try {
    ts = require('ts-morph').ts;
}
catch {
    try {
        ts = require('typescript');
    }
    catch { }
}
export const semanticVersion = `compiler-${ts?.version ?? 'unavailable'}-1`;
export const isScript = rel => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(rel);
const LIMIT = { files: 1800, bytes: 12 * 1024 * 1024, edges: 60000, visits: 900000 };
const limitFrom = (value) => ({ ...LIMIT, ...(value && typeof value === 'object' ? value : {}) });
/** Compiler-backed, in-memory resolution. No repository code, plugins, node_modules,
 * external configs or arbitrary compiler filesystem access are allowed. */
export async function compileRelationships(root, records, excludes, signal, limits) {
    const LIMIT = limitFrom(limits);
    if (!ts)
        return { state: 'unavailable', reason: 'TypeScript compiler is not installed', edges: [] };
    const scripts = records.filter(r => isScript(r.path));
    if (scripts.length > LIMIT.files || scripts.reduce((s, r) => s + r.bytes, 0) > LIMIT.bytes)
        return { state: 'bounded', reason: 'Compiler corpus exceeds safe semantic budget; syntactic retrieval remains available', edges: [] };
    const texts = new Map(), relative = new Map(), directories = new Set([root]), configs = new Map(), packages = new Map();
    const configRecords = records.filter(r => /(?:^|\/)(?:tsconfig(?:\.[\w-]+)?\.json|jsconfig\.json|package\.json)$/.test(r.path));
    if (configRecords.length > 1500)
        return { state: 'bounded', reason: 'Compiler configuration inventory exceeds safe budget', edges: [] };
    for (const record of [...scripts, ...configRecords]) {
        signal?.throwIfAborted();
        let src;
        try {
            src = await safeRead(root, record.path, excludes, signal);
        }
        catch {
            signal?.throwIfAborted();
            return { state: 'dirty', reason: 'Source changed during compiler snapshot', edges: [] };
        }
        if (src.hash !== record.hash)
            return { state: 'dirty', reason: 'Source changed during compiler snapshot', edges: [] };
        const file = path.join(root, record.path);
        texts.set(file, src.text);
        relative.set(file, record.path);
        for (let dir = path.dirname(file); contains(root, dir); dir = path.dirname(dir)) {
            directories.add(dir);
            if (dir === root)
                break;
        }
        if (!isScript(record.path)) {
            const parsed = ts.parseConfigFileTextToJson(file, src.text);
            if (parsed.error || !parsed.config || typeof parsed.config !== 'object')
                continue;
            if (path.basename(file) === 'package.json') {
                const p = parsed.config;
                if (typeof p.name === 'string') {
                    const prior = packages.get(p.name);
                    packages.set(p.name, prior === undefined ? { dir: path.dirname(file), data: p } : null);
                }
            }
            else
                configs.set(file, parsed.config);
        }
    }
    signal?.throwIfAborted();
    const baseOptions = { allowJs: true, checkJs: false, noLib: true, noEmit: true, skipLibCheck: true, types: [], target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve };
    const cleanName = f => path.resolve(f);
    const configMemo = new Map();
    function optionsFor(file) {
        let dir = path.dirname(file);
        while (contains(root, dir)) {
            const configFile = ['tsconfig.json', 'jsconfig.json', 'tsconfig.app.json', 'tsconfig.build.json'].map(n => path.join(dir, n)).find(n => configs.has(n));
            if (configFile) {
                if (configMemo.has(configFile))
                    return configMemo.get(configFile);
                const chain = new Set();
                function readConfig(name) {
                    if (chain.has(name) || chain.size >= 8)
                        return {};
                    chain.add(name);
                    const data = configs.get(name);
                    if (!data)
                        return {};
                    let inherited = {};
                    if (typeof data.extends === 'string' && data.extends.startsWith('.')) {
                        const f = path.resolve(path.dirname(name), data.extends);
                        const target = configs.has(f) ? f : configs.has(f + '.json') ? f + '.json' : path.join(f, 'tsconfig.json');
                        if (contains(root, target) && configs.has(target))
                            inherited = readConfig(target);
                    }
                    const raw = data.compilerOptions ?? {}, selected = {};
                    if (typeof raw.baseUrl === 'string' && contains(root, path.resolve(path.dirname(name), raw.baseUrl)))
                        selected.baseUrl = path.resolve(path.dirname(name), raw.baseUrl);
                    if (raw.paths && typeof raw.paths === 'object' && !Array.isArray(raw.paths)) {
                        selected.paths = Object.fromEntries(Object.entries(raw.paths).filter(([k, v]) => k.length <= 512 && Array.isArray(v) && v.every(x => typeof x === 'string' && x.length <= 512)));
                        selected.pathsBasePath = selected.baseUrl ?? inherited.baseUrl ?? path.dirname(name);
                    }
                    return { ...inherited, ...selected };
                }
                const options = { ...baseOptions, ...readConfig(configFile) };
                configMemo.set(configFile, options);
                return options;
            }
            if (dir === root)
                break;
            dir = path.dirname(dir);
        }
        return baseOptions;
    }
    const fsHost = { fileExists: f => texts.has(cleanName(f)), readFile: f => texts.get(cleanName(f)), directoryExists: d => directories.has(cleanName(d)), getCurrentDirectory: () => root, realpath: f => cleanName(f), getDirectories: () => [] };
    const asModule = f => { const abs = cleanName(f); if (!texts.has(abs) || !isScript(abs))
        return undefined; return { resolvedFileName: abs, extension: /\.tsx$/.test(abs) ? ts.Extension.Tsx : /\.jsx$/.test(abs) ? ts.Extension.Jsx : /\.mts$/.test(abs) ? ts.Extension.Mts : /\.cts$/.test(abs) ? ts.Extension.Cts : /\.mjs$/.test(abs) ? ts.Extension.Mjs : /\.cjs$/.test(abs) ? ts.Extension.Cjs : /\.js$/.test(abs) ? ts.Extension.Js : ts.Extension.Ts, isExternalLibraryImport: false }; };
    function resolveWorkspace(name) {
        const key = name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0], p = packages.get(key);
        if (!p)
            return undefined;
        const rest = name.slice(key.length).replace(/^\//, '');
        const exp = p.data.exports;
        const item = rest ? exp?.['./' + rest] : typeof exp === 'string' ? exp : exp?.['.'] ?? exp;
        const targets = [typeof item === 'string' ? item : item?.types, item?.import, item?.default, ...(rest ? [rest, 'src/' + rest] : [p.data.types, p.data.module, p.data.main, 'src/index', 'index'])];
        for (const target of targets) {
            if (typeof target !== 'string' || path.isAbsolute(target))
                continue;
            const base = path.resolve(p.dir, target);
            if (!contains(p.dir, base))
                continue;
            for (const suffix of ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js']) {
                const hit = asModule(base + suffix);
                if (hit)
                    return hit;
            }
            if (/\.[cm]?js$/.test(base)) {
                const hit = asModule(base.replace(/\.[cm]?js$/, '.ts'));
                if (hit)
                    return hit;
            }
        }
    }
    const host = { ...fsHost, getSourceFile: (f, version) => { const text = texts.get(cleanName(f)); return text !== undefined && isScript(f) ? ts.createSourceFile(cleanName(f), text, version, true) : undefined; }, getDefaultLibFileName: () => path.join(root, '__apex_no_lib__.d.ts'), writeFile: () => { }, getCanonicalFileName: f => cleanName(f), useCaseSensitiveFileNames: () => true, getNewLine: () => '\n', resolveModuleNames: (names, from) => names.map(name => { const resolved = ts.resolveModuleName(name, from, optionsFor(from), fsHost).resolvedModule; return resolved && asModule(resolved.resolvedFileName) || resolveWorkspace(name); }) };
    const program = ts.createProgram(scripts.map(s => path.join(root, s.path)), baseOptions, host), checker = program.getTypeChecker();
    const edges = [], seen = new Set();
    let visits = 0, bounded = false;
    const line = (sf, pos) => sf.getLineAndCharacterOfPosition(Math.max(0, Math.min(pos, sf.text.length))).line + 1;
    function add(sf, node, symbol, kind) {
        if (!symbol)
            return;
        if (symbol.flags & ts.SymbolFlags.Alias) {
            try {
                symbol = checker.getAliasedSymbol(symbol);
            }
            catch {
                return;
            }
        }
        for (const decl of (symbol.declarations ?? []).slice(0, 8)) {
            const target = decl.getSourceFile(), from = relative.get(sf.fileName), to = relative.get(target.fileName);
            if (!from || !to)
                continue;
            const fromLine = line(sf, node.getStart(sf)), toLine = line(target, decl.getStart(target));
            if (from === to && fromLine === toLine)
                continue;
            const name = symbol.getName().slice(0, 200), key = JSON.stringify([from, fromLine, to, toLine, name, kind]);
            if (seen.has(key))
                continue;
            if (edges.length >= LIMIT.edges) {
                bounded = true;
                return;
            }
            seen.add(key);
            edges.push({ from, fromLine, to, toLine, symbol: name, kind });
        }
    }
    for (const sf of program.getSourceFiles()) {
        signal?.throwIfAborted();
        if (bounded)
            break;
        const stack = [sf];
        while (stack.length && !bounded) {
            const node = stack.pop();
            if (++visits > LIMIT.visits) {
                bounded = true;
                break;
            }
            if (visits % 4096 === 0) {
                signal?.throwIfAborted();
                await yieldLoop();
            }
            if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
                const expr = node.expression;
                const target = ts.isPropertyAccessExpression(expr) ? expr.name : expr;
                add(sf, target, checker.getSymbolAtLocation(target), 'compiler call');
            }
            if (ts.isIdentifier(node) && (!ts.isDeclarationName(node) || ts.isPropertyAccessExpression(node.parent))) {
                add(sf, node, checker.getSymbolAtLocation(node), 'compiler reference');
            }
            ts.forEachChild(node, child => { stack.push(child); });
        }
        await yieldLoop();
    }
    return { state: bounded ? 'partial' : 'ready', reason: bounded ? 'Compiler edge/visit budget reached' : null, edges };
}
