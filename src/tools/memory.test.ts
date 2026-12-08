import { DatabaseSync } from "node:sqlite";
import { NodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../schema.js";
import { memoryTools } from "./memory.js";

let db: NodeSqliteDatabase;

beforeEach(async () => {
	db = new NodeSqliteDatabase(new DatabaseSync(":memory:"));
	await migrate(db);
	await db.run(
		"INSERT INTO journal (topic, content, created_at) VALUES (?, ?, ?)",
		"moderation",
		"Reviewed the cut-block thread and the label.haus labeler",
		0,
	);
});

async function search(query: string) {
	const tool = memoryTools(db).find((candidate) => candidate.name === "search_memory")!;
	const result = await tool.execute({ query }, {} as ToolExecutionApi, {} as Context);
	const [block] = (result as { output: Array<{ text: string }> }).output;
	return JSON.parse(block!.text) as { journal: Array<{ topic: string }>; searchedAs?: string };
}

describe("search_memory", () => {
	it("matches plain terms as FTS5 queries", async () => {
		const result = await search("moderation");
		expect(result.journal.map((entry) => entry.topic)).toEqual(["moderation"]);
		expect(result.searchedAs).toBeUndefined();
	});

	it("matches dotted terms as phrases", async () => {
		const result = await search("label.haus");
		expect(result.journal).toHaveLength(1);
		expect(result.searchedAs).toBe('"label.haus"');
	});

	it("matches hyphenated terms as phrases", async () => {
		const result = await search("cut-block");
		expect(result.journal).toHaveLength(1);
		expect(result.searchedAs).toBe('"cut-block"');
	});
});
