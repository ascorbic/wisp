import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ALARM_TEXT_MAX_CHARS,
	ALARMS_MAX_PENDING,
	alarmTools,
	type Alarm,
	type AlarmPayload,
	type Alarms,
} from "./alarms.js";

const T0 = Date.UTC(2026, 11, 9, 12, 0, 0);
const HOUR = 3_600_000;

/** Alarms held in memory, deduplicating a set with the same payload as the scheduler does. */
function memoryAlarms(): Alarms & { pending: Map<string, Alarm> } {
	const pending = new Map<string, Alarm>();
	let next = 1;
	return {
		pending,
		async set(at: number, payload: AlarmPayload) {
			for (const alarm of pending.values()) {
				if (alarm.key === payload.key) return { id: alarm.id };
			}
			const id = `alarm-${next++}`;
			pending.set(id, { id, at, ...payload });
			return { id };
		},
		async list() {
			return [...pending.values()];
		},
		async cancel(id: string) {
			return pending.delete(id);
		},
	};
}

let alarms: ReturnType<typeof memoryAlarms>;

/** The memos of one tool call, which Pi keeps across a rerun of that call. */
function callApi(): ToolExecutionApi {
	const memos = new Map<string, unknown>();
	return {
		memo: async (name: string, ...rest: unknown[]) => {
			if (rest.length === 1) return memos.get(name);
			if (!memos.has(name)) memos.set(name, rest[0]);
			return memos.get(name);
		},
	} as unknown as ToolExecutionApi;
}

async function run(name: string, args: Record<string, unknown>, api = callApi()) {
	const tool = alarmTools(alarms).find((candidate) => candidate.name === name)!;
	const result = (await tool.execute(args as never, api, {} as Context)) as {
		output: Array<{ text: string }>;
		isError?: boolean;
	};
	const text = result.output[0]!.text;
	return result.isError ? { error: text } : JSON.parse(text);
}

beforeEach(() => {
	vi.useFakeTimers({ now: T0 });
	alarms = memoryAlarms();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("set_alarm", () => {
	it("sets an alarm that lists with its text exactly as given", async () => {
		const text = "  Check whether @alice.test answered.\n\n- then journal it  ";
		const result = await run("set_alarm", { at: "2026-12-09T15:30:00Z", text });
		expect(result).toEqual({ id: "alarm-1", at: "2026-12-09T15:30:00.000Z" });
		expect(await run("list_alarms", {})).toEqual({
			alarms: [
				{
					id: "alarm-1",
					at: "2026-12-09T15:30:00.000Z",
					setAt: "2026-12-09T12:00:00.000Z",
					text,
				},
			],
		});
	});

	it("takes a time with an offset", async () => {
		const result = await run("set_alarm", { at: "2026-12-09T16:00:00+02:00", text: "x" });
		expect(result.at).toBe("2026-12-09T14:00:00.000Z");
	});

	it("sets one alarm when the same call runs again", async () => {
		const api = callApi();
		await run("set_alarm", { at: "2026-12-09T15:30:00Z", text: "once" }, api);
		vi.setSystemTime(T0 + 1000);
		const again = await run("set_alarm", { at: "2026-12-09T15:30:00Z", text: "once" }, api);
		expect(again).toEqual({ id: "alarm-1", at: "2026-12-09T15:30:00.000Z" });
		expect(alarms.pending.size).toBe(1);
	});

	it.each([
		["a time without an offset", "2026-12-09T15:30:00", "x"],
		["something that isn't a time", "tomorrow at noon", "x"],
		["a time in the past", "2026-12-09T11:59:00Z", "x"],
		["a time more than 90 days ahead", "2027-03-10T12:00:01Z", "x"],
		["empty text", "2026-12-09T15:30:00Z", ""],
		["text over the limit", "2026-12-09T15:30:00Z", "x".repeat(ALARM_TEXT_MAX_CHARS + 1)],
	])("refuses %s", async (_, at, text) => {
		const result = await run("set_alarm", { at, text });
		expect(result.error).toBeDefined();
		expect(alarms.pending.size).toBe(0);
	});

	it(`refuses past ${ALARMS_MAX_PENDING} pending alarms`, async () => {
		for (let i = 0; i < ALARMS_MAX_PENDING; i++) {
			await run("set_alarm", { at: new Date(T0 + (i + 1) * HOUR).toISOString(), text: `${i}` });
		}
		const result = await run("set_alarm", { at: "2026-12-30T12:00:00Z", text: "one more" });
		expect(result.error).toContain(`${ALARMS_MAX_PENDING}`);
		expect(alarms.pending.size).toBe(ALARMS_MAX_PENDING);
	});
});

describe("list_alarms", () => {
	it("lists pending alarms soonest first", async () => {
		await run("set_alarm", { at: "2026-12-10T09:00:00Z", text: "later" });
		await run("set_alarm", { at: "2026-12-09T13:00:00Z", text: "sooner" });
		const { alarms: listed } = await run("list_alarms", {});
		expect(listed.map((alarm: { text: string }) => alarm.text)).toEqual(["sooner", "later"]);
	});
});

describe("cancel_alarm", () => {
	it("cancels a pending alarm", async () => {
		const { id } = await run("set_alarm", { at: "2026-12-09T15:30:00Z", text: "x" });
		expect(await run("cancel_alarm", { id })).toEqual({ cancelled: true });
		expect(await run("list_alarms", {})).toEqual({ alarms: [] });
	});

	it("reports an id with no pending alarm", async () => {
		const result = await run("cancel_alarm", { id: "alarm-99" });
		expect(result.error).toContain("alarm-99");
	});
});
