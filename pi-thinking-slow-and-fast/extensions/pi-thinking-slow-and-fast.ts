import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  getMarkdownTheme,
  getSelectListTheme,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type KeybindingsManager,
  type ModelRegistry,
  type ReadonlySessionManager,
  type SessionEntry,
  SessionManager,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  Input,
  Markdown,
  SelectList,
  Text,
  fuzzyFilter,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type OverlayHandle,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

type ThinkingLevel = NonNullable<NonNullable<Parameters<typeof createAgentSession>[0]>["thinkingLevel"]>;

const DEFAULT_PROVIDER = "github-copilot";
const DEFAULT_MODEL_ID = "claude-sonnet-5.5";
const DEFAULT_THINKING: ThinkingLevel = "low";

const FAST_TOOLS = ["read", "grep", "find", "ls", "edit", "write"] as const;
const RECALL_TOOL = "vcc_recall";
const FAST_SUBDIR_NAME = "fast";
const MARKER_ENTRY_TYPE = "fast-session-marker";
const INJECTED_MARKER_TYPE = "fast-injected-marker";
const CONTEXT_MSG_TYPE = "fast-vcc-context";
const MAIN_INJECT_TYPE = "fast-inject";

const INJECT_MAX_CHARS = 12_000;
const INJECT_VCC_THRESHOLD = 3_000;
const ORPHAN_GRACE_MS = 60 * 60 * 1_000;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const FAST_SLASH_COMMANDS = [
  { cmd: "/help", trailingSpace: false, description: "Show commands & shortcuts" },
  { cmd: "/new", trailingSpace: true, description: "Start a fresh session" },
  { cmd: "/list", trailingSpace: false, description: "Switch previous sessions" },
  { cmd: "/model", trailingSpace: false, description: "Choose model" },
  { cmd: "/thinking", trailingSpace: false, description: "Choose thinking/effort level" },
  { cmd: "/inject", trailingSpace: true, description: "Close & submit to main thread" },
] as const;

interface FastMarker {
  id: string;
  title: string;
  createdAt: number;
}

interface VccAdapter {
  available: boolean;
  compileSummary(sessionManager: ReadonlySessionManager, afterLeafId?: string | null): string;
  compileEntries(entries: readonly SessionEntry[]): string;
  createRecallTool(getSessionManager: () => ReadonlySessionManager): ToolDefinition | undefined;
}

async function loadVccAdapter(): Promise<VccAdapter> {
  const vccRoot = join(getAgentDir(), "npm", "node_modules", "@sting8k", "pi-vcc", "src");
  try {
    const [
      { compileRanked },
      { buildGlobalIndexById },
      { toLiveMessage, toSummaryMessage },
      { normalizeToolParams, parseToolRequest },
      { openRecallView, runRecall },
    ] = await Promise.all([
      import(join(vccRoot, "core", "summarize.ts")),
      import(join(vccRoot, "core", "global-indices.ts")),
      import(join(vccRoot, "core", "summary-messages.ts")),
      import(join(vccRoot, "core", "recall-request.ts")),
      import(join(vccRoot, "core", "recall-run.ts")),
    ]);

    return {
      available: true,
      compileSummary(sm: ReadonlySessionManager, afterLeafId?: string | null): string {
        const branch = sm.getBranch();
        if (branch.length === 0) return "";
        const globalIdx = buildGlobalIndexById(sm.getEntries());
        let previousSummary: string | undefined;
        let startIdx = 0;

        const afterIdx = afterLeafId ? branch.findIndex((x) => x.id === afterLeafId) : -1;
        if (afterIdx >= 0) {
          startIdx = afterIdx + 1;
        } else {
          for (let i = branch.length - 1; i >= 0; i--) {
            const e = branch[i]!;
            if (e.type === "compaction") {
              previousSummary = e.summary;
              const keptIdx = e.firstKeptEntryId ? branch.findIndex((x) => x.id === e.firstKeptEntryId) : -1;
              startIdx = keptIdx >= 0 ? keptIdx : i + 1;
              break;
            }
          }
        }

        const messages: unknown[] = [];
        const sourceIndices: Array<number | undefined> = [];
        for (let i = startIdx; i < branch.length; i++) {
          const entry = branch[i]!;
          if (entry.type === "compaction") continue;
          if (entry.type === "custom_message" && entry.customType === MAIN_INJECT_TYPE) continue;
          const live = toLiveMessage(entry);
          if (!live) continue;
          const converted = toSummaryMessage(live);
          if (!converted) continue;
          messages.push(converted);
          sourceIndices.push(globalIdx.get(entry.id));
        }
        if (messages.length === 0) return afterIdx >= 0 ? "" : (previousSummary ?? "");
        return (
          compileRanked({
            messages,
            sourceIndices,
            previousSummary,
            ranking: { maxBriefChars: 4400, maxBriefCharsCeiling: 8000, briefCharsPerBlock: 60 },
          }) || ""
        );
      },
      compileEntries(entries: readonly SessionEntry[]): string {
        const messages: unknown[] = [];
        for (const entry of entries) {
          if (entry.type === "compaction") continue;
          if (entry.type === "custom_message" && entry.customType === CONTEXT_MSG_TYPE) continue;
          const live = toLiveMessage(entry);
          if (!live) continue;
          const converted = toSummaryMessage(live);
          if (!converted) continue;
          messages.push(converted);
        }
        if (messages.length === 0) return "";
        return (
          compileRanked({
            messages,
            ranking: { maxBriefChars: 2400, maxBriefCharsCeiling: 4000, briefCharsPerBlock: 50 },
          }) || ""
        );
      },
      createRecallTool(getSm: () => ReadonlySessionManager): ToolDefinition {
        return {
          name: RECALL_TOOL,
          label: "VCC Recall (Main Session)",
          description:
            "Search or expand entries from the main thread's full history using #N refs from the VCC summary (query, range:[from,to], expand:[N], mode:'touched').",
          parameters: Type.Object({
            query: Type.Optional(Type.String()),
            range: Type.Optional(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 })),
            expand: Type.Optional(Type.Array(Type.Number())),
            page: Type.Optional(Type.Number()),
            scope: Type.Optional(Type.Union([Type.Literal("lineage"), Type.Literal("all")])),
            mode: Type.Optional(Type.Union([Type.Literal("hybrid"), Type.Literal("touched")])),
          }),
          prepareArguments: (args: unknown) => normalizeToolParams(args) as never,
          async execute(_id, params) {
            const sm = getSm();
            const file = sm.getSessionFile();
            if (!file) return { content: [{ type: "text", text: "Main session is not persisted yet." }], details: undefined };
            const req = parseToolRequest(params);
            const view = openRecallView(file, req.scope, sm);
            const text = runRecall(req, view, {
              outOfRange: (_q: string, _s: string, total: number) => `Use page 1..${total}.`,
              nextPage: (_q: string, _s: string, page: number) => `\n--- Next: page:${page} ---`,
              skipCurrentTurn: false,
            });
            return { content: [{ type: "text", text }], details: undefined };
          },
        } as ToolDefinition;
      },
    };
  } catch {
    return {
      available: false,
      compileSummary(sm: ReadonlySessionManager, afterLeafId?: string | null): string {
        const branch = sm.getBranch();
        const idx = afterLeafId ? branch.findIndex((x) => x.id === afterLeafId) : -1;
        return fallbackDigest(idx >= 0 ? branch.slice(idx + 1) : branch);
      },
      compileEntries: () => "",
      createRecallTool: () => undefined,
    };
  }
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is { type: "text"; text: string } => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

function compactLine(text: string, max = 300): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function describeTool(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  for (const k of ["path", "file_path", "pattern", "command", "query"]) {
    if (typeof a[k] === "string" && a[k].length > 0) return compactLine(a[k] as string, 60);
  }
  return "";
}

function fallbackDigest(entries: readonly SessionEntry[], maxChars = 6_000): string {
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const m = entry.message as unknown as Record<string, unknown>;
    if (m.role === "user") {
      const t = textOf(m.content);
      if (t.trim()) lines.push(`[user] ${compactLine(t)}`);
    } else if (m.role === "assistant") {
      const t = textOf(m.content);
      if (t.trim()) lines.push(`[assistant] ${compactLine(t)}`);
    }
  }
  return lines.slice(-40).join("\n").slice(-maxChars);
}

