import { App, Octokit } from "octokit";
import { canWrite } from "./mention.js";
import type { InlineComment } from "./review.js";
import { issueTemplatePath, templateReminder } from "./issue-template.js";
import type {
  GitHubPort,
  GitHubReadSource,
  IssueCommentContext,
  IssueContext,
  PullRequestContext,
  PullRequestReviewContext,
  WorkRequest,
} from "./types.js";

export class GitHubClient implements GitHubPort, GitHubReadSource {
  private readonly app: App;
  private readonly publicGitHub = new Octokit();

  constructor(appId: number, privateKey: string, webhookSecret: string) {
    this.app = new App({ appId, privateKey, webhooks: { secret: webhookSecret } });
  }

  private installation(request: WorkRequest) {
    return this.app.getInstallationOctokit(request.installationId);
  }

  async getActorPermission(request: WorkRequest): Promise<string> {
    const octokit = await this.installation(request);
    const response = await octokit.rest.repos.getCollaboratorPermissionLevel({
      owner: request.owner,
      repo: request.repo,
      username: request.actor,
    });
    return response.data.permission;
  }

  async addReaction(request: WorkRequest, reaction: "+1" | "eyes" | "rocket" | "confused"): Promise<void> {
    if (request.commentKind === "review" || request.commentKind === "triage") return;
    const octokit = await this.installation(request);
    const create = request.commentKind === "review_comment"
      ? octokit.rest.reactions.createForPullRequestReviewComment
      : octokit.rest.reactions.createForIssueComment;
    await create({
      owner: request.owner,
      repo: request.repo,
      comment_id: request.commentId,
      content: reaction,
    });
  }

  async comment(request: WorkRequest, body: string): Promise<number> {
    const octokit = await this.installation(request);
    const response = await octokit.rest.issues.createComment({
      owner: request.owner,
      repo: request.repo,
      issue_number: request.issueNumber,
      body,
    });
    return response.data.id;
  }

  async updateComment(request: WorkRequest, commentId: number, body: string): Promise<void> {
    const octokit = await this.installation(request);
    await octokit.rest.issues.updateComment({
      owner: request.owner,
      repo: request.repo,
      comment_id: commentId,
      body,
    });
  }

  async reviewPullRequest(
    request: WorkRequest,
    commitSha: string,
    comments: InlineComment[],
  ): Promise<number[]> {
    const octokit = await this.installation(request);
    const response = await octokit.rest.pulls.createReview({
      owner: request.owner,
      repo: request.repo,
      pull_number: request.issueNumber,
      // The lines were checked against this commit, and the head can move during a run.
      commit_id: commitSha,
      event: "COMMENT",
      comments: comments.map(({ startLine, ...comment }) => ({
        ...comment,
        side: "RIGHT" as const,
        ...(startLine ? { start_line: startLine, start_side: "RIGHT" as const } : {}),
      })),
    });
    const delivered = await octokit.paginate(octokit.rest.pulls.listCommentsForReview, {
      owner: request.owner,
      repo: request.repo,
      pull_number: request.issueNumber,
      review_id: response.data.id,
      per_page: 100,
    });
    return delivered.map((comment) => comment.id);
  }

  async getDefaultBranch(request: WorkRequest): Promise<string> {
    const octokit = await this.installation(request);
    const response = await octokit.rest.repos.get({ owner: request.owner, repo: request.repo });
    return response.data.default_branch;
  }

  async getTrustedReferenceSha(request: WorkRequest): Promise<string> {
    const octokit = await this.installation(request);
    if (request.kind === "pull_request") {
      const response = await octokit.rest.pulls.get({
        owner: request.owner,
        repo: request.repo,
        pull_number: request.issueNumber,
      });
      return response.data.base.sha;
    }
    const repository = await octokit.rest.repos.get({ owner: request.owner, repo: request.repo });
    const branch = await octokit.rest.repos.getBranch({
      owner: request.owner,
      repo: request.repo,
      branch: repository.data.default_branch,
    });
    return branch.data.commit.sha;
  }

  async hasBranch(request: WorkRequest, branch: string): Promise<boolean> {
    const octokit = await this.installation(request);
    try {
      await octokit.rest.repos.getBranch({ owner: request.owner, repo: request.repo, branch });
      return true;
    } catch (error) {
      if (error && typeof error === "object" && "status" in error && error.status === 404) return false;
      throw error;
    }
  }

