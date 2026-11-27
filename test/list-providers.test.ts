import { writeSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { listProvidersRequested, PLACEHOLDER_PROVIDER_ID, registerListProviders } from "../src/list-providers.js";

vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), writeSync: vi.fn() }));

type Handler = (event: unknown, ctx: unknown) => Promise<void>;

function harness(argv: string[], flag: boolean) {
	const providers: string[] = [];
	let sessionStart: Handler | undefined;
	const api = {
		registerFlag: () => {},
		registerProvider: (id: string) => providers.push(id),
		getFlag: () => flag,
		on: (_event: string, fn: Handler) => {
			sessionStart = fn;
		},
	} as unknown as ExtensionAPI;
	registerListProviders(api, argv);
	return { providers, sessionStart };
}

describe("--list-providers", () => {
	it("recognises the flag on the raw command line", () => {
		expect(listProvidersRequested(["node", "cli.js", "--list-providers"])).toBe(true);
		expect(listProvidersRequested(["node", "cli.js", "--list-providers=true"])).toBe(true);
		expect(listProvidersRequested(["node", "cli.js", "--mode", "rpc"])).toBe(false);
	});

	it("registers the placeholder provider only when the list is asked for", () => {
		expect(harness(["node", "cli.js", "--list-providers"], true).providers).toEqual([PLACEHOLDER_PROVIDER_ID]);
		expect(harness(["node", "cli.js", "--mode", "rpc"], false).providers).toEqual([]);
	});

	it("leaves the placeholder out of the answer", async () => {
		const { sessionStart } = harness(["node", "cli.js", "--list-providers"], true);
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		try {
			await sessionStart?.(
				{},
				{
					modelRegistry: {
						getAll: () => [
							{ provider: "openai" },
							{ provider: PLACEHOLDER_PROVIDER_ID },
							{ provider: "scaleway" },
						],
					},
				},
			);
			expect(exit).toHaveBeenCalledWith(0);
		} finally {
			exit.mockRestore();
		}
		const written = vi
			.mocked(writeSync)
			.mock.calls.map((call) => String(call[1]))
			.join("");
		expect(JSON.parse(written)).toEqual({ providers: ["openai", "scaleway"] });
	});
});
