import { createRequire } from 'node:module';
import path from 'node:path';
import { parseStructure, prepareLanguages } from './tree-sitter.mjs';
export { prepareLanguages };
const require = createRequire(import.meta.url);
let ts;
try {
    ts = require('ts-morph').ts;
}
catch {
    try {
        ts = require('typescript');
    }
    catch { /* explicit fallback */ }
}
export const parserVersion = ts ? `typescript-${ts.version}-apex-6` : 'text-fallback-apex-6';
export const tokens = value => (String(value).match(/[\p{L}\p{N}_$]+/gu) ?? []).flatMap(w => [...new Set([w, ...w.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').split(/[_$\s]+/)].filter(Boolean).map(v => v.toLowerCase().slice(0, 100)))]);
export function queryTerms(value) { return [...new Set(tokens(value))].filter(t => !['the', 'a', 'an', 'to', 'in', 'of', 'is', 'for', 'and', 'how', 'where', 'what', 'find', 'does', 'which', 'this', 'that'].includes(t)).slice(0, 32); }
const js = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const sfc = /\.(?:vue|svelte|astro)$/i;
const MAX_SYMBOLS = 10000, MAX_NODES = 250000;
function scriptRegions(rel, text) {
    if (js.test(rel))
        return [{ name: rel, text, offset: 0 }];
    if (!sfc.test(rel))
        return [];
    // Deliberately narrow, source-position-preserving extraction. Not a template parser.
    const out = [];
    let match;
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
    while ((match = re.exec(text)) && out.length < 32) {
        const prefix = match[0].indexOf('>') + 1;
        const offset = match.index + prefix;
        const ext = /\blang\s*=\s*["']tsx["']/i.test(match[1]) ? 'tsx' : /\blang\s*=\s*["'](?:js|jsx)["']/i.test(match[1]) ? 'jsx' : 'ts';
        out.push({ name: rel + '.' + ext, text: match[2], offset });
    }
    if (rel.endsWith('.astro')) {
        const front = text.match(/^---[ \t]*\n([\s\S]*?)\n---(?:\n|$)/);
        if (front)
            out.unshift({ name: rel + '.ts', text: front[1], offset: front[0].indexOf('\n') + 1 });
    }
    return out;
}
export function parse(rel, text) {
    const lines = text.split('\n'), symbols = [], imports = [], boundaries = new Set([1, lines.length + 1]);
    const regions = ts ? scriptRegions(rel, text) : [];
    let parser = regions.length ? (js.test(rel) ? 'typescript-syntax' : 'embedded-script-syntax') : 'text-fallback';
    let parseErrors = 0, visited = 0, limited = false;
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++)
        if (text[i] === '\n')
            lineStarts.push(i + 1);
    const lineOf = position => { let lo = 0, hi = lineStarts.length; while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (lineStarts[mid] <= position)
            lo = mid;
        else
            hi = mid;
    } return lo + 1; };
    function addSymbol(name, qualified, kind, start, end, depth) { if (symbols.length >= MAX_SYMBOLS) {
        limited = true;
        return;
    } symbols.push({ name, qualified, kind, start, end, depth }); }
    for (const region of regions) {
        const source = ts.createSourceFile(region.name, region.text, ts.ScriptTarget.Latest, true);
        parseErrors += source.parseDiagnostics?.length ?? 0;
        const line = position => lineOf(region.offset + Math.min(position, region.text.length));
        const supported = n => ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isEnumDeclaration(n) || ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n);
        const nameOf = n => n.name && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name) || ts.isPrivateIdentifier(n.name)) ? n.name.text : null;
        const addImport = n => { if (n && ts.isStringLiteralLike(n) && imports.length < MAX_SYMBOLS)
            imports.push(n.text); };
        function visit(node, parent = '', depth = 0) {
            if (depth > 200 || ++visited > MAX_NODES) {
                limited = true;
                return;
            }
            let current = parent;
            if (supported(node)) {
                const name = nameOf(node);
                if (name) {
                    current = parent ? `${parent}.${name}` : name;
                    const start = line(node.getStart(source)), end = line(Math.max(node.getStart(source), node.end - 1));
                    addSymbol(name, current, ts.SyntaxKind[node.kind], start, end, depth);
                    if (!parent || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
                        boundaries.add(start);
                        boundaries.add(end + 1);
                    }
                }
            }
            if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
                addImport(node.moduleSpecifier);
            if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')))
                addImport(node.arguments[0]);
            ts.forEachChild(node, child => { if (!limited)
                visit(child, current, depth + 1); });
        }
        visit(source);
        if (limited)
            break;
    }
    // These adapters identify declaration headings, not language semantics. Keep the provenance explicit.
    if (!regions.length) {
        const structural = parseStructure(rel, text);
        if (structural) {
            parser = structural.parser;
            if (structural.limited)
                limited = true;
            for (const boundary of structural.boundaries)
                boundaries.add(boundary);
            for (const symbol of structural.symbols)
                addSymbol(symbol.name, symbol.qualified, symbol.kind, symbol.start, symbol.end, symbol.depth);
        }
        else {
        if (/\.(?:md|mdx|markdown)$/i.test(rel)) {
            // Keep documentation chunks aligned with sections, ignoring headings
            // that only appear inside fenced code blocks.
            let fence = null;
            for (let i = 0; i < lines.length; i++) {
                const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[i]);
                if (marker) {
                    if (!fence)
                        fence = marker[1][0];
                    else if (marker[1][0] === fence)
                        fence = null;
                    continue;
                }
                if (!fence && /^\s{0,3}#{1,6}\s+\S/.test(lines[i]))
                    boundaries.add(i + 1);
            }
            parser = 'markdown-section';
        }
        let patterns = [];
        if (rel.endsWith('.prisma'))
            patterns = [/^\s*(model|enum|type|view)\s+([\w]+)\s*\{/];
        else if (rel.endsWith('.py'))
            patterns = [/^\s*(class|(?:async\s+)?def)\s+([\w]+)\s*[:(]/];
        else if (/\.(?:graphql|gql)$/.test(rel))
            patterns = [/^\s*(type|input|interface|enum|union|scalar|query|mutation|subscription)\s+(\w+)/];
        else if (rel.endsWith('.sql'))
            patterns = [/^\s*create\s+(?:or\s+replace\s+)?(table|view|function|procedure|index)\s+(?:if\s+not\s+exists\s+)?([\w.]+)/i];
        else if (rel.endsWith('.rs'))
            patterns = [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|mod|type)\s+(\w+)/];
        else if (rel.endsWith('.go'))
            patterns = [/^\s*(func|type)\s+(?:\([^)]*\)\s*)?(\w+)/];
        const starts = [];
        if (patterns.length) {
            for (let i = 0; i < lines.length; i++) {
                const m = patterns.map(p => p.exec(lines[i])).find(Boolean);
                if (m) {
                    starts.push({ name: m[2], kind: m[1], start: i + 1 });
                    if (starts.length >= MAX_SYMBOLS) {
                        limited = true;
                        break;
                    }
                }
            }
            if (starts.length) {
                parser = 'declaration-heuristic';
                for (let i = 0; i < starts.length; i++) {
                    const v = starts[i];
                    const end = (starts[i + 1]?.start ?? lines.length + 1) - 1;
                    addSymbol(v.name, v.name, v.kind, v.start, end, 0);
                    boundaries.add(v.start);
                    boundaries.add(end + 1);
                }
            }
        }
        }
    }
    if (limited)
        parseErrors++;
    const chunks = [];
    const points = [...boundaries].filter(n => n >= 1 && n <= lines.length + 1).sort((a, b) => a - b);
    // Sweep active declarations rather than re-filtering all symbols for every chunk.
    const ordered = [...symbols].sort((a, b) => a.start - b.start || b.end - a.end);
    let next = 0, active = [];
    function ownerAt(start) { while (next < ordered.length && ordered[next].start <= start)
        active.push(ordered[next++]); active = active.filter(s => s.end >= start); let owner = null; for (const s of active)
        if (!owner || s.end - s.start < owner.end - owner.start || s.end - s.start === owner.end - owner.start && s.depth > owner.depth)
            owner = s; return owner; }
    for (let i = 0; i < points.length - 1; i++) {
        let start = points[i], stop = points[i + 1] - 1;
        while (start <= stop) {
            let end = start, chars = 0;
            while (end <= stop && end < start + 70) {
                const size = lines[end - 1].length + 1;
                if (end > start && chars + size > 6000)
                    break;
                chars += size;
                end++;
            }
            end--;
            const owner = ownerAt(start), raw = lines.slice(start - 1, end).join('\n');
            if (raw.trim())
                chunks.push({ start, end, symbol: owner?.qualified ?? '', kind: owner?.kind ?? 'file', code: raw.slice(0, 6000), truncated: raw.length > 6000 });
            start = end + 1;
        }
    }
    return { parser, parseErrors, symbols: symbols.map(({ depth, ...s }) => s), chunks, imports: [...new Set(imports)].filter(s => s.length <= 512) };
}
export function importBase(rel, spec) { if (!/^\.\.?\//.test(spec))
    return null; const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)); return base === '..' || base.startsWith('../') || path.posix.isAbsolute(base) ? null : base; }
