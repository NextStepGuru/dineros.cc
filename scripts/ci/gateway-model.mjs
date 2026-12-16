// Model + endpoint the CI agents use on the genai gateway.
//
// Every caller speaks OpenAI chat-completions wire to the gateway's UNIFIED
// endpoint, <gateway>/v1/chat/completions, with model "auto" by default: the
// gateway's rule-based router classifies each request and dispatches it to
// the cheapest entry of the best quality tier for its class — tool-use,
// general, reasoning and structured-output land on zai/glm-5.3 (coding plan,
// ~zero marginal cost), light calls on glm-5.3-flash — with the ranked
// remainder (Google / OpenAI / OpenRouter) as 429/5xx failover. The
// per-provider proxy path (<gateway>/v1/zai) the agents used before this
// cutover forwards the model id verbatim to z.ai, so "auto" is rejected
// there (403 model_disabled_by_policy); the two must move together.
//
// Shared-secret traffic authenticates as the gateway super-user: no caller
// model allow-list and no per-caller USD budget apply, only the gateway-wide
// rpm backstop and the kill switch. Failover to a paid provider during a
// z.ai outage is therefore uncapped — the trade the auto cutover makes
// against the old behaviour of aborting the run on a z.ai pause.
//
// Model override contract (ZCODE_MODEL / --model / AI_REVIEW_MODEL): the
// unified path reads a BARE model name as OpenAI's, so a bare z.ai id
// ("glm-5.3-flash") is prefixed to "zai/glm-5.3-flash" — the shape the old
// workflow_dispatch overrides used keeps working. Anything else is passed
// through as written ("auto", "zai/glm-5.3", "openai/gpt-5.6-luna", "@chat").

export const DEFAULT_GATEWAY_MODEL = "auto";
export const DEFAULT_GATEWAY_URL = "https://genai.communityop.com";

// Output budget the CI agents declare and send as max_tokens on every turn.
// This MUST stay below the smallest completion cap among the models the
// "auto" ladder can land on: the gateway forwards max_tokens verbatim and its
// failover only retries on 429/5xx, so one candidate rejecting the cap
// terminates the whole ladder with that 400. Seen live 2026-11-25 —
// "max_tokens is too large: 131072. This model supports at most 128000
// completion tokens" from the gpt-6-luna failover hop, with the z.ai coding
// plan exhausted until its weekly reset (429 code 1310 on every glm-5.3*).
// 120k sits under that cap with margin while staying far above any output a
// review turn actually produces (max_tokens is a cap, not a purchase).
export const AGENT_MAX_OUTPUT_TOKENS = 120_000;

export function resolveGatewayModel(raw) {
  const model = String(raw ?? "").trim() || DEFAULT_GATEWAY_MODEL;
  return /^glm-/i.test(model) ? `zai/${model}` : model;
}

export function gatewayBaseUrl(raw) {
  return (String(raw ?? "").trim() || DEFAULT_GATEWAY_URL).replace(/\/+$/, "");
}

/** OpenAI-compatible base for ZCode's openai-compatible provider: <gateway>/v1. */
export function unifiedBaseUrl(raw) {
  return `${gatewayBaseUrl(raw)}/v1`;
}

/** Full chat-completions URL for one-shot callers (probe, triage gate, PR review). */
export function chatCompletionsUrl(raw) {
  return `${unifiedBaseUrl(raw)}/chat/completions`;
}
