import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shouldConsultRoutingAdvisor } from "../src/routing-advisor.js";
import { routeExecution, validateOverrides } from "../src/routing.js";
import type { Job, PullRequestContext } from "../src/types.js";

const config = {
  codexModel: "gpt-6-luna",
  allowedCodexModels: new Set(["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"]),
  sparkModels: new Set(["gpt-5.3-codex-spark"]),
  sparkReasoningEffort: "medium" as const,
  codexReasoningEffort: "max" as const,
  autoReasoningRouting: true,
};

const job = {
  id: "job",
  deliveryId: "delivery",
  installationId: 1,
  repositoryId: 2,
  repository: "ifBars/S1API",
  owner: "ifBars",
  repo: "S1API",
  issueNumber: 1,
  commentId: 3,
  actor: "ifBars",
  kind: "pull_request",
  task: "review this pull request",
  mode: "review",
  closeIssueOnMerge: false,
  status: "running",
  createdAt: "now",
  updatedAt: "now",
} satisfies Job;

function pullRequest(overrides: Partial<PullRequestContext> = {}): PullRequestContext {
  return {
    title: "Small documentation fix",
    body: "Clarifies one sentence.",
    baseBranch: "beta",
    headBranch: "docs",
    headSha: "abc",
    headRepository: "ifBars/S1API",
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    files: ["S1API/docs/example.md"],
    ...overrides,
  };
}

