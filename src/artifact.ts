import { z } from "zod";
import type { ExecutionRoute } from "./routing.js";
import { renderPlanAction } from "./plan-action.js";
import {
  placeFindings,
  renderOutsideFindings,
  renderReviewHeader,
  toInlineComment,
  type Finding,
  type InlineComment,
} from "./review.js";

const findingSchema = z.object({
  severity: z.enum(["P0", "P1", "P2"]),
  title: z.string().min(1).max(140),
  path: z.string().max(300),
  line: z.number().int().min(0),
  body: z.string().min(1).max(1_500),
  recommendation: z.string().min(1).max(800),
  startLine: z.number().int().min(0).default(0),
  effort: z.enum(["quick_win", "heavy_lift"]).optional(),
  basis: z.enum(["observed", "predicted"]).optional(),
  // The output schema sets length limits. An overlong field here should not discard a finished review.
  verification: z.string().default(""),
  suggestion: z.object({
    original: z.string(),
    replacement: z.string(),
  }).default({ original: "", replacement: "" }),
});

const taskSchema = z.object({
  description: z.string().min(1).max(800),
  files: z.array(z.string().max(220)).max(4),
});

const phaseSchema = z.object({
  title: z.string().min(1).max(120),
  objective: z.string().min(1).max(600),
  tasks: z.array(taskSchema).max(4),
});

export const artifactSchema = z.object({
  body: z.string().min(1).optional(),
  publishChanges: z.boolean().optional(),
  offerImplementation: z.boolean().optional(),
  intent: z.string().default("answer"),
  workflow: z.string().default("none"),
  kind: z.string().default("response"),
  verdict: z.enum(["approve", "comment", "changes_requested", "not_applicable"]).default("not_applicable"),
  confidence: z.enum(["low", "medium", "high"]).default("medium"),
  summary: z.string().min(1).max(2_000).default(""),
  findings: z.array(findingSchema).max(6).default([]),
  review: z.object({
    performed: z.boolean(),
    headline: z.string(),
    changes: z.array(z.string()),
  }).default({ performed: false, headline: "", changes: [] }),
  evidence: z.array(z.string().max(1_000)).max(4).default([]),
  designChoices: z.array(z.string().max(1_000)).max(3).default([]),
  phases: z.array(phaseSchema).max(4).default([]),
  validationPerformed: z.array(z.string().max(800)).max(4).default([]),
  validationRemaining: z.array(z.string().max(800)).max(4).default([]),
  openQuestions: z.array(z.string().max(800)).max(3).default([]),
  pullRequestTitle: z.string().max(120).default(""),
  closesIssue: z.boolean().default(false),
  issuePolish: z.object({
    needed: z.boolean(),
    title: z.string().max(256),
    body: z.string().max(20_000),
    reason: z.string().max(1_000),
  }).default({ needed: false, title: "", body: "", reason: "" }),
}).refine((artifact) => Boolean(artifact.body || artifact.summary.trim()), {
  message: "Agent response must contain a body or legacy summary",
});

export type DiffuinArtifact = z.infer<typeof artifactSchema>;

export const artifactOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["body", "publishChanges", "offerImplementation", "review", "findings", "pullRequestTitle", "closesIssue", "issuePolish"],
  properties: {
    body: { type: "string", minLength: 1 },
    publishChanges: { type: "boolean" },
    offerImplementation: { type: "boolean" },
    review: {
      type: "object",
      additionalProperties: false,
      required: ["performed", "headline", "changes"],
      properties: {
        performed: { type: "boolean" },
        headline: { type: "string", maxLength: 400 },
        changes: { type: "array", maxItems: 5, items: { type: "string", maxLength: 300 } },
      },
    },
    findings: {
      type: "array",
      maxItems: 6,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "severity", "title", "path", "startLine", "line", "body", "recommendation",
          "effort", "basis", "verification", "suggestion",
        ],
        properties: {
          severity: { type: "string", enum: ["P0", "P1", "P2"] },
          title: { type: "string" },
          path: { type: "string" },
          startLine: { type: "integer", minimum: 0 },
          line: { type: "integer", minimum: 0 },
          body: { type: "string" },
          recommendation: { type: "string" },
          effort: { type: "string", enum: ["quick_win", "heavy_lift"] },
          basis: { type: "string", enum: ["observed", "predicted"] },
          verification: { type: "string", maxLength: 1_000 },
          suggestion: {
            type: "object",
            additionalProperties: false,
            required: ["original", "replacement"],
            properties: {
              original: { type: "string", maxLength: 4_000 },
              replacement: { type: "string", maxLength: 4_000 },
            },
          },
        },
      },
    },
    pullRequestTitle: { type: "string", maxLength: 120 },
    closesIssue: { type: "boolean" },
    issuePolish: {
      type: "object",
      additionalProperties: false,
      required: ["needed", "title", "body", "reason"],
      properties: {
        needed: { type: "boolean" },
        title: { type: "string" },
        body: { type: "string" },
        reason: { type: "string" },
      },
    },
  },
} as const;

