import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  CLAUDE_DEFAULT_MODEL, CODEX_EFFICIENT_MODEL, DEFAULT_CLAUDE_MODELS, DEFAULT_CODEX_MODELS,
} from "./models.js";
import type { AgentProfileId, ReasoningEffort } from "./types.js";
import { loadReferenceCatalog, type ReferenceSource } from "./reference-catalog.js";
import { loadTriagePolicies, type TriagePolicy } from "./triage.js";

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  GITHUB_APP_ID: z.coerce.number().int().positive(),
  GITHUB_PRIVATE_KEY_PATH: z.string().min(1).optional(),
  GITHUB_PRIVATE_KEY_BASE64: z.string().min(1).optional(),
  GITHUB_WEBHOOK_SECRET: z.string().min(16),
  DIFFUIN_HANDLE: z.string().regex(/^[A-Za-z0-9-]+$/).default("Diffuin"),
  ALLOWED_REPOSITORIES: z.string().min(1),
  ISSUE_TRIAGE_POLICIES: z.string().optional(),
  DATA_DIR: z.string().default("./data"),
  PREFERRED_PROVIDER: z.enum(["claude", "codex"]).default("claude"),
  CLAUDE_CODE_OAUTH_TOKEN: z.string().trim().optional(),
  ANTHROPIC_API_KEY: z.string().trim().optional(),
  CLAUDE_MODEL: z.string().min(1).default(CLAUDE_DEFAULT_MODEL),
  CLAUDE_ALLOWED_MODELS: z.string().default(DEFAULT_CLAUDE_MODELS.join(",")),
  CLAUDE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60 * 60 * 1000).default(30 * 60 * 1000),
  CODEX_MODEL: z.string().default(CODEX_EFFICIENT_MODEL),
  CODEX_ALLOWED_MODELS: z.string().default(DEFAULT_CODEX_MODELS.join(",")),
  CODEX_REASONING_EFFORT: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]).default("max"),
  CODEX_REASONING_ROUTING: z.enum(["true", "false"]).default("true").transform((value) => value === "true"),
  ROUTING_ADVISOR_ENABLED: z.enum(["true", "false"]).default("true").transform((value) => value === "true"),
  ROUTING_ADVISOR_MODEL: z.string().min(1).default(CODEX_EFFICIENT_MODEL),
  ROUTING_ADVISOR_TIMEOUT_MS: z.coerce.number().int().min(1000).max(2 * 60 * 1000).default(30_000),
  SPARK_COMMAND: z.string().min(1).default("spark"),
  SPARK_MODELS: z.string().default(""),
  SPARK_REASONING_EFFORT: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]).default("medium"),
  SPARK_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60 * 60 * 1000).default(30 * 60 * 1000),
  SPARK_ALLOW_UNSANDBOXED_COMMANDS: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  JOB_POLL_INTERVAL_MS: z.coerce.number().int().min(100).default(1000),
  DIFFUIN_PROFILE: z.enum(["general", "schedule-one"]).default("schedule-one"),
  SKILL_ROOT: z.string().min(1).default("./skills"),
  SCHEDULE_ONE_SKILL_PATH: z.string().min(1).default("./skills/schedule-one-modding"),
  SCHEDULE_ONE_CODE_ARCHIVER_URL: z.string().url().default("https://github.com/k073l/s1-codearchiver.git"),
  SCHEDULE_ONE_ASSETRIPPER_PATH: z.string().min(1).optional(),
  SCHEDULE_ONE_REFERENCES_PATH: z.string().min(1).default("./references.json"),
}).refine(
  (value) => Boolean(value.GITHUB_PRIVATE_KEY_PATH) !== Boolean(value.GITHUB_PRIVATE_KEY_BASE64),
  { message: "Set exactly one of GITHUB_PRIVATE_KEY_PATH or GITHUB_PRIVATE_KEY_BASE64" },
);

export interface ClaudeConfig {
  preferred: boolean;
  model: string;
  models: ReadonlySet<string>;
  credentials: Readonly<Record<string, string>>;
  timeoutMs: number;
}

