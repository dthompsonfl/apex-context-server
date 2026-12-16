import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
export const sha = value => createHash('sha256').update(value).digest('hex');
export const LIMITS = Object.freeze({ fileBytes: 1024 * 1024, files: 30000, sourceBytes: 64 * 1024 * 1024, lines: 250000, query: 512, output: 48000, chunks: 100000 });
const denied = new Set(['.git', '.env', '.aws', '.ssh', '.npmrc', '.pypirc', '.netrc', '.git-credentials', '.docker', '.kube', '.gnupg', '.cache', '.next', '.turbo', 'node_modules', 'dist', 'coverage', 'build', 'secrets', 'credentials', 'private', 'apex-context-index', '.opencode', '.venv', 'venv', 'target', 'vendor', '__pycache__']);
const extensions = new Set('ts tsx mts cts js jsx mjs cjs vue svelte astro py rs go java kt kts c h cc cpp hpp cs rb php swift lua sh bash zsh fish sql prisma graphql gql json jsonc yaml yml toml md mdx txt css scss less html xml tf proto gradle'.split(' '));
export const contains = (root, target) => { const r = path.relative(root, target); return r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r); };
export function allowed(rel, excludes = []) {
    if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.includes('\\') || /[\x00-\x1f\x7f-\x9f]/.test(rel))
        return false;
    const parts = rel.split('/');
    if (parts.some(p => !p || p === '.' || p === '..' || denied.has(p.toLowerCase()) || /^\.env(?:\.|$)/i.test(p)))
        return false;
    const name = parts.at(-1);
    if (/(?:^|[._-])(?:credentials?|secrets?)(?:[._-]|$)|\.(?:pem|key|p12|pfx|keystore|jks)$/i.test(name) || /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i.test(name) || /\.min\.[cm]?js$/i.test(name))
        return false;
    if (excludes.some(p => rel === p || rel.startsWith(p + '/')))
        return false;
    return extensions.has(path.extname(name).slice(1).toLowerCase()) || /^(?:Dockerfile(?:\..+)?|Makefile|CMakeLists\.txt|Gemfile|Rakefile)$/i.test(name);
}
export function redact(source) {
    const rules = [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, /(["']?(?:private[_-]?key|password|secret|token|api[_-]?key|client[_-]?secret|access[_-]?key)["']?\s*[:=]\s*)["'][^"'\n]{8,}["']/gi, /\b[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*\s*[:=]\s*(?:["'][^"'\n]{8,}["']|[A-Za-z0-9+/_=-]{16,})/gi, /\b(?:Basic\s+[A-Za-z0-9+/=]{12,}|Bearer\s+[A-Za-z0-9._~+/-]{16,})/g, /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"<>?#]+:[^\s/@'"<>?#]+@[^\s'"<>]+/gi, /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, /\b(?:ghp_|gho_|github_pat_|sk-[A-Za-z0-9_-]{3,})[A-Za-z0-9_-]{16,}\b/g];
    let text = source;
    for (const rule of rules)
        text = text.replace(rule, m => '[REDACTED_SECRET]' + '\n'.repeat((m.match(/\n/g) || []).length));
    return text.replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}
export async function safeRead(root, rel, excludes = [], signal) {
    signal?.throwIfAborted();
    if (!allowed(rel, excludes))
        throw new Error('Excluded source');
    const file = path.resolve(root, rel);
    if (!contains(root, file) || await realpath(file) !== file)
        throw new Error('Noncanonical source path');
    const before = await lstat(file);
    if (!before.isFile())
        throw new Error('Unsupported file: not a regular file');
    if (before.isSymbolicLink())
        throw new Error('Unsupported file: symbolic link');
    if (before.nlink !== 1)
        throw new Error(`Unsupported file: hard link (nlink=${before.nlink})`);
    if (before.size > LIMITS.fileBytes)
        throw new Error(`Unsupported file: too large (${before.size} bytes)`);
    const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const initial = await fd.stat();
        if (!initial.isFile() || initial.nlink !== 1 || initial.size > LIMITS.fileBytes || initial.ino !== before.ino || initial.dev !== before.dev)
            throw new Error('Source changed during open');
        if (process.platform === 'linux' && await realpath(`/proc/self/fd/${fd.fd}`) !== file)
            throw new Error('Source descriptor escaped');
        const buffer = Buffer.allocUnsafe(initial.size + 1);
        let offset = 0;
        while (offset < buffer.length) {
            signal?.throwIfAborted();
            const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset);
            if (!bytesRead)
                break;
            offset += bytesRead;
        }
        const end = await fd.stat(), current = await stat(file);
        if (offset !== initial.size || end.nlink !== 1 || current.nlink !== 1 || end.size !== initial.size || end.mtimeMs !== initial.mtimeMs || end.ctimeMs !== initial.ctimeMs || current.ino !== end.ino || current.dev !== end.dev || current.mtimeMs !== end.mtimeMs || current.ctimeMs !== end.ctimeMs || await realpath(file) !== file)
            throw new Error('Source changed during read');
        const bytes = buffer.subarray(0, offset);
        if (bytes.includes(0))
            throw new Error('Binary file');
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n');
        return { hash: sha(bytes), text: redact(raw), raw, bytes: offset, lines: raw.split('\n').length };
    }
    finally {
        await fd.close();
    }
}
const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
async function git(root, args, signal, maxBuffer = 8 * 1024 * 1024) { return (await exec('git', ['-C', root, ...args], { env: { ...gitEnv(), GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8', maxBuffer, timeout: 20000, signal })).stdout; }
export async function discover(root, excludes, signal) {
    // Git honors repository ignore patterns, without executing a shell or repository hooks.
    const listing = await git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'], signal);
    return [...new Set(listing.split('\0').filter(p => allowed(p, excludes)))].sort();
}
export async function revision(root, signal) { try {
    return (await git(root, ['rev-parse', 'HEAD'], signal, 1024)).trim();
}
catch {
    return 'unborn-or-unavailable';
} }
export function cleanQuery(value) { if (typeof value !== 'string' || !value.trim() || value.length > LIMITS.query)
    throw new Error('Query must contain 1-512 characters'); return redact(value.trim()); }
export function validatePrefix(value) { if (typeof value !== 'string' || !value || value.includes('\\') || path.isAbsolute(value) || value.split('/').some(p => !p || p === '.' || p === '..') || /[\x00-\x1f\x7f]/.test(value))
    throw new Error('Invalid relative path'); return value; }
