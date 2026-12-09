import { DatabaseSync } from "node:sqlite";
import { NodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../schema.js";
import { sqlOn } from "../db.js";
import { memoryTools, recentOutbound } from "./memory.js";

const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);
const ALICE = "did:plc:alice";
const BOB = "did:plc:bob";

let db: NodeSqliteDatabase;

const HANDLES: Record<string, string> = { "alice.test": ALICE, "bob.test": BOB };
let handles = { ...HANDLES };

const resolveHandle = async (handle: string) => handles[handle];

function tools() {
	return memoryTools(db, resolveHandle);
}

/** The memos of one tool call, which Pi keeps across a rerun of that call. */
function callApi(): ToolExecutionApi {
	const memos = new Map<string, unknown>();
	return {
		memo: async (name: string, ...rest: unknown[]) => {
			if (rest.length === 1) return memos.get(name);
			if (!memos.has(name)) memos.set(name, rest[0]);
			return memos.get(name);
		},
	} as unknown as ToolExecutionApi;
}

async function call(name: string, args: Record<string, unknown>, api = callApi()) {
	const tool = tools().find((candidate) => candidate.name === name)!;
	const result = await tool.execute(args as never, api, {} as Context);
	const [block] = (result as { output: Array<{ text: string }> }).output;
	return JSON.parse(block!.text);
}

async function addJournal(topic: string, content: string, createdAt: number) {
	await db.run(
		"INSERT INTO journal (topic, content, created_at) VALUES (?, ?, ?)",
		topic,
		content,
		createdAt,
	);
}

async function addUser(did: string, interactionCount: number, lastSeen: number) {
	await db.run(
		"INSERT INTO users (did, first_seen, last_seen, interaction_count) VALUES (?, ?, ?, ?)",
		did,
		T0,
		lastSeen,
		interactionCount,
	);
}

beforeEach(async () => {
	handles = { ...HANDLES };
	db = new NodeSqliteDatabase(new DatabaseSync(":memory:"));
	await migrate(db);
});

describe("search_memory", () => {
	beforeEach(async () => {
		await addJournal("moderation", "Reviewed the cut-block thread and the label.haus labeler", T0);
	});

	it("matches plain terms as FTS5 queries", async () => {
		const result = await search("moderation");
		expect(result.journal.map((entry: { topic: string }) => entry.topic)).toEqual(["moderation"]);
		expect(result.searchedAs).toBeUndefined();
	});

	it("matches dotted terms as phrases", async () => {
		const result = await search("label.haus");
		expect(result.journal).toHaveLength(1);
		expect(result.searchedAs).toBe('"label.haus"');
	});

	it("matches hyphenated terms as phrases", async () => {
		const result = await search("cut-block");
		expect(result.journal).toHaveLength(1);
		expect(result.searchedAs).toBe('"cut-block"');
	});

	it("shows journal times as ISO UTC", async () => {
		const result = await search("moderation");
		expect(result.journal[0].created_at).toBe("2026-12-08T12:00:00.000Z");
	});

	it("ranks older entries that match better above newer ones", async () => {
		await addJournal("lichen", "lichen lichen lichen symbiosis", T0 - 86_400_000 * 300);
		for (let day = 1; day <= 12; day++) {
			await addJournal(
				`day ${day}`,
				`a long entry about many things, one of them lichen, among others`,
				T0 + day,
			);
		}
		const result = await call("search_memory", { query: "lichen" });
		expect(result.journal).toHaveLength(10);
		expect(result.journal[0].topic).toBe("lichen");
		expect(result.journalTotal).toBe(13);
	});

	it("pages through journal matches", async () => {
		for (let day = 1; day <= 12; day++) {
			await addJournal(`day ${day}`, "tidepool", T0 + day * 1000);
		}
		const first = await call("search_memory", { query: "tidepool", order_by: "oldest", limit: 5 });
		const second = await call("search_memory", {
			query: "tidepool",
			order_by: "oldest",
			limit: 5,
			offset: 5,
		});
		expect(first.journal.map((entry: { topic: string }) => entry.topic)).toEqual([
			"day 1",
			"day 2",
			"day 3",
			"day 4",
			"day 5",
		]);
		expect(second.journal.map((entry: { topic: string }) => entry.topic)).toEqual([
			"day 6",
			"day 7",
			"day 8",
			"day 9",
			"day 10",
		]);
	});

	it("orders journal matches newest first", async () => {
		await addJournal("tidepool old", "tidepool", T0 - 1000);
		await addJournal("tidepool new", "tidepool", T0 + 1000);
		const result = await call("search_memory", { query: "tidepool", order_by: "newest" });
		expect(result.journal.map((entry: { topic: string }) => entry.topic)).toEqual([
			"tidepool new",
			"tidepool old",
		]);
	});

	function search(query: string) {
		return call("search_memory", { query });
	}
});

