#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { ApexIndex } from './index.mjs';
import { configFromEnv, listModels, modelReadiness, probeEmbedding } from './inference.mjs';
import { configFromOverrides, envWithOverrides, publicSettings } from './settings.mjs';
import { redact } from './policy.mjs';
const write = (obj) => { if (!process.stdout.destroyed)
    process.stdout.write(JSON.stringify(obj) + '\n'); };
const error = e => redact(String(e?.message ?? e)).slice(0, 300);
let index, closing = false;
// Overrides applied through the settings RPC. The child environment stays the
// static host configuration, so a reset (or a cleared field) returns to it.
let activeOverrides = {};
const snapshot = () => publicSettings(index.config, envWithOverrides(process.env, activeOverrides));
const tasks = new Map();
let input;
async function stop() { if (closing)
    return; closing = true; input?.close(); for (const ctrl of tasks.values())
    ctrl.abort(); try {
    await index?.close();
}
finally {
    process.exitCode = 0;
    process.stdin.pause();
} }
process.once('SIGTERM', () => void stop());
process.once('SIGINT', () => void stop());
process.stdout.on('error', () => void stop());
try {
    const root = process.argv[2];
    if (!root)
        throw new Error('Workspace path required');
    const config = configFromEnv();
    index = await ApexIndex.open(root, config, { onStatus: status => write({ event: 'status', status: { ...status, settings: snapshot() } }) });
    input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    input.on('close', () => void stop());
    input.on('line', line => {
        if (closing)
            return;
        let request;
        try {
            if (line.length > 8192)
                throw new Error('Request exceeds protocol limit');
            request = JSON.parse(line);
            if (!request || typeof request !== 'object' || typeof request.id !== 'string' || request.id.length > 100)
                throw new Error('Invalid request');
        }
        catch (e) {
            write({ event: 'protocol-error', error: error(e) });
            return;
        }
        const { id, method, args } = request;
        if (method === 'cancel') {
            tasks.get(id)?.abort();
            return;
        }
        if (tasks.has(id) || tasks.size >= 8) {
            write({ id, error: 'Worker request limit reached' });
            return;
        }
        const controller = new AbortController();
        tasks.set(id, controller);
        void (async () => {
            try {
                let result;
                switch (method) {
                    case 'status':
                        result = { ...index.status(), settings: snapshot() };
                        break;
                    case 'refresh':
                        result = await index.control('refresh');
                        break;
                    case 'control':
                        result = await index.control(args?.action);
                        break;
                    case 'settings': {
                        if (!args || typeof args !== 'object' || Array.isArray(args))
                            throw new Error('Settings patch required');
                        // Validate before mutating, and record the overrides first so
                        // the status events published by reconfigure show the new values.
                        const next = args.reset === true ? {} : args.patch ?? {};
                        const nextConfig = args.reset === true ? configFromEnv(process.env) : configFromOverrides(process.env, next);
                        activeOverrides = next;
                        result = await index.reconfigure(nextConfig);
                        result = { settings: snapshot(), status: result };
                        break;
                    }
                    case 'models':
                        result = await listModels(args?.url, controller.signal);
                        break;
                    case 'modelStatus':
                        result = await modelReadiness(configFromEnv(envWithOverrides(process.env, activeOverrides)), controller.signal);
                        break;
                    case 'probe':
                        result = await probeEmbedding(args ?? {}, controller.signal);
                        break;
                    case 'search':
                        result = await index.search(args ?? {}, controller.signal);
                        break;
                    case 'map':
                        result = await index.map(args ?? {}, controller.signal);
                        break;
                    case 'outline':
                        result = await index.outline(args ?? {}, controller.signal);
                        break;
                    case 'refactor':
                        result = await index.refactor(args ?? {}, controller.signal);
                        break;
                    default: throw new Error('Unknown Apex method');
                }
                write({ id, result });
            }
            catch (e) {
                write({ id, error: error(e) });
            }
            finally {
                tasks.delete(id);
            }
        })();
    });
    write({ event: 'ready', status: index.status() });
    index.start();
}
catch (e) {
    write({ event: 'fatal', error: error(e) });
    process.exitCode = 1;
    await index?.close();
}
