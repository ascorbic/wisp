import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { CompactionTask, hook, type HookRegistration } from "@earendil-works/pi-durable";

export const LEDGER_MAX_ENTRIES = 300;
const ARGUMENT_MAX_CHARS = 300;
const OUTCOME_MAX_CHARS = 200;
const TOOL_RESULT_MAX_CHARS = 2000;
const SUMMARY_MAX_TOKENS = 16_384;
const SUMMARY_ATTEMPTS = 2;

const LEDGER_TOOLS = new Set([
	"reply",
	"post",
	"like",
	"follow",
	"unfollow",
	"block",
	"delete_post",
	"put_record",
	"update_profile",
	"dm_admin",
	"log_interaction",
	"correct_interaction",
	"journal",
	"note_to_self",
	"update_note",
	"resolve_note",
	"set_alarm",
	"cancel_alarm",
	"update_user_notes",
	"set_user_tier",
	"update_norms",
	"update_scratchpad",
]);

/** Tools that replace a whole document: the ledger gives their text as a length. */
const DOCUMENT_TOOLS = new Set(["update_norms", "update_scratchpad"]);

const LEDGER_OPEN = "<action-ledger>";
const LEDGER_CLOSE = "</action-ledger>";
const LEDGER_HEADER =
	"Every action and record call in the summarized history, oldest first, copied from the calls themselves.";
const LEDGER_BLOCK = /<action-ledger>\n([\s\S]*?)\n<\/action-ledger>/;
const OMITTED_LINE = /^\((\d+) earlier entries omitted\)$/;

export interface Ledger {
	omitted: number;
	entries: string[];
}

const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read part of an AI agent's session, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARIZATION_PROMPT = `The conversation above is part of the continuous session of Wisp, an AI agent on Bluesky. Its inputs are events (mentions, replies, likes, follows), DMs from its admin Matt, and scheduled prompts (reflection, thinking time, timeline checks, posting opportunities); the rest is Wisp's own tool calls and their results. Create a checkpoint summary Wisp will use to carry on. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

A ledger of every action and record call (replies, posts, likes, follows, DMs, journal entries, logged interactions) is kept verbatim alongside your summary, so don't list each one; say what they were for and what came of them.

Use this EXACT format:

## People & Threads
- [handle (DID): who they are, what was discussed, where the conversation stands, AT URIs of the posts involved]

## Open Items
- [Questions put to Wisp not yet answered, follow-ups promised, things Wisp said it would do, requests from Matt not yet done]

## Matt
- [What Matt asked or told Wisp, and what was done about it]

## Decisions & Lessons
- [What Wisp decided or learned, and why]

## Problems
- [Tool errors and other failures, with their error text]

## Critical Context
- [Any other data needed to carry on, or "(none)"]

Keep each section concise and write "(none)" for an empty one. Copy DIDs, handles, AT URIs, CIDs, numbers, dates, times and error messages exactly as they appear; never round, shorten or paraphrase them.`;

function isoSeconds(timestamp: number): string {
	return new Date(timestamp).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function oneLine(text: string, maxChars: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars)}… (${flat.length} chars)`;
}

function compactArgument(value: unknown, document: boolean): unknown {
	if (typeof value === "string") {
		if (document) return `(${value.length} chars)`;
		return value.length <= ARGUMENT_MAX_CHARS
			? value
			: `${value.slice(0, ARGUMENT_MAX_CHARS)}… (${value.length} chars)`;
	}
	if (Array.isArray(value)) return value.map((item) => compactArgument(item, document));
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		if (typeof record.uri === "string" && typeof record.cid === "string") return record.uri;
		return Object.fromEntries(
			Object.entries(record).map(([key, item]) => [key, compactArgument(item, document)]),
		);
	}
	return value;
}