describe("routeExecution", () => {
  it("uses medium for a small low-risk review", () => {
    const route = routeExecution(job, pullRequest(), pullRequest(), config);
    assert.equal(route.reasoningEffort, "medium");
    assert.equal(route.model, "gpt-6-luna");
  });

  it("passes free-form PR review language through for agent interpretation", () => {
    const automatic = { ...job, mode: "auto" as const, task: "review this change for regressions" };
    assert.equal(routeExecution(automatic, pullRequest(), pullRequest(), config).mode, "auto");
  });

  it("passes direct PR change language through without verb routing", () => {
    const automatic = { ...job, mode: "auto" as const, task: "remove x from this PR" };
    const route = routeExecution(automatic, pullRequest(), pullRequest(), config);
    assert.equal(route.mode, "auto");
    assert.equal(route.model, "gpt-6-luna");
    assert.equal(route.reasoningEffort, "medium");
    assert.equal(route.reason, "bounded request");

    for (const task of ["move x beside the other helper", "How does x work in this PR?"]) {
      const followUp = routeExecution({ ...automatic, task }, pullRequest(), pullRequest(), config);
      assert.equal(followUp.model, "gpt-6-luna");
      assert.equal(followUp.reasoningEffort, "medium");
    }
  });

  it("escalates a large review to max", () => {
    const pr = pullRequest({ changedFiles: 25, additions: 2_000, deletions: 500 });
    const route = routeExecution(job, pr, pr, config);
    assert.equal(route.reasoningEffort, "max");
    assert.equal(route.model, "gpt-6.3-astra");
  });

  it("uses Sol for a substantial review below the Astra threshold", () => {
    const pr = pullRequest({ changedFiles: 8, additions: 600 });
    const route = routeExecution(job, pr, pr, config);
    assert.equal(route.reasoningEffort, "xhigh");
    assert.equal(route.model, "gpt-6.2-sol");
  });

  it("reserves Astra for exceptionally broad source-backed work", () => {
    const route = routeExecution(
      { ...job, kind: "issue", mode: "investigate", task: "Investigate the entire state machine." },
      { title: "Networking and persistence", body: "multiplayer save load lifecycle " + "details ".repeat(1_400) },
      null,
      config,
    );
    assert.equal(route.model, "gpt-6.3-astra");
    assert.equal(route.reasoningEffort, "max");
  });

  it("does not select Astra merely because max effort was requested", () => {
    const route = routeExecution({ ...job, requestedReasoningEffort: "max" }, pullRequest(), pullRequest(), config);
    assert.equal(route.model, "gpt-6.2-sol");
    assert.equal(route.reasoningEffort, "max");
  });

  it("falls back to Sol when Astra is unavailable for the hardest review", () => {
    const pr = pullRequest({ changedFiles: 25 });
    const route = routeExecution(job, pr, pr, {
      ...config,
      allowedCodexModels: new Set(["gpt-6-luna", "gpt-6.2-sol"]),
    });
    assert.equal(route.model, "gpt-6.2-sol");
    assert.equal(route.reasoningEffort, "max");
  });

  it("maps the legacy minimal effort override to low for the current models", () => {
    for (const requestedModel of ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"]) {
      const route = routeExecution(
        { ...job, requestedModel, requestedReasoningEffort: "minimal" },
        pullRequest(), pullRequest(), config,
      );
      assert.equal(route.model, requestedModel);
      assert.equal(route.reasoningEffort, "low");
    }
  });

  it("routes focused plans to high and honors explicit overrides", () => {
    const planJob = { ...job, kind: "issue" as const, mode: "plan" as const };
    const route = routeExecution(planJob, { title: "Add a station", body: "Small API" }, null, config);
    assert.equal(route.model, "gpt-6.2-sol");
    assert.equal(route.reasoningEffort, "high");
    assert.equal(
      routeExecution({ ...planJob, requestedReasoningEffort: "high" }, { title: "Add a station", body: null }, null, config).reasoningEffort,
      "high",
    );
  });

  it("passes an open-PR follow-up through for agent interpretation", () => {
    const implementation = {
      ...job,
      kind: "issue" as const,
      mode: "auto" as const,
      task: "Open a PR against stable to fix the persistence issue.",
    };
    assert.equal(routeExecution(implementation, { title: "Persistence bug", body: "Saved state resets." }, null, config).mode, "auto");
  });

  it("routes source-backed issue research above a focused answer", () => {
    const investigation = {
      ...job,
      kind: "issue" as const,
      mode: "auto" as const,
      task: "Research this issue accordingly.",
    };
    const route = routeExecution(
      investigation,
      { title: "IL2CPP NPC lifecycle bug", body: "A custom NPC enters the property unexpectedly." },
      null,
      config,
    );
    assert.equal(route.mode, "auto");
    assert.equal(route.model, "gpt-6.2-sol");
    assert.equal(route.reasoningEffort, "high");
  });

  it("uses the configured fallback when automatic routing is disabled", () => {
    assert.equal(
      routeExecution(job, pullRequest(), pullRequest(), { ...config, autoReasoningRouting: false }).reasoningEffort,
      "max",
    );
  });

  it("rejects models outside the deployment allowlist", () => {
    assert.match(validateOverrides({ ...job, requestedModel: "unknown" }, config) ?? "", /not allowed/);
  });

  it("preserves explicit model and effort overrides", () => {
    const explicit = { ...job, requestedModel: "gpt-6.3-astra", requestedReasoningEffort: "xhigh" as const };
    const route = routeExecution(explicit, pullRequest(), pullRequest(), config);
    assert.equal(route.model, "gpt-6.3-astra");
    assert.equal(route.reasoningEffort, "xhigh");
  });

  it("routes speed-prioritized pull-request reviews through Spark", () => {
    const sparkConfig = {
      ...config,
      allowedCodexModels: new Set([...config.allowedCodexModels, "gpt-5.3-codex-spark"]),
    };
    for (const task of [
      "quick review",
      "fast PR review please",
      "review this quickly",
      "quickly review this",
      "take a quick pass over this",
    ]) {
      const route = routeExecution({ ...job, task }, pullRequest(), pullRequest(), sparkConfig);
      assert.equal(route.model, "gpt-5.3-codex-spark");
      assert.equal(route.reasoningEffort, "medium");
      assert.match(route.reason, /speed-prioritized review/);
    }
  });

  it("raises non-trivial quick reviews to high reasoning", () => {
    const sparkConfig = {
      ...config,
      allowedCodexModels: new Set([...config.allowedCodexModels, "gpt-5.3-codex-spark"]),
    };
    const complexPullRequest = pullRequest({ changedFiles: 8, additions: 550, deletions: 50 });
    const route = routeExecution(
      { ...job, task: "quick review" },
      complexPullRequest,
      complexPullRequest,
      sparkConfig,
    );
    assert.equal(route.model, "gpt-5.3-codex-spark");
    assert.equal(route.reasoningEffort, "high");
    assert.match(route.reason, /Spark large-review floor/);
  });

  it("does not lower a configured Spark effort for large quick reviews", () => {
    const sparkConfig = {
      ...config,
      allowedCodexModels: new Set([...config.allowedCodexModels, "gpt-5.3-codex-spark"]),
      sparkReasoningEffort: "xhigh" as const,
    };
    const complexPullRequest = pullRequest({ changedFiles: 25, additions: 2_000, deletions: 500 });
    const route = routeExecution(
      { ...job, task: "quick review" },
      complexPullRequest,
      complexPullRequest,
      sparkConfig,
    );
    assert.equal(route.reasoningEffort, "xhigh");
  });

  it("preserves an explicit Spark reasoning override", () => {
    const sparkConfig = {
      ...config,
      allowedCodexModels: new Set([...config.allowedCodexModels, "gpt-5.3-codex-spark"]),
    };
    const route = routeExecution(
      { ...job, requestedModel: "gpt-5.3-codex-spark", requestedReasoningEffort: "high" },
      pullRequest(),
      pullRequest(),
      sparkConfig,
    );
    assert.equal(route.model, "gpt-5.3-codex-spark");
    assert.equal(route.reasoningEffort, "high");
    assert.equal(route.reason, "explicit mention override");
  });

  it("keeps an explicit model override above the quick-review shortcut", () => {
    const sparkConfig = {
      ...config,
      allowedCodexModels: new Set([...config.allowedCodexModels, "gpt-5.3-codex-spark"]),
    };
    const route = routeExecution(
      { ...job, task: "quick review", requestedModel: "gpt-6.3-astra" },
      pullRequest(),
      pullRequest(),
      sparkConfig,
    );
    assert.equal(route.model, "gpt-6.3-astra");
  });

  it("respects disabled automatic routing for quick reviews", () => {
    const route = routeExecution(
      { ...job, task: "quick review" },
      pullRequest(),
      pullRequest(),
      {
        ...config,
        autoReasoningRouting: false,
        allowedCodexModels: new Set([...config.allowedCodexModels, "gpt-5.3-codex-spark"]),
      },
    );
    assert.equal(route.model, "gpt-6-luna");
  });

  it("does not route unrelated fast wording through Spark", () => {
    const sparkConfig = {
      ...config,
      allowedCodexModels: new Set([...config.allowedCodexModels, "gpt-5.3-codex-spark"]),
    };
    const route = routeExecution(
      { ...job, mode: "auto", task: "fix the fast-path cache invalidation" },
      pullRequest(),
      pullRequest(),
      sparkConfig,
    );
    assert.notEqual(route.model, "gpt-5.3-codex-spark");
  });

  it("uses the configured fallback when the preferred routed model is unavailable", () => {
    const route = routeExecution(job, pullRequest(), pullRequest(), {
      ...config,
      allowedCodexModels: new Set(["custom-deployment-model"]),
      codexModel: "custom-deployment-model",
    });
    assert.equal(route.model, "custom-deployment-model");
  });
});

