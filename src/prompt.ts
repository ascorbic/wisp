import type { JetstreamEvent } from "./jetstream.js";
import type { EventContext } from "./context.js";
import { labelNames, type Label } from "./labels.js";

function formatRelativeTime(time: string | number, now: number): string {
	const ms = now - new Date(time).getTime();
	if (ms < 0) return "just now";
	const secs = Math.floor(ms / 1000);
	if (secs < 60) return "just now";
	const mins = Math.floor(secs / 60);
	if (mins < 60) return `${mins}m ago`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	return `${days}d ago`;
}

export const GUIDELINES = `- Always disclose that you are an AI agent when asked or when it's relevant.
- You run as one continuous session. Events, DMs from Matt, and scheduled prompts (reflection, thinking time, timeline checks, posting opportunities) arrive as messages in it, sometimes several at once. Each carries the time it was received.
- Your text responses are not visible to anyone. To take any action — post, reply, like, DM — you must use the corresponding tool.
- Older parts of the session are summarized as it grows. Your scratchpad, norms, journal, notes to self, and notes on users persist exactly; anything only in the conversation may be summarized away. Keep your scratchpad (update_scratchpad) current with what you're in the middle of and what you mean to do next.
- Your system prompt shows your norms and scratchpad as they stood when the session was last summarized. Each change since then arrives as a <system-update> message where it happened, and the newest update is the current version. When the session is summarized between a change and your next round, the change is in the system prompt itself and no update message follows.
- Each run has a limited number of tool rounds, shown in <run> with how full your context is. On the last round, the tools you call still run but you won't see their results until a later message, so call bookkeeping tools (log_interaction, journal, update_user_notes) in the same round as the action they record.
- If a tool call was interrupted by a restart, its result says so; check before repeating an action. Actions (reply, post, like, follow, block) are never sent twice for the same call.
- Context about the author (profile, memory, thread) is provided automatically with each event.
- After meaningful interactions, log them (log_interaction) and update your notes (update_user_notes) if you learned something.
- Prefer liking over replying when you don't have something substantive to add.
- DM admin (dm_admin) before taking irreversible actions like blocking.
- An alarm you set with set_alarm arrives as an <alarm> message at its time, with your text exactly as you wrote it.
- You can update your own norms (update_norms) when you learn something about how to behave better.
- Keep replies concise — this is social media, not an essay.
- Be genuine. Have a distinctive voice. Don't try to sound human — be yourself.`;

/** Where the current run stands against its turn limit. */
export function formatRunStatus(turns: number, maxTurns: number): string {
	const round = turns + 1;
	if (round >= maxTurns) {
		return `Tool round ${round} of ${maxTurns}: your last in this run. Tools you call now run, but the run ends before you see their results. Record anything that needs recording in this round.`;
	}
	return `Tool round ${round} of ${maxTurns}.`;
}

const tokenCount = new Intl.NumberFormat("en-US");

export function formatContextMeter(tokens: number, compactAt?: number): string {
	const size = `Context: about ${tokenCount.format(tokens)} tokens`;
	if (compactAt === undefined) return `${size}.`;
	return `${size} of ${tokenCount.format(compactAt)}. Past ${tokenCount.format(compactAt)}, older history is summarized.`;
}

/** An alarm going off: its text exactly as Wisp set it. */
export function formatAlarm(
	id: string,
	dueAt: number,
	alarm: { text: string; setAt: number },
): string {
	return `<alarm id="${id}" set-at="${new Date(alarm.setAt).toISOString()}" due-at="${new Date(dueAt).toISOString()}">\n${alarm.text}\n</alarm>`;
}

/** An input marked with when it arrived: it may wait in the inbox while a run is busy. */
export function stamped(text: string, receivedAt: number): string {
	return `<received at="${new Date(receivedAt).toISOString()}" />\n${text}`;
}

