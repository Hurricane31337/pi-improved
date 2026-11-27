/**
 * Sub-agents and the team room.
 *
 * A session that starts sub-agents is the team's lead ("lead"). Each sub-agent is its own
 * pi process with its own context window, so a lead can work through many large tasks
 * while its own context only grows by short reports. Sub-agents run in parallel (capped),
 * and every member can talk to every other through the room (room.ts): post information
 * asynchronously, ask and wait for the answer, or wait for the next instruction.
 *
 * A sub-agent is started with exactly the lead's own command line - the same pi bundle,
 * the same --extension list (so pi-safeguards' sandbox and policy, the MCP servers, and
 * this extension apply unchanged), --host, --kuerzel - plus its own saved session, the
 * team flags and a task. It always runs unattended: it has no dialog of its own, so an
 * "ask" is refused and logged (pi-safeguards' --unattended) instead of hanging. Sub-agents
 * cannot start sub-agents themselves.
 *
 * Inside an autopilot run the team lives in <run-dir>/team, so it is part of the run's
 * record and its cost counts against the run's budget; otherwise in the temp directory.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runContext } from "../run-context.ts";
import { EVERYONE, formatMessage, MEMBER_NAME, Room, type TeamMessage, waitForMessage } from "./room.ts";

export const TEAM_DIR_FLAG = "team-dir";
export const TEAM_NAME_FLAG = "team-name";
export const LEAD = "lead";

export const LEAD_TOOLS = ["subagent_start", "subagent_wait", "subagent_status", "subagent_stop"] as const;
export const MEMBER_TOOLS = ["team_post", "team_ask", "team_reply", "team_wait"] as const;
/** Set in a sub-agent's environment (its name), so other extensions can tell a team member apart. */
export const TEAM_MEMBER_ENV = "PI_TEAM_MEMBER";

export const DEFAULT_MAX_PARALLEL = 4;
const DEFAULT_WAIT_SECONDS = 600;
const MAX_WAIT_SECONDS = 3600;
const REPORT_LIMIT = 4000;
const INBOX_POLL_MS = 1000;
/** How long a sub-agent process may linger after its agent_end before it is killed. */
const LINGER_MS = 5000;

export type ChildStatus = "running" | "done" | "failed" | "stopped";

/** What the lead knows about one sub-agent; <team-dir>/agents/<name>.json, written by the lead only. */
export interface ChildInfo {
	name: string;
	task: string;
	readOnly: boolean;
	status: ChildStatus;
	pid?: number;
	startedAt: string;
	endedAt?: string;
	turns: number;
	costUsd: number;
	lastTool?: string;
	final?: string;
	error?: string;
}

/** Sum of the sub-agents' cost in a team directory (for the autopilot's budget). */
export function teamCost(teamDir: string): number {
	let total = 0;
	try {
		for (const name of readdirSync(join(teamDir, "agents"))) {
			if (!name.endsWith(".json")) continue;
			try {
				total += (JSON.parse(readFileSync(join(teamDir, "agents", name), "utf8")) as ChildInfo).costUsd ?? 0;
			} catch {
				// skip a file mid-write
			}
		}
	} catch {
		// no sub-agents yet
	}
	return total;
}

/** Flags of the lead's own command line a sub-agent must have too (value flags, then switches). */
const INHERITED_VALUE_FLAGS = new Set(["--extension", "-e", "--host", "--kuerzel", "--unattended"]);
const INHERITED_SWITCHES = new Set(["--approve", "--no-approve"]);

/** The lead's own extensions and context flags, from its argv. Pure, for tests. */
export function inheritedArgs(argv: readonly string[]): string[] {
	const result: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (INHERITED_VALUE_FLAGS.has(arg) && i + 1 < argv.length) {
			result.push(arg, argv[++i]);
		} else if (INHERITED_SWITCHES.has(arg)) {
			result.push(arg);
		}
	}
	return result;
}

