import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { artifactOutputSchema } from "../src/artifact.js";
import { buildClaudeOptions, ClaudeClient, ProviderUnavailableError, type ClaudeRunner } from "../src/claude.js";
import { ModelRoutedHarness } from "../src/harness.js";
import type { CodexPort } from "../src/types.js";

const run = { model: "claude-opus-5-6", reasoningEffort: "high" as const, outputSchema: artifactOutputSchema };
const assistant = (error?: string) => ({ type: "assistant", error }) as unknown as SDKMessage;
const success = { type: "result", subtype: "success", is_error: false, session_id: "session", structured_output: { body: "ok" } } as unknown as SDKMessage;
const failed = { type: "result", subtype: "success", is_error: true, session_id: "session" } as unknown as SDKMessage;

async function callHook(options: Options, tool_name: string, tool_input: unknown) {
  const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
  assert.ok(hook);
  const output = await hook(
    { hook_event_name: "PreToolUse", tool_name, tool_input } as Parameters<typeof hook>[0],
    "tool",
    { signal: new AbortController().signal },
  );
  return (output as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision;
}

describe("ClaudeClient", () => {
  let directory: string;
  before(async () => { directory = await mkdtemp(join(tmpdir(), "diffuin-claude-")); });
  after(() => rm(directory, { recursive: true, force: true }));
  const client = (runner: ClaudeRunner, timeoutMs = 5_000) =>
    new ClaudeClient(directory, { CLAUDE_CODE_OAUTH_TOKEN: "test-token" }, timeoutMs, runner);

  it("returns structured output and gives the process only its own credential", async () => {
    process.env.GITHUB_WEBHOOK_SECRET = "must-not-leak";
    let options: Options | undefined;
    const result = await client(async function* (input) { options = input.options; yield assistant(); yield success; })
      .run(directory, "review", run)
      .finally(() => { delete process.env.GITHUB_WEBHOOK_SECRET; });
    assert.deepEqual(result, { finalResponse: "{\"body\":\"ok\"}", threadId: "session", provider: "claude" });
    assert.equal(options?.env?.CLAUDE_CODE_OAUTH_TOKEN, "test-token");
    assert.equal(options?.env?.CLAUDE_CONFIG_DIR, join(directory, "claude-home"));
    assert.equal(options?.env?.GITHUB_WEBHOOK_SECRET, undefined);
    assert.equal(options?.env?.CLAUDE_CODE_DISABLE_FILE_MENTIONS, "1");
  });

  it("isolates the run from checkout settings and guards every tool call", async () => {
    const options = buildClaudeOptions(directory, {
      ...run,
      reasoningEffort: "minimal",
      githubReadSession: {
        url: "http://127.0.0.1:1/mcp", token: "read-token", repositories: [], close: () => undefined,
      },
    });
    assert.deepEqual(options.settingSources, []);
    assert.equal(options.strictMcpConfig, true);
    assert.equal(options.verbatimPrompts, true);
    assert.equal(options.permissionMode, "dontAsk");
    assert.equal(options.effort, "low");
    assert.ok(!(options.tools as string[]).includes("Bash"));
    assert.deepEqual(Object.keys(options.mcpServers ?? {}), ["diffuin_git", "diffuin_github"]);
    assert.equal(await callHook(options, "Read", { file_path: join(directory, "a.txt") }), "allow");
    assert.equal(await callHook(options, "Read", { file_path: join(directory, "..", "a.txt") }), "deny");
    assert.equal(await callHook(options, "Bash", { command: "env" }), "deny");
  });

  it("reports an unavailable provider whether the SDK returns or throws the failure", async () => {
    for (const error of ["authentication_failed", "rate_limit", "billing_error", "overloaded"]) {
      await assert.rejects(
        client(async function* () { yield assistant(error); yield failed; }).run(directory, "review", run),
        (caught) => caught instanceof ProviderUnavailableError && caught.reason === error,
      );
    }
    await assert.rejects(
      client(async function* () { yield assistant("rate_limit"); throw new Error("exit 1"); }).run(directory, "review", run),
      ProviderUnavailableError,
    );
  });

  it("does not hand over a checkout that may already have edits", async () => {
    await assert.rejects(
      client(async function* (input) {
        await callHook(input.options, "Write", { file_path: join(directory, "a.txt") });
        yield assistant("rate_limit");
        yield failed;
      }).run(directory, "implement", run),
      (caught) => !(caught instanceof ProviderUnavailableError) && /rate_limit/.test(String(caught)),
    );
  });

  it("rejects missing output and ordinary failures without a fallback", async () => {
    await assert.rejects(client(async function* () { yield assistant(); }).run(directory, "x", run), /without returning/);
    await assert.rejects(
      client(async function* () { yield assistant("invalid_request"); yield failed; }).run(directory, "x", run),
      (caught) => !(caught instanceof ProviderUnavailableError),
    );
  });

  it("aborts a run that exceeds its timeout", async () => {
    await assert.rejects(client(async function* (input) {
      await new Promise((resolve) => input.options.abortController?.signal.addEventListener("abort", resolve));
      throw new Error("aborted");
    }, 20).run(directory, "x", run), /timed out after 20ms/);
  });

  it("is selected by model", async () => {
    const port = (provider: "claude" | "codex" | "spark"): CodexPort => ({
      run: async () => ({ finalResponse: "{}", threadId: "t", provider }),
    });
    const harness = new ModelRoutedHarness(port("codex"), port("spark"), new Set(), {
      client: port("claude"), models: new Set([run.model]),
    });
    assert.equal((await harness.run(directory, "x", run)).provider, "claude");
    assert.equal((await harness.run(directory, "x", { ...run, model: "gpt-6.2-sol" })).provider, "codex");
  });
});
