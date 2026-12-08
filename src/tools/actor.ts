import { isDid, isHandle } from "@atcute/lexicons/syntax";

/** Resolves a handle to the DID that claims it, or undefined when no account does. Throws when the lookup itself fails. */
export type ResolveHandle = (handle: string) => Promise<string | undefined>;

/** A DID as given, or the DID a handle (with or without a leading @) resolves to. */
export async function toDid(actor: string, resolveHandle: ResolveHandle): Promise<string> {
	const trimmed = actor.trim().replace(/^@/, "");
	if (isDid(trimmed)) return trimmed;
	const handle = trimmed.toLowerCase();
	if (!isHandle(handle)) throw new Error(`${JSON.stringify(actor)} is neither a DID nor a handle.`);
	let did: string | undefined;
	try {
		did = await resolveHandle(handle);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Could not look up the handle ${handle} just now (${reason}). Try again later, or pass a DID.`,
		);
	}
	if (!did) throw new Error(`No account has the handle ${handle}. Check it, or pass a DID.`);
	return did;
}

/** An AT URI with any handle in its authority replaced by that handle's DID. */
export async function toDidUri(uri: string, resolveHandle: ResolveHandle): Promise<string> {
	const trimmed = uri.trim();
	const match = /^at:\/\/([^/]+)(.*)$/.exec(trimmed);
	if (!match) return uri;
	const [, authority, rest] = match;
	if (isDid(authority!)) return trimmed;
	return `at://${await toDid(authority!, resolveHandle)}${rest}`;
}
