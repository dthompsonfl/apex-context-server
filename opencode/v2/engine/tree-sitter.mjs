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

/**
 * Parse one file with tree-sitter and return declaration symbols plus chunk
 * boundaries. Returns null when no grammar is prepared or nothing usable was
 * found, so the caller can keep the heuristic path.
 */
export function parseStructure(rel, text) {
    const entry = parsers.get(path.extname(rel).toLowerCase());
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