function titleFromText(text: string): string {
  const line = text.trim().split("\n")[0]?.replace(/\s+/g, " ") ?? "";
  if (!line) return "Fast chat";
  return line.length <= 48 ? line : `${line.slice(0, 47)}…`;
}

function resolveDefaultFastModel(
  registry: ModelRegistry,
  fallback: Model<Api> | undefined,
): { model: Model<Api> | undefined; thinking: ThinkingLevel } {
  const preferred: Array<[string, string]> = [
    [DEFAULT_PROVIDER, DEFAULT_MODEL_ID],
    [DEFAULT_PROVIDER, "claude-sonnet-5"],
    ["anthropic", "claude-sonnet-4-5"],
  ];
  for (const [prov, id] of preferred) {
    const found = registry.find(prov, id);
    if (found && registry.hasConfiguredAuth(found)) {
      return { model: found, thinking: clampThinkingLevel(found, DEFAULT_THINKING) as ThinkingLevel };
    }
  }
  const available = registry.getAvailable();
  const sonnet = available.find((m) => m.id.includes("sonnet-5.5")) ?? available.find((m) => m.id.includes("sonnet"));
  const chosen = sonnet ?? fallback ?? available[0];
  return {
    model: chosen,
    thinking: chosen ? (clampThinkingLevel(chosen, DEFAULT_THINKING) as ThinkingLevel) : DEFAULT_THINKING,
  };
}

function compactMainSystemPrompt(raw: string): string {
  const names: string[] = [];
  for (const m of raw.matchAll(/<name>([^<]+)<\/name>/g)) {
    if (m[1]) names.push(m[1].trim());
  }
  return raw
    .replace(/<tools>[\s\S]*?<\/tools>/, "")
    .replace(/<rules>[\s\S]*?<\/rules>/, "")
    .replace(/<cwd>[\s\S]*?<\/cwd>/, "")
    .replace(
      /<skills>[\s\S]*?<\/skills>/,
      names.length > 0 ? `<skills>\nAvailable in main session: ${names.join(", ")}\n</skills>` : "",
    )
    .replace(/<docs>[\s\S]*?<\/docs>/, "<docs>\nPi docs available on disk (use grep/find if needed).\n</docs>")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function fastStoreDir(mainSessionFile: string): string {
  return join(dirname(mainSessionFile), basename(mainSessionFile, ".jsonl"), FAST_SUBDIR_NAME);
}

function cleanOrphanFastDirs(mainSessionFile: string, now = Date.now()): void {
  const projectDir = dirname(mainSessionFile);
  if (!existsSync(projectDir)) return;
  try {
    for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const sessionFolder = join(projectDir, entry.name);
      const fastDir = join(sessionFolder, FAST_SUBDIR_NAME);
      if (!existsSync(fastDir)) continue;
      if (lstatSync(fastDir).isSymbolicLink()) continue;
      const parentJsonl = join(projectDir, `${entry.name}.jsonl`);
      if (existsSync(parentJsonl)) continue;
      if (now - statSync(fastDir).mtimeMs < ORPHAN_GRACE_MS) continue;
      rmSync(fastDir, { recursive: true, force: true });
      try {
        if (readdirSync(sessionFolder).length === 0) rmdirSync(sessionFolder);
      } catch {}
    }
  } catch {}
}

function findMarker(entries: readonly SessionEntry[]): FastMarker | undefined {
  const e = entries.find((x) => x.type === "custom" && x.customType === MARKER_ENTRY_TYPE);
  if (e?.type !== "custom") return undefined;
  const d = e.data as Partial<FastMarker> | undefined;
  if (typeof d?.id !== "string" || typeof d.title !== "string") return undefined;
  return { id: d.id, title: d.title, createdAt: typeof d.createdAt === "number" ? d.createdAt : 0 };
}

function lastSyncedMainLeaf(entries: readonly SessionEntry[]): string | null | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "custom_message" && e.customType === CONTEXT_MSG_TYPE) {
      const leaf = (e.details as { mainLeafId?: unknown } | undefined)?.mainLeafId;
      return typeof leaf === "string" ? leaf : null;
    }
  }
  return undefined;
}

