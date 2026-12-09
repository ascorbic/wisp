import { DatabaseSync } from "node:sqlite";
import { NodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../schema.js";
import { getState, sqlOn, type Sql } from "../db.js";
import { identityTools, NORMS_WARN_CHARS } from "./identity.js";

let sql: Sql;

beforeEach(async () => {
	const db = new NodeSqliteDatabase(new DatabaseSync(":memory:"));
	await migrate(db);
	sql = sqlOn(db);
});

async function updateNorms(norms: string) {
	const tool = identityTools(sql).find((candidate) => candidate.name === "update_norms")!;
	const result = await tool.execute({ norms } as never, {} as ToolExecutionApi, {} as Context);
	const [block] = (result as { output: Array<{ text: string }> }).output;
	return JSON.parse(block!.text);
}

describe("update_norms", () => {
	it("saves norms within the size guide without a warning", async () => {
		const norms = "n".repeat(NORMS_WARN_CHARS);
		expect(await updateNorms(norms)).toEqual({ updated: true });
		expect(await getState(sql, "norms")).toBe(norms);
	});

	it("saves norms over the size guide and warns", async () => {
		const norms = "n".repeat(NORMS_WARN_CHARS + 1);
		const result = await updateNorms(norms);
		expect(result.updated).toBe(true);
		expect(result.warning).toContain(`${NORMS_WARN_CHARS + 1} characters`);
		expect(await getState(sql, "norms")).toBe(norms);
	});
});
