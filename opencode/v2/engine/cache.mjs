// Bounded workspace cache lifecycle.
//
// Every workspace gets its own derived index under the cache root. Without a
// policy those directories accumulate forever, so this prunes the least
// recently used ones. It is deliberately conservative: only our own
// hash-named index directories are candidates, the current workspace is always
// kept, and a directory whose writer lock belongs to a live process (or that
// has an unreadable/malformed lock) is never removed.
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

export const CACHE_DIR_NAME = 'apex-code-intelligence-v2';
export const DEFAULT_CACHE_KEEP = 8;
export const DEFAULT_CACHE_MAX_AGE_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

function pidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        // EPERM means the process exists but belongs to another user.
        return error?.code === 'EPERM';
    }
}

/** Classify a workspace directory's writer lock without ever deleting it. */
async function lockOwner(dir) {
    let text;
    try {
        text = await readFile(path.join(dir, 'writer.lock'), 'utf8');
    }
    catch (error) {
        return error?.code === 'ENOENT' ? 'none' : 'unknown';
    }
    try {
        const { pid } = JSON.parse(text);
        if (!Number.isInteger(pid) || pid <= 0)
            return 'unknown';
        return pidAlive(pid) ? 'live' : 'stale';
    }
    catch {
        return 'unknown';
    }
}

/**
 * Prune old workspace indexes under `cacheDir`.
 * Keeps the `keep` most recent workspaces and anything younger than
 * `maxAgeMs`; skips the current workspace and every live-locked one.
 * Returns counts plus the directories that were kept, for diagnostics.
 */
export async function pruneWorkspaceCaches(cacheDir, { current = null, keep = DEFAULT_CACHE_KEEP, maxAgeMs = DEFAULT_CACHE_MAX_AGE_DAYS * DAY_MS, now = Date.now() } = {}) {
    let entries;
    try {
        entries = await readdir(cacheDir, { withFileTypes: true });
    }
    catch {
        return { pruned: 0, kept: 0 };
    }
    const rows = [];
    for (const entry of entries) {
        // Workspace folders are sha256 hex names; never touch anything else.
        if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name))
            continue;
        const dir = path.join(cacheDir, entry.name);
        if (current && path.resolve(dir) === path.resolve(current))
            continue;
        try {
            const info = await lstat(dir);
            if (!info.isDirectory() || info.isSymbolicLink())
                continue;
            const names = new Set(await readdir(dir));
            // Only directories that are recognizably Apex indexes.
            if (!names.has('index.sqlite') && !names.has('writer.lock'))
                continue;
            rows.push({ dir, mtime: info.mtimeMs, owner: await lockOwner(dir) });
        }
        catch {
            // Raced with another owner or unreadable: leave it alone.
        }
    }
    rows.sort((a, b) => b.mtime - a.mtime);
    let pruned = 0, kept = 0;
    for (const [position, row] of rows.entries()) {
        if (row.owner === 'live' || row.owner === 'unknown' || (position < keep && now - row.mtime <= maxAgeMs)) {
            kept++;
            continue;
        }
        try {
            await rm(row.dir, { recursive: true, force: true });
            pruned++;
        }
        catch {
            kept++;
        }
    }
    return { pruned, kept };
}

/** Cache root, honoring XDG_CACHE_HOME on Linux and LocalAppData elsewhere. */
export function defaultCacheDir(env = process.env, home = null) {
    if (env.APEX_V2_CACHE_DIR)
        return path.resolve(env.APEX_V2_CACHE_DIR);
    const base = env.XDG_CACHE_HOME || (process.platform === 'win32' ? env.LOCALAPPDATA : null) || path.join(home ?? (env.HOME || env.USERPROFILE || ''), '.cache');
    return path.join(base, CACHE_DIR_NAME);
}