function persistSeedSession(seed: SessionManager, dir: string): SessionManager {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${seed.getSessionId()}.jsonl`);
  const lines = [seed.getHeader(), ...seed.getEntries()].map((e) => JSON.stringify(e));
  writeFileSync(path, `${lines.join("\n")}\n`, { flag: "wx" });
  return SessionManager.open(path, dir);
}

type TranscriptRow =
  | { kind: "user"; key: string; text: string }
  | { kind: "assistant"; key: string; text: string }
  | { kind: "tool"; key: string; name: string; summary: string; status: "running" | "done" | "error" }
  | { kind: "error"; key: string; text: string };

interface MainBridge {
  cwd: string;
  sessionManager: ReadonlySessionManager;
  registry: ModelRegistry;
  isIdle: () => boolean;
  systemPrompt: () => string;
  fallbackModel: Model<Api> | undefined;
}

class FastChat {
  readonly id: string;
  title: string;
  readonly createdAt: number;
  updatedAt: number;
  busy = false;
  error: string | undefined;
  model: Model<Api> | undefined;
  thinking: ThinkingLevel;

  private session: AgentSession | undefined;
  private sm: SessionManager | undefined;
  private startPromise: Promise<AgentSession> | undefined;
  private unsub: (() => void) | undefined;
  private syncedMainLeafId: string | null | undefined = undefined;
  private streamingMsg: unknown;
  private activeToolLabel: string | undefined;
  private disposed = false;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly getMain: () => MainBridge,
    private readonly vcc: VccAdapter,
    private readonly storeDir: string | undefined,
    preferredModel?: Model<Api>,
    preferredThinking?: ThinkingLevel,
    restored?: { marker: FastMarker; sm: SessionManager; mtimeMs: number },
  ) {
    const main = getMain();
    const def = resolveDefaultFastModel(main.registry, main.fallbackModel);
    this.model = preferredModel ?? def.model;
    this.thinking = this.model
      ? (clampThinkingLevel(this.model, preferredThinking ?? def.thinking) as ThinkingLevel)
      : (preferredThinking ?? def.thinking);

    if (restored) {
      this.id = restored.marker.id;
      this.title = restored.marker.title;
      this.createdAt = restored.marker.createdAt;
      this.updatedAt = restored.mtimeMs;
      this.sm = restored.sm;
      this.syncedMainLeafId = lastSyncedMainLeaf(restored.sm.getBranch());
      const savedCtx = restored.sm.buildSessionContext();
      if (savedCtx.model) {
        const m = main.registry.find(savedCtx.model.provider, savedCtx.model.modelId);
        if (m && main.registry.hasConfiguredAuth(m)) this.model = m;
      }
      if (savedCtx.thinkingLevel) {
        this.thinking = this.model
          ? (clampThinkingLevel(this.model, savedCtx.thinkingLevel as ThinkingLevel) as ThinkingLevel)
          : (savedCtx.thinkingLevel as ThinkingLevel);
      }
    } else {
      this.id = randomUUID();
      this.title = "New fast chat";
      this.createdAt = Date.now();
      this.updatedAt = this.createdAt;
    }
  }

  async setModel(model: Model<Api>): Promise<void> {
    if (this.busy) throw new Error("Wait for fast reply to finish before changing model.");
    const nextThinking = clampThinkingLevel(model, this.thinking) as ThinkingLevel;
    if (this.session) {
      await this.session.setModel(model);
      this.session.setThinkingLevel(nextThinking);
    }
    this.model = model;
    this.thinking = nextThinking;
    this.emit();
  }

  setThinking(level: ThinkingLevel): ThinkingLevel {
    if (this.busy) throw new Error("Wait for fast reply to finish before changing effort.");
    const clamped = this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : level;
    this.thinking = clamped;
    if (this.session) this.session.setThinkingLevel(clamped);
    this.emit();
    return clamped;
  }

  supportedThinkingLevels(): ThinkingLevel[] {
    if (!this.model) return ["off"];
    const levels = getSupportedThinkingLevels(this.model) as ThinkingLevel[];
    return levels.length > 0 ? levels : ["off"];
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  get hasMessages(): boolean {
    return this.busy || this.ownEntries().some((e) => e.type === "message" && e.message.role === "user");
  }

  get filePath(): string | undefined {
    return this.sm?.getSessionFile();
  }

  get streamingText(): string {
    if (!this.streamingMsg || typeof this.streamingMsg !== "object") return "";
    return textOf((this.streamingMsg as Record<string, unknown>).content);
  }

  get liveActivity(): string {
    if (this.activeToolLabel) return this.activeToolLabel;
    if (this.streamingMsg && typeof this.streamingMsg === "object") {
      const content = (this.streamingMsg as Record<string, unknown>).content;
      if (Array.isArray(content)) {
        for (let i = content.length - 1; i >= 0; i--) {
          const part = content[i] as { type?: string; thinking?: string } | undefined;
          if (part?.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim()) {
            const lastLine = part.thinking.trim().split("\n").at(-1) ?? "";
            return compactLine(lastLine, 54);
          }
        }
      }
    }
    return "thinking fast…";
  }

  prewarm(): void {
    if (this.disposed || this.session || this.startPromise) return;
    void this.ensureSession().catch(() => {});
  }

  private ownEntries(): SessionEntry[] {
    if (!this.sm) return [];
    const branch = this.sm.getBranch();
    const idx = branch.findIndex((e) => e.type === "custom" && e.customType === MARKER_ENTRY_TYPE);
    return idx >= 0 ? branch.slice(idx + 1) : branch;
  }

  turnCount(): number {
    return this.ownEntries().filter((e) => e.type === "message" && e.message.role === "user").length;
  }

  syncStatus(): { kind: "fresh" | "synced" | "delta" | "branch"; count: number } {
    const branch = this.getMain().sessionManager.getBranch();
    if (this.syncedMainLeafId === undefined) return { kind: "fresh", count: 0 };
    if (this.syncedMainLeafId === null) {
      const count = branch.filter((e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant")).length;
      return count > 0 ? { kind: "delta", count } : { kind: "synced", count: 0 };
    }
    const idx = branch.findIndex((e) => e.id === this.syncedMainLeafId);
    if (idx < 0) return { kind: "branch", count: 0 };
    let count = 0;
    for (let i = idx + 1; i < branch.length; i++) {
      const e = branch[i]!;
      if (e.type === "message" && (e.message.role === "user" || e.message.role === "assistant")) count++;
    }
    return count > 0 ? { kind: "delta", count } : { kind: "synced", count: 0 };
  }

  latestTps(): number | undefined {
    const entry = this.ownEntries().findLast((e) => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "stop");
    if (entry?.type !== "message" || entry.message.role !== "assistant") return;
    const { durationMs, usage } = entry.message;
    if (durationMs && durationMs > 0) return usage.output * 1000 / durationMs;
  }

  totalCost(): number {
    let total = 0;
    for (const entry of this.ownEntries()) {
      if (entry.type === "message" && entry.message.role === "assistant" && typeof entry.message.usage?.cost?.total === "number") {
        total += entry.message.usage.cost.total;
      }
    }
    return total;
  }

  transcript(): TranscriptRow[] {
    return this.rowsFrom(this.ownEntries());
  }

  private rowsFrom(entries: readonly SessionEntry[]): TranscriptRow[] {
    const rows: TranscriptRow[] = [];
    const tools = new Map<string, Extract<TranscriptRow, { kind: "tool" }>>();
    for (const entry of entries) {
      if (entry.type !== "message") continue;
      const m = entry.message as unknown as Record<string, unknown>;
      if (m.role === "user") {
        rows.push({ kind: "user", key: entry.id, text: textOf(m.content) });
      } else if (m.role === "assistant") {
        const t = textOf(m.content);
        if (t.trim()) rows.push({ kind: "assistant", key: entry.id, text: t });
        const parts = Array.isArray(m.content) ? m.content : [];
        for (const p of parts) {
          if (p?.type !== "toolCall") continue;
          const item: Extract<TranscriptRow, { kind: "tool" }> = {
            kind: "tool",
            key: `${entry.id}:${p.id}`,
            name: p.name,
            summary: describeTool(p.arguments),
            status: this.busy ? "running" : "error",
          };
          tools.set(String(p.id), item);
          rows.push(item);
        }
        if (m.stopReason === "error") {
          rows.push({
            kind: "error",
            key: `${entry.id}:err`,
            text: typeof m.errorMessage === "string" ? m.errorMessage : "Model request failed.",
          });
        }
      } else if (m.role === "toolResult") {
        const item = tools.get(String(m.toolCallId));
        if (item) item.status = m.isError ? "error" : "done";
      }
    }
    return rows;
  }

  takeInjectDigest(): string | undefined {
    if (!this.sm) return undefined;
    const own = this.ownEntries();
    let lastInjectIdx = -1;
    for (let i = own.length - 1; i >= 0; i--) {
      if (own[i]?.type === "custom" && own[i]?.customType === INJECTED_MARKER_TYPE) {
        lastInjectIdx = i;
        break;
      }
    }

    let slice = lastInjectIdx >= 0 ? own.slice(lastInjectIdx + 1) : own;
    let rows = this.rowsFrom(slice).filter((r) => r.kind === "user" || r.kind === "assistant");
    if (rows.length === 0) {
      slice = own;
      const all = this.rowsFrom(own).filter((r) => r.kind === "user" || r.kind === "assistant");
      rows = all.slice(-2);
    }
    if (rows.length === 0) return undefined;

    this.sm.appendCustomEntry(INJECTED_MARKER_TYPE, { at: Date.now() });

    const blocks = rows.map((r) =>
      r.kind === "user"
        ? `User (fast lane): ${r.text.trim()}`
        : `Fast (${this.model?.id ?? "model"}):\n${r.text.trim()}`,
    );
    const joined = blocks.join("\n\n");
    if (joined.length > INJECT_VCC_THRESHOLD && this.vcc.available) {
      const compacted = this.vcc.compileEntries(slice);
      if (compacted && compacted.length < joined.length) return compacted;
    }
    return joined.length <= INJECT_MAX_CHARS ? joined : `…${joined.slice(-(INJECT_MAX_CHARS - 1))}`;
  }

  async send(rawText: string): Promise<"sent" | "queued" | "empty"> {
    const text = rawText.trim();
    if (!text) return "empty";
    this.updatedAt = Date.now();
    if (!this.hasMessages) this.title = titleFromText(text);
    if (this.busy) {
      const session = await this.ensureSession();
      await session.prompt(text, { streamingBehavior: "followUp" });
      return "queued";
    }
    this.error = undefined;
    this.busy = true;
    this.emit();
    void this.run(text);
    return "sent";
  }

  private async run(text: string): Promise<void> {
    try {
      const session = await this.ensureSession();
      const main = this.getMain();
      const branch = main.sessionManager.getBranch();
      const currentMainLeafId = main.sessionManager.getLeafId();
      if (this.syncedMainLeafId !== currentMainLeafId) {
        const isInitial = this.syncedMainLeafId === undefined;
        const branchSwitched =
          !isInitial && this.syncedMainLeafId !== null && !branch.some((e) => e.id === this.syncedMainLeafId);
        const compiled = this.vcc.compileSummary(
          main.sessionManager,
          isInitial || branchSwitched ? undefined : this.syncedMainLeafId,
        );
        this.syncedMainLeafId = currentMainLeafId;
        if (compiled || isInitial || branchSwitched) {
          const status = main.isIdle() ? "idle" : "currently running";
          const tag = isInitial || branchSwitched ? "main_thread_vcc_context" : "main_thread_vcc_delta";
          const attrs = branchSwitched ? ` status="${status}" reason="main_branch_switched"` : ` status="${status}"`;
          await session.sendCustomMessage(
            {
              customType: CONTEXT_MSG_TYPE,
              content: `<${tag}${attrs}>\n${compiled || "(Main thread has no messages yet.)"}\n</${tag}>`,
              display: false,
              details: { mainLeafId: currentMainLeafId },
            },
            { triggerTurn: false },
          );
        }
      }
      await session.prompt(text);
    } catch (err) {
      if (!this.disposed) this.error = err instanceof Error ? err.message : String(err);
    } finally {
      if (!this.session?.isStreaming) {
        this.busy = false;
        this.streamingMsg = undefined;
        this.activeToolLabel = undefined;
        this.emit();
      }
    }
  }

  private ensureSession(): Promise<AgentSession> {
    this.startPromise ??= this.startSession().catch((err) => {
      this.startPromise = undefined;
      throw err;
    });
    return this.startPromise;
  }

  private async startSession(): Promise<AgentSession> {
    const main = this.getMain();

    if (!this.sm) {
      const mainFile = main.sessionManager.getSessionFile();
      const seed = SessionManager.inMemory(main.cwd, {
        id: this.id,
        ...(mainFile ? { parentSession: mainFile } : {}),
      });
      const marker: FastMarker = { id: this.id, title: this.title, createdAt: this.createdAt };
      seed.appendCustomEntry(MARKER_ENTRY_TYPE, marker);
      seed.appendSessionInfo(this.title);
      this.sm = this.storeDir ? persistSeedSession(seed, this.storeDir) : seed;
    }

    const recallTool = this.vcc.createRecallTool(() => this.getMain().sessionManager);
    const customTools = recallTool ? [recallTool] : [];
    const allowedTools = [...FAST_TOOLS, ...customTools.map((t) => t.name)];

    const loader = new DefaultResourceLoader({
      cwd: main.cwd,
      agentDir: getAgentDir(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () =>
        [
          compactMainSystemPrompt(main.systemPrompt()),
          "",
          `[FAST LANE]: You are a fast companion alongside the main thread. Your active tools are: ${allowedTools.join(", ")}. No shell or web access.`,
          "Edit or write files only when requested. The main thread shares this workspace: read the current file before editing, and avoid files the main thread is actively changing.",
          "Answer directly from <main_thread_vcc_context> / <main_thread_vcc_delta> when it already answers the question; use lookup tools only for exact code or missing details.",
          "Your messages NEVER enter the main thread unless the user runs /inject.",
          recallTool ? "Use `vcc_recall` to drill into exact `#N` entries from the main thread." : "",
          "Format for a narrow side panel: ultra-concise (2-6 lines unless asked for depth), short bullets, avoid wide Markdown tables.",
        ]
          .filter(Boolean)
          .join("\n"),
      appendSystemPromptOverride: () => [],
    });
    await loader.reload();

    const modelRuntime = (main.registry as unknown as { runtime?: unknown }).runtime;
    const { session } = await createAgentSession({
      cwd: main.cwd,
      sessionManager: this.sm,
      resourceLoader: loader,
      ...(this.model ? { model: this.model } : {}),
      thinkingLevel: this.thinking,
      ...(modelRuntime !== undefined ? { modelRuntime } : {}),
      tools: allowedTools,
      customTools,
    } as Parameters<typeof createAgentSession>[0]);

    if (this.disposed) {
      session.dispose();
      throw new Error("Fast chat disposed.");
    }
    this.session = session;
    this.unsub = session.subscribe((ev) => {
      if (ev.type === "message_update" && ev.message.role === "assistant") {
        this.streamingMsg = ev.message;
        this.emit();
      } else if (ev.type === "message_end") {
        this.streamingMsg = undefined;
        this.updatedAt = Date.now();
        this.emit();
      } else if (ev.type === "tool_execution_start") {
        const arg = describeTool(ev.args);
        this.activeToolLabel = arg ? `${ev.toolName} ${arg}` : ev.toolName;
        this.emit();
      } else if (ev.type === "tool_execution_end") {
        this.activeToolLabel = undefined;
        this.emit();
      } else if (ev.type === "entry_appended") {
        this.emit();
      } else if (ev.type === "agent_settled") {
        this.busy = false;
        this.streamingMsg = undefined;
        this.activeToolLabel = undefined;
        this.updatedAt = Date.now();
        this.emit();
      }
    });
    return session;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsub?.();
    const s = this.session;
    this.session = undefined;
    if (s) void s.abort().finally(() => s.dispose());
    this.listeners.clear();
  }
}

