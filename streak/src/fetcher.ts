import {
	DEFAULT_FETCH_TIMEOUT_MS,
	resolveTimeoutMs,
	fetchWithTimeout as sharedFetchWithTimeout,
} from "../../lib/fetch-timeout.js";
import {
	getGithubPATWithKeyForServiceAsync,
	markPatExhaustedAsync,
} from "../../lib/tokens.js";
import { readContribCache, writeContribCache } from "./contrib_cache.ts";
import { sanitizeToToday } from "./current_streak.ts";
import type { ContributionDay } from "./types.ts";

// Build GraphQL query for a year's contribution calendar and optional fields
const yearQuery = (year: number) =>
	`query($login: String!) { user(login: $login) { createdAt contributionsCollection(from: "${year}-01-01T00:00:00Z", to: "${year}-12-31T23:59:59Z") { contributionYears contributionCalendar { weeks { contributionDays { date contributionCount } } } } }`;

// Ascending date comparator shared by every merge/sort of ContributionDay lists.
const byDateAsc = (a: ContributionDay, b: ContributionDay) =>
	a.date < b.date ? -1 : a.date > b.date ? 1 : 0;

// Fetch helper shared by the scrape path (several sequential HTTP requests)
// and the GraphQL path, so neither can hang the renderer. The timeout is
// env-configurable; invalid/<=0 values fall back to the shared default rather
// than disabling the abort.
const streakTimeoutMs = () =>
	resolveTimeoutMs(
		process.env.STREAK_FETCH_TIMEOUT_MS,
		DEFAULT_FETCH_TIMEOUT_MS,
	);

async function fetchWithTimeout(
	url: string,
	init?: RequestInit,
): Promise<Response> {
	return sharedFetchWithTimeout(url, init, streakTimeoutMs());
}

