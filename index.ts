/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@mariozechner/pi-coding-agent";
import { type ExtensionAPI, getMarkdownTheme, withFileMutationQueue } from "@mariozechner/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.js";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;

// ── Background (non-blocking) mode ──────────────────────────────────────────
// Default: a subagent call blocks the parent agent for at most WAIT_DEFAULT_SECONDS,
// then returns {status:"running"} so the parent model can do other orchestration
// work and re-check later. 0 = pure background (return immediately).
// Negative = legacy behavior (wait forever).
const WAIT_DEFAULT_SECONDS = 180; // 3 minutes of freedom
const SUBAGENT_DIR = process.env.PI_SUBAGENT_DIR || path.join(os.homedir(), ".pi", "subagents");
const WATCHER_INTERVAL_MS = 5_000;

interface BackgroundEntry {
	id: string;
	agent: string;
	mode: "single" | "parallel" | "chain";
	dir: string;
	notified: boolean;
	ui?: { notify: (msg: string, type?: "info" | "warning" | "error") => void; setStatus: (key: string, text: string | undefined) => void };
}

// Module-level registry of detached subagents. A single global watcher scans
// their status files and fires a UI notification when one finishes, so the
// parent agent gets notified even while it is busy with orchestration work.
const backgroundAgents = new Map<string, BackgroundEntry>();
let watcherStarted = false;

function startCompletionWatcher() {
	if (watcherStarted) return;
	watcherStarted = true;
	setInterval(() => {
		for (const [id, entry] of backgroundAgents) {
			if (entry.notified) continue;
			const st = readStatusSync(id);
			if (!st || st.status === "running") continue;
			entry.notified = true;
			try {
				const detail =
					st.status === "done"
						? `exit ${st.exitCode ?? 0}`
						: st.errorMessage || `exit ${st.exitCode ?? 1}`;
				entry.ui?.notify?.(`子代理 ${entry.agent} 完成 (${entry.mode}): ${st.status} — ${detail}`, st.status === "done" ? "info" : "error");
				entry.ui?.setStatus?.(`subagent-${id}`, undefined);
			} catch {
				/* UI unavailable (e.g. print mode) — status file is the fallback */
			}
			backgroundAgents.delete(id);
		}
	}, WATCHER_INTERVAL_MS);
}

function newSubagentId(mode: "single" | "parallel" | "chain", group?: string): string {
	const ts = Date.now().toString(36);
	const rand = Math.random().toString(36).slice(2, 8);
	return group ? `${ts}-${group}-${rand}` : `${ts}-${rand}`;
}

function subagentDir(id: string): string {
	return path.join(SUBAGENT_DIR, id);
}
function statusPath(id: string): string {
	return path.join(subagentDir(id), "status.json");
}
function stdoutPath(id: string): string {
	return path.join(subagentDir(id), "stdout.jsonl");
}
function stderrPath(id: string): string {
	return path.join(subagentDir(id), "stderr.log");
}
function promptPath(id: string): string {
	return path.join(subagentDir(id), "prompt.md");
}

async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
	const tmp = `${file}.tmp`;
	await withFileMutationQueue(tmp, async () => {
		await fs.promises.writeFile(tmp, JSON.stringify(data), { encoding: "utf-8" });
		await fs.promises.rename(tmp, file);
	});
}

function readStatusSync(id: string): Record<string, any> | null {
	try {
		const raw = fs.readFileSync(statusPath(id), "utf-8");
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

async function readStatus(id: string): Promise<Record<string, any> | null> {
	try {
		const raw = await fs.promises.readFile(statusPath(id), "utf-8");
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

// ── Time-polling completion detection ────────────────────────────────────────
// Subagent completion is detected by polling proc.exitCode / proc.signalCode
// on a fixed interval, instead of relying on the "close" event as the sole
// completion signal. Between ticks the main event loop stays free for other
// work (TUI rendering, parallel siblings, user input). The poller can also act
// on liveness signals a plain event wait cannot:
//   1. hang detection — no output for STALE_TIMEOUT_MS → SIGKILL + exit 124
//   2. heartbeat      — re-emit "(running...)" while the subagent thinks
// Tunables: PI_SUBAGENT_POLL_MS (default 500), PI_SUBAGENT_STALE_MS (default 300s).
const POLL_INTERVAL_MS = Number(process.env.PI_SUBAGENT_POLL_MS) || 500;
const STALE_TIMEOUT_MS = Number(process.env.PI_SUBAGENT_STALE_MS) || 300_000;
const HEARTBEAT_INTERVAL_MS = 2_000;

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

/**
 * 子代理进程事件流中的消息结构（pi --mode json 输出）。
 * 本地定义以兼容全部 pi 版本（pi-coding-agent 不导出 Message 类型）。
 */
interface Message {
	role: string;
	content:
		| string
		| Array<{ type: string; text?: string; name?: string; arguments?: unknown; [k: string]: unknown }>;
	toolName?: string;
	isError?: boolean;
	status?: string;
	usage?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		cost?: { total?: number };
		totalTokens?: number;
	};
	model?: string;
	stopReason?: string;
	errorMessage?: string;
}

interface SingleResult {
	agent: string;
	agentSource: AgentConfig["source"] | "unknown" | "background";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			if (!Array.isArray(msg.content)) continue;
			for (const part of msg.content) {
				if (part.type === "text") return part.text ?? "";
			}
		}
	}
	return "";
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			if (!Array.isArray(msg.content)) continue;
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text ?? "" });
				else if (part.type === "toolCall")
					items.push({ type: "toolCall", name: part.name ?? "", args: (part.arguments as Record<string, any>) ?? {} });
			}
		}
	}
	return items;
}

