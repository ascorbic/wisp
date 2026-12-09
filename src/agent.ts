import { env, DurableObject } from "cloudflare:workers";
import { ok } from "@atcute/client";
import type { Did } from "@atcute/lexicons";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createRegistry,
	Harness,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	type HarnessSettings,
} from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { Scheduler } from "agents/schedules";
import { bluesky } from "./bluesky.js";
import { fetchEventContext } from "./context.js";
import { getState, readSqlOn, setState, sqlOn } from "./db.js";
import { labelNames } from "./labels.js";
import { wispExtension } from "./extension.js";
import { connectJetstream, type JetstreamEvent } from "./jetstream.js";
import {
	buildReflectionPrompt,
	buildSpontaneousPostPrompt,
	buildThinkingPrompt,
	buildTimelineCheckPrompt,
	formatAdminDm,
	formatAlarm,
	formatContext,
	formatEvent,
	stamped,
	type TimelinePost,
} from "./prompt.js";
import { migrate } from "./schema.js";
import type { AlarmPayload, Alarms } from "./tools/alarms.js";
import { listRecordsFromPds } from "./tools/bluesky.js";
import SEED_IDENTITY from "./seed-identity.txt" with { type: "txt" };

const TICK_INTERVAL_SECONDS = 60;
const REFLECTION_INTERVAL_SECONDS = 6 * 60 * 60;
const THINKING_INTERVAL_SECONDS = 2 * 60 * 60;
const TIMELINE_CHECK_INTERVAL_SECONDS = 90 * 60;
const POST_MIN_DELAY_SECONDS = 3 * 60 * 60;
const POST_MAX_DELAY_SECONDS = 6 * 60 * 60;
const CURSOR_PERSIST_INTERVAL = 30_000;

/** Tool rounds one run may take. */
const MAX_TURNS = 24;
/** Context size the session compacts at, whatever the model's window. */
const CONTEXT_BUDGET_TOKENS = 300_000;
const KEEP_RECENT_TOKENS = 50_000;
/** How far below the budget Pi starts summarizing in the background, while runs continue. */
const BACKGROUND_COMPACTION_TOKENS = 32_768;

const RATE_LIMIT_PER_DID_WINDOW = 10 * 60 * 1_000;
const RATE_LIMIT_PER_DID_MAX = 10;
const RATE_LIMIT_GLOBAL_WINDOW = 10 * 60 * 1_000;
const RATE_LIMIT_GLOBAL_MAX = 30;
const RATE_LIMIT_SWEEP_EVERY = 1_000;

/** Keys Wisp kept in DO KV before its state moved to SQLite. They are copied, never removed. */
const KV_STATE_KEYS = [
	"identity",
	"norms",
	"jetstream_cursor",
	"last_dm_check",
	"blocks_backfilled_at",
	"next_post_time",
] as const;

export class Wisp extends DurableObject<Env> {
	private readonly db = new DurableObjectSqliteDatabase(this.ctx.storage);
	private readonly sql = sqlOn(this.db);
	private readonly readSql = readSqlOn(this.ctx.storage);
	private readonly ai = createAI({ binding: this.env.AI, id: this.env.CF_AIG_GATEWAY_ID });
	private readonly model = this.ai(this.env.MODEL);
	private readonly summaryModel = this.ai("@cf/deepseek-ai/deepseek-v4.1-flash-1017", {
		reasoningEffort: "low",
	});
	private readonly models = (() => {
		const models = createModels();
		models.setProvider(this.ai.provider);
		return models;
	})();

	private readonly harness = new PiHarness({
		harness: ({ storage, context, instrument }) => {
			const registry = createRegistry();
			const limits = this.contextLimits();
			const compactAt =
				limits && limits.contextWindow - limits.reserveTokens - BACKGROUND_COMPACTION_TOKENS;
			registry.install(wispExtension(this.db, bluesky, this.alarms, this.summaryModel, compactAt));
			return Harness.open(
				storage,
				instrument({
					models: this.models,
					registry,
					settings: this.settings(),
					onReport: (report) => console.error("Pi report:", report),
				}),
				context,
			);
		},
		defaults: { model: this.model, maxTurns: MAX_TURNS },
	});

