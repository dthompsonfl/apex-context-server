import { DatabaseSync } from 'node:sqlite';
import { mkdir, realpath, lstat, open, unlink, chmod } from 'node:fs/promises';
import { watch } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import path from 'node:path';
import os from 'node:os';
import { sha, LIMITS, safeRead, discover, revision, cleanQuery, redact, validatePrefix, contains } from './policy.mjs';
import { parse, parserVersion, tokens, queryTerms, importBase } from './parser.mjs';
import { embed, rerank, cosine } from './inference.mjs';
import { compileRelationships, semanticVersion } from './semantic.mjs';
const SCHEMA = 2;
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
    if (/\b(impact|break(?:ing)?|affected|dependents?|callers?|references?|used by|who calls)\b/i.test(q))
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
    if (v !== 0 && v !== 1 && v !== SCHEMA)
        throw new Error('Unsupported Apex V2 database version');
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
  CREATE TABLE IF NOT EXISTS embeddings(profile TEXT NOT NULL,key TEXT NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(profile,key));
  CREATE VIRTUAL TABLE IF NOT EXISTS lexical USING fts5(id UNINDEXED, paths, names, body, tokenize='unicode61');
  PRAGMA user_version=${SCHEMA};`);
}
function summarizeError(e) { return redact(String(e?.message ?? e)).slice(0, 250); }
function checkAbort(signal) { signal?.throwIfAborted(); }
function sourceInput(c) { return `${c.path}\n${c.symbol || ''}\n${c.code}`; }
function matchExpr(query) { return queryTerms(query).map(t => '"' + t.replaceAll('"', '""') + '"').join(' OR '); }
const maxVectorsBytes = 64 * 1024 * 1024;
async function privateDir(base) { await mkdir(base, { recursive: true, mode: 0o700 }); const info = await lstat(base); if (!info.isDirectory() || info.isSymbolicLink() || await realpath(base) !== base)
    throw new Error('Index directory must be canonical'); if (process.platform !== 'win32' && (info.mode & 0o077))
    throw new Error('Index directory must be private (0700)'); if (typeof process.getuid === 'function' && info.uid !== process.getuid())
    throw new Error('Index directory is not owned by the current user'); }
export class ApexIndex {
    static async open(root, config, { cacheDir = path.join(os.homedir(), '.cache', 'apex-code-intelligence-v2'), onStatus = () => { } } = {}) {
        root = await realpath(root);
        const info = await lstat(root);
        if (!info.isDirectory())
            throw new Error('Workspace must be a directory');
        cacheDir = path.resolve(cacheDir);
        await privateDir(cacheDir);
        const folder = path.join(cacheDir, sha(root));
        await privateDir(folder);
        if (contains(root, folder))
            throw new Error('Cache cannot be inside indexed workspace');
        const lock = path.join(folder, 'writer.lock');
        let handle;
        const token = randomUUID();
        try {
            handle = await open(lock, 'wx', 0o600);
        }
        catch (e) {
            if (e.code === 'EEXIST')
                throw new Error('Index already owned by another process or a stale writer.lock; see recovery guide');
            throw e;
        }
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
            return new ApexIndex(root, config, db, lock, folder, onStatus);
        }
        catch (e) {
            await handle?.close().catch(() => { });
            db?.close();
            await unlink(lock).catch(() => { });
            throw e;
        }
    }
    constructor(root, config, db, lock, folder, onStatus) {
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
        this.s = { root, phase: 'starting', files: 0, chunks: 0, symbols: 0, vectors: 0, discovered: 0, processed: 0, changed: 0, deleted: 0, skipped: 0, parseErrors: 0, fallbackFiles: 0, revision: 'unknown', updatedAt: null, error: null, embedding: config.embed ? 'pending' : 'disabled', embeddingModel: config.embed?.model ?? null, embeddingProfile: config.embed?.profile ?? null, reranker: config.rerank?.model ?? null, watcher: 'off', lastSearch: null, semantic: config.semantic ? 'pending' : 'disabled', semanticReason: null, edges: 0, lastFullAt: null, paused: false, dirtyFiles: 0, refreshKind: null };
        // Parse and policy changes invalidate file records; embedding profiles never mix.
        const profile = sha(JSON.stringify({ parserVersion, schema: SCHEMA, policy: 2, excludes: config.excludes }));
        const previous = db.prepare("SELECT value FROM meta WHERE key='parseProfile'").get()?.value;
        if (previous !== profile)
            transaction(db, () => { db.exec('DELETE FROM lexical;DELETE FROM files;DELETE FROM embeddings;DELETE FROM dirty;DELETE FROM edges'); db.prepare("INSERT OR REPLACE INTO meta VALUES('parseProfile',?)").run(profile); db.prepare("DELETE FROM meta WHERE key='semanticReady'").run(); });
        if (config.embed)
            db.prepare('DELETE FROM embeddings WHERE profile<>?').run(config.embed.profile);
        else
            db.exec('DELETE FROM embeddings');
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
        if (!['pause', 'resume', 'rebuild', 'refresh'].includes(action))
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
            transaction(this.db, () => { this.db.exec('DELETE FROM lexical;DELETE FROM files;DELETE FROM edges;DELETE FROM dirty;DELETE FROM embeddings'); this.db.prepare("DELETE FROM meta WHERE key='semanticReady'").run(); });
            this.counts();
            this.paused = false;
            this.publish({ phase: 'starting', paused: false, semantic: this.config.semantic ? 'pending' : 'disabled', semanticReason: null, embedding: this.config.embed ? 'pending' : 'disabled', updatedAt: null, lastFullAt: null });
            this.refresh({ full: true, queue: true }).catch(() => { });
            return this.status();
        }
        if (this.paused)
            throw new Error('Index is paused; resume before refreshing');
        this.refresh({ full: true, queue: true }).catch(() => { });
        return this.status();
    }
    removeFile(rel) { this.db.prepare('DELETE FROM lexical WHERE id IN (SELECT id FROM chunks WHERE path=?)').run(rel); this.db.prepare('DELETE FROM files WHERE path=?').run(rel); }
    writeFile(rel, source, parsed) {
        const db = this.db;
        transaction(db, () => {
            this.removeFile(rel);
            db.prepare('INSERT INTO files VALUES(?,?,?,?,?,?)').run(rel, source.hash, source.bytes, source.lines, parsed.parser, parsed.parseErrors);
            const chunk = db.prepare('INSERT INTO chunks VALUES(?,?,?,?,?,?,?,?,?)'), fts = db.prepare('INSERT INTO lexical VALUES(?,?,?,?)'), symbol = db.prepare('INSERT INTO symbols VALUES(?,?,?,?,?,?)'), imp = db.prepare('INSERT OR IGNORE INTO imports VALUES(?,?,?)');
            for (const c of parsed.chunks) {
                const code = redact(c.code);
                const id = sha(`${rel}\0${c.start}\0${c.end}\0${code}`);
                const key = sha(sourceInput({ ...c, code, path: rel }));
                chunk.run(id, rel, c.start, c.end, c.symbol, c.kind, code, Number(c.truncated), key);
                fts.run(id, tokens(rel).join(' '), tokens(c.symbol).join(' '), tokens(code).join(' '));
            }
            for (const s of parsed.symbols)
                symbol.run(rel, s.name, s.qualified, s.kind, s.start, s.end);
            for (const spec of parsed.imports)
                imp.run(rel, spec, importBase(rel, spec));
        });
    }
    async reconcile(signal, full = true) {
        const db = this.db;
        this.publish({ phase: 'discovering', refreshKind: full ? 'full' : 'incremental', error: null, processed: 0, discovered: 0, changed: 0, deleted: 0, skipped: 0 });
        const dirty = new Set(this.db.prepare('SELECT path FROM dirty').all().map(r => r.path));
        this.db.exec('DELETE FROM dirty');
        const files = await discover(this.root, this.config.excludes, signal);
        if (files.length > this.config.limits.files)
            throw new Error('File budget exceeded; narrow exclusions');
        const old = new Map(db.prepare('SELECT * FROM files').all().map(f => [f.path, f]));
        const present = new Set(files);
        let bytes = 0, lines = 0, processed = 0, changed = 0, deleted = 0, skipped = 0, chunkCount = this.s.chunks, semanticInvalid = false;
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
            throw new Error('Source budget exceeded; index is partial, narrow exclusions'); };
        for (const rel of files) {
            checkAbort(signal);
            let source;
            const stored = old.get(rel);
            if (!full && stored && !isDirty(rel)) {
                addBudget(stored.bytes, stored.lines);
                processed++;
                if (processed % 128 === 0) {
                    this.publish({ processed, changed, deleted, skipped });
                    await yieldLoop();
                }
                continue;
            }
            try {
                source = await safeRead(this.root, rel, this.config.excludes, signal);
            }
            catch (e) {
                checkAbort(signal);
                if (old.has(rel)) {
                    invalidateSemantic();
                    transaction(db, () => this.removeFile(rel));
                    deleted++;
                    chunkCount = db.prepare('SELECT count(*) n FROM chunks').get().n;
                }
                skipped++;
                processed++;
                this.publish({ processed, deleted, skipped });
                continue;
            }
            addBudget(source.bytes, source.lines);
            if (old.get(rel)?.hash !== source.hash) {
                invalidateSemantic();
                const parsed = parse(rel, source.raw);
                const oldChunks = db.prepare('SELECT count(*) n FROM chunks WHERE path=?').get(rel).n;
                if (chunkCount - oldChunks + parsed.chunks.length > this.config.limits.chunks)
                    throw new Error('Chunk budget exceeded; index is partial');
                this.writeFile(rel, source, parsed);
                chunkCount += parsed.chunks.length - oldChunks;
                changed++;
            }
            processed++;
            if (processed % 16 === 0 || processed === files.length) {
                this.publish({ processed, changed, deleted, skipped });
                await yieldLoop();
            }
        }
        this.counts();
        this.publish({ processed, changed, deleted, skipped, phase: 'lexical-ready', revision: await revision(this.root, signal), updatedAt: new Date().toISOString(), ...(full ? { lastFullAt: new Date().toISOString() } : {}) });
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
            }
            catch (e) {
                checkAbort(signal);
                this.counts();
                this.publish({ embedding: 'degraded', phase: 'degraded', error: summarizeError(e) });
                return this.status();
            }
        }
        this.counts();
        this.publish({ phase: skipped || this.s.parseErrors || this.s.dirtyFiles || ['dirty', 'degraded', 'partial', 'bounded', 'unavailable'].includes(this.s.semantic) ? 'partial' : 'ready', embedding: this.config.embed ? 'ready' : 'disabled', updatedAt: new Date().toISOString() });
        return this.status();
    }
    async fillVectors(signal) {
        const cfg = this.config.embed, db = this.db;
        this.publish({ phase: 'embedding', embedding: 'building' });
        // Only live keys are retained. Reuse vectors for unchanged chunks inside this worktree.
        db.prepare('DELETE FROM embeddings WHERE profile=? AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.embed_key=embeddings.key)').run(cfg.profile);
        if (this.s.chunks > cfg.maxVectors || this.s.chunks * cfg.dimension * 4 > maxVectorsBytes)
            throw new Error('Dense corpus exceeds exact-vector budget; lexical remains available');
        const select = db.prepare('SELECT c.* FROM chunks c WHERE NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.profile=? AND e.key=c.embed_key) GROUP BY c.embed_key LIMIT ?');
        const insert = db.prepare('INSERT OR REPLACE INTO embeddings VALUES(?,?,?)');
        while (true) {
            checkAbort(signal);
            const batch = select.all(cfg.profile, cfg.batch);
            if (!batch.length)
                break;
            const vectors = await embed(cfg, batch.map(c => cfg.docPrefix + sourceInput(c)), signal);
            checkAbort(signal);
            transaction(db, () => batch.forEach((c, i) => insert.run(cfg.profile, c.embed_key, vectors[i])));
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
        return []; return this.db.prepare(`SELECT lexical.id FROM lexical JOIN chunks c ON c.id=lexical.id WHERE lexical MATCH ? AND (? IS NULL OR c.path=? OR substr(c.path,1,length(?)+1)=?||'/') ORDER BY bm25(lexical,0,3,5,1),lexical.id LIMIT ?`).all(expr, prefix, prefix, prefix, prefix, limit).map(r => r.id); }
    literal(query, limit, prefix = null) { const q = query.replace(/^(["'])(.*)\1$/, '$2'); if (!q)
        return []; return this.db.prepare(`SELECT id FROM chunks WHERE instr(code,?)>0 AND (? IS NULL OR path=? OR substr(path,1,length(?)+1)=?||'/') ORDER BY path,start,id LIMIT ?`).all(q, prefix, prefix, prefix, prefix, limit).map(r => r.id); }
    async dense(query, limit, signal, prefix = null) {
        const cfg = this.config.embed;
        if (!cfg)
            return { ids: [], note: 'disabled' };
        const db = this.db, scope = "(? IS NULL OR c.path=? OR substr(c.path,1,length(?)+1)=?||'/')", params = [prefix, prefix, prefix, prefix];
        const total = db.prepare(`SELECT count(*) n FROM chunks c WHERE ${scope}`).get(...params).n;
        if (!total || total > cfg.maxVectors || total * cfg.dimension * 4 > maxVectorsBytes)
            return { ids: [], note: 'unavailable or over budget' };
        const [q] = await embed(cfg, [cfg.queryPrefix + query], signal);
        const rows = db.prepare(`SELECT c.id,e.vector FROM chunks c JOIN embeddings e ON e.key=c.embed_key AND e.profile=? WHERE ${scope}`).all(cfg.profile, ...params);
        if (rows.length !== total)
            return { ids: [], note: 'incomplete or index changed during query' };
        const scored = [];
        let i = 0;
        for (const row of rows) {
            checkAbort(signal);
            scored.push({ id: row.id, score: cosine(q, row.vector) });
            if (++i % 256 === 0)
                await yieldLoop();
        }
        scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
        return { ids: scored.slice(0, limit).map(x => x.id), note: 'complete exact cosine' };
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
        const seen = new Set(), initial = seedIds.slice(0, 12);
        let frontier = [];
        for (const id of initial) {
            seen.add(id);
            frontier.push(id);
        }
        for (let hop = 1; hop <= maxDepth && frontier.length && out.size < cap; hop++) {
            const next = [];
            for (const id of frontier) {
                const seed = chunk.get(id);
                if (!seed)
                    continue;
                const viaHash = db.prepare('SELECT hash FROM files WHERE path=?').get(seed.path)?.hash;
                const record = (c, info) => {
                    if (!c || seen.has(c.id) || out.size >= cap)
                        return;
                    seen.add(c.id);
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
        const mode = route(query, requested), limit = Math.min(20, Math.max(1, Math.floor(Number(input.limit) || 8)));
        const prefix = input.prefix ? validatePrefix(input.prefix) : null;
        const maxChars = input.maxChars === undefined ? 24000 : Number(input.maxChars);
        if (!Number.isInteger(maxChars) || maxChars < 1500 || maxChars > 40000)
            throw new Error('maxChars must be an integer from 1500 to 40000');
        const scope = weights[mode] ?? weights.hybrid, db = this.db, notes = [], lists = {};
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
        const graph = scope.graph ? this.graph(verifiedSeeds, mode, prefix) : new Map();
        if (scope.graph)
            lists.graph = [...graph.keys()];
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
        // Never allow a neural model to override exact-symbol retrieval. Explicit lexical/dense modes are ablations.
        if (this.config.rerank && ['hybrid', 'context'].includes(mode) && !lists.exact?.length && results.length > 1) {
            try {
                const order = await rerank(this.config.rerank, query, results.map(r => `${r.path}\n${r.symbol}\n${r.code}`), signal);
                const sorted = order.map(i => results[i]);
                results.splice(0, results.length, ...sorted);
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
