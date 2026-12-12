// Runtime settings shared by the worker, the server plugin and the TUI.
// The engine holds no secrets: only loopback inference endpoints and bounded
// integers are configurable. TUI overrides are validated here before they can
// reach configFromEnv.
import { configFromEnv } from './inference.mjs';

// Only operator-facing knobs are editable at runtime. Model-provided input can
// never reach this list because it is validated against this fixed set.
export const ALLOWED_SETTINGS = new Set([
    'APEX_V2_AUTO',
    'APEX_V2_POLL_MS',
    'APEX_V2_SEMANTIC',
    'APEX_V2_ANN',
    'APEX_V2_EXCLUDE',
    'APEX_V2_CACHE_KEEP',
    'APEX_V2_CACHE_MAX_AGE_DAYS',
    'APEX_V2_EMBED_MODEL',
    'APEX_V2_EMBED_REVISION',
    'APEX_V2_EMBED_DIM',
    'APEX_V2_EMBED_API',
    'APEX_V2_EMBED_URL',
    'APEX_V2_BATCH',
    'APEX_V2_MAX_VECTORS',
    'APEX_V2_DOC_PREFIX',
    'APEX_V2_QUERY_PREFIX',
    'APEX_V2_RERANK_URL',
    'APEX_V2_RERANK_MODEL',
    'APEX_V2_INFER_DEVICE',
    'APEX_V2_INFER_TIMEOUT_MS',
    'APEX_V2_INFER_FALLBACK',
    'APEX_V2_INFER_KEEP_ALIVE',
    'APEX_V2_MAX_FILES',
    'APEX_V2_MAX_SOURCE_BYTES',
    'APEX_V2_MAX_LINES',
    'APEX_V2_MAX_CHUNKS',
    'APEX_V2_SEMANTIC_FILES',
    'APEX_V2_SEMANTIC_BYTES',
    'APEX_V2_SEMANTIC_EDGES',
    'APEX_V2_SEMANTIC_VISITS',
]);

/**
 * Validate an override record: plain object, known keys, scalar values.
 * Numbers and booleans are normalized to the strings the engine reads.
 */
export function sanitizeOverrides(value) {
    if (value === undefined || value === null)
        return {};
    if (typeof value !== 'object' || Array.isArray(value))
        throw new Error('Apex overrides must be an object');
    const out = {};
    for (const [key, raw] of Object.entries(value)) {
        if (!ALLOWED_SETTINGS.has(key))
            throw new Error(`Unknown Apex setting: ${key}`);
        if (!['string', 'number', 'boolean'].includes(typeof raw))
            throw new Error(`Setting ${key} must be a string, number or boolean`);
        const text = String(raw);
        if (text.length > 2048)
            throw new Error(`Setting ${key} must contain at most 2048 characters`);
        out[key] = text;
    }
    return out;
}

/** Apply overrides on top of a base environment (never mutating it). An empty
 * string removes the key, so a blank TUI field falls back to the engine's
 * built-in default; `reset` (not blank) restores the host configuration. */
export function envWithOverrides(baseEnv, overrides) {
    const env = { ...baseEnv };
    for (const [key, value] of Object.entries(sanitizeOverrides(overrides))) {
        if (value === '')
            delete env[key];
        else
            env[key] = value;
    }
    return env;
}

/** Validate a complete environment through the same bounds as worker startup. */
export function configFromOverrides(baseEnv, overrides) {
    try {
        return configFromEnv(envWithOverrides(baseEnv, overrides));
    }
    catch (error) {
        const names = Object.keys(sanitizeOverrides(overrides));
        throw new Error(`Invalid Apex setting${names.length ? ` (${names.join(', ')})` : ''}: ${String(error?.message ?? error).slice(0, 300)}`);
    }
}

/**
 * Operator-visible configuration snapshot. No secrets exist in this structure.
 * `env` (the effective environment including TUI overrides) fills the draft
 * values, so a user can see and edit embedding/reranker fields before the
 * configuration is complete enough to be active.
 */
export function publicSettings(config, env = {}) {
    return {
        auto: config.auto,
        pollMs: config.pollMs,
        semantic: config.semantic,
        ann: config.ann,
        excludes: [...config.excludes],
        cache: {
            keep: config.cacheKeep ?? 8,
            maxAgeDays: config.cacheMaxAgeDays ?? 30,
        },
        inference: {
            device: config.inference?.device ?? 'auto',
            timeoutMs: config.inference?.timeoutMs ?? 30000,
            fallback: config.inference?.fallback ?? 'cpu',
            keepAlive: config.inference?.keepAlive ?? null,
        },
        dense: Boolean(config.embed),
        embed: config.embed ? {
            model: config.embed.model,
            revision: config.embed.revision,
            dimension: config.embed.dimension,
            api: config.embed.api,
            url: config.embed.url,
            batch: config.embed.batch,
            maxVectors: config.embed.maxVectors,
            queryPrefix: config.embed.queryPrefix,
            docPrefix: config.embed.docPrefix,
            profile: config.embed.profile,
        } : null,
        // Raw values as entered, active or not. The TUI edits these so the
        // configuration can be assembled field by field.
        embedDraft: {
            url: env.APEX_V2_EMBED_URL ?? '',
            api: env.APEX_V2_EMBED_API ?? 'ollama',
            model: env.APEX_V2_EMBED_MODEL ?? '',
            revision: env.APEX_V2_EMBED_REVISION ?? '',
            dimension: env.APEX_V2_EMBED_DIM ?? '',
            batch: env.APEX_V2_BATCH ?? '',
            maxVectors: env.APEX_V2_MAX_VECTORS ?? '',
            queryPrefix: env.APEX_V2_QUERY_PREFIX ?? '',
            docPrefix: env.APEX_V2_DOC_PREFIX ?? '',
        },
        rerank: config.rerank ? { model: config.rerank.model, url: config.rerank.url } : null,
        rerankDraft: {
            url: env.APEX_V2_RERANK_URL ?? '',
            model: env.APEX_V2_RERANK_MODEL ?? '',
        },
        limits: { ...config.limits },
        semanticLimits: { ...config.semanticLimits },
    };
}