	private readonly scheduler = new Scheduler({
		callbacks: {
			tick: () => this.tick(),
			reflect: () => this.reflect(`reflect:${this.slot(REFLECTION_INTERVAL_SECONDS)}`),
			think: () => this.think(`think:${this.slot(THINKING_INTERVAL_SECONDS)}`),
			checkTimeline: () =>
				this.checkTimeline(`timeline:${this.slot(TIMELINE_CHECK_INTERVAL_SECONDS)}`),
			post: (_payload: unknown, schedule: { id: string }) =>
				this.post(`post:${schedule.id}`, schedule.id),
			alarm: (payload: AlarmPayload, schedule: { id: string; time: number }) =>
				this.submit(
					formatAlarm(schedule.id, schedule.time * 1000, payload),
					`alarm:${schedule.id}`,
					{ kind: "wisp.alarm" },
					"steer",
				),
		},
	});

	/** Wisp's alarms, held as one-shot schedules of the alarm callback. */
	private readonly alarms: Alarms = {
		set: async (at, payload) =>
			this.scheduler.set(new Date(at), "alarm", payload, { idempotent: true }),
		list: async () =>
			(await this.scheduler.list({ type: "scheduled" }))
				.filter((schedule) => schedule.callback === "alarm")
				.map((schedule) => ({
					...(schedule.payload as AlarmPayload),
					id: schedule.id,
					at: (schedule as { time: number }).time * 1000,
				})),
		cancel: async (id) => {
			const schedule = await this.scheduler.get(id);
			if (schedule?.callback !== "alarm") return false;
			return this.scheduler.cancel(id);
		},
	};

	readonly lifecycle = Lifecycle.install(this).use(this.harness).use(this.scheduler);

	private agentDid: Did | undefined;
	private loggedRunFailure: string | undefined;
	private ws: WebSocket | null = null;
	private cursor: number | undefined;
	private lastCursorPersist = 0;
	private eventsReceived = 0;
	private eventsHandled = 0;
	private connectedAt: number | undefined;
	private epsWindowStart = 0;
	private epsWindowCount = 0;
	private epsPrevRate = 0;
	private globalEventTs: number[] = [];
	private perDidEventTs = new Map<string, number[]>();
	private rateLimitDroppedPerDid = 0;
	private rateLimitDroppedGlobal = 0;
	private rateLimitSweepCounter = 0;

	/** The model's context window and the tokens Pi keeps free in it, when the model reports a window. */
	private contextLimits(): { contextWindow: number; reserveTokens: number } | undefined {
		const contextWindow = "contextWindow" in this.model ? this.model.contextWindow : undefined;
		if (!contextWindow) return undefined;
		return {
			contextWindow,
			reserveTokens: Math.max(16_384, contextWindow - CONTEXT_BUDGET_TOKENS),
		};
	}

	private settings(): HarnessSettings {
		const limits = this.contextLimits();
		return {
			followUpMode: "all",
			steeringMode: "all",
			afterFailedRun: "continue",
			compaction: {
				keepRecentTokens: KEEP_RECENT_TOKENS,
				backgroundTokens: BACKGROUND_COMPACTION_TOKENS,
				...(limits && {
					modelOverrides: {
						[`${this.model.provider}/${this.model.id}`]: {
							reserveTokens: limits.reserveTokens,
						},
					},
				}),
			},
		};
	}

	/** The current occurrence of an interval schedule, for an idempotent submission per occurrence. */
	private slot(intervalSeconds: number): number {
		return Math.floor(Date.now() / 1000 / intervalSeconds);
	}

	async onStart() {
		if (!this.models.getModel(this.model.provider, this.model.id)) {
			throw new Error(
				`MODEL ${JSON.stringify(this.env.MODEL)} is not a model the Workers AI provider lists, so no run could answer. Set it to a Workers AI id such as @cf/zai-org/glm-5.3.`,
			);
		}
		await migrate(this.db);
		await this.importKvState();

		const cursor = await getState(this.sql, "jetstream_cursor");
		this.cursor = cursor ? Number(cursor) : undefined;

		const model = `${this.model.provider}/${this.model.id}`;
		if ((await getState(this.sql, "model")) !== model) {
			await this.harness.session().setModel(this.model);
			await setState(this.sql, "model", model);
		}

		if (await getState(this.sql, "started")) {
			await this.ensureSchedules();
			// Not awaited: startup runs inside blockConcurrencyWhile, and a slow Bluesky login would hold it.
			void this.connectJetstream();
		}
	}

