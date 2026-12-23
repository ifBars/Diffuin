import type { DiffuinArtifact } from "./artifact.js";

export type Finding = DiffuinArtifact["findings"][number];

export interface InlineComment {
  path: string;
  line: number;
  startLine?: number;
  body: string;
}

const SEVERITIES = {
  P0: { icon: "🔴", label: "Critical", alert: "CAUTION", verdict: "Blocking problems found" },
  P1: { icon: "🟠", label: "Major", alert: "IMPORTANT", verdict: "Changes recommended" },
  P2: { icon: "🧹", label: "Minor", alert: "NOTE", verdict: "Minor issues only" },
} as const;
const SEVERITY_ORDER = ["P0", "P1", "P2"] as const;

/**
 * Splits findings into those GitHub accepts as inline comments and those that need the main reply.
 * One rejected line makes GitHub refuse the whole review, so every location is checked against the diff first.
 * Without patches the reported lines are trusted, but suggestions are dropped because nothing confirms their range.
 */
export function placeFindings(
  findings: readonly Finding[],
  patches?: Readonly<Record<string, string>>,
): { inline: Finding[]; outside: Finding[] } {
  const inline: Finding[] = [];
  const outside: Finding[] = [];
  for (const finding of findings) {
    const placed = placeFinding(finding, patches);
    if (placed) inline.push(placed);
    else outside.push(withoutRange(finding));
  }
  return { inline, outside };
}

function placeFinding(finding: Finding, patches?: Readonly<Record<string, string>>): Finding | null {
  if (!finding.path || finding.line <= 0) return null;
  if (!patches) return withoutRange(finding);
  const patch = Object.hasOwn(patches, finding.path) ? patches[finding.path]! : "";
  const hunk = rightSideHunks(patch).find(({ start, lines }) =>
    finding.line >= start && finding.line < start + lines.length);
  if (!hunk) return null;
  const startLine = finding.startLine || finding.line;
  if (startLine > finding.line || startLine < hunk.start) return withoutRange(finding);
  const current = hunk.lines.slice(startLine - hunk.start, finding.line - hunk.start + 1);
  const { original, replacement } = finding.suggestion;
  const applies = original !== "" && sameLines(splitLines(original), current) &&
    !sameLines(splitLines(replacement), current);
  return { ...finding, startLine, suggestion: applies ? finding.suggestion : { original: "", replacement: "" } };
}

function withoutRange(finding: Finding): Finding {
  return { ...finding, startLine: 0, suggestion: { original: "", replacement: "" } };
}

function rightSideHunks(patch: string): Array<{ start: number; lines: string[] }> {
  const hunks: Array<{ start: number; lines: string[] }> = [];
  for (const line of patch.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) hunks.push({ start: Number(header[1]), lines: [] });
    else if (line.startsWith("+") || line.startsWith(" ")) hunks.at(-1)?.lines.push(line.slice(1));
  }
  return hunks;
}

function splitLines(value: string): string[] {
  return value.replace(/\r?\n$/, "").split("\n");
}

function sameLines(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((line, index) => line.trimEnd() === right[index]!.trimEnd());
}

export function toInlineComment(finding: Finding): InlineComment {
  return {
    path: finding.path,
    line: finding.line,
    ...(finding.startLine > 0 && finding.startLine < finding.line ? { startLine: finding.startLine } : {}),
    body: renderFinding(finding),
  };
}

/** Renders the verdict from the findings themselves, so the two cannot disagree. */
export function renderReviewHeader(
  review: DiffuinArtifact["review"],
  findings: readonly Finding[],
  inline: readonly Finding[],
): string {
  const worst = SEVERITY_ORDER.find((severity) => findings.some((finding) => finding.severity === severity));
  const { alert, icon, verdict } = worst
    ? SEVERITIES[worst]
    : { alert: "TIP", icon: "✅", verdict: "No problems found" };
  const counts = SEVERITY_ORDER.flatMap((severity) => {
    const count = findings.filter((finding) => finding.severity === severity).length;
    return count ? [`${count} ${SEVERITIES[severity].label.toLowerCase()}`] : [];
  });
  const headline = oneLine(review.headline);
  const callout = [`> [!${alert}]`, `> ${icon} **${[verdict, ...counts].join(" · ")}**`, ...(headline ? [">", `> ${headline}`] : [])];
  const changes = review.changes.length
    ? `\n\n### Reviewed changes\n\n${review.changes.map((change) => `- ${oneLine(change)}`).join("\n")}`
    : "";
  const list = inline.length
    ? `\n\n### Inline findings\n\n${inline.map((finding) =>
      `- ${SEVERITIES[finding.severity].icon} **${oneLine(finding.title)}** · \`${location(finding)}\``).join("\n")}`
    : "";
  return `${callout.join("\n")}${changes}${list}`;
}

export function renderOutsideFindings(findings: readonly Finding[]): string {
  if (!findings.length) return "";
  return `### Findings not placed on a diff line\n\n${findings.map((finding) => {
    const place = location(finding);
    return `${place ? `\`${place}\`\n\n` : ""}${renderFinding(finding)}`;
  }).join("\n\n---\n\n")}`;
}

function renderFinding(finding: Finding): string {
  const { icon, label } = SEVERITIES[finding.severity];
  const badges = [
    `${icon} **${label}**`,
    ...(finding.effort ? [finding.effort === "quick_win" ? "⚡ Quick win" : "🏗️ Heavy lift"] : []),
    ...(finding.basis ? [finding.basis === "observed" ? "🔬 Observed" : "🔮 Predicted from the code"] : []),
  ];
  const { original, replacement } = finding.suggestion;
  const suggestion = original
    ? `\n\n${fenced(replacement.replace(/\r?\n$/, ""), "suggestion")}`
    : "";
  const verification = finding.verification.trim()
    ? `\n\n${collapsed("🧪 How to verify", finding.verification.trim())}`
    : "";
  return `${badges.join(" · ")}\n\n**${oneLine(finding.title)}**\n\n${finding.body}\n\n**Recommended change:** ${finding.recommendation}${suggestion}${verification}\n\n${
    collapsed("🤖 Prompt for AI agents", fenced(agentPrompt(finding), "text"))}`;
}

function agentPrompt(finding: Finding): string {
  const place = location(finding);
  return [
    "Check this finding against the current code. Fix it only if it still applies, and keep the change minimal.",
    ...(place ? [`Location: ${place}`] : []),
    `Problem: ${oneLine(finding.title)}`,
    finding.body,
    `Recommended change: ${finding.recommendation}`,
  ].join("\n\n");
}

function location(finding: Finding): string {
  if (!finding.path || finding.line <= 0) return finding.path;
  const start = finding.startLine > 0 && finding.startLine < finding.line ? `${finding.startLine}-` : "";
  return `${finding.path}:${start}${finding.line}`;
}

function collapsed(summary: string, content: string): string {
  return `<details>\n<summary>${summary}</summary>\n\n${content}\n\n</details>`;
}

/** Uses a fence longer than any run of backticks in the content, so the content cannot close it. */
function fenced(content: string, language: string): string {
  const longest = Math.max(2, ...[...content.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${content ? `${content}\n` : ""}${fence}`;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
