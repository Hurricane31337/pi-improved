import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EVERYONE, Room, waitForMessage } from "../src/team/room.js";
import { childArgs, inheritedArgs, memberPrompt, memberTask } from "../src/team/team.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "team-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("room", () => {
	it("delivers a message once, to its recipient or everyone, never back to the sender", () => {
		const lead = new Room(dir, "lead");
		const a = new Room(dir, "a");
		const b = new Room(dir, "b");
		lead.post("a", "nur für a");
		lead.post(EVERYONE, "für alle");
		expect(a.takeNew().map((m) => m.text)).toEqual(["nur für a", "für alle"]);
		expect(b.takeNew().map((m) => m.text)).toEqual(["für alle"]);
		expect(a.takeNew()).toEqual([]);
		expect(lead.takeNew()).toEqual([]);
	});

	it("lets a waiter take only the message it waits for, leaving the rest", async () => {
		const lead = new Room(dir, "lead");
		const a = new Room(dir, "a");
		const question = a.post("lead", "Darf ich?", "ask");
		lead.post("a", "Nebenbei: Info");
		lead.post("a", "Ja.", "reply", question.id);
		const answer = await waitForMessage(a, (m) => m.replyTo === question.id, 1000);
		expect(answer?.text).toBe("Ja.");
		expect(a.takeNew().map((m) => m.text)).toEqual(["Nebenbei: Info"]);
	});

	it("times out when nothing comes", async () => {
		const a = new Room(dir, "a");
		expect(await waitForMessage(a, () => true, 50, undefined, 10)).toBeUndefined();
	});
});

describe("sub-agent command line", () => {
	const parentArgv = [
		"node.exe",
		"C:/agent/dist/bundle/cli.js",
		"--mode",
		"rpc",
		"--session-dir",
		"C:/run/sessions",
		"--extension",
		"C:/x/pi-improved/src/index.ts",
		"-e",
		"C:/x/pi-safeguards/src/index.ts",
		"--host",
		"Visual Studio 2022",
		"--kuerzel",
		"kb",
		"--autopilot",
		"C:/run",
		"--unattended",
		"C:/run/denied.jsonl",
	];

	it("inherits the lead's extensions and context flags, nothing session- or run-specific", () => {
		expect(inheritedArgs(parentArgv.slice(2))).toEqual([
			"--extension",
			"C:/x/pi-improved/src/index.ts",
			"-e",
			"C:/x/pi-safeguards/src/index.ts",
			"--host",
			"Visual Studio 2022",
			"--kuerzel",
			"kb",
			"--unattended",
			"C:/run/denied.jsonl",
		]);
	});

	it("runs the same bundle in json print mode with its own session, team flags, model and read-only exclusion", () => {
		const args = childArgs({
			parentArgv,
			teamDir: "C:/run/team",
			name: "scout",
			promptFile: "C:/run/team/agents/scout.prompt.md",
			model: { provider: "openai", id: "gpt-x" },
			thinking: "low",
			readOnly: true,
			safeguards: true,
		});
		expect(args[0]).toBe("C:/agent/dist/bundle/cli.js");
		expect(args).not.toContain("--autopilot");
		expect(args.join(" ")).toContain("--mode json -p");
		expect(args.join(" ")).toContain("--session-id scout");
		expect(args.join(" ")).toContain("--team-name scout");
		expect(args.join(" ")).toContain("--provider openai --model gpt-x");
		expect(args.join(" ")).toContain("--exclude-tools write,edit");
		expect(args.filter((a) => a === "--unattended")).toHaveLength(1);
	});

	it("is unattended even under an attended lead - but only when pi-safeguards (which owns the flag) is loaded", () => {
		const attended = parentArgv.slice(0, -2);
		const base = { parentArgv: attended, teamDir: join("T"), name: "w", promptFile: "p", readOnly: false };
		expect(childArgs({ ...base, safeguards: true }).join(" ")).toContain(`--unattended ${join("T", "denied.jsonl")}`);
		expect(childArgs({ ...base, safeguards: false })).not.toContain("--unattended");
	});

	it("tells a member who it is, the others and how to cooperate - the task itself is its first message", () => {
		const prompt = memberPrompt("b", "Ändere Y", [{ name: "a", task: "Untersuche X" }]);
		expect(prompt).toContain('Sub-Agent "b"');
		expect(prompt).not.toContain("Ändere Y");
		expect(prompt).toContain("erste Nachricht");
		expect(prompt).toContain("- a: Untersuche X");
		expect(prompt).toContain("team_reply");
		expect(memberTask("  Ändere Y\n")).toBe("Ändere Y");
	});

	it("passes no prompt argument (the task goes through stdin)", () => {
		const args = childArgs({
			parentArgv,
			teamDir: "T",
			name: "w",
			promptFile: "p",
			readOnly: false,
			safeguards: false,
		});
		expect(args.at(-1)).toBe("p");
		expect(args.at(-2)).toBe("--append-system-prompt");
	});
});
