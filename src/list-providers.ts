/**
 * `--list-providers`: print the known provider ids as JSON and exit.
 *
 * The IDE extensions shell out to the bundled CLI to populate their provider
 * picker, so they need a machine-readable list from the binary they actually
 * run rather than a copy maintained on the C# side.
 *
 * Why this is wired to session_start and not to the factory: pi applies CLI
 * flag values *after* every extension factory has run
 * (applyExtensionFlagValues in agent-session-services), so pi.getFlag() in a
 * factory body only ever returns the registered default. session_start is the
 * first hook where the real value is visible.
 */

import { writeSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const LIST_PROVIDERS_FLAG = "list-providers";

/**
 * Provider ids are derived from the live catalog, so anything registered by
 * this extension (Scaleway) or declared in the user's models.json is included
 * automatically and cannot drift from what pi actually supports.
 *
 * getAll() rather than getAvailable(): the picker should offer every provider
 * the build knows about, including ones the user has not configured a key for
 * yet — that is precisely the list they pick from in order to configure one.
 */
function providerIds(ctx: ExtensionContext): string[] {
	const ids = ctx.modelRegistry.getAll().map((model) => model.provider);
	return [...new Set(ids)].filter((id) => id !== PLACEHOLDER_PROVIDER_ID).sort();
}

/**
 * A provider that exists only while `--list-providers` runs, so a machine with no
 * provider configured yet still gets its list.
 *
 * Outside interactive mode pi exits with "No models available" when no model has a
 * key - after the extensions are loaded but *before* session_start, the first hook
 * that sees flag values. That is exactly the first-run case: the IDE asks for the
 * list so the developer can configure their first provider, and got nothing. This
 * one model has a literal key, so pi has a model, startup reaches session_start,
 * and the placeholder is filtered out of the answer. It is never contacted: the
 * process exits from session_start. Registered from the raw argv because
 * pi.getFlag() still returns the default inside a factory.
 */
export const PLACEHOLDER_PROVIDER_ID = "pi-improved-list-providers";

function registerPlaceholderProvider(pi: ExtensionAPI): void {
	pi.registerProvider(PLACEHOLDER_PROVIDER_ID, {
		name: "placeholder for --list-providers",
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "unused",
		api: "openai-completions",
		models: [
			{
				id: "placeholder",
				name: "placeholder",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1024,
				maxTokens: 1,
			},
		],
	} as Parameters<ExtensionAPI["registerProvider"]>[1]);
}

/** True when the command line asks for the provider list (`--list-providers`, `--list-providers=true`). */
export function listProvidersRequested(argv: readonly string[]): boolean {
	return argv.some((arg) => arg === `--${LIST_PROVIDERS_FLAG}` || arg === `--${LIST_PROVIDERS_FLAG}=true`);
}

export function registerListProviders(pi: ExtensionAPI, argv: readonly string[] = process.argv): void {
	pi.registerFlag(LIST_PROVIDERS_FLAG, {
		description: "Print the known provider ids as JSON and exit",
		type: "boolean",
		default: false,
	});
	if (listProvidersRequested(argv)) registerPlaceholderProvider(pi);

	pi.on("session_start", async (_event, ctx) => {
		if (!pi.getFlag(LIST_PROVIDERS_FLAG)) return;
		// NOTE FOR CALLERS: this lands on **stderr**, not stdout.
		//
		// pi calls takeOverStdout() before session_start, which rebinds
		// process.stdout.write onto stderr so extension output cannot corrupt the
		// RPC/TUI channel on stdout. Measured behaviour: with stdout and stderr
		// redirected separately, the JSON arrives on stderr every time.
		//
		// So a caller must read stderr (or merge with 2>&1). Writing to fd 1
		// directly does not get around it, and pretending otherwise would give the
		// IDE an empty string.
		writeSync(2, `${JSON.stringify({ providers: providerIds(ctx) })}\n`);
		process.exit(0);
	});
}
