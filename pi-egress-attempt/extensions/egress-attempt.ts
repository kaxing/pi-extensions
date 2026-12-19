import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DynamicBorder, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Container, SelectList, Text } from "@earendil-works/pi-tui";

export type EgressOp = "R" | "W" | "S";

export interface EgressEntry {
	target: string;
	ops: Set<EgressOp>;
	tools: Set<string>;
	count: number;
	failed: number;
	lastIndex: number;
	lastSeen?: number;
}

interface Hit {
	id?: string;
	tool: string;
	failed: boolean;
	time?: number;
}

export interface CallRecord {
	key: string;
	call: string;
	target: string;
	op: EgressOp;
	tool: string;
	failed: boolean;
	time?: number;
}

const URL_RE = /\b(?:https?|wss?|ftp|ssh):\/\/[^\s"'`<>[\]{}]+/gi;
const GIT_SSH_RE = /\bgit@[a-z0-9.-]+:[^\s"'`]+/gi;
const WRITE_CURL_RE = /(?:^|\s)(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s+(?:POST|PUT|PATCH|DELETE)|-d\b|--data(?:-\w+)?\b|-F\b|--form\b|-T\b|--upload-file\b)/i;
const REMOTE_CMD_RE = /\b(?:git\s+(push|pull|fetch|clone)|(?:npm|pnpm|yarn|bun)\s+(publish|install|add|dlx)|(?:pip|uv|cargo|go)\s+(install|get|publish)|gh\s+\w+|ssh\s+[^\s|;&]+|scp\s+[^\s|;&]+)\b/gi;
const LOCALHOST_RE = /^(?:https?|wss?|ftp|ssh):\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i;
const EXPORT_FILE = "egress-attempt.html";
const EXPORT_OPTION = "Export as HTML";
const SPACER = " ";
const OP_NAMES: Record<EgressOp, string> = { R: "read", W: "write", S: "search" };
const HTML_HEAD = `<!doctype html><meta charset="utf-8"><title>Egress attempts</title>
<style>body{font:14px system-ui;margin:2rem}table{border-collapse:collapse;margin-bottom:2rem}td,th{border:1px solid #ccc;padding:4px 8px;text-align:left}.fail{color:#c00}</style>
`;

function cleanUrl(raw: string): string {
	let url = raw.replace(/[.,;:!?'"`]+$/, "");
	const count = (ch: string) => url.split(ch).length - 1;
	while (url.endsWith(")") && count(")") > count("(")) {
		url = url.slice(0, -1).replace(/[.,;:!?'"`]+$/, "");
	}
	return url;
}

type Sink = Map<string, CallRecord>;

function addHit(out: Sink, raw: string, op: EgressOp, hit: Hit) {
	const target = raw.trim();
	if (!target || LOCALHOST_RE.test(target)) return;
	const call = hit.id ?? `${hit.tool}@${hit.time ?? "?"}`;
	const key = `${call}|${op}|${target}`;
	if (out.has(key)) return;
	out.set(key, { key, call, target, op, tool: hit.tool, failed: hit.failed, time: hit.time });
}

function extractFromBash(cmd: string, out: Sink, hit: Hit) {
	const tokens = cmd.split(/\s*(&&|\|\||;|\n)\s*/);
	for (let i = 0; i < tokens.length; i += 2) {
		const part = tokens[i];
		if (!part) continue;
		if (!hit.failed && tokens[i - 1] === "||") continue;
		const isWrite = WRITE_CURL_RE.test(part) || /\bgit\s+push\b|\b(?:npm|pnpm|yarn|bun|cargo)\s+publish\b/i.test(part);
		const op: EgressOp = isWrite ? "W" : "R";

		let matched = false;
		for (const m of part.matchAll(URL_RE)) {
			addHit(out, cleanUrl(m[0]), op, hit);
			matched = true;
		}
		for (const m of part.matchAll(GIT_SSH_RE)) {
			addHit(out, cleanUrl(m[0]), op, hit);
			matched = true;
		}
		if (!matched) {
			for (const m of part.matchAll(REMOTE_CMD_RE)) {
				const sub = m[0].trim();
				addHit(out, sub, /\b(?:push|publish)\b/i.test(sub) ? "W" : "R", hit);
			}
		}
	}
}

function extractFromTool(args: Record<string, any>, out: Sink, hit: Hit) {
	const name = hit.tool;
	if (name === "bash" || name === "bg_run") {
		if (typeof args.command === "string") extractFromBash(args.command, out, hit);
		return;
	}

	if (/search/i.test(name) && typeof args.query === "string") {
		addHit(out, `search: ${args.query}`, "S", hit);
		return;
	}

	const op: EgressOp = /post|put|patch|delete|upload|send/i.test(String(args.method ?? name)) ? "W" : "R";

	if (typeof args.url === "string") addHit(out, cleanUrl(args.url), op, hit);
	if (Array.isArray(args.urls)) {
		for (const u of args.urls) {
			if (typeof u === "string") addHit(out, cleanUrl(u), op, hit);
		}
	}
	if (Array.isArray(args.sources)) {
		for (const s of args.sources) {
			const u = typeof s === "string" ? s : s?.url;
			if (typeof u === "string") addHit(out, cleanUrl(u), op, hit);
		}
	}
}

function entryTime(entry: any, msg: any): number | undefined {
	if (typeof msg?.timestamp === "number") return msg.timestamp;
	const t = Date.parse(entry?.timestamp);
	return Number.isNaN(t) ? undefined : t;
}

export function collectCalls(branch: any[]): CallRecord[] {
	const failedIds = new Set<string>();
	for (const entry of branch) {
		const msg = entry?.type === "message" ? entry.message : entry;
		if (msg?.role === "toolResult" && msg.isError && typeof msg.toolCallId === "string") failedIds.add(msg.toolCallId);
	}

	const out: Sink = new Map();

	for (const entry of branch) {
		const msg = entry?.type === "message" ? entry.message : entry;
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		const time = entryTime(entry, msg);

		for (const block of msg.content) {
			if (block?.type !== "toolCall" || typeof block.name !== "string") continue;
			const args = block.arguments && typeof block.arguments === "object" ? block.arguments : {};
			const id = typeof block.id === "string" ? block.id : undefined;
			extractFromTool(args, out, { id, tool: block.name, failed: id ? failedIds.has(id) : false, time });
		}
	}

	return [...out.values()];
}

export function aggregate(calls: CallRecord[]): EgressEntry[] {
	const map = new Map<string, EgressEntry>();
	for (const [index, c] of calls.entries()) {
		let e = map.get(c.target);
		if (!e) {
			e = { target: c.target, ops: new Set(), tools: new Set(), count: 0, failed: 0, lastIndex: index };
			map.set(c.target, e);
		}
		e.ops.add(c.op);
		e.tools.add(c.tool);
		e.count++;
		if (c.failed) e.failed++;
		e.lastIndex = index;
		if (c.time !== undefined && (e.lastSeen === undefined || c.time > e.lastSeen)) e.lastSeen = c.time;
	}
	return [...map.values()].sort((a, b) => b.lastIndex - a.lastIndex);
}

function formatOps(ops: Set<EgressOp>): string {
	return (["R", "W", "S"] as EgressOp[]).filter((o) => ops.has(o)).join("");
}

function formatTime(t?: number): string {
	return t === undefined ? "--:--" : new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatFailed(it: EgressEntry): string {
	if (!it.failed) return "";
	return it.failed === it.count ? "✗" : `✗${it.failed}`;
}

function esc(s: string): string {
	return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function localStamp(t: number): string {
	const d = new Date(t);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function zoneLabel(): string {
	const off = -new Date().getTimezoneOffset();
	const sign = off >= 0 ? "+" : "-";
	const abs = Math.abs(off);
	const hh = String(Math.floor(abs / 60)).padStart(2, "0");
	const mm = String(abs % 60).padStart(2, "0");
	return `${Intl.DateTimeFormat().resolvedOptions().timeZone}, UTC${sign}${hh}:${mm}`;
}

interface StoredData {
	version: 2;
	calls: CallRecord[];
}

const DATA_RE = /<script type="application\/json" id="egress-data">([\s\S]*?)<\/script>/;

async function readStored(file: string): Promise<StoredData | undefined> {
	let html: string;
	try {
		html = await readFile(file, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 2, calls: [] };
		throw err;
	}
	const m = html.match(DATA_RE);
	let data: Partial<StoredData> | undefined;
	try {
		data = m ? JSON.parse(m[1]) : undefined;
	} catch {
		data = undefined;
	}
	if (data?.version !== 2 || !Array.isArray(data.calls)) {
		return undefined;
	}
	return data as StoredData;
}

function mergeCalls(existing: CallRecord[], incoming: CallRecord[]): { calls: CallRecord[]; added: number } {
	const callOf = (c: CallRecord) => c.call ?? c.key.split("|")[0];
	const incomingCalls = new Set(incoming.map(callOf));
	const kept = existing.filter((c) => !incomingCalls.has(callOf(c)));
	const knownKeys = new Set(existing.map((c) => c.key));
	const added = incoming.filter((c) => !knownKeys.has(c.key)).length;
	const calls = [...kept, ...incoming].sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
	return { calls, added };
}

function toHtml(data: StoredData): string {
	const items = aggregate(data.calls);
	const zone = esc(zoneLabel());
	const json = JSON.stringify(data).replace(/</g, "\\u003c");
	const rows = items.map((it) => {
		const target = /^https?:\/\//i.test(it.target)
			? `<a href="${esc(it.target)}">${esc(it.target)}</a>`
			: esc(it.target);
		const seen = it.lastSeen ? localStamp(it.lastSeen) : "";
		return `<tr><td>${formatOps(it.ops)}</td><td>${target}</td><td>${it.count}</td><td${it.failed ? ' class="fail"' : ""}>${it.failed}</td><td>${esc([...it.tools].join(", "))}</td><td>${seen}</td></tr>`;
	});
	return [
		HTML_HEAD,
		`<h2>Updated ${localStamp(Date.now())} (${zone}) · ${new Set(data.calls.map((c) => c.call ?? c.key.split("|")[0])).size} calls · ${items.length} targets</h2>`,
		`<table><tr><th>Ops</th><th>Target</th><th>Calls</th><th>Failed</th><th>Tools</th><th>Last seen (${zone})</th></tr>`,
		...rows,
		"</table>",
		`<script type="application/json" id="egress-data">${json}</script>\n`,
	].join("\n");
}

async function pick(ctx: ExtensionCommandContext, title: string, options: string[]): Promise<string | undefined> {
	const index = await ctx.ui.custom<number | null>((tui, theme, _kb, done) => {
		const container = new Container();
		container.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
		container.addChild(new Text(theme.fg("accent", theme.bold(title))));
		const list = new SelectList(
			options.map((label, i) => ({ value: String(i), label })),
			Math.min(options.length, 15),
			{
				selectedPrefix: (s) => theme.fg("accent", s),
				selectedText: (s) => theme.fg("accent", s),
				description: (s) => theme.fg("muted", s),
				scrollInfo: (s) => theme.fg("dim", s),
				noMatch: (s) => theme.fg("warning", s),
			},
		);
		list.onSelect = (item) => done(Number(item.value));
		list.onCancel = () => done(null);
		container.addChild(list);
		container.addChild(new Text(theme.fg("dim", "↑↓ navigate • enter select • esc cancel")));
		container.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
		return {
			capturesViewportInput: list.capturesViewportInput,
			render: (width: number) => container.render(width),
			invalidate: () => container.invalidate(),
			handleInput(data: string) {
				list.handleInput(data);
				tui.requestRender();
			},
		};
	});
	return index === null || index === undefined ? undefined : options[index];
}

export default function (pi: ExtensionAPI) {
	async function openUrl(url: string) {
		if (process.platform === "darwin") return pi.exec("open", [url]);
		if (process.platform === "win32") return pi.exec("cmd", ["/c", "start", "", url]);
		return pi.exec("xdg-open", [url]);
	}

	async function copy(text: string) {
		if (process.platform !== "darwin") return false;
		const r = await pi.exec("sh", ["-c", 'printf %s "$1" | pbcopy', "sh", text]);
		return r.code === 0;
	}

	pi.registerCommand("egress-attempt", {
		description: "List internet egress attempts in this session (arg: html to merge a report into egress-attempt.html)",
		handler: async (args, ctx) => {
			const calls = collectCalls(ctx.sessionManager.getBranch());
			const items = aggregate(calls);
			if (items.length === 0) {
				ctx.ui.notify("No internet egress recorded in this session.", "info");
				return;
			}

			const exportHtml = async () => {
				const file = join(ctx.cwd, EXPORT_FILE);
				let data: StoredData | undefined;
				try {
					data = await readStored(file);
				} catch (err) {
					ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
					return;
				}
				const { calls: merged, added } = mergeCalls(data?.calls ?? [], calls);
				await writeFile(file, toHtml({ version: 2, calls: merged }));
				const verb = data ? `Merged ${added} new of ${calls.length}` : `Replaced old file with ${calls.length}`;
				ctx.ui.notify(`${verb} calls into:\n${file}`, "info");
			};

			if (args?.trim() === "html") return exportHtml();

			const labels = items.map(
				(it) =>
					`${formatTime(it.lastSeen)} ${`${it.count}x`.padStart(3)} ${formatFailed(it).padEnd(3)} ${it.target}`,
			);
			let chosen: string | undefined;
			do {
				chosen = await pick(ctx, `Egress attempts (${items.length})`, [...labels, SPACER, EXPORT_OPTION]);
			} while (chosen === SPACER);
			if (!chosen) return;
			if (chosen === EXPORT_OPTION) return exportHtml();
			const picked = items[labels.indexOf(chosen)];
			if (!picked) return;

			const isUrl = /^https?:\/\//i.test(picked.target);
			const actions = [...(isUrl ? ["Open in browser"] : []), "Copy"];
			const detail = [...picked.ops].map((o) => OP_NAMES[o]).join("+");
			const action = await pick(ctx, `${picked.target}\n${detail} · ${picked.count} call${picked.count === 1 ? "" : "s"} · ${[...picked.tools].join(", ")}`, actions);

			if (action === "Open in browser") {
				await openUrl(picked.target);
			} else if (action === "Copy") {
				const ok = await copy(picked.target);
				ctx.ui.notify(ok ? "Copied to clipboard" : picked.target, "info");
			}
		},
	});
}
