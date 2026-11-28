/**
 * Autopilot: `--autopilot <run-dir>` keeps a session working on one goal for hours,
 * without anyone typing "continue".
 *
 * The run directory is shared with whoever started the run (the Visual Studio host's
 * detached runner, or a developer by hand). One writer per file, so nothing races:
 *
 *   run.json      the run's definition, written once by its creator:
 *                 { goal, maxMinutes?, maxTurns?, maxCostUsd?, maxParallel?, keepOpen? }
 *   control.json  written by the creator at any time: { action: "run" | "pause" | "stop" }
 *   state.json    written here only: status, turns, spend, the model's last report
 *
 * How it keeps going: pi's agent_before_settle hook is "the final actionable boundary"
 * of a run - it can append an entry and request one more provider request. Each time
 * the model stops, this appends a continuation message (goal, last report, budget left)
 * and continues - unless the model reported done or blocked through the
 * autopilot_update tool, control.json asks to pause or stop, a budget is used up, or the
 * model has stopped doing anything (STALL_LIMIT runs in a row without a tool call).
 * Compaction, retries and the session file are pi's own; a crashed process is restarted
 * by the runner with the same session, and session_start then resumes the run.
 *
 * Nothing here grants permissions: what the agent may do stays with pi-safeguards
 * (an autopilot run is started with --unattended, so an "ask" is refused and logged
 * instead of waiting for a dialog nobody answers).
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runContext } from "./run-context.ts";
import { teamCost } from "./team/team.ts";

export const AUTOPILOT_FLAG = "autopilot";
export const AUTOPILOT_TOOL = "autopilot_update";

/** Runs in a row without a single tool call after which the run counts as stalled. */
export const STALL_LIMIT = 3;
/** Runs in a row ending in a provider error after which the run fails; between them it waits ERROR_BACKOFF_MS x n. */
export const ERROR_LIMIT = 3;
export const ERROR_BACKOFF_MS = 30_000;
/** How often an idle (paused, blocked, or ended but kept open) run looks for a "stop" in control.json. */
export const IDLE_POLL_MS = 2_000;

export type AutopilotStatus =
	| "starting"
	| "running"
	| "paused"
	| "blocked"
	| "done"
	| "stopped"
	| "budget"
	| "stalled"
	| "failed";

/** Statuses after which the process may exit: nothing will continue the run. */
export const FINAL_STATUSES: ReadonlySet<AutopilotStatus> = new Set(["done", "stopped", "budget", "stalled", "failed"]);

export interface AutopilotRun {
	goal: string;
	maxMinutes?: number;
	maxTurns?: number;
	maxCostUsd?: number;
	/** How many sub-agents may run at once (team.ts). */
	maxParallel?: number;
	/**
	 * Someone is watching (the IDE): a run that ends (done, budget, stalled, failed - not
	 * stopped) keeps its process and waits for a message, which carries on in the same
	 * session. Without it, a headless run exits when it ends.
	 */
	keepOpen?: boolean;
}

/** Ends after which a keepOpen run waits for the next message instead of exiting. */
export const REOPENABLE_STATUSES: ReadonlySet<AutopilotStatus> = new Set(["done", "budget", "stalled", "failed"]);

export interface AutopilotTask {
	title: string;
	status: "open" | "running" | "done" | "failed";
	/** The sub-agent working on it, if any. */
	agent?: string;
}

export interface AutopilotState {
	status: AutopilotStatus;
	reason?: string;
	/** Continuations requested so far (the kickoff is turn 0). */
	turns: number;
	idleRuns: number;
	/** Runs in a row that ended in a provider error (after pi's own retries). */
	errorRuns: number;
	costUsd: number;
	startedAt: string;
	updatedAt: string;
	/** Active working time so far; paused time is not counted. */
	activeMs: number;
	summary?: string;
	/** The model's task list, for the IDE (autopilot_update tasks). */
	tasks?: AutopilotTask[];
	next?: string;
	restarts: number;
}

