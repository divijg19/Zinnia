import { upstashCallWithin } from "../lib/kv/upstash.ts";
import {
	decodeRenderSnapshot,
	renderCacheKey,
	renderSnapshotKey,
} from "../lib/render-cache.ts";
import { inspectSvg, loadManifest } from "./lib/embed-contract.ts";

const url = process.env.EMBEDS_REDIS_REST_URL;
const token = process.env.EMBEDS_REDIS_READ_ONLY_TOKEN;
if (!url && !token) {
	console.log(
		"Redis snapshot verification skipped: no CI Redis credentials configured.",
	);
} else {
	if (!url || !token)
		throw new Error(
			"Redis snapshot verification requires both CI Redis secrets.",
		);
	const manifest = await loadManifest("config/embeds.json");
	const results = await Promise.all(
		manifest.embeds.map(async (embed) => {
			try {
				const card = new URL(embed.path, manifest.baseUrl);
				const service = card.pathname.slice("/api/".length);
				const key = renderSnapshotKey(service, renderCacheKey(card));
				const raw = await upstashCallWithin(url, token, 3000, "GET", key);
				const entry = decodeRenderSnapshot(raw);
				const now = Date.now();
				if (!entry) return `${embed.name}: missing or invalid shared snapshot`;
				if (entry.storedAtMs > now || entry.freshUntilMs <= now)
					return `${embed.name}: shared snapshot is not fresh`;
				if (inspectSvg(entry.svg).length > 0)
					return `${embed.name}: shared snapshot failed the SVG contract`;
				console.log(
					`${embed.name}: verified fresh Redis snapshot (${Buffer.byteLength(entry.svg)} bytes)`,
				);
				return null;
			} catch {
				return `${embed.name}: Redis read failed`;
			}
		}),
	);
	const errors = results.filter((result) => result !== null);
	for (const error of errors) console.error(error);
	if (errors.length > 0) process.exitCode = 1;
}
