// Optional tree-sitter structure layer. The TypeScript compiler remains the
// semantic authority for JS/TS; this adds declaration boundaries for other
// languages and always falls back to the existing heuristics when a grammar or
// the optional runtime is unavailable.
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const MAX_SYMBOLS = 10000, MAX_NODES = 250000;

// Grammar names match the files shipped by tree-sitter-wasms.
const LANGUAGES = {
    '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
    '.py': 'python', '.rs': 'rust', '.go': 'go', '.c': 'c', '.h': 'c',
    '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp',
    '.cs': 'c_sharp', '.rb': 'ruby', '.java': 'java', '.php': 'php',
    '.swift': 'swift', '.kt': 'kotlin', '.kts': 'kotlin', '.css': 'css',
    '.html': 'html', '.htm': 'html', '.ml': 'ocaml', '.mli': 'ocaml',
    '.scala': 'scala', '.sol': 'solidity', '.toml': 'toml', '.vue': 'vue',
    '.tla': 'tlaplus', '.rdl': 'systemrdl',
    '.lua': 'lua', '.zig': 'zig', '.el': 'elisp', '.ex': 'elixir', '.exs': 'elixir',
    '.ejs': 'embedded_template', '.erb': 'embedded_template', '.sh': 'bash',
    '.bash': 'bash', '.json': 'json', '.yaml': 'yaml', '.yml': 'yaml',
};

// Declaration-shaped nodes across the supported grammars. The name is taken
// from the node's `name` field, or from a nested declarator/identifier.
const DECLARATIONS = new Set([
    'function_declaration', 'function_definition', 'function_item', 'function', 'function_expression',
    'generator_function_declaration', 'method_declaration', 'method_definition', 'method',
    'constructor_declaration', 'class_declaration', 'class_definition', 'class', 'class_specifier',
    'struct_item', 'struct_declaration', 'struct_specifier', 'union_specifier', 'enum_item',
    'enum_declaration', 'enum_specifier', 'trait_item', 'trait_declaration', 'interface_declaration',
    'interface_definition', 'impl_item', 'type_item', 'type_spec', 'type_alias_declaration', 'type_declaration',
    'type_definition', 'mod_item', 'module', 'module_declaration', 'namespace_definition',
    'namespace_declaration', 'object_declaration', 'record_declaration', 'protocol_declaration',
    'extension_declaration', 'property_declaration', 'field_declaration', 'getter', 'setter',
    'operator_definition', 'def_eq', 'component_inst', 'description',
    'const_declaration', 'var_declaration', 'lexical_declaration', 'macro_definition', 'typedef',
    'template_declaration', 'heading', 'section',
]);

// SystemRDL component types. Definitions with a body are recursed into; bare
// instances are still indexed so a name search finds the instantiation.
const RDL_COMPONENT_TYPES = new Set(['reg', 'field', 'mem', 'regfile', 'addrmap', 'signal']);
const RDL_RECURSIVE_TYPES = new Set(['reg', 'field', 'mem', 'regfile', 'addrmap']);
const RDL_DECLARATION_KEYWORDS = new Set([
    ...RDL_COMPONENT_TYPES, 'parameter', 'property', 'constraint', 'enum', 'struct', 'interface',
]);

let runtimePromise = null;
const parsers = new Map();
const unavailable = new Set();

async function runtime() {
    if (runtimePromise)
        return runtimePromise;
    runtimePromise = (async () => {
        const { Parser, Language } = await import('web-tree-sitter');
        const wasmDir = path.join(path.dirname(require.resolve('tree-sitter-wasms/package.json')), 'out');
        await Parser.init({ locateFile: () => require.resolve('web-tree-sitter/tree-sitter.wasm') });
        return { Parser, Language, wasmDir };
    })().catch(error => {
        runtimePromise = null;
        throw error;
    });
    return runtimePromise;
}

/**
 * Load grammars for the extensions present in `paths`. Safe to call on every
 * refresh: loaded parsers are cached, and any failure leaves that extension on
 * the existing fallback parser.
 */
