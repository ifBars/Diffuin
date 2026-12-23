export const CODEX_EFFICIENT_MODEL = "gpt-6-luna";
export const CODEX_BALANCED_MODEL = "gpt-6.2-sol";
export const CODEX_HARDEST_MODEL = "gpt-6.3-astra";
export const CLAUDE_DEFAULT_MODEL = "claude-opus-5-6";

export const DEFAULT_CODEX_MODELS = [CODEX_EFFICIENT_MODEL, CODEX_BALANCED_MODEL, CODEX_HARDEST_MODEL] as const;
export const DEFAULT_CLAUDE_MODELS = [
  CLAUDE_DEFAULT_MODEL, "claude-sonnet-5-6", "claude-fable-5-2", "claude-haiku-5-5",
] as const;

// Short names that are practical to type in a GitHub comment on a phone.
const MODEL_ALIASES: ReadonlyMap<string, string> = new Map([
  ["claude", CLAUDE_DEFAULT_MODEL],
  ["opus", CLAUDE_DEFAULT_MODEL],
  ["sonnet", "claude-sonnet-5-6"],
  ["fable", "claude-fable-5-2"],
  ["haiku", "claude-haiku-5-5"],
  ["codex", CODEX_BALANCED_MODEL],
  ["sol", CODEX_BALANCED_MODEL],
  ["luna", CODEX_EFFICIENT_MODEL],
  ["astra", CODEX_HARDEST_MODEL],
]);

export function resolveModelAlias(value: string): string {
  return MODEL_ALIASES.get(value.toLowerCase()) ?? value;
}