/** The command line of one sub-agent. Pure, for tests. */
export function childArgs(options: {
	parentArgv: readonly string[];
	teamDir: string;
	name: string;
	promptFile: string;
	model?: { provider: string; id: string };
	thinking?: string;
	readOnly: boolean;
	/** pi-safeguards is loaded (it registers --unattended); without it the flag would be rejected. */
	safeguards: boolean;
}): string[] {
	const inherited = inheritedArgs(options.parentArgv.slice(2));
	const args = [options.parentArgv[1], ...inherited];
	// A sub-agent has no dialog of its own: unattended, logging into the team when the lead is not.
	if (options.safeguards && !inherited.includes("--unattended"))
		args.push("--unattended", join(options.teamDir, "denied.jsonl"));
	args.push(
		"--mode",
		"json",
		"-p",
		"--session-dir",
		join(options.teamDir, "sessions"),
		"--session-id",
		options.name,
		`--${TEAM_DIR_FLAG}`,
		options.teamDir,
		`--${TEAM_NAME_FLAG}`,
		options.name,
		"--append-system-prompt",
		options.promptFile,
	);
	if (options.model) args.push("--provider", options.model.provider, "--model", options.model.id);
	if (options.thinking) args.push("--thinking", options.thinking);
	if (options.readOnly) args.push("--exclude-tools", "write,edit");
	// No prompt argument: the task arrives on stdin (spawnMember), which pi makes the first
	// user message - so the sub-agent's transcript starts with the task itself, and a long
	// task never meets the Windows command-line limit.
	return args;
}

/** The sub-agent's first message: its task, as the lead wrote it. */
export function memberTask(task: string): string {
	return task.trim();
}

