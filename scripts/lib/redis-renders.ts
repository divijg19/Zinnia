import { upstashCallWithin } from "../../lib/kv/upstash.ts";
import { filterThemeParam } from "../../lib/params.ts";
import {
	decodeRenderSnapshot,
	renderCacheKey,
	renderSnapshotKey,
} from "../../lib/render-cache.ts";
import { type EmbedSpec, inspectSvg } from "./embed-contract.ts";

export function redisRenderReader() {
	const url = process.env.EMBEDS_REDIS_REST_URL;
	const token = process.env.EMBEDS_REDIS_READ_ONLY_TOKEN;
	if (!url && !token) return null;
	if (!url || !token)
		throw new Error("Redis verification requires both read-only CI secrets");
	return async (embed: EmbedSpec, base: string) => {
		const card = new URL(embed.path, base);
		const service = card.pathname.slice("/api/".length);
		if (service !== "streak") filterThemeParam(card);
		try {
			const raw = await upstashCallWithin(
				url,
				token,
				3000,
				"GET",
				renderSnapshotKey(service, renderCacheKey(card)),
			);
			const entry = decodeRenderSnapshot(raw);
			if (!entry || inspectSvg(entry.svg).length)
				return { error: "missing or invalid snapshot" } as const;
			return { entry } as const;
		} catch {
			return { error: "Redis read failed" } as const;
		}
	};
}
