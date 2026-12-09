import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { setState, type Sql } from "../db.js";
import { json, toolError } from "./result.js";

export const SCRATCHPAD_MAX_CHARS = 8000;
export const NORMS_WARN_CHARS = 20_000;

export function identityTools(sql: Sql) {
	return [
		defineTool({
			name: "update_norms",
			description:
				"Rewrite your behavioral norms. These are YOUR rules that YOU maintain. Update them when you learn something about how to behave better in social situations. Your norms are shown in your system prompt.",
			parameters: obj({
				norms: str({
					description:
						"Your complete updated norms text. This replaces the current norms entirely.",
				}),
			}),
			replay: "safe",
			async execute({ norms }) {
				await setState(sql, "norms", norms);
				if (norms.length <= NORMS_WARN_CHARS) return json({ updated: true });
				return json({
					updated: true,
					warning: `Your norms are ${norms.length} characters, over the ${NORMS_WARN_CHARS} guide. They are saved, but they fill every request: it's time to make them smaller, keeping operative rules here and moving history and examples to your journal.`,
				});
			},
		}),

		defineTool({
			name: "update_scratchpad",
			description: `Rewrite your scratchpad: your working notes on what you're doing now and what you mean to do next. It is shown in your system prompt and survives context compaction. Replaces the current scratchpad entirely. At most ${SCRATCHPAD_MAX_CHARS} characters.`,
			parameters: obj({
				content: str({ description: "Your complete updated scratchpad" }),
			}),
			replay: "safe",
			async execute({ content }) {
				if (content.length > SCRATCHPAD_MAX_CHARS) {
					return toolError(
						`Scratchpad is ${content.length} characters; the limit is ${SCRATCHPAD_MAX_CHARS}. Cut at least ${content.length - SCRATCHPAD_MAX_CHARS} characters, moving anything worth keeping to your journal.`,
					);
				}
				await setState(sql, "scratchpad", content);
				return json({ updated: true });
			},
		}),
	];
}
