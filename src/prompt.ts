/**
 * Summarizer prompt for pi-cold-start-compaction. Pure: no pi imports, no I/O.
 *
 * The seven-section schema keeps the produced summary compatible with what pi
 * expects of a compaction summary (plain markdown replacing the summarized
 * prefix) while preserving the operational detail a session needs to resume:
 * exact paths, commands, service names, token counts, error text.
 *
 * The prompt is carried in `Context.systemPrompt`, with the serialized
 * conversation in the single user turn, so a model that needs a leading user
 * message is never handed an empty one.
 */

/** Ordered section headings the summarizer must emit. */
export const SUMMARY_SECTIONS: readonly string[] = [
  "Goal",
  "Constraints & Preferences",
  "Progress",
  "Key Decisions",
  "Files",
  "Next Steps",
  "Critical Context",
];

export interface SummaryPromptInput {
  /** Summary written by an earlier compaction, if any. */
  previousSummary?: string | undefined;
  /** Focus text the user passed to /compact. */
  customInstructions?: string | undefined;
  /** Replaced by the conversation body in the user turn. */
  conversationPlaceholder?: string | undefined;
}

const SECTION_CONTRACT = SUMMARY_SECTIONS.map((heading, index) => `${index + 1}. ${heading}`).join("\n");

/** System instructions for the summarizer call. */
export function buildSummarySystemPrompt(input: SummaryPromptInput = {}): string {
  const parts: string[] = [
    "You are a context-compaction summarizer for a coding agent session.",
    "The summary replaces the conversation history it covers, so anything not written here is lost to the agent.",
    "",
    "Emit exactly these markdown sections, in this order, with no preamble and no closing remarks:",
    SECTION_CONTRACT,
    "",
    "Section content:",
    "- Goal: the current objective in one or two sentences.",
    "- Constraints & Preferences: durable user rules, scope limits, and policies the agent must keep honouring.",
    "- Progress: bullets grouped under Done / In Progress / Blocked, each with the evidence that proves it (file, command, test result).",
    "- Key Decisions: the decision plus the reason, so later turns do not relitigate it.",
    "- Files: files read, and files modified, as the paths appear in the conversation.",
    "- Next Steps: ordered, concrete, resumable actions.",
    "- Critical Context: exact paths, commands, service names, model ids, ports, token counts, and verbatim error text that later turns need.",
    "",
    "Rules:",
    "- Preserve identifiers exactly as written: file paths, function and symbol names, model ids, ports, commands, flags, numbers.",
    "- Never paraphrase an error message, a stack frame, a hash, a version, or a credential placeholder.",
    "- Prefer terse bullets over prose. No meta-commentary about summarizing, no \"the user asked\" narration.",
    "- Record facts only. Do not invent work that the conversation does not show.",
  ];

  if (input.previousSummary !== undefined && input.previousSummary.trim() !== "") {
    parts.push(
      "",
      "A previous compaction summary is provided. Carry it forward: keep every item that is still true, fold the new conversation into the same seven sections, drop items the conversation supersedes, and never nest summaries inside each other.",
    );
  }

  if (input.customInstructions !== undefined && input.customInstructions.trim() !== "") {
    parts.push(
      "",
      `The user asked for extra emphasis in this compaction: ${input.customInstructions.trim()}`,
    );
  }

  return parts.join("\n");
}

export interface SummaryUserPrompt {
  text: string;
}

/** The single user turn: carried-forward summary, then the conversation body. */
export function buildSummaryUserPrompt(input: SummaryPromptInput): string {
  const parts: string[] = [];

  if (input.previousSummary !== undefined && input.previousSummary.trim() !== "") {
    parts.push(
      "Previous compaction summary (carry forward):",
      "<previous_summary>",
      input.previousSummary.trim(),
      "</previous_summary>",
      "",
    );
  }

  parts.push("Conversation to summarize:");
  parts.push("<conversation>");
  parts.push(input.conversationPlaceholder ?? "<conversation text>");
  parts.push("</conversation>");
  parts.push("");
  parts.push("Respond with the seven-section summary only.");

  return parts.join("\n");
}

/** True when a summary is usable as compaction content. */
export function isUsableSummary(summary: string | undefined): summary is string {
  return summary !== undefined && summary.trim().length > 0;
}

/** Section headings a produced summary is missing, for diagnostics. */
export function missingSections(summary: string): string[] {
  return SUMMARY_SECTIONS.filter(
    (heading) => !regexFor(heading).test(summary),
  );
}

function regexFor(heading: string): RegExp {
  const escaped = heading.replace(/[.*+?^${}[\]()|\\]/g, "\\$&");
  return new RegExp(`^\\s{0,3}#{1,6}\\s{1,2}${escaped}\\s*$`, "im");
}
