import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type AssistantMessage,
	type Message,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	collapseSystemMessages,
	getCurrentSystemPrompt,
	normalizeContext,
} from "@earendil-works/pi-ai/utils/transcript";
import {
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	MemoryStorage,
	section,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { contextTokens, stablePromptHook, stabilize } from "./stable-prompt.js";
import { json } from "./tools/result.js";

const context = BACKGROUND_CONTEXT;
const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);

function user(text: string): Message {
	return { role: "user", content: text, timestamp: T0 };
}

function texts(messages: readonly Message[]): string[] {
	return messages.map((message) =>
		typeof message.content === "string"
			? message.content
			: message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
	);
}

describe("stabilize", () => {
	const tool = {
		name: "echo",
		description: "Echo",
		parameters: { type: "object", properties: {} },
	};

	it("keeps the first system message and turns later section changes into update messages in place", () => {
		const messages: Message[] = [
			{
				role: "system",
				content: "",
				sections: { pad: "<pad>\none\n</pad>" },
				toolsAdded: [tool],
				timestamp: T0,
			},
			user("hello"),
			{ role: "system", content: "", sections: { pad: "<pad>\ntwo\n</pad>" }, timestamp: T0 + 1 },
			user("again"),
		];

		const result = stabilize(messages);

		expect(result[0]).toBe(messages[0]);
		expect(result.slice(1).map((message) => message.role)).toEqual(["user", "user", "user"]);
		expect(texts(result.slice(1))).toEqual([
			"hello",
			'<system-update>\nUpdated system prompt section "pad":\n\n<pad>\ntwo\n</pad>\n</system-update>',
			"again",
		]);
	});

	it("keeps a later system message's tool changes as a system message with no text", () => {
		const messages: Message[] = [
			{ role: "system", content: "", sections: { pad: "<pad>\none\n</pad>" }, timestamp: T0 },
			user("hello"),
			{
				role: "system",
				content: "",
				sections: { pad: null },
				toolsAdded: [tool],
				toolsRemoved: [{ name: "old" }],
				timestamp: T0 + 1,
			},
		];

		const result = stabilize(messages);

		expect(result).toHaveLength(4);
		expect(result[2]).toEqual({
			role: "system",
			content: "",
			toolsAdded: [tool],
			toolsRemoved: [{ name: "old" }],
			timestamp: T0 + 1,
		});
		expect(texts([result[3]!])).toEqual([
			'<system-update>\nRemoved system prompt section "pad".\n</system-update>',
		]);
		expect(
			getCurrentSystemPrompt(
				collapseSystemMessages(normalizeContext({ messages: result })).messages,
			),
		).toBe("<pad>\none\n</pad>");
	});

	it("leaves a transcript with no later system messages as it is", () => {
		const messages: Message[] = [
			{ role: "system", content: "", sections: { pad: "<pad>\none\n</pad>" }, timestamp: T0 },
			user("hello"),
		];
		expect(stabilize(messages)).toEqual(messages);
	});
});

describe("contextTokens", () => {
	function response(totalTokens: number, timestamp: number): AssistantMessage {
		const message = fauxAssistantMessage(fauxText("ok"));
		return { ...message, usage: { ...message.usage, totalTokens }, timestamp };
	}

	const summary: Message = {
		role: "user",
		content: [
			{
				type: "text",
				text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\n## Summary\n</summary>",
			},
		],
		timestamp: T0 + 10,
	};
	const after = user("x".repeat(350));

	it("counts the newest response's usage and estimates the messages after it", () => {
		expect(
			contextTokens([user("a"), response(1_000, T0 + 1), response(5_000, T0 + 2), after]),
		).toBe(5_000 + estimateMessageTokens(after));
	});

	it("estimates every message when the only responses were kept from before a summary", () => {
		const kept = response(120_000, T0 + 5);
		const messages = [summary, kept, after];
		expect(contextTokens(messages)).toBe(
			messages.reduce((tokens, message) => tokens + estimateMessageTokens(message), 0),
		);
	});

	it("counts a response made after the summary", () => {
		expect(
			contextTokens([summary, response(120_000, T0 + 5), response(30_000, T0 + 20), after]),
		).toBe(30_000 + estimateMessageTokens(after));
	});
});