  async listReviewCommentReactions(
    request: WorkRequest,
    commentId: number,
  ): Promise<Array<{ actor: string; signal: "positive" | "negative" }>> {
    const octokit = await this.installation(request);
    const reactions = await octokit.paginate(octokit.rest.reactions.listForPullRequestReviewComment, {
      owner: request.owner,
      repo: request.repo,
      comment_id: commentId,
      per_page: 100,
    });
    const candidates = reactions.flatMap((reaction) => {
      const actor = reaction.user?.login;
      if (!actor || (reaction.content !== "+1" && reaction.content !== "-1")) return [];
      return [{ actor, signal: reaction.content === "+1" ? "positive" as const : "negative" as const }];
    });
    const authorized = await Promise.all(candidates.map(async (reaction) => {
      try {
        const permission = await octokit.rest.repos.getCollaboratorPermissionLevel({
          owner: request.owner,
          repo: request.repo,
          username: reaction.actor,
        });
        return canWrite(permission.data.permission) ? reaction : null;
      } catch {
        return null;
      }
    }));
    return authorized.filter((reaction): reaction is (typeof candidates)[number] => reaction !== null);
  }

  async getIssue(request: WorkRequest): Promise<IssueContext> {
    const octokit = await this.installation(request);
    const response = await octokit.rest.issues.get({
      owner: request.owner,
      repo: request.repo,
      issue_number: request.issueNumber,
    });
    return {
      title: response.data.title,
      body: response.data.body ?? null,
      labels: response.data.labels.map((label) => typeof label === "string" ? label : label.name ?? ""),
      assignees: (response.data.assignees ?? []).map((assignee) => assignee.login),
      state: response.data.state,
      isPullRequest: Boolean(response.data.pull_request),
      comments: await this.getConversation(request),
    };
  }

