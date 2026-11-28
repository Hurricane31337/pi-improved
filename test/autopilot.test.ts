import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AUTOPILOT_TOOL,
	type AutopilotState,
	budgetExceeded,
	continuationPrompt,
	ERROR_LIMIT,
	kickoffPrompt,
	registerAutopilot,
	STALL_LIMIT,
} from "../src/autopilot.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "autopilot-"));
	writeFileSync(join(dir, "run.json"), JSON.stringify({ goal: "Fix the build", maxTurns: 10 }));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function harness(flag: string | undefined = dir) {
	const handlers = new Map<string, Handler[]>();
	const tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }> = [];
	const sent: string[] = [];
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	let active = ["read", "bash"];
	const api = {
		registerFlag: () => {},
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, command.handler),
		getFlag: () => flag,
		registerTool: (tool: never) => tools.push(tool),
		on: (event: string, fn: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), fn]),
		getActiveTools: () => active,
		setActiveTools: (names: string[]) => {
			active = names;
		},
		sendUserMessage: (text: string) => sent.push(text),
	} as unknown as ExtensionAPI;
	const sleeps: number[] = [];
	registerAutopilot(api, async (ms) => {
		sleeps.push(ms);
	});
	const shutdown = vi.fn();
	const ctx = {
		shutdown,
		ui: { notify: vi.fn() },
		sessionManager: {
			getEntries: () => [{ type: "message", message: { role: "assistant", usage: { cost: { total: 0.25 } } } }],
		},
	};
	const emit = async (event: string, payload: unknown = {}) => {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) result = await handler(payload, ctx);
		return result;
	};
	const settle = (outcome = "completed") =>
		emit("agent_before_settle", {
			type: "agent_before_settle",
			entries: [],
			continue: false,
			outcome,
			context: { canContinue: true },
		}) as Promise<{ continue?: boolean; entries?: Array<{ content: string }> } | undefined>;
	const report = (status: string, summary = "s", next?: string) =>
		tools.find((t) => t.name === AUTOPILOT_TOOL)?.execute("id", { status, summary, next });
	const state = () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as AutopilotState;
	const command = async (line: string, idle = true) => {
		const notes: string[] = [];
		await commands.get("autopilot")?.(line, {
			...ctx,
			cwd: dir,
			isIdle: () => idle,
			abort: vi.fn(),
			ui: { notify: (text: string) => notes.push(text) },
		});
		return notes.join("\n");
	};
	return { emit, settle, report, state, sent, shutdown, sleeps, active: () => active, command };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("autopilot", () => {
	it("does nothing without the flag", async () => {
		const h = harness("");
		await h.emit("session_start");
		expect(await h.settle()).toBeUndefined();
		expect(h.sent).toEqual([]);
	});

	it("kicks off with the goal and activates its tool", async () => {
		const h = harness();
		await h.emit("session_start");
		await flush();
		expect(h.sent[0]).toContain("Fix the build");
		expect(h.active()).toContain(AUTOPILOT_TOOL);
		expect(h.state().status).toBe("running");
	});

	it("continues after each run that did something, and counts the turns and spend", async () => {
		const h = harness();
		await h.emit("session_start");
		await h.emit("agent_start");
		await h.emit("tool_execution_end", { toolName: "bash" });
		await h.report("working", "built once", "run tests");
		const result = await h.settle();
		expect(result?.continue).toBe(true);
		expect(result?.entries?.[0].content).toContain("run tests");
		expect(h.state()).toMatchObject({ turns: 1, costUsd: 0.25, summary: "built once" });
	});

	it("stops on done and on stop, waits on blocked and pause", async () => {
		for (const [action, expected, final] of [
			["done", "done", true],
			["blocked", "blocked", false],
		] as const) {
			rmSync(join(dir, "state.json"), { force: true });
			const h = harness();
			await h.emit("session_start");
			await h.report(action, "x", "need a decision");
			expect(await h.settle()).toBeUndefined();
			expect(h.state().status).toBe(expected);
			expect(h.shutdown.mock.calls.length > 0).toBe(final);
		}
		for (const [action, expected] of [
			["stop", "stopped"],
			["pause", "paused"],
		] as const) {
			rmSync(join(dir, "state.json"), { force: true });
			const h = harness();
			await h.emit("session_start");
			writeFileSync(join(dir, "control.json"), JSON.stringify({ action }));
			expect(await h.settle()).toBeUndefined();
			expect(h.state().status).toBe(expected);
			writeFileSync(join(dir, "control.json"), JSON.stringify({ action: "run" }));
		}
	});

	it("resumes a paused run when someone prompts it", async () => {
		const h = harness();
		await h.emit("session_start");
		writeFileSync(join(dir, "control.json"), JSON.stringify({ action: "pause" }));
		await h.settle();
		writeFileSync(join(dir, "control.json"), JSON.stringify({ action: "run" }));
		await h.emit("agent_start");
		expect(h.state().status).toBe("running");
	});

	it("keeps a keepOpen run waiting after done; the next message carries on, stop ends it", async () => {
		writeFileSync(join(dir, "run.json"), JSON.stringify({ goal: "Fix the build", keepOpen: true }));
		const h = harness();
		await h.emit("session_start");
		await h.emit("agent_start");
		expect(await h.report("done", "built")).toMatchObject({
			content: [{ text: expect.stringContaining("bis der Entwickler") }],
		});
		expect(await h.settle()).toBeUndefined();
		expect(h.state().status).toBe("done");
		expect(h.shutdown).not.toHaveBeenCalled();

		// The developer writes: same session, running again, and it continues as before.
		await h.emit("agent_start");
		expect(h.state().status).toBe("running");
		await h.emit("tool_execution_end", { toolName: "bash" });
		expect((await h.settle())?.continue).toBe(true);

		// Ended again and stopped while idle: now the process goes.
		await h.report("done", "built again");
		await h.settle();
		writeFileSync(join(dir, "control.json"), JSON.stringify({ action: "stop" }));
		await vi.waitFor(() => expect(h.shutdown).toHaveBeenCalled(), { timeout: 5_000 });
		expect(h.state().status).toBe("stopped");
	});

	it("does not reopen a stopped keepOpen run", async () => {
		writeFileSync(join(dir, "run.json"), JSON.stringify({ goal: "Fix the build", keepOpen: true }));
		const h = harness();
		await h.emit("session_start");
		writeFileSync(join(dir, "control.json"), JSON.stringify({ action: "stop" }));
		await h.settle();
		expect(h.state().status).toBe("stopped");
		expect(h.shutdown).toHaveBeenCalled();
	});

	it(`calls a run stalled after ${STALL_LIMIT} runs without a tool call`, async () => {
		const h = harness();
		await h.emit("session_start");
		for (let i = 1; i < STALL_LIMIT; i++) {
			await h.emit("agent_start");
			expect((await h.settle())?.continue).toBe(true);
		}
		await h.emit("agent_start");
		expect(await h.settle()).toBeUndefined();
		expect(h.state().status).toBe("stalled");
		expect(h.shutdown).toHaveBeenCalled();
	});

	it("backs off after provider errors and fails after the limit", async () => {
		const h = harness();
		await h.emit("session_start");
		for (let i = 1; i < ERROR_LIMIT; i++) {
			await h.emit("agent_start");
			expect((await h.settle("error"))?.continue).toBe(true);
		}
		expect(h.sleeps).toEqual([30_000, 60_000]);
		await h.emit("agent_start");
		expect(await h.settle("error")).toBeUndefined();
		expect(h.state().status).toBe("failed");
	});

	it("stops at the turn budget", async () => {
		writeFileSync(join(dir, "run.json"), JSON.stringify({ goal: "g", maxTurns: 1 }));
		const h = harness();
		await h.emit("session_start");
		await h.emit("tool_execution_end", { toolName: "bash" });
		expect((await h.settle())?.continue).toBe(true);
		await h.emit("agent_start");
		await h.emit("tool_execution_end", { toolName: "bash" });
		expect(await h.settle()).toBeUndefined();
		expect(h.state().status).toBe("budget");
	});

	it("resumes after a restart instead of starting over, and stays down once final", async () => {
		const first = harness();
		await first.emit("session_start");
		await first.report("working", "half way", "second half");
		const second = harness();
		await second.emit("session_start");
		await flush();
		expect(second.sent[0]).toContain("neu gestartet");
		expect(second.sent[0]).toContain("second half");
		expect(second.state().restarts).toBe(1);

		await second.report("done", "all done");
		await second.settle();
		const third = harness();
		await third.emit("session_start");
		await flush();
		expect(third.sent).toEqual([]);
		expect(third.shutdown).toHaveBeenCalled();
	});
});

