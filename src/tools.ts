/**
 * The tool set every session of this fork runs with.
 *
 * pi's own default is `["read", "bash", "edit", "write"]` (settings-manager.ts
 * DEFAULT_TOOL_NAMES), which leaves `grep`, `find` and `ls` switched off. A
 * terminal session installing pi-improved and an IDE session loading it should
 * agree on what "normal" looks like, so this selects the fuller set here rather
 * than making every host (or every developer's terminal invocation) retype a
 * `--tools` list.
 *
 * pi (since 0.99/1.1) has the same knobs a user would reach for, and this works
 * *with* them rather than around them - PRODUCT_TOOLS simply takes the place of
 * pi's DEFAULT_TOOL_NAMES:
 *
 *   - the `defaultTools` setting: plain names replace the default list, `+name`
 *     / `-name` entries change it (`["+codemode", "-write"]`);
 *   - `--tools +name,-name` (only modifiers) changes the default list too;
 *   - `--exclude-tools` / `-xt` names and `*` patterns are removed from it.
 *
 * And it steps aside entirely when the command line says exactly what it wants:
 * `--tools` with plain names, `--no-tools`, `--no-builtin-tools`. Only tools that
 * actually exist in this session are selected.
 *
 * pi's helpers for this (applyToolModifiers, createToolNameMatcher) are not part
 * of its public exports, so the few lines are mirrored here with pi's semantics.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** What a session should have active when nothing says otherwise. */
export const PRODUCT_TOOLS = ["read", "read_image", "write", "edit", "grep", "find", "ls", "bash"] as const;

/** pi's built-in tools. Anything active that is not one of these was added by an extension. */
const BUILT_IN_TOOLS = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);

function isModifier(entry: string): boolean {
	return entry.startsWith("+") || entry.startsWith("-");
}

/** pi's applyToolModifiers: `+name` adds, `-name` removes, in order; other entries are ignored. */
export function applyModifiers(base: readonly string[], entries: readonly string[]): string[] {
	const tools = [...base];
	for (const entry of entries) {
		if (!isModifier(entry)) continue;
		const name = entry.slice(1);
		const index = tools.indexOf(name);
		if (entry.startsWith("+") && index === -1 && name) tools.push(name);
		else if (entry.startsWith("-") && index !== -1) tools.splice(index, 1);
	}
	return tools;
}

/** pi's createToolNameMatcher: exact names and `*` patterns. */
function nameMatcher(entries: readonly string[]): (name: string) => boolean {
	const exact = new Set(entries.filter((entry) => !entry.includes("*")));
	const patterns = entries
		.filter((entry) => entry.includes("*"))
		.map(
			(entry) =>
				new RegExp(
					`^${entry
						.split("*")
						.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
						.join(".*")}$`,
				),
		);
	return (name) => exact.has(name) || patterns.some((pattern) => pattern.test(name));
}

/** What the command line says about tools. */
export interface ToolFlags {
	/** The command line fixed the tool set (plain `--tools` list, `--no-tools`, `--no-builtin-tools`). */
	decided: boolean;
	/** `+name` / `-name` entries from `--tools`. */
	modifiers: string[];
	/** Names and patterns from `--exclude-tools`. */
	exclude: string[];
}

const splitList = (value: string) =>
	value
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);

/** Reads pi's tool flags (cli/args.ts) from argv. */
export function readToolFlags(argv: readonly string[]): ToolFlags {
	const flags: ToolFlags = { decided: false, modifiers: [], exclude: [] };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--no-tools" || arg === "-nt" || arg === "--no-builtin-tools" || arg === "-nbt") {
			flags.decided = true;
		} else if ((arg === "--tools" || arg === "-t") && i + 1 < argv.length) {
			const entries = splitList(argv[++i]);
			if (entries.length > 0 && entries.every(isModifier)) flags.modifiers.push(...entries);
			else flags.decided = true;
		} else if ((arg === "--exclude-tools" || arg === "-xt") && i + 1 < argv.length) {
			flags.exclude.push(...splitList(argv[++i]));
		}
	}
	return flags;
}

/** True when the command line already decides the tool set, so this extension stays out of it. */
export function toolsChosenOnCommandLine(argv: readonly string[]): boolean {
	return readToolFlags(argv).decided;
}

/**
 * The default tool set for this session: PRODUCT_TOOLS, changed by the user's
 * `defaultTools` setting and the command line's modifiers and exclusions, and
 * restricted to tools the session actually has (a name pi no longer ships, or an
 * extension that failed to register, is dropped rather than activated into a hole).
 */
export function resolveProductTools(
	available: readonly string[],
	defaultToolsSetting?: unknown,
	flags: ToolFlags = { decided: false, modifiers: [], exclude: [] },
): string[] {
	let tools: string[] = [...PRODUCT_TOOLS];
	if (Array.isArray(defaultToolsSetting) && defaultToolsSetting.every((entry) => typeof entry === "string")) {
		const entries = defaultToolsSetting as string[];
		const plain = entries.filter((entry) => !isModifier(entry));
		// As in pi: plain names replace the default list (an empty list means none).
		if (plain.length > 0 || entries.length === 0) tools = plain;
		tools = applyModifiers(tools, entries);
	}
	tools = applyModifiers(tools, flags.modifiers);
	if (flags.exclude.length > 0) {
		const excluded = nameMatcher(flags.exclude);
		tools = tools.filter((name) => !excluded(name));
	}
	const present = new Set(available);
	return tools.filter((name) => present.has(name));
}

interface ToolOptions {
	/** True when the host has no project open: the session gets no tools at all. */
	noProject: () => boolean;
	/** Command line to inspect. Injected for tests. */
	argv?: readonly string[];
}

export function registerToolSelection(pi: ExtensionAPI, options: ToolOptions): void {
	pi.on("session_start", async () => {
		if (options.noProject()) {
			pi.setActiveTools([]);
			return;
		}
		const flags = readToolFlags(options.argv ?? process.argv);
		if (flags.decided) return;

		let defaultTools: unknown;
		try {
			defaultTools = pi.getSettings().defaultTools;
		} catch {
			defaultTools = undefined;
		}
		const tools = resolveProductTools(
			pi.getAllTools().map((tool) => tool.name),
			defaultTools,
			flags,
		);

		// Keep what other extensions already switched on (a host's own tools, say).
		// Extension load order decides whether their session_start hook runs before
		// or after this one; replacing the list outright would drop their tools
		// whenever theirs ran first. An excluded or `-name`-removed one stays out.
		const removed = [...(Array.isArray(defaultTools) ? defaultTools : []), ...flags.modifiers]
			.filter((entry): entry is string => typeof entry === "string" && entry.startsWith("-"))
			.map((entry) => entry.slice(1));
		const excluded = nameMatcher([...flags.exclude, ...removed]);
		const kept = pi
			.getActiveTools()
			.filter((name) => !tools.includes(name) && !BUILT_IN_TOOLS.has(name) && !excluded(name));
		if (tools.length === 0 && kept.length === 0 && defaultTools === undefined) return;
		pi.setActiveTools([...tools, ...kept]);
	});
}
