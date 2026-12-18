import { DatabaseSync } from 'node:sqlite';
import { mkdir, realpath, lstat, open, unlink, chmod, readFile } from 'node:fs/promises';
import { watch } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import path from 'node:path';
import os from 'node:os';
import { sha, LIMITS, safeRead, discover, revision, cleanQuery, redact, validatePrefix, contains } from './policy.mjs';
import { DEFAULT_CACHE_KEEP, DEFAULT_CACHE_MAX_AGE_DAYS, defaultCacheDir, pruneWorkspaceCaches } from './cache.mjs';
import { parse, parserVersion, tokens, queryTerms, importBase, prepareLanguages } from './parser.mjs';
import { embed, rerank, cosine, sketchVector, sketchCosine } from './inference.mjs';
import { compileRelationships, semanticVersion } from './semantic.mjs';
import { publicSettings } from './settings.mjs';
import { PROJECTION_DIM, decodeCentroids, encodeCentroids, kmeans, nearestCentroid, nearestCentroids, projectSketch } from './ann.mjs';
const SCHEMA = 4;
const ANN_MIN_VECTORS = 256, ANN_SAMPLE = 4000, ANN_MAX_CLUSTERS = 64;
const MODES = new Set(['auto', 'lexical', 'dense', 'hybrid', 'symbol', 'trace', 'impact', 'context', 'literal']);
const weights = { literal: { literal: 1 }, symbol: { exact: 3 }, trace: { exact: 2, lexical: 1, graph: 3 }, impact: { exact: 2, lexical: 1, graph: 3 }, lexical: { exact: 2, lexical: 1 }, dense: { dense: 1 }, hybrid: { exact: 2, lexical: 1, dense: 1, graph: .7 }, context: { exact: 2, lexical: 1, dense: 1, graph: 1.3 } };
const PATH_QUERY = /^(?:\.{0,2}\/)?(?:[\w@.-]+\/)+[\w@.-]+$|^[\w@./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|md|py|go|rs|java|kt|sql|prisma|graphql|vue|svelte|astro)$/i;
const STACK_QUERY = /(?:^|\s)at\s+[^\n]+\(?[^\s()]+:\d+(?::\d+)?\)?|(?:^|\s)[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java):\d+(?::\d+)?\b/;
/** Deterministic query intent. Explicit modes are never overridden. */
export function classify(query, requested = 'auto') {
    if (requested !== 'auto')
        return { mode: requested, reason: 'explicit mode' };
    const q = query.trim();
    if (/^(["']).+\1$/.test(q))
        return { mode: 'literal', reason: 'quoted literal' };
    if (STACK_QUERY.test(q))
        return { mode: 'context', reason: 'stack trace or error location' };
    if (/\b(impact|break(?:ing)?|affected|dependents?|callers?|calls?|references?|used by|who calls)\b/i.test(q))
        return { mode: 'impact', reason: 'impact or caller intent' };
    if (/\b(trace|call graph|call chain|imports?|importers?|flow|reaches?|depends on)\b/i.test(q))
        return { mode: 'trace', reason: 'trace or flow intent' };
    if (/\b(context|explain|understand|before editing|how does|where is|what does|architecture|overview)\b/i.test(q))
        return { mode: 'context', reason: 'context or explanation intent' };
    if (PATH_QUERY.test(q))
        return { mode: 'symbol', reason: 'path-like query' };
    if (/^[\w$]+(?:\.[\w$]+)*\(\)$/.test(q) || /^[\w$]+(?:\.[\w$]+)+$/.test(q))
        return { mode: 'symbol', reason: 'qualified symbol' };
    if (/^[A-Za-z_$][\w$]*$/.test(q) && /[A-Z_$]|\d/.test(q.slice(1)))
        return { mode: 'symbol', reason: 'identifier-shaped token' };
    if (/[(){}\[\];=<>!&|+*\\^%#@]/.test(q) && q.split(/\s+/).length <= 4)
        return { mode: 'literal', reason: 'punctuation-heavy query' };
    return { mode: 'hybrid', reason: 'natural-language or mixed query' };
}
function transaction(db, fn) { db.exec('BEGIN IMMEDIATE'); try {
    const value = fn();
    db.exec('COMMIT');
    return value;
}
catch (e) {
    db.exec('ROLLBACK');
    throw e;
} }
function init(db) {
    const v = db.prepare('PRAGMA user_version').get().user_version;
    // 0 is fresh; 1-3 are earlier derived-index formats that are safely rebuilt.
    if (v !== 0 && v !== SCHEMA && !(v >= 1 && v < SCHEMA))
        throw new Error('Unsupported Apex V2 database version');
    // Derived FTS tables from older formats are dropped, not migrated: the FTS rowid
    // now mirrors the owning chunk rowid, and the tokenizer may have changed. The
    // parseProfile check in the constructor clears file records and forces a rebuild.
    if (v !== 0 && v !== SCHEMA) {
        // Derived search structures are rebuilt, never migrated across formats.
        db.exec('DROP TABLE IF EXISTS lexical;DROP TABLE IF EXISTS embeddings');
    }
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000;
  CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,hash TEXT NOT NULL,bytes INTEGER NOT NULL,lines INTEGER NOT NULL,parser TEXT NOT NULL,errors INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY,path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,start INTEGER NOT NULL,end INTEGER NOT NULL,symbol TEXT NOT NULL,kind TEXT NOT NULL,code TEXT NOT NULL,truncated INTEGER NOT NULL,embed_key TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS chunk_path ON chunks(path,start);
  CREATE INDEX IF NOT EXISTS chunk_embed ON chunks(embed_key);
  CREATE TABLE IF NOT EXISTS symbols(path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,name TEXT NOT NULL,qualified TEXT NOT NULL,kind TEXT NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS symbol_name ON symbols(name COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS symbol_qualified ON symbols(qualified COLLATE NOCASE);
  CREATE TABLE IF NOT EXISTS imports(path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,spec TEXT NOT NULL,base TEXT,PRIMARY KEY(path,spec));
  CREATE INDEX IF NOT EXISTS import_base ON imports(base);
  CREATE TABLE IF NOT EXISTS edges(source TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,source_line INTEGER NOT NULL,target TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,target_line INTEGER NOT NULL,symbol TEXT NOT NULL,kind TEXT NOT NULL,PRIMARY KEY(source,source_line,target,target_line,symbol,kind));
  CREATE INDEX IF NOT EXISTS edge_target ON edges(target,target_line);
  CREATE TABLE IF NOT EXISTS dirty(path TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS fileSignatures(path TEXT PRIMARY KEY, signature TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS embeddings(profile TEXT NOT NULL,key TEXT NOT NULL,vector BLOB NOT NULL,sketch BLOB NOT NULL,PRIMARY KEY(profile,key));
  CREATE TABLE IF NOT EXISTS vector_centroids(profile TEXT NOT NULL,id INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(profile,id));
  CREATE TABLE IF NOT EXISTS vector_clusters(profile TEXT NOT NULL,key TEXT NOT NULL,cluster INTEGER NOT NULL,PRIMARY KEY(profile,key));
  CREATE INDEX IF NOT EXISTS cluster_lookup ON vector_clusters(profile,cluster);
  CREATE VIRTUAL TABLE IF NOT EXISTS lexical USING fts5(id UNINDEXED, paths, names, body, tokenize='porter unicode61');
  PRAGMA user_version=${SCHEMA};`);
}
function summarizeError(e) { return redact(String(e?.message ?? e)).slice(0, 250); }
function skipReason(e) { return redact(String(e?.message ?? e)).slice(0, 200) || 'unknown'; }
/**
 * A cheap fingerprint of the parsed structure (not the source text): parser,
 * diagnostics, symbol table, chunk boundaries/kinds and imports. Content edits
 * are caught by the file hash; this catches parser/grammar/chunking changes for
 * unchanged text, such as installing a grammar or bumping a parser profile.
 */
export function classificationSignature(parsed) {
    return sha(JSON.stringify({
        parserVersion,
        parser: parsed.parser,
        parseErrors: parsed.parseErrors,
        symbols: parsed.symbols.map(s => [s.name, s.qualified, s.kind, s.start, s.end]),
        chunks: parsed.chunks.map(c => [c.start, c.end, c.symbol, c.kind, c.truncated]),
        imports: parsed.imports,
    }));
}
function checkAbort(signal) { signal?.throwIfAborted(); }
function sourceInput(c) { return `${c.path}\n${c.symbol || ''}\n${c.code}`; }
function matchExpr(query) { return queryTerms(query).map(t => '"' + t.replaceAll('"', '""') + '"').join(' OR '); }
async function privateDir(base) {
    let info;
    try {
        info = await lstat(base);
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
        await mkdir(base, { recursive: true, mode: 0o700 });
        info = await lstat(base);
    }
    // A symlinked final component is rejected: the caller named this directory
    // and a redirect would make the lock/DB target ambiguous. Symlinks in
    // parent components are normal (macOS /var -> /private/var, some Windows
    // temp layouts) and are resolved below; the caller uses the canonical path
    // for the folder, lock and database.
    if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error('Index directory must be canonical');
    const canonical = await realpath(base);
    if (process.platform !== 'win32' && (info.mode & 0o077))
        throw new Error('Index directory must be private (0700)');
    if (typeof process.getuid === 'function' && info.uid !== process.getuid())
        throw new Error('Index directory is not owned by the current user');
    return canonical;
}
async function acquireLock(lock, root) {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            return await open(lock, 'wx', 0o600);
        }
        catch (e) {
            if (e.code !== 'EEXIST')
                throw e;
            if (attempt === 0 && await lockOwnerGone(lock, root)) {
                await unlink(lock).catch(() => { });
                continue;
            }
            throw new Error('Index already owned by another process or a stale writer.lock; see recovery guide');
        }
    }
    throw new Error('Index lock could not be acquired');
}
/** Only removes a lock whose recorded owner PID is gone and whose root matches this workspace. */
async function lockOwnerGone(lock, root) {
    let text;
    try {
        text = await readFile(lock, 'utf8');
    }
    catch {
        return false;
    }
    if (!text.trim()) {
        await new Promise(resolve => setTimeout(resolve, 200));
        try {
            text = await readFile(lock, 'utf8');
        }
        catch {
            return false;
        }
    }
    let record;
    try {
        record = JSON.parse(text);
    }
    catch {
        return false;
    }
    if (!record || !Number.isInteger(record.pid) || record.pid <= 0 || typeof record.root !== 'string' || path.resolve(record.root) !== root)
        return false;
    try {
        process.kill(record.pid, 0);
        return false;
    }
    catch (e) {
        return e.code === 'ESRCH';
    }
}
export class ApexIndex {
    static async open(root, config, { cacheDir = defaultCacheDir(), onStatus = () => { } } = {}) {
        root = await realpath(root);
        const info = await lstat(root);
        if (!info.isDirectory())
            throw new Error('Workspace must be a directory');
        cacheDir = await privateDir(path.resolve(cacheDir));
        const folder = await privateDir(path.join(cacheDir, sha(root)));
        if (contains(root, folder))
            throw new Error('Cache cannot be inside indexed workspace');
        // Keep the cache bounded: prune least-recently-used workspace indexes that
        // are not live. Failure to prune must never block indexing.
        const cache = await pruneWorkspaceCaches(cacheDir, {
            current: folder,
            keep: config.cacheKeep ?? DEFAULT_CACHE_KEEP,
            maxAgeMs: (config.cacheMaxAgeDays ?? DEFAULT_CACHE_MAX_AGE_DAYS) * 24 * 60 * 60 * 1000,
        }).catch(() => null);
        const lock = path.join(folder, 'writer.lock');
        let handle;
        const token = randomUUID();
        handle = await acquireLock(lock, root);
        let db;
        try {
            await handle.writeFile(JSON.stringify({ pid: process.pid, token, root }));
            await handle.sync();
            await handle.close();
            handle = null;
            const file = path.join(folder, 'index.sqlite');
            for (const name of ['index.sqlite', 'index.sqlite-wal', 'index.sqlite-shm']) {
                try {
                    const s = await lstat(path.join(folder, name));
                    if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1)
                        throw new Error('Unsafe database path');
                }
                catch (e) {
                    if (e.code !== 'ENOENT')
                        throw e;
                }
            }
            db = new DatabaseSync(file);
            await chmod(file, 0o600);
            init(db);
            return new ApexIndex(root, config, db, lock, folder, onStatus, cache);
        }
        catch (e) {
            await handle?.close().catch(() => { });
            db?.close();
            await unlink(lock).catch(() => { });
            throw e;
        }
    }
    constructor(root, config, db, lock, folder, onStatus, cache = null) {
        this.root = root;
        this.config = config;
        this.db = db;
        this.lock = lock;
        this.folder = folder;
        this.onStatus = onStatus;
        this.controller = new AbortController();
        this.pending = null;
        this.refreshController = null;
        this.paused = false;
        this.generation = 0;
        this.controlBusy = false;
        this.fullRequested = true;
        this.rerun = false;
        this.timer = null;
        this.debounce = null;
        this.watcher = null;
        this.closed = false;
        this.active = new Set();
        this.s = { root, phase: 'starting', files: 0, chunks: 0, symbols: 0, vectors: 0, discovered: 0, processed: 0, changed: 0, deleted: 0, skipped: 0, skipReasons: {}, parseErrors: 0, fallbackFiles: 0, revision: 'unknown', updatedAt: null, error: null, embedding: config.embed ? 'pending' : 'disabled', embeddingModel: config.embed?.model ?? null, embeddingProfile: config.embed?.profile ?? null, embeddingDevice: null, reranker: config.rerank?.model ?? null, watcher: 'off', lastSearch: null, semantic: config.semantic ? 'pending' : 'disabled', semanticReason: null, edges: 0, lastFullAt: null, paused: false, dirtyFiles: 0, refreshKind: null, settings: publicSettings(config), cache: cache ?? undefined };
        // Parse and policy changes invalidate file records; embedding profiles never mix.
        const profile = sha(JSON.stringify({ parserVersion, schema: SCHEMA, policy: 2, excludes: config.excludes, lexical: 'porter' }));
        const previous = db.prepare("SELECT value FROM meta WHERE key='parseProfile'").get()?.value;
        if (previous !== profile)
            transaction(db, () => { db.exec('DELETE FROM lexical;DELETE FROM files;DELETE FROM embeddings;DELETE FROM vector_clusters;DELETE FROM vector_centroids;DELETE FROM dirty;DELETE FROM edges;DELETE FROM fileSignatures'); db.prepare("INSERT OR REPLACE INTO meta VALUES('parseProfile',?)").run(profile); db.prepare("DELETE FROM meta WHERE key IN ('semanticReady','annReady')").run(); });
        if (config.embed) {
            db.prepare('DELETE FROM embeddings WHERE profile<>?').run(config.embed.profile);
            db.prepare('DELETE FROM vector_clusters WHERE profile<>?').run(config.embed.profile);
            db.prepare('DELETE FROM vector_centroids WHERE profile<>?').run(config.embed.profile);
            db.prepare("DELETE FROM meta WHERE key='annReady' AND value NOT LIKE ?").run(`%${config.embed.profile}%`);
        }
        else {
            db.exec('DELETE FROM embeddings;DELETE FROM vector_clusters;DELETE FROM vector_centroids');
            db.prepare("DELETE FROM meta WHERE key='annReady'").run();
        }
        const sem = sha(JSON.stringify({ semanticVersion, enabled: config.semantic }));
        if (db.prepare("SELECT value FROM meta WHERE key='semanticProfile'").get()?.value !== sem) {
            transaction(db, () => { db.exec('DELETE FROM edges'); db.prepare("INSERT OR REPLACE INTO meta VALUES('semanticProfile',?)").run(sem); db.prepare("DELETE FROM meta WHERE key='semanticReady'").run(); });
        }
        this.counts();
    }
    publish(patch = {}) { Object.assign(this.s, patch); try {
        this.onStatus(this.status());
    }
    catch { /* telemetry cannot break indexing */ } }
    status() { return structuredClone(this.s); }
    async reconfigure(config) {
        if (this.closed)
            throw new Error('Index closed');
        if (this.controlBusy)
            throw new Error('Another index control operation is active');
        this.controlBusy = true;
        try {
            const previous = this.config;
            // Inference profile changes invalidate incompatible vectors; unchanged
            // profiles are preserved so a poll-interval edit does not re-embed.
            if (config.embed)
                this.db.prepare('DELETE FROM embeddings WHERE profile<>?').run(config.embed.profile);
            else {
                this.db.exec('DELETE FROM embeddings;DELETE FROM vector_clusters;DELETE FROM vector_centroids');
                this.db.prepare("DELETE FROM meta WHERE key='annReady'").run();
            }
            const sem = sha(JSON.stringify({ semanticVersion, enabled: config.semantic }));
            if (this.db.prepare("SELECT value FROM meta WHERE key='semanticProfile'").get()?.value !== sem) {
                transaction(this.db, () => { this.db.exec('DELETE FROM edges'); this.db.prepare("INSERT OR REPLACE INTO meta VALUES('semanticProfile',?)").run(sem); this.db.prepare("DELETE FROM meta WHERE key='semanticReady'").run(); });
            }
            this.config = config;
            // Exclusions changed: drop records for files that are no longer eligible.
            if (JSON.stringify(previous.excludes) !== JSON.stringify(config.excludes)) {
                const membership = new Set(await discover(this.root, config.excludes));
                transaction(this.db, () => {
                    for (const row of this.db.prepare('SELECT path FROM files').all())
                        if (!membership.has(row.path))
                            this.removeFile(row.path);
                });
            }
            // Restart watcher/polling under the new cadence.
            clearInterval(this.timer);
            this.timer = null;
            this.watcher?.close();
            this.watcher = null;
            // Cache policy changes apply immediately; the current workspace is kept.
            this.s.cache = await pruneWorkspaceCaches(path.dirname(this.folder), {
                current: this.folder,
                keep: config.cacheKeep,
                maxAgeMs: config.cacheMaxAgeDays * 24 * 60 * 60 * 1000,
            }).catch(() => this.s.cache) ?? this.s.cache;
            this.counts();
            this.publish({ settings: publicSettings(config), cache: this.s.cache, embedding: config.embed ? (this.s.embedding === 'disabled' ? 'pending' : this.s.embedding) : 'disabled', embeddingModel: config.embed?.model ?? null, embeddingProfile: config.embed?.profile ?? null, embeddingDevice: null, reranker: config.rerank?.model ?? null, semantic: config.semantic ? this.s.semantic === 'disabled' ? 'pending' : this.s.semantic : 'disabled' });
            this.start();
            this.refresh({ full: true, queue: true }).catch(() => { });
            return this.status();
        }
        finally {
            this.controlBusy = false;
        }
    }
    counts() { const db = this.db; const f = db.prepare("SELECT count(*) n,coalesce(sum(errors),0) errors,coalesce(sum(parser='text-fallback'),0) fallback FROM files").get(); this.s.files = f.n; this.s.parseErrors = f.errors; this.s.fallbackFiles = f.fallback; this.s.chunks = db.prepare('SELECT count(*) n FROM chunks').get().n; this.s.symbols = db.prepare('SELECT count(*) n FROM symbols').get().n; this.s.edges = db.prepare('SELECT count(*) n FROM edges').get().n; this.s.dirtyFiles = db.prepare('SELECT count(*) n FROM dirty').get().n; this.s.vectors = this.config.embed ? db.prepare('SELECT count(*) n FROM chunks c JOIN embeddings e ON e.key=c.embed_key AND e.profile=?').get(this.config.embed.profile).n : 0; }
    start() {
        if (this.closed || this.timer || this.watcher)
            return;
        const request = (full = false) => { if (!this.closed && !this.paused && (!full || !this.pending))
            this.refresh({ full, queue: true }).catch(() => { }); };
        if (this.config.auto) {
            try {
                this.watcher = watch(this.root, { recursive: true }, (_event, file) => {
                    if (this.closed)
                        return;
                    const rel = typeof file === 'string' ? file.split(path.sep).join('/') : null;
                    if (rel && /(^|\/)(?:\.git|node_modules|\.next|dist|coverage|build)(\/|$)/.test(rel))
                        return;
                    if (!rel || rel.length > 1024 || this.db.prepare('SELECT count(*) n FROM dirty').get().n >= this.config.limits.files)
                        this.fullRequested = true;
                    else
                        this.db.prepare('INSERT OR IGNORE INTO dirty VALUES(?)').run(rel);
                    this.publish({ dirtyFiles: this.db.prepare('SELECT count(*) n FROM dirty').get().n, phase: this.paused ? 'paused' : this.pending ? this.s.phase : 'dirty' });
                    if (this.paused)
                        return;
                    if (this.debounce)
                        clearTimeout(this.debounce);
                    this.debounce = setTimeout(() => request(false), 250);
                });
                this.watcher.on('error', () => { this.watcher?.close(); this.watcher = null; this.fullRequested = true; this.publish({ watcher: 'polling' }); });
                this.publish({ watcher: 'recursive+polling' });
            }
            catch {
                this.publish({ watcher: 'polling' });
            }
            // A full reconciliation bounds missed watcher events, branch changes and nonportable watch behavior.
            this.timer = setInterval(() => request(true), this.config.pollMs);
        }
        request(true);
    }
    refresh({ full = true, queue = false } = {}) {
        if (this.closed)
            return Promise.reject(new Error('Index closed'));
        if (this.paused)
            return Promise.resolve(this.status());
        if (this.pending) {
            if (queue) {
                this.rerun = true;
                this.fullRequested ||= full;
            }
            return this.pending;
        }
        const effectiveFull = full || this.fullRequested;
        this.fullRequested = false;
        this.rerun = false;
        const controller = new AbortController();
        this.refreshController = controller;
        const signal = AbortSignal.any([this.controller.signal, controller.signal]);
        this.pending = this.reconcile(signal, effectiveFull).catch(e => { if (!this.closed && !this.paused)
            this.publish({ phase: 'degraded', error: summarizeError(e) }); this.fullRequested = true; this.counts(); throw e; }).finally(() => {
            this.pending = null;
            this.refreshController = null;
            if (!this.closed && !this.paused && this.rerun) {
                this.rerun = false;
                queueMicrotask(() => { if (!this.closed && !this.paused)
                    this.refresh({ full: false, queue: true }).catch(() => { }); });
            }
        });
        return this.pending;
    }
    async control(action) { if (this.controlBusy)
        throw new Error('Another index control operation is active'); this.controlBusy = true; try {
        return await this.controlInternal(action);
    }
    finally {
        this.controlBusy = false;
    } }
    async controlInternal(action) {
        if (this.closed)
            throw new Error('Index closed');
        if (!['pause', 'resume', 'rebuild', 'refresh', 'reclassify', 'reindex'].includes(action))
            throw new Error('Invalid index action');
        if (action === 'pause') {
            this.paused = true;
            this.rerun = false;
            clearTimeout(this.debounce);
            this.refreshController?.abort(new Error('Index paused'));
            await this.pending?.catch(() => { });
            this.counts();
            this.publish({ phase: 'paused', paused: true });
            return this.status();
        }
        if (action === 'resume') {
            this.paused = false;
            this.publish({ paused: false });
            this.refresh({ full: true, queue: true }).catch(() => { });
            return this.status();
        }
        if (action === 'rebuild') {
            this.paused = true;
            this.rerun = false;
            clearTimeout(this.debounce);
            this.refreshController?.abort(new Error('Index rebuilding'));
            await this.pending?.catch(() => { });
            // Stop queued searches rather than delete records underneath an active retrieval.
            if (this.active.size) {
                this.paused = false;
                this.publish({ paused: false, phase: 'dirty' });
                throw new Error('Wait for active searches before rebuilding');
            }
            this.generation++;
            transaction(this.db, () => { this.db.exec('DELETE FROM lexical;DELETE FROM files;DELETE FROM edges;DELETE FROM dirty;DELETE FROM embeddings;DELETE FROM vector_clusters;DELETE FROM vector_centroids;DELETE FROM fileSignatures'); this.db.prepare("DELETE FROM meta WHERE key IN ('semanticReady','annReady')").run(); });
            this.counts();
            this.paused = false;
            this.publish({ phase: 'starting', paused: false, semantic: this.config.semantic ? 'pending' : 'disabled', semanticReason: null, embedding: this.config.embed ? 'pending' : 'disabled', updatedAt: null, lastFullAt: null });
            this.refresh({ full: true, queue: true }).catch(() => { });
            return this.status();
        }
        if (action === 'reindex') {
            this.paused = true;
            this.rerun = false;
            clearTimeout(this.debounce);
            this.refreshController?.abort(new Error('Index reindexing'));
            await this.pending?.catch(() => { });
            if (this.active.size) {
                this.paused = false;
                this.publish({ paused: false, phase: 'dirty' });
                throw new Error('Wait for active searches before reindexing');
            }
            transaction(this.db, () => { this.db.prepare("DELETE FROM meta WHERE key IN ('semanticReady','annReady')").run(); });
            this.paused = false;
            this.publish({ phase: 'reindexing', paused: false, refreshKind: 'reindex', semantic: this.config.semantic ? 'pending' : 'disabled', semanticReason: null, embedding: this.config.embed ? 'pending' : 'disabled', updatedAt: null, lastFullAt: null });
            await this.refresh({ full: true });
            this.publish({ refreshKind: 'reindex', reindexedAt: new Date().toISOString() });
            return this.status();
        }
        if (action === 'reclassify') {
            if (this.paused)
                throw new Error('Index is paused; resume before reclassifying');
            if (this.pending)
                throw new Error('An index refresh is still running; wait for it to finish');
            return await this.reclassify();
        }
        if (this.paused)
            throw new Error('Index is paused; resume before refreshing');
        this.refresh({ full: true, queue: true }).catch(() => { });
        return this.status();
    }
    removeFile(rel) { this.db.prepare('DELETE FROM lexical WHERE rowid IN (SELECT rowid FROM chunks WHERE path=?)').run(rel); this.db.prepare('DELETE FROM files WHERE path=?').run(rel); this.db.prepare('DELETE FROM fileSignatures WHERE path=?').run(rel); }
    writeFile(rel, source, parsed) {
        transaction(this.db, () => this.writeFileRecords(rel, source, parsed));
    }
    writeFileRecords(rel, source, parsed) {
        const db = this.db;
        this.removeFile(rel);
        db.prepare('INSERT INTO files VALUES(?,?,?,?,?,?)').run(rel, source.hash, source.bytes, source.lines, parsed.parser, parsed.parseErrors);
        const chunk = db.prepare('INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?)'), fts = db.prepare('INSERT INTO lexical(rowid,id,paths,names,body) VALUES(?,?,?,?,?)'), symbol = db.prepare('INSERT INTO symbols VALUES(?,?,?,?,?,?)'), imp = db.prepare('INSERT OR IGNORE INTO imports VALUES(?,?,?)');
        for (const c of parsed.chunks) {
            const code = redact(c.code);
            const id = sha(`${rel}\0${c.start}\0${c.end}\0${code}`);
            const key = sha(sourceInput({ ...c, code, path: rel }));
            const row = chunk.run(id, rel, c.start, c.end, c.symbol, c.kind, code, Number(c.truncated), key);
            fts.run(row.lastInsertRowid, id, tokens(rel).join(' '), tokens(c.symbol).join(' '), tokens(code).join(' '));
        }
        for (const s of parsed.symbols)
            symbol.run(rel, s.name, s.qualified, s.kind, s.start, s.end);
        for (const spec of parsed.imports)
            imp.run(rel, spec, importBase(rel, spec));
        db.prepare('INSERT OR REPLACE INTO fileSignatures VALUES(?,?,?)').run(rel, classificationSignature(parsed), new Date().toISOString());
    }
    async reconcile(signal, full = true) {
        const db = this.db;
        this.publish({ phase: 'discovering', refreshKind: full ? 'full' : 'incremental', error: null, processed: 0, discovered: 0, changed: 0, deleted: 0, skipped: 0 });
        const dirty = new Set(this.db.prepare('SELECT path FROM dirty').all().map(r => r.path));
        this.db.exec('DELETE FROM dirty');
        const files = await discover(this.root, this.config.excludes, signal);
        if (files.length > this.config.limits.files)
            throw new Error('File budget exceeded; narrow exclusions');
        // Optional grammar loading: failures leave the extension on the
        // synchronous heuristic fallback and never fail the refresh.
        await prepareLanguages(files, signal);
        const old = new Map(db.prepare('SELECT * FROM files').all().map(f => [f.path, f]));
        const present = new Set(files);
        let bytes = 0, lines = 0, processed = 0, changed = 0, deleted = 0, skipped = 0, chunkCount = this.s.chunks, semanticInvalid = false;
        this.s.skipReasons = {};
        const invalidateSemantic = () => { if (semanticInvalid)
            return; semanticInvalid = true; this.generation++; transaction(db, () => { db.exec('DELETE FROM edges'); db.prepare("DELETE FROM meta WHERE key='semanticReady'").run(); }); this.publish({ semantic: this.config.semantic ? 'pending' : 'disabled', edges: 0 }); };
        this.publish({ phase: 'parsing', discovered: files.length });
        // Purge records that are absent or excluded before processing changed source.
        const gone = [...old.keys()].filter(f => !present.has(f));
        if (gone.length)
            invalidateSemantic();
        transaction(db, () => { for (const f of gone) {
            this.removeFile(f);
            old.delete(f);
            deleted++;
        } });
        chunkCount = db.prepare('SELECT count(*) n FROM chunks').get().n;
        const dirtyParents = new Set();
        for (const p of dirty) {
            dirtyParents.add(p);
        }
        const isDirty = rel => { let p = rel; while (p && p !== '.') {
            if (dirtyParents.has(p))
                return true;
            const next = path.posix.dirname(p);
            if (next === p)
                break;
            p = next;
        } return false; };
        const addBudget = (b, l) => { bytes += b; lines += l; if (bytes > this.config.limits.sourceBytes || lines > this.config.limits.lines)
            throw new Error(`Source budget exceeded (lines ${lines}/${this.config.limits.lines}, bytes ${bytes}/${this.config.limits.sourceBytes}, processed ${processed}); index is partial, narrow exclusions or raise APEX_V2_MAX_LINES/APEX_V2_MAX_SOURCE_BYTES`); };
        // Group writes into one durable commit per batch instead of one fsync per file.
        const BATCH = 64;
        let batch = [];
        const flush = () => { if (!batch.length)
            return; const pending = batch;
            batch = [];
            transaction(db, () => { for (const p of pending)
                this.writeFileRecords(p.rel, p.source, p.parsed); }); };
        for (const rel of files) {
            checkAbort(signal);
            let source;
            const stored = old.get(rel);
            if (!full && stored && !isDirty(rel)) {
                addBudget(stored.bytes, stored.lines);
                processed++;
                if (processed % 128 === 0) {
                    this.publish({ processed, changed, deleted, skipped, skipReasons: { ...this.s.skipReasons } });
                    await yieldLoop();
                }
                continue;
            }
            try {
                source = await safeRead(this.root, rel, this.config.excludes, signal);
            }
            catch (e) {
                checkAbort(signal);
                flush();
                if (old.has(rel)) {
                    invalidateSemantic();
                    transaction(db, () => this.removeFile(rel));
                    deleted++;
                    chunkCount = db.prepare('SELECT count(*) n FROM chunks').get().n;
                }
                const reason = skipReason(e);
                this.s.skipReasons[reason] = (this.s.skipReasons[reason] ?? 0) + 1;
                skipped++;
                processed++;
                this.publish({ processed, deleted, skipped, skipReasons: { ...this.s.skipReasons } });
                continue;
            }
            addBudget(source.bytes, source.lines);
            if (old.get(rel)?.hash !== source.hash) {
                invalidateSemantic();
                const parsed = parse(rel, source.raw);
                const oldChunks = db.prepare('SELECT count(*) n FROM chunks WHERE path=?').get(rel).n;
                const nextChunks = chunkCount - oldChunks + parsed.chunks.length;
                if (nextChunks > this.config.limits.chunks)
                    throw new Error(`Chunk budget exceeded (${nextChunks}/${this.config.limits.chunks}); index is partial`);
                batch.push({ rel, source, parsed });
                chunkCount += parsed.chunks.length - oldChunks;
                changed++;
                if (batch.length >= BATCH)
                    flush();
            }
            processed++;
            if (processed % 16 === 0 || processed === files.length) {
                this.publish({ processed, changed, deleted, skipped, skipReasons: { ...this.s.skipReasons } });
                await yieldLoop();
            }
        }
        flush();
        this.counts();
        this.publish({ processed, changed, deleted, skipped, skipReasons: { ...this.s.skipReasons }, phase: 'lexical-ready', revision: await revision(this.root, signal), updatedAt: new Date().toISOString(), ...(full ? { lastFullAt: new Date().toISOString() } : {}) });
        if (this.config.semantic && !db.prepare("SELECT value FROM meta WHERE key='semanticReady'").get()) {
            this.publish({ phase: 'relationships', semantic: 'building' });
            try {
                const result = await compileRelationships(this.root, db.prepare('SELECT path,hash,bytes FROM files ORDER BY path').all(), this.config.excludes, signal, this.config.semanticLimits);
                checkAbort(signal);
                transaction(db, () => { db.exec('DELETE FROM edges'); const insert = db.prepare('INSERT OR IGNORE INTO edges VALUES(?,?,?,?,?,?)'); for (const e of result.edges)
                    insert.run(e.from, e.fromLine, e.to, e.toLine, e.symbol, e.kind); if (['ready', 'partial', 'bounded', 'unavailable'].includes(result.state))
                    db.prepare("INSERT OR REPLACE INTO meta VALUES('semanticReady',?)").run(JSON.stringify({ state: result.state, reason: result.reason })); });
                this.generation++;
                this.counts();
                this.publish({ semantic: result.state, semanticReason: result.reason ?? null });
                if (result.state === 'dirty')
                    this.fullRequested = true;
            }
            catch (e) {
                checkAbort(signal);
                this.publish({ semantic: 'degraded', semanticReason: summarizeError(e) });
            }
        }
        else if (this.config.semantic) {
            const stored = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='semanticReady'").get().value);
            this.publish({ semantic: stored.state, semanticReason: stored.reason });
        }
        if (this.config.embed) {
            try {
                await this.fillVectors(signal);
                await this.ensureAnn(signal);
            }
            catch (e) {
                checkAbort(signal);
                this.counts();
                this.publish({ embedding: 'degraded', phase: 'degraded', error: summarizeError(e) });
                return this.status();
            }
        }
        this.counts();
        this.publish({ phase: skipped || this.s.parseErrors || this.s.dirtyFiles || ['dirty', 'degraded', 'partial', 'bounded', 'unavailable'].includes(this.s.semantic) ? 'partial' : 'ready', embedding: this.config.embed ? (this.s.embedding === 'over-budget' ? 'over-budget' : 'ready') : 'disabled', skipReasons: { ...this.s.skipReasons }, updatedAt: new Date().toISOString() });
        return this.status();
    }
    /**
     * Reclassify: re-read every eligible file, re-run parser/grammar detection,
     * and rewrite only records whose content hash or parsed structure changed.
     * Unchanged chunks keep their embeddings; semantic edges are rebuilt when
     * anything changed. This is the targeted operation for installing a grammar,
     * bumping a parser profile, or repairing a partial derived index.
     */
    async reclassify({ prefix = null } = {}, signal = this.controller.signal) {
        if (this.closed)
            throw new Error('Index closed');
        if (this.paused)
            throw new Error('Index is paused; resume before reclassifying');
        if (this.pending)
            throw new Error('An index refresh is still running; wait for it to finish');
        const scope = prefix ? validatePrefix(String(prefix)) : null;
        const inside = p => !scope || p === scope || p.startsWith(scope + '/');
        this.s.skipReasons = {};
        this.publish({ phase: 'reclassifying', refreshKind: 'reclassify', error: null, processed: 0, discovered: 0, changed: 0, deleted: 0, skipped: 0, reclassified: 0, unchanged: 0, skipReasons: {} });
        const files = (await discover(this.root, this.config.excludes, signal)).filter(inside);
        this.publish({ discovered: files.length });
        const old = new Map(this.db.prepare('SELECT * FROM files').all().map(f => [f.path, f]));
        const signatures = new Map(this.db.prepare('SELECT path,signature FROM fileSignatures').all().map(r => [r.path, r.signature]));
        const present = new Set(files);
        let processed = 0, changed = 0, deleted = 0, skipped = 0, reclassified = 0, unchanged = 0;
        const invalidateSemantic = () => { this.generation++; transaction(this.db, () => { this.db.exec('DELETE FROM edges'); this.db.prepare("DELETE FROM meta WHERE key='semanticReady'").run(); }); this.publish({ semantic: this.config.semantic ? 'pending' : 'disabled', edges: 0 }); };
        const gone = [...old.keys()].filter(p => inside(p) && !present.has(p));
        if (gone.length)
            invalidateSemantic();
        transaction(this.db, () => { for (const p of gone) { this.removeFile(p); old.delete(p); deleted++; } });
        const BATCH = 64;
        let batch = [];
        const flush = () => { if (!batch.length) return; const pending = batch; batch = []; transaction(this.db, () => { for (const item of pending) this.writeFileRecords(item.rel, item.source, item.parsed); }); };
        for (const rel of files) {
            checkAbort(signal);
            let source;
            try {
                source = await safeRead(this.root, rel, this.config.excludes, signal);
            }
            catch (e) {
                checkAbort(signal);
                if (old.has(rel)) {
                    invalidateSemantic();
                    transaction(this.db, () => this.removeFile(rel));
                    old.delete(rel);
                    deleted++;
                }
                const reason = skipReason(e);
                this.s.skipReasons[reason] = (this.s.skipReasons[reason] ?? 0) + 1;
                skipped++; processed++;
                this.publish({ processed, changed, deleted, skipped, reclassified, unchanged, skipReasons: { ...this.s.skipReasons } });
                continue;
            }
            const previous = old.get(rel);
            const parsed = parse(rel, source.raw);
            const signature = classificationSignature(parsed);
            if (previous && previous.hash === source.hash && signatures.get(rel) === signature) {
                unchanged++; processed++;
                if (processed % 256 === 0) {
                    this.publish({ processed, changed, deleted, skipped, reclassified, unchanged, skipReasons: { ...this.s.skipReasons } });
                    await yieldLoop();
                }
                continue;
            }
            if (previous)
                invalidateSemantic();
            batch.push({ rel, source, parsed });
            old.set(rel, { ...previous, hash: source.hash, bytes: source.bytes, lines: source.lines, parser: parsed.parser, errors: parsed.parseErrors });
            changed++; reclassified++;
            if (batch.length >= BATCH)
                flush();
            processed++;
            if (processed % 16 === 0 || processed === files.length) {
                this.publish({ processed, changed, deleted, skipped, reclassified, unchanged, skipReasons: { ...this.s.skipReasons } });
                await yieldLoop();
            }
        }
        flush();
        this.counts();
        if (this.config.semantic && (reclassified > 0 || !this.db.prepare("SELECT value FROM meta WHERE key='semanticReady'").get())) {
            this.publish({ semantic: 'building' });
            try {
                const result = await compileRelationships(this.root, this.db.prepare('SELECT path,hash,bytes FROM files ORDER BY path').all(), this.config.excludes, signal, this.config.semanticLimits);
                checkAbort(signal);
                transaction(this.db, () => {
                    this.db.exec('DELETE FROM edges');
                    const insert = this.db.prepare('INSERT OR IGNORE INTO edges VALUES(?,?,?,?,?,?)');
                    for (const e of result.edges)
                        insert.run(e.from, e.fromLine, e.to, e.toLine, e.symbol, e.kind);
                    if (['ready', 'partial', 'bounded', 'unavailable'].includes(result.state))
                        this.db.prepare("INSERT OR REPLACE INTO meta VALUES('semanticReady',?)").run(JSON.stringify({ state: result.state, reason: result.reason }));
                });
                this.generation++;
                this.counts();
                this.publish({ semantic: result.state, semanticReason: result.reason ?? null });
                if (result.state === 'dirty')
                    this.fullRequested = true;
            }
            catch (e) {
                checkAbort(signal);
                this.publish({ semantic: 'degraded', semanticReason: summarizeError(e) });
            }
        }
        else if (this.config.semantic) {
            const stored = JSON.parse(this.db.prepare("SELECT value FROM meta WHERE key='semanticReady'").get().value);
            this.publish({ semantic: stored.state, semanticReason: stored.reason });
        }
        if (this.config.embed) {
            try {
                await this.fillVectors(signal);
                await this.ensureAnn(signal);
            }
            catch (e) {
                checkAbort(signal);
                this.counts();
                this.publish({ embedding: 'degraded', phase: 'degraded', error: summarizeError(e) });
                return this.status();
            }
        }
        this.counts();
        const now = new Date().toISOString();
        const phase = skipped || this.s.parseErrors || this.s.dirtyFiles || ['dirty', 'degraded', 'partial', 'bounded', 'unavailable'].includes(this.s.semantic) ? 'partial' : 'ready';
        this.publish({ phase, embedding: this.config.embed ? (this.s.embedding === 'over-budget' ? 'over-budget' : 'ready') : 'disabled', skipReasons: { ...this.s.skipReasons }, updatedAt: now, lastReclassifyAt: now, discovered: files.length, processed, changed, deleted, skipped, reclassified, unchanged, refreshKind: 'reclassify' });
        return this.status();
    }
    /**
     * Reindex: force a full re-parse and rebuild the semantic/ANN derived
     * indexes. Embeddings are reused for unchanged chunks, so an embedding
     * profile change is still the operation that re-embeds; reindex is for
     * parser/semantic/ANN integrity, not model changes.
     */
    async reindex(signal = this.controller.signal) {
        if (this.closed)
            throw new Error('Index closed');
        if (this.paused)
            throw new Error('Index is paused; resume before reindexing');
        if (this.pending)
            throw new Error('An index refresh is still running; wait for it to finish');
        transaction(this.db, () => { this.db.prepare("DELETE FROM meta WHERE key IN ('semanticReady','annReady')").run(); });
        this.publish({ phase: 'reindexing', refreshKind: 'reindex', error: null, semantic: this.config.semantic ? 'pending' : 'disabled', semanticReason: null, embedding: this.config.embed ? 'pending' : 'disabled', updatedAt: null, lastFullAt: null });
        await this.refresh({ full: true });
        this.publish({ refreshKind: 'reindex', reindexedAt: new Date().toISOString() });
        return this.status();
    }
    async fillVectors(signal) {
        const cfg = this.config.embed, db = this.db;
        this.publish({ phase: 'embedding', embedding: 'building' });
        // Only live keys are retained. Reuse vectors for unchanged chunks inside this worktree.
        db.prepare('DELETE FROM embeddings WHERE profile=? AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.embed_key=embeddings.key)').run(cfg.profile);
        db.prepare('DELETE FROM vector_clusters WHERE profile=? AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.embed_key=vector_clusters.key)').run(cfg.profile);
        if (this.s.chunks > cfg.maxVectors) {
            // Dense retrieval is unavailable at this corpus size; say so instead of pretending vectors are ready.
            this.publish({ embedding: 'over-budget', phase: 'ready' });
            return;
        }
        const select = db.prepare('SELECT c.* FROM chunks c WHERE NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.profile=? AND e.key=c.embed_key) GROUP BY c.embed_key LIMIT ?');
        const insert = db.prepare('INSERT OR REPLACE INTO embeddings VALUES(?,?,?,?)');
        while (true) {
            checkAbort(signal);
            const batch = select.all(cfg.profile, cfg.batch);
            if (!batch.length)
                break;
            const vectors = await embed(cfg, batch.map(c => cfg.docPrefix + sourceInput(c)), signal, event => this.publish({ embeddingDevice: event.device }));
            checkAbort(signal);
            transaction(db, () => batch.forEach((c, i) => insert.run(cfg.profile, c.embed_key, vectors[i], sketchVector(vectors[i]))));
            this.counts();
            this.publish();
            await yieldLoop();
        }
    }
    async map({ limit = 20 } = {}, signal) { return this.track(signal, async (s) => { const membership = new Set(await discover(this.root, this.config.excludes, s)); const rows = this.db.prepare('SELECT path,parser,lines FROM files ORDER BY path LIMIT ?').all(Math.max(1, Math.min(50, Number(limit) || 20))); const out = []; for (const row of rows) {
        checkAbort(s);
        const live = membership.has(row.path) ? await this.validFile(row.path, s) : null;
        if (live)
            out.push({ ...row, hash: live.hash });
    } return { status: this.status(), files: out, note: 'Bounded, source-verified repository sample, not a complete inventory.' }; }); }
    async outline({ path: rel, prefix = null, limit = 20 } = {}, signal) {
        return this.track(signal, async (s) => {
            const max = Math.max(1, Math.min(50, Number(limit) || 20));
            if (rel !== undefined && rel !== null && rel !== '') {
                const target = validatePrefix(String(rel).replace(/\/+$/, ''));
                // A directory is a scope, not a file: fall through to the bounded inventory.
                if (!this.db.prepare('SELECT 1 FROM files WHERE path=? LIMIT 1').get(target) && this.db.prepare('SELECT 1 FROM files WHERE substr(path,1,length(?)+1)=?||\'/\' LIMIT 1').get(target, target))
                    return this.outlineInventory(target, max);
                const live = await this.validFile(target, s);
                if (!live)
                    throw new Error('File is not indexed or changed; refresh first');
                const file = this.db.prepare('SELECT path,parser,lines,hash FROM files WHERE path=?').get(target);
                const symbols = this.db.prepare('SELECT name,qualified,kind,start,end FROM symbols WHERE path=? ORDER BY start,end LIMIT ?').all(target, max * 20);
                const imports = this.db.prepare('SELECT spec,base FROM imports WHERE path=? ORDER BY spec LIMIT 200').all(target);
                const chunks = this.db.prepare('SELECT count(*) n FROM chunks WHERE path=?').get(target).n;
                return { path: target, file, chunks, symbols, imports, note: 'Outline only; source was hash-verified and is not returned.' };
            }
            return this.outlineInventory(prefix ? validatePrefix(prefix) : null, max);
        });
    }
    outlineInventory(scope, max) {
        const rows = this.db.prepare(`SELECT path,parser,lines FROM files WHERE (? IS NULL OR path=? OR substr(path,1,length(?)+1)=?||'/') ORDER BY path LIMIT ?`).all(scope, scope, scope, scope, max + 1);
        const truncated = rows.length > max;
        return { prefix: scope, files: rows.slice(0, max).map(r => ({ ...r, symbols: this.db.prepare('SELECT name,kind,start FROM symbols WHERE path=? ORDER BY start LIMIT 40').all(r.path) })), truncated, note: 'Bounded workspace outline; narrow with prefix for very large repositories.' };
    }
    async refactor({ symbol, prefix = null, limit = 20 } = {}, signal) {
        return this.track(signal, async (s) => {
            const name = cleanQuery(symbol).replace(/\(\)$/, '');
            const scope = prefix ? validatePrefix(prefix) : null;
            const inside = p => !scope || p === scope || p.startsWith(scope + '/');
            const maxFiles = Math.max(1, Math.min(100, (Number(limit) || 20) * 5));
            const validity = new Map();
            const isValid = async p => { if (!validity.has(p)) validity.set(p, Boolean(await this.validFile(p, s))); return validity.get(p); };
            const definitions = [];
            for (const row of this.db.prepare('SELECT path,name,qualified,kind,start,end FROM symbols WHERE name=? COLLATE NOCASE OR qualified=? COLLATE NOCASE ORDER BY path,start LIMIT 200').all(name, name)) {
                if (!inside(row.path) || !await isValid(row.path))
                    continue;
                definitions.push(row);
                if (definitions.length >= maxFiles)
                    break;
            }
            const byFile = new Map();
            for (const edge of this.db.prepare('SELECT source AS path,source_line AS line,target AS targetPath,target_line AS targetLine,kind FROM edges WHERE symbol=? COLLATE NOCASE ORDER BY source,source_line LIMIT 2000').all(name)) {
                if (!inside(edge.path) || !await isValid(edge.path))
                    continue;
                const entry = byFile.get(edge.path) ?? { path: edge.path, count: 0, lines: [], kinds: new Set() };
                entry.count++;
                if (entry.lines.length < 40)
                    entry.lines.push(edge.line);
                entry.kinds.add(edge.kind);
                byFile.set(edge.path, entry);
            }
            const references = [...byFile.values()].slice(0, maxFiles).map(e => ({ path: e.path, count: e.count, lines: [...new Set(e.lines)].sort((a, b) => a - b), kinds: [...e.kinds].sort() }));
            const importers = new Map();
            for (const file of new Set(definitions.map(d => d.path)))
                for (const [target, reason] of this.neighbors(file, true, false))
                    if (inside(target) && await isValid(target))
                        importers.set(target, reason);
            const isTest = p => /(?:^|\/)(?:test|tests|__tests__|spec)\//i.test(p) || /\.(?:test|spec)\.[^/]+$/i.test(p);
            const related = new Set([...references.map(r => r.path), ...importers.keys(), ...definitions.map(d => d.path)]);
            const tests = new Set();
            for (const file of [...related].slice(0, 200)) {
                if (isTest(file))
                    tests.add(file);
                for (const [target] of this.neighbors(file, true, false))
                    if (isTest(target) && inside(target) && tests.size < 50)
                        tests.add(target);
            }
            const testFiles = [...tests].sort();
            const refCount = references.reduce((n, r) => n + r.count, 0);
            const risk = definitions.length === 0
                ? { level: 'unknown', reason: 'No indexed definition found' }
                : refCount > 100 || references.length > 20
                    ? { level: 'high', reason: 'Many reference sites; refactor in small verified steps' }
                    : refCount > 20 || references.length > 5
                        ? { level: 'medium', reason: 'Several reference sites; verify each file' }
                        : { level: 'low', reason: 'Few reference sites' };
            const steps = [
                `Confirm rename scope: ${definitions.length} definition(s) and ${refCount} reference(s) across ${references.length} file(s).`,
                ...(importers.size ? [`Update ${importers.size} importing module(s) if the exported name changes.`] : []),
                ...(testFiles.length ? [`Run related tests: ${testFiles.slice(0, 8).join(', ')}${testFiles.length > 8 ? '…' : ''}.`] : ['No related test file was detected; locate coverage before renaming.']),
                'Apply edits file by file and keep the old symbol until every reference compiles.',
                'Re-run apex_impact and the test suite after the rename.',
            ];
            return { symbol: name, prefix: scope, definitions: definitions.slice(0, maxFiles), references, importers: [...importers].map(([path, reason]) => ({ path, reason })), tests: testFiles, risk, steps, truncated: byFile.size > maxFiles, note: 'Read-only refactor plan from compiler edges and imports; verify each site before editing.' };
        });
    }
    async validFile(rel, signal) { const stored = this.db.prepare('SELECT hash FROM files WHERE path=?').get(rel); if (!stored)
        return null; try {
        const live = await safeRead(this.root, rel, this.config.excludes, signal);
        return live.hash === stored.hash ? live : null;
    }
    catch {
        checkAbort(signal);
        return null;
    } }
    exact(query, limit, prefix = null) {
        const q = query.replace(/\(\)$/, '');
        const scope = "(? IS NULL OR c.path=? OR substr(c.path,1,length(?)+1)=?||'/')", params = [prefix, prefix, prefix, prefix];
        const sql = `SELECT DISTINCT c.id FROM symbols s JOIN chunks c ON c.path=s.path AND c.start<=s.start AND c.end>=s.start WHERE (s.name=? COLLATE NOCASE OR s.qualified=? COLLATE NOCASE) AND ${scope} ORDER BY c.path,c.start,c.id LIMIT ?`;
        const found = this.db.prepare(sql).all(q, q, ...params, limit).map(r => r.id);
        const byPath = this.db.prepare(`SELECT c.id FROM chunks c WHERE c.path=? AND ${scope} ORDER BY c.start LIMIT ?`).all(q, ...params, limit).map(r => r.id);
        return [...new Set([...found, ...byPath])];
    }
    lexical(query, limit, prefix = null) { const expr = matchExpr(query); if (!expr)
        return []; return this.db.prepare(`SELECT lexical.id FROM lexical JOIN chunks c ON c.rowid=lexical.rowid WHERE lexical MATCH ? AND (? IS NULL OR c.path=? OR substr(c.path,1,length(?)+1)=?||'/') ORDER BY bm25(lexical,0,3,5,1),lexical.id LIMIT ?`).all(expr, prefix, prefix, prefix, prefix, limit).map(r => r.id); }
    literal(query, limit, prefix = null) { const q = query.replace(/^(["'])(.*)\1$/, '$2'); if (!q)
        return []; return this.db.prepare(`SELECT id FROM chunks WHERE instr(code,?)>0 AND (? IS NULL OR path=? OR substr(path,1,length(?)+1)=?||'/') ORDER BY path,start,id LIMIT ?`).all(q, prefix, prefix, prefix, prefix, limit).map(r => r.id); }
    annCentroids(profile) {
        const row = this.db.prepare('SELECT vector FROM vector_centroids WHERE profile=? AND id=0').get(profile);
        return row ? decodeCentroids(row.vector) : [];
    }
    async ensureAnn(signal) {
        const cfg = this.config.embed;
        if (!cfg || !this.config.ann)
            return;
        const db = this.db;
        db.prepare('DELETE FROM vector_clusters WHERE profile=? AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.profile=vector_clusters.profile AND e.key=vector_clusters.key)').run(cfg.profile);
        const total = db.prepare('SELECT count(*) n FROM embeddings WHERE profile=?').get(cfg.profile).n;
        if (total < ANN_MIN_VECTORS)
            return;
        let meta = null;
        try {
            const raw = db.prepare("SELECT value FROM meta WHERE key='annReady'").get()?.value;
            meta = raw ? JSON.parse(raw) : null;
        }
        catch { /* a corrupt marker simply forces a rebuild */ }
        const centroids = db.prepare('SELECT count(*) n FROM vector_centroids WHERE profile=?').get(cfg.profile).n;
        const clusters = db.prepare('SELECT count(*) n FROM vector_clusters WHERE profile=?').get(cfg.profile).n;
        const valid = meta && meta.profile === cfg.profile && meta.dimension === cfg.dimension && meta.projection === PROJECTION_DIM;
        if (!centroids || !valid || total > meta.count * 1.5 || total < meta.count * 0.6)
            await this.rebuildAnn(cfg, total, signal);
        else if (clusters !== total)
            await this.assignAnn(cfg, signal);
    }
    async rebuildAnn(cfg, total, signal) {
        const db = this.db, stride = Math.max(1, Math.floor(total / ANN_SAMPLE));
        const sample = db.prepare('SELECT sketch FROM embeddings WHERE profile=? AND rowid % ? = 0 LIMIT ?').all(cfg.profile, stride, ANN_SAMPLE);
        const points = sample.map(row => projectSketch(row.sketch, cfg.dimension));
        if (!points.length)
            return;
        const k = Math.max(1, Math.min(ANN_MAX_CLUSTERS, Math.round(Math.sqrt(points.length))));
        const centroids = kmeans(points, k, 6);
        transaction(db, () => {
            db.prepare('DELETE FROM vector_clusters WHERE profile=?').run(cfg.profile);
            db.prepare('DELETE FROM vector_centroids WHERE profile=?').run(cfg.profile);
            db.prepare('INSERT INTO vector_centroids VALUES(?,0,?)').run(cfg.profile, encodeCentroids(centroids));
        });
        await this.assignAnn(cfg, signal);
        db.prepare("INSERT OR REPLACE INTO meta VALUES('annReady',?)").run(JSON.stringify({ profile: cfg.profile, dimension: cfg.dimension, projection: PROJECTION_DIM, count: total, k: centroids.length, builtAt: new Date().toISOString() }));
    }
    async assignAnn(cfg, signal) {
        const db = this.db, centroids = this.annCentroids(cfg.profile);
        if (!centroids.length)
            return;
        const insert = db.prepare('INSERT OR REPLACE INTO vector_clusters VALUES(?,?,?)');
        const page = db.prepare('SELECT e.rowid rid,e.key,e.sketch FROM embeddings e LEFT JOIN vector_clusters v ON v.profile=e.profile AND v.key=e.key WHERE e.profile=? AND v.key IS NULL AND e.rowid>? ORDER BY e.rowid LIMIT ?');
        let cursor = 0;
        while (true) {
            checkAbort(signal);
            const rows = page.all(cfg.profile, cursor, 512);
            if (!rows.length)
                break;
            const assigned = [];
            for (const row of rows) {
                cursor = row.rid;
                assigned.push([row.key, nearestCentroid(projectSketch(row.sketch, cfg.dimension), centroids)]);
            }
            transaction(db, () => { for (const [key, cluster] of assigned)
                insert.run(cfg.profile, key, cluster); });
            await yieldLoop();
        }
        const total = db.prepare('SELECT count(*) n FROM embeddings WHERE profile=?').get(cfg.profile).n;
        const raw = db.prepare("SELECT value FROM meta WHERE key='annReady'").get()?.value;
        if (raw) {
            try {
                const meta = JSON.parse(raw);
                if (meta.profile === cfg.profile) {
                    meta.count = total;
                    db.prepare("INSERT OR REPLACE INTO meta VALUES('annReady',?)").run(JSON.stringify(meta));
                }
            }
            catch { /* rebuilt on the next ensure */ }
        }
    }
    async scanSketchCandidates(qSketch, cfg, total, signal, prefix, limit) {
        const db = this.db, scope = "(? IS NULL OR c.path=? OR substr(c.path,1,length(?)+1)=?||'/')", params = [prefix, prefix, prefix, prefix];
        const candidateLimit = Math.min(512, Math.max(64, limit * 8));
        // Stream int8 sketches with keyset pagination: memory stays bounded by a
        // page plus the candidate list, independent of workspace vector count.
        const page = db.prepare(`SELECT c.rowid rid,c.embed_key key,e.sketch FROM chunks c JOIN embeddings e ON e.key=c.embed_key AND e.profile=? WHERE ${scope} AND c.rowid>? ORDER BY c.rowid LIMIT ?`);
        let cursor = 0, seen = 0, incomplete = false, best = [], keys = new Set();
        while (true) {
            checkAbort(signal);
            const rows = page.all(cfg.profile, ...params, cursor, 1024);
            if (!rows.length)
                break;
            for (const row of rows) {
                cursor = row.rid;
                seen++;
                if (!row.sketch) {
                    incomplete = true;
                    continue;
                }
                if (keys.has(row.key))
                    continue;
                keys.add(row.key);
                best.push({ key: row.key, score: sketchCosine(qSketch, row.sketch) });
            }
            if (best.length > candidateLimit * 4) {
                best.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
                best = best.slice(0, candidateLimit);
            }
            await yieldLoop();
        }
        if (incomplete || seen !== total)
            return null;
        best.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
        return best.slice(0, candidateLimit).map(x => x.key);
    }
    async rescoreCandidates(queryVector, keys, cfg, signal, prefix, top) {
        if (!keys.length)
            return [];
        const db = this.db, scope = "(? IS NULL OR c.path=? OR substr(c.path,1,length(?)+1)=?||'/')", scored = [];
        for (let offset = 0; offset < keys.length; offset += 400) {
            checkAbort(signal);
            const batch = keys.slice(offset, offset + 400);
            const rows = db.prepare(`SELECT c.id,c.embed_key key,e.vector FROM chunks c JOIN embeddings e ON e.key=c.embed_key AND e.profile=? WHERE e.key IN (${batch.map(() => '?').join(',')}) AND ${scope}`).all(cfg.profile, ...batch, prefix, prefix, prefix, prefix);
            for (const row of rows)
                scored.push({ id: row.id, score: cosine(queryVector, row.vector) });
            if (scored.length > top * 4) {
                scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
                scored.splice(top);
            }
            await yieldLoop();
        }
        scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
        return scored.slice(0, top);
    }
    async dense(query, limit, signal, prefix = null) {
        const cfg = this.config.embed;
        if (!cfg)
            return { ids: [], note: 'disabled' };
        const db = this.db, scope = "(? IS NULL OR c.path=? OR substr(c.path,1,length(?)+1)=?||'/')", params = [prefix, prefix, prefix, prefix];
        const total = db.prepare(`SELECT count(*) n FROM chunks c WHERE ${scope}`).get(...params).n;
        if (!total)
            return { ids: [], note: 'empty workspace' };
        if (total > cfg.maxVectors)
            return { ids: [], note: 'unavailable or over budget' };
        let fallback = null;
        const [q] = await embed(cfg, [cfg.queryPrefix + query], signal, event => { fallback = event.device; });
        const qSketch = sketchVector(q);
        const embedded = db.prepare(`SELECT count(*) n FROM chunks c JOIN embeddings e ON e.key=c.embed_key AND e.profile=? WHERE ${scope}`).get(cfg.profile, ...params).n;
        if (embedded !== total)
            return { ids: [], note: 'incomplete or index changed during query' };
        let keys = null, route = 'int8';
        if (this.config.ann && total >= ANN_MIN_VECTORS) {
            const centroids = this.annCentroids(cfg.profile);
            if (centroids.length) {
                const requested = Number.isInteger(this.config.annProbes) ? this.config.annProbes : Math.max(4, Math.ceil(centroids.length / 8));
                const probes = nearestCentroids(projectSketch(qSketch, cfg.dimension), centroids, Math.max(1, Math.min(requested, centroids.length)));
                const rows = db.prepare(`SELECT DISTINCT v.key FROM vector_clusters v JOIN chunks c ON c.embed_key=v.key WHERE v.profile=? AND v.cluster IN (${probes.map(() => '?').join(',')}) AND ${scope}`).all(cfg.profile, ...probes, ...params);
                const candidates = new Set(rows.map(row => row.key));
                if (candidates.size >= 32 && candidates.size <= total * 0.6) {
                    keys = [...candidates];
                    route = 'ivf';
                }
            }
        }
        if (!keys) {
            keys = await this.scanSketchCandidates(qSketch, cfg, total, signal, prefix, limit);
            if (!keys)
                return { ids: [], note: 'incomplete or index changed during query' };
        }
        const scored = await this.rescoreCandidates(q, keys, cfg, signal, prefix, Math.max(64, limit * 8));
        return { ids: scored.slice(0, limit).map(x => x.id), note: `${route} prefilter (${keys.length}/${total}) + exact rescore${fallback ? `; ${fallback} fallback after inference failure` : ''}` };
    }
    resolveBase(base) { if (!base)
        return null; const exts = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '/index.ts', '/index.tsx', '/index.js', '/index.jsx']; const variants = [...new Set([base, ...(/\.[cm]?js$/.test(base) ? [base.replace(/\.[cm]?js$/, '')] : [])].flatMap(b => exts.map(x => b + x)))]; const get = this.db.prepare('SELECT path FROM files WHERE path=?'); if (get.get(base))
        return base; const hits = variants.filter(v => get.get(v)); return hits.length === 1 ? hits[0] : null; }
    neighbors(rel, reverse = true, forward = true) {
        const db = this.db, out = new Map();
        if (forward)
            for (const r of db.prepare('SELECT base FROM imports WHERE path=? AND base IS NOT NULL LIMIT 100').all(rel)) {
                const t = this.resolveBase(r.base);
                if (t && t !== rel)
                    out.set(t, 'relative import');
            }
        if (reverse) {
            const stem = rel.replace(/\.[^.\/]+$/, '');
            const bases = [rel, stem, stem + '.js', stem + '.mjs', stem + '.cjs'];
            if (/\/index$/.test(stem))
                bases.push(stem.slice(0, -6));
            const stmt = db.prepare('SELECT path,base FROM imports WHERE base=? LIMIT 100');
            for (const base of new Set(bases))
                for (const r of stmt.all(base))
                    if (r.path !== rel && this.resolveBase(r.base) === rel)
                        out.set(r.path, 'relative importer');
        }
        return [...out].slice(0, 40);
    }
    graph(seedIds, mode, prefix = null, depth = 1) {
        const db = this.db, chunk = db.prepare('SELECT path,start,end FROM chunks WHERE id=?'), first = db.prepare("SELECT id FROM chunks WHERE path=? ORDER BY CASE WHEN symbol<>'' THEN 0 ELSE 1 END,start LIMIT 2");
        const at = db.prepare('SELECT id FROM chunks WHERE path=? AND start<=? AND end>=? ORDER BY (end-start),start LIMIT 1');
        const forward = db.prepare("SELECT target AS path,target_line AS line,kind,symbol,source_line AS origin FROM edges WHERE source=? AND source_line BETWEEN ? AND ? ORDER BY CASE kind WHEN 'compiler call' THEN 0 ELSE 1 END,target,target_line LIMIT 80");
        const reverse = db.prepare("SELECT source AS path,source_line AS line,kind,symbol,target_line AS origin FROM edges WHERE target=? AND target_line BETWEEN ? AND ? ORDER BY CASE kind WHEN 'compiler call' THEN 0 ELSE 1 END,source,source_line LIMIT 80");
        const out = new Map(), inside = p => !prefix || p === prefix || p.startsWith(prefix + '/');
        const maxDepth = Math.max(1, Math.min(3, Number(depth) || 1)), cap = maxDepth > 1 ? 160 : 80, generation = this.generation;
        const expanded = new Set();
        let frontier = seedIds.slice(0, 12);
        for (let hop = 1; hop <= maxDepth && frontier.length && out.size < cap; hop++) {
            const next = [];
            for (const id of frontier) {
                if (expanded.has(id))
                    continue;
                expanded.add(id);
                const seed = chunk.get(id);
                if (!seed)
                    continue;
                const viaHash = db.prepare('SELECT hash FROM files WHERE path=?').get(seed.path)?.hash;
                const record = (c, info) => {
                    if (!c || out.has(c.id) || out.size >= cap)
                        return;
                    out.set(c.id, { ...info, hop });
                    next.push(c.id);
                };
                const directions = [[reverse, 'reverse'], ...(mode === 'impact' ? [] : [[forward, 'forward']])];
                if (!this.pending && !this.s.dirtyFiles && ['ready', 'partial'].includes(this.s.semantic))
                    for (const [stmt, direction] of directions) {
                        for (const r of stmt.all(seed.path, seed.start, seed.end)) {
                            if (!inside(r.path))
                                continue;
                            const c = at.get(r.path, r.line, r.line);
                            if (c && c.id !== id)
                                record(c, { reason: r.kind, direction, via: seed.path, viaHash, generation, symbol: r.symbol, line: r.line, originLine: r.origin });
                            if (out.size >= cap)
                                return out;
                        }
                    }
                for (const [target, reason] of this.neighbors(seed.path, true, mode !== 'impact')) {
                    if (!inside(target))
                        continue;
                    for (const c of first.all(target))
                        record(c, { reason, via: seed.path, viaHash, generation });
                    if (out.size >= cap)
                        return out;
                }
            }
            frontier = next;
        }
        return out;
    }
    localRank(results, query, mode, exact) {
        const terms = queryTerms(query), q = query.replace(/\(\)$/, '').toLowerCase();
        const scored = results.map((r, position) => {
            let bonus = 0;
            const symbol = (r.symbol || '').toLowerCase(), base = (r.path.split('/').pop() ?? '').toLowerCase(), hay = `${r.symbol} ${r.path} ${r.code.slice(0, 2000)}`.toLowerCase();
            if (symbol === q || symbol.endsWith('.' + q))
                bonus += 6;
            if (base === q || base.startsWith(q + '.'))
                bonus += 3;
            if (r.path.toLowerCase().includes(q))
                bonus += 2;
            const covered = terms.filter(t => hay.includes(t)).length;
            if (terms.length)
                bonus += (covered / terms.length) * 1.5;
            if (r.relationship)
                bonus += 0.8;
            if (r.channels.includes('dense'))
                bonus += 0.3;
            return { r, position, score: r.score + bonus };
        });
        const protectExact = exact && !['lexical', 'dense'].includes(mode);
        scored.sort((a, b) => (protectExact ? Number(b.r.channels.includes('exact')) - Number(a.r.channels.includes('exact')) : 0) || b.score - a.score || a.position - b.position);
        return this.diversify(scored.map(x => x.r));
    }
    diversify(results) {
        const kept = [], deferred = [], perFile = new Map();
        for (const r of results) {
            const n = perFile.get(r.path) ?? 0;
            if (n < 3) {
                kept.push(r);
                perFile.set(r.path, n + 1);
            }
            else
                deferred.push(r);
        }
        return { results: [...kept, ...deferred], diversified: deferred.length };
    }
    track(signal, fn) { if (this.closed)
        return Promise.reject(new Error('Index closed')); if (this.active.size >= 4)
        return Promise.reject(new Error('Search concurrency limit reached')); const joined = AbortSignal.any([this.controller.signal, ...(signal ? [signal] : [])]); const p = Promise.resolve().then(() => fn(joined)); this.active.add(p); p.finally(() => this.active.delete(p)).catch(() => { }); return p; }
    search(input, signal) { return this.track(signal, s => this.searchInternal(input, s)); }
    async searchInternal(input, signal) {
        const started = performance.now();
        const query = cleanQuery(input.query);
        const requested = input.mode ?? 'auto';
        if (!MODES.has(requested))
            throw new Error('Invalid retrieval mode');
        const classified = classify(query, requested), mode = classified.mode, limit = Math.min(20, Math.max(1, Math.floor(Number(input.limit) || 8)));
        const depth = Math.max(1, Math.min(3, Math.floor(Number(input.depth) || 1)));
        const prefix = input.prefix ? validatePrefix(input.prefix) : null;
        const maxChars = input.maxChars === undefined ? 24000 : Number(input.maxChars);
        if (!Number.isInteger(maxChars) || maxChars < 1500 || maxChars > 40000)
            throw new Error('maxChars must be an integer from 1500 to 40000');
        const scope = weights[mode] ?? weights.hybrid, db = this.db, notes = [], lists = {};
        notes.push(`classified: ${mode} (${classified.reason})`);
        const membership = new Set(await discover(this.root, this.config.excludes, signal));
        if (scope.exact)
            lists.exact = this.exact(query, 80, prefix);
        if (scope.lexical)
            lists.lexical = this.lexical(query, 120, prefix);
        if (scope.literal)
            lists.literal = this.literal(query, 120, prefix);
        if (scope.dense) {
            try {
                const d = await this.dense(query, 120, signal, prefix);
                lists.dense = d.ids;
                notes.push('dense: ' + d.note);
            }
            catch (e) {
                checkAbort(signal);
                notes.push('dense unavailable: ' + summarizeError(e));
                lists.dense = [];
            }
        }
        if (mode === 'dense' && !lists.dense?.length)
            return { query, mode, results: [], notes, status: this.status() };
        const verifiedSeeds = [];
        if (scope.graph) {
            const seedPaths = new Map();
            const seedLookup = db.prepare('SELECT path FROM chunks WHERE id=?');
            for (const id of [...new Set([...(lists.exact ?? []), ...(lists.lexical ?? []), ...(lists.dense ?? [])])].slice(0, 24)) {
                const rel = seedLookup.get(id)?.path;
                if (!rel || !membership.has(rel))
                    continue;
                if (!seedPaths.has(rel))
                    seedPaths.set(rel, await this.validFile(rel, signal));
                if (seedPaths.get(rel))
                    verifiedSeeds.push(id);
            }
        }
        const graph = scope.graph ? this.graph(verifiedSeeds, mode, prefix, depth) : new Map();
        if (scope.graph)
            lists.graph = [...graph.keys()];
        if (depth > 1)
            notes.push(`Graph expansion depth ${depth}.`);
        const fused = new Map();
        for (const [channel, ids] of Object.entries(lists)) {
            ids.forEach((id, i) => { const row = fused.get(id) ?? { id, score: 0, channels: [] }; row.score += (scope[channel] ?? 0) / (60 + i + 1); row.channels.push(channel); fused.set(id, row); });
        }
        const lookup = db.prepare('SELECT c.*,f.hash,f.parser FROM chunks c JOIN files f ON f.path=c.path WHERE c.id=?');
        const results = [], validated = new Map();
        let stale = 0;
        for (const candidate of [...fused.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, 300)) {
            checkAbort(signal);
            const c = lookup.get(candidate.id);
            if (!c || !membership.has(c.path) || prefix && !(c.path === prefix || c.path.startsWith(prefix + '/')))
                continue;
            if (!validated.has(c.path))
                validated.set(c.path, await this.validFile(c.path, signal));
            const live = validated.get(c.path);
            if (!live || live.hash !== c.hash) {
                stale++;
                continue;
            }
            const code = live.text.split('\n').slice(c.start - 1, c.end).join('\n').slice(0, 3000);
            const exactName = query.replace(/\(\)$/, '');
            const matches = candidate.channels.includes('exact') ? db.prepare('SELECT name,qualified,start,end FROM symbols WHERE path=? AND start BETWEEN ? AND ? AND (name=? COLLATE NOCASE OR qualified=? COLLATE NOCASE) ORDER BY start LIMIT 12').all(c.path, c.start, c.end, exactName, exactName) : [];
            results.push({ matches, path: c.path, startLine: c.start, endLine: c.end, symbol: c.symbol, kind: c.kind, parser: c.parser, hash: c.hash, score: candidate.score, channels: candidate.channels, relationship: graph.get(c.id) ?? null, truncated: Boolean(c.truncated) || code.length < c.code.length, code });
            if (results.length >= Math.min(24, limit * 3))
                break;
        }
        if (!['lexical', 'dense', 'literal'].includes(mode)) {
            const ranked = this.localRank(results, query, mode, Boolean(lists.exact?.length));
            results.splice(0, results.length, ...ranked.results);
            if (ranked.diversified)
                notes.push(`diversity cap deferred ${ranked.diversified} same-file result(s)`);
        }
        // Never allow a neural model to override exact-symbol retrieval. Explicit lexical/dense modes are ablations.
        if (this.config.rerank && ['hybrid', 'context'].includes(mode) && !lists.exact?.length && results.length > 1) {
            try {
                const order = await rerank(this.config.rerank, query, results.map(r => `${r.path}\n${r.symbol}\n${r.code}`), signal);
                const sorted = order.map(i => results[i]);
                results.splice(0, results.length, ...sorted);
                const diverse = this.diversify(results);
                results.splice(0, results.length, ...diverse.results);
                notes.push('local reranker applied');
            }
            catch (e) {
                checkAbort(signal);
                notes.push('reranker bypass: ' + summarizeError(e));
            }
        }
        // Inference may take time. Verify again after reranking, before returning snippets.
        const final = [];
        const finalMembership = new Set(await discover(this.root, this.config.excludes, signal));
        let budget = Math.min(maxChars, LIMITS.output - 4000);
        const checks = new Map();
        const symbolSpan = db.prepare('SELECT qualified,start,end FROM symbols WHERE path=? AND start<=? AND end>=? ORDER BY (end-start) LIMIT 1');
        const returnedRanges = new Map();
        for (const r of results) {
            if (final.length >= limit)
                break;
            checkAbort(signal);
            if (!checks.has(r.path))
                checks.set(r.path, await this.validFile(r.path, signal));
            if (!finalMembership.has(r.path) || checks.get(r.path)?.hash !== r.hash) {
                stale++;
                continue;
            }
            if (r.relationship?.via) {
                if (!checks.has(r.relationship.via))
                    checks.set(r.relationship.via, await this.validFile(r.relationship.via, signal));
                if (!finalMembership.has(r.relationship.via) || checks.get(r.relationship.via)?.hash !== r.relationship.viaHash || r.relationship.generation !== this.generation) {
                    r.relationship = null;
                    if (r.channels.length === 1 && r.channels[0] === 'graph') {
                        stale++;
                        continue;
                    }
                }
                else {
                    delete r.relationship.generation;
                }
            }
            // A matching fragment is often only part of a large declaration. When
            // the whole enclosing symbol still fits the response budget, return it
            // so a refactor or feature edit sees the complete contract.
            let start = r.startLine, end = r.endLine;
            const span = symbolSpan.get(r.path, start, end);
            if (span && span.start <= start && span.end >= end && span.end - span.start <= 500) {
                const lines = checks.get(r.path).text.split('\n');
                const full = lines.slice(span.start - 1, span.end).join('\n');
                const overhead = JSON.stringify({ ...r, code: '' }).length;
                if (full.length <= 16000 && full.length + overhead <= budget) {
                    r.code = full;
                    r.symbol = span.qualified;
                    r.truncated = false;
                    r.expanded = true;
                    start = span.start;
                    end = span.end;
                }
            }
            const ranges = returnedRanges.get(r.path) ?? [];
            if (ranges.some(([a, b]) => a <= start && b >= end))
                continue;
            ranges.push([start, end]);
            returnedRanges.set(r.path, ranges);
            r.startLine = start;
            r.endLine = end;
            let size = JSON.stringify(r).length;
            if (size > budget && budget > 900) {
                const overhead = JSON.stringify({ ...r, code: '' }).length;
                r.code = r.code.slice(0, Math.max(0, Math.floor((budget - overhead) / 2)));
                r.truncated = true;
                size = JSON.stringify(r).length;
            }
            if (size > budget || !r.code)
                continue;
            budget -= size;
            final.push(r);
        }
        if (stale) {
            notes.push(`${stale} stale candidates discarded${this.paused ? '; index paused' : '; refresh requested'}`);
            if (!this.paused)
                this.refresh({ full: true, queue: true }).catch(() => { });
        }
        if (prefix)
            notes.push('Scope applied before candidate ranking.');
        if (this.s.phase !== 'ready')
            notes.push('Index may be incomplete or refreshing. Verify source before editing.');
        if (graph.size)
            notes.push('Compiler edges resolve declarations/calls in the bounded in-workspace TypeScript snapshot; relative imports are syntactic fallbacks. Dynamic calls and external dependencies may be absent.');
        this.publish({ lastSearch: { mode, elapsedMs: Math.round(performance.now() - started), results: final.length, stale, at: new Date().toISOString() } });
        return { query, mode, results: final, notes, status: this.status() };
    }
    async close() { if (this.closed)
        return; this.closed = true; this.controller.abort(new Error('Index closing')); clearInterval(this.timer); clearTimeout(this.debounce); this.watcher?.close(); await Promise.allSettled([...(this.pending ? [this.pending] : []), ...this.active]); try {
        this.db.close();
    }
    finally {
        await unlink(this.lock).catch(() => { });
    } }
}
