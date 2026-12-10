import {
  Badge,
  Button,
  Empty,
  InputArea,
  PoweredByCloudflare,
  Surface,
  Text
} from "@cloudflare/kumo";
import {
  ArrowUpIcon,
  CaretDownIcon,
  ClockCounterClockwiseIcon,
  BrainIcon,
  CheckCircleIcon,
  FilesIcon,
  GearIcon,
  ListChecksIcon,
  MoonIcon,
  PaperclipIcon,
  PaperPlaneRightIcon,
  PlusIcon,
  StopIcon,
  SunIcon,
  WrenchIcon,
  XCircleIcon,
  XIcon
} from "@phosphor-icons/react";
import { code } from "@streamdown/code";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Streamdown } from "streamdown";
import { AccountButton, HistoryPanel, useMe } from "./account";
import { formatSize, messageWithAttachments, useAttachments } from "./attachments";
import { UPLOAD_ACCEPT, UPLOAD_MAX_BYTES } from "./uploads";
import {
  ArtifactCard,
  ArtifactPanel,
  setFilesOrigin,
  artifactPathOf,
  isDeliverable,
  sortDeliverables,
  useWorkspaceFiles
} from "./artifacts";
import { SIDE_PANEL_CLASS, WIDE_QUERY } from "./panel";
import type { ToolInfo, TranscriptMessage, TranscriptPart } from "./protocol";
import {
  groupTranscript,
  stepCount,
  toolStatus,
  type EntryMessage,
  type TranscriptBlock,
  type TurnStep
} from "./turns";
import { usePiSession } from "./use-pi-session";
import type { PiRunningTool } from "./view";
import "./styles.css";

const SESSION_KEY = "cfde-atlas-session";
const MODEL = "claude-opus-5.5";

/** Opens a workspace file in the artifact panel; set by App. */
const OpenArtifact = createContext<(path: string) => void>(() => {});
/** How close to the bottom (px) still counts as "at the bottom". */
const BOTTOM_THRESHOLD = 32;

type Panel = "artifacts" | "tools" | "history";

/** Example questions on the first-run screen; clicking one fills the composer. */
const EXAMPLES = [
  "Which CFDE data resources receive the most data deposits, and from how many institutions?",
  "What does the Common Fund Data Ecosystem include, program by program? Make a one-page web report.",
  "For the CFDE grant with the most citing papers, who builds on its work? Make a short slide deck."
];

/** A finished conversation to show first-time visitors. */
const DEMO_SESSION = "demo-deposits";

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const onChange = () => setMatches(list.matches);
    onChange();
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

function getSession(): string {
  // A shared link opens that conversation in this tab without making it this browser's default.
  const shared = new URLSearchParams(location.search).get("s");
  if (shared && /^[\w-]{1,100}$/.test(shared)) return shared;
  const existing = localStorage.getItem(SESSION_KEY);
  if (existing) return existing;
  const created = crypto.randomUUID();
  localStorage.setItem(SESSION_KEY, created);
  return created;
}

function ModeToggle() {
  const [mode, setMode] = useState(
    () => localStorage.getItem("theme") ?? "light"
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-mode", mode);
    document.documentElement.style.colorScheme = mode;
    localStorage.setItem("theme", mode);
  }, [mode]);

  return (
    <Button
      variant="ghost"
      shape="square"
      aria-label="Toggle theme"
      onClick={() => setMode((value) => (value === "light" ? "dark" : "light"))}
      icon={mode === "light" ? <MoonIcon size={16} /> : <SunIcon size={16} />}
    />
  );
}