export function parseArtifact(value: string): DiffuinArtifact {
  return artifactSchema.parse(JSON.parse(value));
}

export function renderArtifact(
  artifact: DiffuinArtifact,
  route: ExecutionRoute,
  metadata: {
    elapsedSeconds: number;
    fallbackReason?: string;
    includeImplementationAction?: boolean;
    /** Set when the reply answers a pull request without publishing changes. */
    review?: { inline: boolean; patches?: Readonly<Record<string, string>> };
  },
): { body: string; inlineComments: InlineComment[]; inlineFindings: Finding[] } {
  const { inline, outside } = metadata.review?.inline
    ? placeFindings(artifact.findings, metadata.review.patches)
    : { inline: [], outside: artifact.findings };
  const isReview = artifact.review.performed || artifact.kind === "review" || artifact.findings.length > 0;
  const content = artifact.body ?? (artifact.kind === "plan"
    ? renderPlan(artifact)
    : artifact.kind === "review"
      ? `${artifact.summary}${renderEvidenceAndValidation(artifact)}`
      : renderResponse(artifact, route));
  const sections = [
    metadata.review && isReview ? renderReviewHeader(artifact.review, artifact.findings, inline) : "",
    renderOutsideFindings(outside),
    content,
    metadata.includeImplementationAction ? renderPlanAction() : "",
    renderFooter(route, metadata),
  ];
  return {
    body: sections.filter(Boolean).join("\n\n"),
    inlineComments: inline.map(toInlineComment),
    inlineFindings: inline,
  };
}

function renderPlan(artifact: DiffuinArtifact): string {
  const choices = section("Design decisions", artifact.designChoices, true);
  const phases = artifact.phases.length
    ? `\n\n### Implementation\n\n${artifact.phases.map((phase, index) => {
      const tasks = phase.tasks.map((task) => {
        const files = task.files.length ? ` (${task.files.map((file) => `\`${file}\``).join(", ")})` : "";
        return `   - ${task.description}${files}`;
      }).join("\n");
      return `${index + 1}. **${phase.title}** — ${phase.objective}${tasks ? `\n${tasks}` : ""}`;
    }).join("\n")}`
    : "";
  const questions = section("Implementation gates", artifact.openQuestions);
  return `## Implementation plan\n\n### Summary\n\n${artifact.summary}${choices}${phases}${questions}${renderEvidenceAndValidation(artifact)}`;
}

function renderResponse(artifact: DiffuinArtifact, route: ExecutionRoute): string {
  const title = route.mode === "investigate" ? "Issue investigation" : "Diffuin response";
  const recommendations = section("Recommended next steps", artifact.designChoices, true);
  const questions = section("Open questions", artifact.openQuestions);
  return `## ${title}\n\n**Confidence:** ${label(artifact.confidence)}\n\n${artifact.summary}${recommendations}${questions}${renderEvidenceAndValidation(artifact)}`;
}

function renderEvidenceAndValidation(artifact: DiffuinArtifact): string {
  const content = `${section("Evidence inspected", artifact.evidence)}${renderValidation(artifact)}`.trim();
  return content ? `\n\n<details>\n<summary>Evidence and validation</summary>\n\n${content}\n\n</details>` : "";
}

function renderValidation(artifact: DiffuinArtifact): string {
  return `${section("Validation performed", artifact.validationPerformed)}${section("Runtime validation remaining", artifact.validationRemaining)}`;
}

function section(title: string, values: string[], numbered = false): string {
  if (!values.length) return "";
  return `\n\n### ${title}\n\n${values.map((value, index) => numbered ? `${index + 1}. ${value}` : `- ${value}`).join("\n")}`;
}

function renderFooter(route: ExecutionRoute, metadata: { elapsedSeconds: number; fallbackReason?: string }): string {
  const minutes = Math.floor(metadata.elapsedSeconds / 60);
  const elapsed = `${minutes ? `${minutes}m ` : ""}${metadata.elapsedSeconds % 60}s`;
  const fallback = metadata.fallbackReason ? ` · ⚠️ ${metadata.fallbackReason}, so this fallback model answered` : "";
  return `---\n<sub>🤖 \`${route.model}\` · ${route.reasoningEffort} reasoning · ${elapsed}${fallback} · AI-generated, so check it against the current source and runtime.</sub>`;
}

function label(value: string): string {
  return value.split("_").map((part) => part[0]!.toUpperCase() + part.slice(1)).join(" ");
}
