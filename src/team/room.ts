/**
 * The team room: how a lead and its sub-agents talk to each other.
 *
 * Every member is its own pi process, so the room is a directory, not memory:
 * `<team-dir>/messages/` holds one JSON file per message, written to a temp name and
 * renamed into place. Parallel writers therefore never interleave, and a reader never
 * sees half a message - which an append-only log written by several processes at once
 * could not promise on Windows.
 *
 * A message goes to one member (`to: "worker-1"`) or to everyone (`to: "*"`). A reply
 * names the message it answers (`replyTo`), which is what lets team_ask wait for exactly
 * its answer. Each member keeps the ids it has already seen, so a message is delivered
 * once per recipient.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface TeamMessage {
	id: string;
	from: string;
	/** A member's name, or "*" for everyone. */
	to: string;
	text: string;
	/** Set on an answer: the id of the message it answers. */
	replyTo?: string;
	/** "ask": the sender is waiting for a reply. */
	kind: "info" | "ask" | "reply";
	time: string;
}

export const EVERYONE = "*";

/** Names: letters, digits, - and _; they end up in file names and session ids. */
export const MEMBER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export class Room {
	private readonly dir: string;
	private readonly seen = new Set<string>();

	constructor(
		teamDir: string,
		readonly me: string,
	) {
		this.dir = join(teamDir, "messages");
		mkdirSync(this.dir, { recursive: true });
	}

	post(to: string, text: string, kind: TeamMessage["kind"] = "info", replyTo?: string): TeamMessage {
		const time = new Date();
		const message: TeamMessage = {
			// Sortable by time, unique across processes.
			id: `${time.getTime().toString(36).padStart(9, "0")}-${randomBytes(4).toString("hex")}`,
			from: this.me,
			to,
			text,
			kind,
			time: time.toISOString(),
			...(replyTo ? { replyTo } : {}),
		};
		const file = join(this.dir, `${message.id}.json`);
		const temp = `${file}.${process.pid}.tmp`;
		writeFileSync(temp, JSON.stringify(message), "utf8");
		renameSync(temp, file);
		this.seen.add(message.id); // never deliver my own message back to me
		return message;
	}

	/** Messages for me (or everyone) that I have not seen yet, oldest first; marks them seen. */
	takeNew(filter: (message: TeamMessage) => boolean = () => true, limit = Number.POSITIVE_INFINITY): TeamMessage[] {
		let names: string[];
		try {
			names = readdirSync(this.dir).filter((name) => name.endsWith(".json"));
		} catch {
			return [];
		}
		const fresh: TeamMessage[] = [];
		for (const name of names.sort()) {
			const id = name.slice(0, -".json".length);
			if (this.seen.has(id)) continue;
			let message: TeamMessage;
			try {
				message = JSON.parse(readFileSync(join(this.dir, name), "utf8")) as TeamMessage;
			} catch {
				continue; // unreadable: try again next time
			}
			if (message.from === this.me || (message.to !== this.me && message.to !== EVERYONE)) {
				this.seen.add(id);
				continue;
			}
			if (!filter(message)) continue; // not for this taker; stays unseen for the next one
			this.seen.add(id);
			fresh.push(message);
			if (fresh.length >= limit) break;
		}
		return fresh;
	}

	/** Every message so far, for status views. */
	all(): TeamMessage[] {
		try {
			return readdirSync(this.dir)
				.filter((name) => name.endsWith(".json"))
				.sort()
				.flatMap((name) => {
					try {
						return [JSON.parse(readFileSync(join(this.dir, name), "utf8")) as TeamMessage];
					} catch {
						return [];
					}
				});
		} catch {
			return [];
		}
	}
}

export function formatMessage(message: TeamMessage): string {
	const to = message.to === EVERYONE ? "an alle" : `an ${message.to}`;
	const kind =
		message.kind === "ask"
			? " (wartet auf Antwort, team_reply mit dieser id)"
			: message.kind === "reply"
				? " (Antwort)"
				: "";
	return `[Team] Nachricht ${message.id} von ${message.from} ${to}${kind}:\n${message.text}`;
}

/** Waits for a message matching `filter`, polling the room; undefined on timeout or abort. */
export async function waitForMessage(
	room: Room,
	filter: (message: TeamMessage) => boolean,
	timeoutMs: number,
	signal?: AbortSignal,
	pollMs = 500,
): Promise<TeamMessage | undefined> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const [message] = room.takeNew(filter, 1);
		if (message) return message;
		if (signal?.aborted || Date.now() >= deadline) return undefined;
		await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
	}
}
