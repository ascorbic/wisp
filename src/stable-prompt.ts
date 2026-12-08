import type { Message } from "@earendil-works/pi-ai";
import { renderSystemMessageUpdate } from "@earendil-works/pi-ai/utils/text";
import {
	AgentDoc,
	GenerationTask,
	hook,
	LiveDoc,
	type HookRegistration,
} from "@earendil-works/pi-durable";
import { formatRunStatus } from "./prompt.js";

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

/** Sends section changes as update messages, and the run's tool round as a last message that only that request sees. */
export function stablePromptHook(): HookRegistration {
	return hook(GenerationTask, {
		async beforeRequest({ messages }, api, context) {
			const stable = stabilize(messages);
			const live = await api.snapshot(LiveDoc, api.conversationId, context);
			const maxTurns = (await api.snapshot(AgentDoc, api.conversationId, context))?.maxTurns;
			if (!live?.run || maxTurns === undefined) return { messages: stable };
			const status: Message = {
				role: "user",
				content: `<run>\n${formatRunStatus(live.run.turns, maxTurns)}\n</run>`,
				timestamp: api.now(),
			};
			return { messages: [...stable, status] };
		},
	});
}