describe("search_memory users", () => {
	const notes = `${"Met at a tidepool meetup. ".repeat(40)}Writes about lichen. ${"Likes long walks. ".repeat(40)}`;

	beforeEach(async () => {
		for (let i = 1; i <= 4; i++) {
			await addUser(`did:plc:user${i}`, 1, T0);
			await db.run(
				"UPDATE users SET handle = ?, profile = ? WHERE did = ?",
				`user${i}.test`,
				notes,
				`did:plc:user${i}`,
			);
		}
	});

	it("returns an excerpt of the notes around the match", async () => {
		const result = await call("search_memory", { query: "lichen" });
		const [first] = result.users;
		expect(first).toMatchObject({ handle: expect.stringMatching(/^user\d\.test$/) });
		expect(first).not.toHaveProperty("profile");
		expect(first.notes_excerpt).toContain("lichen");
		expect(first.notes_excerpt.length).toBeLessThan(notes.length / 4);
	});

	it("limits the users returned", async () => {
		const two = await call("search_memory", { query: "lichen", users_limit: 2 });
		const none = await call("search_memory", { query: "lichen", users_limit: 0 });
		expect(two.users).toHaveLength(2);
		expect(none.users).toEqual([]);
	});
});

describe("recentOutbound", () => {
	it("lists outbound interactions across users, newest first, with UTC times", async () => {
		await addUser(ALICE, 1, T0);
		await addUser(BOB, 2, T0);
		for (const [did, direction, at] of [
			[ALICE, "outbound", T0],
			[BOB, "inbound", T0 + 1000],
			[BOB, "outbound", T0 + 2000],
		] as const) {
			await db.run(
				"INSERT INTO interactions (user_did, direction, type, summary, created_at) VALUES (?, ?, ?, ?, ?)",
				did,
				direction,
				"reply",
				`${direction} with ${did}`,
				at,
			);
		}
		const rows = await recentOutbound(sqlOn(db), 10);
		expect(rows.map((row) => [row.user_did, row.created_at])).toEqual([
			[BOB, "2026-12-08T12:00:02.000Z"],
			[ALICE, "2026-12-08T12:00:00.000Z"],
		]);
	});
});

describe("handles", () => {
	it("looks a user up by handle", async () => {
		await addUser(ALICE, 1, T0);
		const result = await call("get_user", { did: "@alice.test" });
		expect(result).toMatchObject({ found: true, user: { did: ALICE } });
	});

	it("reports the DID of a handle it has no memory of", async () => {
		const result = await call("get_user", { did: "bob.test" });
		expect(result).toEqual({ found: false, did: BOB });
	});

	it("explains a handle that does not resolve", async () => {
		const tool = tools().find((candidate) => candidate.name === "get_user")!;
		await expect(
			tool.execute({ did: "nobody.test" } as never, callApi(), {} as Context),
		).rejects.toThrow("No account has the handle nobody.test");
	});

	it("logs an interaction, notes and tier against a handle's DID", async () => {
		await call("log_interaction", {
			user_did: "alice.test",
			direction: "inbound",
			type: "reply",
			uri: "at://alice.test/app.bsky.feed.post/3abc",
			summary: "Said hello",
		});
		await call("update_user_notes", { did: "alice.test", notes: "Likes lichen" });
		await call("set_user_tier", { did: "alice.test", tier: "friend" });
		const result = await call("get_user", { did: ALICE });
		expect(result.user).toMatchObject({
			profile: "Likes lichen",
			tier: "friend",
			interaction_count: 1,
		});
		expect(result.recentInteractions[0]).toMatchObject({
			user_did: ALICE,
			uri: `at://${ALICE}/app.bsky.feed.post/3abc`,
			summary: "Said hello",
		});
	});

	it("reports notes and tier for a user it has no row for as not updated", async () => {
		expect(await call("update_user_notes", { did: "bob.test", notes: "x" })).toEqual({
			updated: false,
			did: BOB,
		});
		expect(await call("set_user_tier", { did: BOB, tier: "friend" })).toEqual({
			updated: false,
			did: BOB,
		});
	});

	it("keeps acting on the first DID when a rerun call's handle now resolves elsewhere", async () => {
		await addUser(ALICE, 1, T0);
		await addUser(BOB, 1, T0);
		const api = callApi();
		await call("update_user_notes", { did: "alice.test", notes: "Likes lichen" }, api);
		handles["alice.test"] = BOB;
		await call("update_user_notes", { did: "alice.test", notes: "Likes lichen" }, api);
		expect((await call("get_user", { did: BOB })).user.profile).toBeNull();
	});

	it("logs a rerun call once even when the handle no longer resolves", async () => {
		const api = callApi();
		const args = {
			user_did: "alice.test",
			direction: "inbound",
			type: "reply",
			summary: "Said hello",
		};
		await call("log_interaction", args, api);
		delete handles["alice.test"];
		expect(await call("log_interaction", args, api)).toEqual({ logged: true, user_did: ALICE });
		const [{ total }] = await db.all<{ total: number }>(
			"SELECT COUNT(*) AS total FROM interactions",
		);
		expect(total).toBe(1);
	});

	it("moves an interaction to a user given by handle", async () => {
		await addUser(ALICE, 1, T0);
		await db.run(
			"INSERT INTO interactions (user_did, direction, type, summary, created_at) VALUES (?, ?, ?, ?, ?)",
			ALICE,
			"inbound",
			"reply",
			"Said hello",
			T0,
		);
		const [{ id }] = await db.all<{ id: number }>("SELECT id FROM interactions");
		const result = await call("correct_interaction", { id, user_did: "bob.test" });
		expect(result.interaction.user_did).toBe(BOB);
	});
});

