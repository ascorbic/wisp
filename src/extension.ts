import type { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import {
	defineExtension,
	LiveDoc,
	section,
	type Extension,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Bluesky } from "./bluesky.js";
import { getState, sqlOn } from "./db.js";
import { formatRunStatus, GUIDELINES } from "./prompt.js";
import { blueskyTools } from "./tools/bluesky.js";
import { identityTools } from "./tools/identity.js";
import { memoryTools } from "./tools/memory.js";

function logged(tool: ToolRegistration): ToolRegistration {
	return {
		...tool,
		async execute(args, api, context) {
			console.log(`Tool call: ${tool.name}(${JSON.stringify(args)})`);
			try {
				const result = await tool.execute(args, api, context);
				console.log(`Tool result: ${tool.name} → ${JSON.stringify(result).slice(0, 500)}`);
				return result;
			} catch (error) {
				console.error(`Tool error: ${tool.name}`, error);
				throw error;
			}
		},
	};
}

/** Everything Wisp can do and see, as one extension that every run selects. */
export function wispExtension(
	db: DurableObjectSqliteDatabase,
	bluesky: () => Promise<Bluesky>,
): Extension {
	const sql = sqlOn(db);
	const tools: ToolRegistration[] = [
		...memoryTools(db),
		...identityTools(sql),
		...blueskyTools(bluesky, sql),
	];

	return defineExtension({
		name: "wisp",
		tools: tools.map(logged),
		sections: [
			section("identity", async () => getState(sql, "identity")),
			section("norms", async () => (await getState(sql, "norms")) || undefined),
			section("guidelines", () => GUIDELINES),
			section("scratchpad", async () => (await getState(sql, "scratchpad")) || "(empty)"),
			section("run", async ({ conversationId, agent, read }, context) => {
				const live = await read.snapshot(LiveDoc, conversationId, context);
				if (!live?.run || agent.maxTurns === undefined) return undefined;
				return formatRunStatus(live.run.turns, agent.maxTurns);
			}),
		],
	});
}
