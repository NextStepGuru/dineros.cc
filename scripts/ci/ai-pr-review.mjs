#!/usr/bin/env node
// Fast AI risk summary for a PR: one LLM call classifies the change
// (low/medium/high risk), the result lands as a PR comment and advisory
// `ai-risk:*` label. The "AI Review" workflow check completes when this script
// exits. The review is strictly advisory and never holds auto-merge — PRs
// merge automatically once CI checks pass and are verified on staging.
//
// Provider: the central genai gateway ONLY (AI_GATEWAY_SHARED_SECRET —
// model "auto" on the unified <genai>/v1/chat/completions route: the gateway
// picks GLM on the z.ai coding plan first and holds every provider key, logs
// the call, and fails over inside its own ranked chain; see
// scripts/ci/gateway-model.mjs). There is no direct-provider
// fallback: without the gateway secret the review reports unavailable.
// AI_GATEWAY_URL overrides the genai base URL.
//
// Failure policy: NEVER exit non-zero. An LLM/API problem falls back to
// checks-only merging (ai-review-unavailable label) instead of wedging
// every merge behind an outage. Disabling the workflow removes the check
// entirely.
//
// Env:
//   GH_TOKEN          token with pull-requests:write (workflow supplies it)
//   PR_NUMBER         PR number to review
//   AI_GATEWAY_SHARED_SECRET  genai gateway shared secret (REQUIRED — the
//                     only permitted AI egress)
//   AI_GATEWAY_URL    genai base URL override (default https://genai.communityop.com)
//   AI_REVIEW_MODEL   model override (default "auto" via the gateway — a
//                     bare glm-* id is prefixed "zai/" for the unified route)
//   AI_REVIEW_MAX_DIFF_BYTES  diff budget (default 150000)

import { execFileSync } from "node:child_process";
import { chatCompletionsUrl, resolveGatewayModel } from "./gateway-model.mjs";

const REPO = process.env.GITHUB_REPOSITORY || "";
const PR = process.env.PR_NUMBER || "";
const MAX_DIFF = Number(process.env.AI_REVIEW_MAX_DIFF_BYTES || 150000);
const MARKER = "<!-- ai-pr-review -->";

const GENAI_SECRET = process.env.AI_GATEWAY_SHARED_SECRET?.trim() || "";
const GENAI_CHAT_URL = chatCompletionsUrl(process.env.AI_GATEWAY_URL);
const MODEL_OVERRIDE = process.env.AI_REVIEW_MODEL?.trim() || "";
// Gateway-only: the unified route takes "auto" or "provider/model" (a bare
// glm-* override is prefixed for it). There is no direct-provider fallback.
const MODELS = {
  genai: resolveGatewayModel(MODEL_OVERRIDE),
};
// Genai gateway or nothing — central logging + spend controls, and the only
// permitted AI egress.
const PROVIDER_CHAIN = GENAI_SECRET ? ["genai"] : [];

// Files whose diffs are noise for risk classification.
const EXCLUDE = [
  /pnpm-lock\.yaml/,
  /package-lock\.json/,
  /yarn\.lock/,
  /\.snap$/,
  /graphify/,
  /\.min\.(js|css)$/,
];

// Never let a credential reach a comment or log line: scrub every env
// secret's value out of any message before it leaves the process.
function redact(text) {
  let out = String(text);
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "AI_GATEWAY_SHARED_SECRET"]) {
    const v = process.env[key];
    if (v && v.length > 8) out = out.split(v).join(`***${key}***`);
  }
  return out;
}

function gh(args, opts = {}) {
  try {
    return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...opts }).trim();
  } catch (err) {
    err.message = redact(err.message);
    if (err.stderr) err.stderr = redact(String(err.stderr));
    throw err;
  }
}

function ensureLabel(name, color, description) {
  try {
    gh(["label", "create", name, "--repo", REPO, "--color", color, "--description", description]);
  } catch {
    // already exists
  }
}

// Label mutation via the REST issues API (the same auth surface that works
// for comments). `gh pr edit --add-label` failed on the runner even with a
// valid token — REST avoids that surface entirely.
function labelPr(labels) {
  try {
    gh(
      ["api", "-X", "POST", `repos/${REPO}/issues/${PR}/labels`, "--input", "-"],
      { input: JSON.stringify({ labels }) },
    );
  } catch (err) {
    console.error(`label apply failed: ${err.message}`);
  }
}

function removeLabel(name) {
  try {
    gh(["api", "-X", "DELETE", `repos/${REPO}/issues/${PR}/labels/${encodeURIComponent(name)}`]);
  } catch {
    // wasn't applied
  }
}

