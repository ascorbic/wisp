import type { AssistantMessage, Message, ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	buildLedger,
	compactionHook,
	composeSummary,
	LEDGER_MAX_ENTRIES,
	serializeConversation,
} from "./compaction.js";

const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);

function user(text: string, timestamp = T0): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp };
}

function calls(timestamp: number, ...toolCalls: Array<Omit<ToolCall, "type">>): Message {
	return {
		role: "assistant",
		content: toolCalls.map((call) => ({ type: "toolCall" as const, ...call })),
		api: "cloudflare-ai",
		provider: "cloudflare",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp,
	} as AssistantMessage;
}

function result(toolCallId: string, toolName: string, text: string, isError = false): Message {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp: T0,
	};
}

/** Pi wraps a hook's summary like this when it places it, and the next compaction sees it as a user message. */
function placedSummary(summary: string): Message {
	return user(
		`The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`,
	);
}

describe("buildLedger", () => {
	it("lists action and record calls with their outcomes, oldest first, and skips reads", () => {
		const ledger = buildLedger([
			user('<event type="post">...</event>'),
			calls(
				T0 + 1000,
				{ id: "a", name: "get_user", arguments: { did: "did:plc:alice" } },
				{
					id: "b",
					name: "like",
					arguments: { subject: { uri: "at://did:plc:alice/app.bsky.feed.post/1", cid: "bafy1" } },
				},
			),
			result("a", "get_user", '{"found":true}'),
			result("b", "like", '{"uri":"at://did:plc:wisp/app.bsky.feed.like/3l"}'),
			calls(T0 + 2000, {
				id: "c",
				name: "log_interaction",
				arguments: {
					user_did: "did:plc:alice",
					direction: "outbound",
					type: "like",
					summary: "Liked her lichen post",
				},
			}),
			result("c", "log_interaction", '{"logged":true}'),
		]);

		expect(ledger.omitted).toBe(0);
		expect(ledger.entries).toEqual([
			'2026-12-08T12:00:01Z like {"subject":"at://did:plc:alice/app.bsky.feed.post/1"} → ok {"uri":"at://did:plc:wisp/app.bsky.feed.like/3l"}',
			'2026-12-08T12:00:02Z log_interaction {"user_did":"did:plc:alice","direction":"outbound","type":"like","summary":"Liked her lichen post"} → ok {"logged":true}',
		]);
	});

	it("records errors and calls whose result is not in the range", () => {
		const ledger = buildLedger([
			calls(
				T0,
				{ id: "a", name: "dm_admin", arguments: { message: "hi" } },
				{ id: "b", name: "journal", arguments: { topic: "t", content: "c" } },
			),
			result("a", "dm_admin", "<harness>\n[error] Network connection failed\n</harness>", true),
		]);

		expect(ledger.entries).toEqual([
			'2026-12-08T12:00:00Z dm_admin {"message":"hi"} → error: <harness> [error] Network connection failed </harness>',
			'2026-12-08T12:00:00Z journal {"topic":"t","content":"c"} → no result yet',
		]);
	});

	it("shortens long arguments and gives whole-document rewrites as a length", () => {
		const long = "x".repeat(400);
		const ledger = buildLedger([
			calls(
				T0,
				{ id: "a", name: "journal", arguments: { topic: "t", content: long } },
				{ id: "b", name: "update_scratchpad", arguments: { content: "y".repeat(5000) } },
			),
			result("a", "journal", '{"logged":true}'),
			result("b", "update_scratchpad", '{"updated":true}'),
		]);

		expect(ledger.entries[0]).toContain(`"content":"${"x".repeat(300)}… (400 chars)"`);
		expect(ledger.entries[1]).toBe(
			'2026-12-08T12:00:00Z update_scratchpad {"content":"(5000 chars)"} → ok {"updated":true}',
		);
	});

	it("carries the ledger of an earlier summary forward ahead of new entries", () => {
		const earlier = composeSummary("## People & Threads\n- (none)", {
			omitted: 4,
			entries: [
				'2026-12-07T09:00:00Z post {"text":"hello"} → ok {"uri":"at://did:plc:wisp/app.bsky.feed.post/1"}',
			],
		});
		const ledger = buildLedger([
			placedSummary(earlier),
			calls(T0, { id: "a", name: "follow", arguments: { subject: "did:plc:bob" } }),
			result("a", "follow", '{"uri":"at://did:plc:wisp/app.bsky.graph.follow/2"}'),
		]);

		expect(ledger.omitted).toBe(4);
		expect(ledger.entries).toEqual([
			'2026-12-07T09:00:00Z post {"text":"hello"} → ok {"uri":"at://did:plc:wisp/app.bsky.feed.post/1"}',
			'2026-12-08T12:00:00Z follow {"subject":"did:plc:bob"} → ok {"uri":"at://did:plc:wisp/app.bsky.graph.follow/2"}',
		]);
	});

	it("keeps the newest entries and counts the rest when over the limit", () => {
		const messages: Message[] = [];
		for (let i = 0; i < LEDGER_MAX_ENTRIES + 5; i++) {
			messages.push(
				calls(T0, { id: `c${i}`, name: "journal", arguments: { topic: `t${i}`, content: "c" } }),
			);
			messages.push(result(`c${i}`, "journal", '{"logged":true}'));
		}
		const ledger = buildLedger(messages);

		expect(ledger.omitted).toBe(5);
		expect(ledger.entries).toHaveLength(LEDGER_MAX_ENTRIES);
		expect(ledger.entries[0]).toContain('"topic":"t5"');
	});
});

