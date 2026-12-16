// node:test spec for the genai gateway model/endpoint helpers.
// Run ONLY this file: node --test scripts/ci/gateway-model.spec.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_GATEWAY_MODEL,
  DEFAULT_GATEWAY_URL,
  chatCompletionsUrl,
  resolveGatewayModel,
} from "./gateway-model.mjs";

describe("resolveGatewayModel", () => {
  it('defaults empty / missing values to "auto"', () => {
    assert.equal(resolveGatewayModel(""), DEFAULT_GATEWAY_MODEL);
    assert.equal(resolveGatewayModel("   "), DEFAULT_GATEWAY_MODEL);
    assert.equal(resolveGatewayModel(undefined), DEFAULT_GATEWAY_MODEL);
    assert.equal(resolveGatewayModel(null), DEFAULT_GATEWAY_MODEL);
  });

  it("prefixes a bare glm-* id with zai/ for the unified route", () => {
    assert.equal(resolveGatewayModel("glm-5.3-flash"), "zai/glm-5.3-flash");
    assert.equal(resolveGatewayModel("GLM-5.3"), "zai/GLM-5.3");
  });

  it('keeps "auto" as written', () => {
    assert.equal(resolveGatewayModel("auto"), "auto");
  });

  it("passes provider-qualified ids through as written", () => {
    assert.equal(resolveGatewayModel("zai/glm-5.3"), "zai/glm-5.3");
    assert.equal(resolveGatewayModel("openai/gpt-5.6-luna"), "openai/gpt-5.6-luna");
  });
});

describe("chatCompletionsUrl", () => {
  it("falls back to the default gateway URL when unset", () => {
    assert.equal(chatCompletionsUrl(undefined), `${DEFAULT_GATEWAY_URL}/v1/chat/completions`);
    assert.equal(chatCompletionsUrl(""), `${DEFAULT_GATEWAY_URL}/v1/chat/completions`);
  });

  it("strips trailing slashes from a custom base URL", () => {
    assert.equal(
      chatCompletionsUrl("https://genai.communityop.com/"),
      "https://genai.communityop.com/v1/chat/completions",
    );
    assert.equal(
      chatCompletionsUrl("https://genai.communityop.com///"),
      "https://genai.communityop.com/v1/chat/completions",
    );
  });
});
