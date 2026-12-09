import { env } from "cloudflare:workers";
import { Client, CredentialManager, ok } from "@atcute/client";
import type { Did } from "@atcute/lexicons";
import type {} from "@atcute/bluesky";
import type {} from "@atcute/atproto";
import { ACCEPT_LABELERS } from "./labels.js";

export interface Bluesky {
	rpc: Client;
	chatRpc: Client;
	did: Did;
}

let session: Promise<Bluesky> | undefined;

/** The logged-in Bluesky clients, logging in on first use. A failed login is retried by the next call. */
export function bluesky(): Promise<Bluesky> {
	session ??= login().catch((error) => {
		session = undefined;
		throw error;
	});
	return session;
}

async function login(): Promise<Bluesky> {
	const credentialManager = new CredentialManager({ service: `https://${env.BSKY_PDS}` });
	await credentialManager.login({ identifier: env.BSKY_HANDLE, password: env.BSKY_PASSWORD });
	const rpc = new Client({
		handler: (pathname, init) => {
			const headers = new Headers(init.headers);
			if (!headers.has("atproto-accept-labelers")) {
				headers.set("atproto-accept-labelers", ACCEPT_LABELERS);
			}
			return credentialManager.handle(pathname, { ...init, headers });
		},
	});
	const chatRpc = new Client({
		handler: credentialManager,
		proxy: { did: "did:web:api.bsky.chat" as Did, serviceId: "#bsky_chat" },
	});
	const { did } = await ok(rpc.get("com.atproto.server.getSession"));
	return { rpc, chatRpc, did };
}
