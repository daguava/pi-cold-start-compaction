/**
 * Unit tests for src/prompt.ts — SPEC.md §4.1 (summary schema) and §11:
 *   "Prompt: seven sections present, previous summary carried forward, custom
 *    instructions appended, identifiers preserved verbatim."
 *
 * Pure module: the prompt is built from strings only.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  SUMMARY_SECTIONS,
  buildSummarySystemPrompt,
  buildSummaryUserPrompt,
  isUsableSummary,
  missingSections,
} from "../src/prompt.js";

// ---------------------------------------------------------------- helpers ---

/** A summary that carries every required heading as a level-2 markdown heading. */
function fullSummary(omit: readonly string[] = []): string {
  const kept = SUMMARY_SECTIONS.filter((heading) => !omit.includes(heading));
  return kept.map((heading) => `## ${heading}\n\n- item for ${heading}\n`).join("\n");
}

const PREVIOUS = "## Goal\n\n- Ship the cold-start extension\n\n## Critical Context\n\n- port 18088";
const INSTRUCTIONS = "Keep every shell command verbatim.";

// ------------------------------------------------- system prompt (§4.1) ---

describe("system prompt — the seven-section contract (SPEC §4.1)", () => {
  test("the schema is the seven SPEC §4.1 sections, in order", () => {
    assert.deepEqual([...SUMMARY_SECTIONS], [
      "Goal",
      "Constraints & Preferences",
      "Progress",
      "Key Decisions",
      "Files",
      "Next Steps",
      "Critical Context",
    ]);
    assert.equal(SUMMARY_SECTIONS.length, 7);
  });

  test("the system prompt contains all seven section labels in order", () => {
    const prompt = buildSummarySystemPrompt();
    let cursor = -1;
    for (const [index, heading] of SUMMARY_SECTIONS.entries()) {
      const label = `${index + 1}. ${heading}`;
      const found = prompt.indexOf(label, cursor + 1);
      assert.ok(found > cursor, `${label} must appear after the previous section (index ${found})`);
      cursor = found;
    }
    assert.ok(cursor > -1);
  });

  test("every section has a 'Section content' line explaining what belongs in it", () => {
    const prompt = buildSummarySystemPrompt();
    assert.match(prompt, /Section content:/);
    for (const heading of SUMMARY_SECTIONS) {
      assert.ok(prompt.includes(`- ${heading}:`), `content guidance for ${heading}`);
    }
  });

  test("the prompt forbids meta-commentary about summarizing", () => {
    const prompt = buildSummarySystemPrompt();
    assert.match(prompt, /no meta-commentary about summarizing/i);
    assert.match(prompt, /no preamble and no closing remarks/i);
  });

  test("the prompt requires identifiers to be preserved verbatim (SPEC §4.1, §11)", () => {
    const prompt = buildSummarySystemPrompt();
    assert.match(prompt, /Preserve identifiers exactly as written/i);
    for (const kind of ["file paths", "model ids", "ports", "commands", "flags", "numbers"]) {
      assert.ok(prompt.includes(kind), `the preservation rule names ${kind}`);
    }
    assert.match(prompt, /Never paraphrase an error message/i);
  });

  test("the prompt is stable across calls with the same input", () => {
    assert.equal(buildSummarySystemPrompt({}), buildSummarySystemPrompt({}));
    assert.equal(
      buildSummarySystemPrompt({ previousSummary: PREVIOUS }),
      buildSummarySystemPrompt({ previousSummary: PREVIOUS }),
    );
  });

  test("the prompt states the lossiness of the summary, which motivates the schema", () => {
    assert.match(buildSummarySystemPrompt(), /anything not written here is lost/i);
  });
});

// ------------------------------------ previous-summary carry-forward ------

