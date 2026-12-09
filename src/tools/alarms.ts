import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { json, toolError } from "./result.js";

export const ALARM_TEXT_MAX_CHARS = 4000;
export const ALARMS_MAX_PENDING = 50;
const ALARM_MAX_DAYS_AHEAD = 90;
const DAY = 86_400_000;
const OFFSET = /(?:Z|[+-]\d{2}:\d{2})$/i;

/** What an alarm carries until it fires. `key` identifies the set_alarm call that made it. */
export interface AlarmPayload {
	text: string;
	setAt: number;
	key: string;
}

export interface Alarm extends AlarmPayload {
	id: string;
	at: number;
}

/** Pending alarms. `set` with the payload of a pending alarm returns that alarm instead of adding one. */
export interface Alarms {
	set(at: number, payload: AlarmPayload): Promise<{ id: string }>;
	list(): Promise<Alarm[]>;
	cancel(id: string): Promise<boolean>;
}

const iso = (time: number) => new Date(time).toISOString();

export function alarmTools(alarms: Alarms) {
	return [
		defineTool({
			name: "set_alarm",
			description: `Set an alarm: at the time you choose, your text comes back to you exactly as you wrote it, as an <alarm> message. Use it for anything you mean to do or check at a particular time. At most ${ALARM_TEXT_MAX_CHARS} characters, ${ALARM_MAX_DAYS_AHEAD} days ahead and ${ALARMS_MAX_PENDING} pending alarms.`,
			parameters: obj({
				at: str({
					description:
						"When the alarm goes off: an ISO 8601 date-time with Z or an offset, e.g. 2026-12-09T15:30:00Z",
				}),
				text: str({ description: "What the alarm tells you when it goes off" }),
			}),
			replay: "safe",
			async execute({ at, text }, api, context) {
				const { key, setAt } = await api.memo(
					"alarm",
					{ key: crypto.randomUUID(), setAt: Date.now() },
					context,
				);
				const pending = await alarms.list();
				const existing = pending.find((alarm) => alarm.key === key);
				if (existing) return json({ id: existing.id, at: iso(existing.at) });

				const time = Date.parse(at);
				if (!OFFSET.test(at.trim()) || Number.isNaN(time)) {
					return toolError(
						`${JSON.stringify(at)} is not an ISO 8601 date-time with Z or an offset, such as 2026-12-09T15:30:00Z.`,
					);
				}
				if (time <= setAt) return toolError(`${iso(time)} has passed; it is now ${iso(setAt)}.`);
				if (time > setAt + ALARM_MAX_DAYS_AHEAD * DAY) {
					return toolError(`Alarms go at most ${ALARM_MAX_DAYS_AHEAD} days ahead.`);
				}
				if (text.length === 0) return toolError("The alarm needs text.");
				if (text.length > ALARM_TEXT_MAX_CHARS) {
					return toolError(
						`The text is ${text.length} characters; the limit is ${ALARM_TEXT_MAX_CHARS}. Cut at least ${text.length - ALARM_TEXT_MAX_CHARS}.`,
					);
				}
				if (pending.length >= ALARMS_MAX_PENDING) {
					return toolError(
						`You have ${pending.length} pending alarms, the most allowed (${ALARMS_MAX_PENDING}). Cancel some with cancel_alarm first.`,
					);
				}
				const { id } = await alarms.set(time, { text, setAt, key });
				return json({ id, at: iso(time) });
			},
		}),

		defineTool({
			name: "list_alarms",
			description: "List your pending alarms, soonest first, with their full text.",
			parameters: obj({}),
			replay: "safe",
			async execute() {
				const pending = await alarms.list();
				return json({
					alarms: pending
						.sort((a, b) => a.at - b.at)
						.map((alarm) => ({
							id: alarm.id,
							at: iso(alarm.at),
							setAt: iso(alarm.setAt),
							text: alarm.text,
						})),
				});
			},
		}),

		defineTool({
			name: "cancel_alarm",
			description: "Cancel a pending alarm by its id.",
			parameters: obj({
				id: str({ description: "The alarm's id, from set_alarm or list_alarms" }),
			}),
			replay: "safe",
			async execute({ id }) {
				if (!(await alarms.cancel(id))) return toolError(`No pending alarm has id ${id}.`);
				return json({ cancelled: true });
			},
		}),
	];
}