describe("stablePromptHook", () => {
	let harness: Harness | undefined;

	afterEach(async () => {
		await harness?.close(context);
		harness = undefined;
	});

	async function open(maxTurns: number | undefined, keepRecentTokens = 20_000, compactAt?: number) {
		const faux = fauxProvider({ models: [{ id: "faux", contextWindow: 200_000 }] });
		const models = createModels();
		models.setProvider(faux.provider);
		let pad = "one";
		const requests: TranscriptContext[] = [];
		const registry = createRegistry();
		registry.install(
			defineExtension({
				name: "test",
				tools: [
					defineTool({
						name: "set_pad",
						description: "Set the pad",
						parameters: obj({ text: str() }),
						replay: "safe",
						async execute({ text }) {
							pad = text;
							return json({ set: true });
						},
					}),
				],
				hooks: [stablePromptHook(compactAt)],
				sections: [section("pad", () => pad)],
			}),
		);
		harness = await Harness.open(
			new MemoryStorage(),
			{ models, registry, settings: { compaction: { keepRecentTokens } } },
			context,
		);
		const model = faux.getModel();
		const root = await harness.root(context, {
			agent: {
				model: { provider: model.provider, modelId: model.id },
				...(maxTurns === undefined ? {} : { maxTurns }),
			},
		});
		const capture = (reply: AssistantMessage) => (request: TranscriptContext) => {
			requests.push(request);
			return reply;
		};
		return { faux, root, requests, capture };
	}

	const prompt = (request: TranscriptContext) =>
		getCurrentSystemPrompt(collapseSystemMessages(request).messages);
	const last = (request: TranscriptContext) => texts(request.messages.slice(-1))[0];

	it("holds the system prompt still across a run and reports changes and the round as messages", async () => {
		const { faux, root, requests, capture } = await open(5, undefined, 150_000);
		faux.setResponses([
			capture(
				fauxAssistantMessage(fauxToolCall("set_pad", { text: "two" }), { stopReason: "toolUse" }),
			),
			capture(fauxAssistantMessage(fauxText("done"))),
		]);

		const settled = await (
			await root.submit({ type: "input", content: "go" }, context)
		).wait(context);

		expect(settled.status).toBe("done");
		expect(requests).toHaveLength(2);
		expect(prompt(requests[1]!)).toBe(prompt(requests[0]!));
		expect(prompt(requests[0]!)).toBe("<pad>\none\n</pad>");
		const meter = (tokens: number) =>
			`Context: about ${tokens.toLocaleString("en-US")} tokens of 150,000. Past 150,000, older history is summarized.`;
		const sent = (request: TranscriptContext) => contextTokens(request.messages.slice(0, -1));
		expect(last(requests[0]!)).toBe(
			`<run>\nTool round 1 of 5.\n${meter(sent(requests[0]!))}\n</run>`,
		);
		expect(last(requests[1]!)).toBe(
			`<run>\nTool round 2 of 5.\n${meter(sent(requests[1]!))}\n</run>`,
		);
		expect(sent(requests[1]!)).toBeGreaterThan(sent(requests[0]!));
		const updates = texts(requests[1]!.messages).filter((text) =>
			text.startsWith("<system-update>"),
		);
		expect(updates).toEqual([
			'<system-update>\nUpdated system prompt section "pad":\n\n<pad>\ntwo\n</pad>\n</system-update>',
		]);
		expect(texts(requests[1]!.messages).filter((text) => text.startsWith("<run>"))).toHaveLength(1);
	});

	it("rebases the system prompt on the current sections at compaction, then holds it again", async () => {
		const { faux, root, requests, capture } = await open(5, 40);
		const setPad = (text: string, answer: string) => [
			capture(fauxAssistantMessage(fauxToolCall("set_pad", { text }), { stopReason: "toolUse" })),
			capture(fauxAssistantMessage(fauxText(answer))),
		];
		faux.setResponses(setPad("two", "done"));
		await (await root.submit({ type: "input", content: "first" }, context)).wait(context);
		faux.setResponses(setPad("three", "done again"));
		await (await root.submit({ type: "input", content: "second" }, context)).wait(context);

		faux.setResponses([fauxAssistantMessage(fauxText("## Summary\nThe pad was set twice."))]);
		const compaction = await harness!.waitForTask(await root.compact(undefined, context), context);
		expect(compaction.state).toMatchObject({ outcome: { status: "completed" } });

		faux.setResponses(setPad("four", "ok"));
		await (await root.submit({ type: "input", content: "third" }, context)).wait(context);

		const [rebased, changed] = requests.slice(-2) as [TranscriptContext, TranscriptContext];
		expect(texts(rebased.messages)).toContain("second");
		expect(prompt(rebased)).toBe("<pad>\nthree\n</pad>");
		expect(texts(rebased.messages).filter((text) => text.startsWith("<system-update>"))).toEqual(
			[],
		);
		expect(prompt(changed)).toBe("<pad>\nthree\n</pad>");
		expect(texts(changed.messages).filter((text) => text.startsWith("<system-update>"))).toEqual([
			'<system-update>\nUpdated system prompt section "pad":\n\n<pad>\nfour\n</pad>\n</system-update>',
		]);
	});

	it("leaves out the round when the conversation has no turn limit", async () => {
		const { faux, root, requests, capture } = await open(undefined);
		faux.setResponses([capture(fauxAssistantMessage(fauxText("hi")))]);
		await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
		expect(last(requests[0]!)).toBe("go");
	});
});
