import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

/**
 * Drive the generated demo page in a real DOM.
 *
 * Runs under Vitest (Node), not Bun: Bun shadows the npm `undici` package with
 * a partial built-in module, and jsdom's resource dispatcher needs undici's
 * `decompress` interceptor from the real package. It skips when the demo has
 * not been built, so the ordinary test job stays independent of demo assets.
 */
const registryUrl = new URL("../demo/theme-registry.json", import.meta.url);
const bundleUrl = new URL("../demo/app.js", import.meta.url);
const built = existsSync(registryUrl) && existsSync(bundleUrl);

describe.skipIf(!built)("demo assets", () => {
	it("initialises the dashboard, bundle, and search", async () => {
		const { JSDOM } = await import("jsdom");
		const dom = new JSDOM(
			`<!DOCTYPE html><html><body><button id="page-theme-toggle"></button><div id="widget-grid"></div><ul id="catalog-list"></ul><input id="theme-search" type="text" role="combobox" aria-expanded="false" aria-controls="theme-suggestions" /><div id="theme-suggestions" role="listbox" hidden></div><div id="facet-chips"></div><button id="theme-prev"></button><span id="theme-name"></span><button id="theme-next"></button><span id="catalog-count"></span></body></html>`,
			{ url: "http://localhost/" },
		);
		const { window } = dom;
		globalThis.window = window as unknown as typeof window;
		globalThis.document = window.document;
		globalThis.history = window.history;
		globalThis.HTMLElement = window.HTMLElement;
		globalThis.HTMLInputElement = window.HTMLInputElement;

		const { WidgetFactory } = await import("../demo/widgets/factory.js");
		const { Dashboard } = await import("../demo/Dashboard.js");

		const registryJson = await readFile(registryUrl, "utf8");
		const registryFile = JSON.parse(registryJson);
		console.log("themes in registry:", registryFile.themes.length);
		expect(registryFile.themes.length).toBeGreaterThan(0);

		const wf = new WidgetFactory(registryFile.themes);
		const dash = new Dashboard(
			window.document.getElementById("widget-grid"),
			wf,
			registryFile.themes,
		);
		await dash.updateTheme("default");
		const cards = window.document.querySelectorAll(".widget-card");
		console.log("dashboard cards:", cards.length);
		const expectedKinds = ["stats", "topLangs", "streak", "trophy", "leetcode"];
		expect(cards.length).toBe(expectedKinds.length);
		for (const kind of expectedKinds) {
			expect(
				window.document.querySelector(
					`.widget-card[data-widget="${kind}"] img`,
				),
				`dashboard is missing rendered ${kind} widget`,
			).not.toBeNull();
		}
		const img = window.document.querySelector(".widget-card img");
		console.log("sample widget html:", img?.outerHTML?.slice(0, 140));
		expect(img?.getAttribute("src")).toBeTruthy();

		// The bundle is what the page actually loads, so it gets driven too: the
		// sources above can be fine while the bundle the browser runs is broken.
		window.document.getElementById("widget-grid")?.replaceChildren();
		globalThis.fetch = (async (input: unknown) => {
			const url = String(input);
			if (url.includes("theme-registry.json")) {
				return new Response(registryJson, {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			throw new Error(`smoke: unexpected fetch: ${url}`);
		}) as typeof fetch;

		await import("../demo/app.js");
		window.document.dispatchEvent(new window.Event("DOMContentLoaded"));
		// The app initialises asynchronously: give it a turn to settle.
		await new Promise((resolve) => setTimeout(resolve, 50));

		const bundled = window.document.querySelectorAll(".widget-card");
		console.log("bundled dashboard cards:", bundled.length);
		expect(bundled.length).toBe(expectedKinds.length);
		expect(window.document.body.textContent).not.toContain(
			"Failed to load demo",
		);

		// The search is the reason the demo exists, so the bundle gets to answer
		// a query as well.
		const search = window.document.getElementById("theme-search");
		expect(search, "the demo page has no search box").not.toBeNull();
		const known = registryFile.themes
			.map((theme: { name: string }) => theme.name)
			.find(
				(name: string) =>
					registryFile.themes.filter((theme: { name: string }) =>
						theme.name.includes(name),
					).length === 1,
			);
		expect(known, "no theme matches a single theme by name").toBeTruthy();
		(search as HTMLInputElement).value = known;
		search?.dispatchEvent(new window.Event("input"));
		await new Promise((resolve) => setTimeout(resolve, 50));

		const rows = window.document.querySelectorAll("#catalog-list .catalog-row");
		console.log("bundled catalog rows after search:", rows.length);
		expect(rows.length).toBe(1);
		expect(rows[0]?.getAttribute("data-theme")).toBe(known);
		expect(window.document.getElementById("theme-name")?.textContent).toBe(
			known,
		);
	});
});
