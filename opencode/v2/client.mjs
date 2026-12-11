import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { redact } from './engine/policy.mjs';
// Own a dedicated Node process. OpenCode's Bun runtime need not support node:sqlite.
export class WorkerClient {
    constructor(root, { onStatus = () => { }, env = process.env, node = 'node', settings = null } = {}) {
        this.root = root;
        this.onStatus = onStatus;
        this.node = node;
        this.env = env;
        this.settings = settings;
        this.pending = new Map();
        this.dead = false;
        this.closing = false;
        this.restarts = 0;
        this.restartTimer = null;
        this.status = { root, phase: 'starting', error: null };
        this.spawn();
    }
    spawn() {
        if (this.closing)
            return;
        this.dead = false;
        this.status = { ...this.status, phase: 'starting', error: null };
        try {
            this.onStatus(this.status);
        }
        catch { }
        // Only explicit operator env settings configure inference; no model-controlled endpoints.
        // Drop NODE_OPTIONS/NODE_PATH and credentials from the worker's inherited environment.
        const allowed = new Set(['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'XDG_CACHE_HOME']);
        const workerEnv = Object.fromEntries(Object.entries(this.env).filter(([k, v]) => typeof v === 'string' && (allowed.has(k) || k.startsWith('APEX_V2_'))));
        const child = this.child = spawn(this.node, [fileURLToPath(new URL('./engine/worker.mjs', import.meta.url)), this.root], { cwd: this.root, env: workerEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        const lines = this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
        lines.on('line', line => { try {
            if (line.length > 128000)
                throw new Error('Oversized worker response');
            const msg = JSON.parse(line);
            if (msg.event === 'status' || msg.event === 'ready') {
                if (msg.event === 'ready') {
                    this.restarts = 0;
                    // TUI overrides live outside the child environment so a reset
                    // returns to the operator's static configuration. Re-apply them
                    // after every (re)start.
                    if (this.settings)
                        this.call('settings', { patch: this.settings }).catch(() => { });
                }
                this.status = msg.status;
                try {
                    this.onStatus(this.status);
                }
                catch { }
                return;
            }
            if (msg.event === 'fatal') {
                this.fail(msg.error);
                return;
            }
            const p = this.pending.get(msg.id);
            if (p) {
                this.pending.delete(msg.id);
                p.cleanup();
                if (msg.error)
                    p.reject(new Error(msg.error));
                else
                    p.resolve(msg.result);
            }
        }
        catch (e) {
            this.fail(e.message);
            child.kill('SIGTERM');
        } });
        // Do not forward dependency/OS stderr into the model or terminal.
        child.stderr.resume();
        child.stdin.on('error', e => this.fail(e.message));
        child.on('error', e => this.fail(e.message));
        child.on('exit', (code, signal) => {
            if (this.closing)
                return;
            this.fail(`Worker exited (${code ?? signal ?? 'unknown'})`);
            this.scheduleRestart();
        });
    }
    scheduleRestart() {
        if (this.closing || this.restartTimer || this.restarts >= 5)
            return;
        const delay = Math.min(8000, 500 * 2 ** this.restarts);
        this.restarts++;
        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            if (!this.closing)
                this.spawn();
        }, delay);
        this.restartTimer.unref?.();
    }
    fail(message) { if (this.dead)
        return; this.dead = true; this.status = { ...this.status, phase: 'unavailable', error: redact(String(message)).slice(0, 300) }; try {
        this.onStatus(this.status);
    }
    catch { } for (const p of this.pending.values()) {
        p.cleanup();
        p.reject(new Error(this.status.error));
    } this.pending.clear(); }
    call(method, args = {}, signal) {
        if (this.dead)
            return Promise.reject(new Error(this.status.error ?? 'Worker unavailable'));
        if (signal?.aborted)
            return Promise.reject(signal.reason);
        if (this.pending.size >= 8)
            return Promise.reject(new Error('Worker request limit reached'));
        const id = randomUUID();
        let request;
        try {
            request = JSON.stringify({ id, method, args });
            if (request.length > 8192)
                throw new Error('Apex request exceeds protocol limit');
        }
        catch (e) {
            return Promise.reject(e);
        }
        return new Promise((resolve, reject) => { const cancel = () => { if (!this.pending.delete(id))
            return; cleanup(); try {
            this.child.stdin.write(JSON.stringify({ id, method: 'cancel' }) + '\n');
        }
        catch { } reject(new Error('Apex request cancelled or timed out')); }; const timer = setTimeout(cancel, method === 'search' ? 75000 : method === 'control' || method === 'settings' ? 30000 : method === 'models' || method === 'probe' ? 20000 : 15000); const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); }; this.pending.set(id, { resolve, reject, cleanup }); signal?.addEventListener('abort', cancel, { once: true }); try {
            this.child.stdin.write(request + '\n');
        }
        catch (e) {
            this.pending.delete(id);
            cleanup();
            reject(e);
        } });
    }
    async close() { this.closing = true; if (this.restartTimer)
        clearTimeout(this.restartTimer); this.restartTimer = null; this.fail('Worker closed'); try {
        this.lines?.close();
    }
    catch { } const child = this.child; if (!child || child.exitCode !== null || child.signalCode !== null)
        return; await new Promise(resolve => { const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000); child.once('exit', () => { clearTimeout(timer); resolve(); }); child.stdin.end(); child.kill('SIGTERM'); }); }
}
