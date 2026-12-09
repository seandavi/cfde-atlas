import { describe, expect, it } from "vitest";
import type { TranscriptMessage } from "../protocol";
import { groupTranscript, stepCount, toolStatus } from "../turns";

const user = (id: string, text: string): TranscriptMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }],
  timestamp: 1
});

/**
 * `groupTranscript` folds each turn's work away from its answer in the UI;
 * the projection it reads (`transcript.ts`, `view.ts`) is unchanged.
 */
describe("grouping the transcript into turns", () => {
  const messages: TranscriptMessage[] = [
    user("1", "Which resources get the most deposits?"),
    {
      id: "2",
      role: "assistant",
      parts: [
        { type: "thinking", text: "Look at the deposits table." },
        { type: "text", text: "Let me check." },
        { type: "tool-call", id: "c1", name: "cfde_atlas__dataset_mentions", arguments: {} }
      ],
      timestamp: 2,
      stopReason: "toolUse"
    },
    {
      id: "3",
      role: "tool",
      parts: [
        {
          type: "tool-result",
          id: "c1",
          name: "cfde_atlas__dataset_mentions",
          content: [{ type: "text", text: "[]" }],
          error: false
        }
      ],
      timestamp: 3
    },
    {
      id: "4",
      role: "assistant",
      parts: [
        { type: "thinking", text: "Summarize." },
        { type: "text", text: "Metabolomics Workbench leads." }
      ],
      timestamp: 4,
      stopReason: "stop"
    },
    { id: "5", role: "notice", parts: [{ type: "text", text: "Context reset" }], timestamp: 0 }
  ];

  it("keeps user messages and notices apart and folds the rest into a turn", () => {
    const blocks = groupTranscript(messages);
    expect(blocks.map((block) => block.kind)).toEqual(["message", "turn", "message"]);
  });

  it("shows the final answer's text and folds everything else into steps", () => {
    const turn = groupTranscript(messages)[1];
    if (turn.kind !== "turn") throw new Error("expected a turn");
    expect(turn.answer?.id).toBe("4");
    expect(turn.answerParts).toEqual([{ type: "text", text: "Metabolomics Workbench leads." }]);
    const kinds = turn.steps.map((step) => ("part" in step ? step.part.type : "error"));
    expect(kinds).toEqual(["thinking", "text", "tool-call", "tool-result", "thinking"]);
    // A call and its result count as one step.
    expect(stepCount(turn.steps)).toBe(4);
  });

  it("has no answer while the turn still waits on tools", () => {
    const turn = groupTranscript(messages.slice(0, 3))[1];
    if (turn.kind !== "turn") throw new Error("expected a turn");
    expect(turn.answer).toBeNull();
    expect(turn.answerParts).toEqual([]);
  });

  it("names running tools in plain language", () => {
    expect(toolStatus("cfde_atlas__dataset_mentions")).toBe("Querying curated CFDE data…");
    expect(toolStatus("write_xlsx")).toBe("Building an Excel workbook…");
    expect(toolStatus("mystery")).toBe("Running mystery…");
  });
});