describe("helpers", () => {
	const state = { turns: 3, activeMs: 10 * 60_000, costUsd: 1.5 } as AutopilotState;

	it("names the budget that ran out", () => {
		expect(budgetExceeded({ goal: "g", maxTurns: 3 }, state)).toContain("Turn");
		expect(budgetExceeded({ goal: "g", maxMinutes: 10 }, state)).toContain("Time");
		expect(budgetExceeded({ goal: "g", maxCostUsd: 1 }, state)).toContain("Cost");
		expect(budgetExceeded({ goal: "g", maxTurns: 4, maxMinutes: 11, maxCostUsd: 2 }, state)).toBeNull();
	});

	it("tells the model the goal, the reporting tool and the budget", () => {
		const text = kickoffPrompt({ goal: "Ship it", maxTurns: 5 });
		expect(text).toContain("Ship it");
		expect(text).toContain(AUTOPILOT_TOOL);
		expect(text).toContain("5 Fortsetzungen");
		expect(
			continuationPrompt({ goal: "Ship it" }, { ...state, idleRuns: 2, summary: "a", next: "b" } as AutopilotState),
		).toContain("2× ohne Werkzeugaufruf");
	});
});

describe("idle runs", () => {
	it("ends a paused run when control.json says stop", async () => {
		vi.useFakeTimers();
		try {
			const h = harness();
			await h.emit("session_start");
			writeFileSync(join(dir, "control.json"), JSON.stringify({ action: "pause" }));
			await h.settle();
			expect(h.state().status).toBe("paused");
			writeFileSync(join(dir, "control.json"), JSON.stringify({ action: "stop" }));
			await vi.advanceTimersByTimeAsync(2_500);
			expect(h.state().status).toBe("stopped");
			expect(h.shutdown).toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("/autopilot in a terminal session", () => {
	let previousAgentDir: string | undefined;
	beforeEach(() => {
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = join(dir, "config", "agent");
	});
	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	});

	it("turns the session into a run with budgets, and pauses, resumes and stops it", async () => {
		const h = harness("");
		await h.emit("session_start");
		expect(h.active()).not.toContain(AUTOPILOT_TOOL);

		const started = await h.command("start Räume auf --hours 2 --turns 5 --parallel 3");
		expect(started).toContain("Autopilot gestartet");
		expect(h.sent[0]).toContain("Räume auf");
		expect(h.active()).toContain(AUTOPILOT_TOOL);
		const runDir = started.split("\n")[0].replace("Autopilot gestartet: ", "").trim();
		expect(runDir.startsWith(join(dir, "config", "autopilot"))).toBe(true);
		const definition = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
		expect(definition).toMatchObject({ goal: "Räume auf", maxMinutes: 120, maxTurns: 5, maxParallel: 3 });

		await h.emit("tool_execution_end", { toolName: "bash" });
		expect((await h.settle())?.continue).toBe(true);

		await h.command("pause");
		expect(await h.settle()).toBeUndefined();
		expect(await h.command("status")).toContain("paused");
		await h.command("resume");
		expect(h.sent.at(-1)).toContain("Arbeite weiter");
		await h.command("stop", true);
		expect(JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")).status).toBe("stopped");
		expect(await h.command("list")).toContain("Räume auf");
	});

	it("refuses a second run in the same session and an empty goal", async () => {
		const h = harness("");
		await h.emit("session_start");
		expect(await h.command("start")).toContain("Bitte ein Ziel");
		await h.command("start Erstes Ziel");
		expect(await h.command("start Zweites Ziel")).toContain("läuft schon");
	});
});