class FastChatPool {
  chats: FastChat[] = [];
  active: FastChat | undefined;
  preferredModel: Model<Api> | undefined;
  preferredThinking: ThinkingLevel | undefined;
  private storeDir: string | undefined;

  constructor(
    private readonly getMain: () => MainBridge,
    private readonly vcc: VccAdapter,
    private readonly onAnyChange: () => void,
  ) {}

  loadForMainSession(mainSessionFile: string | undefined): void {
    this.disposeAll();
    if (mainSessionFile) cleanOrphanFastDirs(mainSessionFile);
    this.storeDir = mainSessionFile ? fastStoreDir(mainSessionFile) : undefined;
    if (this.storeDir && existsSync(this.storeDir)) {
      const loaded: FastChat[] = [];
      for (const name of readdirSync(this.storeDir)) {
        if (!name.endsWith(".jsonl")) continue;
        const path = join(this.storeDir, name);
        try {
          const sm = SessionManager.open(path, this.storeDir);
          const marker = findMarker(sm.getEntries());
          if (!marker) continue;
          const mtimeMs = statSync(path).mtimeMs;
          const chat = new FastChat(
            this.getMain,
            this.vcc,
            this.storeDir,
            this.preferredModel,
            this.preferredThinking,
            { marker, sm, mtimeMs },
          );
          chat.onChange(this.onAnyChange);
          loaded.push(chat);
        } catch {}
      }
      loaded.sort((a, b) => b.updatedAt - a.updatedAt);
      this.chats = loaded;
      this.active = loaded[0];
    }
  }

  ensureActive(): FastChat {
    if (this.active) return this.active;
    if (this.chats.length > 0) {
      this.active = this.chats[0]!;
      return this.active;
    }
    return this.createNew();
  }

  createNew(): FastChat {
    if (this.active && !this.active.hasMessages && !this.active.filePath) {
      this.active.dispose();
      this.chats = this.chats.filter((c) => c !== this.active);
    }
    const main = this.getMain();
    const mainFile = main.sessionManager.getSessionFile();
    if (!this.storeDir && mainFile) {
      this.storeDir = fastStoreDir(mainFile);
    }
    const chat = new FastChat(this.getMain, this.vcc, this.storeDir, this.preferredModel, this.preferredThinking);
    chat.onChange(this.onAnyChange);
    this.chats.unshift(chat);
    this.active = chat;
    this.onAnyChange();
    return chat;
  }

  switchTo(id: string): FastChat | undefined {
    const found = this.chats.find((c) => c.id === id);
    if (!found) return undefined;
    this.active = found;
    this.onAnyChange();
    return found;
  }

  deleteById(id: string): FastChat {
    const target = this.chats.find((c) => c.id === id);
    if (target) {
      const path = target.filePath;
      target.dispose();
      this.chats = this.chats.filter((c) => c !== target);
      if (path) {
        rmSync(path, { force: true });
        try {
          const dir = dirname(path);
          if (readdirSync(dir).length === 0) rmdirSync(dir);
        } catch {}
      }
      if (this.active === target) this.active = this.chats[0];
      this.onAnyChange();
    }
    return this.ensureActive();
  }

  disposeAll(): void {
    for (const c of this.chats) c.dispose();
    this.chats = [];
    this.active = undefined;
  }
}

interface OverlayActions {
  close: () => void;
  newSession: () => FastChat;
  switchSession: (id: string) => FastChat | undefined;
  deleteSession: (id: string) => FastChat;
  listSessions: () => FastChat[];
  availableModels: () => readonly Model<Api>[];
  onModelSelected: (model: Model<Api>) => void;
  onThinkingSelected: (level: ThinkingLevel) => void;
  vccAvailable: boolean;
  injectToMain: (note?: string) => boolean;
}

