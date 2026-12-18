import { Plugin } from '@opencode/plugin';
import { realpath } from 'node:fs/promises';
import { WorkerClient } from './client.mjs';
import { ApexRPC, empty, searchInput, outlineInput, refactorInput } from './rpc';
import { sanitizeOverrides } from './engine/settings.mjs';
import { withApexGuidance } from './agent-guidance.mjs';

const SETTINGS_KEY = 'apex.code.index.settings.v1';

// Operator settings may come from the host plugin options as { env: { APEX_V2_*: value } }
// in addition to the server process environment. Only Apex worker settings are accepted.
function pluginEnv(options: Record<string, unknown> | undefined): Record<string, string> {
    const env = options?.env;
    if (!env || typeof env !== 'object' || Array.isArray(env))
        return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
        if (!key.startsWith('APEX_V2_'))
            continue;
        if (typeof value === 'string')
            out[key] = value;
        else if (typeof value === 'number' || typeof value === 'boolean')
            out[key] = String(value);
    }
    return out;
}

export default Plugin.define({
    id: 'apex.code.index',
    async setup(ctx) {
        const root = await realpath(ctx.location.directory);
        const env = { ...process.env, ...pluginEnv(ctx.options) };
        // TUI-managed overrides are durable per host, not baked into the child
        // environment, so clearing one returns to the static configuration.
        const stored = await ctx.storage.get(SETTINGS_KEY).catch(() => undefined);
        let overrides: Record<string, string> = {};
        try {
            overrides = sanitizeOverrides(stored);
        }
        catch {
            // Stale or foreign stored keys must never brick plugin startup.
            await ctx.storage.remove(SETTINGS_KEY).catch(() => { });
        }
        let emitStatus: ((status: Record<string, unknown>) => void) | undefined;
        const worker = new WorkerClient(root, {
            node: env.APEX_V2_NODE_BIN ?? 'node',
            onStatus: (status: Record<string, unknown>) => emitStatus?.(status),
            env,
            settings: overrides,
        });
        try {
            const registration = await ctx.rpc.register(ApexRPC, {
                status: async () => worker.status,
                refresh: async (_input, context) => worker.call('refresh', {}, context.signal),
                control: async (input, context) => worker.call('control', input, context.signal),
                settings: async (input, context) => {
                    const request = (input ?? {}) as { patch?: Record<string, string>; reset?: boolean };
                    // Validate before persisting so an invalid patch cannot brick restarts.
                    const patch = request.reset === true ? {} : sanitizeOverrides(request.patch);
                    // A blank value removes the override so the host configuration
                    // applies again; only an explicit reset clears everything.
                    const next = request.reset === true ? {} : { ...overrides };
                    for (const [key, value] of Object.entries(patch)) {
                        if (value === '')
                            delete next[key];
                        else
                            next[key] = value;
                    }
                    const result = await worker.call('settings', request.reset === true ? { reset: true } : { patch: next }, context.signal);
                    overrides = next;
                    worker.settings = next;
                    if (Object.keys(next).length)
                        await ctx.storage.set(SETTINGS_KEY, next);
                    else
                        await ctx.storage.remove(SETTINGS_KEY);
                    return result;
                },
                models: async (input, context) => worker.call('models', input, context.signal),
                modelStatus: async (_input, context) => worker.call('modelStatus', {}, context.signal),
                probe: async (input, context) => worker.call('probe', input, context.signal),
                search: async (input, context) => worker.call('search', input, context.signal),
                outline: async (input, context) => worker.call('outline', input, context.signal),
                refactor: async (input, context) => worker.call('refactor', input, context.signal),
            });
            // Every primary model request sees the same concise routing guidance, so
            // agents use the maintained index instead of rediscovering the workspace
            // with broad raw search. Tool choice remains the agent's decision.
            if (typeof ctx.session.hook === 'function') {
                await ctx.session.hook('context', request => {
                    withApexGuidance(request.system);
                });
            }
            let lastEvent = 0;
            emitStatus = (status) => {
                if (Date.now() - lastEvent < 250)
                    return;
                lastEvent = Date.now();
                void registration.events.emit('updated', status).catch(() => { });
            };
            // Resolve the invocation's real location before returning source. Do not silently
            // substitute the plugin instance location for another session/worktree.
            async function assertScope(context: {
                sessionID: Parameters<typeof ctx.session.get>[0]['sessionID'];
            }) {
                const response = await ctx.session.get({ sessionID: context.sessionID });
                const session = response as unknown as {
                    location?: {
                        directory?: string;
                    };
                    data?: {
                        location?: {
                            directory?: string;
                        };
                    };
                };
                const directory = session.location?.directory ?? session.data?.location?.directory;
                if (!directory || await realpath(directory) !== root)
                    throw new Error('Apex index is scoped to its launch directory; open the matching workspace or use native file tools.');
            }
            const descriptions = {
                apex_search: 'Find code for a task using adaptive exact, lexical and optional semantic retrieval. Results include source hashes and line ranges; verify before editing.',
                apex_symbol: 'Locate a named declaration or exact file path. Result parser and exact matches identify provenance.',
                apex_trace: 'Trace bounded compiler-resolved in-workspace TypeScript calls/references and syntactic imports; verify the cited source.',
                apex_impact: 'Find bounded reverse compiler references/calls and candidate relative importers; verify the affected contracts and tests.',
                apex_context: 'Return bounded relevant source snippets and related dependencies for a coding task.',
            } as const;
            await ctx.tool.transform(editor => {
                for (const [name, description] of Object.entries(descriptions)) {
                    editor.add({ name, description, input: searchInput, options: { codemode: false },
                        execute: async (input, context) => {
                            await assertScope(context);
                            const modes: Record<string, string> = { apex_symbol: 'symbol', apex_trace: 'trace', apex_impact: 'impact', apex_context: 'context' };
                            const args = input as {
                                query: string;
                                mode?: string;
                                limit?: number;
                                prefix?: string;
                                maxChars?: number;
                                depth?: number;
                            };
                            const result = await worker.call('search', { ...args, mode: modes[name] ?? args.mode ?? 'auto' }, context.signal);
                            return { content: JSON.stringify(result) };
                        },
                    });
                }
                editor.add({ name: 'apex_map', description: 'Inspect bounded repository inventory and index coverage.', input: empty, options: { codemode: false }, execute: async (_input, context) => {
                        await assertScope(context);
                        return { content: JSON.stringify(await worker.call('map', {}, context.signal)) };
                    } });
                editor.add({ name: 'apex_outline', description: 'Outline a file or directory (symbols, imports, structure) without reading full source; ideal for very large codebases.', input: outlineInput, options: { codemode: false }, execute: async (input, context) => {
                        await assertScope(context);
                        return { content: JSON.stringify(await worker.call('outline', input, context.signal)) };
                    } });
                editor.add({ name: 'apex_refactor', description: 'Plan a symbol refactor: definitions, grouped references, importers, related tests and risk. Read-only; verify every site before editing.', input: refactorInput, options: { codemode: false }, execute: async (input, context) => {
                        await assertScope(context);
                        return { content: JSON.stringify(await worker.call('refactor', input, context.signal)) };
                    } });
            });
            // Registration ownership belongs to the host. Explicitly shut down the worker on unload.
            return async () => { emitStatus = undefined; await worker.close(); };
        }
        catch (error) {
            await worker.close();
            throw error;
        }
    },
});