	/** Copy Wisp's state from DO KV into the SQLite `state` table, once per key. KV is left as it was. */
	private async importKvState() {
		for (const key of KV_STATE_KEYS) {
			if ((await getState(this.sql, key)) !== undefined) continue;
			const value = await this.ctx.storage.get<string | number>(key);
			if (value !== undefined) await setState(this.sql, key, String(value));
		}
		if ((await getState(this.sql, "identity")) === undefined) {
			await setState(this.sql, "identity", SEED_IDENTITY);
		}
		// Wisp was running before its state moved: it ran from its alarm, without a flag.
		if (
			(await getState(this.sql, "started")) === undefined &&
			(await getState(this.sql, "jetstream_cursor")) !== undefined
		) {
			await setState(this.sql, "started", "1");
		}
	}

	private async ensureSchedules() {
		await this.scheduler.every(TICK_INTERVAL_SECONDS, "tick");
		await this.scheduler.every(REFLECTION_INTERVAL_SECONDS, "reflect");
		await this.scheduler.every(THINKING_INTERVAL_SECONDS, "think");
		await this.scheduler.every(TIMELINE_CHECK_INTERVAL_SECONDS, "checkTimeline");
		await this.ensurePostScheduled();
	}

	/**
	 * Schedule the next spontaneous post unless one is pending. `running` is the post job calling this: it stays
	 * listed until it completes, and after a restart it may run again having already scheduled its successor.
	 */
	private async ensurePostScheduled(running?: string) {
		const schedules = await this.scheduler.list();
		if (schedules.some((schedule) => schedule.callback === "post" && schedule.id !== running))
			return;
		const nextPostTime = Number(await getState(this.sql, "next_post_time"));
		await this.scheduleNextPost(nextPostTime > Date.now() ? new Date(nextPostTime) : undefined);
	}

	private async scheduleNextPost(at?: Date) {
		const delay =
			POST_MIN_DELAY_SECONDS + Math.random() * (POST_MAX_DELAY_SECONDS - POST_MIN_DELAY_SECONDS);
		const when = at ?? new Date(Date.now() + delay * 1000);
		await this.scheduler.set(when, "post");
		console.log(`Next spontaneous post scheduled for ${when.toISOString()}`);
	}

	async onRequest(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/start") {
			await this.backfillBlocks();
			await setState(this.sql, "started", "1");
			await this.ensureSchedules();
			await this.connectJetstream();
			return new Response("Started");
		}

		if (url.pathname === "/status") {
			const [{ users }] = await this.sql<{ users: number }>`SELECT COUNT(*) AS users FROM users`;
			const [{ interactions }] = await this.sql<{
				interactions: number;
			}>`SELECT COUNT(*) AS interactions FROM interactions`;
			const [{ journal }] = await this.sql<{
				journal: number;
			}>`SELECT COUNT(*) AS journal FROM journal`;
			const identity = await getState(this.sql, "identity");
			const norms = await getState(this.sql, "norms");
			const scratchpad = await getState(this.sql, "scratchpad");
			const session = this.harness.session();

			return Response.json({
				did: this.agentDid,
				model: `${this.model.provider}/${this.model.id}`,
				session: {
					busy: await session.busy(),
					pending: await this.harness.pending(),
					lastRunFailure: await this.runFailure(),
				},
				jetstream: {
					connected: this.ws?.readyState === WebSocket.OPEN,
					connectedFor: this.connectedAt
						? Math.round((Date.now() - this.connectedAt) / 1000)
						: undefined,
					cursorAge: this.cursor
						? Math.round((Date.now() * 1000 - this.cursor) / 1_000_000)
						: undefined,
					eventsReceived: this.eventsReceived,
					eventsHandled: this.eventsHandled,
					eventsPerSecond: Math.round(this.getEps() * 100) / 100,
				},
				stats: { users, interactions, journal },
				rateLimit: {
					trackedDids: this.perDidEventTs.size,
					recentEvents: this.globalEventTs.length,
					droppedPerDid: this.rateLimitDroppedPerDid,
					droppedGlobal: this.rateLimitDroppedGlobal,
				},
				identity: identity?.slice(0, 200) + "...",
				normsLength: norms?.length ?? 0,
				scratchpadLength: scratchpad?.length ?? 0,
			});
		}