describe("timestamps", () => {
	it("shows user and interaction times as ISO UTC", async () => {
		await addUser(ALICE, 1, T0);
		await db.run(
			"INSERT INTO interactions (user_did, direction, type, summary, created_at) VALUES (?, ?, ?, ?, ?)",
			ALICE,
			"inbound",
			"reply",
			"Said hello",
			T0,
		);
		const result = await call("get_user", { did: ALICE });
		expect(result.user.first_seen).toBe("2026-12-08T12:00:00.000Z");
		expect(result.user.last_seen).toBe("2026-12-08T12:00:00.000Z");
		expect(result.recentInteractions[0].created_at).toBe("2026-12-08T12:00:00.000Z");
		expect(result.recentInteractions[0]).not.toHaveProperty("tool_call");
	});

	it("shows user list times as ISO UTC", async () => {
		await addUser(ALICE, 1, T0);
		const result = await call("query_users", {});
		expect(result.users[0].last_seen).toBe("2026-12-08T12:00:00.000Z");
	});

	it("shows note times as ISO UTC", async () => {
		await db.run(
			"INSERT INTO notes_to_self (topic, content, created_at) VALUES (?, ?, ?)",
			"lichen",
			"Read about lichen",
			T0,
		);
		const result = await call("get_notes_to_self", {});
		expect(result.notes[0].created_at).toBe("2026-12-08T12:00:00.000Z");
		expect(result.notes[0].completed_at).toBeNull();
	});
});

describe("correct_interaction", () => {
	async function logToAlice() {
		await addUser(ALICE, 3, T0);
		await db.run(
			"INSERT INTO interactions (user_did, direction, type, summary, created_at) VALUES (?, ?, ?, ?, ?)",
			ALICE,
			"inbound",
			"reply",
			"Asked about tidepools",
			T0 + 5000,
		);
		const [row] = await db.all<{ id: number }>("SELECT id FROM interactions");
		return row!.id;
	}

	async function user(did: string) {
		return db.get<{ interaction_count: number; last_seen: number }>(
			"SELECT interaction_count, last_seen FROM users WHERE did = ?",
			did,
		);
	}

	it("moves an interaction to the right user and fixes both counts", async () => {
		const id = await logToAlice();
		const result = await call("correct_interaction", { id, user_did: BOB });
		expect(result.interaction).toMatchObject({
			id,
			user_did: BOB,
			summary: "Asked about tidepools",
			created_at: "2026-12-08T12:00:05.000Z",
		});
		expect((await user(ALICE))?.interaction_count).toBe(2);
		expect(await user(BOB)).toEqual({ interaction_count: 1, last_seen: T0 + 5000 });
	});

	it("changes the summary, type and direction", async () => {
		const id = await logToAlice();
		const result = await call("correct_interaction", {
			id,
			summary: "Asked about rock pools",
			type: "mention",
			direction: "outbound",
		});
		expect(result.interaction).toMatchObject({
			user_did: ALICE,
			summary: "Asked about rock pools",
			type: "mention",
			direction: "outbound",
		});
		expect((await user(ALICE))?.interaction_count).toBe(3);
	});

	it("changes counts once when run again", async () => {
		const id = await logToAlice();
		await call("correct_interaction", { id, user_did: BOB });
		await call("correct_interaction", { id, user_did: BOB });
		expect((await user(ALICE))?.interaction_count).toBe(2);
		expect((await user(BOB))?.interaction_count).toBe(1);
	});

	it("leaves the user and summary alone when given empty strings", async () => {
		const id = await logToAlice();
		const result = await call("correct_interaction", { id, user_did: "", summary: "", type: "dm" });
		expect(result.interaction).toMatchObject({
			user_did: ALICE,
			summary: "Asked about tidepools",
			type: "dm",
		});
		expect((await user(ALICE))?.interaction_count).toBe(3);
	});

	it("reports an interaction that does not exist", async () => {
		const tool = tools().find((candidate) => candidate.name === "correct_interaction")!;
		const result = (await tool.execute(
			{ id: 999, summary: "x" } as never,
			callApi(),
			{} as Context,
		)) as {
			isError?: boolean;
			output: Array<{ text: string }>;
		};
		expect(result.isError).toBe(true);
		expect(result.output[0]!.text).toContain("999");
	});
});

