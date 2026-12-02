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

function mockCalendars(omitDate?: string) {
	const years: number[] = [];
	vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
		const query: string = JSON.parse(String(init.body)).query;
		const year = Number(/from: "(\d{4})-/.exec(query)?.[1]);
		years.push(year);
		const contributionDays = [];
		for (
			const day = new Date(`${year}-01-01`);
			day.getUTCFullYear() === year;
			day.setUTCDate(day.getUTCDate() + 1)
		) {
			const date = day.toISOString().slice(0, 10);
			if (date !== omitDate) {
				contributionDays.push({
					date,
					contributionCount: year === 2025 ? 0 : 1,
				});
			}
		}
		return Response.json({
			data: {
				user: {
					createdAt: "2024-02-29T00:00:00Z",
					contributionsCollection: {
						contributionCalendar: {
							weeks: [{ contributionDays }],
						},
					},
				},
			},
		});
	});
	return years;
}

it("preserves the whole snapshot when a middle year is missing one day", async () => {
	vi.useFakeTimers({ now: new Date("2026-03-04") });
	const username = "history-missing-year";
	mockCalendars();
	await fetchContributions(username);
	const previous = await readContribCache(username);
	expect(previous).not.toBeNull();

	const years = mockCalendars("2025-04-15");
	await expect(
		fetchContributions(username, { forceRefresh: true }),
	).rejects.toThrow("streak calendar unavailable for 2025: missing 2025-04-15");
	expect(years).toEqual([2026, 2024, 2025]);
	expect(await readContribCache(username)).toEqual(previous);
});

it("treats a snapshot with gaps as a miss", async () => {
	const username = "history-invalid-snapshot";
	await writeContribCache(
		username,
		[
			{ date: "2024-01-01", count: 0 },
			{ date: "2024-01-03", count: 1 },
		],
		{ lastFullResyncTs: Date.now() },
	);
	expect(await readContribCache(username)).toBeNull();
});

it("keeps Streak history locally when Redis rejects writes and isolates preview snapshots", async () => {
	vi.stubEnv("KV_REST_API_URL", "https://redis.test");
	vi.stubEnv("KV_REST_API_TOKEN", "fixture");
	vi.stubEnv("PAT_STORE_NAMESPACE", "history-fixture");
	vi.stubEnv("VERCEL_ENV", "production");
	const fetch = vi.fn(async (_url: string, init: RequestInit) => {
		const [command] = JSON.parse(String(init.body));
		return command === "SET"
			? Response.json({ error: "writes unavailable" })
			: Response.json({ result: null });
	});
	vi.stubGlobal("fetch", fetch);
	const days = [{ date: "2026-01-01", count: 2 }];
	const meta = { lastFullResyncTs: Date.now() };

	await writeContribCache("SharedUser", days, meta);
	expect(await readContribCache("shareduser")).toMatchObject({ days, meta });
	expect(fetch).toHaveBeenCalledOnce();
	expect(JSON.parse(String(fetch.mock.calls[0]?.[1].body)).slice(0, 2)).toEqual(
		["SET", "history-fixture:streak:contribs:v1:shareduser"],
	);

	vi.stubEnv("VERCEL_ENV", "preview");
	expect(await readContribCache("shareduser")).toBeNull();
	expect(JSON.parse(String(fetch.mock.calls[1]?.[1].body))).toEqual([
		"GET",
		"history-fixture:preview:streak:contribs:v1:shareduser",
	]);
});

it("bounds slow Streak snapshot reads and writes", async () => {
	vi.stubEnv("KV_REST_API_URL", "https://redis.test");
	vi.stubEnv("KV_REST_API_TOKEN", "fixture");
	const calls: string[] = [];
	vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
		const [command] = JSON.parse(String(init.body));
		await new Promise<never>((_, reject) => {
			init.signal?.addEventListener(
				"abort",
				() => {
					calls.push(command);
					reject(init.signal?.reason);
				},
				{ once: true },
			);
		});
	});

	expect(await readContribCache("slow-redis")).toBeNull();
	const days = [{ date: "2026-01-01", count: 2 }];
	const meta = { lastFullResyncTs: Date.now() };
	await writeContribCache("slow-redis", days, meta);
	expect(await readContribCache("slow-redis")).toMatchObject({ days, meta });
	expect(calls).toEqual(["GET", "SET"]);
}, 2500);

it("resyncs on schedule despite incremental writes and reuses the current year", async () => {
	vi.useFakeTimers({ now: new Date("2026-03-04") });
	vi.stubEnv("STREAK_FULL_RESYNC_MS", "1000");
	const username = "history-resync";
	const years = mockCalendars();
	const start = Date.now();

	const initial = await fetchContributions(username);
	expect(initial[0]?.date).toBe("2024-01-01");
	expect(initial).toContainEqual({ date: "2024-02-29", count: 1 });
	expect(initial.at(-1)?.date).toBe("2026-03-04");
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
