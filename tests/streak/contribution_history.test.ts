import { afterEach, expect, it, vi } from "vitest";
import {
	readContribCache,
	writeContribCache,
} from "../../streak/src/contrib_cache.ts";
import { fetchContributions } from "../../streak/src/fetcher.ts";
import {
	getContributionStats,
	getWeeklyContributionStats,
} from "../../streak/src/stats.ts";

vi.mock("../../lib/tokens", () => ({
	getGithubPATWithKeyForServiceAsync: async () => ({
		key: "PAT_4",
		token: "test",
	}),
}));

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

function mockCalendars(failYear?: number) {
	const years: number[] = [];
	vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
		const query: string = JSON.parse(String(init.body)).query;
		const year = Number(/from: "(\d{4})-/.exec(query)?.[1]);
		years.push(year);
		if (year === failYear) {
			return Response.json({
				data: { user: { contributionsCollection: null } },
			});
		}
		return Response.json({
			data: {
				user: {
					createdAt: "2024-01-01T00:00:00Z",
					contributionsCollection: {
						contributionCalendar: {
							weeks: [
								{
									contributionDays: [
										{
											date: `${year}-01-01`,
											contributionCount: year === 2025 ? 0 : 1,
										},
									],
								},
							],
						},
					},
				},
			},
		});
	});
	return years;
}

it("does not replace existing history when a middle year fails", async () => {
	vi.useFakeTimers({ now: new Date("2026-03-04") });
	const years = mockCalendars(2025);
	const username = "history-missing-year";
	const previous = [{ date: "2024-01-01", count: 9 }];
	await writeContribCache(username, previous);

	await expect(fetchContributions(username)).rejects.toThrow(
		"streak calendar unavailable for 2025",
	);
	expect(years).toEqual([2026, 2024, 2025]);
	expect((await readContribCache(username))?.days).toEqual(previous);
});

it("resyncs on schedule despite incremental writes and reuses the current year", async () => {
	vi.useFakeTimers({ now: new Date("2026-03-04") });
	vi.stubEnv("STREAK_FULL_RESYNC_MS", "1000");
	const username = "history-resync";
	const years = mockCalendars();
	const start = Date.now();

	const initial = await fetchContributions(username);
	expect(initial).toContainEqual({ date: "2025-01-01", count: 0 });
	expect(years.splice(0)).toEqual([2026, 2024, 2025]);
	for (const elapsed of [400, 800]) {
		vi.setSystemTime(start + elapsed);
		await fetchContributions(username);
		expect(years.splice(0)).toEqual([2026]);
		expect((await readContribCache(username))?.meta?.lastFullResyncTs).toBe(
			start,
		);
	}

	vi.setSystemTime(start + 1000);
	await fetchContributions(username);
	expect(years).toEqual([2026, 2024, 2025]);
	expect((await readContribCache(username))?.meta?.lastFullResyncTs).toBe(
		start + 1000,
	);
});

it("does not join daily or weekly streaks across missing periods", () => {
	const today = new Date("2026-01-18T12:00:00Z");
	const days = [
		{ date: "2026-01-04", count: 1 },
		{ date: "2026-01-18", count: 1 },
	];
	expect(getContributionStats(days, ["Mon"], today).longestStreak.length).toBe(
		1,
	);
	expect(getWeeklyContributionStats(days, today).longestStreak.length).toBe(1);
});
