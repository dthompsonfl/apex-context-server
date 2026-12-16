/**
 * Guidance injected into every primary session request so agents consistently
 * use the Apex index instead of falling back to broad raw search.
 */
export const APEX_AGENT_GUIDANCE = [
  "Apex code intelligence is active for this workspace and keeps its index up to date automatically.",
  "Use the Apex tools before raw grep/glob/find:",
  "- apex_search for task-oriented code search (auto, symbol, literal, lexical, dense, hybrid, trace, impact or context mode)",
  "- apex_symbol for a named declaration or an exact file path",
  "- apex_trace and apex_impact for callers, references and change impact",
  "- apex_context for bounded source plus related dependencies",
  "- apex_map and apex_outline for repository inventory and structure without reading full source",
  "- apex_refactor for read-only rename planning with definitions, references, importers, tests and risk",
  "Prefer these over broad shell search. Use native read/grep only to verify a specific file after Apex has narrowed it, and always verify cited source before editing.",
  "If an Apex tool reports a writer/index lock, retry after the index owner finishes; fall back to native tools only after retrying, and say why.",
].join("\n");

const GUIDANCE_SOURCE = "apex.code.index";

/**
 * Append the guidance once to a mutable system-parts array. Idempotent across
 * retries or multiple hooks, and tolerant of hosts that pass an unexpected value.
 */
export function withApexGuidance(system) {
  if (!Array.isArray(system)) return system;
  if (system.some(part => part && typeof part === "object" && part.metadata?.source === GUIDANCE_SOURCE)) {
    return system;
  }
  system.push({
    type: "text",
    text: APEX_AGENT_GUIDANCE,
    metadata: { source: GUIDANCE_SOURCE },
  });
  return system;
}