// ── History: read the subagent's actual work trail from disk ───────────────
// The parent agent can "look over the subagent's shoulder" — raw events are
// persisted as JSON lines (stdout.jsonl), so we can reconstruct the tool-call
// timeline without relying on the subagent's final report.
function readWorkHistory(id: string, detail: "timeline" | "full" = "timeline"): any {
	try {
		const raw = fs.readFileSync(stdoutPath(id), "utf-8");
		const lines = raw.split("\n").filter((l) => l.trim());
		const timeline: any[] = [];
		const fullMessages: Message[] = [];
		for (const line of lines) {
			let ev: any;
			try {
				ev = JSON.parse(line);
			} catch {
				continue;
			}
			if (ev.type === "message_end" && ev.message) {
				const msg = ev.message as Message;
				fullMessages.push(msg);
				if (msg.role === "assistant") {
					if (!Array.isArray(msg.content)) continue;
					for (const part of msg.content) {
						if (part.type === "toolCall") {
							const argsStr = JSON.stringify(part.arguments ?? {});
							timeline.push({ type: "toolCall", name: part.name, args: argsStr.length > 200 ? argsStr.slice(0, 200) + "…" : argsStr });
						} else if (part.type === "text" && part.text?.trim()) {
							timeline.push({ type: "text", text: part.text.split("\n").slice(0, 3).join("\n") });
						}
					}
				}
			} else if (ev.type === "tool_result_end" && ev.message) {
				const msg = ev.message as Message;
				fullMessages.push(msg);
				const toolName = msg.toolName || "";
				const isErr = msg.isError || msg.status === "error";
				const content = Array.isArray(msg.content) ? msg.content.map((c: any) => c.text || "").join(" ") : String(msg.content ?? "");
				timeline.push({
					type: "toolResult",
					name: toolName,
					status: isErr ? "error" : "ok",
					summary: (content || "(no output)").slice(0, 160),
				});
			}
		}
		return { timeline, fullMessages };
	} catch {
		return { timeline: [], fullMessages: [] };
	}
}

function formatTimeline(timeline: any[]): string {
	if (!timeline.length) return "(尚无工具调用)";
	return timeline
		.map((item) => {
			if (item.type === "toolCall") return `→ ${item.name} ${item.args}`;
			if (item.type === "toolResult") return `  ${item.status === "ok" ? "✓" : "✗"} ${item.name}: ${item.summary}`;
			return item.text || "";
		})
		.slice(-40)
		.join("\n");
}

function elapsedSince(iso: string | undefined): string {
	if (!iso) return "?";
	const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
	if (sec < 60) return `${sec}s`;
	return `${Math.floor(sec / 60)}m${sec % 60}s`;
}

