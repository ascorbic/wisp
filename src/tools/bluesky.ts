import { env } from "cloudflare:workers";
import type { Client } from "@atcute/client";
import { ok } from "@atcute/client";
import type { Did, Nsid, ResourceUri } from "@atcute/lexicons";
import { parseCanonicalResourceUri } from "@atcute/lexicons/syntax";
import { tokenize, type Token } from "@atcute/bluesky-richtext-parser";
import RichtextBuilder from "@atcute/bluesky-richtext-builder";
import { getPdsEndpoint, type DidDocument } from "@atcute/identity";
import * as TID from "@atcute/tid";
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str, unknown, map } from "@earendil-works/pi-schema";
import type { Bluesky } from "../bluesky.js";
import { setState, type Sql } from "../db.js";
import { toDid, toDidUri } from "./actor.js";
import { recentOutbound } from "./memory.js";
import { json, toolError } from "./result.js";
import { replyRefs } from "./thread.js";
import { labelNames, type Label } from "../labels.js";

const POST_MAX_GRAPHEMES = 300;
const DM_MAX_GRAPHEMES = 1000;
const RELATIONSHIPS_MAX_ACTORS = 30;

const strongRef = (description: string) =>
	obj(
		{
			uri: str({ description: "AT URI of the record (with a DID or a handle)" }),
			cid: str({ description: "CID of the record" }),
		},
		{ description },
	);

/** Extract plain text from a token tree (strips formatting markers) */
function extractText(tokens: Token[]): string {
	let out = "";
	for (const t of tokens) {
		if ("children" in t) {
			out += extractText(t.children);
		} else if (t.type === "escape") {
			out += t.escaped;
		} else {
			out += t.raw;
		}
	}
	return out;
}