export async function prepareLanguages(paths, signal) {
    const extensions = new Set(paths.map(file => path.extname(file).toLowerCase()).filter(ext => LANGUAGES[ext]));
    if (!extensions.size)
        return { loaded: 0, failed: [] };
    let host;
    try {
        host = await runtime();
    }
    catch {
        return { loaded: 0, failed: [...extensions] };
    }
    const failed = [];
    for (const ext of extensions) {
        signal?.throwIfAborted();
        if (parsers.has(ext) || unavailable.has(ext))
            continue;
        const languageName = LANGUAGES[ext];
        const wasmPath = path.join(host.wasmDir, `tree-sitter-${languageName}.wasm`);
        if (!existsSync(wasmPath)) {
            unavailable.add(ext);
            failed.push(ext);
            continue;
        }
        try {
            const language = await host.Language.load(wasmPath);
            const parser = new host.Parser();
            parser.setLanguage(language);
            parsers.set(ext, { parser, languageName });
        }
        catch {
            unavailable.add(ext);
            failed.push(ext);
        }
    }
    return { loaded: parsers.size, failed };
}

export function treeSitterAvailable(rel) {
    return parsers.has(path.extname(rel).toLowerCase());
}

function identifierIn(node, depth = 0) {
    if (!node || depth > 6)
        return null;
    const named = node.childForFieldName?.('name');
    if (named?.text)
        return named.text;
    const declarator = node.childForFieldName?.('declarator');
    if (declarator) {
        const found = identifierIn(declarator, depth + 1);
        if (found)
            return found;
    }
    for (let i = 0; i < (node.namedChildCount ?? 0); i++) {
        const child = node.namedChild(i), type = child?.type ?? '';
        if (type === 'identifier' || type === 'id' || type.endsWith('_identifier') || type === 'field_identifier' || type === 'property_identifier')
            return child.text;
        if (['declarator', 'name', 'function_declarator', 'pointer_declarator'].includes(type)) {
            const found = identifierIn(child, depth + 1);
            if (found)
                return found;
        }
    }
    return null;
}

function addSymbol(symbols, seen, name, qualified, kind, start, end, depth) {
    if (!name)
        return;
    const key = `${qualified}\0${start}\0${end}\0${kind}`;
    if (seen.has(key))
        return;
    seen.add(key);
    symbols.push({ name, qualified, kind, start, end, depth });
}

/**
 * TLA+ extraction. The generic declaration set would only record the first
 * identifier of `CONSTANTS N, c` / `VARIABLES x, y`, and it misses MODULE-like
 * INSTANCE definitions. This walker expands multi-identifier declarations and
 * keeps qualified names from the enclosing MODULE/operator scope.
 */
function extractTla(parser, text) {
    let tree;
    try {
        tree = parser.parse(text);
    }
    catch {
        return null;
    }
    if (!tree)
        return null;
    const lines = text.split('\n').length, symbols = [], boundaries = new Set([1, lines + 1]), seen = new Set();
    const record = (name, qualified, kind, node, depth) => {
        const start = node.startPosition.row + 1, end = node.endPosition.row + 1;
        addSymbol(symbols, seen, name, qualified, kind, start, end, depth);
        boundaries.add(start);
        boundaries.add(end + 1);
    };
    const visit = (node, parent, depth) => {
        let current = parent;
        if (node.type === 'module') {
            const name = identifierIn(node);
            if (name) {
                current = name;
                record(name, name, 'module', node, depth);
            }
        }
        else if (node.type === 'operator_definition' || node.type === 'module_definition') {
            const name = identifierIn(node);
            if (name) {
                current = parent ? `${parent}.${name}` : name;
                record(name, current, node.type === 'operator_definition' ? 'operator' : 'module_definition', node, depth);
            }
        }
        else if (node.type === 'constant_declaration' || node.type === 'variable_declaration') {
            const names = [];
            for (let i = 0; i < node.namedChildCount; i++) {
                const child = node.namedChild(i);
                if (child?.type === 'identifier')
                    names.push(child.text);
            }
            if (names.length) {
                for (const name of names) {
                    const qualified = parent ? `${parent}.${name}` : name;
                    record(name, qualified, node.type === 'constant_declaration' ? 'constant' : 'variable', node, depth);
                }
            }
            return;
        }
        else if (node.type === 'assumption' || node.type === 'extends') {
            // Expressions/imports, not named declarations; their identifiers are
            // references and must not become symbols.
            return;
        }
        for (let i = 0; i < (node.namedChildCount ?? 0); i++)
            visit(node.namedChild(i), current, depth + 1);
    };
    visit(tree.rootNode, '', 0);
    if (!symbols.length)
        return null;
    return { parser: 'tree-sitter-tlaplus', symbols, boundaries, limited: false };
}