function upsertComment(body) {
  try {
    const comments = JSON.parse(
      gh(["api", `repos/${REPO}/issues/${PR}/comments`, "--paginate"]),
    );
    const existing = comments.filter((c) => (c.body || "").includes(MARKER)).pop();
    if (existing) {
      gh(["api", "-X", "PATCH", `repos/${REPO}/issues/comments/${existing.id}`, "-f", `body=${MARKER}\n${body}`]);
    } else {
      gh(["api", "-X", "POST", `repos/${REPO}/issues/${PR}/comments`, "-f", `body=${MARKER}\n${body}`]);
    }
  } catch (err) {
    console.error(`comment upsert failed: ${err.message}`);
  }
}

// Actionable next steps for the known GLM failure modes, so the PR comment
// points at the layer that can actually be fixed.
function remediationTips(providerErrors) {
  const joined = providerErrors.join("\n");
  const tips = [];
  if (/ai_provider_paused|balance exhausted|insufficient balance|1113/i.test(joined)) {
    tips.push(
      "**z.ai account out of balance** (genai gateway route) — recharge the z.ai open-platform account; the gateway's hourly probe auto-resumes calls within the hour, no redeploy needed.",
    );
  }
  if (/401|Authentication Failed/i.test(joined)) {
    tips.push(
      "**AI_GATEWAY_SHARED_SECRET rejected** — rotate the gateway shared secret and update the repository secret.",
    );
  }
  if (!tips.length) return "";
  return `\n\n**To fix:**\n${tips.map((t) => `- ${t}`).join("\n")}`;
}

async function unavailable(reason) {
  reason = redact(reason);
  // Reviewer unavailable (bad key, outage, no secrets on Dependabot PRs).
  // Warn and fall back to checks-only merging — holding every PR on a
  // config outage would stall the whole factory, and the review holds
  // nothing anyway (advisory-only).
  ensureLabel("ai-review-unavailable", "cccccc", "AI review unavailable (key/outage) — merged on CI alone");
  labelPr(["ai-review-unavailable"]);
  upsertComment(
    `## 🤖 AI Review — unavailable\n\n${reason}\n\nFalling back to checks-only merging (lint/tsc/security still gate this PR).`,
  );
  console.log(`ai-pr-review: unavailable (${reason})`);
}

// Split a unified diff into per-file sections, drop excluded ones.
function filterDiff(diff) {
  const sections = diff.split(/^(?=diff --git )/m);
  const kept = sections.filter((section) => {
    const m = section.match(/^diff --git a\/\S+ b\/(\S+)/m);
    if (!m) return true; // preamble or odd format — keep
    return !EXCLUDE.some((re) => re.test(m[1]));
  });
  return kept.join("");
}

async function postJson(url, headers, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`${res.status}: ${text.slice(0, 300)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// One classification call through the central genai gateway's unified route
// (<genai>/v1/chat/completions, model "auto" unless AI_REVIEW_MODEL override
// applies; auth via x-ai-gateway-secret — the gateway holds the provider keys
// and picks the provider). On auto no max_tokens/temperature are sent: the
// gateway drops them anyway, and a tight cap makes GLM return empty content.
const STRICT_JSON = "\nRespond with ONLY the JSON object on a single line — no prose, no markdown fences.";
async function callLLM(provider, system, user) {
  const data = await postJson(
    GENAI_CHAT_URL,
    {
      "x-ai-gateway-secret": GENAI_SECRET,
      "x-ai-gateway-service": "dineros-cc-pr-review",
      "x-ai-gateway-job-type": "pr-review",
      "x-genai-environment": "ci",
    },
    {
      model: MODELS[provider],
      messages: [
        { role: "system", content: `${system}${STRICT_JSON}` },
        { role: "user", content: user },
      ],
    },
  );
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error(`empty response: ${JSON.stringify(data).slice(0, 200)}`);
  return content;
}

function parseReview(text) {
  const stripped = String(text)
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/```\s*$/, "")
    .trim();
  const review = JSON.parse(stripped);
  if (!["low", "medium", "high"].includes(review.risk)) {
    throw new Error(`bad risk value: ${review.risk}`);
  }
  return review;
}