function computeWaitMs(wait?: number): number {
	if (wait === undefined) return WAIT_DEFAULT_SECONDS * 1000;
	if (wait < 0) return Number.POSITIVE_INFINITY;
	return wait * 1000;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

// Runner wrapper: executes the subagent, then writes its own final status so
// completion is recorded even if the parent pi process has already exited.
const RUNNER_PATH = path.join(SUBAGENT_DIR, "runner.sh");

function ensureRunner(): string {
	if (!fs.existsSync(RUNNER_PATH)) {
		fs.mkdirSync(SUBAGENT_DIR, { recursive: true });
		fs.writeFileSync(
			RUNNER_PATH,
			[
				"#!/usr/bin/env bash",
				"set +e",
				'"$@"',
				"code=$?",
				'PI_SUBAGENT_EXIT="$code" node -e \'const fs=require("fs");const p=process.env.PI_SUBAGENT_STATUS;try{const s=JSON.parse(fs.readFileSync(p));s.status=process.env.PI_SUBAGENT_EXIT==="0"?"done":"failed";s.exitCode=Number(process.env.PI_SUBAGENT_EXIT);s.finishedAt=new Date().toISOString();fs.writeFileSync(p+\".tmp\",JSON.stringify(s));fs.renameSync(p+\".tmp\",p);}catch(e){}\'',
				"exit $code",
			].join("\n"),
			{ encoding: "utf-8", mode: 0o755 },
		);
	}
	return RUNNER_PATH;
}

// ── Background spawn: detached process, stdout/stderr to files ─────────────
// The parent agent is free the moment spawn returns; completion is observed
// through status.json. Detached + unref means the subagent survives even if
// the parent pi process exits.
function spawnBackgroundSubagent(opts: {
	id: string;
	command: string;
	args: string[];
	cwd: string;
	task: string;
	agent: string;
	mode: "single" | "parallel" | "chain";
	step?: number;
}): { proc: import("node:child_process").ChildProcess; dir: string } {
	const dir = subagentDir(opts.id);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(promptPath(opts.id), `# Task (${opts.agent})\n\n${opts.task}\n`, "utf-8");
	const outFd = fs.openSync(stdoutPath(opts.id), "w");
	const errFd = fs.openSync(stderrPath(opts.id), "w");
	const runner = ensureRunner();
	const proc = spawn("bash", [runner, opts.command, ...opts.args], {
		cwd: opts.cwd,
		detached: true,
		stdio: ["ignore", outFd, errFd],
		env: { ...process.env, PI_SUBAGENT_STATUS: statusPath(opts.id) },
	});
	proc.unref();
	fs.closeSync(outFd);
	fs.closeSync(errFd);
	const status: Record<string, any> = {
		subagentId: opts.id,
		agent: opts.agent,
		mode: opts.mode,
		step: opts.step,
		task: opts.task.slice(0, 2000),
		status: "running",
		startedAt: new Date().toISOString(),
		exitCode: null,
		errorMessage: null,
	};
	void writeJsonAtomic(statusPath(opts.id), status);
	// Redundant in-parent finalization (the runner normally writes it first).
	proc.on("exit", (code, signal) => {
		if (code !== null || signal !== null) {
			finalizeBackgroundStatus(opts.id, code ?? (signal === "SIGKILL" ? 137 : 1), signal, code === 124 ? "killed by poll watchdog" : undefined);
		}
	});
	return { proc, dir };
}

// Poll status.json until done/failed/killed, or timeout → returns "running".
// Between ticks the event loop stays free (TUI, parallel siblings, user input).
async function waitForSubagent(
	id: string,
	timeoutMs: number,
	onTick?: (status: Record<string, any>) => void,
): Promise<Record<string, any>> {
	const deadline = Date.now() + timeoutMs;
	while (true) {
		const st = readStatusSync(id);
		if (st && st.status !== "running") return st;
		if (Date.now() >= deadline) {
			return readStatusSync(id) ?? { status: "running", subagentId: id };
		}
		onTick?.(st ?? { status: "running" });
		await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
	}
}

function finalizeBackgroundStatus(id: string, exitCode: number, signalCode: string | null, errorMessage?: string): void {
	const st = readStatusSync(id) ?? {};
	st.status = exitCode === 0 ? "done" : signalCode === "SIGKILL" ? "killed" : "failed";
	st.exitCode = exitCode;
	st.finishedAt = new Date().toISOString();
	if (errorMessage) st.errorMessage = errorMessage;
	void writeJsonAtomic(statusPath(id), st);
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

// Build argv for a subagent process (shared by foreground & background paths).
// When backgroundDir is set, the system prompt is persisted inside the
// subagent's work directory (so it survives with the process); otherwise a
// temp file is used and must be cleaned by the caller.
function buildSubagentArgs(
	agent: AgentConfig,
	task: string,
	backgroundDir?: string,
): { args: string[]; tmpPromptDir: string | null; tmpPromptPath: string | null } {
	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	if (agent.model) args.push("--model", agent.model);
	if (agent.thinking) args.push("--thinking", agent.thinking);
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	if (agent.systemPrompt.trim()) {
		if (backgroundDir) {
			fs.mkdirSync(backgroundDir, { recursive: true });
			const filePath = path.join(backgroundDir, "system-prompt.md");
			fs.writeFileSync(filePath, agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
			args.push("--append-system-prompt", filePath);
		} else {
			const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
			const safeName = agent.name.replace(/[^\w.-]+/g, "_");
			const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
			fs.writeFileSync(filePath, agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
			tmpPromptDir = tmpDir;
			tmpPromptPath = filePath;
			args.push("--append-system-prompt", filePath);
		}
	}
	args.push(`Task: ${task}`);
	return { args, tmpPromptDir, tmpPromptPath };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

async function runSingleAgent(
	defaultCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
	const agent = agents.find((a) => a.name === agentName);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
	}

	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	if (agent.model) args.push("--model", agent.model);
	if (agent.thinking) args.push("--thinking", agent.thinking);
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: agent.model,
		step,
	};

	const emitUpdate = () => {
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		args.push(`Task: ${task}`);
		let wasAborted = false;

		const exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: cwd ?? defaultCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let buffer = "";
			// Watchdog bookkeeping: when the subagent last produced any output.
			let lastOutputTs = Date.now();
			let lastHeartbeatTs = 0;

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					currentResult.messages.push(msg);

					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						if (msg.stopReason) currentResult.stopReason = msg.stopReason;
						if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
					}
					emitUpdate();
				}

				if (event.type === "tool_result_end" && event.message) {
					currentResult.messages.push(event.message as Message);
					emitUpdate();
				}
			};

			proc.stdout.on("data", (data) => {
				lastOutputTs = Date.now();
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stderr.on("data", (data) => {
				lastOutputTs = Date.now();
				currentResult.stderr += data.toString();
			});

			// ── Time-polling completion detection ──────────────────────────────
			// Every POLL_INTERVAL_MS we ask the child "are you done yet?" via
			// proc.exitCode / proc.signalCode. Between ticks the event loop is
			// free for other work (TUI, parallel siblings, user input). Polling
			// additionally unlocks what a pure close-event wait can't express:
			//   1. hang detection — no output for STALE_TIMEOUT_MS → SIGKILL+124
			//   2. heartbeat      — re-emit "(running...)" while it thinks
			// Note: a signal-killed process reports exitCode === null (signalCode
			// is set instead), so the poll condition MUST check both fields,
			// otherwise abort/kill paths would deadlock the promise forever.
			const pollTimer = setInterval(() => {
				if (proc.exitCode !== null || proc.signalCode !== null) {
					clearInterval(pollTimer);
					resolve(proc.exitCode ?? (proc.signalCode === "SIGKILL" ? 137 : 1));
					return;
				}
				const now = Date.now();
				if (now - lastOutputTs > STALE_TIMEOUT_MS) {
					clearInterval(pollTimer);
					currentResult.errorMessage = `subagent hung: no output for ${Math.round((now - lastOutputTs) / 1000)}s, killed by poll watchdog`;
					proc.kill("SIGKILL");
					resolve(124);
					return;
				}
				if (onUpdate && now - lastHeartbeatTs >= HEARTBEAT_INTERVAL_MS) {
					lastHeartbeatTs = now;
					emitUpdate();
				}
			}, POLL_INTERVAL_MS);

			// close/error stay as a safety net only: they clear the poll timer
			// and resolve if the poller never got a chance (e.g. spawn error).
			// Note: when the child dies from a signal, `code` is null — report
			// it as failure (1) instead of the old "success" (0).
			proc.on("close", (code) => {
				clearInterval(pollTimer);
				if (buffer.trim()) processLine(buffer);
				resolve(code ?? 1);
			});

			proc.on("error", () => {
				clearInterval(pollTimer);
				resolve(1);
			});

			if (signal) {
				const killProc = () => {
					wasAborted = true;
					proc.kill("SIGTERM");
					setTimeout(() => {
						if (!proc.killed) proc.kill("SIGKILL");
					}, 5000);
				};
				if (signal.aborted) killProc();
				else signal.addEventListener("abort", killProc, { once: true });
			}
		});

		currentResult.exitCode = exitCode;
		if (wasAborted) throw new Error("Subagent was aborted");
		return currentResult;
	} finally {
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	systemPrompt: Type.Optional(Type.String({
		description: "Inline identity: system prompt defining this agent's role, constraints, output format. When set, this task runs as an ephemeral agent without needing a disk definition.",
	})),
	tools: Type.Optional(Type.Array(Type.String(), { description: "Inline identity: tool whitelist (e.g. read, grep, bash). Omit for all tools." })),
	model: Type.Optional(Type.String({ description: "Inline identity: model override, e.g. opencode go/deepseek-v4-flash" })),
	thinking: Type.Optional(Type.String({ description: "Inline identity: thinking level (off, minimal, low, medium, high, xhigh)" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	systemPrompt: Type.Optional(Type.String({
		description: "Inline identity: system prompt defining this agent's role, constraints, output format.",
	})),
	tools: Type.Optional(Type.Array(Type.String(), { description: "Inline identity: tool whitelist." })),
	model: Type.Optional(Type.String({ description: "Inline identity: model override." })),
	thinking: Type.Optional(Type.String({ description: "Inline identity: thinking level (off, minimal, low, medium, high, xhigh)" })),
});

const InlineAgent = Type.Object({
	name: Type.String({ description: "Name of this ephemeral (inline) agent identity" }),
	description: Type.Optional(Type.String({ description: "Short description of the identity's role" })),
	systemPrompt: Type.String({
		description: "System prompt defining this identity: role, expertise, constraints, output format",
	}),
	tools: Type.Optional(Type.Array(Type.String(), { description: "Tool whitelist (e.g. read, grep, bash). Omit for all tools." })),
	model: Type.Optional(Type.String({ description: "Model override, e.g. opencode go/deepseek-v4-flash" })),
	thinking: Type.Optional(Type.String({ description: "Thinking level (off, minimal, low, medium, high, xhigh)" })),
});

/**
 * String enum schema（本地实现，替代 pi-ai 的 StringEnum，保证 0.67 ~ 0.84 全版本可用）
 * 与 pi-ai 的 typebox-helpers 实现一致：{ type: "string", enum: [...] }
 */
function StringEnum<T extends string[]>(
	values: readonly [...T],
	options?: { description?: string; default?: string },
) {
	return Type.Unsafe({
		type: "string",
		enum: values,
		...(options?.description && { description: options.description }),
		...(options?.default && { default: options.default }),
	});
}

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	wait: Type.Optional(Type.Number({
		description: [
			"Max seconds this call blocks before returning control to you.",
			"Default 180 (3 min). 0 = pure background, return immediately.",
			"Negative = wait forever (legacy). While running, you stay free to do",
			"other orchestration work and re-check via {check}.",
		].join(" "),
	})),
	check: Type.Optional(Type.String({
		description: [
			"Query a previously dispatched subagent by its subagentId (returned when",
			"status was running): returns current status, progress, final result and",
			"its work history (tool-call timeline). For parallel groups pass the",
			"group id. Use history:\"full\" for complete message history.",
		].join(" "),
	})),
	background: Type.Optional(Type.Boolean({
		description: "Return immediately without waiting (equivalent to wait: 0).",
	})),
	history: Type.Optional(Type.String({
		description: 'Work history detail for {check}: "timeline" (default) or "full".',
	})),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
	agents: Type.Optional(Type.Any({ description: [
			"Inline ephemeral agent definitions (free-form identities).",
			"Array of { name, systemPrompt, tools?, model? } defining one-off agents,",
			"usable in single/parallel/chain via their names.",
			"A JSON string encoding the same array is also accepted.",
			"Alternatively, embed systemPrompt/tools/model directly on each task item for one-shot identities.",
		].join(" ") })),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool<typeof SubagentParams, SubagentDetails>({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			"NON-BLOCKING BY DESIGN: a call waits at most {wait} seconds (default 180) then returns",
			"{status:\"running\", subagentId} so you stay free to do other orchestration work.",
			"Re-check later with {check: subagentId} (optionally history:\"full\") to get status, final result",
			"and the subagent's WORK HISTORY (its actual tool-call timeline, not just its final report).",
			"Use {wait: 0} or {background: true} for pure background dispatch; use {wait: -1} to block until done.",
			"When a background subagent finishes, you will get a UI notification.",
			'Default agent scope is "user" (from ~/.pi/agent/agents).',
			'To enable project-local agents in .pi/agents, set agentScope: "both" (or "project").',
			"For free-form identities, define ephemeral agents inline via the `agents` parameter",
			"(name + systemPrompt + optional tools/model) and reference them by name.",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			startCompletionWatcher();
			const agentScope: AgentScope = (params.agentScope as AgentScope | undefined) ?? "user";
			const discovery = discoverAgents(ctx.cwd, agentScope);

			// Normalize inline agent definitions: accept array or JSON string (model output quirks)
			let rawInline: Array<{
				name: string;
				description?: string;
				systemPrompt: string;
				tools?: string[];
				model?: string;
				thinking?: string;
			}> = [];
			if (typeof params.agents === "string") {
				try {
					const parsed = JSON.parse(params.agents);
					if (Array.isArray(parsed)) rawInline = parsed;
				} catch {
					rawInline = [];
				}
			} else if (Array.isArray(params.agents)) {
				rawInline = params.agents;
			}
			// Also collect identities embedded directly on task/chain items
			for (const t of params.tasks ?? []) {
				if (t.systemPrompt)
					rawInline.push({ name: t.agent, systemPrompt: t.systemPrompt, tools: t.tools, model: t.model, thinking: t.thinking });
			}
			for (const c of params.chain ?? []) {
				if (c.systemPrompt)
					rawInline.push({ name: c.agent, systemPrompt: c.systemPrompt, tools: c.tools, model: c.model, thinking: c.thinking });
			}

			const inlineAgents: AgentConfig[] = rawInline
				.filter((a) => a && typeof a === "object" && typeof a.name === "string" && typeof a.systemPrompt === "string")
				.map((a) => ({
					name: a.name,
					description: a.description ?? "(inline identity)",
					tools: a.tools,
					model: a.model,
					thinking: a.thinking,
					systemPrompt: a.systemPrompt,
					source: "inline",
					filePath: "(inline)",
				}));
			// Inline definitions override same-named on-disk agents (dispatch-time customization)
			const agents = [...discovery.agents.filter((a) => !inlineAgents.some((i) => i.name === a.name)), ...inlineAgents];
			const confirmProjectAgents = params.confirmProjectAgents ?? true;

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const hasCheck = Boolean(params.check);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle) + Number(hasCheck);

			const makeDetails =
				(mode: "single" | "parallel" | "chain") =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					results,
				});

			if (modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single")([]),
				};
			}

			if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
				const requestedAgentNames = new Set<string>();
				if (params.chain) for (const step of params.chain) requestedAgentNames.add(step.agent);
				if (params.tasks) for (const t of params.tasks) requestedAgentNames.add(t.agent);
				if (params.agent) requestedAgentNames.add(params.agent);

				const projectAgentsRequested = Array.from(requestedAgentNames)
					.map((name) => agents.find((a) => a.name === name))
					.filter((a): a is AgentConfig => a?.source === "project");

				if (projectAgentsRequested.length > 0) {
					const names = projectAgentsRequested.map((a) => a.name).join(", ");
					const dir = discovery.projectAgentsDir ?? "(unknown)";
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok)
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
				}
			}

			// ── CHECK: query a background subagent's status + work history ──────
			if (params.check) {
				const id = params.check;
				const st = await readStatus(id);
				if (!st) {
					return {
						content: [
							{
								type: "text",
								text: `No such subagent: "${id}". List ~/.pi/subagents/ for valid ids.`,
							},
						],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				const detail = params.history === "full" ? "full" : "timeline";
				const work = readWorkHistory(id, detail);
				const running = st.status === "running";
				const finalText = work.fullMessages.length ? getFinalOutput(work.fullMessages) : "";
				const head =
					`${running ? "⏳" : st.status === "done" ? "✅" : "✗"} 子代理 ${st.agent} (${st.mode ?? "?"}) [${id}] ` +
					`状态: ${st.status}${st.exitCode !== null && st.exitCode !== undefined ? ` (exit ${st.exitCode})` : ""}` +
					` 已运行 ${elapsedSince(st.startedAt)}` +
					(st.errorMessage ? `\n错误: ${st.errorMessage}` : "");
				const text = `${head}\n\n── 工作历史 (翻越子代理实际操作记录) ──\n${formatTimeline(work.timeline)}\n\n── 最终输出 ──\n${finalText || (running ? "(尚未完成)" : "(无文本输出)")}`;
				return {
					content: [{ type: "text", text }],
					details: makeDetails(st.mode === "parallel" ? "parallel" : st.mode === "chain" ? "chain" : "single")([]),
					isError: !running && st.status !== "done",
				};
			}

			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runSingleAgent(
						ctx.cwd,
						agents,
						step.agent,
						taskWithContext,
						step.cwd,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
					);
					results.push(result);

					const isError =
						result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
					if (isError) {
						const errorMsg =
							result.errorMessage || result.stderr || getFinalOutput(result.messages) || "(no output)";
						return {
							content: [{ type: "text", text: `Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}` }],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				return {
					content: [{ type: "text", text: getFinalOutput(results[results.length - 1].messages) || "(no output)" }],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				if (params.tasks.length > MAX_PARALLEL_TASKS)
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
							},
						],
						details: makeDetails("parallel")([]),
					};

				const groupId = newSubagentId("parallel", "grp");
				const ids: string[] = [];

				// 1. Spawn every task as a detached background subagent.
				for (let i = 0; i < params.tasks.length; i++) {
					const t = params.tasks[i];
					const agent = agents.find((a) => a.name === t.agent);
					if (!agent) {
						return {
							content: [{ type: "text", text: `Unknown agent: "${t.agent}".` }],
							details: makeDetails("parallel")([]),
							isError: true,
						};
					}
					const id = newSubagentId("parallel", `t${i}`);
					ids.push(id);
					const built = buildSubagentArgs(agent, t.task, subagentDir(id));
					const invocation = getPiInvocation(built.args);
					spawnBackgroundSubagent({
						id,
						command: invocation.command,
						args: invocation.args,
						cwd: t.cwd ?? ctx.cwd,
						task: t.task,
						agent: agent.name,
						mode: "parallel",
						step: i + 1,
					});
					const ui = {
						notify: (m: string, ty?: "info" | "warning" | "error") => ctx.ui.notify(m, ty),
						setStatus: (k: string, tx: string | undefined) => ctx.ui.setStatus(k, tx),
					};
					backgroundAgents.set(id, { id, agent: agent.name, mode: "parallel", dir: subagentDir(id), notified: false, ui });
				}
				ctx.ui.setStatus(`subagent-${groupId}`, `parallel: ${params.tasks.length} 个子代理运行中`);

				// 2. Wait up to waitMs (or until the whole group settles).
				const waitMs = params.background ? 0 : computeWaitMs(params.wait);
				const deadline = Date.now() + waitMs;
				let sts: Record<string, any>[] = [];
				while (true) {
					sts = ids.map((id) => readStatusSync(id)).filter((s): s is Record<string, any> => Boolean(s));
					const done = sts.filter((s) => s.status !== "running").length;
					onUpdate?.({
						content: [{ type: "text", text: `Parallel: ${done}/${ids.length} done, ${ids.length - done} running...` }],
						details: makeDetails("parallel")([]),
					});
					ctx.ui.setStatus(`subagent-${groupId}`, `⏳ ${done}/${ids.length} 完成`);
					if (done === ids.length || Date.now() >= deadline) break;
					await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
				}

				const stillRunning = sts.filter((s) => s.status === "running");
				if (stillRunning.length > 0) {
					const lines = ids.map((id) => {
						const s = readStatusSync(id);
						const w = readWorkHistory(id, "timeline");
						const statusTxt = s
							? s.status === "running"
								? `⏳ 运行中 ${elapsedSince(s.startedAt)}`
								: `${s.status} (exit ${s.exitCode ?? "?"})`
							: "未知";
						const tl = formatTimeline(w.timeline).split("\n").slice(0, 4).join("\n  ");
						return `[${s?.agent ?? id}] ${statusTxt}\n  ${tl}`;
					});
					return {
						content: [
							{
								type: "text",
								text: `⏳ Parallel 组仍 ${stillRunning.length}/${ids.length} 未完成（组 id: ${groupId}，成员: ${ids.join(", ")}）\n\n${lines.join("\n\n")}\n\n你可以先去处理其他统筹工作，稍后用 subagent({check: "<成员id>"}) 逐查状态与工作历史。`,
							},
						],
						details: makeDetails("parallel")([]),
					};
				}

				// 3. All settled.
				ctx.ui.setStatus(`subagent-${groupId}`, undefined);
				const successCount = sts.filter((s) => s.status === "done").length;
				const summaries = ids.map((id) => {
					const s = readStatusSync(id);
					const w = readWorkHistory(id, "full");
					const output = getFinalOutput(w.fullMessages);
					const preview = output.slice(0, 100) + (output.length > 100 ? "..." : "");
					return `[${s?.agent}] ${s?.status === "done" ? "completed" : `failed (exit ${s?.exitCode ?? "?"})`}: ${preview || "(no output)"}`;
				});
				const detailResults: SingleResult[] = ids.map((id) => {
					const s = readStatusSync(id);
					const w = readWorkHistory(id, "full");
					return {
						agent: s?.agent ?? "?",
						agentSource: "background",
						task: s?.task ?? "",
						exitCode: s?.exitCode ?? 1,
						messages: w.fullMessages,
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
						step: s?.step,
					};
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${ids.length} succeeded\n\n${summaries.join("\n\n")}`,
						},
					],
					details: makeDetails("parallel")(detailResults),
				};
			}

			if (params.agent && params.task) {
				const agent = agents.find((a) => a.name === params.agent);
				if (!agent) {
					const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
					return {
						content: [
							{ type: "text", text: `Unknown agent: "${params.agent}". Available agents: ${available}.` },
						],
						details: makeDetails("single")([]),
						isError: true,
					};
				}

				const id = newSubagentId("single");
				const built = buildSubagentArgs(agent, params.task, subagentDir(id));
				const invocation = getPiInvocation(built.args);
				spawnBackgroundSubagent({
					id,
					command: invocation.command,
					args: invocation.args,
					cwd: params.cwd ?? ctx.cwd,
					task: params.task,
					agent: agent.name,
					mode: "single",
				});

				// Register for completion notification (UI notify + footer status)
				const ui = {
					notify: (m: string, t?: "info" | "warning" | "error") => ctx.ui.notify(m, t),
					setStatus: (k: string, t: string | undefined) => ctx.ui.setStatus(k, t),
				};
				backgroundAgents.set(id, { id, agent: agent.name, mode: "single", dir: subagentDir(id), notified: false, ui });
				ctx.ui.setStatus(`subagent-${id}`, `子代理 ${agent.name} 运行中`);

				const waitMs = params.background ? 0 : computeWaitMs(params.wait);
				const st = await waitForSubagent(id, waitMs, (cur) => {
					onUpdate?.({
						content: [{ type: "text", text: `⏳ 子代理 ${agent.name} 运行中… (${elapsedSince(cur.startedAt)})` }],
					details: makeDetails("single")([]),
				});
				ctx.ui.setStatus(`subagent-${id}`, `⏳ ${agent.name}: ${elapsedSince(cur.startedAt)}`);
			});

				if (st.status === "running") {
					const work = readWorkHistory(id, "timeline");
					return {
						content: [
							{
								type: "text",
								text: `⏳ 子代理 ${agent.name} 仍在运行 [subagentId: ${id}]（已等待 ${elapsedSince(st.startedAt)}）。\n当前工作历史:\n${formatTimeline(work.timeline)}\n\n你可以先去处理其他统筹工作，稍后用 subagent({check: "${id}"}) 查询状态、结果与完整工作历史。`,
							},
						],
						details: makeDetails("single")([]),
					};
				}

				// done / failed / killed
				ctx.ui.setStatus(`subagent-${id}`, undefined);
				const work = readWorkHistory(id, "full");
				const finalText = getFinalOutput(work.fullMessages) || "(no output)";
				const isError = st.status !== "done";
				const text = `${isError ? "✗" : "✅"} 子代理 ${agent.name} ${st.status} (exit ${st.exitCode ?? "?"})${st.errorMessage ? ` — ${st.errorMessage}` : ""}\n\n── 工作历史 ──\n${formatTimeline(work.timeline)}\n\n── 最终输出 ──\n${finalText}`;
				return {
					content: [{ type: "text", text }],
					details: makeDetails("single")([]),
					isError,
				};
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = (args.agentScope as AgentScope | undefined) ?? "user";
			if (args.check) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `check ${args.check}`) +
					theme.fg("muted", ` [${scope}]`);
				if (args.history) text += theme.fg("dim", ` history:${args.history}`);
				return new Text(text, 0, 0);
			}
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = r.exitCode !== 0 || r.stopReason === "error" || r.stopReason === "aborted";
				const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]) => {
				const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
				for (const r of results) {
					total.input += r.usage.input;
					total.output += r.usage.output;
					total.cacheRead += r.usage.cacheRead;
					total.cacheWrite += r.usage.cacheWrite;
					total.cost += r.usage.cost;
					total.turns += r.usage.turns;
				}
				return total;
			};

			if (details.mode === "chain") {
				const successCount = details.results.filter((r) => r.exitCode === 0).length;
				const icon = successCount === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((r) => r.exitCode === -1).length;
				const successCount = details.results.filter((r) => r.exitCode === 0).length;
				const failCount = details.results.filter((r) => r.exitCode > 0).length;
				const isRunning = running > 0;
				const icon = isRunning
					? theme.fg("warning", "⏳")
					: failCount > 0
						? theme.fg("warning", "◐")
						: theme.fg("success", "✓");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage, r.model);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon =
						r.exitCode === -1
							? theme.fg("warning", "⏳")
							: r.exitCode === 0
								? theme.fg("success", "✓")
								: theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0)
						text += `\n${theme.fg("muted", r.exitCode === -1 ? "(running...)" : "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});
}