describe("previous summary carry-forward (SPEC §4.1)", () => {
  test("a previous summary adds the carry-forward instruction to the system prompt", () => {
    const withPrevious = buildSummarySystemPrompt({ previousSummary: PREVIOUS });
    const without = buildSummarySystemPrompt();
    assert.match(withPrevious, /A previous compaction summary is provided/i);
    assert.match(withPrevious, /Carry it forward/i);
    assert.match(withPrevious, /seven sections/i);
    assert.match(withPrevious, /never nest summaries/i);
    assert.ok(withPrevious.length > without.length, "the instruction is appended, not swapped in");
  });

  test("without a previous summary the carry-forward instruction is absent", () => {
    const prompt = buildSummarySystemPrompt();
    assert.ok(!/A previous compaction summary is provided/i.test(prompt));
    assert.ok(!/Carry it forward/i.test(prompt));
  });

  test("a blank or whitespace-only previous summary is treated as absent", () => {
    for (const blank of ["", "   ", "\n\t \n"]) {
      const prompt = buildSummarySystemPrompt({ previousSummary: blank });
      assert.ok(!/A previous compaction summary is provided/i.test(prompt), JSON.stringify(blank));
      assert.ok(!/Carry it forward/i.test(prompt), JSON.stringify(blank));
    }
  });

  test("the user prompt embeds the previous summary inside <previous_summary> tags", () => {
    const text = buildSummaryUserPrompt({
      previousSummary: PREVIOUS,
      conversationPlaceholder: "conv",
    });
    assert.ok(text.includes("<previous_summary>"), "opening tag");
    assert.ok(text.includes("</previous_summary>"), "closing tag");
    const start = text.indexOf("<previous_summary>") + "<previous_summary>".length;
    const end = text.indexOf("</previous_summary>");
    assert.equal(text.slice(start + 1, end - 1), PREVIOUS.trim(), "the body is the trimmed summary");
    assert.match(text, /Previous compaction summary \(carry forward\):/);
  });

  test("the previous summary is trimmed inside the tags and ordered before the conversation", () => {
    const text = buildSummaryUserPrompt({
      previousSummary: `\n\n  ${PREVIOUS}  \n\n`,
      conversationPlaceholder: "CONVERSATION-BODY",
    });
    assert.ok(text.includes(`<previous_summary>\n${PREVIOUS.trim()}\n</previous_summary>`));
    assert.ok(text.indexOf("CONVERSATION-BODY") > text.indexOf("</previous_summary>"));
    assert.ok(!text.includes("\n\n  "));
  });

  test("without a previous summary the user prompt has no <previous_summary> block", () => {
    const text = buildSummaryUserPrompt({ conversationPlaceholder: "conv" });
    assert.ok(!text.includes("<previous_summary>"));
    assert.ok(!/carry forward/i.test(text));
  });
});

// ----------------------------------------------- custom instructions ------

describe("custom instructions (SPEC §4.1: fold event.customInstructions in)", () => {
  test("custom instructions are appended to the system prompt when present", () => {
    const prompt = buildSummarySystemPrompt({ customInstructions: INSTRUCTIONS });
    assert.match(prompt, /The user asked for extra emphasis in this compaction:/);
    assert.ok(prompt.includes(INSTRUCTIONS));
    assert.ok(prompt.indexOf(INSTRUCTIONS) > prompt.indexOf("Rules:"), "appended after the rules");
  });

  test("custom instructions are absent when empty or whitespace-only", () => {
    for (const blank of ["", "   ", "\n\n \t"]) {
      const prompt = buildSummarySystemPrompt({ customInstructions: blank });
      assert.ok(!/extra emphasis/i.test(prompt), JSON.stringify(blank));
      assert.equal(prompt, buildSummarySystemPrompt());
    }
  });

  test("surrounding whitespace is trimmed from the appended instruction", () => {
    const padded = buildSummarySystemPrompt({ customInstructions: `  \n${INSTRUCTIONS}\n  ` });
    const plain = buildSummarySystemPrompt({ customInstructions: INSTRUCTIONS });
    assert.equal(padded, plain);
  });

  test("custom instructions combine with a previous summary, carry-forward first", () => {
    const prompt = buildSummarySystemPrompt({
      previousSummary: PREVIOUS,
      customInstructions: INSTRUCTIONS,
    });
    assert.ok(prompt.indexOf("Carry it forward") < prompt.indexOf("extra emphasis"));
  });
});

// -------------------------------------------------- user prompt body ------

