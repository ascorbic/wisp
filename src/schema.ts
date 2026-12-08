import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import { sqlOn } from "./db.js";

/** Run all schema migrations. Idempotent; runs on every start. */
export async function migrate(db: SqliteExecutor) {
	const sql = sqlOn(db);

	await sql`CREATE TABLE IF NOT EXISTS users (
		did TEXT PRIMARY KEY,
		handle TEXT,
		profile TEXT,
		tier TEXT,
		interaction_count INTEGER DEFAULT 0,
		first_seen INTEGER,
		last_seen INTEGER
	)`;

	await sql`CREATE TABLE IF NOT EXISTS interactions (
		id INTEGER PRIMARY KEY,
		user_did TEXT REFERENCES users(did),
		direction TEXT,
		type TEXT,
		uri TEXT,
		summary TEXT,
		created_at INTEGER
	)`;

	await sql`CREATE TABLE IF NOT EXISTS journal (
		id INTEGER PRIMARY KEY,
		topic TEXT,
		content TEXT,
		created_at INTEGER
	)`;

	await sql`CREATE TABLE IF NOT EXISTS tracked_threads (
		rootUri TEXT PRIMARY KEY,
		lastActivity INTEGER
	)`;

	await sql`CREATE TABLE IF NOT EXISTS notes_to_self (
		id INTEGER PRIMARY KEY,
		topic TEXT,
		content TEXT,
		status TEXT DEFAULT 'pending',
		created_at INTEGER,
		completed_at INTEGER
	)`;

	await sql`CREATE TABLE IF NOT EXISTS blocks (
		blocker_did TEXT NOT NULL,
		subject_did TEXT NOT NULL,
		rkey TEXT NOT NULL,
		created_at INTEGER,
		PRIMARY KEY (blocker_did, rkey)
	)`;

	await sql`CREATE INDEX IF NOT EXISTS blocks_subject ON blocks(subject_did)`;

	await sql`CREATE TABLE IF NOT EXISTS activity_log (
		id INTEGER PRIMARY KEY,
		summary TEXT,
		created_at INTEGER
	)`;

	await sql`CREATE TABLE IF NOT EXISTS state (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	)`;

	// The Pi tool call that wrote a row, so a call rerun after a restart finds its own row instead of writing another.
	for (const table of ["interactions", "journal", "notes_to_self"] as const) {
		const columns = await sql<{ name: string }>`SELECT name FROM pragma_table_info(${table})`;
		if (!columns.some((column) => column.name === "tool_call")) {
			await db.exec(`ALTER TABLE ${table} ADD COLUMN tool_call TEXT`);
		}
		await db.exec(
			`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_tool_call ON ${table}(tool_call) WHERE tool_call IS NOT NULL`,
		);
	}

	// FTS5 virtual tables for search
	await sql`CREATE VIRTUAL TABLE IF NOT EXISTS users_fts USING fts5(
		handle, profile, content=users, content_rowid=rowid
	)`;

	await sql`CREATE VIRTUAL TABLE IF NOT EXISTS journal_fts USING fts5(
		topic, content, content=journal, content_rowid=rowid
	)`;

	// Triggers to keep FTS in sync
	await sql`CREATE TRIGGER IF NOT EXISTS users_ai AFTER INSERT ON users BEGIN
		INSERT INTO users_fts(rowid, handle, profile) VALUES (new.rowid, new.handle, new.profile);
	END`;

	await sql`CREATE TRIGGER IF NOT EXISTS users_au AFTER UPDATE ON users BEGIN
		INSERT INTO users_fts(users_fts, rowid, handle, profile) VALUES ('delete', old.rowid, old.handle, old.profile);
		INSERT INTO users_fts(rowid, handle, profile) VALUES (new.rowid, new.handle, new.profile);
	END`;

	await sql`CREATE TRIGGER IF NOT EXISTS users_ad AFTER DELETE ON users BEGIN
		INSERT INTO users_fts(users_fts, rowid, handle, profile) VALUES ('delete', old.rowid, old.handle, old.profile);
	END`;

	await sql`CREATE TRIGGER IF NOT EXISTS journal_ai AFTER INSERT ON journal BEGIN
		INSERT INTO journal_fts(rowid, topic, content) VALUES (new.rowid, new.topic, new.content);
	END`;

	await sql`CREATE TRIGGER IF NOT EXISTS journal_ad AFTER DELETE ON journal BEGIN
		INSERT INTO journal_fts(journal_fts, rowid, topic, content) VALUES ('delete', old.rowid, old.topic, old.content);
	END`;

	const [rebuilt] = await sql`SELECT 1 FROM state WHERE key = 'fts_rebuilt_at'`;
	if (!rebuilt) {
		// Regenerates the indexes from their content tables, which are not changed.
		await sql`INSERT INTO users_fts(users_fts) VALUES ('rebuild')`;
		await sql`INSERT INTO journal_fts(journal_fts) VALUES ('rebuild')`;
		await sql`INSERT INTO state (key, value) VALUES ('fts_rebuilt_at', ${String(Date.now())})`;
	}
}