describe("interaction_stats", () => {
	const HOUR = 3_600_000;

	beforeEach(async () => {
		vi.useFakeTimers({ now: T0 });
		await addUser(ALICE, 5, T0);
		await addUser(BOB, 1, T0);
		for (const [did, direction, type, at] of [
			[ALICE, "inbound", "reply", T0 - 1 * HOUR],
			[ALICE, "outbound", "like", T0 - 2 * HOUR],
			[ALICE, "outbound", "like", T0 - 5 * HOUR],
			[ALICE, "outbound", "reply", T0 - 30 * HOUR],
			[ALICE, "inbound", "mention", T0 - 50 * HOUR],
			[BOB, "outbound", "like", T0 - 1 * HOUR],
		] as const) {
			await db.run(
				"INSERT INTO interactions (user_did, direction, type, summary, created_at) VALUES (?, ?, ?, ?, ?)",
				did,
				direction,
				type,
				`${direction} ${type}`,
				at,
			);
		}
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("counts one account's interactions by direction and type over 4 and 24 hours", async () => {
		const result = await call("interaction_stats", { user_did: ALICE });
		expect(result).toEqual({
			did: ALICE,
			windows: [
				{
					hours: 4,
					since: "2026-12-08T08:00:00.000Z",
					inbound: { reply: 1 },
					outbound: { like: 1 },
				},
				{
					hours: 24,
					since: "2026-12-07T12:00:00.000Z",
					inbound: { reply: 1 },
					outbound: { like: 2 },
				},
			],
			lastInbound: "2026-12-08T11:00:00.000Z",
			lastOutbound: "2026-12-08T10:00:00.000Z",
		});
	});

	it("adds a window of the hours asked for", async () => {
		const result = await call("interaction_stats", { user_did: ALICE, hours: 72 });
		expect(result.windows.map((window: { hours: number }) => window.hours)).toEqual([4, 24, 72]);
		expect(result.windows[2]).toMatchObject({
			inbound: { reply: 1, mention: 1 },
			outbound: { like: 2, reply: 1 },
		});
	});

	it("takes a handle", async () => {
		const result = await call("interaction_stats", { user_did: "@alice.test" });
		expect(result.did).toBe(ALICE);
		expect(result.windows[0].outbound).toEqual({ like: 1 });
	});

	it("reports an account with no interactions as empty windows", async () => {
		const result = await call("interaction_stats", { user_did: "did:plc:nobody" });
		expect(result.windows[1]).toMatchObject({ inbound: {}, outbound: {} });
		expect(result.lastInbound).toBeNull();
		expect(result.lastOutbound).toBeNull();
	});
});

describe("update_note", () => {
	beforeEach(async () => {
		await db.run(
			"INSERT INTO notes_to_self (topic, content, created_at) VALUES (?, ?, ?)",
			"queue",
			"line one\nstale line",
			T0,
		);
	});

	it("rewrites a note's content in place, keeping its id, topic and creation time", async () => {
		expect(await call("update_note", { id: 1, content: "line one\nfixed line" })).toEqual({
			updated: true,
		});
		const { notes } = await call("get_notes_to_self", {});
		expect(notes).toEqual([
			expect.objectContaining({
				id: 1,
				topic: "queue",
				content: "line one\nfixed line",
				created_at: "2026-12-08T12:00:00.000Z",
			}),
		]);
	});

	it("changes the topic when one is given", async () => {
		await call("update_note", { id: 1, content: "c", topic: "queue v2" });
		const { notes } = await call("get_notes_to_self", {});
		expect(notes[0]).toMatchObject({ topic: "queue v2", content: "c" });
	});

	it("keeps the topic when given an empty one", async () => {
		await call("update_note", { id: 1, content: "c", topic: "" });
		const { notes } = await call("get_notes_to_self", {});
		expect(notes[0]).toMatchObject({ topic: "queue", content: "c" });
	});

	it("reports a note that doesn't exist", async () => {
		const tool = tools().find((candidate) => candidate.name === "update_note")!;
		const result = await tool.execute({ id: 99, content: "x" } as never, callApi(), {} as Context);
		expect(result).toMatchObject({ isError: true });
	});
});
