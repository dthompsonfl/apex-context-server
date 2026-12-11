export const ALLOWED_SETTINGS: Set<string>;
export function sanitizeOverrides(value: unknown): Record<string, string>;
export function envWithOverrides(baseEnv: Record<string, string | undefined>, overrides: unknown): Record<string, string | undefined>;
export function configFromOverrides(baseEnv: Record<string, string | undefined>, overrides: unknown): unknown;
export function publicSettings(config: unknown, env?: Record<string, string | undefined>): Record<string, unknown>;