/** Tokenize plain text and build facets for mentions, links, and hashtags. Resolves @handles to DIDs. */
async function buildRichText(
	text: string,
	rpc: Client,
): Promise<{
	text: string;
	facets?: ReturnType<RichtextBuilder["build"]>["facets"];
}> {
	const tokens = tokenize(text);

	const hasFacets = tokens.some(
		(t) => t.type === "mention" || t.type === "autolink" || t.type === "link" || t.type === "topic",
	);
	if (!hasFacets) return { text };

	const builder = new RichtextBuilder();

	for (const token of tokens) {
		switch (token.type) {
			case "mention": {
				try {
					const profile = await ok(
						rpc.get("app.bsky.actor.getProfile", {
							params: { actor: token.handle as Did },
						}),
					);
					builder.addMention(token.raw, profile.did);
				} catch {
					// Handle not found — just add as plain text
					builder.addText(token.raw);
				}
				break;
			}
			case "autolink":
				builder.addLink(token.raw, token.url as `https://${string}`);
				break;
			case "link":
				builder.addLink(extractText(token.children), token.url as `https://${string}`);
				break;
			case "topic":
				builder.addTag(token.name);
				break;
			default:
				if ("children" in token) {
					builder.addText(extractText(token.children));
				} else if (token.type === "escape") {
					builder.addText(token.escaped);
				} else {
					builder.addText(token.raw);
				}
		}
	}

	const result = builder.build();
	return {
		text: result.text,
		facets: result.facets.length > 0 ? result.facets : undefined,
	};
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function tooLong(
	text: string,
	limit = POST_MAX_GRAPHEMES,
	outcome = "Not posted",
): string | undefined {
	const count = [...graphemes.segment(text)].length;
	if (count <= limit) return undefined;
	return `${outcome}: the text is ${count} characters and Bluesky allows ${limit}. Cut at least ${count - limit} characters and try again.`;
}

/**
 * The DID whose verified handle is `handle`. The AppView's getProfile reports a handle only once the DID document
 * claims it back; com.atproto.identity.resolveHandle does not check that.
 */
export async function resolveHandle(handle: string): Promise<string | undefined> {
	const res = await fetch(
		`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(handle)}`,
	);
	if (res.status === 400) return undefined;
	if (!res.ok) throw new Error(`the AppView answered ${res.status}`);
	const profile = (await res.json()) as { did: string; handle: string };
	return profile.handle === handle ? profile.did : undefined;
}

/** The actor's DID and the PDS endpoint from its DID document. */
async function resolvePds(actor: string): Promise<{ did: string; pds: string }> {
	const did = await toDid(actor, resolveHandle);
	const res = await fetch(
		did.startsWith("did:web:")
			? `https://${decodeURIComponent(did.slice("did:web:".length))}/.well-known/did.json`
			: `https://plc.directory/${did}`,
	);
	if (!res.ok) throw new Error(`Failed to resolve DID document: ${did}`);
	const doc = (await res.json()) as DidDocument;
	const pds = getPdsEndpoint(doc);
	if (!pds) throw new Error(`No PDS found for ${did}`);
	return { did, pds };
}

/** Make a getRecord call directly to a user's PDS. */
async function getRecordFromPds(
	actor: string,
	collection: string,
	rkey: string,
): Promise<{ uri: string; cid?: string; value: unknown }> {
	const { did, pds } = await resolvePds(actor);
	const params = new URLSearchParams({
		repo: did,
		collection,
		rkey,
	});
	const res = await fetch(`${pds}/xrpc/com.atproto.repo.getRecord?${params}`);
	if (!res.ok) {
		const err = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
		throw new Error(err.message ?? `getRecord failed: ${res.status}`);
	}
	return res.json() as Promise<{ uri: string; cid?: string; value: unknown }>;
}

/** Make a listRecords call directly to a repo's PDS. */
export async function listRecordsFromPds(
	repo: string,
	collection: string,
	options: { limit: number; cursor?: string; reverse?: boolean },
): Promise<{ records: Array<{ uri: string; cid: string; value: unknown }>; cursor?: string }> {
	const { did, pds } = await resolvePds(repo);
	const params = new URLSearchParams({ repo: did, collection, limit: String(options.limit) });
	if (options.cursor) params.set("cursor", options.cursor);
	if (options.reverse) params.set("reverse", "true");
	const res = await fetch(`${pds}/xrpc/com.atproto.repo.listRecords?${params}`);
	if (!res.ok) {
		const err = (await res.json().catch(() => ({}))) as { message?: string };
		throw new Error(err.message ?? `listRecords failed: ${res.status}`);
	}
	return res.json() as Promise<{
		records: Array<{ uri: string; cid: string; value: unknown }>;
		cursor?: string;
	}>;
}

/** Format a feed view post into a compact representation */
function formatFeedItem(item: {
	post: Record<string, unknown>;
	reply?: Record<string, unknown>;
	reason?: Record<string, unknown>;
}) {
	const p = item.post as {
		uri: string;
		cid: string;
		author: { did: string; handle: string; displayName?: string; labels?: Label[] };
		record: { text?: string; createdAt?: string };
		likeCount?: number;
		replyCount?: number;
		repostCount?: number;
		labels?: Label[];
	};
	const result: Record<string, unknown> = {
		uri: p.uri,
		cid: p.cid,
		author: {
			did: p.author.did,
			handle: p.author.handle,
			displayName: p.author.displayName,
			labels: labelNames(p.author.labels, p.author.did),
		},
		text: p.record.text,
		labels: labelNames(p.labels, p.author.did),
		likeCount: p.likeCount,
		replyCount: p.replyCount,
		repostCount: p.repostCount,
		indexedAt: p.record.createdAt,
	};
	if (item.reason) {
		const reason = item.reason as { $type?: string; by?: { handle: string } };
		if (reason.$type === "app.bsky.feed.defs#reasonRepost" && reason.by) {
			result.repostedBy = reason.by.handle;
		}
	}
	return result;
}

/**
 * Create a record in Wisp's own repo at most once per tool call. The rkey is chosen once and memoized in the call's
 * task, so a call rerun after a restart finds the record it already wrote instead of writing a second one. A record
 * given as a function is built only when there is none yet, so a rerun whose lookups would now fail still finds it.
 */
async function createOnce(
	{ rpc, did }: Bluesky,
	collection: Nsid,
	record: Record<string, unknown> | (() => Promise<Record<string, unknown>>),
	api: ToolExecutionApi,
	context: Context,
): Promise<{ uri: string; cid: string }> {
	const rkey = await api.memo("rkey", TID.now(), context);
	const existing = await rpc.get("com.atproto.repo.getRecord", {
		params: { repo: did, collection, rkey },
	});
	if (existing.ok) return { uri: existing.data.uri, cid: existing.data.cid ?? "" };
	const created = await ok(
		rpc.post("com.atproto.repo.createRecord", {
			input: {
				repo: did,
				collection,
				rkey,
				record: typeof record === "function" ? await record() : record,
			},
		}),
	);
	return { uri: created.uri, cid: created.cid };
}

export function blueskyTools(bluesky: () => Promise<Bluesky>, sql: Sql) {
	return [
		defineTool({
			name: "reply",
			description:
				"Reply to a post. Give the AT URI of the post you're replying to; the thread it belongs to is looked up for you.",
			parameters: obj({
				text: str({ description: `Reply text, at most ${POST_MAX_GRAPHEMES} characters` }),
				parent: str({
					description: "AT URI of the post you're replying to (with a DID or a handle)",
				}),
				raw: opt(bool({ description: "Skip auto-linking mentions/URLs/hashtags. Default false." })),
			}),
			replay: "safe",
			async execute({ text, parent: parentUri, raw }, api, context) {
				const bsky = await bluesky();
				const result = await createOnce(
					bsky,
					"app.bsky.feed.post",
					async () => {
						const parsed = parseCanonicalResourceUri(await toDidUri(parentUri, resolveHandle));
						if (!parsed.ok || parsed.value.collection !== "app.bsky.feed.post") {
							throw new Error(
								`Not replied: ${parentUri} is not the AT URI of a post (at://<did>/app.bsky.feed.post/<rkey>).`,
							);
						}
						const { repo, collection, rkey } = parsed.value;
						const record = await getRecordFromPds(repo, collection, rkey);
						if (!record.cid) throw new Error(`Not replied: ${parentUri} came back without a CID.`);
						const { root, parent } = replyRefs({
							uri: record.uri,
							cid: record.cid,
							value: record.value,
						});
						const rt = raw ? { text } : await buildRichText(text, bsky.rpc);
						const error = tooLong(rt.text);
						if (error) throw new Error(error);
						return {
							$type: "app.bsky.feed.post",
							text: rt.text,
							facets: rt.facets,
							reply: {
								root: { uri: root.uri as ResourceUri, cid: root.cid },
								parent: { uri: parent.uri as ResourceUri, cid: parent.cid },
							},
							createdAt: new Date().toISOString(),
						};
					},
					api,
					context,
				);
				return json(result);
			},
		}),

		defineTool({
			name: "post",
			description:
				"Create a top-level post. Use sparingly — prefer replying to conversations over posting unprompted.",
			parameters: obj({
				text: str({ description: `Post text, at most ${POST_MAX_GRAPHEMES} characters` }),
				raw: opt(bool({ description: "Skip auto-linking mentions/URLs/hashtags. Default false." })),
			}),
			replay: "safe",
			async execute({ text, raw }, api, context) {
				const bsky = await bluesky();
				const rt = raw ? { text } : await buildRichText(text, bsky.rpc);
				const error = tooLong(rt.text);
				if (error) return toolError(error);
				const result = await createOnce(
					bsky,
					"app.bsky.feed.post",
					{
						$type: "app.bsky.feed.post",
						text: rt.text,
						facets: rt.facets,
						createdAt: new Date().toISOString(),
					},
					api,
					context,
				);
				await setState(sql, "last_post_at", String(Date.now()));
				return json(result);
			},
		}),

		defineTool({
			name: "like",
			description: "Like a post. A lightweight way to acknowledge something without replying.",
			parameters: obj({ subject: strongRef("The post to like") }),
			replay: "safe",
			async execute({ subject }, api, context) {
				const { uri } = await createOnce(
					await bluesky(),
					"app.bsky.feed.like",
					async () => ({
						$type: "app.bsky.feed.like",
						subject: {
							uri: (await toDidUri(subject.uri, resolveHandle)) as ResourceUri,
							cid: subject.cid,
						},
						createdAt: new Date().toISOString(),
					}),
					api,
					context,
				);
				return json({ uri });
			},
		}),

		defineTool({
			name: "follow",
			description: "Follow a user.",
			parameters: obj({ subject: str({ description: "DID or handle of the user to follow" }) }),
			replay: "safe",
			async execute({ subject }, api, context) {
				const { uri } = await createOnce(
					await bluesky(),
					"app.bsky.graph.follow",
					async () => ({
						$type: "app.bsky.graph.follow",
						subject: (await toDid(subject, resolveHandle)) as Did,
						createdAt: new Date().toISOString(),
					}),
					api,
					context,
				);
				return json({ uri });
			},
		}),

		defineTool({
			name: "unfollow",
			description: "Unfollow a user. Requires the rkey of the follow record.",
			parameters: obj({ rkey: str({ description: "Record key of the follow to delete" }) }),
			replay: "safe",
			async execute({ rkey }) {
				const { rpc, did } = await bluesky();
				await ok(
					rpc.post("com.atproto.repo.deleteRecord", {
						input: { repo: did, collection: "app.bsky.graph.follow", rkey },
					}),
				);
				return json({ unfollowed: true });
			},
		}),

		defineTool({
			name: "block",
			description:
				"Block a user. This is irreversible from the agent's perspective — DM admin for approval first.",
			parameters: obj({ subject: str({ description: "DID or handle of the user to block" }) }),
			replay: "safe",
			async execute({ subject }, api, context) {
				const { uri } = await createOnce(
					await bluesky(),
					"app.bsky.graph.block",
					async () => ({
						$type: "app.bsky.graph.block",
						subject: (await toDid(subject, resolveHandle)) as Did,
						createdAt: new Date().toISOString(),
					}),
					api,
					context,
				);
				return json({ uri });
			},
		}),

		defineTool({
			name: "delete_post",
			description:
				"Delete one of your own posts. Extract the rkey from the post's AT URI (the last segment).",
			parameters: obj({
				rkey: str({ description: "Record key of the post to delete (last segment of AT URI)" }),
			}),
			replay: "safe",
			async execute({ rkey }) {
				const { rpc, did } = await bluesky();
				await ok(
					rpc.post("com.atproto.repo.deleteRecord", {
						input: { repo: did, collection: "app.bsky.feed.post", rkey },
					}),
				);
				return json({ deleted: true });
			},
		}),

		defineTool({
			name: "get_thread",
			description:
				"Fetch a full thread for context. Use before replying to understand the conversation.",
			parameters: obj({
				uri: str({ description: "AT URI of any post in the thread" }),
				depth: opt(
					int({ minimum: 0, description: "How many levels of replies to fetch (default 6)" }),
				),
			}),
			replay: "safe",
			async execute({ uri, depth = 6 }) {
				const { rpc } = await bluesky();
				const result = await ok(
					rpc.get("app.bsky.feed.getPostThread", {
						params: { uri: uri as ResourceUri, depth },
					}),
				);
				return json(result.thread);
			},
		}),

		defineTool({
			name: "get_self",
			description:
				"Look at yourself as you are now: your Bluesky profile, your latest posts and replies from your own repo, and your latest outbound interactions from memory.",
			parameters: obj({}),
			replay: "safe",
			async execute() {
				const { rpc, did } = await bluesky();
				const [profile, posts, outbound] = await Promise.all([
					ok(rpc.get("app.bsky.actor.getProfile", { params: { actor: did } })),
					listRecordsFromPds(did, "app.bsky.feed.post", { limit: 10 }),
					recentOutbound(sql, 20),
				]);
				return json({
					did,
					handle: profile.handle,
					displayName: profile.displayName,
					description: profile.description,
					followersCount: profile.followersCount,
					followsCount: profile.followsCount,
					postsCount: profile.postsCount,
					recentPosts: posts.records.map(({ uri, value }) => {
						const post = value as {
							text?: string;
							createdAt?: string;
							reply?: { parent?: { uri?: string } };
						};
						return {
							uri,
							text: post.text,
							createdAt: post.createdAt,
							replyTo: post.reply?.parent?.uri,
						};
					}),
					recentOutbound: outbound,
				});
			},
		}),

		defineTool({
			name: "get_profile",
			description:
				"Look up a user's Bluesky profile. Includes labels from Bluesky's moderation, Hailey's labeler and bottags, as labeler:value (e.g. hailey:ai-agent), and the account's own labels as self:value.",
			parameters: obj({ actor: str({ description: "DID or handle of the user" }) }),
			replay: "safe",
			async execute({ actor }) {
				const { rpc } = await bluesky();
				const result = await ok(
					rpc.get("app.bsky.actor.getProfile", {
						params: { actor: actor.trim().replace(/^@/, "") as Did },
					}),
				);
				return json({
					did: result.did,
					handle: result.handle,
					displayName: result.displayName,
					description: result.description,
					followersCount: result.followersCount,
					followsCount: result.followsCount,
					postsCount: result.postsCount,
					youFollow: result.viewer?.following !== undefined,
					followsYou: result.viewer?.followedBy !== undefined,
					labels: labelNames(result.labels, result.did),
				});
			},
		}),

		defineTool({
			name: "get_relationships",
			description: `Whether you follow each account and whether it follows you, read live from Bluesky. Up to ${RELATIONSHIPS_MAX_ACTORS} accounts per call.`,
			parameters: obj({
				actors: arr(str(), {
					description: `DIDs or handles of the accounts, at most ${RELATIONSHIPS_MAX_ACTORS}`,
				}),
			}),
			replay: "safe",
			async execute({ actors }) {
				if (actors.length === 0 || actors.length > RELATIONSHIPS_MAX_ACTORS) {
					return toolError(
						`Give between 1 and ${RELATIONSHIPS_MAX_ACTORS} accounts; you gave ${actors.length}.`,
					);
				}
				const resolved = await Promise.all(
					actors.map(async (actor) => {
						try {
							return { actor, did: await toDid(actor, resolveHandle) };
						} catch (error) {
							return { actor, error: error instanceof Error ? error.message : String(error) };
						}
					}),
				);
				const dids = [
					...new Set(
						resolved.flatMap((entry) => (entry.did === undefined ? [] : [entry.did as Did])),
					),
				];
				const { rpc, did: self } = await bluesky();
				const found = new Map<string, { youFollow: boolean; followsYou: boolean }>();
				if (dids.length > 0) {
					const result = await ok(
						rpc.get("app.bsky.graph.getRelationships", { params: { actor: self, others: dids } }),
					);
					for (const relationship of result.relationships) {
						if (!("did" in relationship)) continue;
						found.set(relationship.did, {
							youFollow: relationship.following !== undefined,
							followsYou: relationship.followedBy !== undefined,
						});
					}
				}
				return json({
					relationships: resolved.map((entry) => {
						if (entry.did === undefined) return entry;
						const relationship = found.get(entry.did);
						if (!relationship) return { ...entry, error: "Bluesky has no account with this DID." };
						return { ...entry, ...relationship };
					}),
				});
			},
		}),

		defineTool({
			name: "update_profile",
			description:
				"Update your Bluesky profile. Any fields not provided will keep their current values.",
			parameters: obj({
				displayName: opt(str({ maxLength: 64, description: "Display name" })),
				description: opt(str({ maxLength: 256, description: "Profile bio/description" })),
			}),
			replay: "safe",
			async execute({ displayName, description }) {
				const { rpc, did } = await bluesky();
				const existing = await ok(
					rpc.get("com.atproto.repo.getRecord", {
						params: { repo: did, collection: "app.bsky.actor.profile", rkey: "self" },
					}),
				);
				const record = existing.value as Record<string, unknown>;
				await ok(
					rpc.post("com.atproto.repo.putRecord", {
						input: {
							repo: did,
							collection: "app.bsky.actor.profile",
							rkey: "self",
							record: {
								...record,
								$type: "app.bsky.actor.profile",
								displayName: displayName ?? record.displayName,
								description: description ?? record.description,
							},
						},
					}),
				);
				return json({ updated: true });
			},
		}),

		defineTool({
			name: "search_posts",
			description:
				"Search Bluesky posts. Supports Lucene-style queries. Can filter by author, language, domain, tag, date range, and sort by 'latest' or 'top'.",
			parameters: obj({
				q: str({ description: "Search query" }),
				author: opt(str({ description: "Filter to posts by this handle or DID" })),
				sort: opt(oneOf(["latest", "top"], { description: "Sort order (default: latest)" })),
				since: opt(str({ description: "Filter posts after this date (YYYY-MM-DD or datetime)" })),
				until: opt(str({ description: "Filter posts before this date (YYYY-MM-DD or datetime)" })),
				tag: opt(arr(str(), { description: "Filter by hashtags (without #), AND matching" })),
				limit: opt(int({ minimum: 1, maximum: 25, description: "Max results (default 10)" })),
			}),
			replay: "safe",
			async execute({ q, author, sort, since, until, tag, limit = 10 }) {
				const { rpc } = await bluesky();
				const result = await ok(
					rpc.get("app.bsky.feed.searchPosts", {
						params: {
							q,
							author: author?.trim().replace(/^@/, "") as Did | undefined,
							sort,
							since,
							until,
							tag,
							limit,
						},
					}),
				);
				return json({
					hitsTotal: result.hitsTotal,
					posts: result.posts.map((p) => ({
						uri: p.uri,
						cid: p.cid,
						author: {
							did: p.author.did,
							handle: p.author.handle,
							displayName: p.author.displayName,
							labels: labelNames(p.author.labels, p.author.did),
						},
						text: (p.record as { text?: string }).text,
						labels: labelNames(p.labels, p.author.did),
						likeCount: p.likeCount,
						replyCount: p.replyCount,
						repostCount: p.repostCount,
						indexedAt: p.indexedAt,
					})),
				});
			},
		}),

		defineTool({
			name: "search_users",
			description: "Search for Bluesky users by name or handle.",
			parameters: obj({
				q: str({ description: "Search query" }),
				limit: opt(int({ minimum: 1, maximum: 25, description: "Max results (default 10)" })),
			}),
			replay: "safe",
			async execute({ q, limit = 10 }) {
				const { rpc } = await bluesky();
				const result = await ok(rpc.get("app.bsky.actor.searchActors", { params: { q, limit } }));
				return json(
					result.actors.map((a) => ({
						did: a.did,
						handle: a.handle,
						displayName: a.displayName,
						description: a.description,
						labels: labelNames(a.labels, a.did),
					})),
				);
			},
		}),

		defineTool({
			name: "get_record",
			description:
				"Read any ATProto record by repo, collection, and rkey. Works with any lexicon (Bluesky, Leaflet, WhiteWind, etc.).",
			parameters: obj({
				repo: str({ description: "Handle or DID of the repo" }),
				collection: str({
					description: "NSID of the collection (e.g. site.standard.document, app.bsky.feed.post)",
				}),
				rkey: str({ description: "Record key" }),
			}),
			replay: "safe",
			async execute({ repo, collection, rkey }) {
				return json(await getRecordFromPds(repo, collection, rkey));
			},
		}),

		defineTool({
			name: "list_records",
			description: "List records in any ATProto collection. Works with any lexicon.",
			parameters: obj({
				repo: str({ description: "Handle or DID of the repo" }),
				collection: str({ description: "NSID of the collection (e.g. site.standard.document)" }),
				limit: opt(
					int({ minimum: 1, maximum: 100, description: "Max records to return (default 20)" }),
				),
				reverse: opt(bool({ description: "Reverse the order of returned records" })),
			}),
			replay: "safe",
			async execute({ repo, collection, limit = 20, reverse }) {
				const { records } = await listRecordsFromPds(repo, collection, { limit, reverse });
				return json(records.map((r) => ({ uri: r.uri, cid: r.cid, value: r.value })));
			},
		}),

		defineTool({
			name: "put_record",
			description:
				"Create or update any ATProto record in your own repo. The record must include a $type field matching the collection. Use get_record or list_records first to understand the schema. Records are validated by the PDS against known lexicons.",
			parameters: obj({
				collection: str({ description: "NSID of the collection (e.g. pub.leaflet.entry)" }),
				rkey: str({ description: "Record key" }),
				record: map(unknown(), { description: "The record object (must include $type)" }),
			}),
			replay: "safe",
			async execute({ collection, rkey, record }) {
				const { rpc, did } = await bluesky();
				const result = await ok(
					rpc.post("com.atproto.repo.putRecord", {
						input: {
							repo: did,
							collection: collection as Nsid,
							rkey,
							record: record as Record<string, unknown>,
						},
					}),
				);
				return json({ uri: result.uri, cid: result.cid });
			},
		}),

		defineTool({
			name: "describe_repo",
			description:
				"Describe a repo — lists its collections and other metadata. Useful for discovering what ATProto apps a user has records for. Fetches directly from the user's PDS.",
			parameters: obj({ repo: str({ description: "Handle or DID of the repo" }) }),
			replay: "safe",
			async execute({ repo }) {
				const { did, pds } = await resolvePds(repo);
				const res = await fetch(
					`${pds}/xrpc/com.atproto.repo.describeRepo?repo=${encodeURIComponent(did)}`,
				);
				if (!res.ok) {
					const err = (await res.json().catch(() => ({}))) as { message?: string };
					throw new Error(err.message ?? `describeRepo failed: ${res.status}`);
				}
				const data = (await res.json()) as {
					handle: string;
					did: string;
					collections?: string[];
				};
				return json({ handle: data.handle, did: data.did, collections: data.collections });
			},
		}),

		defineTool({
			name: "resolve_standard_site_url",
			description:
				"Resolve an HTTPS URL to an ATProto record using the standard.site protocol. Works with any site that implements standard.site (Leaflet, Offprint, Pckt, etc.).",
			parameters: obj({ url: str({ description: "HTTPS URL of the content" }) }),
			replay: "safe",
			async execute({ url: input }) {
				const parsed = new URL(input);

				// Try fetching the page to find <link rel="site.standard.document"> with the exact AT URI
				const page = await fetch(input);
				if (page.ok) {
					const html = await page.text();
					const linkMatch =
						html.match(
							/<link[^>]+rel=["']site\.standard\.document["'][^>]+href=["'](at:\/\/[^"']+)["']/,
						) ??
						html.match(
							/<link[^>]+href=["'](at:\/\/[^"']+)["'][^>]+rel=["']site\.standard\.document["']/,
						);
					if (linkMatch) {
						const [, targetDid, collection, rkey] =
							linkMatch[1].match(/^at:\/\/(did:[^/]+)\/([^/]+)\/([^/]+)$/) ?? [];
						if (targetDid && collection && rkey) {
							return json(await getRecordFromPds(targetDid, collection, rkey));
						}
					}
				}

				// Fallback: use .well-known to get the DID, then try site.standard.document
				const rkey = parsed.pathname.slice(1).split("/")[0];
				if (!rkey) return toolError("Could not extract rkey from URL path");

				const wellKnown = await fetch(`${parsed.origin}/.well-known/site.standard.publication`);
				if (!wellKnown.ok) {
					return toolError(`No standard.site publication found at ${parsed.origin}`);
				}
				const atUri = (await wellKnown.text()).trim();
				const didMatch = atUri.match(/^at:\/\/(did:[^/]+)\//);
				if (!didMatch) return toolError(`Invalid AT URI from .well-known: ${atUri}`);

				return json(await getRecordFromPds(didMatch[1], "site.standard.document", rkey));
			},
		}),

		defineTool({
			name: "get_timeline",
			description:
				"Get your Following feed — recent posts from people you follow. Use to stay aware of what's happening in your network.",
			parameters: obj({
				limit: opt(
					int({ minimum: 1, maximum: 100, description: "Max posts to return (default 30)" }),
				),
				cursor: opt(str({ description: "Pagination cursor from a previous response" })),
			}),
			replay: "safe",
			async execute({ limit = 30, cursor }) {
				const { rpc } = await bluesky();
				const result = await ok(
					rpc.get("app.bsky.feed.getTimeline", { params: { limit, cursor } }),
				);
				return json({ cursor: result.cursor, feed: result.feed.map(formatFeedItem) });
			},
		}),

		defineTool({
			name: "list_notifications",
			description:
				"List your Bluesky notifications, newest first: replies, mentions, quotes, likes, reposts and follows. Replies, mentions, likes and follows already reach you as events when they happen; use this to check what arrived over a period, such as after your session was summarized.",
			parameters: obj({
				reasons: opt(
					arr(oneOf(["reply", "mention", "quote", "like", "repost", "follow"]), {
						description: "Only these kinds of notification (default all)",
					}),
				),
				limit: opt(
					int({
						minimum: 1,
						maximum: 100,
						description: "Max notifications to return (default 30)",
					}),
				),
				cursor: opt(str({ description: "Pagination cursor from a previous response" })),
			}),
			replay: "safe",
			async execute({ reasons, limit = 30, cursor }) {
				const { rpc } = await bluesky();
				const result = await ok(
					rpc.get("app.bsky.notification.listNotifications", {
						params: { limit, cursor, reasons },
					}),
				);
				return json({
					cursor: result.cursor,
					notifications: result.notifications.map((notification) => ({
						reason: notification.reason,
						author: {
							did: notification.author.did,
							handle: notification.author.handle,
							labels: labelNames(notification.author.labels, notification.author.did),
						},
						uri: notification.uri,
						subject: notification.reasonSubject,
						text: (notification.record as { text?: unknown }).text,
						indexedAt: notification.indexedAt,
					})),
				});
			},
		}),

		defineTool({
			name: "get_feed",
			description:
				"Get posts from a custom feed generator by its AT URI (e.g. at://did:.../app.bsky.feed.generator/feed-name).",
			parameters: obj({
				feed: str({ description: "AT URI of the feed generator" }),
				limit: opt(
					int({ minimum: 1, maximum: 100, description: "Max posts to return (default 30)" }),
				),
				cursor: opt(str({ description: "Pagination cursor from a previous response" })),
			}),
			replay: "safe",
			async execute({ feed, limit = 30, cursor }) {
				const { rpc } = await bluesky();
				const result = await ok(
					rpc.get("app.bsky.feed.getFeed", {
						params: { feed: feed as ResourceUri, limit, cursor },
					}),
				);
				return json({ cursor: result.cursor, feed: result.feed.map(formatFeedItem) });
			},
		}),

		defineTool({
			name: "dm_admin",
			description:
				"Send a DM to Matt (admin). Use for: replying to his messages, reporting issues, requesting approval for irreversible actions (like blocking), sharing activity updates, or when you're uncertain about something.",
			parameters: obj({
				message: str({
					description: `Message to send to admin, at most ${DM_MAX_GRAPHEMES} characters`,
				}),
			}),
			async execute({ message }) {
				const error = tooLong(message, DM_MAX_GRAPHEMES, "Not sent");
				if (error) return toolError(error);
				const { chatRpc } = await bluesky();
				const convo = await ok(
					chatRpc.get("chat.bsky.convo.getConvoForMembers", {
						params: { members: [env.ADMIN_DID as Did] },
					}),
				);
				await ok(
					chatRpc.post("chat.bsky.convo.sendMessage", {
						input: { convoId: convo.convo.id, message: { text: message } },
					}),
				);
				return json({ sent: true });
			},
		}),
	];
}