type OverlayMode = "input" | "list" | "model" | "thinking" | "help";

class FastColumnOverlay implements Component, Focusable {
  private readonly input: Input;
  private readonly modelFilterInput: Input;
  private readonly streamingMd: Markdown;
  private mdCache = new Map<string, { text: string; md: Markdown }>();
  private chatUnsub: (() => void) | undefined;
  private mode: OverlayMode = "input";
  private pickerList: SelectList | undefined;
  private cmdMenuIdx = 0;
  private isFocused = false;
  private scrollTop = 0;
  private followBottom = true;
  private viewportHeight = 10;
  private contentHeight = 0;
  private spinIdx = 0;
  private spinTimer: ReturnType<typeof setInterval> | undefined;
  private notice: string | undefined;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly kb: KeybindingsManager,
    private chat: FastChat,
    private readonly actions: OverlayActions,
  ) {
    this.input = new Input({
      prompt: this.theme.fg("accent", "⚡ "),
      placeholder: "Ask… (/help)",
      placeholderStyle: (t) => this.theme.fg("dim", t),
    });
    this.input.onSubmit = (val) => void this.onSubmit(val);
    this.input.onEscape = () => this.actions.close();

    this.modelFilterInput = new Input({
      prompt: this.theme.fg("accent", "🔍 "),
      placeholder: "Type to filter models…",
      placeholderStyle: (t) => this.theme.fg("dim", t),
    });
    this.modelFilterInput.onEscape = () => this.setMode("input");

    this.streamingMd = new Markdown("", 0, 0, getMarkdownTheme());
    this.bindChat(chat);
  }

  private matchingSlashCommands() {
    if (this.mode !== "input") return [];
    const val = this.input.getValue();
    if (!val.startsWith("/") || val.includes(" ")) return [];
    const q = val.toLowerCase();
    return FAST_SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
  }

  private applySlashCompletion(item: (typeof FAST_SLASH_COMMANDS)[number]): void {
    const completed = item.trailingSpace ? `${item.cmd} ` : item.cmd;
    this.input.setValue(completed);
    this.input.handleInput("\x05");
    this.cmdMenuIdx = 0;
  }

  private bindChat(next: FastChat): void {
    this.chatUnsub?.();
    this.chat = next;
    this.mdCache.clear();
    this.followBottom = true;
    this.chatUnsub = this.chat.onChange(() => {
      if (this.chat.busy) this.startSpin();
      else this.stopSpin();
      this.tui.requestRender();
    });
    if (this.chat.busy) this.startSpin();
    else this.stopSpin();
  }

  get focused(): boolean {
    return this.isFocused;
  }

  set focused(v: boolean) {
    this.isFocused = v;
    this.input.focused = v && this.mode === "input";
    this.modelFilterInput.focused = v && this.mode === "model";
  }

  openListPicker(): void {
    const all = this.actions.listSessions().filter((c) => c.hasMessages || c === this.chat);
    const items = [
      { value: "__new__", label: "+ New fast session", description: "Start fresh" },
      ...all.map((c) => ({
        value: c.id,
        label: c.title,
        description: `${c.id === this.chat.id ? "active · " : ""}${c.turnCount()} turns`,
      })),
    ];
    const list = new SelectList(items, 12, getSelectListTheme());
    const activeIdx = items.findIndex((i) => i.value === this.chat.id);
    if (activeIdx >= 0) list.setSelectedIndex(activeIdx);
    list.onSelect = (item) => {
      if (item.value === "__new__") {
        this.bindChat(this.actions.newSession());
        this.flash("New fast session.");
      } else {
        const switched = this.actions.switchSession(item.value);
        if (switched) this.bindChat(switched);
      }
      this.setMode("input");
    };
    list.onCancel = () => this.setMode("input");
    this.pickerList = list;
    this.setMode("list");
  }

  private rebuildModelList(filter: string): void {
    const models = this.actions.availableModels();
    const curKey = this.chat.model ? `${this.chat.model.provider}/${this.chat.model.id}` : "";
    const allItems = models.map((m) => {
      const key = `${m.provider}/${m.id}`;
      return { value: key, label: key, description: key === curKey ? "current" : m.name };
    });
    const filtered = filter.trim()
      ? fuzzyFilter(allItems, filter.trim(), (i) => `${i.label} ${i.description ?? ""}`)
      : allItems;
    const list = new SelectList(filtered, 12, getSelectListTheme());
    if (!filter.trim()) {
      const curIdx = filtered.findIndex((i) => i.value === curKey);
      if (curIdx >= 0) list.setSelectedIndex(curIdx);
    }
    list.onSelect = (item) => {
      const picked = models.find((m) => `${m.provider}/${m.id}` === item.value);
      if (picked) {
        void this.chat
          .setModel(picked)
          .then(() => {
            this.actions.onModelSelected(picked);
            this.flash(`Model → ${picked.provider}/${picked.id} (${this.chat.thinking})`);
          })
          .catch((e) => this.flash(e instanceof Error ? e.message : String(e)));
      }
      this.setMode("input");
    };
    list.onCancel = () => this.setMode("input");
    this.pickerList = list;
  }

  private openModelPicker(initialFilter = ""): void {
    if (this.chat.busy) {
      this.flash("Wait for fast reply to finish before switching model.");
      return;
    }
    this.modelFilterInput.setValue(initialFilter);
    this.modelFilterInput.handleInput("\x05");
    this.rebuildModelList(initialFilter);
    this.setMode("model");
  }

  private openThinkingPicker(): void {
    if (this.chat.busy) {
      this.flash("Wait for fast reply to finish before changing thinking level.");
      return;
    }
    const levels = this.chat.supportedThinkingLevels();
    const items = levels.map((lvl) => ({
      value: lvl,
      label: lvl,
      description: lvl === this.chat.thinking ? "current" : undefined,
    }));
    const list = new SelectList(items, 10, getSelectListTheme());
    const curIdx = levels.indexOf(this.chat.thinking);
    if (curIdx >= 0) list.setSelectedIndex(curIdx);
    list.onSelect = (item) => {
      try {
        const applied = this.chat.setThinking(item.value as ThinkingLevel);
        this.actions.onThinkingSelected(applied);
        this.flash(`Thinking → ${applied}`);
      } catch (e) {
        this.flash(e instanceof Error ? e.message : String(e));
      }
      this.setMode("input");
    };
    list.onCancel = () => this.setMode("input");
    this.pickerList = list;
    this.setMode("thinking");
  }

  private setMode(next: OverlayMode): void {
    this.mode = next;
    this.input.focused = this.isFocused && next === "input";
    this.modelFilterInput.focused = this.isFocused && next === "model";
    if (next === "input") this.pickerList = undefined;
    this.tui.requestRender();
  }

  private flash(msg: string): void {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.notice = msg;
    this.noticeTimer = setTimeout(() => {
      this.notice = undefined;
      this.tui.requestRender();
    }, 2500);
    this.tui.requestRender();
  }

  private startSpin(): void {
    if (this.spinTimer) return;
    this.spinTimer = setInterval(() => {
      this.spinIdx = (this.spinIdx + 1) % SPINNER.length;
      this.tui.requestRender();
    }, 80);
  }

  private stopSpin(): void {
    if (this.spinTimer) {
      clearInterval(this.spinTimer);
      this.spinTimer = undefined;
    }
  }

  private async onSubmit(raw: string): Promise<void> {
    const trimmed = raw.trim();
    if (!trimmed) return;
    this.input.setValue("");

    if (trimmed === "/help" || trimmed === "/?") {
      this.setMode("help");
      return;
    }

    if (trimmed === "/new" || trimmed.startsWith("/new ")) {
      const rest = trimmed.slice(4).trim();
      this.bindChat(this.actions.newSession());
      this.flash("New fast session.");
      if (rest) await this.chat.send(rest);
      return;
    }

    if (trimmed === "/list") {
      this.openListPicker();
      return;
    }

    if (trimmed === "/model" || trimmed.startsWith("/model ")) {
      const q = trimmed.slice(6).trim();
      if (q) {
        const models = this.actions.availableModels();
        const exact = models.find(
          (m) => `${m.provider}/${m.id}`.toLowerCase() === q.toLowerCase() || m.id.toLowerCase() === q.toLowerCase(),
        );
        if (exact) {
          try {
            await this.chat.setModel(exact);
            this.actions.onModelSelected(exact);
            this.flash(`Model → ${exact.provider}/${exact.id} (${this.chat.thinking})`);
          } catch (e) {
            this.flash(e instanceof Error ? e.message : String(e));
          }
          return;
        }
      }
      this.openModelPicker(q);
      return;
    }

    if (trimmed === "/thinking" || trimmed.startsWith("/thinking ")) {
      const arg = trimmed.slice(9).trim().toLowerCase();
      if (arg) {
        const levels = this.chat.supportedThinkingLevels();
        if (levels.includes(arg as ThinkingLevel)) {
          try {
            const applied = this.chat.setThinking(arg as ThinkingLevel);
            this.actions.onThinkingSelected(applied);
            this.flash(`Thinking → ${applied}`);
          } catch (e) {
            this.flash(e instanceof Error ? e.message : String(e));
          }
          return;
        }
      }
      this.openThinkingPicker();
      return;
    }

    if (trimmed === "/inject" || trimmed.startsWith("/inject ")) {
      if (this.chat.busy) {
        this.flash("Fast is still replying — wait a moment before /inject.");
        return;
      }
      const note = trimmed.slice(7).trim() || undefined;
      if (!this.actions.injectToMain(note)) {
        this.flash("Nothing to inject yet.");
        return;
      }
      this.actions.close();
      return;
    }

    const res = await this.chat.send(trimmed);
    this.followBottom = true;
    if (res === "queued") this.flash("Queued behind active fast run.");
  }

  private scrollBy(delta: number): void {
    const max = Math.max(0, this.contentHeight - this.viewportHeight);
    this.scrollTop = Math.max(0, Math.min(max, this.scrollTop + delta));
    this.followBottom = this.scrollTop >= max;
    this.tui.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
    if (event.type === "wheel") {
      this.scrollBy(event.wheelDelta ?? 0);
      return { handled: true };
    }
    return { handled: false };
  }

  handleInput(data: string): void {
    if (matchesKey(data, "ctrl+\\")) {
      this.actions.close();
      return;
    }

    if (this.mode === "help") {
      if (this.kb.matches(data, "tui.select.cancel") || this.kb.matches(data, "tui.input.submit") || data === "q") {
        this.setMode("input");
      }
      return;
    }

    if (this.mode === "model" && this.pickerList) {
      const navKeys = [
        "tui.select.up",
        "tui.select.down",
        "tui.select.pageUp",
        "tui.select.pageDown",
        "tui.select.confirm",
        "tui.select.cancel",
      ] as const;
      if (navKeys.some((k) => this.kb.matches(data, k))) {
        this.pickerList.handleInput(data);
        this.tui.requestRender();
        return;
      }
      const before = this.modelFilterInput.getValue();
      this.modelFilterInput.handleInput(data);
      const after = this.modelFilterInput.getValue();
      if (after !== before) this.rebuildModelList(after);
      this.tui.requestRender();
      return;
    }

    if (this.mode === "list" && this.pickerList) {
      if (data === "d" || matchesKey(data, "delete") || matchesKey(data, "ctrl+d")) {
        const selected = this.pickerList.getSelectedItem();
        if (selected && selected.value !== "__new__") {
          const next = this.actions.deleteSession(selected.value);
          this.bindChat(next);
          this.flash("Deleted session.");
          this.openListPicker();
        }
        return;
      }
      this.pickerList.handleInput(data);
      this.tui.requestRender();
      return;
    }

    if (this.mode === "thinking" && this.pickerList) {
      this.pickerList.handleInput(data);
      this.tui.requestRender();
      return;
    }

    const page = Math.max(1, this.viewportHeight - 2);
    if (this.kb.matches(data, "tui.select.pageUp")) {
      this.scrollBy(-page);
      return;
    }
    if (this.kb.matches(data, "tui.select.pageDown")) {
      this.scrollBy(page);
      return;
    }

    const matches = this.matchingSlashCommands();
    if (matches.length > 0) {
      if (this.kb.matches(data, "tui.input.tab")) {
        const chosen = matches[this.cmdMenuIdx % matches.length]!;
        this.applySlashCompletion(chosen);
        this.tui.requestRender();
        return;
      }
      if (this.kb.matches(data, "tui.input.submit")) {
        const chosen = matches[this.cmdMenuIdx % matches.length]!;
        if (this.input.getValue().trim().toLowerCase() !== chosen.cmd) {
          this.applySlashCompletion(chosen);
          if (!chosen.trailingSpace) {
            void this.onSubmit(this.input.getValue());
          }
          this.tui.requestRender();
          return;
        }
      }
      if (this.kb.matches(data, "tui.select.up")) {
        this.cmdMenuIdx = (this.cmdMenuIdx - 1 + matches.length) % matches.length;
        this.tui.requestRender();
        return;
      }
      if (this.kb.matches(data, "tui.select.down")) {
        this.cmdMenuIdx = (this.cmdMenuIdx + 1) % matches.length;
        this.tui.requestRender();
        return;
      }
    }

    const before = this.input.getValue();
    this.input.handleInput(data);
    if (this.input.getValue() !== before) this.cmdMenuIdx = 0;
    this.tui.requestRender();
  }

  invalidate(): void {
    for (const c of this.mdCache.values()) c.md.invalidate();
    this.streamingMd.invalidate();
    this.input.invalidate();
    this.modelFilterInput.invalidate();
    this.pickerList?.invalidate();
  }

  dispose(): void {
    this.chatUnsub?.();
    this.stopSpin();
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
  }

  private renderBody(innerW: number): string[] {
    const th = this.theme;
    if (this.mode === "help") {
      const out = [
        th.fg("accent", th.bold("Commands")),
        "",
        ...FAST_SLASH_COMMANDS.map((c) => `  ${th.fg("accent", c.cmd.padEnd(11))} ${th.fg("muted", c.description)}`),
        "",
        th.fg("accent", th.bold("Keys")),
        "",
        `  ${th.fg("accent", "Tab".padEnd(11))} ${th.fg("muted", "Autocomplete /command")}`,
        `  ${th.fg("accent", "PgUp/PgDn".padEnd(11))} ${th.fg("muted", "Scroll transcript")}`,
        `  ${th.fg("accent", "Esc / Ctrl+\\".padEnd(11))} ${th.fg("muted", "Minimize to corner")}`,
      ];
      if (!this.actions.vccAvailable) {
        out.push(
          "",
          ...wrapTextWithAnsi(th.fg("warning", "Tip: pi install npm:@sting8k/pi-vcc"), innerW),
        );
      }
      return out;
    }

    if (this.mode === "list" && this.pickerList) {
      return [
        th.fg("accent", th.bold("Sessions")),
        th.fg("dim", "↑↓ · Enter · d delete · Esc"),
        "",
        ...this.pickerList.render(innerW),
      ];
    }

    if (this.mode === "model" && this.pickerList) {
      return [
        th.fg("accent", th.bold("Model")),
        th.fg("dim", "Filter · ↑↓ · Enter · Esc"),
        "",
        ...this.pickerList.render(innerW),
      ];
    }

    if (this.mode === "thinking" && this.pickerList) {
      return [
        th.fg("accent", th.bold(`Thinking (${this.chat.model?.id ?? "model"})`)),
        th.fg("dim", "↑↓ · Enter · Esc"),
        "",
        ...this.pickerList.render(innerW),
      ];
    }

    const rows = this.chat.transcript();
    const out: string[] = [];

    if (!this.actions.vccAvailable && rows.length === 0) {
      out.push(...wrapTextWithAnsi(th.fg("warning", "Tip: pi install npm:@sting8k/pi-vcc"), innerW), "");
    }

    if (rows.length === 0 && !this.chat.busy) {
      out.push(th.fg("dim", "Type a question or /help."));
    }

    for (const r of rows) {
      if (r.kind === "user") {
        if (out.length > 0) out.push("");
        const wrapped = wrapTextWithAnsi(r.text, innerW);
        for (const line of wrapped) {
          out.push(th.bg("userMessageBg", truncateToWidth(th.fg("userMessageText", line), innerW, "…", true)));
        }
      } else if (r.kind === "assistant") {
        let cached = this.mdCache.get(r.key);
        if (!cached || cached.text !== r.text) {
          cached = { text: r.text, md: new Markdown(r.text, 0, 0, getMarkdownTheme()) };
          this.mdCache.set(r.key, cached);
        }
        out.push(...cached.md.render(innerW));
      } else if (r.kind === "tool") {
        const icon =
          r.status === "running"
            ? th.fg("accent", "●")
            : r.status === "done"
              ? th.fg("success", "✓")
              : th.fg("error", "✗");
        const bgToken =
          r.status === "running" ? "toolPendingBg" : r.status === "done" ? "toolSuccessBg" : "toolErrorBg";
        const content = ` ${icon} ${th.fg("toolTitle", th.bold(r.name))} ${th.fg("muted", r.summary)}`;
        out.push(th.bg(bgToken, truncateToWidth(content, innerW, "…", true)));
      } else if (r.kind === "error") {
        out.push(...wrapTextWithAnsi(th.fg("error", r.text), innerW));
      }
    }

    const stream = this.chat.streamingText;
    if (stream.trim()) {
      this.streamingMd.setText(stream);
      out.push(...this.streamingMd.render(innerW));
    }

    if (this.chat.busy) {
      out.push(
        truncateToWidth(
          `${th.fg("accent", SPINNER[this.spinIdx] ?? "⠋")} ${th.fg("muted", this.chat.liveActivity)}`,
          innerW,
          "…",
        ),
      );
    }
    if (this.chat.error) {
      out.push(...wrapTextWithAnsi(th.fg("error", this.chat.error), innerW));
    }
    return out;
  }

  render(width: number): string[] {
    const th = this.theme;
    const innerW = Math.max(1, width - 2);
    const row = (s: string) => ` ${truncateToWidth(s, innerW, "", true)} `;
    const paint = (s: string, bg: "customMessageBg" | "selectedBg" | "userMessageBg") => {
      const fill = th.getBgAnsi(bg);
      return th.bg(bg, row(s).replace(/\x1b\[(?:0|39;49|49)?m/g, (reset) => reset + fill));
    };

    const matches = this.matchingSlashCommands();
    const targetTotalRows = Math.max(10, Math.floor(this.tui.terminal.rows * 0.88));
    const chromeRows = 3 + matches.length;
    this.viewportHeight = Math.max(4, targetTotalRows - chromeRows);

    const body = this.renderBody(innerW);
    this.contentHeight = body.length;
    const maxScroll = Math.max(0, this.contentHeight - this.viewportHeight);
    if (this.followBottom && this.mode === "input") this.scrollTop = maxScroll;
    this.scrollTop = Math.max(0, Math.min(maxScroll, this.scrollTop));

    const slice =
      this.mode !== "input"
        ? body.slice(0, this.viewportHeight)
        : body.slice(this.scrollTop, this.scrollTop + this.viewportHeight);
    while (slice.length < this.viewportHeight) slice.push("");

    const modelBadge = `${this.chat.model?.id ?? "no-model"}·${this.chat.thinking}`;
    const sync = this.chat.syncStatus();
    const syncLabel =
      sync.kind === "delta"
        ? th.fg("warning", `+${sync.count} main`)
        : sync.kind === "branch"
          ? th.fg("warning", "branched")
          : sync.kind === "synced"
            ? th.fg("success", "synced")
            : th.fg("dim", "ready");
    const cost = this.chat.totalCost();
    const costLabel = cost > 0 ? `${th.fg("dim", " · ")}${th.fg("muted", `$${cost < 0.01 ? cost.toFixed(3) : cost.toFixed(2)}`)}` : "";
    const tps = this.chat.latestTps();
    const tpsLabel = tps === undefined ? "" : th.fg("muted", ` · ${tps.toFixed(0)} tok/s`);
    const title = ` ${th.fg("accent", "⚡")} ${syncLabel}${costLabel}${tpsLabel} `;
    const sub = th.fg("muted", ` ${modelBadge} `);
    const fill = Math.max(0, innerW - visibleWidth(title) - visibleWidth(sub));
    const top = paint(`${title}${" ".repeat(fill)}${sub}`, "customMessageBg");

    const cmdColW = Math.max(...matches.map((m) => m.cmd.length), 0);
    const cmdRows = matches.map((item, idx) => {
      const selected = idx === this.cmdMenuIdx % matches.length;
      const prefix = selected ? th.fg("accent", "▸ ") : "  ";
      const paddedCmd = item.cmd.padEnd(cmdColW);
      const cmdText = selected ? th.fg("accent", th.bold(paddedCmd)) : th.fg("muted", paddedCmd);
      return `${prefix}${cmdText}  ${th.fg("dim", item.description)}`;
    });

    const inputRow =
      this.mode === "input"
        ? (this.input.render(innerW)[0] ?? "")
        : this.mode === "model"
          ? (this.modelFilterInput.render(innerW)[0] ?? "")
          : this.mode === "help"
            ? th.fg("dim", "Esc / Enter back")
            : th.fg("dim", "↑↓ · Enter · Esc");

    const footerText = this.notice
      ? th.fg("warning", this.notice)
      : matches.length > 0
        ? th.fg("dim", "Tab complete · ↑↓ · Enter · Esc")
        : th.fg("dim", "/help · Esc minimize");

    return [
      top,
      ...slice.map((line) => paint(line, "customMessageBg")),
      ...cmdRows.map((line, i) => paint(line, i === this.cmdMenuIdx % matches.length ? "selectedBg" : "userMessageBg")),
      paint(inputRow, "selectedBg"),
      paint(footerText, "customMessageBg"),
    ];
  }
}