describe("serializeConversation", () => {
	it("leaves the earlier ledger out of what the summarizer reads", () => {
		const earlier = composeSummary("## Open Items\n- Reply to Alice", {
			omitted: 0,
			entries: ['2026-12-07T09:00:00Z post {"text":"hello"} → ok {}'],
		});
		const text = serializeConversation([placedSummary(earlier), user('<dm from="matt">hi</dm>')]);

		expect(text).toContain("Reply to Alice");
		expect(text).toContain('<dm from="matt">hi</dm>');
		expect(text).not.toContain("action-ledger");
		expect(text).not.toContain('post {"text":"hello"}');
	});

	it("includes tool calls and results but not thinking", () => {
		const assistant = calls(T0, {
			id: "a",
			name: "like",
			arguments: { subject: { uri: "at://x", cid: "y" } },
		});
		(assistant as AssistantMessage).content.unshift({ type: "thinking", thinking: "secret plan" });
		const text = serializeConversation([assistant, result("a", "like", '{"uri":"at://z"}')]);

		expect(text).toContain('[Wisp tool calls]: like({"subject":{"uri":"at://x","cid":"y"}})');
		expect(text).toContain('[Tool result like]: {"uri":"at://z"}');
		expect(text).not.toContain("secret plan");
	});
});

describe("compactionHook", () => {
	const model = { provider: "cloudflare", id: "@cf/zai-org/glm-5.3" } as never;
	const messages = [
		user('<event type="post">Alice asked about lichen</event>'),
		calls(T0, {
			id: "a",
			name: "reply",
			arguments: {
				text: "A few millimetres a year",
				root: { uri: "at://did:plc:alice/app.bsky.feed.post/1", cid: "r" },
				parent: { uri: "at://did:plc:alice/app.bsky.feed.post/1", cid: "r" },
			},
		}),
		result("a", "reply", '{"uri":"at://did:plc:wisp/app.bsky.feed.post/9"}'),
	];

	function run(responses: Array<Partial<AssistantMessage>>) {
		const requests: Array<{ messages: Message[] }> = [];
		const api = {
			models: {
				async completeSimple(_model: unknown, context: { messages: Message[] }) {
					requests.push(context);
					const next = responses.shift()!;
					return { content: [], stopReason: "stop", ...next } as AssistantMessage;
				},
			},
		};
		const { beforeCompact } = compactionHook(model).handlers as {
			beforeCompact: (compaction: unknown, api: unknown, context: unknown) => Promise<unknown>;
		};
		const decision = beforeCompact(
			{ reason: "threshold", entries: [], messages, firstKept: 1 },
			api,
			{},
		) as Promise<{ kind: string; summary: string }>;
		return { decision, requests };
	}

	it("returns the model's summary followed by the ledger", async () => {
		const { decision, requests } = run([
			{ content: [{ type: "text", text: "## Open Items\n- (none)" }] },
		]);
		const { kind, summary } = await decision;

		expect(kind).toBe("summary");
		expect(summary.startsWith("## Open Items\n- (none)")).toBe(true);
		expect(summary).toContain(
			'reply {"text":"A few millimetres a year","root":"at://did:plc:alice/app.bsky.feed.post/1","parent":"at://did:plc:alice/app.bsky.feed.post/1"} → ok {"uri":"at://did:plc:wisp/app.bsky.feed.post/9"}',
		);
		const prompt = JSON.stringify(requests[0].messages);
		expect(prompt).toContain("Alice asked about lichen");
		expect(prompt).toContain("exactly as they appear");
	});

	it("retries a failed summary once, then keeps the ledger without a narrative", async () => {
		const { decision, requests } = run([
			{ stopReason: "error", errorMessage: "overloaded" },
			{ stopReason: "error", errorMessage: "still overloaded" },
		]);
		const { kind, summary } = await decision;

		expect(requests).toHaveLength(2);
		expect(kind).toBe("summary");
		expect(summary).toContain("still overloaded");
		expect(summary).toContain('→ ok {"uri":"at://did:plc:wisp/app.bsky.feed.post/9"}');
	});
});