		if (url.pathname === "/post" && request.method === "POST") {
			await this.post(`post:manual:${Date.now()}`);
			return new Response("Spontaneous post submitted");
		}

		if (url.pathname === "/timeline" && request.method === "POST") {
			await this.checkTimeline(`timeline:manual:${Date.now()}`);
			return new Response("Timeline check submitted");
		}

		if (url.pathname === "/reflect" && request.method === "POST") {
			await this.reflect(`reflect:manual:${Date.now()}`);
			return new Response("Reflection submitted");
		}

		if (url.pathname === "/event" && request.method === "POST") {
			const event = (await request.json()) as JetstreamEvent;
			await this.handleEvent(event);
			return new Response("Submitted");
		}

		return new Response("Not found", { status: 404 });
	}

	// --- Scheduled work ---

	private async tick() {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			await this.connectJetstream();
		}
		await this.ensurePostScheduled();
		await this.logRunFailure();
		await this.pollAdminDms();
	}

	private async runFailure() {
		const pi = await this.harness.pi();
		return (await pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT))?.runFailure;
	}

	private async logRunFailure() {
		const failure = await this.runFailure();
		if (!failure || String(failure.taskId) === this.loggedRunFailure) return;
		this.loggedRunFailure = String(failure.taskId);
		console.error(`Run ended without an answer: ${failure.reason}`, failure.detail ?? "");
	}

	private async submit(
		text: string,
		operationId: string,
		entry: { kind: string; data?: Record<string, string> },
		whenBusy: "followUp" | "steer" = "followUp",
	) {
		const receipt = await this.harness.submit(stamped(text, Date.now()), {
			operationId,
			entry,
			whenBusy,
		});
		if (receipt.accepted) console.log(`Submitted ${operationId}`);
	}

	private async reflect(operationId: string) {
		const since = Date.now() - REFLECTION_INTERVAL_SECONDS * 1000;
		const recentInteractions = await this.sql<{
			summary: string;
			type: string;
			created_at: number;
		}>`SELECT summary, type, created_at FROM interactions WHERE created_at > ${since} ORDER BY created_at DESC LIMIT 50`;
		await this.submit(buildReflectionPrompt(recentInteractions), operationId, {
			kind: "wisp.reflection",
		});
	}

	private async think(operationId: string) {
		const notes = await this.sql<{
			id: number;
			topic: string;
			content: string;
		}>`SELECT id, topic, content FROM notes_to_self WHERE status = 'pending' ORDER BY created_at ASC`;
		if (notes.length === 0) return;
		await this.submit(buildThinkingPrompt(notes), operationId, { kind: "wisp.thinking" });
	}

	private async checkTimeline(operationId: string) {
		const { rpc } = await bluesky();
		const result = await ok(rpc.get("app.bsky.feed.getTimeline", { params: { limit: 30 } }));
		const posts = result.feed.map((item): TimelinePost => {
			const p = item.post;
			const record = p.record as { text?: string; createdAt?: string };
			const reason = item.reason as { $type?: string; by?: { handle: string } } | undefined;
			return {
				uri: p.uri,
				cid: p.cid,
				author: { did: p.author.did, handle: p.author.handle, displayName: p.author.displayName },
				text: record.text,
				likeCount: p.likeCount,
				replyCount: p.replyCount,
				repostCount: p.repostCount,
				indexedAt: record.createdAt,
				repostedBy:
					reason?.$type === "app.bsky.feed.defs#reasonRepost" ? reason.by?.handle : undefined,
				labels: labelNames(p.labels, p.author.did),
				authorLabels: labelNames(p.author.labels, p.author.did),
			};
		});
		await this.submit(buildTimelineCheckPrompt(posts), operationId, { kind: "wisp.timeline" });
	}

	private async post(operationId: string, scheduleId?: string) {
		const recentJournal = await this.sql<{
			topic: string;
			content: string;
			created_at: number;
		}>`SELECT topic, content, created_at FROM journal ORDER BY created_at DESC LIMIT 10`;
		const recentInteractions = await this.sql<{
			summary: string;
			type: string;
			created_at: number;
		}>`SELECT summary, type, created_at FROM interactions ORDER BY created_at DESC LIMIT 10`;
		const lastPostAt =
			(await getState(this.sql, "last_post_at")) ?? (await this.lastPostFromAppView());

		await this.submit(
			buildSpontaneousPostPrompt(
				recentJournal,
				recentInteractions,
				lastPostAt ? Number(lastPostAt) : undefined,
			),
			operationId,
			{ kind: "wisp.post" },
		);
		if (scheduleId) await this.ensurePostScheduled(scheduleId);
	}

	/** When Wisp's newest top-level post was indexed, stored so later prompts read it from state. */
	private async lastPostFromAppView(): Promise<string | undefined> {
		try {
			const { rpc, did } = await bluesky();
			const { feed } = await ok(
				rpc.get("app.bsky.feed.getAuthorFeed", {
					params: { actor: did, filter: "posts_no_replies", limit: 20 },
				}),
			);
			const post = feed.find((item) => !item.reason);
			if (!post) return undefined;
			const at = String(Date.parse(post.post.indexedAt));
			await setState(this.sql, "last_post_at", at);
			return at;
		} catch (err) {
			console.error("Last post lookup failed:", err);
			return undefined;
		}
	}

	// --- Admin DMs ---

	private async pollAdminDms() {
		try {
			const { chatRpc } = await bluesky();
			const convo = await ok(
				chatRpc.get("chat.bsky.convo.getConvoForMembers", {
					params: { members: [env.ADMIN_DID as Did] },
				}),
			);
			const lastChecked = await getState(this.sql, "last_dm_check");
			const { messages } = await ok(
				chatRpc.get("chat.bsky.convo.getMessages", {
					params: { convoId: convo.convo.id, limit: 10 },
				}),
			);

			const unread = messages
				.filter(
					(m): m is Extract<typeof m, { $type: "chat.bsky.convo.defs#messageView" }> =>
						m.$type === "chat.bsky.convo.defs#messageView" &&
						m.sender.did === env.ADMIN_DID &&
						(!lastChecked || m.sentAt > lastChecked),
				)
				.reverse();

			for (const message of unread) {
				await this.submit(
					formatAdminDm({ text: message.text, sentAt: message.sentAt }),
					`dm:${message.id}`,
					{ kind: "wisp.dm", data: { id: message.id } },
					"steer",
				);
			}

			const latest = messages[0];
			if (latest?.$type === "chat.bsky.convo.defs#messageView" && unread.length > 0) {
				await setState(this.sql, "last_dm_check", latest.sentAt);
			}
		} catch (err) {
			console.error("DM poll error:", err);
		}
	}

	// --- Jetstream ---

	private async connectJetstream() {
		if (this.ws?.readyState === WebSocket.OPEN) return;

		try {
			this.agentDid = (await bluesky()).did;
		} catch (err) {
			console.error("Bluesky login failed; Jetstream not connected:", err);
			return;
		}
		if (this.ws?.readyState === WebSocket.OPEN) return;

		this.connectedAt = Date.now();
		this.eventsReceived = 0;
		this.eventsHandled = 0;
		this.ws = connectJetstream({
			collections: [
				"app.bsky.feed.post",
				"app.bsky.feed.like",
				"app.bsky.graph.follow",
				"app.bsky.graph.block",
			],
			cursor: this.cursor,
			onEvent: async (event) => {
				this.cursor = event.time_us;
				this.eventsReceived++;
				this.tickEps();
				await this.maybePersistCursor();
				await this.recordBlockEvent(event);

				if (this.isRelevantEvent(event)) {
					if (this.shouldRateLimit(event.did)) {
						console.log(`Rate-limited event from ${event.did}`);
						return;
					}
					this.eventsHandled++;
					await this.handleEvent(event);
				}
			},
			onClose: () => {
				this.ws = null;
				this.connectedAt = undefined;
			},
		});
	}

	private async maybePersistCursor() {
		const now = Date.now();
		if (now - this.lastCursorPersist <= CURSOR_PERSIST_INTERVAL || !this.cursor) return;
		this.lastCursorPersist = now;
		await setState(this.sql, "jetstream_cursor", String(this.cursor));
	}

	private async backfillBlocks() {
		if (await getState(this.sql, "blocks_backfilled_at")) return;

		const { did } = await bluesky();
		console.log("Backfilling blocks…");
		let outgoing = 0;
		let incoming = 0;

		let cursor: string | undefined;
		do {
			const res = await listRecordsFromPds(did, "app.bsky.graph.block", { limit: 100, cursor });
			for (const rec of res.records) {
				const subject = (rec.value as { subject?: string } | undefined)?.subject;
				const rkey = rec.uri.split("/").pop();
				if (!subject || !rkey) continue;
				await this.sql`INSERT OR REPLACE INTO blocks (blocker_did, subject_did, rkey, created_at)
					VALUES (${did}, ${subject}, ${rkey}, ${Date.now()})`;
				outgoing++;
			}
			cursor = res.cursor;
		} while (cursor);

		let conCursor: string | undefined;
		do {
			const url = new URL(
				"https://constellation.microcosm.blue/xrpc/blue.microcosm.links.getBacklinks",
			);
			url.searchParams.set("subject", did);
			url.searchParams.set("source", "app.bsky.graph.block:subject");
			url.searchParams.set("limit", "100");
			if (conCursor) url.searchParams.set("cursor", conCursor);
			const res = await fetch(url);
			if (!res.ok) {
				console.error(`Constellation error ${res.status}`);
				break;
			}
			const data = (await res.json()) as {
				records?: Array<{ did: string; collection: string; rkey: string }>;
				cursor?: string;
			};
			for (const r of data.records ?? []) {
				await this.sql`INSERT OR REPLACE INTO blocks (blocker_did, subject_did, rkey, created_at)
					VALUES (${r.did}, ${did}, ${r.rkey}, ${Date.now()})`;
				incoming++;
			}
			conCursor = data.cursor;
		} while (conCursor);

		await setState(this.sql, "blocks_backfilled_at", String(Date.now()));
		console.log(`Backfilled ${outgoing} outgoing, ${incoming} incoming blocks`);
	}

	private async recordBlockEvent(event: JetstreamEvent) {
		if (event.kind !== "commit" || !event.commit) return;
		if (event.commit.collection !== "app.bsky.graph.block") return;

		const { operation, rkey, record } = event.commit;
		const blocker = event.did;

		if (operation === "create") {
			const subject = (record as { subject?: string } | undefined)?.subject;
			if (!subject) return;
			if (blocker !== this.agentDid && subject !== this.agentDid) return;
			await this.sql`INSERT OR REPLACE INTO blocks (blocker_did, subject_did, rkey, created_at)
				VALUES (${blocker}, ${subject}, ${rkey}, ${Date.now()})`;
		} else if (operation === "delete") {
			await this.sql`DELETE FROM blocks WHERE blocker_did = ${blocker} AND rkey = ${rkey}`;
		}
	}

	private shouldRateLimit(did: string): boolean {
		if (did === env.ADMIN_DID) return false;

		const now = Date.now();

		this.globalEventTs = this.globalEventTs.filter((t) => now - t < RATE_LIMIT_GLOBAL_WINDOW);
		if (this.globalEventTs.length >= RATE_LIMIT_GLOBAL_MAX) {
			this.rateLimitDroppedGlobal++;
			return true;
		}

		const existing = this.perDidEventTs.get(did) ?? [];
		const fresh = existing.filter((t) => now - t < RATE_LIMIT_PER_DID_WINDOW);
		if (fresh.length >= RATE_LIMIT_PER_DID_MAX) {
			this.perDidEventTs.set(did, fresh);
			this.rateLimitDroppedPerDid++;
			return true;
		}

		fresh.push(now);
		this.perDidEventTs.set(did, fresh);
		this.globalEventTs.push(now);

		this.maybeSweepRateLimit(now);
		return false;
	}

	private maybeSweepRateLimit(now: number) {
		if (++this.rateLimitSweepCounter % RATE_LIMIT_SWEEP_EVERY !== 0) return;
		for (const [did, ts] of this.perDidEventTs) {
			const fresh = ts.filter((t) => now - t < RATE_LIMIT_PER_DID_WINDOW);
			if (fresh.length === 0) {
				this.perDidEventTs.delete(did);
			} else if (fresh.length !== ts.length) {
				this.perDidEventTs.set(did, fresh);
			}
		}
	}

	private isBlocked(did: string): boolean {
		if (did === this.agentDid) return false;
		const rows = this.readSql<{ n: number }>`SELECT 1 AS n FROM blocks
			WHERE (blocker_did = ${this.agentDid ?? null} AND subject_did = ${did})
			   OR (blocker_did = ${did} AND subject_did = ${this.agentDid ?? null})
			LIMIT 1`;
		return rows.length > 0;
	}

	private isRelevantEvent(event: JetstreamEvent): boolean {
		if (event.kind !== "commit" || !event.commit) return false;
		if (event.commit.operation !== "create") return false;
		if (this.isBlocked(event.did)) return false;

		const { collection, record } = event.commit;

		if (collection === "app.bsky.graph.follow") {
			return record?.subject === this.agentDid;
		}

		if (collection === "app.bsky.feed.like") {
			const subject = record?.subject as { uri?: string } | undefined;
			return subject?.uri?.startsWith(`at://${this.agentDid}/`) ?? false;
		}

		if (collection === "app.bsky.feed.post" && record) {
			if (event.did === this.agentDid) return false;

			const facets = record.facets as
				| Array<{ features?: Array<{ $type: string; did?: string }> }>
				| undefined;
			if (facets) {
				for (const facet of facets) {
					for (const feature of facet.features ?? []) {
						if (
							feature.$type === "app.bsky.richtext.facet#mention" &&
							feature.did === this.agentDid
						) {
							return true;
						}
					}
				}
			}

			const reply = record.reply as
				| { parent?: { uri: string }; root?: { uri: string } }
				| undefined;
			if (reply) {
				if (reply.parent?.uri?.startsWith(`at://${this.agentDid}/`)) return true;
				if (reply.root?.uri?.startsWith(`at://${this.agentDid}/`)) return true;

				const rootUri = reply.root?.uri;
				if (rootUri) {
					const tracked = this
						.readSql`SELECT rootUri FROM tracked_threads WHERE rootUri = ${rootUri}`;
					if (tracked.length > 0) return true;
				}
			}

			return false;
		}

		return false;
	}

	// --- Event handling ---

	private async handleEvent(event: JetstreamEvent) {
		try {
			const { rpc } = await bluesky();
			const ctx = await fetchEventContext(event, { rpc, sql: this.sql });

			const handle = ctx.authorProfile?.handle;
			if (handle) {
				await this.sql`INSERT INTO users (did, handle, first_seen, last_seen, interaction_count)
					VALUES (${event.did}, ${handle}, ${Date.now()}, ${Date.now()}, 0)
					ON CONFLICT(did) DO UPDATE SET handle = ${handle}, last_seen = ${Date.now()}`;
			}

			const eventPrompt = formatEvent(event, { handle });
			const contextPrompt = formatContext(ctx);
			const prompt = contextPrompt ? `${eventPrompt}\n\n${contextPrompt}` : eventPrompt;

			const commit = event.commit;
			const uri = commit ? `at://${event.did}/${commit.collection}/${commit.rkey}` : event.did;
			const operationId = commit ? `event:${uri}` : `event:${event.did}:${event.time_us}`;
			await this.submit(prompt, operationId, { kind: "wisp.event", data: { uri } });

			if (commit?.collection === "app.bsky.feed.post") {
				const reply = commit.record?.reply as { root?: { uri: string } } | undefined;
				const rootUri = reply?.root?.uri;
				if (rootUri) {
					await this.sql`INSERT INTO tracked_threads (rootUri, lastActivity)
						VALUES (${rootUri}, ${Date.now()})
						ON CONFLICT(rootUri) DO UPDATE SET lastActivity = ${Date.now()}`;
				}
			}
		} catch (err) {
			console.error("Error handling event:", err);
		}
	}

	// --- EPS tracking ---

	private tickEps() {
		this.epsWindowCount++;
		if (this.epsWindowStart === 0) {
			this.epsWindowStart = Date.now();
		} else if (this.epsWindowCount % 1000 === 0) {
			const now = Date.now();
			if (now - this.epsWindowStart >= 60_000) {
				this.epsPrevRate = this.epsWindowCount / ((now - this.epsWindowStart) / 1000);
				this.epsWindowCount = 0;
				this.epsWindowStart = now;
			}
		}
	}

	private getEps(): number {
		const now = Date.now();
		if (this.epsWindowStart === 0) return 0;
		const elapsed = (now - this.epsWindowStart) / 1000;
		if (elapsed < 5) return this.epsPrevRate;
		return this.epsWindowCount / elapsed;
	}
}