function JsonBlock({ value }: { value: unknown }) {
  return (
    <pre className="max-h-40 overflow-auto rounded-lg bg-kumo-elevated p-2.5 text-xs leading-5 whitespace-pre-wrap break-words">
      {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
    </pre>
  );
}

function ToolCallCard({
  part,
  running
}: {
  part: Extract<TranscriptPart, { type: "tool-call" }>;
  running: boolean;
}) {
  const openArtifact = useContext(OpenArtifact);
  const artifact = artifactPathOf(part.name, part.arguments);
  if (artifact && !running) return <ArtifactCard path={artifact} onOpen={openArtifact} />;
  return (
    <details className="rounded-xl border border-kumo-line bg-kumo-base">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5">
        {running ? (
          <GearIcon size={14} className="animate-spin text-kumo-inactive" />
        ) : (
          <CheckCircleIcon size={14} className="text-kumo-success" />
        )}
        <span className="min-w-0 flex-1 truncate text-xs font-semibold">
          {part.name}
        </span>
        <Badge variant="secondary">{running ? "Running" : "Called"}</Badge>
      </summary>
      <div className="border-t border-kumo-line px-3 py-3">
        <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-kumo-inactive">
          Arguments
        </p>
        <JsonBlock value={part.arguments} />
      </div>
    </details>
  );
}

function ToolResultCard({
  part
}: {
  part: Extract<TranscriptPart, { type: "tool-result" }>;
}) {
  const text = part.content
    .filter((content) => content.type === "text")
    .map((content) => (content.type === "text" ? content.text : ""))
    .join("\n");
  const images = part.content.filter((content) => content.type === "image");
  return (
    <details className="rounded-xl border border-kumo-line bg-kumo-base">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5">
        {part.error ? (
          <XCircleIcon size={14} className="text-kumo-danger" />
        ) : (
          <CheckCircleIcon size={14} className="text-kumo-success" />
        )}
        <span className="min-w-0 flex-1 truncate text-xs">
          <span className="font-semibold">{part.name}</span>
          {text ? <span className="ml-2 text-kumo-subtle">{text}</span> : null}
        </span>
        <Badge variant={part.error ? "destructive" : "secondary"}>
          {part.error ? "Failed" : "Done"}
        </Badge>
      </summary>
      <div className="space-y-3 border-t border-kumo-line px-3 py-3">
        {text ? (
          <div>
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-kumo-inactive">
              Result
            </p>
            <JsonBlock value={text} />
          </div>
        ) : null}
        {images.map((image, index) =>
          image.type === "image" ? (
            <img
              key={index}
              src={`data:${image.mimeType};base64,${image.data}`}
              alt={`${part.name} output`}
              className="max-w-full rounded-lg"
            />
          ) : null
        )}
        {part.details !== undefined ? (
          <div>
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-kumo-inactive">
              Details
            </p>
            <JsonBlock value={part.details} />
          </div>
        ) : null}
      </div>
    </details>
  );
}

function AssistantPart({
  part,
  running
}: {
  part: TranscriptPart;
  running: boolean;
}) {
  switch (part.type) {
    case "text":
      return (
        <Streamdown
          className="sd-theme text-sm leading-6"
          plugins={{ code }}
          controls={false}
        >
          {part.text}
        </Streamdown>
      );
    case "thinking":
      return (
        <details className="rounded-xl border border-kumo-line px-3 py-2">
          <summary className="cursor-pointer list-none text-xs font-semibold text-kumo-subtle">
            Thinking
          </summary>
          <p className="mt-2 whitespace-pre-wrap text-xs italic leading-5 text-kumo-subtle">
            {part.text}
          </p>
        </details>
      );
    case "tool-call":
      return <ToolCallCard part={part} running={running} />;
    case "tool-result":
      return <ToolResultCard part={part} />;
    case "image":
      return (
        <img
          src={`data:${part.mimeType};base64,${part.data}`}
          alt=""
          className="max-w-full rounded-lg"
        />
      );
  }
}

function UserMessage({ message }: { message: EntryMessage }) {
  const text = message.parts
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
  const images = message.parts.filter((part) => part.type === "image");
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-kumo-contrast px-4 py-2.5 text-sm leading-relaxed text-kumo-inverse">
        {text}
        {images.length ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {images.map((image, index) =>
              image.type === "image" ? (
                <img
                  key={index}
                  src={`data:${image.mimeType};base64,${image.data}`}
                  alt="Uploaded image"
                  className="max-h-40 max-w-full rounded-lg"
                />
              ) : null
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** What the agent is doing right now, in plain language. */
function runStatus({
  retry,
  tools,
  live
}: {
  retry: { readonly error: string } | null;
  tools: readonly PiRunningTool[];
  live: TranscriptMessage | null;
}): string {
  if (retry) return `Retrying after an error: ${retry.error}`;
  const active = tools.filter((tool) => !tool.parked);
  if (active.length > 0) {
    const more = active.length > 1 ? ` (+${active.length - 1} more)` : "";
    return `${toolStatus(active[0].name)}${more}`;
  }
  if (tools.length > 0) {
    return `Waiting on ${tools.map((tool) => tool.name).join(", ")}…`;
  }
  const last = live?.parts.at(-1);
  if (last?.type === "thinking") return "Thinking…";
  if (last?.type === "text") return "Writing…";
  if (last?.type === "tool-call") return toolStatus(last.name);
  return "Working…";
}

/**
 * The agent's side of one turn: its steps folded into one disclosure, then
 * the answer and the files the turn wrote. While the turn runs, the
 * disclosure's summary is a live status line, and streamed text shows below.
 */
function TurnView({
  turn,
  live,
  status,
  tools = [],
  artifacts = []
}: {
  turn: Extract<TranscriptBlock, { kind: "turn" }> | null;
  /** The streaming message, while this turn runs. */
  live?: TranscriptMessage | null;
  /** The live status line; set only while this turn runs. */
  status?: string;
  tools?: readonly PiRunningTool[];
  artifacts?: readonly string[];
}) {
  const openArtifact = useContext(OpenArtifact);
  const inProgress = status !== undefined;
  const liveSteps: TurnStep[] = [];
  const liveText: TranscriptPart[] = [];
  live?.parts.forEach((part, index) => {
    if (part.type === "text" || part.type === "image") liveText.push(part);
    else liveSteps.push({ key: `live-${index}`, part });
  });
  const steps = [...(turn?.steps ?? []), ...liveSteps];
  const finished = new Set(
    steps.flatMap((step) =>
      "part" in step && step.part.type === "tool-result" ? [step.part.id] : []
    )
  );
  const outputs = tools.filter((tool) => tool.output);
  const count = stepCount(steps);
  const answer = turn?.answer ?? null;
  const hasSteps = steps.length > 0 || outputs.length > 0;
  const summary = inProgress
    ? status
    : answer
      ? "How this answer was produced"
      : "What the agent did";
  return (
    <div className="flex items-start gap-3">
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-kumo-brand text-white">
        <BrainIcon size={17} weight="bold" />
      </div>
      <div className="min-w-0 flex-1 space-y-3">
        {hasSteps ? (
          <details className="group rounded-xl border border-kumo-line bg-kumo-base">
            <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-2.5 text-xs focus-visible:outline-2 focus-visible:outline-kumo-brand">
              {inProgress ? (
                <GearIcon size={15} className="shrink-0 animate-spin text-kumo-subtle" />
              ) : (
                <ListChecksIcon size={15} className="shrink-0 text-kumo-subtle" />
              )}
              <span className="min-w-0 flex-1 font-semibold">{summary}</span>
              <span className="shrink-0 text-kumo-subtle">
                {count} {count === 1 ? "step" : "steps"}
              </span>
              <CaretDownIcon
                size={13}
                className="shrink-0 text-kumo-subtle transition-transform group-open:rotate-180"
              />
            </summary>
            <div className="space-y-2 border-t border-kumo-line p-3">
              {steps.map((step) =>
                "part" in step ? (
                  <AssistantPart
                    key={step.key}
                    part={step.part}
                    running={
                      inProgress &&
                      step.part.type === "tool-call" &&
                      !finished.has(step.part.id)
                    }
                  />
                ) : (
                  <p
                    key={step.key}
                    className="rounded-lg bg-kumo-danger/10 px-3 py-2 text-xs text-kumo-danger"
                  >
                    {step.error}
                  </p>
                )
              )}
              {outputs.map((tool) => (
                <pre
                  key={tool.callId}
                  className="max-h-40 overflow-auto rounded-lg bg-kumo-elevated p-2.5 text-xs"
                >
                  {tool.output}
                </pre>
              ))}
            </div>
          </details>
        ) : inProgress ? (
          <div className="flex items-center gap-2 rounded-xl border border-kumo-line bg-kumo-base px-3 py-2.5 text-xs">
            <GearIcon size={15} className="shrink-0 animate-spin text-kumo-subtle" />
            <span className="min-w-0 flex-1 truncate font-semibold">{status}</span>
          </div>
        ) : null}
        {inProgress && liveText.length > 0 ? (
          <div className="space-y-3">
            {liveText.map((part, index) => (
              <AssistantPart key={`live-text-${index}`} part={part} running={false} />
            ))}
            <span className="streaming-cursor" />
          </div>
        ) : null}
        {turn && turn.answerParts.length > 0 ? (
          <div data-answer className="scroll-mt-16 space-y-3">
            {turn.answerParts.map((part, index) => (
              <AssistantPart key={`${turn.id}-answer-${index}`} part={part} running={false} />
            ))}
          </div>
        ) : null}
        {artifacts.length > 0 ? (
          <div className="grid gap-2 sm:grid-cols-2">
            {artifacts.map((path) => (
              <ArtifactCard key={path} path={path} onOpen={openArtifact} />
            ))}
          </div>
        ) : null}
        {answer?.error ? (
          <div
            role="alert"
            className="rounded-xl bg-kumo-danger/10 px-4 py-3 text-sm text-kumo-danger"
          >
            {answer.error}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** A compaction: the model now reads this summary instead of what came before. */
function SummaryNotice({ message }: { message: EntryMessage }) {
  const summary = message.parts
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
  return (
    <details className="group text-center text-xs text-kumo-subtle">
      <summary className="cursor-pointer list-none hover:text-kumo-default">
        Earlier messages summarized
        <span className="group-open:hidden"> · Show summary</span>
      </summary>
      <div className="mt-2 rounded-xl border border-kumo-line bg-kumo-base px-4 py-3 text-left">
        <Streamdown
          className="sd-theme sd-summary text-xs leading-5 text-kumo-subtle"
          plugins={{ code }}
          controls={false}
        >
          {summary}
        </Streamdown>
      </div>
    </details>
  );
}

/** A transcript row outside a turn: a user message, notice, summary or gap. */
function Message({
  message,
  loading = false,
  onFillGap
}: {
  message: TranscriptMessage;
  loading?: boolean;
  onFillGap?: (gap: Extract<TranscriptMessage, { role: "gap" }>) => void;
}) {
  switch (message.role) {
    case "user":
      return <UserMessage message={message} />;
    case "assistant":
    case "tool":
      // Grouped into turns by `groupTranscript`.
      return null;
    case "notice":
      return message.parts.length === 0 ? null : (
        <p className="text-center text-xs text-kumo-subtle">
          {message.parts
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("")}
        </p>
      );
    case "summary":
      return <SummaryNotice message={message} />;
    case "gap":
      // Entries this tab missed while it was away.
      return (
        <div className="flex justify-center">
          <Button
            variant="ghost"
            size="sm"
            loading={loading}
            onClick={() => onFillGap?.(message)}
          >
            Load missing messages
          </Button>
        </div>
      );
  }
}

function Sidebar({
  tools,
  activeTools,
  onClose
}: {
  tools: readonly ToolInfo[];
  activeTools: readonly string[];
  onClose: () => void;
}) {
  return (
    <aside
      className={SIDE_PANEL_CLASS}
      aria-label="Tools"
      data-side-panel
      tabIndex={-1}
    >
      <div className="flex h-[68px] shrink-0 items-center justify-between gap-2 border-b border-kumo-line px-4">
        <Text size="sm" bold>
          Tools
        </Text>
        <Button
          variant="ghost"
          shape="square"
          aria-label="Close tools"
          onClick={onClose}
          icon={<XIcon size={16} />}
        />
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {tools.map((tool) => (
          <Surface
            key={tool.name}
            className="rounded-lg p-3 ring ring-kumo-line"
          >
            <div className="flex items-center gap-2">
              {activeTools.includes(tool.name) ? (
                <GearIcon size={14} className="animate-spin text-kumo-accent" />
              ) : (
                <WrenchIcon size={14} className="text-kumo-inactive" />
              )}
              <code className="text-xs font-semibold">{tool.name}</code>
            </div>
            <p className="mt-1 text-xs text-kumo-subtle">{tool.description}</p>
          </Surface>
        ))}
      </div>
    </aside>
  );
}

function App() {
  const [session, setSession] = useState(getSession);
  const [prompt, setPrompt] = useState("");
  // Closed until the conversation has a file; then it opens on wide screens.
  const [panel, setPanel] = useState<Panel | null>(null);
  const [openPath, setOpenPath] = useState<string | null>(null);
  const wide = useMediaQuery(WIDE_QUERY);
  const endRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const uploads = useAttachments(session);
  // Distance from the bottom to keep while earlier messages load above.
  const keepFromBottom = useRef<number | null>(null);
  // Whether the reader is at the bottom: new messages scroll into view only
  // then, not while they read earlier ones.
  const following = useRef(true);
  const lastScrollTop = useRef(0);
  // The session whose saved conversation has been scrolled to its last answer.
  const landedFor = useRef<string | null>(null);
  // The session the panel has opened itself for, once it had files.
  const autoOpenedFor = useRef<string | null>(null);
  // Focus management for the side panels: where focus came from, and what
  // to do with it after the next render.
  const panelOpener = useRef<HTMLElement | null>(null);
  const focusPanelNext = useRef(false);
  const restoreFocusFrom = useRef<Panel | null>(null);
  const {
    status,
    messages,
    earlier,
    loading,
    live,
    running,
    tools: running_,
    catalog,
    queued,
    retry,
    error,
    submit: submitPrompt,
    abort,
    loadEarlier,
    fillGap
  } = usePiSession(session);
  const runningTools = running_.map((tool) => tool.name);
  const { files, refresh: refreshFiles } = useWorkspaceFiles(session, running);
  const deliverables = files.filter((f) => isDeliverable(f.path));
  const me = useMe();
  const firstPrompt = messages.find((m) => m.role === "user")?.parts.find((p) => p.type === "text");
  const title = firstPrompt && "text" in firstPrompt ? firstPrompt.text : undefined;
  // Signed in: record this conversation in the user's history once it has a message.
  useEffect(() => {
    if (me.user && title) me.touch(session, title);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me.user?.sub, session, title]);

  const showPanel = (next: Panel) => {
    const active = document.activeElement;
    panelOpener.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    focusPanelNext.current = true;
    setPanel(next);
  };
  const closePanel = () => {
    restoreFocusFrom.current = panel;
    setPanel(null);
  };
  const togglePanel = (next: Panel) => {
    if (panel === next) closePanel();
    else showPanel(next);
  };
  // Opening a panel moves focus into it; closing one returns focus to
  // whatever opened it, or else to the header button that toggles it.
  useEffect(() => {
    if (panel !== null && focusPanelNext.current) {
      focusPanelNext.current = false;
      document.querySelector<HTMLElement>("[data-side-panel]")?.focus();
    }
    if (panel === null && restoreFocusFrom.current !== null) {
      const opener = panelOpener.current;
      const target = opener?.isConnected
        ? opener
        : document.querySelector<HTMLElement>(
            `[data-panel-toggle="${restoreFocusFrom.current}"]`
          );
      restoreFocusFrom.current = null;
      panelOpener.current = null;
      target?.focus();
    }
  }, [panel, openPath]);
  // Escape closes the panel: always when it covers the screen, and when
  // focus is inside it beside the chat.
  useEffect(() => {
    if (panel === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const element = document.querySelector("[data-side-panel]");
      if (!wide || element?.contains(document.activeElement)) {
        event.preventDefault();
        closePanel();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });
  // The first time a conversation has a file, open the panel beside it on
  // wide screens; afterwards it stays as the reader leaves it.
  useEffect(() => {
    if (deliverables.length === 0 || autoOpenedFor.current === session) return;
    autoOpenedFor.current = session;
    if (window.matchMedia("(min-width: 1100px)").matches) {
      setPanel((current) => current ?? "artifacts");
    }
  }, [deliverables.length, session]);

  const openSession = (id: string) => {
    localStorage.setItem(SESSION_KEY, id);
    following.current = true;
    setOpenPath(null);
    window.history.replaceState(null, "", `?s=${id}`);
    setSession(id);
  };
  const openArtifact = (path: string) => {
    setOpenPath(path);
    showPanel("artifacts");
    void refreshFiles();
  };
  const blocks = groupTranscript(messages);
  // Files written during each turn, attached to the turn's answer as cards.
  const turnArtifacts = new Map<string, string[]>();
  {
    let turnStart = 0;
    for (const m of messages) {
      if (m.role === "user") turnStart = m.timestamp;
      if (m.role === "assistant" && m.stopReason && m.stopReason !== "toolUse") {
        const paths = sortDeliverables(
          deliverables.filter((f) => f.mtime >= turnStart - 1000 && f.mtime <= m.timestamp + 5000),
          (f) => f.path
        ).map((f) => f.path);
        if (paths.length) turnArtifacts.set(m.id, paths);
      }
    }
  }
  const share = async () => {
    const url = `${location.origin}${location.pathname}?s=${session}`;
    await navigator.clipboard.writeText(url).catch(() => {});
    window.history.replaceState(null, "", `?s=${session}`);
  };
  const newestId = messages.at(-1)?.id;
  const oldestId = messages[0]?.id;

  // A saved conversation opens at the start of its last answer, not the bottom.
  useLayoutEffect(() => {
    if (landedFor.current === session || messages.length === 0) return;
    landedFor.current = session;
    if (running) return;
    const scroller = scrollRef.current;
    const answers = scroller?.querySelectorAll<HTMLElement>("[data-answer]");
    const last = answers?.[answers.length - 1];
    if (!scroller || !last) return;
    last.scrollIntoView({ block: "start" });
    following.current =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <=
      BOTTOM_THRESHOLD;
    lastScrollTop.current = scroller.scrollTop;
  }, [session, messages.length, running]);

  // Follow new messages, not the earlier ones loading above.
  useEffect(() => {
    if (newestId === undefined && !live && !running) return;
    if (following.current) {
      endRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [newestId, live, running]);

  // Scrolling up stops following; scrolling back to the bottom resumes it.
  const onScroll = () => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    const fromBottom =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    if (fromBottom <= BOTTOM_THRESHOLD) following.current = true;
    else if (scroller.scrollTop < lastScrollTop.current - 1) {
      following.current = false;
    }
    lastScrollTop.current = scroller.scrollTop;
  };

  // Earlier messages loaded above: keep what was on screen in place.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (scroller !== null && keepFromBottom.current !== null) {
      scroller.scrollTop = scroller.scrollHeight - keepFromBottom.current;
    }
    if (!loading) keepFromBottom.current = null;
  }, [oldestId, loading]);

  // Screen readers hear when a run starts and ends, not every streamed token.
  const [announcement, setAnnouncement] = useState("");
  const previousRun = useRef({ session, running });
  useEffect(() => {
    const previous = previousRun.current;
    previousRun.current = { session, running };
    if (previous.session !== session || previous.running === running) return;
    setAnnouncement(running ? "Working…" : "Answer ready");
  }, [session, running]);

  const showEarlier = () => {
    const scroller = scrollRef.current;
    if (scroller !== null) {
      keepFromBottom.current = scroller.scrollHeight - scroller.scrollTop;
    }
    loadEarlier();
  };

  const connected = status === "open";

  /** While a run is going, Enter queues a follow-up and Steer joins the run. */
  const submit = (whenBusy: "followUp" | "steer" = "followUp") => {
    const text = prompt.trim();
    if ((!text && !uploads.ready) || uploads.uploading || !connected) return;
    setPrompt("");
    // Sending a message always brings the conversation back to the bottom.
    following.current = true;
    submitPrompt(messageWithAttachments(text, uploads.attachments), whenBusy);
    uploads.clear();
  };

  const newSession = () => {
    const next = crypto.randomUUID();
    localStorage.setItem(SESSION_KEY, next);
    following.current = true;
    setOpenPath(null);
    window.history.replaceState(null, "", location.pathname);
    setSession(next);
  };

  /** Put an example question in the composer, ready to edit or send. */
  const fillExample = (text: string) => {
    setPrompt(text);
    requestAnimationFrame(() => {
      const composer = composerRef.current;
      composer?.focus();
      composer?.setSelectionRange(text.length, text.length);
    });
  };

  const empty = messages.length === 0 && !earlier && !live && !running;
  const lastBlock = blocks.at(-1);
  // A run shows on the last turn until it answers; a run that has not
  // produced a message yet gets a turn of its own.
  const runTurn =
    running && lastBlock?.kind === "turn" && lastBlock.answer === null
      ? lastBlock
      : null;
  const runStatusText = running ? runStatus({ retry, tools: running_, live }) : undefined;
  const fileCount = deliverables.length;

  return (
    <OpenArtifact.Provider value={openArtifact}>
    <div
      className={`grid h-dvh overflow-hidden bg-kumo-elevated text-kumo-default ${
        panel === "artifacts"
          ? "lg:grid-cols-[minmax(460px,1fr)_minmax(420px,46vw)]"
          : panel === "tools" || panel === "history"
            ? "lg:grid-cols-[minmax(520px,1fr)_minmax(300px,26vw)]"
            : "grid-cols-1"
      }`}
    >
      <section
        className="flex min-h-0 min-w-0 flex-col"
        aria-label="Chat"
        // A full-screen panel covers the chat: keep focus and readers out of it.
        inert={!wide && panel !== null}
      >
        <header className="shrink-0 border-b border-kumo-line bg-kumo-base">
          <div className="mx-auto flex h-[68px] max-w-3xl items-center justify-between gap-2 px-3 sm:gap-3 sm:px-5">
            <div className="flex min-w-0 items-center gap-3">
              <div className="hidden size-9 shrink-0 items-center justify-center rounded-xl bg-kumo-brand text-white sm:flex">
                <BrainIcon size={20} weight="bold" />
              </div>
              <div className="min-w-0">
                <h1 className="truncate text-base font-semibold">CFDE Atlas</h1>
                <p className="truncate text-xs text-kumo-subtle">
                  Agent preview · session <code>{session.slice(0, 8)}</code>
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5">
              <Badge variant="secondary" className="hidden sm:inline-flex">
                {MODEL.split("/").at(-1)}
              </Badge>
              <Badge
                variant={connected ? "success" : "secondary"}
                className={connected ? "hidden sm:inline-flex" : undefined}
              >
                {connected
                  ? "Live"
                  : status === "connecting"
                    ? "Connecting"
                    : "Reconnecting"}
              </Badge>
              <Button
                variant={panel === "artifacts" ? "secondary" : "ghost"}
                size="sm"
                aria-label={fileCount > 0 ? `Reports & files (${fileCount})` : "Reports & files"}
                aria-expanded={panel === "artifacts"}
                data-panel-toggle="artifacts"
                onClick={() => togglePanel("artifacts")}
                icon={<FilesIcon size={16} />}
              >
                <span className="hidden sm:inline">
                  Reports &amp; files{fileCount > 0 ? ` (${fileCount})` : ""}
                </span>
                {fileCount > 0 ? <span className="sm:hidden">{fileCount}</span> : null}
              </Button>
              <Button
                variant={panel === "history" ? "secondary" : "ghost"}
                shape="square"
                aria-label="History"
                aria-expanded={panel === "history"}
                data-panel-toggle="history"
                onClick={() => togglePanel("history")}
                icon={<ClockCounterClockwiseIcon size={16} />}
              />
              <Button
                variant="ghost"
                shape="square"
                aria-label="Tools"
                aria-expanded={panel === "tools"}
                data-panel-toggle="tools"
                onClick={() => togglePanel("tools")}
                icon={<WrenchIcon size={16} />}
              />
              <Button
                variant="ghost"
                shape="square"
                aria-label="Copy share link"
                title="Copy a link to this conversation"
                onClick={() => void share()}
                icon={<ArrowUpIcon size={16} className="rotate-45" />}
              />
              <Button
                variant="ghost"
                shape="square"
                aria-label="New session"
                onClick={newSession}
                icon={<PlusIcon size={16} />}
              />
              <ModeToggle />
              <AccountButton user={me.user} signInAvailable={me.signInAvailable} session={session} />
            </div>
          </div>
        </header>

        <p className="sr-only" role="status" aria-live="polite">
          {announcement}
        </p>

        <main
          ref={scrollRef}
          onScroll={onScroll}
          className="min-h-0 flex-1 overflow-y-auto"
        >
          <div className="mx-auto max-w-3xl space-y-5 px-5 py-6">
            {empty ? (
              <div className="py-2 sm:py-8">
                <Empty
                  icon={<BrainIcon size={32} />}
                  title="Ask about the Common Fund Data Ecosystem"
                  description="The agent works from curated CFDE data, CFDE programs' own servers and the web, and records where every number came from. Web reports, spreadsheets and slides appear under Reports & files."
                />
                <div className="mx-auto mt-6 max-w-xl space-y-2">
                  <p className="text-xs font-medium text-kumo-subtle">
                    Try an example question. It goes into the box below, where you can edit it before sending.
                  </p>
                  {EXAMPLES.map((example) => (
                    <button
                      key={example}
                      type="button"
                      onClick={() => fillExample(example)}
                      className="block w-full rounded-xl border border-kumo-line bg-kumo-base px-4 py-3 text-left text-sm leading-6 shadow-sm transition hover:border-kumo-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-brand"
                    >
                      {example}
                    </button>
                  ))}
                  <p className="pt-2 text-center text-sm">
                    <a
                      href={`?s=${DEMO_SESSION}`}
                      className="font-medium text-kumo-link underline underline-offset-2"
                    >
                      See an example conversation
                    </a>
                  </p>
                </div>
              </div>
            ) : null}

            {earlier ? (
              <div className="flex justify-center">
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<ArrowUpIcon size={14} />}
                  loading={loading}
                  onClick={showEarlier}
                >
                  Load earlier messages
                </Button>
              </div>
            ) : null}

            {blocks.map((block) =>
              block.kind === "message" ? (
                <Message
                  key={block.message.id}
                  message={block.message}
                  loading={loading}
                  onFillGap={fillGap}
                />
              ) : (
                <TurnView
                  key={block.id}
                  turn={block}
                  artifacts={block.answer ? turnArtifacts.get(block.answer.id) : undefined}
                  {...(block === runTurn
                    ? { live, status: runStatusText, tools: running_ }
                    : {})}
                />
              )
            )}

            {running && runTurn === null ? (
              <TurnView
                key="run"
                turn={null}
                live={live}
                status={runStatusText}
                tools={running_}
              />
            ) : null}

            {queued > 0 ? (
              <p className="ml-11 text-xs text-kumo-subtle">
                {queued} queued behind this run
              </p>
            ) : null}

            {error ? (
              <div
                role="alert"
                className="rounded-xl bg-kumo-danger/10 px-4 py-3 text-sm text-kumo-danger"
              >
                {error}
              </div>
            ) : null}

            <div ref={endRef} />
          </div>
        </main>

        <div className="shrink-0 border-t border-kumo-line bg-kumo-base">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
            }}
            onDrop={(event) => {
              if (!event.dataTransfer.files.length) return;
              event.preventDefault();
              setDragging(false);
              if (connected) uploads.add(event.dataTransfer.files);
            }}
            className="mx-auto max-w-3xl px-5 pt-3"
          >
            <label
              htmlFor="composer"
              className="mb-1.5 block text-xs font-medium text-kumo-subtle"
            >
              Ask the CFDE Atlas agent
            </label>
            {uploads.attachments.length ? (
              <ul className="mb-2 flex flex-wrap gap-1.5" aria-label="Attached files">
                {uploads.attachments.map((a) => (
                  <li
                    key={a.id}
                    className={`flex max-w-full items-center gap-1.5 rounded-lg border px-2 py-1 text-xs ${
                      a.status === "error" ? "border-kumo-danger text-kumo-danger" : "border-kumo-line"
                    }`}
                    title={a.error ?? a.path ?? a.name}
                  >
                    <PaperclipIcon size={12} className="shrink-0" />
                    <span className="truncate">{a.name}</span>
                    <span className="shrink-0 text-kumo-subtle">
                      {a.status === "uploading"
                        ? "Uploading…"
                        : a.status === "error"
                          ? a.error
                          : formatSize(a.size)}
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove ${a.name}`}
                      onClick={() => uploads.remove(a.id)}
                      className="shrink-0 rounded p-0.5 hover:bg-kumo-elevated"
                    >
                      <XIcon size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <div
              className={`flex items-end gap-3 rounded-xl border bg-kumo-base p-3 shadow-sm transition-shadow focus-within:border-kumo-brand focus-within:ring-2 focus-within:ring-kumo-brand ${
                dragging ? "border-kumo-brand ring-2 ring-kumo-brand" : "border-kumo-line"
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={UPLOAD_ACCEPT}
                className="hidden"
                onChange={(event) => {
                  if (event.target.files) uploads.add(event.target.files);
                  event.target.value = "";
                }}
              />
              <Button
                type="button"
                variant="ghost"
                shape="square"
                aria-label="Attach files"
                title={`Attach files (CSV, TSV, Excel, PDF, Word, PowerPoint, images, text, JSON; up to ${UPLOAD_MAX_BYTES / 1024 / 1024} MB each), or drop them here`}
                disabled={!connected}
                onClick={() => fileInputRef.current?.click()}
                icon={<PaperclipIcon size={18} />}
                className="mb-0.5"
              />
              <InputArea
                id="composer"
                ref={composerRef}
                value={prompt}
                onValueChange={setPrompt}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    submit();
                  }
                }}
                placeholder={
                  running
                    ? "Queue a follow-up, or steer the running turn"
                    : "Ask about CFDE programs, data, reuse or impact"
                }
                disabled={!connected}
                rows={2}
                className="flex-1 !bg-transparent !shadow-none !ring-0 !outline-none focus:!ring-0"
              />
              {running ? (
                <div className="mb-0.5 flex gap-1.5">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-label="Steer"
                    disabled={(prompt.trim() === "" && !uploads.ready) || uploads.uploading}
                    onClick={() => submit("steer")}
                  >
                    Steer
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    shape="square"
                    aria-label="Stop"
                    onClick={abort}
                    icon={<StopIcon size={18} weight="fill" />}
                  />
                </div>
              ) : (
                <Button
                  type="submit"
                  variant="primary"
                  shape="square"
                  aria-label="Send message"
                  disabled={!connected || (prompt.trim() === "" && !uploads.ready) || uploads.uploading}
                  icon={<PaperPlaneRightIcon size={18} />}
                  className="mb-0.5"
                />
              )}
            </div>
          </form>
          <div className="flex items-center justify-center gap-2 px-5 py-3">
            <span className="hidden text-[11px] text-kumo-subtle sm:inline">
              Enter to send · Shift+Enter for a new line
            </span>
            <span className="hidden text-kumo-line sm:inline">·</span>
            <PoweredByCloudflare href="https://developers.cloudflare.com/agents/" />
          </div>
        </div>
      </section>

      {panel === "tools" ? (
        <Sidebar
          tools={catalog}
          activeTools={runningTools}
          onClose={closePanel}
        />
      ) : panel === "history" ? (
        <HistoryPanel
          user={me.user}
          sessions={me.sessions}
          current={session}
          onOpen={openSession}
          onHide={me.hide}
          onClose={closePanel}
        />
      ) : panel === "artifacts" ? (
        <ArtifactPanel
          session={session}
          files={files}
          openPath={openPath}
          onOpen={setOpenPath}
          onRefresh={() => void refreshFiles()}
          onClose={closePanel}
        />
      ) : null}
    </div>
    </OpenArtifact.Provider>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");
fetch("/api/config")
  .then((res) => (res.ok ? res.json() : {}))
  .then((cfg: { filesOrigin?: string }) => setFilesOrigin(cfg.filesOrigin ?? ""))
  .catch(() => {})
  .finally(() => createRoot(root).render(<App />));
