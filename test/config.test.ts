import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.js";

const baseEnvironment: NodeJS.ProcessEnv = {
  GITHUB_APP_ID: "1",
  GITHUB_PRIVATE_KEY_BASE64: Buffer.from("test-key").toString("base64"),
  GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
  ALLOWED_REPOSITORIES: "octo-org/example",
};

describe("loadConfig profiles", () => {
  it("defaults to the current model tiers and a Luna routing advisor", () => {
    const config = loadConfig(baseEnvironment);
    assert.equal(config.codexModel, "gpt-6-luna");
    assert.equal(config.routingAdvisorModel, "gpt-6-luna");
    assert.deepEqual([...config.allowedCodexModels], [
      "gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra",
    ]);
    assert.equal(config.sparkModels.size, 0);
  });

  it("enables and prefers Claude only when it has a credential", () => {
    assert.equal(loadConfig({ ...baseEnvironment, CLAUDE_CODE_OAUTH_TOKEN: " " }).claude, undefined);
    const claude = loadConfig({
      ...baseEnvironment, CLAUDE_CODE_OAUTH_TOKEN: "subscription", ANTHROPIC_API_KEY: "metered",
    }).claude;
    assert.equal(claude?.preferred, true);
    assert.equal(claude?.model, "claude-opus-5-6");
    assert.deepEqual(claude?.credentials, { CLAUDE_CODE_OAUTH_TOKEN: "subscription" });
    const optional = loadConfig({
      ...baseEnvironment, ANTHROPIC_API_KEY: "metered", PREFERRED_PROVIDER: "codex", CLAUDE_ALLOWED_MODELS: "",
    }).claude;
    assert.equal(optional?.preferred, false);
    assert.deepEqual([...optional?.models ?? []], ["claude-opus-5-6"]);
    assert.deepEqual(optional?.credentials, { ANTHROPIC_API_KEY: "metered" });
  });

  it("preserves the Schedule One profile for existing deployments", () => {
    const config = loadConfig(baseEnvironment);

    assert.equal(config.agentProfile, "schedule-one");
    assert.match(config.scheduleOneSkillPath, /skills[\\/]schedule-one-modding$/);
  });

  it("selects the domain-neutral profile independently of Schedule One settings", () => {
    const config = loadConfig({ ...baseEnvironment, DIFFUIN_PROFILE: "general", SKILL_ROOT: "./skills" });

    assert.equal(config.agentProfile, "general");
    assert.match(config.skillRoot, /skills$/);
  });
});