  async getPullRequest(request: WorkRequest): Promise<PullRequestContext> {
    const octokit = await this.installation(request);
    const response = await octokit.rest.pulls.get({
      owner: request.owner,
      repo: request.repo,
      pull_number: request.issueNumber,
    });
    const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
      owner: request.owner,
      repo: request.repo,
      pull_number: request.issueNumber,
      per_page: 100,
    }, (page) => page.data.map(({ filename, patch }) => ({ filename, patch })));
    return {
      baseBranch: response.data.base.ref,
      author: response.data.user?.login ?? "",
      state: response.data.state,
      headBranch: response.data.head.ref,
      headSha: response.data.head.sha,
      headRepository: response.data.head.repo?.full_name ?? "",
      title: response.data.title,
      body: response.data.body,
      additions: response.data.additions,
      deletions: response.data.deletions,
      changedFiles: response.data.changed_files,
      files: files.map((file) => file.filename),
      patches: Object.fromEntries(files.flatMap((file) => file.patch ? [[file.filename, file.patch]] : [])),
      comments: await this.getConversation(request),
    };
  }

  async getPullRequestReview(request: WorkRequest): Promise<PullRequestReviewContext> {
    const octokit = await this.installation(request);
    const review = await octokit.rest.pulls.getReview({
      owner: request.owner, repo: request.repo,
      pull_number: request.issueNumber, review_id: request.commentId,
    });
    const comments = await octokit.paginate(octokit.rest.pulls.listCommentsForReview, {
      owner: request.owner, repo: request.repo,
      pull_number: request.issueNumber, review_id: request.commentId, per_page: 100,
    });
    return {
      id: review.data.id,
      actor: review.data.user?.login ?? "",
      state: review.data.state,
      body: compactContext(review.data.body ?? ""),
      comments: comments.map((comment) => ({
        id: comment.id, body: compactContext(comment.body), path: comment.path,
        line: comment.line ?? comment.original_line ?? null,
        diffHunk: compactContext(comment.diff_hunk),
        ...(comment.in_reply_to_id ? { replyTo: comment.in_reply_to_id } : {}),
      })),
    };
  }

  async replyToReviewComment(request: WorkRequest, commentId: number, body: string): Promise<void> {
    const octokit = await this.installation(request);
    await octokit.rest.pulls.createReplyForReviewComment({
      owner: request.owner, repo: request.repo, pull_number: request.issueNumber,
      comment_id: commentId, body,
    });
  }

  async updateIssue(request: WorkRequest, input: { title: string; body: string }): Promise<void> {
    const octokit = await this.installation(request);
    await octokit.rest.issues.update({
      owner: request.owner,
      repo: request.repo,
      issue_number: request.issueNumber,
      title: input.title,
      body: input.body,
    });
  }

  async listIssueLabels(request: WorkRequest): Promise<Array<{ name: string; description: string | null }>> {
    const octokit = await this.installation(request);
    const labels = await octokit.paginate(octokit.rest.issues.listLabelsForRepo, {
      owner: request.owner, repo: request.repo, per_page: 100,
    });
    return labels.map(({ name, description }) => ({ name, description }));
  }

  async applyIssueTriage(request: WorkRequest, input: { title: string; addLabels: string[]; assignees?: string[]; expected: IssueContext }): Promise<void> {
    const octokit = await this.installation(request);
    const target = { owner: request.owner, repo: request.repo, issue_number: request.issueNumber };
    const current = await octokit.rest.issues.get(target);
    if (current.data.pull_request || current.data.state !== "open") throw new Error("Triage target is not an open issue");
    const currentLabels = current.data.labels.map((label) => typeof label === "string" ? label : label.name ?? "");
    if (current.data.title !== input.expected.title || (current.data.body ?? null) !== input.expected.body ||
        JSON.stringify(currentLabels) !== JSON.stringify(input.expected.labels) ||
        JSON.stringify((current.data.assignees ?? []).map((assignee) => assignee.login)) !== JSON.stringify(input.expected.assignees ?? [])) {
      throw new Error("Triage target changed before delivery");
    }
    // Additive API preserves labels that maintainers applied during classification.
    if (input.addLabels.length) await octokit.rest.issues.addLabels({ ...target, labels: input.addLabels });
    // Labels go first: the title may lose a type prefix that only they replace.
    if (current.data.title !== input.title) {
      const latest = await octokit.rest.issues.get(target);
      if (latest.data.title !== input.expected.title) throw new Error("Triage target changed before delivery");
      await octokit.rest.issues.update({ ...target, title: input.title });
    }
    if (input.assignees?.length) {
      const assigned = await octokit.rest.issues.addAssignees({ ...target, assignees: input.assignees });
      if (input.assignees.some((login) => !assigned.data.assignees?.some((user) => user.login.toLowerCase() === login.toLowerCase()))) {
        throw new Error("Configured triage assignee is not assignable");
      }
    }
  }

  async readIssueTemplate(request: WorkRequest, path: string): Promise<string> {
    issueTemplatePath.parse(path);
    const octokit = await this.installation(request);
    const ref = await this.getDefaultBranch(request);
    const { data } = await octokit.rest.repos.getContent({ owner: request.owner, repo: request.repo, path, ref });
    if (Array.isArray(data) || data.type !== "file" || !("content" in data) || data.encoding !== "base64" || data.size > 100_000) {
      throw new Error("Issue template is not a supported file");
    }
    return Buffer.from(data.content, "base64").toString("utf8");
  }

  async remindIssueTemplate(request: WorkRequest, kind: "bug" | "feature", path: string, expectedBody: string | null): Promise<boolean> {
    const body = templateReminder(kind, request.repository, path);
    const marker = `<!-- diffuin:template-reminder:${kind} -->`;
    const octokit = await this.installation(request);
    const { data: app } = await this.app.octokit.request("GET /app");
    const comments = await octokit.paginate(octokit.rest.issues.listComments, {
      owner: request.owner, repo: request.repo, issue_number: request.issueNumber, per_page: 100,
    });
    if (comments.some((comment) => comment.user?.type === "Bot" && comment.user.login === `${app!.slug}[bot]` && comment.body?.includes(marker))) return false;
    const { data: issue } = await octokit.rest.issues.get({ owner: request.owner, repo: request.repo, issue_number: request.issueNumber });
    if (issue.pull_request || issue.state !== "open" || (issue.body ?? null) !== expectedBody) return false;
    await this.comment(request, body);
    return true;
  }

  async getInstallationToken(request: WorkRequest): Promise<string> {
    const authentication = await this.app.octokit.auth({
      type: "installation",
      installationId: request.installationId,
      repositoryIds: [request.repositoryId],
    });
    if (!authentication || typeof authentication !== "object" || !("token" in authentication)) {
      throw new Error("GitHub did not return an installation token");
    }
    return String(authentication.token);
  }

  async createPullRequest(
    request: WorkRequest,
    input: { head: string; base: string; title: string; body: string },
  ): Promise<{ number: number; url: string }> {
    const octokit = await this.installation(request);
    const response = await octokit.rest.pulls.create({
      owner: request.owner,
      repo: request.repo,
      head: input.head,
      base: input.base,
      title: input.title,
      body: input.body,
    });
    return { number: response.data.number, url: response.data.html_url };
  }

  async readRepository(request: WorkRequest, repository: string): Promise<unknown> {
    const { owner, repo } = splitRepository(repository);
    const { octokit, metadata } = await this.authorizedReadClient(request, owner, repo);
    const response = metadata ?? await octokit.rest.repos.get({ owner, repo });
    return {
      repository: response.data.full_name,
      description: response.data.description,
      visibility: response.data.visibility,
      defaultBranch: response.data.default_branch,
      archived: response.data.archived,
      fork: response.data.fork,
      language: response.data.language,
      updatedAt: response.data.updated_at,
    };
  }

  async getReferenceToken(request: WorkRequest, repository: string): Promise<string> {
    const { owner, repo } = splitRepository(repository);
    // Recheck actor access even when a private reference is already cached.
    const { metadata } = await this.authorizedReadClient(request, owner, repo);
    if (!metadata) throw new Error("Reference repository metadata is unavailable");
    const authentication = await this.app.octokit.auth({
      type: "installation",
      installationId: request.installationId,
      repositoryIds: [metadata.data.id],
      permissions: { contents: "read" },
    });
    if (!authentication || typeof authentication !== "object" || !("token" in authentication)) {
      throw new Error("GitHub did not return a reference read token");
    }
    return String(authentication.token);
  }

  async readFile(
    request: WorkRequest,
    repository: string,
    path: string,
    ref?: string,
  ): Promise<unknown> {
    const { owner, repo } = splitRepository(repository);
    const { octokit } = await this.authorizedReadClient(request, owner, repo);
    const response = await octokit.rest.repos.getContent({ owner, repo, path, ...(ref ? { ref } : {}) });
    if (Array.isArray(response.data)) {
      return {
        repository,
        path,
        ref: ref ?? null,
        entries: response.data.slice(0, 200).map((entry) => ({
          name: entry.name,
          path: entry.path,
          type: entry.type,
          size: entry.size,
          sha: entry.sha,
        })),
      };
    }
    if (response.data.type !== "file" || !("content" in response.data)) {
      return { repository, path, ref: ref ?? null, type: response.data.type, sha: response.data.sha };
    }
    if (response.data.size > 100_000) {
      throw new Error(`File is ${response.data.size} bytes; the read-only file limit is 100000 bytes`);
    }
    const content = Buffer.from(response.data.content, "base64").toString("utf8");
    if (content.includes("\0") || replacementCharacterRatio(content) > 0.01) {
      throw new Error("Binary files are not available through the GitHub read broker");
    }
    return {
      repository,
      path: response.data.path,
      ref: ref ?? null,
      sha: response.data.sha,
      size: response.data.size,
      content,
    };
  }

  async searchCode(request: WorkRequest, repository: string, query: string): Promise<unknown> {
    const { owner, repo } = splitRepository(repository);
    const { octokit } = await this.authorizedReadClient(request, owner, repo);
    const unscopedQuery = query.replace(/\b(?:repo|org|user):\S+/gi, " ").trim();
    if (unscopedQuery.length < 2) throw new Error("Code search query is empty after removing scope qualifiers");
    const response = await octokit.rest.search.code({
      q: `${unscopedQuery} repo:${owner}/${repo}`,
      per_page: 20,
    });
    return {
      repository,
      query: unscopedQuery,
      totalCount: response.data.total_count,
      results: response.data.items
        .filter((item) => item.repository.full_name.toLowerCase() === repository.toLowerCase())
        .slice(0, 20)
        .map((item) => ({ path: item.path, sha: item.sha, url: item.html_url })),
    };
  }

  async readIssue(request: WorkRequest, repository: string, number: number): Promise<unknown> {
    const { owner, repo } = splitRepository(repository);
    const { octokit } = await this.authorizedReadClient(request, owner, repo);
    const [issue, comments] = await Promise.all([
      octokit.rest.issues.get({ owner, repo, issue_number: number }),
      octokit.rest.issues.listComments({ owner, repo, issue_number: number, per_page: 20, sort: "created", direction: "desc" }),
    ]);
    return {
      repository,
      number,
      title: issue.data.title,
      state: issue.data.state,
      author: issue.data.user?.login ?? null,
      labels: issue.data.labels.map((label) => typeof label === "string" ? label : label.name),
      body: compactReadValue(issue.data.body ?? "", 40_000),
      comments: comments.data.reverse().map((comment) => ({
        author: comment.user?.login ?? null,
        createdAt: comment.created_at,
        body: compactReadValue(comment.body ?? "", 12_000),
      })),
    };
  }

  async readPullRequest(request: WorkRequest, repository: string, number: number): Promise<unknown> {
    const { owner, repo } = splitRepository(repository);
    const { octokit } = await this.authorizedReadClient(request, owner, repo);
    const [pull, files, comments] = await Promise.all([
      octokit.rest.pulls.get({ owner, repo, pull_number: number }),
      octokit.rest.pulls.listFiles({ owner, repo, pull_number: number, per_page: 100 }),
      octokit.rest.issues.listComments({ owner, repo, issue_number: number, per_page: 20, sort: "created", direction: "desc" }),
    ]);
    return {
      repository,
      number,
      title: pull.data.title,
      state: pull.data.state,
      draft: pull.data.draft,
      author: pull.data.user?.login ?? null,
      base: `${pull.data.base.repo.full_name}:${pull.data.base.ref}`,
      head: `${pull.data.head.repo?.full_name ?? "unknown"}:${pull.data.head.ref}`,
      additions: pull.data.additions,
      deletions: pull.data.deletions,
      changedFiles: pull.data.changed_files,
      body: compactReadValue(pull.data.body ?? "", 40_000),
      files: files.data.map((file) => ({
        path: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch: compactReadValue(file.patch ?? "", 20_000),
      })),
      comments: comments.data.reverse().map((comment) => ({
        author: comment.user?.login ?? null,
        createdAt: comment.created_at,
        body: compactReadValue(comment.body ?? "", 12_000),
      })),
    };
  }

  private async authorizedReadClient(request: WorkRequest, owner: string, repo: string) {
    const installation = await this.installation(request);
    let octokit: typeof installation | Octokit = installation;
    let metadata;
    try {
      metadata = await installation.rest.repos.get({ owner, repo });
    } catch (error) {
      if (!isNotFoundOrForbidden(error)) throw error;
      metadata = await this.publicGitHub.rest.repos.get({ owner, repo });
      octokit = this.publicGitHub;
    }
    if (metadata.data.private) {
      try {
        const permission = await installation.rest.repos.getCollaboratorPermissionLevel({
          owner,
          repo,
          username: request.actor,
        });
        if (permission.data.permission === "none") {
          throw new Error("actor has no repository permission");
        }
      } catch {
        throw new Error(`Private repository ${owner}/${repo} is not readable by @${request.actor} through this installation`);
      }
    }
    return { octokit, metadata };
  }

  private async getConversation(request: WorkRequest): Promise<IssueCommentContext[]> {
    const octokit = await this.installation(request);
    const comments = await octokit.paginate(octokit.rest.issues.listComments, {
      owner: request.owner,
      repo: request.repo,
      issue_number: request.issueNumber,
      per_page: 100,
    }, (page) => page.data.map((comment) => ({
      id: comment.id,
      author: comment.user?.login ?? "unknown",
      body: compactContext(comment.body ?? ""),
    })));
    return comments.slice(-8);
  }
}

function splitRepository(repository: string): { owner: string; repo: string } {
  const match = repository.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!match) throw new Error(`Invalid GitHub repository: ${repository}`);
  return { owner: match[1]!, repo: match[2]! };
}

function isNotFoundOrForbidden(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  return error.status === 403 || error.status === 404;
}

function replacementCharacterRatio(value: string): number {
  if (!value.length) return 0;
  return (value.match(/\uFFFD/g)?.length ?? 0) / value.length;
}

function compactReadValue(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}\n\n[Content truncated by Diffuin.]`;
}

function compactContext(body: string): string {
  const limit = 12_000;
  if (body.length <= limit) return body;
  const boundary = body.lastIndexOf("\n\n", limit);
  const end = boundary >= 8_000 ? boundary : limit;
  return `${body.slice(0, end)}\n\n[Earlier comment shortened for prompt context.]`;
}
