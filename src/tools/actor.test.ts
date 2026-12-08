import { describe, expect, it } from "vitest";
import { toDid, toDidUri } from "./actor.js";

const resolve = async (handle: string) => {
	if (handle === "alice.test") return "did:plc:alice";
	if (handle === "down.test") throw new Error("the AppView answered 503");
	return undefined;
};

describe("toDid", () => {
	it("passes a DID through", async () => {
		expect(await toDid("did:plc:bob", resolve)).toBe("did:plc:bob");
		expect(await toDid("did:web:example.com%3A8080", resolve)).toBe("did:web:example.com%3A8080");
	});

	it("resolves a handle, with or without @ and in any case", async () => {
		expect(await toDid("alice.test", resolve)).toBe("did:plc:alice");
		expect(await toDid("@Alice.Test", resolve)).toBe("did:plc:alice");
		expect(await toDid("  alice.test ", resolve)).toBe("did:plc:alice");
	});

	it("says when no account has the handle", async () => {
		await expect(toDid("nobody.test", resolve)).rejects.toThrow(
			"No account has the handle nobody.test. Check it, or pass a DID.",
		);
	});

	it("says when the lookup itself failed, without blaming the handle", async () => {
		await expect(toDid("down.test", resolve)).rejects.toThrow(
			"Could not look up the handle down.test just now (the AppView answered 503). Try again later, or pass a DID.",
		);
	});

	it("rejects input that is neither a DID nor a handle", async () => {
		await expect(toDid("at://did:plc:bob", resolve)).rejects.toThrow(
			'"at://did:plc:bob" is neither a DID nor a handle.',
		);
		await expect(toDid("alice", resolve)).rejects.toThrow('"alice" is neither a DID nor a handle.');
	});
});

describe("toDidUri", () => {
	it("passes a URI with a DID through", async () => {
		const uri = "at://did:plc:bob/app.bsky.feed.post/3abc";
		expect(await toDidUri(uri, resolve)).toBe(uri);
	});

	it("replaces a handle in the URI with its DID", async () => {
		expect(await toDidUri("at://alice.test/app.bsky.feed.post/3abc", resolve)).toBe(
			"at://did:plc:alice/app.bsky.feed.post/3abc",
		);
	});

	it("leaves a string that is not an AT URI alone", async () => {
		expect(await toDidUri("https://bsky.app/profile/alice.test", resolve)).toBe(
			"https://bsky.app/profile/alice.test",
		);
	});
});
