import type { Message } from "@earendil-works/pi-ai";
import {
	calculateContextTokens,
	estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import { contentText, renderSystemMessageUpdate } from "@earendil-works/pi-ai/utils/text";
import {
	AgentDoc,
	GenerationTask,
	hook,
	LiveDoc,
	type HookRegistration,
} from "@earendil-works/pi-durable";
import { formatContextMeter, formatRunStatus } from "./prompt.js";

const SUMMARY_PREFIX = "The conversation history before this point was compacted";

/**
 * The transcript with every system message after the first rendered as an update message where it stands. Workers AI
 * gets one leading system prompt, so a section change folded into it would invalidate the provider's prompt cache for
 * the whole conversation; this way the leading prompt changes only when Pi writes a fresh baseline after a compaction.
 * Tool changes stay on a system message with no text, which still folds into the request's tool list.
 */
export function stabilize(messages: readonly Message[]): Message[] {
	const first = messages.findIndex((message) => message.role === "system");
	return messages.flatMap((message, index): Message[] => {
		if (message.role !== "system" || index === first) return [message];
		const { toolsAdded, toolsRemoved, ...prompt } = message;
		const text = renderSystemMessageUpdate(prompt);
		const stable: Message[] = [];
		if (toolsAdded?.length || toolsRemoved?.length) {
			stable.push({
				role: "system",
				content: "",
				...(toolsAdded?.length ? { toolsAdded } : {}),
				...(toolsRemoved?.length ? { toolsRemoved } : {}),
				timestamp: message.timestamp,
			});
		}
		if (text.length > 0) {
			stable.push({
				role: "user",
				content: `<system-update>\n${text}\n</system-update>`,
				timestamp: message.timestamp,
			});
		}
		return stable;
	});
}

/**
 * Tokens in a request of `messages`, counted as Pi counts them for compaction: the usage of the newest response since
 * the last summary, plus estimates of the messages after it. Responses kept from before a summary report the usage of
 * requests that still held the summarized history, so they are skipped.
 */
export function contextTokens(messages: readonly Message[]): number {
	const summary = messages.findLast(
		(message) => message.role === "user" && contentText(message.content).startsWith(SUMMARY_PREFIX),
	);
	const since = summary?.timestamp ?? Number.NEGATIVE_INFINITY;
	const measured = messages.findLastIndex(
		(message) =>
			message.role === "assistant" &&
			message.timestamp >= since &&
			calculateContextTokens(message.usage) > 0,
	);
	const response = messages[measured];
	let tokens = response?.role === "assistant" ? calculateContextTokens(response.usage) : 0;
	for (const message of messages.slice(measured + 1)) tokens += estimateMessageTokens(message);
	return tokens;
}

/**
 * Sends section changes as update messages, and the run's tool round and context size as a last message that only that
 * request sees. `compactAt` is the context size at which Pi starts summarizing older history, when it does.
 */
export function stablePromptHook(compactAt?: number): HookRegistration {
	return hook(GenerationTask, {
		async beforeRequest({ messages }, api, context) {
			const stable = stabilize(messages);
			const live = await api.snapshot(LiveDoc, api.conversationId, context);
			const maxTurns = (await api.snapshot(AgentDoc, api.conversationId, context))?.maxTurns;
			if (!live?.run || maxTurns === undefined) return { messages: stable };
			const status: Message = {
				role: "user",
				content: `<run>\n${formatRunStatus(live.run.turns, maxTurns)}\n${formatContextMeter(contextTokens(stable), compactAt)}\n</run>`,
				timestamp: api.now(),
			};
			return { messages: [...stable, status] };
		},
	});
}
