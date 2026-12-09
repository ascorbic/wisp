import type { Context } from "@earendil-works/chord/context";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { sqlOn, type Sql } from "../db.js";
import { toDid, toDidUri, type ResolveHandle } from "./actor.js";
import { json, toolError } from "./result.js";

interface User {
	did: string;
	handle: string | null;
	profile: string | null;
	tier: string | null;
	interaction_count: number;
	first_seen: number;
	last_seen: number;
}

interface Interaction {
	id: number;
	user_did: string;
	direction: string;
	type: string;
	uri: string | null;
	summary: string | null;
	created_at: number;
}

interface JournalEntry {
	id: number;
	topic: string;
	content: string;
	created_at: number;
}

interface NoteToSelf {
	id: number;
	topic: string;
	content: string;
	status: string;
	created_at: number;
	completed_at: number | null;
}

const TIME_COLUMNS = new Set(["first_seen", "last_seen", "created_at", "completed_at"]);

/** Times are stored as epoch milliseconds and shown to Wisp as ISO 8601 UTC. */
function readable<T extends object>(row: T): T {
	return Object.fromEntries(
		Object.entries(row).map(([key, value]) => [
			key,
			TIME_COLUMNS.has(key) && typeof value === "number" ? new Date(value).toISOString() : value,
		]),
	) as T;
}

const STATS_WINDOWS = [4, 24];

const INTERACTION_COLUMNS = "id, user_did, direction, type, uri, summary, created_at";