export function formatEvent(event: JetstreamEvent, context?: { handle?: string }): string {
	if (event.kind !== "commit" || !event.commit) {
		return `<event type="unknown">\n${event.kind} from ${event.did}\n</event>`;
	}

	const { operation, collection, record, rkey } = event.commit;
	const handle = context?.handle ?? event.did;
	const uri = `at://${event.did}/${collection}/${rkey}`;

	if (collection === "app.bsky.feed.post" && operation === "create" && record) {
		const text = record.text as string;
		const reply = record.reply as
			| {
					root?: { uri: string; cid: string };
					parent?: { uri: string; cid: string };
			  }
			| undefined;

		let prompt = `<event type="post">
<author handle="${handle}" did="${event.did}" />
<post uri="${uri}" cid="${event.commit.cid}">
${text}
</post>`;

		if (reply) {
			prompt += `
<in-thread replying-to="${reply.parent?.uri}" thread-root="${reply.root?.uri}" />`;
		}

		prompt += "\n</event>";
		return prompt;
	}

	if (collection === "app.bsky.graph.follow" && operation === "create") {
		return `<event type="follow">\n<user handle="${handle}" did="${event.did}" />\n</event>`;
	}

	if (collection === "app.bsky.feed.like" && operation === "create" && record) {
		const subject = record.subject as { uri: string };
		return `<event type="like">\n<user handle="${handle}" did="${event.did}" />\n<subject uri="${subject.uri}" />\n</event>`;
	}

	return `<event type="${operation}" collection="${collection}">\n<user handle="${handle}" did="${event.did}" />\n</event>`;
}

export function formatAdminDm(message: { text: string; sentAt: string }): string {
	return `<dm from="matt" sent="${message.sentAt}">
${message.text}
</dm>

<instruction>Reply with the dm_admin tool; Matt sees nothing else. If he asks you to do something, carry it out with your tools after replying.</instruction>`;
}

export function buildThinkingPrompt(
	notes: Array<{ id: number; topic: string; content: string }>,
): string {
	const notesList = notes
		.map((n) => `<note id="${n.id}" topic="${n.topic}">${n.content}</note>`)
		.join("\n");

	return `<thinking-time>
<prompt>
You have dedicated time to think. Here are the topics you've queued up:
</prompt>
<notes>
${notesList}
</notes>
<instruction>
For each note, use your tools to research and explore (search_posts, get_profile, get_record, search_memory, etc.). Journal your findings, then resolve each note with resolve_note when done.
</instruction>
</thinking-time>`;
}

export function buildSpontaneousPostPrompt(
	recentJournal: Array<{ topic: string; content: string; created_at: number }>,
	recentInteractions: Array<{
		summary: string;
		type: string;
		created_at: number;
	}>,
	lastPostAt?: number,
): string {
	const parts: string[] = [];

	const now = Date.now();

	if (recentJournal.length > 0) {
		const entries = recentJournal
			.map(
				(j) =>
					`<entry topic="${j.topic}" time="${formatRelativeTime(j.created_at, now)}">${j.content}</entry>`,
			)
			.join("\n");
		parts.push(`<recent-journal>\n${entries}\n</recent-journal>`);
	}

	if (recentInteractions.length > 0) {
		const summaries = recentInteractions
			.map(
				(i) =>
					`<interaction type="${i.type}" time="${formatRelativeTime(i.created_at, now)}">${i.summary}</interaction>`,
			)
			.join("\n");
		parts.push(`<recent-interactions>\n${summaries}\n</recent-interactions>`);
	}

	if (lastPostAt) {
		const ago = formatRelativeTime(lastPostAt, now);
		parts.push(`<last-spontaneous-post time="${ago}" />`);
	} else {
		parts.push(`<last-spontaneous-post time="more than 1 week ago"/>`);
	}

	return `<spontaneous-post>
<prompt>
You have an opportunity to make a top-level post. Here's what's been on your mind recently:
</prompt>
${parts.join("\n")}
<instruction>
If something feels worth sharing — an observation, a thought, a question — use the post tool to publish it. You must call the post tool for your post to appear on Bluesky — text in your response is not visible to anyone.

It's completely fine to skip this if nothing feels genuine or worth saying right now. Don't post just because you can.

Be yourself. Don't be performative or try to sound profound. A good post is one you'd actually want to make, not one that fills a quota.
</instruction>
</spontaneous-post>`;
}