export interface Config {
  port: number;
  githubAppId: number;
  githubPrivateKey: string;
  githubWebhookSecret: string;
  handle: string;
  allowedRepositories: ReadonlySet<string>;
  issueTriagePolicies?: ReadonlyMap<string, TriagePolicy>;
  dataDir: string;
  /** Present only when Claude credentials are configured. */
  claude?: ClaudeConfig | undefined;
  codexModel: string;
  allowedCodexModels: ReadonlySet<string>;
  codexReasoningEffort: ReasoningEffort;
  autoReasoningRouting: boolean;
  routingAdvisorEnabled: boolean;
  routingAdvisorModel: string;
  routingAdvisorTimeoutMs: number;
  sparkCommand: string;
  sparkModels: ReadonlySet<string>;
  sparkReasoningEffort: ReasoningEffort;
  sparkTimeoutMs: number;
  sparkAllowUnsandboxedCommands: boolean;
  jobPollIntervalMs: number;
  agentProfile: AgentProfileId;
  skillRoot: string;
  scheduleOneSkillPath: string;
  scheduleOneCodeArchiverUrl: string;
  scheduleOneAssetRipperPath?: string | undefined;
  scheduleOneReferenceSources?: readonly ReferenceSource[];
}

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.parse(environment);
  const allowedRepositories = new Set(
    parsed.ALLOWED_REPOSITORIES.split(",").map((value) => value.trim().toLowerCase()).filter(Boolean),
  );
  const allowedCodexModels = new Set(
    parsed.CODEX_ALLOWED_MODELS.split(",").map((value) => value.trim()).filter(Boolean),
  );
  allowedCodexModels.add(parsed.CODEX_MODEL);
  const sparkModels = new Set(
    parsed.SPARK_MODELS.split(",").map((value) => value.trim()).filter(Boolean),
  );
  for (const model of sparkModels) allowedCodexModels.add(model);

  // The subscription token wins, so a leftover API key cannot silently switch to metered billing.
  const claudeCredentials: Record<string, string> | undefined = parsed.CLAUDE_CODE_OAUTH_TOKEN
    ? { CLAUDE_CODE_OAUTH_TOKEN: parsed.CLAUDE_CODE_OAUTH_TOKEN }
    : parsed.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: parsed.ANTHROPIC_API_KEY } : undefined;

  return {
    port: parsed.PORT,
    githubAppId: parsed.GITHUB_APP_ID,
    githubPrivateKey: parsed.GITHUB_PRIVATE_KEY_PATH
      ? readFileSync(resolve(parsed.GITHUB_PRIVATE_KEY_PATH), "utf8")
      : Buffer.from(parsed.GITHUB_PRIVATE_KEY_BASE64!, "base64").toString("utf8"),
    githubWebhookSecret: parsed.GITHUB_WEBHOOK_SECRET,
    handle: parsed.DIFFUIN_HANDLE,
    allowedRepositories,
    issueTriagePolicies: loadTriagePolicies(parsed.ISSUE_TRIAGE_POLICIES, allowedRepositories),
    dataDir: resolve(parsed.DATA_DIR),
    claude: claudeCredentials ? {
      preferred: parsed.PREFERRED_PROVIDER === "claude",
      model: parsed.CLAUDE_MODEL,
      models: new Set([
        parsed.CLAUDE_MODEL,
        ...parsed.CLAUDE_ALLOWED_MODELS.split(",").map((value) => value.trim()).filter(Boolean),
      ]),
      credentials: claudeCredentials,
      timeoutMs: parsed.CLAUDE_TIMEOUT_MS,
    } : undefined,
    codexModel: parsed.CODEX_MODEL,
    allowedCodexModels,
    codexReasoningEffort: parsed.CODEX_REASONING_EFFORT,
    autoReasoningRouting: parsed.CODEX_REASONING_ROUTING,
    routingAdvisorEnabled: parsed.ROUTING_ADVISOR_ENABLED,
    routingAdvisorModel: parsed.ROUTING_ADVISOR_MODEL,
    routingAdvisorTimeoutMs: parsed.ROUTING_ADVISOR_TIMEOUT_MS,
    sparkCommand: parsed.SPARK_COMMAND,
    sparkModels,
    sparkReasoningEffort: parsed.SPARK_REASONING_EFFORT,
    sparkTimeoutMs: parsed.SPARK_TIMEOUT_MS,
    sparkAllowUnsandboxedCommands: parsed.SPARK_ALLOW_UNSANDBOXED_COMMANDS,
    jobPollIntervalMs: parsed.JOB_POLL_INTERVAL_MS,
    agentProfile: parsed.DIFFUIN_PROFILE,
    skillRoot: resolve(parsed.SKILL_ROOT),
    scheduleOneSkillPath: resolve(parsed.SCHEDULE_ONE_SKILL_PATH),
    scheduleOneCodeArchiverUrl: parsed.SCHEDULE_ONE_CODE_ARCHIVER_URL,
    scheduleOneReferenceSources: parsed.DIFFUIN_PROFILE === "schedule-one"
      ? loadReferenceCatalog(resolve(parsed.SCHEDULE_ONE_REFERENCES_PATH))
      : [],
    scheduleOneAssetRipperPath: parsed.SCHEDULE_ONE_ASSETRIPPER_PATH
      ? resolve(parsed.SCHEDULE_ONE_ASSETRIPPER_PATH)
      : undefined,
  };
}
