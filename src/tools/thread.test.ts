import { describe, expect, it } from "vitest";
import { replyRefs } from "./thread.js";

const ROOT = { uri: "at://did:plc:alice/app.bsky.feed.post/3root", cid: "bafyroot" };
const POST = { uri: "at://did:plc:bob/app.bsky.feed.post/3post", cid: "bafypost" };

describe("replyRefs", () => {
	it("makes a top-level post both root and parent", () => {
		expect(replyRefs({ ...POST, value: { text: "hello" } })).toEqual({ root: POST, parent: POST });
	});

	it("keeps the thread root of a post that is itself a reply", () => {
		const value = { text: "hello", reply: { root: ROOT, parent: ROOT } };
		expect(replyRefs({ ...POST, value })).toEqual({ root: ROOT, parent: POST });
	});

	it("treats a reply with no root as top-level", () => {
		const value = { text: "hello", reply: { parent: ROOT } };
		expect(replyRefs({ ...POST, value })).toEqual({ root: POST, parent: POST });
	});
});