// Parse day-level contribution cells from a GitHub public contributions page.
// Supports both the legacy SVG <rect> layout and the current table layout where
// each day cell carries a `data-date` attribute and is followed by a <tool-tip>
// holding per-day counts (e.g. "12 contributions on September 7th.").
function parseContributionsHtml(text: string): ContributionDay[] {
	const days: ContributionDay[] = [];
	// First try legacy SVG <rect> parsing
	const reRect =
		/<rect[^>]*data-date=["']([0-9-]+)["'][^>]*data-count=["']([0-9]+)["'][^>]*>/g;
	let m: RegExpExecArray | null = reRect.exec(text);
	while (m) {
		const date = m[1];
		const countStr = m[2];
		if (date && countStr) days.push({ date, count: Number(countStr) });
		m = reRect.exec(text);
	}
	// If no <rect> entries found, try table-based layout (td + tool-tip)
	if (days.length === 0) {
		const reTd =
			/<td[^>]*data-date=["']([0-9-]+)["'][^>]*>[\s\S]*?<\/td>\s*<tool-tip[^>]*>([\s\S]*?)<\/tool-tip>/g;
		m = reTd.exec(text);
		while (m) {
			const date = m[1];
			const tip = (m[2] || "").replace(/\s+/g, " ").trim();
			let count = 0;
			if (/No contributions on/i.test(tip)) count = 0;
			else {
				const numMatch = tip.match(/([0-9]+) contribution/);
				if (numMatch) count = Number(numMatch[1]);
			}
			if (date) days.push({ date, count });
			m = reTd.exec(text);
		}
	}
	return days;
}

// Fetch a user's full contribution history by scraping GitHub's public
// contributions pages. GitHub's bare page only renders the trailing ~1 year,
// which clips streaks longer than ~365 days. Passing `from`/`to` per calendar
// year returns day-granular, count-bearing data for the whole requested year,
// so we probe each year from the account's join year (when the public profile
// API is reachable) through the current year and merge the results.
async function scrapeContributionsFullHistory(
	username: string,
): Promise<ContributionDay[]> {
	const thisYear = new Date().getUTCFullYear();
	const todayISO = new Date().toISOString().slice(0, 10);
	const byDate = new Map<string, number>();

	const userPath = encodeURIComponent(username);
	const profile = await fetchWithTimeout(
		`https://api.github.com/users/${userPath}`,
	);
	if (!profile.ok)
		throw new Error(`streak profile unavailable (HTTP ${profile.status})`);
	const { created_at } = (await profile.json()) as { created_at?: string };
	const startYear = accountYear(created_at, thisYear);

	for (let y = startYear; y <= thisYear; y++) {
		const resp = await fetchWithTimeout(
			`https://github.com/users/${userPath}/contributions?from=${y}-01-01&to=${y}-12-31`,
		);
		if (!resp.ok)
			throw new Error(
				`streak calendar unavailable for ${y} (HTTP ${resp.status})`,
			);
		const days = parseContributionsHtml(await resp.text()).filter(
			({ date }) => date.startsWith(`${y}-`) && date <= todayISO,
		);
		if (days.length === 0)
			throw new Error(`streak calendar unavailable for ${y}`);
		for (const { date, count } of days) {
			byDate.set(date, count);
		}
	}

	const days: ContributionDay[] = Array.from(byDate.entries()).map(
		([date, count]) => ({ date, count }),
	);
	days.sort(byDateAsc);
	return days;
}

type GraphQLVariables = Record<string, string | number | boolean | null>;

async function doGraphQL(
	query: string,
	variables: GraphQLVariables,
	pat: string,
) {
	let res: Response | undefined;

	function sanitizeVariables(
		v: GraphQLVariables | undefined | null,
	): GraphQLVariables | undefined {
		if (!v || typeof v !== "object") return undefined;
		const out: GraphQLVariables = {};
		for (const k of Object.keys(v)) {
			if (k.startsWith("__")) continue;
			const val = (v as any)[k];
			if (typeof val === "undefined") continue;
			out[k] = val as string | number | boolean | null;
		}
		return Object.keys(out).length ? out : undefined;
	}

	async function attemptFetch(): Promise<Response> {
		const payload: any = { query: String(query) };
		const safeVars = sanitizeVariables(variables);
		if (safeVars) payload.variables = safeVars;
		const bodyStr = JSON.stringify(payload);
		return fetchWithTimeout("https://api.github.com/graphql", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${pat}`,
				"User-Agent": "zinnia/streak-ts",
			},
			body: bodyStr,
		});
	}

	try {
		res = await attemptFetch();
	} catch (err: unknown) {
		// A timeout is a budget decision, not a transient error: surface it
		// instead of spending a second full timeout window on the retry.
		if ((err as Error)?.message === "fetch-timeout") throw err;
		// Safe retry once for transient network errors (not auth failures)
		const jitterMs = 200 + Math.floor(Math.random() * 201); // 200-400ms
		await new Promise((r) => setTimeout(r, jitterMs));
		try {
			res = await attemptFetch();
		} catch (err2: unknown) {
			throw err2 as Error;
		}
	}
	if (!res) throw new Error("no response from fetch");

	if (!res.ok) {
		if (res.status === 401 || res.status === 403) {
			try {
				const keyHeader = (variables as any).__patKey as string | undefined;
				if (keyHeader) await markPatExhaustedAsync?.(keyHeader, 300);
			} catch {
				// swallow
			}
			throw new Error("rate-limited");
		}
		const text = await res
			.text()
			.catch(() => res.statusText || String(res.status));
		throw new Error(`graphql-failed:${res.status}:${text}`);
	}
	const parsed = await res.json().catch(() => null);
	// If GitHub returns a parse error like "Expected NAME..." try an inline-variables
	// retry to work around any server-side parser oddities. Only attempt when
	// a `login` variable is present.
	if (parsed && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
		const firstMsg =
			typeof parsed.errors[0]?.message === "string"
				? parsed.errors[0].message
				: "";
		if (/Expected\s+NAME|Expected\s+\w+,\s+actual/i.test(firstMsg)) {
			const loginVal = (variables as any)?.login;
			if (typeof loginVal === "string" && loginVal) {
				try {
					// Build an inlined query by removing the variable declaration and
					// substituting $login occurrences with the literal value.
					let inline = String(query);
					inline = inline.replace(/\(\s*\$login\s*:\s*String!?\s*\)/g, "");
					inline = inline.replace(/\$login\b/g, JSON.stringify(loginVal));
					const fallbackPayload = JSON.stringify({ query: inline });
					const fallbackRes = await fetchWithTimeout(
						"https://api.github.com/graphql",
						{
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								Authorization: `Bearer ${pat}`,
								"User-Agent": "zinnia/streak-ts",
							},
							body: fallbackPayload,
						},
					);
					if (fallbackRes?.ok) {
						const fbJson = await fallbackRes.json().catch(() => null);
						if (fbJson) return fbJson;
					}
				} catch (_e) {
					// swallow and return original parsed response below
				}
			}
		}
	}
	return parsed;
}

function accountYear(createdAt: unknown, thisYear: number): number {
	const year =
		typeof createdAt === "string" ? new Date(createdAt).getUTCFullYear() : NaN;
	if (!Number.isInteger(year) || year < 2005 || year > thisYear) {
		throw new Error("streak account creation date unavailable");
	}
	return year;
}

type GraphQLCalendar = {
	errors?: unknown[];
	data?: {
		user?: {
			createdAt?: string;
			contributionsCollection?: {
				contributionYears?: number[];
				contributionCalendar?: {
					weeks?: {
						contributionDays?: { date: string; contributionCount: number }[];
					}[];
				};
			};
		};
	};
};

function calendarDays(
	result: GraphQLCalendar | null,
	year: number,
): ContributionDay[] {
	const weeks =
		result?.data?.user?.contributionsCollection?.contributionCalendar?.weeks;
	if (result?.errors?.length || !Array.isArray(weeks)) {
		throw new Error(`streak calendar unavailable for ${year}`);
	}
	const days: ContributionDay[] = [];
	for (const week of weeks) {
		if (!Array.isArray(week?.contributionDays)) {
			throw new Error(`invalid streak calendar for ${year}`);
		}
		for (const day of week.contributionDays) {
			if (
				!day ||
				typeof day.date !== "string" ||
				!Number.isInteger(day.contributionCount) ||
				day.contributionCount < 0
			) {
				throw new Error(`invalid streak calendar for ${year}`);
			}
			if (day.date.startsWith(`${year}-`)) {
				days.push({ date: day.date, count: day.contributionCount });
			}
		}
	}
	const clean = sanitizeToToday(days);
	if (!clean.length) throw new Error(`streak calendar unavailable for ${year}`);
	return clean;
}

export async function fetchContributions(
	username: string,
	options?: { forceRefresh?: boolean },
): Promise<ContributionDay[]> {
	const forceRefresh = !!options?.forceRefresh;
	const thisYear = new Date().getUTCFullYear();
	const patInfo = await getGithubPATWithKeyForServiceAsync("streak");
	if (!patInfo) return scrapeContributionsFullHistory(username);

	const fetchYear = (year: number): Promise<GraphQLCalendar | null> =>
		doGraphQL(
			yearQuery(year),
			{ login: username, __patKey: patInfo.key },
			patInfo.token,
		);
	const fullResyncMs = resolveTimeoutMs(
		process.env.STREAK_FULL_RESYNC_MS,
		72 * 60 * 60 * 1000,
	);
	const cached = forceRefresh ? null : await readContribCache(username);
	const lastFullResyncTs = cached?.meta?.lastFullResyncTs;
	const now = Date.now();
	const lastYear = Number(cached?.meta?.lastDate?.slice(0, 4));
	const incremental =
		lastFullResyncTs !== undefined &&
		Number.isFinite(lastFullResyncTs) &&
		lastFullResyncTs <= now &&
		now - lastFullResyncTs < fullResyncMs &&
		lastYear >= 2005 &&
		lastYear <= thisYear &&
		Array.isArray(cached?.days) &&
		cached.days.length > 0;

	const byDate = new Map<string, number>();
	const current = await fetchYear(thisYear);
	if (!incremental && !current?.data?.user) {
		return scrapeContributionsFullHistory(username);
	}
	const startYear = incremental
		? lastYear
		: Math.min(
				accountYear(current?.data?.user?.createdAt, thisYear),
				...(
					current?.data?.user?.contributionsCollection?.contributionYears ?? []
				).filter(
					(year) => Number.isInteger(year) && year >= 2005 && year <= thisYear,
				),
			);
	const currentDays = calendarDays(current, thisYear);
	if (incremental) {
		// Replace fetched years rather than retaining dates from an older snapshot.
		for (const day of cached.days) {
			if (day.date < `${startYear}-01-01`) byDate.set(day.date, day.count);
		}
	}
	for (let year = startYear; year <= thisYear; year++) {
		const days =
			year === thisYear
				? currentDays
				: calendarDays(await fetchYear(year), year);
		for (const { date, count } of days) byDate.set(date, count);
	}
	// On any failed year, the render route can serve its last good SVG. Never
	// persist or return a partial result as though the fetch had succeeded.
	const clean = Array.from(byDate, ([date, count]) => ({ date, count })).sort(
		byDateAsc,
	);
	await writeContribCache(username, clean, {
		lastDate: clean.at(-1)?.date,
		lastFullResyncTs: incremental ? lastFullResyncTs : Date.now(),
	});
	return clean;
}
