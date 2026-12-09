import { describe, expect, it } from "vitest";
import { ACCEPT_LABELERS, labelNames } from "./labels.js";
import { buildTimelineCheckPrompt, formatContext } from "./prompt.js";

const ALICE = "did:plc:alice";
const HAILEY = "did:plc:saslbwamakedc4h6c5bmshvz";
const BOTTAGS = "did:plc:cdkysjo2taj2jpy3qoostthu";
const BLUESKY = "did:plc:ar7c4by46qjdydhdevvrndac";

describe("labelNames", () => {
	it("names each label by its labeler", () => {
		expect(
			labelNames(
				[
					{ src: HAILEY, val: "ai-agent" },
					{ src: BOTTAGS, val: "bot-reply" },
					{ src: BLUESKY, val: "spam" },
				],
				ALICE,
			),
		).toEqual(["hailey:ai-agent", "bottags:bot-reply", "bluesky:spam"]);
	});

	it("marks an account's own labels as self", () => {
		expect(labelNames([{ src: ALICE, val: "!no-unauthenticated" }], ALICE)).toEqual([
			"self:!no-unauthenticated",
		]);
	});

	it("gives other labelers by DID", () => {
		expect(labelNames([{ src: "did:plc:other", val: "x" }], ALICE)).toEqual(["did:plc:other:x"]);
	});

	it("is empty without labels", () => {
		expect(labelNames(undefined, ALICE)).toEqual([]);
	});
});

describe("ACCEPT_LABELERS", () => {
	it("asks for all three labelers", () => {
		expect(ACCEPT_LABELERS.split(", ").sort()).toEqual([BLUESKY, BOTTAGS, HAILEY].sort());
	});
});

describe("labels in prompts", () => {
	it("shows post and author labels on timeline posts", () => {
		const prompt = buildTimelineCheckPrompt([
			{
				uri: "at://did:plc:alice/app.bsky.feed.post/1",
				cid: "c1",
				author: { did: ALICE, handle: "alice.test" },
				text: "hello",
				labels: ["bottags:bottag-toplevel"],
				authorLabels: ["hailey:ai-agent"],
			},
		]);
		expect(prompt).toContain('labels="bottags:bottag-toplevel"');
		expect(prompt).toContain('author-labels="hailey:ai-agent"');
	});

	it("shows labels in the event's thread and the author's profile", () => {
		const context = formatContext({
			thread: {
				post: {
					uri: "at://did:plc:alice/app.bsky.feed.post/1",
					cid: "c1",
					author: { did: ALICE, handle: "alice.test", labels: [{ src: HAILEY, val: "ai-agent" }] },
					record: { text: "hello" },
					labels: [{ src: BOTTAGS, val: "bot-reply" }],
				},
			},
			authorProfile: {
				did: ALICE,
				handle: "alice.test",
				labels: [{ src: BOTTAGS, val: "undisclosed-bot" }],
			},
		});
		expect(context).toContain(
			"alice.test: hello [at://did:plc:alice/app.bsky.feed.post/1 c1] labels=bottags:bot-reply author-labels=hailey:ai-agent",
		);
		expect(context).toContain('labels="bottags:undisclosed-bot"');
	});
});