function tokenizeRdl(text) {
    const tokens = [];
    let i = 0, line = 1, column = 1;
    const push = (value, type) => tokens.push({ value, type, line, column, start: i, end: i + value.length });
    while (i < text.length) {
        const ch = text[i];
        if (ch === '\n') { i++; line++; column = 1; continue; }
        if (ch === '\r' || ch === ' ' || ch === '\t') { i++; column++; continue; }
        if (ch === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n')
                i++;
            continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
            i += 2; column += 2;
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
                if (text[i] === '\n') { line++; column = 1; }
                else column++;
                i++;
            }
            i = Math.min(i + 2, text.length); column += 2;
            continue;
        }
        if (ch === '"' || ch === "'") {
            const start = i, quote = ch;
            i++; column++;
            while (i < text.length && text[i] !== quote) {
                if (text[i] === '\\') { i += 2; column += 2; continue; }
                if (text[i] === '\n') { line++; column = 1; }
                else column++;
                i++;
            }
            if (i < text.length) { i++; column++; }
            tokens.push({ value: text.slice(start, i), type: 'string', line, column, start, end: i });
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            const start = i;
            while (i < text.length && /[A-Za-z0-9_]/.test(text[i]))
                i++;
            column += i - start;
            tokens.push({ value: text.slice(start, i), type: 'identifier', line, column, start, end: i });
            continue;
        }
        if (/[0-9]/.test(ch)) {
            const start = i;
            while (i < text.length && /[0-9A-Za-z_']/.test(text[i]))
                i++;
            column += i - start;
            tokens.push({ value: text.slice(start, i), type: 'number', line, column, start, end: i });
            continue;
        }
        const two = text.slice(i, i + 2);
        if (['+=', '%=', '->', '::', '=='].includes(two)) {
            tokens.push({ value: two, type: 'punct', line, column, start: i, end: i + 2 });
            i += 2; column += 2;
            continue;
        }
        tokens.push({ value: ch, type: 'punct', line, column, start: i, end: i + 1 });
        i++; column++;
    }
    return tokens;
}

function bracePairs(tokens) {
    const pairs = new Map(), stack = [];
    tokens.forEach((token, index) => {
        if (token.value === '{')
            stack.push(index);
        else if (token.value === '}') {
            const open = stack.pop();
            if (open !== undefined)
                pairs.set(open, index);
        }
    });
    return pairs;
}

function matchGroup(tokens, open, openToken, closeToken) {
    let depth = 0;
    for (let i = open; i < tokens.length; i++) {
        if (tokens[i].value === openToken)
            depth++;
        else if (tokens[i].value === closeToken && --depth === 0)
            return i + 1;
    }
    return tokens.length;
}

function identifierAt(tokens, start) {
    for (let i = start; i < tokens.length; i++) {
        if (tokens[i].type === 'identifier')
            return tokens[i].value;
        if ([';', ':', '{', '}', '='].includes(tokens[i].value))
            return null;
    }
    return null;
}

function parameterNames(header, start) {
    const names = [];
    for (let i = start; i < header.length; i++) {
        if (header[i].value !== '#')
            continue;
        const close = matchGroup(header, i, '#', ')');
        let depth = 0;
        let elemStart = i + 1;
        const flush = end => {
            const elem = header.slice(elemStart, end);
            if (elem[0]?.value === '.')
                return;
            const ids = elem.filter(t => t.type === 'identifier').map(t => t.value);
            const name = ids.length >= 2 ? ids[1] : ids[0];
            if (name && !names.includes(name))
                names.push(name);
        };
        for (let j = i + 1; j < close; j++) {
            if (header[j].value === '(' || header[j].value === '[')
                depth++;
            else if (header[j].value === ')' || header[j].value === ']')
                depth--;
            else if (header[j].value === ',' && depth === 0) {
                flush(j);
                elemStart = j + 1;
            }
        }
        flush(close - 1);
        i = close;
    }
    return names;
}

function looksLikeAttributeBlock(tokens, open, limit, pairs) {
    const close = pairs.get(open);
    if (close === undefined || close >= limit)
        return false;
    let next = close + 1;
    if (next >= limit || tokens[next].type !== 'identifier')
        return false;
    const after = tokens[next + 1];
    return !after || [';', ':', '@', '='].includes(after.value);
}

/**
 * SystemRDL extraction. The bundled systemrdl WASM predates core constructs
 * (it has no reg/field/addrmap definitions or property bodies), so this focused
 * scanner handles the RDL component/property grammar directly. It is deliberately
 * conservative: only declaration keywords become symbols, and expressions,
 * property assignments, enum entries, and comments are ignored.
 */
function extractRdl(text) {
    const tokens = tokenizeRdl(text), pairs = bracePairs(tokens);
    const lines = text.split('\n').length, symbols = [], boundaries = new Set([1, lines + 1]), seen = new Set();
    const add = (name, qualified, kind, start, end, depth) => {
        addSymbol(symbols, seen, name, qualified, kind, start, end, depth);
        boundaries.add(start);
        boundaries.add(end + 1);
    };
    const parse = (index, limit, scope, depth) => {
        while (index < limit) {
            const token = tokens[index];
            if (token.value === '}' || token.value === ';' || token.value === ',') {
                index++;
                continue;
            }
            if (token.type !== 'identifier' && token.type !== 'string') {
                index++;
                continue;
            }
            let cursor = index, depth2 = 0, body = -1, semicolon = -1;
            while (cursor < limit) {
                const value = tokens[cursor].value;
                if (value === '(' || value === '[') depth2++;
                else if (value === ')' || value === ']') depth2--;
                else if (value === '{' && depth2 === 0) {
                    // An empty {} immediately after the keyword followed by a
                    // name is an attribute block (e.g. `signal {} irq;`), not
                    // the component body.
                    if (cursor === index + 1 && looksLikeAttributeBlock(tokens, cursor, limit, pairs)) {
                        cursor = pairs.get(cursor) + 1;
                        continue;
                    }
                    body = cursor;
                    break;
                }
                else if (value === ';' && depth2 === 0) {
                    semicolon = cursor;
                    break;
                }
                cursor++;
            }
            const header = tokens.slice(index, body >= 0 ? body : semicolon);
            const hasBody = body >= 0;
            let info = null;
            if (header.length) {
                const first = header[0];
                if (first.type === 'string')
                    info = { name: first.value.slice(1, -1), kind: 'description', recurse: true };
                else if (first.value === 'description' && header[1]?.type === 'string')
                    info = { name: header[1].value.slice(1, -1), kind: 'description', recurse: true };
                else if (RDL_COMPONENT_TYPES.has(first.value)) {
                    let k = 1;
                    if (header[k]?.value === '{')
                        k = matchGroup(header, k, '{', '}');
                    else if (header[k]?.value === '#')
                        k = matchGroup(header, k, '#', ')') - 1;
                    const name = identifierAt(header, k);
                    if (name) {
                        const paramStart = header.findIndex(t => t.value === '#');
                        info = {
                            name, kind: hasBody ? 'component_def' : 'component_inst',
                            recurse: hasBody && RDL_RECURSIVE_TYPES.has(first.value),
                            params: hasBody && paramStart >= 0 ? parameterNames(header, paramStart) : [],
                        };
                    }
                }
                else if (RDL_DECLARATION_KEYWORDS.has(first.value)) {
                    const name = identifierAt(header, 1);
                    if (name)
                        info = { name, kind: `${first.value}_def`, recurse: first.value === 'interface' && hasBody };
                }
            }
            if (info) {
                const start = tokens[index].line;
                const end = hasBody ? tokens[pairs.get(body)].line : semicolon >= 0 ? tokens[semicolon].line : tokens[Math.min(cursor, limit - 1)].line;
                const qualified = scope ? `${scope}.${info.name}` : info.name;
                add(info.name, qualified, info.kind, start, end, depth);
                if (info.params?.length && info.kind === 'component_def')
                    for (const param of info.params)
                        add(param, `${qualified}.${param}`, 'parameter', start, end, depth);
                index = info.recurse ? parse(body + 1, pairs.get(body), qualified, depth + 1)
                    : hasBody ? pairs.get(body) + 1 : semicolon + 1;
            }
            else {
                index = hasBody ? pairs.get(body) + 1 : semicolon >= 0 ? semicolon + 1 : Math.max(cursor, index + 1);
            }
            if (index > limit)
                index = limit;
        }
        return index;
    };
    parse(0, tokens.length, '', 0);
    if (!symbols.length)
        return null;
    return { parser: 'tree-sitter-systemrdl-targeted', symbols, boundaries, limited: false };
}

/**
 * Parse one file with tree-sitter and return declaration symbols plus chunk
 * boundaries. Returns null when no grammar is prepared or nothing usable was
 * found, so the caller can keep the heuristic path.
 */
export function parseStructure(rel, text) {
    const extension = path.extname(rel).toLowerCase();
    if (extension === '.tla' || extension === '.rdl') {
        const entry = parsers.get(extension);
        if (!entry)
            return null;
        if (extension === '.tla')
            return extractTla(entry.parser, text);
        return extractRdl(text);
    }
    const entry = parsers.get(extension);
    if (!entry)
        return null;
    let tree;
    try {
        tree = entry.parser.parse(text);
    }
    catch {
        return null;
    }
    if (!tree)
        return null;
    const lines = text.split('\n').length, symbols = [], boundaries = new Set([1, lines + 1]);
    const seen = new Set();
    const stack = [{ node: tree.rootNode, parent: '', depth: 0 }];
    let visits = 0, limited = false;
    try {
        while (stack.length) {
            const { node, parent, depth } = stack.pop();
            if (++visits > MAX_NODES || symbols.length >= MAX_SYMBOLS || depth > 200) {
                limited = true;
                break;
            }
            let current = parent;
            if (DECLARATIONS.has(node.type)) {
                const name = identifierIn(node)?.trim().slice(0, 200);
                if (name) {
                    current = parent ? `${parent}.${name}` : name;
                    const start = node.startPosition.row + 1, end = node.endPosition.row + 1;
                    const key = `${current}\0${start}\0${end}`;
                    if (!seen.has(key)) {
                        seen.add(key);
                        symbols.push({ name, qualified: current, kind: node.type, start, end, depth });
                        boundaries.add(start);
                        boundaries.add(end + 1);
                    }
                }
            }
            for (let i = (node.namedChildCount ?? 0) - 1; i >= 0; i--)
                stack.push({ node: node.namedChild(i), parent: current, depth: depth + 1 });
        }
    }
    finally {
        tree.delete?.();
    }
    if (!symbols.length)
        return null;
    return { parser: `tree-sitter-${entry.languageName}`, symbols, boundaries, limited };
}

export { LANGUAGES as treeSitterLanguages };

export { parameterNames, tokenizeRdl };