function readJson<T>(path: string): T | undefined {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return undefined;
	}
}

/** Write-then-rename, so a reader (the IDE polling state.json) never sees half a file. */
function writeJsonAtomic(path: string, value: unknown): void {
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(value, null, "\t")}\n`, "utf8");
	renameSync(temp, path);
}

export function readRun(dir: string): AutopilotRun | undefined {
	const run = readJson<AutopilotRun>(join(dir, "run.json"));
	return run && typeof run.goal === "string" && run.goal.trim() ? run : undefined;
}

export function readControl(dir: string): "run" | "pause" | "stop" {
	const action = readJson<{ action?: string }>(join(dir, "control.json"))?.action;
	return action === "pause" || action === "stop" ? action : "run";
}

export function readState(dir: string): AutopilotState | undefined {
	return readJson<AutopilotState>(join(dir, "state.json"));
}

/** Total cost of the session's assistant messages, as pi recorded it. */
export function sessionCost(ctx: ExtensionContext): number {
	let total = 0;
	try {
		for (const entry of ctx.sessionManager.getEntries() as unknown as Array<Record<string, unknown>>) {
			const message = entry.message as { role?: string; usage?: { cost?: { total?: number } } } | undefined;
			if (entry.type === "message" && message?.role === "assistant") total += message.usage?.cost?.total ?? 0;
		}
	} catch {
		// No session data: no spend to report.
	}
	return total;
}

/** Why the run must stop now, or null. Pure, for tests. */
export function budgetExceeded(run: AutopilotRun, state: AutopilotState): string | null {
	if (run.maxTurns !== undefined && state.turns >= run.maxTurns) return `Turn budget used (${run.maxTurns}).`;
	if (run.maxMinutes !== undefined && state.activeMs >= run.maxMinutes * 60_000)
		return `Time budget used (${run.maxMinutes} min).`;
	if (run.maxCostUsd !== undefined && state.costUsd >= run.maxCostUsd)
		return `Cost budget used ($${run.maxCostUsd.toFixed(2)}).`;
	return null;
}

function budgetLeft(run: AutopilotRun, state: AutopilotState): string {
	const parts: string[] = [];
	if (run.maxTurns !== undefined) parts.push(`${Math.max(0, run.maxTurns - state.turns)} Fortsetzungen`);
	if (run.maxMinutes !== undefined)
		parts.push(`${Math.max(0, Math.round(run.maxMinutes - state.activeMs / 60_000))} Minuten`);
	if (run.maxCostUsd !== undefined) parts.push(`$${Math.max(0, run.maxCostUsd - state.costUsd).toFixed(2)}`);
	return parts.length > 0 ? `Verbleibendes Budget: ${parts.join(", ")}.` : "Kein Budget-Limit.";
}

export function kickoffPrompt(run: AutopilotRun): string {
	return [
		"Du arbeitest im Autopilot-Modus: unbeaufsichtigt, über viele Stunden, ohne dass jemand antwortet.",
		"",
		"Ziel:",
		run.goal.trim(),
		"",
		"Arbeitsweise:",
		"- Plane in kleinen, überprüfbaren Schritten. Prüfe Ergebnisse (bauen, testen, lesen), statt sie anzunehmen.",
		"- Große oder viele Aufgaben: Du bist die Leitung eines Teams. Zerlege das Ziel in Aufgaben, führe die Liste mit dem tasks-Feld von " +
			`${AUTOPILOT_TOOL}, und delegiere jede größere Aufgabe mit subagent_start an einen Sub-Agenten (eigener Kontext, gleiche Werkzeuge). ` +
			"Hole die Berichte mit subagent_wait ab, prüfe sie, und starte bei Bedarf einen weiteren Sub-Agenten für den Rest. So bleibt dein " +
			"eigener Kontext klein, auch über viele Stunden.",
		"- Sub-Agenten können parallel arbeiten (Recherche immer, Änderungen an getrennten Dateien). Sie sprechen sich über team_post/team_ask ab; " +
			"beantworte ihre Fragen mit team_reply.",
		`- Melde deinen Stand regelmäßig mit dem Werkzeug ${AUTOPILOT_TOOL} (status "working", eine kurze Zusammenfassung und den nächsten Schritt).`,
		`- Ist das Ziel vollständig erreicht und geprüft, melde ${AUTOPILOT_TOOL} mit status "done" und der Aufgabenliste im Endstand (jede Aufgabe "done", oder "failed", wenn sie nicht zu erledigen war).`,
		`- Kommst du ohne eine Entscheidung oder Freigabe eines Menschen nicht weiter, melde status "blocked" und beschreibe genau, was gebraucht wird.`,
		"- Aktionen, die eine Freigabe bräuchten, werden in diesem Modus abgelehnt und protokolliert. Suche einen anderen Weg, statt sie zu wiederholen.",
		"- Stelle keine Rückfragen im Text: niemand liest sie, bevor der Lauf weitergeht.",
		budgetLeft(run, { turns: 0, activeMs: 0, costUsd: 0 } as AutopilotState),
	].join("\n");
}

export function continuationPrompt(run: AutopilotRun, state: AutopilotState): string {
	const lines = ["Autopilot: Arbeite weiter am Ziel.", "", "Ziel:", run.goal.trim()];
	if (state.summary) lines.push("", `Dein letzter Stand: ${state.summary}`);
	if (state.next) lines.push(`Dein nächster Schritt war: ${state.next}`);
	if (state.idleRuns > 0)
		lines.push(
			"",
			`Du hast zuletzt ${state.idleRuns}× ohne Werkzeugaufruf aufgehört. Wenn das Ziel erreicht ist, melde "done"; wenn du festsitzt, "blocked".`,
		);
	lines.push("", budgetLeft(run, state));
	return lines.join("\n");
}

const updateSchema = Type.Object({
	status: Type.Union([Type.Literal("working"), Type.Literal("done"), Type.Literal("blocked")], {
		description: "working: progress report; done: the goal is reached and verified; blocked: a human is needed",
	}),
	summary: Type.String({ description: "What has been done so far, in one or two sentences." }),
	next: Type.Optional(Type.String({ description: "The next step (working), or what a human must decide (blocked)." })),
	tasks: Type.Optional(
		Type.Array(
			Type.Object({
				title: Type.String(),
				status: Type.Union([
					Type.Literal("open"),
					Type.Literal("running"),
					Type.Literal("done"),
					Type.Literal("failed"),
				]),
				agent: Type.Optional(Type.String({ description: "Sub-agent working on it" })),
			}),
			{
				description:
					"The whole task list (replaces the previous one). Keep it current when you plan, delegate and finish. " +
					"With status done, send it with every task's final status (done, or failed if it could not be done) - " +
					"left out, the list keeps its last state.",
			},
		),
	),
});

export function registerAutopilot(
	pi: ExtensionAPI,
	sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): void {
	pi.registerFlag(AUTOPILOT_FLAG, {
		description: "Work on the goal in this run directory's run.json without stopping (see pi-improved/README.md)",
		type: "string",
	});

	let dir: string | undefined;
	let run: AutopilotRun | undefined;
	let state: AutopilotState | undefined;
	let toolCallsThisRun = 0;
	/**
	 * Started with --autopilot (the IDE's runner, or by hand): this process exists for the
	 * run and exits when it is over. A run started with /autopilot start lives in someone's
	 * terminal session, which must stay open.
	 */
	let headless = false;
	let activeSince: number | undefined;

	/** An end this run comes back from when someone writes (keepOpen, headless only). */
	const reopenable = (status: AutopilotStatus) =>
		headless && run?.keepOpen === true && REOPENABLE_STATUSES.has(status);
	/** Idle, and a message (a steer/prompt over RPC) brings the run back. */
	const waitsForHuman = (status: AutopilotStatus) => status === "paused" || status === "blocked" || reopenable(status);

	const save = (patch: Partial<AutopilotState>) => {
		if (!dir || !state) return;
		state = { ...state, ...patch, updatedAt: new Date().toISOString() };
		try {
			writeJsonAtomic(join(dir, "state.json"), state);
		} catch {
			// The run goes on; the next write will try again.
		}
	};

	/**
	 * While paused or blocked nothing runs, so agent_before_settle cannot see a "stop" in
	 * control.json. Poll for it then, and end the run cleanly when it appears.
	 */
	let idleWatch: ReturnType<typeof setInterval> | undefined;
	const watchWhileIdle = (ctx: ExtensionContext) => {
		if (idleWatch || !dir) return;
		const watchedDir = dir;
		idleWatch = setInterval(() => {
			if (!state || !waitsForHuman(state.status)) {
				stopIdleWatch();
				return;
			}
			if (readControl(watchedDir) === "stop") {
				stopIdleWatch();
				save({ status: "stopped", reason: "Stopped by the user." });
				if (headless) ctx.shutdown();
			}
		}, IDLE_POLL_MS);
		idleWatch.unref?.();
	};
	const stopIdleWatch = () => {
		if (idleWatch) clearInterval(idleWatch);
		idleWatch = undefined;
	};

	/** Adds the active time since the last mark, so pauses are not billed against the time budget. */
	const markActive = (running: boolean) => {
		if (!state) return;
		const now = Date.now();
		if (activeSince !== undefined) state.activeMs += now - activeSince;
		activeSince = running ? now : undefined;
	};

	pi.registerTool({
		name: AUTOPILOT_TOOL,
		label: "Autopilot",
		description:
			"Report the autopilot run's progress. Only available in autopilot mode. Use status done when the goal is " +
			"reached and verified, blocked when a human decision or approval is needed - both end the run after this turn.",
		parameters: updateSchema,
		execute: async (
			_id,
			params,
		): Promise<{ content: { type: "text"; text: string }[]; details: { status?: string } }> => {
			if (!state) {
				return { content: [{ type: "text", text: "Kein Autopilot-Lauf aktiv." }], details: {} };
			}
			const status: AutopilotStatus = params.status === "working" ? "running" : params.status;
			save({
				status,
				summary: params.summary,
				next: params.next,
				reason: params.status === "blocked" ? params.next : undefined,
				...(params.tasks ? { tasks: params.tasks } : {}),
			});
			const text =
				params.status === "working"
					? "Stand gespeichert."
					: params.status === "done"
						? run?.keepOpen
							? "Als erledigt gemeldet. Der Lauf hält nach dieser Antwort an, bis der Entwickler wieder schreibt."
							: "Als erledigt gemeldet. Der Lauf endet nach dieser Antwort."
						: "Als blockiert gemeldet. Der Lauf wartet nach dieser Antwort auf einen Menschen.";
			return { content: [{ type: "text", text }], details: { status: params.status } };
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const value = pi.getFlag(AUTOPILOT_FLAG);
		if (typeof value !== "string" || !value.trim()) {
			// pi activates extension tools by default: outside a run the tool must go.
			const active = pi.getActiveTools();
			if (active.includes(AUTOPILOT_TOOL)) pi.setActiveTools(active.filter((name) => name !== AUTOPILOT_TOOL));
			return;
		}
		dir = value.trim();
		runContext.dir = dir;
		headless = true;
		run = readRun(dir);
		if (!run) {
			ctx.ui.notify(`Autopilot: no valid run.json in ${dir}`, "error");
			return;
		}
		mkdirSync(dir, { recursive: true });
		pi.setActiveTools([...new Set([...pi.getActiveTools(), AUTOPILOT_TOOL])]);

		const previous = readState(dir);
		const now = new Date().toISOString();
		if (previous && FINAL_STATUSES.has(previous.status)) {
			state = previous;
			ctx.shutdown();
			return;
		}
		if (readControl(dir) === "stop") {
			state = previous ?? {
				status: "stopped",
				turns: 0,
				idleRuns: 0,
				errorRuns: 0,
				costUsd: 0,
				startedAt: now,
				updatedAt: now,
				activeMs: 0,
				restarts: 0,
			};
			save({ status: "stopped", reason: "Stopped before it started." });
			ctx.shutdown();
			return;
		}

		if (!previous) {
			state = {
				status: "running",
				turns: 0,
				idleRuns: 0,
				errorRuns: 0,
				costUsd: 0,
				startedAt: now,
				updatedAt: now,
				activeMs: 0,
				restarts: 0,
			};
			save({});
			markActive(true);
			setTimeout(() => pi.sendUserMessage(kickoffPrompt(run as AutopilotRun)), 0);
			return;
		}

		// A restart (crash, or the runner resumed a paused/blocked run): same session, carry on.
		state = previous;
		if (previous.status === "paused" || previous.status === "blocked") {
			// Waits for the IDE: a steer/prompt over RPC resumes it (agent_start below).
			save({ restarts: previous.restarts + 1 });
			watchWhileIdle(ctx);
			return;
		}
		save({ status: "running", restarts: previous.restarts + 1 });
		markActive(true);
		setTimeout(
			() =>
				pi.sendUserMessage(
					`Der Autopilot-Prozess wurde neu gestartet. Prüfe kurz den aktuellen Stand und arbeite dann weiter.\n\n${continuationPrompt(run as AutopilotRun, state as AutopilotState)}`,
				),
			0,
		);
	});

	// A human (the IDE) prompting a paused or blocked run resumes it - or an ended one kept
	// open for that: the message is the next task, the counters that ended it start over.
	pi.on("agent_start", async () => {
		if (!state) return;
		toolCallsThisRun = 0;
		if (reopenable(state.status)) save({ status: "running", reason: undefined, idleRuns: 0, errorRuns: 0 });
		else if (state.status === "paused" || state.status === "blocked") save({ status: "running", reason: undefined });
		markActive(true);
	});

	pi.on("tool_execution_end", async (event) => {
		if (state && event.toolName !== AUTOPILOT_TOOL) toolCallsThisRun++;
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (!state || !run || !dir) return undefined;
		markActive(true);
		// Only a completed run says anything about the model idling; an error run made no
		// tool calls because the provider failed, and is counted separately below.
		const idleRuns = event.outcome !== "completed" ? state.idleRuns : toolCallsThisRun === 0 ? state.idleRuns + 1 : 0;
		// The run's own spend plus its sub-agents' (team.ts keeps them in <run-dir>/team).
		save({ costUsd: sessionCost(ctx) + teamCost(join(dir, "team")), idleRuns });

		const finish = (status: AutopilotStatus, reason?: string) => {
			markActive(false);
			save({ status, reason });
			if (reopenable(status)) watchWhileIdle(ctx);
			else if (FINAL_STATUSES.has(status)) {
				if (headless) ctx.shutdown();
				else ctx.ui.notify(`Autopilot beendet: ${status}${reason ? ` (${reason})` : ""}`, "info");
			} else watchWhileIdle(ctx);
			return undefined;
		};

		if (state.status === "done") return finish("done", state.reason);
		if (state.status === "blocked") return finish("blocked", state.reason);
		const control = readControl(dir);
		if (control === "stop") return finish("stopped", "Stopped by the user.");
		if (control === "pause") return finish("paused", "Paused by the user.");
		if (event.outcome === "aborted") return finish("paused", "The run was aborted.");
		const exceeded = budgetExceeded(run, state);
		if (exceeded) return finish("budget", exceeded);
		if (idleRuns >= STALL_LIMIT) return finish("stalled", `${idleRuns} runs in a row without a tool call.`);
		// Not checked here: event.context.canContinue describes the session *before* the
		// entries returned below (after an assistant reply it is always false); pi
		// re-validates after committing the continuation message itself.

		// The provider kept failing even after pi's own retries: wait longer each time,
		// and give up after ERROR_LIMIT in a row rather than spinning on a dead endpoint.
		const errorRuns = event.outcome === "error" ? (state.errorRuns ?? 0) + 1 : 0;
		save({ errorRuns });
		if (errorRuns >= ERROR_LIMIT) return finish("failed", `${errorRuns} runs in a row ended in a provider error.`);
		if (errorRuns > 0) {
			markActive(false);
			await sleep(ERROR_BACKOFF_MS * errorRuns);
			if (readControl(dir) !== "run")
				return finish(readControl(dir) === "stop" ? "stopped" : "paused", "Stopped while waiting after an error.");
			markActive(true);
		}

		save({ turns: state.turns + 1 });
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: "autopilot-continue",
					content: continuationPrompt(run, state),
					display: true,
				},
			],
			continue: true,
		};
	});

	pi.on("session_shutdown", async () => {
		stopIdleWatch();
		markActive(false);
		save({});
	});

	// --- /autopilot: the same runs from a terminal ---------------------------------------

	const describe = (runState: AutopilotState | undefined, runDef: AutopilotRun | undefined, runDir: string) => {
		const lines = [
			`Ziel: ${runDef?.goal ?? "?"}`,
			`Status: ${runState?.status ?? "?"}${runState?.reason ? ` (${runState.reason})` : ""}`,
		];
		if (runState) {
			lines.push(
				`${runState.turns} Fortsetzungen, ${Math.round(runState.activeMs / 60_000)} min, $${runState.costUsd.toFixed(2)}`,
			);
			if (runState.summary) lines.push(`Stand: ${runState.summary}`);
			if (runState.next) lines.push(`Nächster Schritt: ${runState.next}`);
			for (const task of runState.tasks ?? []) {
				const mark = { open: "[ ]", running: "[>]", done: "[x]", failed: "[!]" }[task.status];
				lines.push(`  ${mark} ${task.title}${task.agent ? ` (${task.agent})` : ""}`);
			}
		}
		lines.push(`Verzeichnis: ${runDir}`);
		return lines.join("\n");
	};

	pi.registerCommand("autopilot", {
		description:
			"Autopilot: start <goal> [--hours N --turns N --cost N --parallel N] | status | pause | resume | stop | list",
		handler: async (args, ctx) => {
			const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);

			if (sub === "list") {
				const root = runsRoot();
				let names: string[] = [];
				try {
					names = readdirSync(root).sort().reverse();
				} catch {
					// none yet
				}
				const lines = names.flatMap((name) => {
					const runDef = readRun(join(root, name));
					if (!runDef) return [];
					const runState = readState(join(root, name));
					return [
						`${name}  ${(runState?.status ?? "starting").padEnd(9)}  ${runDef.goal.split("\n")[0].slice(0, 70)}`,
					];
				});
				ctx.ui.notify(lines.length > 0 ? lines.join("\n") : `Keine Läufe in ${root}.`, "info");
				return;
			}

			if (sub === "start") {
				if (dir && state && !FINAL_STATUSES.has(state.status)) {
					ctx.ui.notify("In dieser Sitzung läuft schon ein Autopilot-Lauf (/autopilot status).", "error");
					return;
				}
				if (!ctx.isIdle()) {
					ctx.ui.notify("Erst die laufende Antwort abwarten, dann starten.", "error");
					return;
				}
				const options: Record<string, number> = {};
				const goalWords: string[] = [];
				for (let i = 0; i < rest.length; i++) {
					const option = /^--(hours|turns|cost|parallel)$/.exec(rest[i]);
					if (option && i + 1 < rest.length && Number(rest[i + 1]) > 0) options[option[1]] = Number(rest[++i]);
					else goalWords.push(rest[i]);
				}
				const goal = goalWords.join(" ").trim();
				if (!goal) {
					ctx.ui.notify(
						"Bitte ein Ziel angeben: /autopilot start <Ziel> [--hours N --turns N --cost N --parallel N]",
						"error",
					);
					return;
				}
				const id = `${new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${Math.random().toString(16).slice(2, 8)}`;
				const runDir = join(runsRoot(), id);
				mkdirSync(runDir, { recursive: true });
				const definition: AutopilotRun & { workingDir: string; createdAt: string } = {
					goal,
					workingDir: ctx.cwd,
					createdAt: new Date().toISOString(),
					...(options.hours ? { maxMinutes: Math.round(options.hours * 60) } : {}),
					...(options.turns ? { maxTurns: Math.floor(options.turns) } : {}),
					...(options.cost ? { maxCostUsd: options.cost } : {}),
					...(options.parallel ? { maxParallel: Math.floor(options.parallel) } : {}),
				};
				writeJsonAtomic(join(runDir, "run.json"), definition);
				writeJsonAtomic(join(runDir, "control.json"), { action: "run" });

				dir = runDir;
				runContext.dir = runDir;
				run = definition;
				const now = new Date().toISOString();
				state = {
					status: "running",
					turns: 0,
					idleRuns: 0,
					errorRuns: 0,
					costUsd: 0,
					startedAt: now,
					updatedAt: now,
					activeMs: 0,
					restarts: 0,
				};
				save({});
				pi.setActiveTools([...new Set([...pi.getActiveTools(), AUTOPILOT_TOOL])]);
				ctx.ui.notify(`Autopilot gestartet: ${runDir}\nMit /autopilot pause, resume, stop steuern.`, "info");
				markActive(true);
				pi.sendUserMessage(kickoffPrompt(definition));
				return;
			}

			if (!dir || !run || !state) {
				ctx.ui.notify(
					"In dieser Sitzung läuft kein Autopilot. /autopilot start <Ziel> oder /autopilot list.",
					"info",
				);
				return;
			}
			if (sub === "status") {
				ctx.ui.notify(describe(state, run, dir), "info");
				return;
			}
			if (sub === "pause") {
				writeJsonAtomic(join(dir, "control.json"), { action: "pause" });
				if (ctx.isIdle()) {
					markActive(false);
					save({ status: "paused", reason: "Paused by the user." });
				}
				ctx.ui.notify("Der Autopilot pausiert nach dem aktuellen Schritt.", "info");
				return;
			}
			if (sub === "resume") {
				writeJsonAtomic(join(dir, "control.json"), { action: "run" });
				if (ctx.isIdle() && !FINAL_STATUSES.has(state.status)) {
					pi.sendUserMessage(continuationPrompt(run, state));
				}
				ctx.ui.notify("Autopilot fortgesetzt.", "info");
				return;
			}
			if (sub === "stop") {
				writeJsonAtomic(join(dir, "control.json"), { action: "stop" });
				if (ctx.isIdle()) {
					markActive(false);
					save({ status: "stopped", reason: "Stopped by the user." });
				} else {
					ctx.abort();
				}
				ctx.ui.notify("Autopilot gestoppt.", "info");
				return;
			}
			ctx.ui.notify(`Unbekannt: ${sub}. start | status | pause | resume | stop | list`, "error");
		},
	});
}

/**
 * Where runs live: <config-dir>/autopilot, next to the agent directory - the same place the
 * Visual Studio host keeps its runs (AgentPaths.AutopilotDir), so /autopilot list shows both.
 */
function runsRoot(): string {
	return join(dirname(getAgentDir()), "autopilot");
}