async function main() {
  if (!REPO || !PR) throw new Error("GITHUB_REPOSITORY and PR_NUMBER are required");

  ensureLabel("ai-risk:low", "0e8a16", "AI review: low risk (advisory)");
  ensureLabel("ai-risk:medium", "fbca04", "AI review: medium risk (advisory)");
  ensureLabel("ai-risk:high", "d93f0b", "AI review: high risk (advisory)");

  // REST via `gh api` for JSON — but the DIFF needs a non-JSON Accept
  // header, which `gh api` refuses (HTTP 415), so that one goes through
  // curl with the same token. `gh pr view`/`gh pr diff` both flaked on the
  // runner; these surfaces have not.
  const prJson = JSON.parse(gh(["api", `repos/${REPO}/pulls/${PR}`]));
  let rawDiff;
  try {
    // `.diff` suffix returns text/plain without content negotiation —
    // `gh api` refuses non-JSON Accept headers (415), so this is curl.
    rawDiff = execFileSync(
      "curl",
      [
        "-fsS", "--max-time", "120",
        "-H", `Authorization: Bearer ${process.env.GH_TOKEN}`,
        `https://api.github.com/repos/${REPO}/pulls/${PR}.diff`,
      ],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
  } catch (err) {
    err.message = redact(err.message);
    throw err;
  }
  const diff = filterDiff(rawDiff);

  if (Buffer.byteLength(diff) > MAX_DIFF) {
    labelPr(["ai-review-skipped"]);
    upsertComment(
      `## 🤖 AI Review — skipped (diff too large)\n\nFiltered diff is ${(Buffer.byteLength(diff) / 1024).toFixed(0)}KB (budget ${Math.round(MAX_DIFF / 1024)}KB). CI lint/tsc/security still gate this PR.`,
    );
    ensureLabel("ai-review-skipped", "cccccc", "AI review skipped (diff too large)");
    console.log("ai-pr-review: diff too large — skipped");
    return;
  }

  if (PROVIDER_CHAIN.length === 0) {
    await unavailable("No AI_GATEWAY_SHARED_SECRET on this run (e.g. Dependabot PRs do not receive repo secrets).");
    return;
  }

  const system =
    "You are a senior code reviewer writing an advisory risk summary for a pull request on dineros.cc, a personal-finance web app (Next.js + Prisma + MySQL, money and encrypted user data). " +
    "You must answer ONLY with a compact single-line JSON object: {\"risk\": \"low\"|\"medium\"|\"high\", \"summary\": string, \"concerns\": string[]}. " +
    "risk=high means: auth/authz/tenant-isolation changes, data-loss or migration risk, secret handling, payment/Stripe logic, " +
    "security-sensitive input validation, bulk deletions, or changes to CI/deploy pipelines themselves. " +
    "Refactors, tests, docs, copy, and typical feature work are low/medium. Be decisive; do not inflate risk. " +
    "summary: ONE sentence. concerns: at most 3 bullets, each under 15 words (empty array for low risk). Keep the entire response under 600 characters.";

  const user =
    `PR #${PR}: ${prJson.title}\n` +
    `(${prJson.changed_files} files, +${prJson.additions}/-${prJson.deletions})\n\n` +
    `Description (truncated):\n${(prJson.body || "(none)").slice(0, 2000)}\n\n` +
    `Diff (noise files filtered):\n\n${diff.slice(0, MAX_DIFF)}`;

  let text;
  let usedProvider = "";
  const providerErrors = [];
  for (const provider of PROVIDER_CHAIN) {
    let providerError = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        text = await callLLM(provider, system, user);
        usedProvider = provider;
        break;
      } catch (err) {
        providerError = err.message;
        console.error(`${provider} attempt ${attempt} failed: ${err.message}`);
        // A gateway spend-pause (429 ai_provider_paused) is deterministic
        // for the pause TTL — don't burn the retry on it, fall through to
        // the next provider.
        if (/ai_provider_paused/.test(providerError)) break;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 5000));
      }
    }
    if (text) break;
    providerErrors.push(`${provider}: ${providerError || "no attempt made"}`);
  }
  if (!text) {
    await unavailable(
      `AI review could not complete — every configured GLM path failed.\n\n` +
        providerErrors.map((e) => `- ${e}`).join("\n") +
        remediationTips(providerErrors),
    );
    return;
  }

  let review;
  try {
    review = parseReview(text);
  } catch (err) {
    await unavailable(`AI review returned unparseable output (${err.message}).`);
    return;
  }

  // Strictly advisory summary — never holds auto-merge.
  const concerns = Array.isArray(review.concerns) ? review.concerns.slice(0, 3) : [];

  const lines = [
    `## 🤖 AI Review — risk: **${review.risk}**`,
    "",
    review.summary || "(no summary)",
  ];
  if (concerns.length) {
    lines.push("", "**Concerns:**");
    for (const c of concerns) lines.push(`- ${c}`);
  }
  lines.push(
    "",
    "Advisory summary — merges automatically once CI is green.",
    `_provider: ${usedProvider} · model: ${MODELS[usedProvider]}_`,
  );

  upsertComment(lines.join("\n"));
  labelPr([`ai-risk:${review.risk}`]);
  removeLabel("ai-review-unavailable"); // a real verdict supersedes an outage fallback
  console.log(`ai-pr-review: risk=${review.risk}`);
}

main().catch(async (err) => {
  // Catastrophic path — still degrade gracefully, never fail the check,
  // never leak a credential into the comment.
  console.error(`ai-pr-review crashed: ${redact(err.message)}`);
  try {
    await unavailable(`AI review errored (${redact(err.message)}).`);
  } catch {
    /* nothing more we can do — check still exits 0 */
  }
});
