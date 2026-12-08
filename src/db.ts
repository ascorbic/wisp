import type { SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";

/**
 * Tagged template over a SQLite executor. Values are bound as positional parameters, never interpolated.
 *
 * Every write to this object's SQLite must go through an executor from `DurableObjectSqliteDatabase` (or a
 * transaction it opened): Pi's commits are async `ctx.storage.transaction()` calls, and a direct
 * `ctx.storage.sql.exec()` write that lands while one is open joins it and rolls back with it.
 */
export type Sql = <T = Record<string, SqliteValue>>(
	strings: TemplateStringsArray,
	...values: SqliteValue[]
) => Promise<T[]>;

export function sqlOn(executor: SqliteExecutor): Sql {
	return <T>(strings: TemplateStringsArray, ...values: SqliteValue[]) =>
		executor.all(
			strings.reduce((query, part) => `${query}?${part}`),
			...values,
		) as Promise<T[]>;
}

/** Read-only synchronous queries for the Jetstream hot path. Never use it to write (see `Sql`). */
export type ReadSql = <T = Record<string, SqliteValue>>(
	strings: TemplateStringsArray,
	...values: SqliteValue[]
) => T[];

export function readSqlOn(storage: DurableObjectStorage): ReadSql {
	return <T>(strings: TemplateStringsArray, ...values: SqliteValue[]) =>
		storage.sql
			.exec(
				strings.reduce((query, part) => `${query}?${part}`),
				...(values as SqlStorageValue[]),
			)
			.toArray() as T[];
}

/** Wisp's own key/value state, kept in SQLite so writes share Pi's queue. */
export async function getState(sql: Sql, key: string): Promise<string | undefined> {
	const [row] = await sql<{ value: string }>`SELECT value FROM state WHERE key = ${key}`;
	return row?.value;
}

export async function setState(sql: Sql, key: string, value: string): Promise<void> {
	await sql`INSERT INTO state (key, value) VALUES (${key}, ${value})
		ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
}