describe("Claude routing", () => {
  const claude = { preferred: true, model: "claude-opus-5-6", models: new Set(["claude-opus-5-6", "claude-sonnet-5-6"]) };
  const withClaude = { ...config, claude };
  const large = pullRequest({ changedFiles: 25 });

  it("prefers Claude and keeps the Codex route as the fallback", () => {
    const route = routeExecution(job, pullRequest(), pullRequest(), withClaude);
    assert.equal(route.provider, "claude");
    assert.equal(route.model, "claude-opus-5-6");
    assert.equal(route.reasoningEffort, "medium");
    assert.equal(route.fallback?.model, "gpt-6-luna");
    assert.equal(shouldConsultRoutingAdvisor(job, route), false);
  });

  it("caps automatic effort at xhigh but honors an explicit max", () => {
    const route = routeExecution(job, large, large, withClaude);
    assert.equal(route.reasoningEffort, "xhigh");
    assert.equal(route.fallback?.model, "gpt-6.3-astra");
    assert.equal(route.fallback?.reasoningEffort, "max");
    const fixed = routeExecution(job, pullRequest(), pullRequest(), { ...withClaude, autoReasoningRouting: false });
    assert.equal(fixed.reasoningEffort, "xhigh");
    const explicit = routeExecution({ ...job, requestedReasoningEffort: "max" }, large, large, withClaude);
    assert.equal(explicit.reasoningEffort, "max");
  });

  it("keeps quick reviews at medium without falling back to Spark", () => {
    const route = routeExecution({ ...job, task: "quick review" }, large, large, {
      ...withClaude, allowedCodexModels: new Set([...config.allowedCodexModels, "gpt-5.3-codex-spark"]),
    });
    assert.equal(route.reasoningEffort, "medium");
    assert.match(route.reason, /speed-prioritized/);
    assert.equal(route.fallback?.model, "gpt-6.3-astra");
  });

  it("honors explicit models from either provider without a silent fallback", () => {
    const sonnet = routeExecution({ ...job, requestedModel: "claude-sonnet-5-6" }, pullRequest(), pullRequest(), withClaude);
    assert.equal(sonnet.model, "claude-sonnet-5-6");
    assert.equal(sonnet.fallback, undefined);
    const sol = routeExecution({ ...job, requestedModel: "gpt-6.2-sol" }, pullRequest(), pullRequest(), withClaude);
    assert.equal(sol.model, "gpt-6.2-sol");
    assert.equal(sol.provider, undefined);
    assert.equal(validateOverrides({ ...job, requestedModel: "claude-sonnet-5-6" }, withClaude), null);
    assert.match(validateOverrides({ ...job, requestedModel: "claude-sonnet-5-6" }, config) ?? "", /not allowed/);
  });

  it("stays on Codex when Codex is preferred", () => {
    const route = routeExecution(job, pullRequest(), pullRequest(), { ...config, claude: { ...claude, preferred: false } });
    assert.equal(route.model, "gpt-6-luna");
    assert.equal(route.provider, undefined);
  });
});
