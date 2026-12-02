import "./env.js";
import { getPatStore } from "./patStore.js";

const PAT_LOOKUP_BUDGET_MS = 200;
const SERVICE_PAT_MAP: Record<string, string> = {
	stats: "PAT_1",
	"top-langs": "PAT_1",
	leetcode: "PAT_2",
	trophy: "PAT_3",
	streak: "PAT_4",
};
const exhaustedUntil = new Map<string, number>();
let rrCounter = Math.floor(Math.random() * 1024);

type PatBinding = { key: string; token: string };

function configuredToken(key: string): string | undefined {
	return process.env[key]?.trim() || undefined;
}

export function discoverPatKeys(): string[] {
	return Object.keys(process.env)
		.filter((key) => /^PAT_\d+$/.test(key) && configuredToken(key))
		.sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
}

export function hasAnyPatEnv(): boolean {
	return Object.keys(process.env).some(
		(key) => /^PAT_\d+$/.test(key) && configuredToken(key),
	);
}

export function isPatExhausted(key: string): boolean {
	const until = exhaustedUntil.get(key);
	if (!until) return false;
	if (Date.now() <= until) return true;
	exhaustedUntil.delete(key);
	return false;
}

function selectPat(
	keys: string[],
	service?: string,
	exhausted?: ReadonlySet<string>,
	counter?: number,
): PatBinding | undefined {
	const preferred = service
		? SERVICE_PAT_MAP[service.toLowerCase()]
		: undefined;
	const bind = (key: string) => {
		if (isPatExhausted(key) || exhausted?.has(key)) return undefined;
		const token = configuredToken(key);
		if (!token) return undefined;
		if (process.env.TOKENS_DEBUG === "1")
			console.info(`[tokens] selected ${key}`);
		return { key, token };
	};
	if (preferred && keys.includes(preferred)) {
		const binding = bind(preferred);
		if (binding) return binding;
	}
	if (keys.length === 0) return undefined;
	const start = (counter ?? rrCounter) % keys.length;
	if (counter === undefined) rrCounter = (start + 1) % keys.length;
	for (const key of [...keys.slice(start), ...keys.slice(0, start)]) {
		const binding = bind(key);
		if (binding) return binding;
	}
	return undefined;
}

export function choosePatKey(service?: string): string | undefined {
	return selectPat(
		discoverPatKeys().filter((key) => !isPatExhausted(key)),
		service,
	)?.key;
}

export function getGithubPAT(): string | undefined {
	return getGithubPATForService();
}

export function getGithubPATForService(service?: string): string | undefined {
	const key = choosePatKey(service);
	return key ? configuredToken(key) : undefined;
}

async function withinPatBudget(work: () => Promise<unknown>): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, PAT_LOOKUP_BUDGET_MS);
			}),
			work(),
		]);
	} catch {
		// The caller still has process-local exhaustion state.
	} finally {
		clearTimeout(timer);
	}
}

async function readSharedPatState(keys: string[], rotate: boolean) {
	const exhausted = new Set<string>();
	let counter: number | undefined;
	if (keys.length > 0) {
		await withinPatBudget(async () => {
			const store = await getPatStore();
			const checks = keys.map(async (key) => {
				if (await store.isExhausted(key)) exhausted.add(key);
			});
			if (rotate) {
				checks.push(
					store.incrCounter().then((value) => {
						if (Number.isSafeInteger(value) && value >= 0) counter = value;
					}),
				);
			}
			await Promise.allSettled(checks);
		});
	}
	return { exhausted: new Set(exhausted), counter };
}

/** Check shared exhaustion in parallel, retaining answers received before the deadline. */
export async function getSharedExhaustedPatKeys(
	keys: string[],
): Promise<ReadonlySet<string>> {
	return (await readSharedPatState(keys, false)).exhausted;
}

export async function getGithubPATWithKeyAsync(
	service?: string,
): Promise<PatBinding | undefined> {
	const keys = discoverPatKeys().filter((key) => !isPatExhausted(key));
	const { exhausted, counter } = await readSharedPatState(keys, true);
	return selectPat(keys, service, exhausted, counter);
}

export async function getGithubPATAsync(): Promise<string | undefined> {
	return (await getGithubPATWithKeyAsync())?.token;
}

export function getGithubPATWithKeyForServiceAsync(
	service?: string,
): Promise<PatBinding | undefined> {
	return getGithubPATWithKeyAsync(service);
}

export function markPatExhausted(key: string, ttlSeconds = 300) {
	if (typeof key !== "string" || !key) return;
	exhaustedUntil.set(key, Date.now() + Math.max(0, ttlSeconds) * 1000);
}

export async function markPatExhaustedAsync(key: string, ttlSeconds = 300) {
	if (typeof key !== "string" || !key) return;
	markPatExhausted(key, ttlSeconds);
	await withinPatBudget(async () => {
		const store = await getPatStore();
		await store.setExhausted(key, ttlSeconds);
	});
}

/** Read a caller-supplied token without changing the deployment's PAT pool. */
export function getRequestPat(
	headers: Record<string, string | string[] | undefined>,
): string | undefined {
	const raw =
		headers["x-github-token"] || headers.authorization || headers.Authorization;
	if (typeof raw !== "string") return undefined;
	return (
		raw
			.trim()
			.replace(/^(?:token|bearer)(?:\s+|$)/i, "")
			.trim() || undefined
	);
}