function contentText(content: Message["content"]): string {
	if (typeof content === "string") return content;
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function parseLedger(text: string): Ledger | undefined {
	const match = LEDGER_BLOCK.exec(text);
	if (!match) return undefined;
	const ledger: Ledger = { omitted: 0, entries: [] };
	for (const line of match[1].split("\n")) {
		const omitted = OMITTED_LINE.exec(line);
		if (omitted) ledger.omitted = Number(omitted[1]);
		else if (line !== LEDGER_HEADER && line !== "(none)" && line) ledger.entries.push(line);
	}
	return ledger;
}

/**
 * The ledger of the summarized messages: an earlier summary's ledger, then every action and record call in order with
 * its outcome, capped at the newest `LEDGER_MAX_ENTRIES`.
 */
export function buildLedger(messages: readonly Message[]): Ledger {
	let ledger: Ledger = { omitted: 0, entries: [] };
	const outcomes = new Map<string, string>();
	for (const message of messages) {
		if (message.role === "toolResult") {
			const text = oneLine(contentText(message.content), OUTCOME_MAX_CHARS);
			outcomes.set(message.toolCallId, message.isError ? `error: ${text}` : `ok ${text}`);
		}
	}

	for (const message of messages) {
		if (message.role === "user") {
			ledger = parseLedger(contentText(message.content)) ?? ledger;
		} else if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall" || !LEDGER_TOOLS.has(block.name)) continue;
				const args = JSON.stringify(
					compactArgument(block.arguments, DOCUMENT_TOOLS.has(block.name)),
				);
				const outcome = outcomes.get(block.id) ?? "no result yet";
				ledger.entries.push(`${isoSeconds(message.timestamp)} ${block.name} ${args} → ${outcome}`);
			}
		}
	}

	const excess = ledger.entries.length - LEDGER_MAX_ENTRIES;
	if (excess > 0) {
		ledger.omitted += excess;
		ledger.entries = ledger.entries.slice(excess);
	}
	return ledger;
}

function formatLedger({ omitted, entries }: Ledger): string {
	const lines = [LEDGER_OPEN, LEDGER_HEADER];
	if (omitted > 0) lines.push(`(${omitted} earlier entries omitted)`);
	lines.push(...(entries.length > 0 ? entries : ["(none)"]), LEDGER_CLOSE);
	return lines.join("\n");
}

export function composeSummary(narrative: string, ledger: Ledger): string {
	return `${narrative.trim()}\n\n${formatLedger(ledger)}`;
}

/** The summarized messages as a plain transcript, without an earlier summary's ledger. */
export function serializeConversation(messages: readonly Message[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			const text = contentText(message.content).replace(LEDGER_BLOCK, "").trim();
			if (text) parts.push(`[Input]: ${text}`);
		} else if (message.role === "assistant") {
			const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
			const toolCalls = message.content.flatMap((block) =>
				block.type === "toolCall" ? [`${block.name}(${JSON.stringify(block.arguments)})`] : [],
			);
			if (text.length > 0) parts.push(`[Wisp]: ${text.join("\n")}`);
			if (toolCalls.length > 0) parts.push(`[Wisp tool calls]: ${toolCalls.join("; ")}`);
		} else if (message.role === "toolResult") {
			const text = contentText(message.content);
			const truncated =
				text.length <= TOOL_RESULT_MAX_CHARS
					? text
					: `${text.slice(0, TOOL_RESULT_MAX_CHARS)}\n[... ${text.length - TOOL_RESULT_MAX_CHARS} more characters truncated]`;
			parts.push(
				`[Tool ${message.isError ? "error" : "result"} ${message.toolName}]: ${truncated}`,
			);
		}
	}
	return parts.join("\n\n");
}

/**
 * Replaces Pi's summarizer: the model writes the narrative with Wisp's prompt, and the ledger is built from the
 * messages themselves. When the model fails twice the summary is the ledger alone, so the record of what Wisp did
 * always carries forward.
 */
export function compactionHook(model: Model<Api>): HookRegistration {
	return hook(CompactionTask, {
		async beforeCompact({ messages }, api) {
			const ledger = buildLedger(messages);
			const now = Date.now();
			const request: Message[] = [
				{ role: "system", content: SUMMARIZATION_SYSTEM_PROMPT, timestamp: now },
				{
					role: "user",
					content: [
						{
							type: "text",
							text: `<conversation>\n${serializeConversation(messages)}\n</conversation>\n\n${SUMMARIZATION_PROMPT}`,
						},
					],
					timestamp: now,
				},
			];

			let failure = "";
			for (let attempt = 1; attempt <= SUMMARY_ATTEMPTS; attempt++) {
				try {
					const message = await api.models.completeSimple(
						model,
						{ messages: request },
						{ maxTokens: SUMMARY_MAX_TOKENS, cacheRetention: "none" },
					);
					const text = contentText(message.content).trim();
					if (message.stopReason !== "error" && message.stopReason !== "aborted" && text) {
						return { kind: "summary", summary: composeSummary(text, ledger) };
					}
					failure = message.errorMessage ?? `stop reason ${message.stopReason}`;
				} catch (error) {
					failure = String(error);
				}
				console.error(`Compaction summary attempt ${attempt} failed: ${failure}`);
			}

			const unavailable = `## Summary unavailable\nThe summarizer failed (${failure}), so older conversation was not summarized. Check your journal, user notes and scratchpad for what it held.`;
			return { kind: "summary", summary: composeSummary(unavailable, ledger) };
		},
	});
}