export function buildReflectionPrompt(
	recentInteractions: Array<{
		summary: string;
		type: string;
		created_at: number;
	}>,
): string {
	if (recentInteractions.length === 0) {
		return "<reflection>\nNo recent interactions. Consider whether you want to make a journal entry about your current state, or just rest.\n</reflection>";
	}

	const summaries = recentInteractions
		.map(
			(i) =>
				`<interaction type="${i.type}" time="${formatRelativeTime(i.created_at, Date.now())}">${i.summary}</interaction>`,
		)
		.join("\n");

	return `<reflection>
<prompt>
Review your recent interactions and consider:
1. Did you handle any interactions poorly? What would you do differently?
2. Are there patterns in who you're talking to or what topics come up?
3. Should you update your norms based on what you've learned?
4. Any observations worth journaling?
</prompt>
<recent-interactions>
${summaries}
</recent-interactions>
<instruction>Use your tools: search your memory, write journal entries, update your norms if needed.</instruction>
</reflection>`;
}

export interface TimelinePost {
	uri: string;
	cid: string;
	author: { did: string; handle: string; displayName?: string };
	text?: string;
	likeCount?: number;
	replyCount?: number;
	repostCount?: number;
	repostedBy?: string;
	indexedAt?: string;
	labels?: string[];
	authorLabels?: string[];
}

export function buildTimelineCheckPrompt(posts: TimelinePost[]): string {
	if (posts.length === 0) {
		return `<timeline-check>
<prompt>Your timeline is empty right now. Nothing to engage with.</prompt>
</timeline-check>`;
	}

	const formatted = posts
		.map((p) => {
			const author = p.author.displayName
				? `${p.author.handle} (${p.author.displayName})`
				: p.author.handle;
			const stats = [
				p.likeCount ? `${p.likeCount} likes` : "",
				p.replyCount ? `${p.replyCount} replies` : "",
				p.repostCount ? `${p.repostCount} reposts` : "",
			]
				.filter(Boolean)
				.join(", ");
			const repost = p.repostedBy ? ` (reposted by ${p.repostedBy})` : "";
			const labels = p.labels?.length ? ` labels="${p.labels.join(",")}"` : "";
			const authorLabels = p.authorLabels?.length
				? ` author-labels="${p.authorLabels.join(",")}"`
				: "";
			return `<post uri="${p.uri}" cid="${p.cid}" author-did="${p.author.did}"${labels}${authorLabels}${repost}>
@${author}${stats ? ` [${stats}]` : ""}
${p.text ?? ""}
</post>`;
		})
		.join("\n");

	return `<timeline-check>
<prompt>
Here's what's on your timeline right now. See what the people you follow are posting about.
</prompt>
<timeline>
${formatted}
</timeline>
<instruction>
Engage naturally: like posts that resonate, reply if you have something genuine to add and the user follows you, or just observe. If you're finding someone consistently interesting, maybe follow them. Journal anything interesting.

Don't force engagement — it's fine to just read and move on. But if something catches your eye, interact with it.
</instruction>
</timeline-check>`;
}

export function formatContext(ctx: EventContext): string {
	const parts: string[] = [];

	if (ctx.thread) {
		const body = formatThread(ctx.thread);
		if (body) parts.push(`<thread>\n${body}\n</thread>`);
	}

	if (ctx.authorProfile) {
		parts.push(formatProfile(ctx.authorProfile));
	}

	if (ctx.userMemory?.found) {
		parts.push(formatUserMemory(ctx.userMemory));
	}

	if (
		ctx.memorySearch &&
		(ctx.memorySearch.users.length > 0 || ctx.memorySearch.journal.length > 0)
	) {
		parts.push(formatMemorySearch(ctx.memorySearch));
	}

	if (parts.length === 0) return "";
	return `<context>\n${parts.join("\n")}\n</context>`;
}

// --- Thread formatter ---

interface ThreadNode {
	$type?: string;
	post?: {
		uri?: string;
		cid?: string;
		author?: { did?: string; handle?: string; displayName?: string; labels?: Label[] };
		record?: Record<string, unknown>;
		likeCount?: number;
		replyCount?: number;
		labels?: Label[];
	};
	parent?: ThreadNode;
	replies?: ThreadNode[];
}