/** Wisp's most recent outbound interactions with anyone, newest first. */
export async function recentOutbound(sql: Sql, limit: number): Promise<Interaction[]> {
	const rows = await sql<Interaction>`SELECT id, user_did, direction, type, uri, summary, created_at
		FROM interactions WHERE direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
	return rows.map(readable);
}

/**
 * The row's dedupe key, memoized in the call's task so a call rerun after a restart finds the row it already wrote.
 */
function rowKey(api: ToolExecutionApi, context: Context): Promise<string> {
	return api.memo("row", crypto.randomUUID(), context);
}

export function memoryTools(db: SqliteDatabase, resolveHandle: ResolveHandle) {
	const sql: Sql = sqlOn(db);

	/** A resolution memoized in the call's task, so a rerun call acts on what it resolved the first time. */
	async function resolvedOnce(
		name: string,
		resolve: () => Promise<string>,
		api: ToolExecutionApi,
		context: Context,
	): Promise<string> {
		const known = await api.memo<string>(name, context);
		if (known !== undefined) return known;
		return api.memo(name, await resolve(), context);
	}

	return [
		defineTool({
			name: "get_user",
			description:
				"Look up a user in your memory — your private notes, relationship tier, and interaction history. Use before responding to someone you may have talked to before. Use get_profile to fetch their public Bluesky profile, and get_self to look up yourself.",
			parameters: obj({ did: str({ description: "The user's DID or handle" }) }),
			replay: "safe",
			async execute({ did: actor }) {
				const did = await toDid(actor, resolveHandle);
				const [user] = await sql<User>`SELECT * FROM users WHERE did = ${did}`;
				if (!user) return json({ found: false, did });
				const recentInteractions = await db.all<Interaction>(
					`SELECT ${INTERACTION_COLUMNS} FROM interactions WHERE user_did = ? ORDER BY created_at DESC LIMIT 20`,
					did,
				);
				return json({
					found: true,
					user: readable(user),
					recentInteractions: recentInteractions.map(readable),
				});
			},
		}),

		defineTool({
			name: "update_user_notes",
			description:
				"Update your private notes about a known user. Write what you've learned about them in natural language. Replaces the previous notes.",
			parameters: obj({
				did: str({ description: "The user's DID or handle" }),
				notes: str({
					description: "Your notes about this person — observations, context, preferences",
				}),
			}),
			replay: "safe",
			async execute({ did: actor, notes }, api, context) {
				const did = await resolvedOnce("did", () => toDid(actor, resolveHandle), api, context);
				const changed = await db.runCounted(
					"UPDATE users SET profile = ? WHERE did = ?",
					notes,
					did,
				);
				return json({ updated: changed > 0, did });
			},
		}),

		defineTool({
			name: "set_user_tier",
			description:
				"Update a user's relationship tier. Use tiers you define in your norms (e.g. friend, acquaintance, stranger).",
			parameters: obj({
				did: str({ description: "The user's DID or handle" }),
				tier: str({ description: "Relationship tier" }),
			}),
			replay: "safe",
			async execute({ did: actor, tier }, api, context) {
				const did = await resolvedOnce("did", () => toDid(actor, resolveHandle), api, context);
				const changed = await db.runCounted("UPDATE users SET tier = ? WHERE did = ?", tier, did);
				return json({ updated: changed > 0, did });
			},
		}),

		defineTool({
			name: "log_interaction",
			description: "Record an interaction with a user. Call this after each meaningful exchange.",
			parameters: obj({
				user_did: str({ description: "The user's DID or handle" }),
				direction: oneOf(["inbound", "outbound"], { description: "Direction of the interaction" }),
				type: oneOf(["mention", "reply", "like", "follow", "dm"], {
					description: "Type of interaction",
				}),
				uri: opt(str({ description: "AT URI of the relevant record (with a DID or a handle)" })),
				summary: str({ description: "One-line summary of the interaction" }),
			}),
			replay: "safe",
			async execute({ user_did: actor, direction, type, uri, summary }, api, context) {
				const user_did = await resolvedOnce("did", () => toDid(actor, resolveHandle), api, context);
				const recordUri = uri
					? await resolvedOnce("uri", () => toDidUri(uri, resolveHandle), api, context)
					: null;
				const toolCall = await rowKey(api, context);
				await db.transaction(async (tx) => {
					const sql = sqlOn(tx);
					const [existing] = await sql`SELECT id FROM interactions WHERE tool_call = ${toolCall}`;
					if (existing) return;
					const now = Date.now();
					await sql`INSERT INTO users (did, first_seen, last_seen, interaction_count)
						VALUES (${user_did}, ${now}, ${now}, 0)
						ON CONFLICT(did) DO NOTHING`;
					await sql`UPDATE users SET last_seen = ${now}, interaction_count = interaction_count + 1
						WHERE did = ${user_did}`;
					await sql`INSERT INTO interactions (user_did, direction, type, uri, summary, created_at, tool_call)
						VALUES (${user_did}, ${direction}, ${type}, ${recordUri}, ${summary}, ${now}, ${toolCall})`;
				});
				return json({ logged: true, user_did });
			},
		}),

		defineTool({
			name: "correct_interaction",
			description:
				"Fix an interaction you logged wrongly: move it to the right user, or change its summary, type or direction. Interaction ids are in get_user's recentInteractions.",
			parameters: obj({
				id: int({ description: "The interaction's id" }),
				user_did: opt(str({ description: "The DID or handle of the user it was actually with" })),
				direction: opt(
					oneOf(["inbound", "outbound"], { description: "Direction of the interaction" }),
				),
				type: opt(
					oneOf(["mention", "reply", "like", "follow", "dm"], {
						description: "Type of interaction",
					}),
				),
				summary: opt(str({ description: "One-line summary of the interaction" })),
			}),
			replay: "safe",
			async execute(
				{ id, user_did: givenDid, direction, type, summary: givenSummary },
				api,
				context,
			) {
				const user_did = givenDid
					? await resolvedOnce("did", () => toDid(givenDid, resolveHandle), api, context)
					: undefined;
				const summary = givenSummary || undefined;
				const interaction = await db.transaction(async (tx) => {
					const sql = sqlOn(tx);
					const [current] = await sql<Interaction>`SELECT * FROM interactions WHERE id = ${id}`;
					if (!current) return undefined;
					if (user_did && user_did !== current.user_did) {
						await sql`UPDATE users SET interaction_count = MAX(interaction_count - 1, 0)
							WHERE did = ${current.user_did}`;
						await sql`INSERT INTO users (did, first_seen, last_seen, interaction_count)
							VALUES (${user_did}, ${current.created_at}, ${current.created_at}, 0)
							ON CONFLICT(did) DO NOTHING`;
						await sql`UPDATE users SET interaction_count = interaction_count + 1,
							last_seen = MAX(COALESCE(last_seen, 0), ${current.created_at})
							WHERE did = ${user_did}`;
					}
					await sql`UPDATE interactions SET
						user_did = COALESCE(${user_did ?? null}, user_did),
						direction = COALESCE(${direction ?? null}, direction),
						type = COALESCE(${type ?? null}, type),
						summary = COALESCE(${summary ?? null}, summary)
						WHERE id = ${id}`;
					const [updated] = await tx.all<Interaction>(
						`SELECT ${INTERACTION_COLUMNS} FROM interactions WHERE id = ?`,
						id,
					);
					return updated;
				});
				if (!interaction) return toolError(`No interaction has id ${id}.`);
				return json({ corrected: true, interaction: readable(interaction) });
			},
		}),

		defineTool({
			name: "interaction_stats",
			description: `Count your logged interactions with one account by direction and type over the last ${STATS_WINDOWS.join(" and ")} hours, plus any other window you ask for, with the times of the latest inbound and outbound. Counts come from log_interaction rows.`,
			parameters: obj({
				user_did: str({ description: "The user's DID or handle" }),
				hours: opt(
					int({
						minimum: 1,
						maximum: 24 * 90,
						description: "Another window to count, in hours",
					}),
				),
			}),
			replay: "safe",
			async execute({ user_did: actor, hours }) {
				const did = await toDid(actor, resolveHandle);
				const now = Date.now();
				const windows = hours === undefined ? STATS_WINDOWS : [...STATS_WINDOWS, hours];
				const counted = await Promise.all(
					windows.map(async (window) => {
						const since = now - window * 3_600_000;
						const rows = await sql<{ direction: string; type: string; count: number }>`
							SELECT direction, type, COUNT(*) AS count FROM interactions
							WHERE user_did = ${did} AND created_at >= ${since}
							GROUP BY direction, type ORDER BY direction, type`;
						const byType = (direction: string) =>
							Object.fromEntries(
								rows
									.filter((row) => row.direction === direction)
									.map((row) => [row.type, row.count]),
							);
						return {
							hours: window,
							since: new Date(since).toISOString(),
							inbound: byType("inbound"),
							outbound: byType("outbound"),
						};
					}),
				);
				const latest = async (direction: string) => {
					const [row] = await sql<{ created_at: number | null }>`
						SELECT MAX(created_at) AS created_at FROM interactions
						WHERE user_did = ${did} AND direction = ${direction}`;
					return row?.created_at == null ? null : new Date(row.created_at).toISOString();
				};
				return json({
					did,
					windows: counted,
					lastInbound: await latest("inbound"),
					lastOutbound: await latest("outbound"),
				});
			},
		}),

		defineTool({
			name: "journal",
			description:
				"Log an observation, thought, or decision to your journal. Use for things worth remembering but that don't belong in a user profile.",
			parameters: obj({
				topic: str({ description: "Short category tag" }),
				content: str({ description: "The observation or thought" }),
			}),
			replay: "safe",
			async execute({ topic, content }, api, context) {
				await sql`INSERT INTO journal (topic, content, created_at, tool_call)
					VALUES (${topic}, ${content}, ${Date.now()}, ${await rowKey(api, context)})
					ON CONFLICT(tool_call) WHERE tool_call IS NOT NULL DO NOTHING`;
				return json({ logged: true });
			},
		}),

		defineTool({
			name: "search_memory",
			description:
				"Full-text search across your notes on users and your journal entries, however old. Users come back with an excerpt of your notes around the match (get_user has the full notes). Journal matches come back best match first unless you choose newest or oldest; page through them with offset.",
			parameters: obj({
				query: str({
					description: "Search terms (SQLite FTS5 syntax: OR and NOT must be uppercase)",
				}),
				users_limit: opt(
					int({ minimum: 0, maximum: 50, description: "Max users (default 10; 0 for none)" }),
				),
				order_by: opt(
					oneOf(["relevance", "newest", "oldest"], {
						description: "Order of journal matches (default relevance)",
					}),
				),
				limit: opt(
					int({ minimum: 1, maximum: 50, description: "Max journal matches (default 10)" }),
				),
				offset: opt(
					int({ minimum: 0, description: "Skip this many journal matches (for paging)" }),
				),
			}),
			replay: "safe",
			async execute({ query, users_limit = 10, order_by = "relevance", limit = 10, offset = 0 }) {
				// order_by picks one of three fixed clauses, checked by the schema; ORDER BY cannot be bound.
				const order = {
					relevance: "f.rank, j.id",
					newest: "j.created_at DESC, j.id DESC",
					oldest: "j.created_at ASC, j.id ASC",
				}[order_by];
				const search = async (match: string) => {
					// Column 1 of users_fts is the notes (users.profile).
					const users = await sql<{
						did: string;
						handle: string | null;
						notes_excerpt: string | null;
					}>`
						SELECT u.did, u.handle, snippet(users_fts, 1, '', '', '…', 48) AS notes_excerpt
						FROM users_fts f JOIN users u ON f.rowid = u.rowid WHERE users_fts MATCH ${match}
						ORDER BY f.rank LIMIT ${users_limit}`;
					const journal = await db.all<JournalEntry>(
						`SELECT j.id, j.topic, j.content, j.created_at
						FROM journal_fts f JOIN journal j ON f.rowid = j.rowid WHERE journal_fts MATCH ?
						ORDER BY ${order} LIMIT ? OFFSET ?`,
						match,
						limit,
						offset,
					);
					const [{ total }] = await sql<{ total: number }>`SELECT COUNT(*) AS total
						FROM journal_fts WHERE journal_fts MATCH ${match}`;
					return { users, journal: journal.map(readable), journalTotal: total, offset, limit };
				};
				try {
					return json(await search(query));
				} catch {
					// FTS5 rejects unquoted terms with punctuation, such as handles, URLs and hyphenated words, with
					// errors that do not always name fts5 ("no such column: block" for cut-block); match each as a phrase.
					const quoted = query
						.split(/\s+/)
						.filter(Boolean)
						.map((term) => `"${term.replaceAll('"', '""')}"`)
						.join(" ");
					return json({ ...(await search(quoted)), searchedAs: quoted });
				}
			},
		}),

		defineTool({
			name: "query_users",
			description:
				"List known users from your memory. Filter by tier, sort by recency or interaction count. Supports pagination. Use search_users to find people on Bluesky.",
			parameters: obj({
				tier: opt(str({ description: "Filter by relationship tier" })),
				limit: opt(int({ minimum: 1, maximum: 100, description: "Max results (default 20)" })),
				offset: opt(int({ minimum: 0, description: "Skip this many results (for pagination)" })),
				order_by: opt(
					oneOf(["last_seen", "interaction_count", "first_seen"], {
						description: "Sort field (default last_seen)",
					}),
				),
			}),
			replay: "safe",
			async execute({ tier, limit = 20, offset = 0, order_by = "last_seen" }) {
				// order_by is one of three column names, checked by the schema; columns cannot be bound.
				const users = await db.all<User>(
					`SELECT * FROM users WHERE (?1 IS NULL OR tier = ?1) ORDER BY ${order_by} DESC LIMIT ?2 OFFSET ?3`,
					tier ?? null,
					limit,
					offset,
				);
				const [{ total }] = await sql<{ total: number }>`SELECT COUNT(*) AS total FROM users
					WHERE (${tier ?? null} IS NULL OR tier = ${tier ?? null})`;
				return json({ users: users.map(readable), total, offset, limit });
			},
		}),

		defineTool({
			name: "note_to_self",
			description:
				"Queue a topic to think about later during your next thinking time. Use when something comes up that you want to research or explore but shouldn't do right now.",
			parameters: obj({
				topic: str({ description: "Short label for the note" }),
				content: str({ description: "What you want to think about or investigate" }),
			}),
			replay: "safe",
			async execute({ topic, content }, api, context) {
				await sql`INSERT INTO notes_to_self (topic, content, created_at, tool_call)
					VALUES (${topic}, ${content}, ${Date.now()}, ${await rowKey(api, context)})
					ON CONFLICT(tool_call) WHERE tool_call IS NOT NULL DO NOTHING`;
				return json({ queued: true });
			},
		}),

		defineTool({
			name: "get_notes_to_self",
			description: "List your pending notes to self — topics you've queued for later thinking.",
			parameters: obj({}),
			replay: "safe",
			async execute() {
				const notes =
					await sql<NoteToSelf>`SELECT id, topic, content, status, created_at, completed_at
					FROM notes_to_self WHERE status = 'pending' ORDER BY created_at ASC`;
				return json({ notes: notes.map(readable) });
			},
		}),

		defineTool({
			name: "update_note",
			description:
				"Rewrite a note to self in place: its content, and its topic if you give one. It keeps its id, status and creation time.",
			parameters: obj({
				id: int({ description: "The note ID" }),
				content: str({
					description: "The note's complete new content. Replaces the current content.",
				}),
				topic: opt(str({ description: "A new topic for the note" })),
			}),
			replay: "safe",
			async execute({ id, content, topic }) {
				const [note] = await sql<{ id: number }>`UPDATE notes_to_self
					SET content = ${content}, topic = COALESCE(${topic || null}, topic)
					WHERE id = ${id} RETURNING id`;
				if (!note) return toolError(`No note has id ${id}.`);
				return json({ updated: true });
			},
		}),

		defineTool({
			name: "resolve_note",
			description:
				"Mark a note to self as done after you've thought about it and journaled your findings.",
			parameters: obj({ id: int({ description: "The note ID to resolve" }) }),
			replay: "safe",
			async execute({ id }) {
				await sql`UPDATE notes_to_self SET status = 'done', completed_at = ${Date.now()}
					WHERE id = ${id} AND status = 'pending'`;
				return json({ resolved: true });
			},
		}),
	];
}
