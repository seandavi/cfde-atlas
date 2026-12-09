import type { TranscriptMessage, TranscriptPart } from "./protocol";

/**
 * The transcript grouped for reading, in the rendering layer: each turn's
 * intermediate work (thinking, tool calls, tool results, interim text) is
 * kept apart from the answer it ends with, so the UI can fold the work away
 * and show the answer. `transcript.ts` and `view.ts` stay as they are.
 */

/** A message projected from a pi entry: anything but a gap. */
export type EntryMessage = Exclude<TranscriptMessage, { role: "gap" }>;

/** One piece of a turn's work, shown inside its "How this answer was produced" disclosure. */
export type TurnStep =
  | { readonly key: string; readonly part: TranscriptPart }
  | { readonly key: string; readonly error: string };

export type TranscriptBlock =
  /** A user message, notice, summary or gap: shown as it is. */
  | { readonly kind: "message"; readonly message: TranscriptMessage }
  /** The agent's side of a turn: the steps it took and the answer it ended with. */
  | {
      readonly kind: "turn";
      readonly id: string;
      readonly steps: readonly TurnStep[];
      /** The message that ended the turn, or null while it runs or if it never answered. */
      readonly answer: EntryMessage | null;
      /** The answer's text and images, shown prominently. */
      readonly answerParts: readonly TranscriptPart[];
    };

/** Whether a message ends its turn: an assistant message that asks for no more tools. */
export function endsTurn(message: TranscriptMessage): boolean {
  return (
    message.role === "assistant" &&
    message.stopReason !== undefined &&
    message.stopReason !== "toolUse"
  );
}

function shownInAnswer(part: TranscriptPart): boolean {
  return part.type === "text" || part.type === "image";
}

function turnOf(messages: readonly EntryMessage[]): TranscriptBlock {
  const last = messages.at(-1);
  const answer = last && endsTurn(last) ? last : null;
  const steps: TurnStep[] = [];
  for (const message of messages) {
    message.parts.forEach((part, index) => {
      if (message === answer && shownInAnswer(part)) return;
      steps.push({ key: `${message.id}-${index}`, part });
    });
    if (message !== answer && message.error) {
      steps.push({ key: `${message.id}-error`, error: message.error });
    }
  }
  return {
    kind: "turn",
    id: messages[0].id,
    steps,
    answer,
    answerParts: answer ? answer.parts.filter(shownInAnswer) : []
  };
}

/**
 * Group a transcript into blocks: user messages, notices, summaries and gaps
 * stand alone; the assistant and tool messages between them form a turn.
 */
export function groupTranscript(
  messages: readonly TranscriptMessage[]
): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  let turn: EntryMessage[] = [];
  const flush = () => {
    if (turn.length > 0) blocks.push(turnOf(turn));
    turn = [];
  };
  for (const message of messages) {
    if (message.role === "assistant" || message.role === "tool") {
      turn.push(message);
    } else {
      flush();
      blocks.push({ kind: "message", message });
    }
  }
  flush();
  return blocks;
}

/** How many steps a disclosure reports: each call, thought or interim note, not results. */
export function stepCount(steps: readonly TurnStep[]): number {
  return steps.filter(
    (step) => "part" in step && step.part.type !== "tool-result"
  ).length;
}

const SERVER_LABELS: Record<string, string> = {
  cfde_atlas: "Querying curated CFDE data",
  glygen: "Querying GlyGen",
  perturbseqr: "Querying PerturbSeqr",
  pwb: "Querying the Playbook Workflow Builder"
};

const TOOL_LABELS: Record<string, string> = {
  tool_search: "Finding the right tools",
  web_fetch: "Reading a web page",
  write: "Writing a file",
  edit: "Editing a file",
  write_xlsx: "Building an Excel workbook",
  write_pptx: "Building slides",
  render_pdf: "Rendering a PDF",
  read: "Reading workspace files",
  ls: "Reading workspace files",
  find: "Reading workspace files",
  grep: "Reading workspace files",
  delete: "Tidying workspace files",
  exec: "Running a calculation"
};

/** A plain-language status for a running tool, e.g. "Querying curated CFDE data…". */
export function toolStatus(name: string): string {
  const server = name.includes("__") ? name.split("__")[0] : undefined;
  const label =
    (server ? SERVER_LABELS[server] : undefined) ??
    TOOL_LABELS[name] ??
    `Running ${name}`;
  return `${label}…`;
}
