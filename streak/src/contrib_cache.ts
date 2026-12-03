import { getCache } from "./cache.ts";
import { DAY_MS, utcDateKey } from "./current_streak.ts";
import type { ContributionDay } from "./types.ts";

type Snapshot = {
	v: 1;
	days: ContributionDay[];
	meta: { lastFullResyncTs: number };
};

const snapshotKey = (username: string) =>
	`${kvNamespace()}:streak:contribs:v1:${username.toLowerCase()}`;

function hasCompleteDays(days: ContributionDay[]): boolean {
	if (!Array.isArray(days)) return false;
	const first = days[0]?.date;
	if (typeof first !== "string" || !/^\d{4}-01-01$/.test(first)) return false;
	const start = Date.parse(first);
	return days.every(
		(day, index) =>
			day &&
			day.date === utcDateKey(new Date(start + index * DAY_MS)) &&
			Number.isSafeInteger(day.count) &&
			day.count >= 0,
	);
}

export async function readContribCache(
	username: string,
): Promise<Snapshot | null> {
	try {
		const raw = await (await getCache()).get(snapshotKey(username));
		if (!raw) return null;
		const record = JSON.parse(raw) as Snapshot;
		if (
			record?.v !== 1 ||
			!Number.isFinite(record.meta?.lastFullResyncTs) ||
			!hasCompleteDays(record.days)
		) {
			return null;
		}
		return record;
	} catch (error) {
		if (process.env.STREAK_DEBUG === "1")
			console.warn("streak: snapshot read failed", error);
		return null;
	}
}

export async function writeContribCache(
	username: string,
	days: ContributionDay[],
	meta: Snapshot["meta"],
): Promise<void> {
	try {
		const record: Snapshot = { v: 1, days, meta };
		await (await getCache()).set(
			snapshotKey(username),
			JSON.stringify(record),
			259200,
		);
	} catch (error) {
		if (process.env.STREAK_DEBUG === "1")
			console.warn("streak: snapshot write failed", error);
	}
}

import { kvNamespace } from "../../lib/kv/namespace.js";
