import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  query,
  type McpServerConfig,
  type Options,
  type SDKAssistantMessageError,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { CLAUDE_BUILTIN_TOOLS, checkToolAccess, createGitToolServer } from "./claude-tools.js";
import { sanitizedEnvironment } from "./environment.js";
import type { CodexPort, CodexResult } from "./types.js";

type RunOptions = Parameters<CodexPort["run"]>[2];
export type ClaudeRunner = (input: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

const UNAVAILABLE_ERRORS: ReadonlySet<SDKAssistantMessageError> = new Set<SDKAssistantMessageError>([
  "authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required",
  "billing_error", "rate_limit", "overloaded", "server_error", "model_not_found",
]);

const HARNESS_GUIDANCE = [
  "You are running unattended in Diffuin, so nobody can answer questions or approve tools.",
  "There is no shell. Where the task mentions git diff commands, use mcp__diffuin_git__diff and mcp__diffuin_git__base_file.",
  "You cannot build or run tests here. Report those checks as remaining, never as performed.",
  "File access is limited to the target checkout and the reference roots named in the task.",
].join("\n");

/** The provider could not serve the run and the checkout is still untouched, so another provider may take over. */
export class ProviderUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`Claude is unavailable (${reason})`);
    this.name = "ProviderUnavailableError";
  }
}

export class ClaudeClient implements CodexPort {
  constructor(
    private readonly dataDir: string,
    private readonly credentials: Readonly<Record<string, string>>,
    private readonly timeoutMs: number,
    private readonly runner: ClaudeRunner = query,
  ) {}

  async run(workingDirectory: string, prompt: string, options: RunOptions): Promise<CodexResult> {
    const configDir = join(this.dataDir, "claude-home");
    await mkdir(configDir, { recursive: true });
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), this.timeoutMs);
    let editsAllowed = false;
    let failure: SDKAssistantMessageError | undefined;
    try {
      const messages = this.runner({
        prompt,
        options: {
          ...buildClaudeOptions(workingDirectory, options, () => { editsAllowed = true; }),
          abortController,
          env: sanitizedEnvironment({
            ...this.credentials,
            CLAUDE_CONFIG_DIR: configDir,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
            CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
            CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
            MAX_MCP_OUTPUT_TOKENS: "60000",
          }),
        },
      });
      for await (const message of messages) {
        if (message.type === "assistant") {
          failure = message.error;
        } else if (message.type === "result") {
          if (message.subtype === "success" && !message.is_error && message.structured_output) {
            return {
              finalResponse: JSON.stringify(message.structured_output),
              threadId: message.session_id,
              provider: "claude",
            };
          }
          throw new Error(`Claude did not return a usable result (${failure ?? message.subtype})`);
        }
      }
      throw new Error("Claude completed without returning a result");
    } catch (error) {
      if (abortController.signal.aborted) throw new Error(`Claude timed out after ${this.timeoutMs}ms`);
      if (failure && UNAVAILABLE_ERRORS.has(failure) && !editsAllowed) throw new ProviderUnavailableError(failure);
      throw error;
    } finally {
      clearTimeout(timer);
      abortController.abort();
    }
  }
}

export function buildClaudeOptions(
  workingDirectory: string,
  options: RunOptions,
  onEditAllowed: () => void = () => undefined,
): Options {
  const readRoots = options.readRoots ?? [];
  const { $schema: _dialect, ...schema } = options.outputSchema as Record<string, unknown>;
  return {
    cwd: workingDirectory,
    model: options.model,
    effort: options.reasoningEffort === "minimal" ? "low" : options.reasoningEffort,
    tools: [...CLAUDE_BUILTIN_TOOLS],
    // Anything the guard below does not explicitly allow is denied instead of prompting.
    permissionMode: "dontAsk",
    hooks: {
      PreToolUse: [{
        hooks: [async (input) => {
          if (input.hook_event_name !== "PreToolUse") return {};
          const denial = await checkToolAccess(input.tool_name, input.tool_input, workingDirectory, readRoots)
            .catch(() => "The tool request could not be checked");
          if (!denial && (input.tool_name === "Edit" || input.tool_name === "Write")) onEditAllowed();
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: denial ? "deny" : "allow",
              ...(denial ? { permissionDecisionReason: denial } : {}),
            },
          };
        }],
      }],
    },
    // The checkout may be a contributor's branch: never load its settings, hooks, MCP servers, or CLAUDE.md.
    settingSources: [],
    // Issue and PR text can contain "@/path", which would attach that file without passing the guard.
    verbatimPrompts: true,
    strictMcpConfig: true,
    mcpServers: {
      diffuin_git: createGitToolServer(workingDirectory),
      ...brokerServer("diffuin_github", options.githubReadSession),
      ...brokerServer("diffuin_assetripper", options.assetRipperReadSession),
    },
    systemPrompt: { type: "preset", preset: "claude_code", append: HARNESS_GUIDANCE },
    outputFormat: { type: "json_schema", schema },
    persistSession: false,
  };
}

function brokerServer(name: string, session?: { url: string; token: string }): Record<string, McpServerConfig> {
  return session
    ? { [name]: { type: "http", url: session.url, headers: { Authorization: `Bearer ${session.token}` }, alwaysLoad: true } }
    : {};
}
