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

// --------------------- natural-language config instruction (§7) --------------

export interface ConfigChange {
  key: string;
  value: string;
}

export interface ConfigInstruction {
  changes: ConfigChange[];
  note?: string;
}

/**
 * System prompt for the one-shot config interpreter. It must answer with JSON and
 * nothing else: the reply is applied to the live config, so prose would be a bug,
 * and the settings list is the only oracle it is allowed to use.
 */
export function buildConfigInstructionSystemPrompt(settings: readonly string[]): string {
  return [
    "You translate ONE configuration request for the pi-cold-start-compaction extension into changes.",
    "Answer with JSON only, no prose and no code fences:",
    '{"changes":[{"key":"<setting>","value":"<string>"}],"note":"<one short sentence>"}',
    "",
    "Allowed settings (key — meaning — current value):",
    ...settings.map((line) => `- ${line}`),
    "",
    "Rules:",
    "- Emit one entry per setting you are confident about; do not invent keys.",
    '- Values are strings, exactly as a person would type them after the slash command: "10%", "50000", "*deepseek*", "bigwunkus-basalt/muse-glimmer-1.5-30b-basalt-nvfp4".',
    "- For opt-in, a family request such as 'all deepseek models' becomes a single glob like *deepseek*.",
    '- If the request is unclear or unsafe, return {"changes":[],"note":"..."} explaining why.',
    "- Never emit more than 12 entries.",
  ].join("\n");
}

export function buildConfigInstructionUserPrompt(
  instruction: string,
  snapshot: readonly string[],
): string {
  return [
    "<current-config>",
    ...snapshot,
    "</current-config>",
    "",
    "<request>",
    instruction.trim(),
    "</request>",
  ].join("\n");
}

/**
 * Tolerant reader for the interpreter's reply: models wrap JSON in fences or a
 * sentence now and then. Returns undefined when no usable object is present.
 */
export function parseConfigInstruction(reply: string | undefined): ConfigInstruction | undefined {
  if (reply === undefined) return undefined;
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (raw === null || typeof raw !== "object") return undefined;
  const changesRaw = (raw as Record<string, unknown>).changes;
  const changes: ConfigChange[] = [];
  if (Array.isArray(changesRaw)) {
    for (const item of changesRaw) {
      if (item === null || typeof item !== "object") continue;
      const key = (item as Record<string, unknown>).key;
      const value = (item as Record<string, unknown>).value;
      if (typeof key !== "string" || typeof value !== "string") continue;
      if (key.trim() === "" || value.trim() === "") continue;
      changes.push({ key: key.trim(), value: value.trim() });
      if (changes.length === 12) break;
    }
  }
  const noteRaw = (raw as Record<string, unknown>).note;
  const note = typeof noteRaw === "string" && noteRaw.trim() !== "" ? noteRaw.trim() : undefined;
  if (changes.length === 0 && note === undefined) return undefined;
  return note === undefined ? { changes } : { changes, note };
}
