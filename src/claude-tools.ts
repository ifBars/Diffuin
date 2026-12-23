import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { sanitizedEnvironment } from "./environment.js";

const execFileAsync = promisify(execFile);
const BASE_REFERENCE = "refs/diffuin/base";
const PAGE_CHARS = 60_000;

export const CLAUDE_BUILTIN_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write"] as const;
const PATH_FIELDS: Readonly<Record<string, string>> = {
  Read: "file_path", Edit: "file_path", Write: "file_path", Glob: "path", Grep: "path",
};
const WRITE_TOOLS = new Set(["Edit", "Write"]);

/** Returns a denial reason, or null when the call stays inside its allowed roots. */
export async function checkToolAccess(
  toolName: string,
  input: unknown,
  workspace: string,
  readRoots: readonly string[],
): Promise<string | null> {
  if (toolName === "StructuredOutput" || /^mcp__diffuin_(?:git|github|assetripper)__/.test(toolName)) return null;
  const field = PATH_FIELDS[toolName];
  if (!field) return `${toolName} is not available`;
  const values = typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
  const requested = values[field];
  if (requested !== undefined && typeof requested !== "string") return "Invalid path";
  if (requested === undefined && field === "file_path") return "A file path is required";
  // Glob patterns can carry their own root, which would bypass the path check.
  if (toolName === "Glob" && typeof values.pattern === "string" &&
      (isAbsolute(values.pattern) || /^[~\\/]/.test(values.pattern) || values.pattern.includes(".."))) {
    return "Use a relative pattern with the path field";
  }
  if (requested?.startsWith("~")) return "Home-relative paths are not available";

  const root = await realpath(workspace);
  const target = await resolveTarget(resolve(root, requested ?? "."));
  if (!target) return "The path cannot be resolved safely";
  if (WRITE_TOOLS.has(toolName)) {
    if (!contains(root, target)) return "Only files in the target checkout can be changed";
    return relative(root, target).split(sep)[0]?.toLowerCase() === ".git" ? "Git metadata is read-only" : null;
  }
  for (const candidate of [root, ...readRoots]) {
    const allowed = await realpath(candidate).catch(() => null);
    if (allowed && contains(allowed, target)) return null;
  }
  return "The path is outside the checkout and approved reference roots";
}

/** Resolves symlinks, including in the parents of a file that does not exist yet. */
async function resolveTarget(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    // A dangling symlink exists but has no real path, and a write would follow it.
    if (await lstat(path).then(() => true, () => false)) return null;
    const parent = dirname(path);
    if (parent === path) return null;
    const resolvedParent = await resolveTarget(parent);
    return resolvedParent && join(resolvedParent, basename(path));
  }
}

function contains(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

export async function readGitDiff(
  workspace: string,
  input: { scope: "pull_request" | "workspace"; path?: string | undefined; summary?: boolean | undefined; offset?: number | undefined },
): Promise<string> {
  return page(await git(workspace, [
    "diff", "--no-ext-diff", "--no-textconv", "--find-renames",
    ...(input.summary ? ["--stat=200"] : []),
    input.scope === "pull_request" ? `${BASE_REFERENCE}...HEAD` : "HEAD",
    "--", ...(input.path ? [input.path] : []),
  ]), input.offset);
}

export async function readBaseFile(workspace: string, path: string, offset?: number): Promise<string> {
  return page(await git(workspace, ["show", "--no-textconv", `${BASE_REFERENCE}:${path}`]), offset);
}

export function createGitToolServer(workspace: string) {
  return createSdkMcpServer({
    name: "diffuin_git",
    alwaysLoad: true,
    tools: [
      tool(
        "diff",
        "Read a git diff. scope pull_request compares the PR base with HEAD. scope workspace shows your uncommitted edits to tracked files. " +
          "Start with summary: true, then read files individually with path. Long output is paged with offset.",
        {
          scope: z.enum(["pull_request", "workspace"]),
          path: z.string().optional(),
          summary: z.boolean().optional(),
          offset: z.number().int().min(0).optional(),
        },
        async (input) => toolResult(() => readGitDiff(workspace, input)),
        { annotations: { readOnlyHint: true } },
      ),
      tool(
        "base_file",
        "Read a file as it is on the pull request's base branch.",
        { path: z.string().min(1), offset: z.number().int().min(0).optional() },
        async (input) => toolResult(() => readBaseFile(workspace, input.path, input.offset)),
        { annotations: { readOnlyHint: true } },
      ),
    ],
  });
}

async function toolResult(read: () => Promise<string>) {
  try {
    return { content: [{ type: "text" as const, text: await read() }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text" as const, text: message.slice(0, 1_000) }], isError: true };
  }
}

async function git(workspace: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["--literal-pathspecs", ...args], {
    cwd: workspace,
    env: sanitizedEnvironment({ GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" }),
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    timeout: 60_000,
  });
  return stdout;
}

function page(text: string, offset = 0): string {
  const end = offset + PAGE_CHARS;
  const content = text.slice(offset, end);
  if (end < text.length) return `${content}\n[Truncated. ${text.length - end} characters remain; continue with offset ${end}.]`;
  return content || "(no content)";
}
