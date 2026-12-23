import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { checkToolAccess, readBaseFile, readGitDiff } from "../src/claude-tools.js";

const exec = promisify(execFile);

describe("Claude tool access", () => {
  let root: string;
  let workspace: string;
  let reference: string;
  let outside: string;
  const check = (tool: string, input: unknown) => checkToolAccess(tool, input, workspace, [reference]);

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "diffuin-tools-"));
    [workspace, reference, outside] = ["work", "reference", "work-private"].map((name) => join(root, name)) as [string, string, string];
    await Promise.all([mkdir(join(workspace, ".git"), { recursive: true }), mkdir(reference), mkdir(outside)]);
    await Promise.all([workspace, reference, outside].map((directory) => writeFile(join(directory, "file.txt"), "text")));
    // Junctions need no elevation on Windows; other platforms ignore the type.
    await symlink(outside, join(workspace, "escape"), "junction");
    await symlink(join(root, "missing"), join(workspace, "dangling"), "junction");
  });
  after(() => rm(root, { recursive: true, force: true }));

  it("reads the checkout and approved references only", async () => {
    assert.equal(await check("Read", { file_path: join(workspace, "file.txt") }), null);
    assert.equal(await check("Read", { file_path: join(reference, "file.txt") }), null);
    assert.equal(await check("Grep", { pattern: "x" }), null);
    assert.equal(await check("Glob", { pattern: "**/*.ts", path: reference }), null);
    assert.match(await check("Read", { file_path: join(outside, "file.txt") }) ?? "", /outside/);
    assert.match(await check("Read", { file_path: "../work-private/file.txt" }) ?? "", /outside/);
    assert.match(await check("Grep", { pattern: "x", path: outside }) ?? "", /outside/);
    assert.match(await check("Read", { file_path: "~/.claude/.credentials.json" }) ?? "", /Home/);
    assert.ok(await check("Read", {}));
    assert.ok(await check("Read", { file_path: 3 }));
  });

  it("rejects glob patterns that carry their own root", async () => {
    for (const pattern of ["/etc/*", "C:\\Users\\*", "../**", "src/../../*", "~/*"]) {
      assert.ok(await check("Glob", { pattern }), pattern);
    }
  });

  it("does not follow symlinks out of the checkout", async () => {
    assert.match(await check("Read", { file_path: join(workspace, "escape", "file.txt") }) ?? "", /outside/);
    assert.match(await check("Write", { file_path: join(workspace, "escape", "new", "file.txt") }) ?? "", /Only files/);
    assert.match(await check("Write", { file_path: join(workspace, "dangling") }) ?? "", /safely/);
    assert.match(await check("Write", { file_path: join(workspace, "dangling", "file.txt") }) ?? "", /safely/);
  });

  it("writes only inside the checkout and never to git metadata", async () => {
    assert.equal(await check("Edit", { file_path: join(workspace, "file.txt") }), null);
    assert.equal(await check("Write", { file_path: join(workspace, "new", "deep", "file.txt") }), null);
    assert.equal(await check("Write", { file_path: join(workspace, ".github", "file.yml") }), null);
    assert.match(await check("Edit", { file_path: join(reference, "file.txt") }) ?? "", /Only files/);
    assert.match(await check("Write", { file_path: join(workspace, ".git", "config") }) ?? "", /Git metadata/);
    assert.match(await check("Write", { file_path: join(workspace, ".GIT", "hooks", "x") }) ?? "", /Git metadata/);
  });

  it("allows only Diffuin's own MCP servers and denies every other tool", async () => {
    assert.equal(await check("StructuredOutput", {}), null);
    assert.equal(await check("mcp__diffuin_git__diff", {}), null);
    assert.equal(await check("mcp__diffuin_github__read", {}), null);
    for (const tool of ["Bash", "WebFetch", "Task", "NotebookEdit", "mcp__other__read", "mcp__diffuin_gitevil__read"]) {
      assert.match(await check(tool, {}) ?? "", /not available/, tool);
    }
  });
});

describe("Claude git tools", () => {
  let workspace: string;
  const git = (...args: string[]) => exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd: workspace });

  before(async () => {
    workspace = await mkdtemp(join(tmpdir(), "diffuin-git-"));
    await git("init", "-q");
    await writeFile(join(workspace, "a.txt"), "before\n");
    await writeFile(join(workspace, "b.txt"), "same\n");
    await git("add", ".");
    await git("commit", "-qm", "base");
    await git("update-ref", "refs/diffuin/base", "HEAD");
    await writeFile(join(workspace, "a.txt"), "after\n");
    await writeFile(join(workspace, "b.txt"), `${"x".repeat(70_000)}\n`);
    await git("commit", "-qam", "change");
    await writeFile(join(workspace, "a.txt"), "uncommitted\n");
  });
  after(() => rm(workspace, { recursive: true, force: true }));

  it("reads the pull request diff, local edits, and base files", async () => {
    assert.match(await readGitDiff(workspace, { scope: "pull_request", summary: true }), /2 files changed/);
    const diff = await readGitDiff(workspace, { scope: "pull_request", path: "a.txt" });
    assert.match(diff, /-before[\s\S]*\+after/);
    assert.doesNotMatch(diff, /b\.txt/);
    assert.match(await readGitDiff(workspace, { scope: "workspace" }), /\+uncommitted/);
    assert.match(await readBaseFile(workspace, "a.txt"), /^before/);
  });

  it("pages long output and treats option-like paths literally", async () => {
    const first = await readGitDiff(workspace, { scope: "pull_request", path: "b.txt" });
    assert.match(first, /continue with offset 60000/);
    assert.doesNotMatch(await readGitDiff(workspace, { scope: "pull_request", path: "b.txt", offset: 60_000 }), /Truncated/);
    assert.equal(await readGitDiff(workspace, { scope: "pull_request", path: "--output=leak.txt" }), "(no content)");
  });
});
