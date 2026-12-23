import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseArtifact, renderArtifact } from "../src/artifact.js";
import { placeFindings, toInlineComment, type Finding } from "../src/review.js";
import type { ExecutionRoute } from "../src/routing.js";

const route: ExecutionRoute = { mode: "review", model: "claude-opus-5-6", reasoningEffort: "high", reason: "test" };
const patches = {
  "src/a.cs": [
    "@@ -8,4 +8,5 @@ class A",
    " {",
    "-    Old();",
    "+    First();\r",
    "+    Second();",
    "     Third();",
    " }",
    "\\ No newline at end of file",
    "@@ -40 +41,2 @@",
    " keep",
    "+added",
  ].join("\n"),
};

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    severity: "P1", title: "Wrong call", path: "src/a.cs", startLine: 9, line: 10,
    body: "The call order is wrong.", recommendation: "Swap the calls.",
    effort: "quick_win", basis: "predicted", verification: "Run the server.",
    suggestion: { original: "    First();\n    Second();", replacement: "    Second();\n    First();" },
    ...overrides,
  };
}

describe("finding placement", () => {
  it("keeps a range and its suggestion when the quoted lines match the diff", () => {
    const { inline, outside } = placeFindings([finding()], patches);
    assert.equal(outside.length, 0);
    const comment = toInlineComment(inline[0]!);
    assert.equal(comment.startLine, 9);
    assert.equal(comment.line, 10);
    assert.ok(comment.body.startsWith("🟠 **Major** · ⚡ Quick win · 🔮 Predicted from the code\n\n**Wrong call**"));
    assert.ok(comment.body.includes("```suggestion\n    Second();\n    First();\n```"));
    assert.match(comment.body, /<summary>🧪 How to verify<\/summary>/);
    assert.match(comment.body, /<summary>🤖 Prompt for AI agents<\/summary>[\s\S]*Location: src\/a\.cs:9-10/);
  });

  it("drops a suggestion that quotes different lines but keeps the comment", () => {
    for (const suggestion of [
      { original: "    Second();\n    Third();", replacement: "x" },
      { original: "    First();", replacement: "x" },
      { original: "    First();\n    Second();", replacement: "    First();\n    Second();\n" },
    ]) {
      const { inline } = placeFindings([finding({ suggestion })], patches);
      assert.equal(inline.length, 1);
      assert.doesNotMatch(toInlineComment(inline[0]!).body, /```suggestion/);
    }
  });

  it("falls back to one line when the range leaves the hunk", () => {
    for (const startLine of [2, 11]) {
      const comment = toInlineComment(placeFindings([finding({ startLine })], patches).inline[0]!);
      assert.equal(comment.startLine, undefined);
      assert.equal(comment.line, 10);
      assert.doesNotMatch(comment.body, /```suggestion/);
    }
  });

  it("moves only the findings GitHub would reject", () => {
    const { inline, outside } = placeFindings([
      finding(),
      finding({ line: 42, startLine: 42 }),
      finding({ line: 13, startLine: 13 }),
      finding({ path: "src/big.cs" }),
      finding({ path: "constructor" }),
      finding({ path: "", line: 0, startLine: 0 }),
    ], patches);
    assert.deepEqual(inline.map(({ line }) => line), [10, 42]);
    assert.equal(outside.length, 4);
  });

  it("supports deleting lines and content that contains code fences", () => {
    const deletion = placeFindings([finding({ suggestion: { original: "    First();\n    Second();", replacement: "" } })], patches);
    assert.ok(toInlineComment(deletion.inline[0]!).body.includes("```suggestion\n```"));
    const fenced = placeFindings([finding({ suggestion: { original: "    First();\n    Second();", replacement: "```\ncode\n```" } })], patches);
    assert.ok(toInlineComment(fenced.inline[0]!).body.includes("````suggestion\n```\ncode\n```\n````"));
  });
});

describe("review reply", () => {
  const render = (findings: Finding[], review = { performed: true, headline: "One\nresult.", changes: ["Adds a guard."] }) =>
    renderArtifact(
      parseArtifact(JSON.stringify({ body: "Remaining checks.", review, findings })),
      route,
      { elapsedSeconds: 5, review: { inline: true, patches } },
    ).body;

  it("takes the verdict from the worst finding", () => {
    assert.match(render([finding({ severity: "P2" }), finding({ severity: "P0" })]), /^> \[!CAUTION\]\n> 🔴 \*\*Blocking problems found · 1 critical · 1 minor\*\*\n>\n> One result\.\n\n### Reviewed changes/);
    assert.match(render([finding({ severity: "P2" })]), /^> \[!NOTE\]\n> 🧹 \*\*Minor issues only · 1 minor\*\*/);
    assert.match(render([]), /^> \[!TIP\]\n> ✅ \*\*No problems found\*\*/);
  });

  it("shows no verdict when the request was not a review", () => {
    assert.ok(render([], { performed: false, headline: "", changes: [] }).startsWith("Remaining checks."));
  });

  it("keeps the full text of a finding that has no diff line", () => {
    const body = render([finding(), finding({ title: "Elsewhere", path: "src/other.cs", line: 7, startLine: 7 })]);
    assert.match(body, /### Inline findings\n\n- 🟠 \*\*Wrong call\*\*/);
    assert.match(body, /### Findings not placed on a diff line\n\n`src\/other\.cs:7`[\s\S]*\*\*Elsewhere\*\*[\s\S]*Swap the calls/);
  });
});