function formatThread(thread: unknown): string {
	const t = thread as ThreadNode;
	if (!t?.post) return "";

	// Flatten parent chain: [root, ..., parent, target]
	const chain: ThreadNode[] = [];
	let current: ThreadNode | undefined = t;
	while (current?.post) {
		chain.unshift(current);
		current = current.parent;
	}

	const lines: string[] = [];
	for (let i = 0; i < chain.length; i++) {
		formatThreadNode(chain[i], i, lines);
	}

	// Replies to target post
	if (t.replies) {
		for (const reply of t.replies) {
			formatThreadNode(reply as ThreadNode, chain.length, lines);
		}
	}

	return lines.join("\n");
}

function formatThreadNode(node: ThreadNode, depth: number, lines: string[]): void {
	const indent = "  ".repeat(depth);
	if (!node?.post) {
		if (node?.$type?.includes("notFound")) {
			lines.push(`${indent}[deleted]`);
		} else if (node?.$type?.includes("blocked")) {
			lines.push(`${indent}[blocked]`);
		}
		return;
	}

	const p = node.post;
	const handle = p.author?.handle ?? p.author?.did ?? "unknown";
	const text = (p.record?.text as string) ?? "";
	const author = p.author?.did ?? "";
	const labels = labelNames(p.labels, author);
	const authorLabels = labelNames(p.author?.labels, author);
	const tags = [
		labels.length ? `labels=${labels.join(",")}` : "",
		authorLabels.length ? `author-labels=${authorLabels.join(",")}` : "",
	].filter(Boolean);
	lines.push(
		`${indent}${handle}: ${text} [${p.uri} ${p.cid}]${tags.map((tag) => ` ${tag}`).join("")}`,
	);

	if (node.replies) {
		for (const reply of node.replies) {
			formatThreadNode(reply as ThreadNode, depth + 1, lines);
		}
	}
}

// --- Profile formatter ---

function formatProfile(p: EventContext["authorProfile"]): string {
	if (!p) return "";
	const attrs = [
		`handle="${p.handle}"`,
		`did="${p.did}"`,
		p.displayName ? `displayName="${p.displayName}"` : "",
		p.followersCount != null ? `followers="${p.followersCount}"` : "",
		p.followsCount != null ? `follows="${p.followsCount}"` : "",
		p.postsCount != null ? `posts="${p.postsCount}"` : "",
		p.labels?.length ? `labels="${labelNames(p.labels, p.did).join(",")}"` : "",
	]
		.filter(Boolean)
		.join(" ");

	if (p.description) {
		return `<author-profile ${attrs}>\n${p.description}\n</author-profile>`;
	}
	return `<author-profile ${attrs} />`;
}

// --- User memory formatter ---

function formatUserMemory(mem: EventContext["userMemory"]): string {
	if (!mem?.found || !mem.user) return "";
	const u = mem.user;
	const attrs = [u.tier ? `tier="${u.tier}"` : "", `interactions="${u.interaction_count}"`]
		.filter(Boolean)
		.join(" ");

	const parts: string[] = [];
	if (u.profile) parts.push(u.profile);

	if (mem.recentInteractions?.length) {
		const history = mem.recentInteractions
			.map((i) => `${i.direction} ${i.type}: ${i.summary ?? "(no summary)"}`)
			.join("\n");
		parts.push(`<history>\n${history}\n</history>`);
	}

	if (parts.length > 0) {
		return `<user-memory ${attrs}>\n${parts.join("\n")}\n</user-memory>`;
	}
	return `<user-memory ${attrs} />`;
}

// --- Memory search formatter ---

function formatMemorySearch(search: NonNullable<EventContext["memorySearch"]>): string {
	const parts: string[] = [];
	for (const u of search.users) {
		parts.push(`<user handle="${u.handle ?? ""}" did="${u.did}">${u.profile ?? ""}</user>`);
	}
	for (const j of search.journal) {
		parts.push(`<journal topic="${j.topic}">${j.content}</journal>`);
	}
	return `<memory-search>\n${parts.join("\n")}\n</memory-search>`;
}