export default async function piThinkingSlowAndFast(pi: ExtensionAPI): Promise<void> {
  const vcc = await loadVccAdapter();
  let mainCtx: ExtensionContext | undefined;
  let closeOverlayFn: (() => void) | undefined;
  let overlayOpen = false;

  pi.registerMessageRenderer(MAIN_INJECT_TYPE, (message, { expanded, outputPad, keyHint }, theme) => {
    const details = message.details as { title?: string } | undefined;
    const label = theme.fg("accent", theme.bold(`⚡ Injected from fast lane${details?.title ? ` (${details.title})` : ""}`));
    const body = typeof message.content === "string" ? message.content : "";
    if (!expanded) {
      return new Text(`${label} ${theme.fg("dim", `(${keyHint("app.tools.expand", "to expand")})`)}`, outputPad, 0);
    }
    return new Text(`${label}\n${theme.fg("muted", body)}`, outputPad, 0);
  });

  let floatSpinIdx = 0;
  let floatSpinTimer: ReturnType<typeof setInterval> | undefined;
  let floatHandle: OverlayHandle | undefined;
  let closeFloatFn: (() => void) | undefined;
  let floatTui: TUI | undefined;

  const stopFloatSpinner = () => {
    if (floatSpinTimer) {
      clearInterval(floatSpinTimer);
      floatSpinTimer = undefined;
    }
  };

  const closeFloat = () => {
    stopFloatSpinner();
    closeFloatFn?.();
    closeFloatFn = undefined;
    floatHandle = undefined;
    floatTui = undefined;
  };

  const syncFloatingCard = () => {
    if (!mainCtx?.hasUI || mainCtx.mode !== "tui") return;
    const usedChats = pool.chats.filter((c) => c.hasMessages);
    if (overlayOpen || usedChats.length === 0) {
      closeFloat();
      return;
    }

    const anyBusy = usedChats.some((c) => c.busy);
    if (anyBusy && !floatSpinTimer) {
      floatSpinTimer = setInterval(() => {
        floatSpinIdx = (floatSpinIdx + 1) % SPINNER.length;
        floatTui?.requestRender();
      }, 100);
    } else if (!anyBusy) {
      stopFloatSpinner();
    }

    if (floatHandle) {
      floatTui?.requestRender();
      return;
    }

    void mainCtx.ui
      .custom<void>(
        (tui, theme, _kb, done) => {
          floatTui = tui;
          closeFloatFn = done;
          return {
            render(width: number): string[] {
              const used = pool.chats.filter((c) => c.hasMessages);
              const cur = (pool.active?.hasMessages ? pool.active : used[0]) ?? pool.active;
              if (!cur) return [];
              const label = cur.busy
                ? `${theme.fg("accent", SPINNER[floatSpinIdx] ?? "⠋")} ${theme.fg("accent", "busy")}`
                : cur.error
                  ? `${theme.fg("error", "✗")} ${theme.fg("error", "err")}`
                  : `${theme.fg("accent", "⚡️")}${theme.fg("muted", "ctrl+\\")}`;
              const bg = cur.busy ? "toolPendingBg" : cur.error ? "toolErrorBg" : "customMessageBg";
              const blank = theme.bg(bg, " ".repeat(width));
              return [blank, theme.bg(bg, truncateToWidth(` ${label}`, width, "…", true)), blank];
            },
            handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
              if (event.type === "press" && event.button === "left") {
                if (mainCtx) void openFastDialog(mainCtx);
                return { handled: true };
              }
              return { handled: false };
            },
            invalidate() {},
          };
        },
        {
          overlay: true,
          overlayOptions: () => ({
            nonCapturing: true,
            anchor: "top-right",
            width: 10,
            minWidth: 10,
            margin: { right: 0 },
          }),
          onHandle: (h) => {
            floatHandle = h;
          },
        },
      )
      .finally(() => {
        floatHandle = undefined;
        closeFloatFn = undefined;
        floatTui = undefined;
      });
  };

  const pool = new FastChatPool(
    () => {
      if (!mainCtx) throw new Error("Main session context unavailable.");
      return {
        cwd: mainCtx.cwd,
        sessionManager: mainCtx.sessionManager,
        registry: mainCtx.modelRegistry,
        isIdle: () => mainCtx!.isIdle(),
        systemPrompt: () => mainCtx!.getSystemPrompt(),
        fallbackModel: mainCtx.model,
      };
    },
    vcc,
    syncFloatingCard,
  );

  const injectToMain = (note?: string): boolean => {
    const active = pool.active;
    const digest = active?.takeInjectDigest();
    if (!digest && !note) return false;

    const content = [
      note ? `User instruction: ${note}` : "Context injected from fast lane:",
      digest ? `<fast_context title="${active?.title ?? "fast"}">\n${digest}\n</fast_context>` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    pi.sendMessage(
      {
        customType: MAIN_INJECT_TYPE,
        content,
        display: true,
        details: { title: active?.title },
      },
      { deliverAs: "steer", triggerTurn: true },
    );
    return true;
  };

  let vccSuggested = false;

  const openFastDialog = async (
    ctx: ExtensionContext,
    opts?: { initialPrompt?: string; forceNew?: boolean; openList?: boolean },
  ): Promise<void> => {
    mainCtx = ctx;
    if (ctx.mode !== "tui") {
      if (ctx.hasUI) ctx.ui.notify("/now requires interactive TUI mode.", "warning");
      return;
    }

    if (!vcc.available && !vccSuggested && ctx.hasUI) {
      vccSuggested = true;
      ctx.ui.notify(
        "Tip: install @sting8k/pi-vcc (`pi install npm:@sting8k/pi-vcc`) for compacted main context & recall in /now.",
        "info",
      );
    }

    const active = opts?.forceNew ? pool.createNew() : pool.ensureActive();
    if (opts?.initialPrompt) {
      await active.send(opts.initialPrompt);
    } else {
      active.prewarm();
    }
    if (overlayOpen) return;

    overlayOpen = true;
    closeFloat();
    let dialogHandle: OverlayHandle | undefined;
    let unsubOutsideClick: (() => void) | undefined;
    let overlayView: FastColumnOverlay | undefined;
    const outsideClick = (data: string) => {
      const m = /^\x1b\[<0;(\d+);(\d+)M$/.exec(data);
      if (!m) return undefined;
      const bounds = dialogHandle?.getBounds();
      if (!bounds) return undefined;
      const x = Number(m[1]) - 1;
      const y = Number(m[2]) - 1;
      const inside =
        x >= bounds.col && x < bounds.col + bounds.width && y >= bounds.row && y < bounds.row + bounds.height;
      if (!inside) {
        closeOverlayFn?.();
      }
      return undefined;
    };
    try {
      await ctx.ui.custom<void>(
        (tui, theme, kb, done) => {
          const listeners = (tui as unknown as { inputListeners?: Set<unknown> }).inputListeners;
          if (listeners instanceof Set) {
            const previous = [...listeners];
            unsubOutsideClick = tui.addInputListener(outsideClick);
            listeners.clear();
            listeners.add(outsideClick);
            for (const listener of previous) listeners.add(listener);
          } else {
            unsubOutsideClick = ctx.ui.onTerminalInput(outsideClick);
          }
          closeOverlayFn = done;
          const view = new FastColumnOverlay(tui, theme, kb, active, {
            close: () => done(),
            newSession: () => pool.createNew(),
            switchSession: (id) => pool.switchTo(id),
            deleteSession: (id) => pool.deleteById(id),
            listSessions: () => pool.chats,
            availableModels: () => (mainCtx ?? ctx).modelRegistry.getAvailable(),
            onModelSelected: (m) => {
              pool.preferredModel = m;
            },
            onThinkingSelected: (lvl) => {
              pool.preferredThinking = lvl;
            },
            vccAvailable: vcc.available,
            injectToMain,
          });
          overlayView = view;
          if (opts?.openList) view.openListPicker();
          return view;
        },
        {
          overlay: true,
          overlayOptions: () => ({
            anchor: "top-right",
            width: "46%",
            minWidth: 44,
            maxHeight: "92%",
            margin: { top: 1, right: 1 },
          }),
          onHandle: (h) => {
            dialogHandle = h;
          },
        },
      );
    } finally {
      overlayView?.dispose();
      unsubOutsideClick?.();
      dialogHandle = undefined;
      overlayOpen = false;
      closeOverlayFn = undefined;
      syncFloatingCard();
    }
  };

  const runFastCommand = async (args: string, ctx: ExtensionCommandContext) => {
    const trimmed = args.trim();
    if (trimmed === "new" || trimmed === "/new") {
      await openFastDialog(ctx, { forceNew: true });
      return;
    }
    if (trimmed === "list" || trimmed === "/list") {
      await openFastDialog(ctx, { openList: true });
      return;
    }
    await openFastDialog(ctx, trimmed ? { initialPrompt: trimmed, forceNew: true } : undefined);
  };

  pi.on("session_start", (_ev, ctx) => {
    mainCtx = ctx;
    pool.loadForMainSession(ctx.sessionManager.getSessionFile());
    syncFloatingCard();

    const taken = new Set(pi.getCommands().map((c) => c.name));
    for (const alias of ["btw", "ask"]) {
      if (!taken.has(alias)) {
        pi.registerCommand(alias, {
          description: "Alias for /now — open fast-thinking lane",
          handler: runFastCommand,
        });
      }
    }
  });

  pi.on("session_shutdown", () => {
    closeFloat();
    closeOverlayFn?.();
    pool.disposeAll();
    mainCtx = undefined;
  });

  pi.registerShortcut("ctrl+\\", {
    description: "Toggle /now right-hand column",
    handler: async (ctx) => {
      mainCtx = ctx;
      if (overlayOpen) closeOverlayFn?.();
      else await openFastDialog(ctx);
    },
  });

  pi.registerCommand("now", {
    description: "Open fast-thinking lane right now (Sonnet 5.5 low + VCC main context). Usage: /now [question | new | list]",
    handler: runFastCommand,
  });
}
