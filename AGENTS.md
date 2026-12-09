# Wisp

Autonomous AI agent on Bluesky, running on Cloudflare Workers + Durable Objects.

## Stack

- **Pi Durable** (`@earendil-works/pi-durable`) — durable agent harness: one continuous session, crash-safe runs and tool calls, compaction, idempotent submissions
- **Cloudflare Agents SDK** (`agents`) — `PiHarness` hosts Pi in the DO, `Lifecycle` owns fetch/alarm, `Scheduler` runs recurring work, `createAI` routes models through Workers AI and AI Gateway
- **atcute** (`@atcute/client`, `@atcute/bluesky`, `@atcute/atproto`) — lightweight ATProto client

`MODEL` is a Workers AI id as `createAI` takes it (e.g. `@cf/zai-org/glm-5.3`).

## Architecture

Single Durable Object (`Wisp`) handles everything:

- One Pi root session. Jetstream events, admin DMs (as steers) and scheduled prompts are submitted to it with idempotent operation ids; Pi queues them while a run is busy
- Tools and prompt sections live in one extension (`src/extension.ts`); sections render identity, norms, guidelines and scratchpad. A request hook (`src/stable-prompt.ts`) keeps the leading system prompt fixed between compactions, sends later section changes as `<system-update>` messages, and ends each request with a `<run>` message giving the tool round and context size
- Jetstream WebSocket consumer (raw WS, not `@atcute/jetstream` — partysocket doesn't fit DO lifecycle)
- SQLite for Wisp's own tables (users, interactions, journal, notes_to_self, tracked_threads, blocks, state); Pi's tables use the `pi_` prefix
- Scheduler: tick (60s: Jetstream reconnect, DM poll), reflection (6h), thinking (2h), timeline (90m), spontaneous post (one-shot, 3–6h), and Wisp's own alarms (one-shot `alarm` schedules set by `set_alarm`, delivered as steers with their text verbatim)
- Never call `ctx.storage.setAlarm` (Lifecycle owns the alarm) or write SQLite through `ctx.storage.sql` (see `src/db.ts`)

All requests route through a single DO instance (`env.WISP.idFromName("wisp")`).

## Key files

- `src/agent.ts` — main DO class: Pi harness, schedules, Jetstream, event and DM submission
- `src/extension.ts` — the Pi extension: tools and system prompt sections
- `src/index.ts` — worker entry point, routes to DO
- `src/jetstream.ts` — raw WebSocket Jetstream consumer
- `src/prompt.ts` — guidelines, event and scheduled-prompt formatters
- `src/schema.ts` — SQLite schema migrations (FTS5 for search)
- `src/db.ts` — SQL helpers over Pi's SQLite executor, `state` table access
- `src/bluesky.ts` — lazy Bluesky login
- `src/tools/bluesky.ts` — Bluesky action tools (reply, post, like, follow, block, DM)
- `src/tools/memory.ts` — SQLite memory tools (users, interactions, journal, search)
- `src/tools/identity.ts` — norms and scratchpad tools

## Types

Run `wrangler types` after changing `wrangler.jsonc`. Output goes to `worker-configuration.d.ts` (included in tsconfig). No manual `env.ts` — `Env` is generated.

## Secrets

All config is in `.dev.vars` (gitignored). Push to Cloudflare with:

```
npx wrangler secret bulk .dev.vars
```

## Dev

```
pnpm dev        # wrangler dev
pnpm deploy     # wrangler deploy
```

Hit `/start` to connect Jetstream and begin scheduling. `/status` for diagnostics.