/** The sub-agent's system prompt addition: who it is, who else works, how to cooperate (the task is its first message). */
export function memberPrompt(
	name: string,
	_task: string,
	others: Array<{ name: string; task: string }>,
	options: { leadBuilds?: boolean } = {},
): string {
	const team =
		others.length > 0
			? others.map((o) => `- ${o.name}: ${o.task.split("\n")[0].slice(0, 160)}`).join("\n")
			: "- (noch keine weiteren)";
	return [
		`Du bist der Sub-Agent "${name}" in einem Team. Leitung: "${LEAD}".`,
		"Deine Aufgabe ist die erste Nachricht, die du bekommst - sie kommt von der Leitung.",
		"",
		"Weitere Team-Mitglieder und ihre Aufgaben:",
		team,
		"",
		"Zusammenarbeit:",
		"- Arbeite nur an deiner Aufgabe. Andere arbeiten gleichzeitig im selben Projekt.",
		'- Bevor du Dateien änderst, die auch andere betreffen könnten, kündige es mit team_post (to "*") an und achte auf Einwände.',
		`- Bei Unklarheiten frage mit team_ask nach (meist "${LEAD}") - die Antwort kommt zu dir zurück.`,
		'- Nachrichten anderer erscheinen von selbst in deinem Kontext; eine Frage an dich ("wartet auf Antwort") beantwortest du mit team_reply.',
		`- Sollst du nach getaner Arbeit auf weitere Anweisungen warten, nutze team_wait.`,
		...(options.leadBuilds
			? [
					`- Bauen (vs_build) kann nur die Leitung - immer nur ein Build zur Zeit. Brauchst du einen Build, frage "${LEAD}" mit team_ask; die Antwort enthält das Ergebnis.`,
				]
			: []),
		"- Du bist unbeaufsichtigt: Aktionen, die eine Freigabe bräuchten, werden abgelehnt. Suche einen anderen Weg.",
		"- Deine letzte Antwort ist dein Abschlussbericht an die Leitung: was erledigt ist, welche Dateien geändert wurden, was offen ist. Kurz und konkret.",
	].join("\n");
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

function killTree(pid: number): void {
	try {
		if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
		else process.kill(pid, "SIGTERM");
	} catch {
		// already gone
	}
}

interface Running {
	info: ChildInfo;
	process: ChildProcess;
	stderrTail: string[];
}

export function registerTeam(pi: ExtensionAPI, argv: readonly string[] = process.argv): void {
	pi.registerFlag(TEAM_DIR_FLAG, { description: "Team directory of a sub-agent (set by its lead)", type: "string" });
	pi.registerFlag(TEAM_NAME_FLAG, {
		description: "This sub-agent's name in its team (set by its lead)",
		type: "string",
	});

	let me = LEAD;
	let teamDir: string | undefined;
	let room: Room | undefined;
	let isMember = false;
	let maxParallel = DEFAULT_MAX_PARALLEL;
	let ctxRef: ExtensionContext | undefined;
	let waiting = 0;
	let inbox: ReturnType<typeof setInterval> | undefined;
	const children = new Map<string, Running>();
	const reported = new Set<string>();

	const flag = (name: string) => {
		const value = typeof pi.getFlag === "function" ? pi.getFlag(name) : undefined;
		return typeof value === "string" && value.trim() ? value.trim() : undefined;
	};

	/** The team directory, created on first use: in the autopilot run, else in the temp dir. */
	const ensureTeam = (): Room => {
		if (room) return room;
		const autopilot = runContext.dir ?? flag("autopilot");
		teamDir = autopilot
			? join(autopilot, "team")
			: join(tmpdir(), "pi-team", `${process.pid}-${randomBytes(4).toString("hex")}`);
		mkdirSync(join(teamDir, "agents"), { recursive: true });
		room = new Room(teamDir, me);
		startInbox();
		return room;
	};

	const saveChild = (info: ChildInfo) => {
		if (!teamDir) return;
		const file = join(teamDir, "agents", `${info.name}.json`);
		try {
			writeFileSync(`${file}.tmp`, JSON.stringify(info, null, "\t"), "utf8");
			renameSync(`${file}.tmp`, file);
		} catch {
			// next update writes again
		}
	};

	/**
	 * Messages for me while nobody waits for them in a tool: into the context before the next
	 * model call (steer) when busy, or at the next prompt when idle.
	 */
	const startInbox = () => {
		if (inbox || !room) return;
		inbox = setInterval(() => {
			if (!room || waiting > 0) return;
			for (const message of room.takeNew()) {
				const idle = ctxRef?.isIdle?.() ?? false;
				pi.sendMessage(
					{ customType: "team-message", content: formatMessage(message), display: true },
					{ deliverAs: idle ? "nextTurn" : "steer" },
				);
			}
		}, INBOX_POLL_MS);
		inbox.unref?.();
	};

	/** Runs `work` as a waiting tool: the inbox leaves my messages to it meanwhile. */
	const asWaiter = async <T>(work: () => Promise<T>): Promise<T> => {
		waiting++;
		try {
			return await work();
		} finally {
			waiting--;
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		const dir = flag(TEAM_DIR_FLAG);
		const name = flag(TEAM_NAME_FLAG);
		if (dir && name) {
			isMember = true;
			me = name;
			teamDir = dir;
			room = new Room(dir, me);
			startInbox();
		}
		// --max-subagents, or an autopilot run's maxParallel.
		let parallel = Number(flag("max-subagents"));
		const autopilot = flag("autopilot");
		if (!(parallel > 0) && autopilot) {
			try {
				parallel = Number(
					(JSON.parse(readFileSync(join(autopilot, "run.json"), "utf8")) as { maxParallel?: number }).maxParallel,
				);
			} catch {
				parallel = 0;
			}
		}
		if (parallel > 0) maxParallel = Math.floor(parallel);
		// The tools join whatever tool set this session has (an empty one stays empty).
		// pi activates extension tools by default, so a sub-agent must also lose the lead's:
		// sub-agents do not start sub-agents.
		const active = pi.getActiveTools();
		if (active.length === 0) return;
		const wanted = isMember ? [...MEMBER_TOOLS] : [...LEAD_TOOLS, ...MEMBER_TOOLS];
		const unwanted = new Set<string>(isMember ? LEAD_TOOLS : []);
		pi.setActiveTools([...new Set([...active, ...wanted])].filter((name) => !unwanted.has(name)));
	});

	pi.registerFlag("max-subagents", {
		description: `How many sub-agents may run at once (default ${DEFAULT_MAX_PARALLEL})`,
		type: "string",
	});

	pi.on("session_shutdown", async () => {
		if (inbox) clearInterval(inbox);
		for (const child of children.values()) {
			if (child.info.status !== "running") continue;
			child.info.status = "stopped";
			child.info.endedAt = new Date().toISOString();
			child.info.error = "The lead's session ended.";
			saveChild(child.info);
			if (child.process.pid) killTree(child.process.pid);
		}
	});

	// --- Lead: sub-agents ---------------------------------------------------------------

	pi.registerTool({
		name: "subagent_start",
		label: "Sub-Agent starten",
		description:
			"Start a sub-agent in the background: its own pi with its own context window, the same tools, sandbox and MCP " +
			"servers as you, working on one self-contained task. Returns at once; collect results with subagent_wait. " +
			"Use it to keep your own context small on long or many tasks: delegate each large task, keep only the reports. " +
			"Several can run in parallel - give parallel writers disjoint files, or let them coordinate through the team " +
			"tools. readOnly sub-agents cannot write or edit files (for research and review). Sub-agents cannot run vs_build " +
			"(one build at a time): they ask you with team_ask, and you build and answer with team_reply.",
		parameters: Type.Object({
			name: Type.String({ description: "Short unique name, letters/digits/-/_ (e.g. refactor-orders)" }),
			task: Type.String({
				description: "Complete, self-contained instructions: the sub-agent knows nothing of your conversation.",
			}),
			readOnly: Type.Optional(Type.Boolean({ description: "No write/edit tools (research, review)" })),
		}),
		execute: async (_id, params, _signal, _onUpdate, ctx) => {
			if (isMember) return text("Sub-Agenten können keine weiteren Sub-Agenten starten.");
			const name = params.name.trim();
			if (!MEMBER_NAME.test(name) || name === LEAD) return text(`Ungültiger Name "${name}".`);
			if (children.has(name)) return text(`Es gibt schon einen Sub-Agenten "${name}".`);
			const running = [...children.values()].filter((c) => c.info.status === "running").length;
			if (running >= maxParallel) {
				return text(
					`Schon ${running} Sub-Agenten laufen (Maximum ${maxParallel}). Warte mit subagent_wait, bis einer fertig ist.`,
				);
			}
			ensureTeam();
			const dir = teamDir as string;
			const others = [...children.values()]
				.filter((c) => c.info.status === "running")
				.map((c) => ({ name: c.info.name, task: c.info.task }));
			const promptFile = join(dir, "agents", `${name}.prompt.md`);
			const leadBuilds = pi.getActiveTools().includes("vs_build");
			writeFileSync(promptFile, memberPrompt(name, params.task, others, { leadBuilds }), "utf8");
			const model = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
			const args = childArgs({
				parentArgv: argv,
				teamDir: dir,
				name,
				promptFile,
				model,
				thinking: typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined,
				readOnly: params.readOnly === true,
				safeguards: typeof pi.getCommands === "function" && pi.getCommands().some((c) => c.name === "safeguards"),
			});

			const info: ChildInfo = {
				name,
				task: params.task,
				readOnly: params.readOnly === true,
				status: "running",
				startedAt: new Date().toISOString(),
				turns: 0,
				costUsd: 0,
			};
			const child = spawn(process.execPath, args, {
				cwd: ctx.cwd,
				// PI_TEAM_MEMBER marks a sub-agent for other extensions: pi-vs_integration gives it
				// no vs_build (one build at a time, through the lead).
				env: { ...process.env, [TEAM_MEMBER_ENV]: name },
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});
			// The task as the first user message (see childArgs); closing stdin ends it.
			child.stdin?.on("error", () => {}); // a child that died at once: its exit says why
			child.stdin?.end(memberTask(params.task), "utf8");
			info.pid = child.pid;
			const entry: Running = { info, process: child, stderrTail: [] };
			children.set(name, entry);
			saveChild(info);

			if (child.stdout)
				createInterface({ input: child.stdout }).on("line", (line) => {
					let event: Record<string, unknown>;
					try {
						event = JSON.parse(line) as Record<string, unknown>;
					} catch {
						return;
					}
					if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
						info.lastTool = event.toolName;
						saveChild(info);
					}
					// The work is over at agent_end, not at the process exit: something the process
					// still holds open (an MCP server connection, a child of a tool) can keep it alive
					// long after, and subagent_wait would wait for that up to its timeout.
					// An agent_end after a failed answer may still be followed by pi's own retry;
					// that case is left to the exit code.
					const ended = Array.isArray(event.messages)
						? (event.messages as Array<{ role?: string; stopReason?: string }>)
						: [];
					const last = [...ended].reverse().find((m) => m.role === "assistant");
					const failed = last?.stopReason === "error" || last?.stopReason === "aborted";
					if (event.type === "agent_end" && info.status === "running" && !failed) {
						info.status = "done";
						info.endedAt = new Date().toISOString();
						saveChild(info);
						const lingering = setTimeout(() => {
							if (child.exitCode === null && child.pid) killTree(child.pid);
						}, LINGER_MS);
						lingering.unref?.();
					}
					const message = event.message as
						| { role?: string; content?: unknown; usage?: { cost?: { total?: number } } }
						| undefined;
					if (event.type === "message_end" && message?.role === "assistant") {
						info.turns++;
						info.costUsd += message.usage?.cost?.total ?? 0;
						const said = Array.isArray(message.content)
							? (message.content as Array<{ type?: string; text?: string }>)
									.filter((c) => c.type === "text")
									.map((c) => c.text ?? "")
									.join("")
							: "";
						if (said.trim()) info.final = said.trim();
						saveChild(info);
					}
				});
			if (child.stderr)
				createInterface({ input: child.stderr }).on("line", (line) => {
					entry.stderrTail.push(line);
					if (entry.stderrTail.length > 20) entry.stderrTail.shift();
				});
			child.on("exit", (code) => {
				if (info.status === "running") {
					info.status = code === 0 ? "done" : "failed";
					if (code !== 0) info.error = `exit code ${code}: ${entry.stderrTail.slice(-5).join(" | ")}`;
				}
				info.endedAt = new Date().toISOString();
				saveChild(info);
			});
			child.on("error", (error) => {
				info.status = "failed";
				info.error = error.message;
				info.endedAt = new Date().toISOString();
				saveChild(info);
			});
			return text(
				`Sub-Agent "${name}" gestartet${info.readOnly ? " (nur lesend)" : ""}. Ergebnis mit subagent_wait abholen.`,
			);
		},
	});

	const report = (info: ChildInfo) => {
		const final = info.final ?? "(kein Bericht)";
		const body = final.length > REPORT_LIMIT ? `${final.slice(0, REPORT_LIMIT)}\n… (gekürzt)` : final;
		const status = { running: "läuft", done: "fertig", failed: "FEHLGESCHLAGEN", stopped: "gestoppt" }[info.status];
		return `## ${info.name}: ${status} (${info.turns} Schritte, $${info.costUsd.toFixed(2)})${info.error ? `\nFehler: ${info.error}` : ""}\n${body}`;
	};

	pi.registerTool({
		name: "subagent_wait",
		label: "Auf Sub-Agenten warten",
		description:
			"Wait until a sub-agent finishes (or one of the named ones), or a team member writes to you, or the timeout " +
			"passes. Returns the finished sub-agents' final reports and any messages for you - answer questions with team_reply.",
		parameters: Type.Object({
			names: Type.Optional(
				Type.Array(Type.String(), { description: "Only these sub-agents (default: all running)" }),
			),
			timeoutSeconds: Type.Optional(
				Type.Number({ description: `Default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}` }),
			),
		}),
		execute: async (_id, params, signal) =>
			asWaiter(async () => {
				const timeout = Math.min(params.timeoutSeconds ?? DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS) * 1000;
				const deadline = Date.now() + timeout;
				const wanted = (info: ChildInfo) => !params.names || params.names.includes(info.name);
				for (;;) {
					const finished = [...children.values()]
						.map((c) => c.info)
						.filter((info) => wanted(info) && info.status !== "running" && !reported.has(info.name));
					const messages = room ? room.takeNew() : [];
					if (finished.length > 0 || messages.length > 0) {
						for (const info of finished) reported.add(info.name);
						const stillRunning = [...children.values()]
							.filter((c) => c.info.status === "running")
							.map((c) => c.info.name);
						return text(
							[
								...finished.map(report),
								...messages.map(formatMessage),
								stillRunning.length > 0
									? `Laufen noch: ${stillRunning.join(", ")}`
									: "Keine Sub-Agenten laufen mehr.",
							].join("\n\n"),
						);
					}
					if (![...children.values()].some((c) => wanted(c.info) && c.info.status === "running")) {
						return text("Keine passenden Sub-Agenten laufen, und es gibt nichts Neues.");
					}
					if (signal?.aborted || Date.now() >= deadline) {
						return text(
							`Timeout. Laufen noch: ${[...children.values()]
								.filter((c) => c.info.status === "running")
								.map((c) => c.info.name)
								.join(", ")}`,
						);
					}
					await new Promise((resolve) => setTimeout(resolve, 500));
				}
			}),
	});

	pi.registerTool({
		name: "subagent_status",
		label: "Sub-Agenten-Status",
		description: "List your sub-agents: status, steps, cost, last tool, and how long they have been working.",
		parameters: Type.Object({}),
		execute: async () => {
			if (children.size === 0) return text("Keine Sub-Agenten.");
			const now = Date.now();
			return text(
				[...children.values()]
					.map(({ info }) => {
						const minutes = Math.round(
							((info.endedAt ? Date.parse(info.endedAt) : now) - Date.parse(info.startedAt)) / 60_000,
						);
						return `${info.name}: ${info.status}, ${info.turns} Schritte, $${info.costUsd.toFixed(2)}, ${minutes} min${info.lastTool ? `, zuletzt ${info.lastTool}` : ""}`;
					})
					.join("\n"),
			);
		},
	});

	pi.registerTool({
		name: "subagent_stop",
		label: "Sub-Agent stoppen",
		description: "Stop a running sub-agent.",
		parameters: Type.Object({ name: Type.String() }),
		execute: async (_id, params) => {
			const child = children.get(params.name);
			if (!child || child.info.status !== "running") return text(`"${params.name}" läuft nicht.`);
			child.info.status = "stopped";
			child.info.endedAt = new Date().toISOString();
			saveChild(child.info);
			if (child.process.pid) killTree(child.process.pid);
			return text(`"${params.name}" gestoppt.`);
		},
	});

	pi.registerCommand("subagents", {
		description: "Show this session's sub-agents and the latest team messages",
		handler: async (_args, ctx) => {
			if (children.size === 0 && !room) {
				ctx.ui.notify("Keine Sub-Agenten in dieser Sitzung.", "info");
				return;
			}
			const now = Date.now();
			const lines = [...children.values()].map(({ info }) => {
				const minutes = Math.round(
					((info.endedAt ? Date.parse(info.endedAt) : now) - Date.parse(info.startedAt)) / 60_000,
				);
				return `${info.name.padEnd(16)} ${info.status.padEnd(8)} ${String(info.turns).padStart(3)} Schritte  $${info.costUsd.toFixed(2)}  ${minutes} min${info.lastTool ? `  zuletzt ${info.lastTool}` : ""}`;
			});
			const recent = room ? room.all().slice(-8) : [];
			if (recent.length > 0) {
				lines.push("", "Letzte Team-Nachrichten:");
				for (const m of recent) lines.push(`  ${m.from} -> ${m.to}: ${m.text.split("\n")[0].slice(0, 100)}`);
			}
			if (teamDir) lines.push("", `Team-Verzeichnis: ${teamDir}`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// --- Everyone: the room -------------------------------------------------------------------

	const needRoom = (): Room | string => {
		if (room) return room;
		if (isMember) return "Kein Team-Verzeichnis.";
		return ensureTeam();
	};

	pi.registerTool({
		name: "team_post",
		label: "Team-Nachricht",
		description:
			`Tell one team member (or "*" everyone) something, without waiting: what you changed, a finding, a warning. ` +
			`The lead is "${LEAD}".`,
		parameters: Type.Object({
			to: Type.Optional(Type.String({ description: `Member name, or "*" (default)` })),
			text: Type.String(),
		}),
		execute: async (_id, params) => {
			const target = needRoom();
			if (typeof target === "string") return text(target);
			const message = target.post(params.to?.trim() || EVERYONE, params.text);
			return text(`Gesendet (${message.id}).`);
		},
	});

	pi.registerTool({
		name: "team_ask",
		label: "Team-Frage",
		description: "Ask one team member a question and wait for the answer (or the timeout).",
		parameters: Type.Object({
			to: Type.String({ description: `Member name, e.g. "${LEAD}"` }),
			question: Type.String(),
			timeoutSeconds: Type.Optional(
				Type.Number({ description: `Default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}` }),
			),
		}),
		execute: async (_id, params, signal) =>
			asWaiter(async () => {
				const target = needRoom();
				if (typeof target === "string") return text(target);
				const asked = target.post(params.to.trim(), params.question, "ask");
				const timeout = Math.min(params.timeoutSeconds ?? DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS) * 1000;
				const answer = await waitForMessage(target, (m: TeamMessage) => m.replyTo === asked.id, timeout, signal);
				return text(
					answer
						? `Antwort von ${answer.from}:\n${answer.text}`
						: `Keine Antwort von ${params.to} innerhalb der Wartezeit.`,
				);
			}),
	});

	pi.registerTool({
		name: "team_reply",
		label: "Team-Antwort",
		description: "Answer a question someone asked you (the message id is in the question).",
		parameters: Type.Object({ messageId: Type.String(), text: Type.String() }),
		execute: async (_id, params) => {
			const target = needRoom();
			if (typeof target === "string") return text(target);
			const asked = target.all().find((m) => m.id === params.messageId);
			if (!asked) return text(`Keine Nachricht ${params.messageId}.`);
			target.post(asked.from, params.text, "reply", asked.id);
			return text(`Antwort an ${asked.from} gesendet.`);
		},
	});

	pi.registerTool({
		name: "team_wait",
		label: "Auf Team warten",
		description: "Wait for the next message for you (optionally only from one member), e.g. further instructions.",
		parameters: Type.Object({
			from: Type.Optional(Type.String()),
			timeoutSeconds: Type.Optional(
				Type.Number({ description: `Default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}` }),
			),
		}),
		execute: async (_id, params, signal) =>
			asWaiter(async () => {
				const target = needRoom();
				if (typeof target === "string") return text(target);
				const timeout = Math.min(params.timeoutSeconds ?? DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS) * 1000;
				const message = await waitForMessage(
					target,
					(m) => !params.from || m.from === params.from,
					timeout,
					signal,
				);
				return text(message ? formatMessage(message) : "Keine Nachricht innerhalb der Wartezeit.");
			}),
	});
}
