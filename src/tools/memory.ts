import type { Context } from "@earendil-works/chord/context";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { sqlOn, type Sql } from "../db.js";
import { json } from "./result.js";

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

/**
 * The row's dedupe key, memoized in the call's task so a call rerun after a restart finds the row it already wrote.
 */
function rowKey(api: ToolExecutionApi, context: Context): Promise<string> {
	return api.memo("row", crypto.randomUUID(), context);
}

export function memoryTools(db: SqliteDatabase) {
	const sql: Sql = sqlOn(db);

	return [
		defineTool({
			name: "get_user",
			description:
				"Look up a user in your memory — your private notes, relationship tier, and interaction history. Use before responding to someone you may have talked to before. Use get_profile to fetch their public Bluesky profile.",
			parameters: obj({ did: str({ description: "The user's DID" }) }),
			replay: "safe",
			async execute({ did }) {
				const [user] = await sql<User>`SELECT * FROM users WHERE did = ${did}`;
				if (!user) return json({ found: false });
				const recentInteractions = await sql<Interaction>`SELECT * FROM interactions
					WHERE user_did = ${did} ORDER BY created_at DESC LIMIT 20`;
				return json({ found: true, user, recentInteractions });
			},
		}),

		defineTool({
			name: "update_user_notes",
			description:
				"Update your private notes about a known user. Write what you've learned about them in natural language. Replaces the previous notes.",
			parameters: obj({
				did: str({ description: "The user's DID" }),
				notes: str({
					description: "Your notes about this person — observations, context, preferences",
				}),
			}),
			replay: "safe",
			async execute({ did, notes }) {
				await sql`UPDATE users SET profile = ${notes} WHERE did = ${did}`;
				return json({ updated: true });
			},
		}),

		defineTool({
			name: "set_user_tier",
			description:
				"Update a user's relationship tier. Use tiers you define in your norms (e.g. friend, acquaintance, stranger).",
			parameters: obj({
				did: str({ description: "The user's DID" }),
				tier: str({ description: "Relationship tier" }),
			}),
			replay: "safe",
			async execute({ did, tier }) {
				await sql`UPDATE users SET tier = ${tier} WHERE did = ${did}`;
				return json({ updated: true });
			},
		}),

		defineTool({
			name: "log_interaction",
			description: "Record an interaction with a user. Call this after each meaningful exchange.",
			parameters: obj({
				user_did: str({ description: "The user's DID" }),
				direction: oneOf(["inbound", "outbound"], { description: "Direction of the interaction" }),
				type: oneOf(["mention", "reply", "like", "follow", "dm"], {
					description: "Type of interaction",
				}),
				uri: opt(str({ description: "AT URI of the relevant record" })),
				summary: str({ description: "One-line summary of the interaction" }),
			}),
			replay: "safe",
			async execute({ user_did, direction, type, uri, summary }, api, context) {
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
						VALUES (${user_did}, ${direction}, ${type}, ${uri ?? null}, ${summary}, ${now}, ${toolCall})`;
				});
				return json({ logged: true });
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
				"Full-text search across your private notes and journal entries. Use when you want to recall something from your own memory.",
			parameters: obj({
				query: str({
					description: "Search terms (SQLite FTS5 syntax: OR and NOT must be uppercase)",
				}),
			}),
			replay: "safe",
			async execute({ query }) {
				const search = async (match: string) => ({
					users: await sql<
						Pick<User, "did" | "handle" | "profile">
					>`SELECT u.did, u.handle, u.profile
						FROM users_fts f JOIN users u ON f.rowid = u.rowid WHERE users_fts MATCH ${match} LIMIT 10`,
					journal: await sql<JournalEntry>`SELECT j.id, j.topic, j.content, j.created_at
						FROM journal_fts f JOIN journal j ON f.rowid = j.rowid WHERE journal_fts MATCH ${match}
						ORDER BY j.created_at DESC LIMIT 10`,
				});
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
				return json({ users, total, offset, limit });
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
				return json({ notes });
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
