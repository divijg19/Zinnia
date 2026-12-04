import { loadManifest } from "./lib/embed-contract.ts";
import { redisRenderReader } from "./lib/redis-renders.ts";

const read = redisRenderReader();
if (!read) {
	console.log(
		"Redis snapshot verification skipped: no CI Redis credentials configured.",
	);
} else {
	const manifest = await loadManifest("config/embeds.json");
	await Promise.all(
		manifest.embeds.map(async (embed) => {
			const result = await read(embed, manifest.baseUrl);
			const now = Date.now();
			if (
				!result.entry ||
				result.entry.storedAtMs > now ||
				result.entry.freshUntilMs <= now
			) {
				console.error(
					`${embed.name}: ${result.error ?? "shared snapshot is not fresh"}`,
				);
				process.exitCode = 1;
			} else {
				console.log(
					`${embed.name}: verified fresh Redis snapshot (${Buffer.byteLength(result.entry.svg)} bytes)`,
				);
			}
		}),
	);
}