describe("user prompt — the conversation body (SPEC §4.1 prompt carrier)", () => {
  test("the user prompt wraps the conversation in <conversation> tags", () => {
    const body = "user: fix the loader\nassistant: patched src/index.ts";
    const text = buildSummaryUserPrompt({ conversationPlaceholder: body });
    assert.ok(text.includes("<conversation>"));
    assert.ok(text.includes("</conversation>"));
    assert.ok(text.includes(`\n${body}\n</conversation>`));
    assert.match(text, /Conversation to summarize:/);
  });

  test("identifiers in the conversation are embedded verbatim (SPEC §11)", () => {
    const body =
      "Read /home/mitch/Projects/app/server.ts and restarted it with `--port 18088` on bigwunkus-basalt/deepseek-v4.1-flash-basalt-iq2xxs";
    const text = buildSummaryUserPrompt({ conversationPlaceholder: body });
    assert.ok(text.includes(body), "the body is not paraphrased, escaped or re-wrapped");
  });

  test("the default placeholder is used when no body is supplied", () => {
    const text = buildSummaryUserPrompt({});
    assert.ok(text.includes("<conversation>\n<conversation text>\n</conversation>"));
  });

  test("the user prompt asks for the seven-section summary only", () => {
    assert.match(buildSummaryUserPrompt({}), /seven-section summary only/);
  });
});

// ------------------------------------------------------ usability ---------

describe("isUsableSummary — the passthrough guard (SPEC §9)", () => {
  test('"" and "   " are not usable', () => {
    assert.equal(isUsableSummary(""), false);
    assert.equal(isUsableSummary("   "), false);
    assert.equal(isUsableSummary("\n\t  \n"), false);
  });

  test("undefined is not usable", () => {
    assert.equal(isUsableSummary(undefined), false);
  });

  test("real text is usable, including a one-character summary", () => {
    assert.equal(isUsableSummary("## Goal\n\n- ship it"), true);
    assert.equal(isUsableSummary("x"), true);
    assert.equal(isUsableSummary("  padded  "), true);
  });

  test("a structurally incomplete but non-empty summary is still usable", () => {
    // The passthrough guard is about emptiness; §4.1 completeness is a diagnostic.
    assert.equal(isUsableSummary("## Goal\n\n- partial"), true);
    assert.deepEqual(missingSections("## Goal\n\n- partial").length, 6);
  });
});

// -------------------------------------------------- missingSections -------

describe("missingSections — schema diagnostics for /cold-start status", () => {
  test("a full seven-heading summary reports no missing sections", () => {
    assert.deepEqual(missingSections(fullSummary()), []);
  });

  test('a summary missing "Next Steps" reports exactly ["Next Steps"]', () => {
    assert.deepEqual(missingSections(fullSummary(["Next Steps"])), ["Next Steps"]);
  });

  test("missing sections are reported in schema order", () => {
    assert.deepEqual(
      missingSections(fullSummary(["Progress", "Goal", "Critical Context"])),
      ["Goal", "Progress", "Critical Context"],
    );
  });

  test("an empty summary reports all seven sections", () => {
    assert.deepEqual(missingSections(""), [...SUMMARY_SECTIONS]);
    assert.deepEqual(missingSections("just prose, no headings"), [...SUMMARY_SECTIONS]);
  });

  test("headings are accepted at any level, with leading spaces, and as the last line", () => {
    for (const level of [1, 2, 3, 6]) {
      const text = SUMMARY_SECTIONS.map((h) => `${"#".repeat(level)} ${h}`).join("\n");
      assert.deepEqual(missingSections(text), [], `heading level ${level}`);
    }
    assert.deepEqual(missingSections(fullSummary().replace("## Files", "##Files")), ["Files"]);
    assert.deepEqual(missingSections(SUMMARY_SECTIONS.map((h) => `##  ${h}`).join("\n")), []);
  });

  test("a heading that trails into a sentence is not a section heading", () => {
    // The contract is a heading line, so "## Goal of the session" names nothing.
    assert.deepEqual(missingSections("## Goal of the session\n"), [...SUMMARY_SECTIONS]);
  });

  test("a substring mention of a heading is not a heading", () => {
    const text = fullSummary(["Files"]).replace("- item for Goal", "Files were read");
    assert.deepEqual(missingSections(text), ["Files"]);
  });
});
