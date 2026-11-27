/**
 * Autopilot: `--autopilot <run-dir>` keeps a session working on one goal for hours,
 * without anyone typing "continue".
 *
 * The run directory is shared with whoever started the run (the Visual Studio host's
 * detached runner, or a developer by hand). One writer per file, so nothing races:
 *
 *   run.json      the run's definition, written once by its creator:
 *                 { goal, maxMinutes?, maxTurns?, maxCostUsd? }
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

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const AUTOPILOT_FLAG = "autopilot";
export const AUTOPILOT_TOOL = "autopilot_update";

/** Runs in a row without a single tool call after which the run counts as stalled. */
export const STALL_LIMIT = 3;
/** Runs in a row ending in a provider error after which the run fails; between them it waits ERROR_BACKOFF_MS x n. */
export const ERROR_LIMIT = 3;
export const ERROR_BACKOFF_MS = 30_000;
/** How often an idle (paused or blocked) run looks for a "stop" in control.json. */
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
		"- Plane in kleinen, überprüfbaren Schritten und arbeite sie nacheinander ab. Prüfe Ergebnisse (bauen, testen, lesen), statt sie anzunehmen.",
		`- Melde deinen Stand regelmäßig mit dem Werkzeug ${AUTOPILOT_TOOL} (status "working", eine kurze Zusammenfassung und den nächsten Schritt).`,
		`- Ist das Ziel vollständig erreicht und geprüft, melde ${AUTOPILOT_TOOL} mit status "done".`,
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
	let activeSince: number | undefined;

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
			if (!state || (state.status !== "paused" && state.status !== "blocked")) {
				stopIdleWatch();
				return;
			}
			if (readControl(watchedDir) === "stop") {
				stopIdleWatch();
				save({ status: "stopped", reason: "Stopped by the user." });
				ctx.shutdown();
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
			});
			const text =
				params.status === "working"
					? "Stand gespeichert."
					: params.status === "done"
						? "Als erledigt gemeldet. Der Lauf endet nach dieser Antwort."
						: "Als blockiert gemeldet. Der Lauf wartet nach dieser Antwort auf einen Menschen.";
			return { content: [{ type: "text", text }], details: { status: params.status } };
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const value = pi.getFlag(AUTOPILOT_FLAG);
		if (typeof value !== "string" || !value.trim()) return;
		dir = value.trim();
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

	// A human (the IDE) prompting a paused or blocked run resumes it.
	pi.on("agent_start", async () => {
		if (!state) return;
		toolCallsThisRun = 0;
		if (state.status === "paused" || state.status === "blocked") save({ status: "running", reason: undefined });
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
		save({ costUsd: sessionCost(ctx), idleRuns });

		const finish = (status: AutopilotStatus, reason?: string) => {
			markActive(false);
			save({ status, reason });
			if (FINAL_STATUSES.has(status)) ctx.shutdown();
			else watchWhileIdle(ctx);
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
}
