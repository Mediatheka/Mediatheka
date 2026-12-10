import { describe, expect, it, vi } from "vitest";
import { fetchCustomTheme, themeId } from "./custom-theme.ts";

const URL = "https://tweakcn.com/themes/cmdght103000n04lh3e2ae93r";
const registry = (light: Record<string, unknown>) => ({
	name: "Recorded theme",
	cssVars: { light },
});

describe("tweakcn theme URLs", () => {
	it("extracts a conservative id and ignores parameters and fragments", () => {
		for (const suffix of ["", "/", "?ref=example", "/?ref=example#colors", "#light"])
			expect(themeId(URL + suffix)).toBe("cmdght103000n04lh3e2ae93r");
	});

	it.each([
		"http://tweakcn.com/themes/example",
		"https://tweakcn.com.example.com/themes/example",
		"https://tweakcn.com@example.com/themes/example",
		"https://example.com@tweakcn.com/themes/example",
		"https://tweakcn.com:443/themes/example",
		"https://tweakcn.com/r/themes/example",
		"https://tweakcn.com/themes/a/b",
		"https://tweakcn.com/themes/a%2Fb",
		"https://tweakcn.com/themes/../themes/example",
		"https://tweakcn.com/themes/example\n",
		"https://tweakcn.com/themes/",
		`https://tweakcn.com/themes/${"a".repeat(81)}`,
	])("refuses %s without fetching", async (url) => {
		const fetcher = vi.fn<typeof fetch>();
		await expect(fetchCustomTheme(url, fetcher)).rejects.toThrow("Enter a tweakcn theme URL");
		expect(fetcher).not.toHaveBeenCalled();
	});
});

describe("registry import", () => {
	it("maps known variables, ignores other registry fields and restores default tokens for missing values", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
			Response.json({
				name: "Recorded theme",
				css: { body: { color: "red" } },
				cssVars: {
					theme: { radius: "0.5rem", spacing: "0.25rem", "tracking-normal": "-0.03em" },
					light: {
						background: "hsl(0 0% 100%)",
						"font-mono": '"IBM Plex Mono", monospace',
						"shadow-opacity": "0.1",
						"shadow-sm": "0 1px 2px 0 rgb(0, 0, 0, 0.1), 0 1px 1px -1px #0001",
						"chart-1": "oklch(0.7 0.1 40 / 80%)",
						"--primary": "#123",
						admin: "#123",
						"admin-foreground": "#123",
						"unrelated-color": "#123",
					},
					dark: { background: "#123456", radius: "0.75rem" },
				},
			}),
		);
		const theme = await fetchCustomTheme(`${URL}/?a=b#light`, fetcher);
		expect(theme).toEqual({
			url: URL,
			name: "Recorded theme",
			light: {
				radius: "0.5rem",
				"theme-spacing": "0.25rem",
				"theme-tracking-normal": "-0.03em",
				background: "hsl(0 0% 100%)",
				"theme-font-mono": '"IBM Plex Mono", monospace',
				"shadow-opacity": "0.1",
				"theme-shadow-sm": "0 1px 2px 0 rgb(0, 0, 0, 0.1), 0 1px 1px -1px #0001",
				"chart-1": "oklch(0.7 0.1 40 / 80%)",
			},
			dark: {
				radius: "0.75rem",
				"theme-spacing": "0.25rem",
				"theme-tracking-normal": "-0.03em",
				background: "#123456",
			},
		});
		expect(fetcher).toHaveBeenCalledExactlyOnceWith(
			URL.replace("/themes/", "/r/themes/"),
			expect.objectContaining({ redirect: "error", headers: { Accept: "application/json" } }),
		);
	});

	it.each([
		"#fff; --foreground: red",
		"#fff{}",
		"<style>",
		"@import",
		"#fff\\",
		"#fff\n",
		"#fff\r",
		"url(https://example.com)",
		"URL(https://example.com)",
		"expression(1)",
		"/* comment */ #fff",
		"var(--other)",
		"oklch(0.9)",
		"rgb(120deg 0 0)",
		"hsl(120deg 0 0)",
		"fake(0 0 0)",
		"#fff".padEnd(513, " "),
		123,
		null,
	])("drops hostile or unsupported values (%j)", async (value) => {
		const result = await fetchCustomTheme(URL, async () =>
			Response.json(
				registry({
					background: "#fff",
					primary: value,
					"font-sans": value,
					shadow: value,
					radius: value,
				}),
			),
		);
		expect(result.light).toEqual({ background: "#fff" });
	});

	it("requires an object with a name, CSS variables and at least one usable colour", async () => {
		await expect(fetchCustomTheme(URL, async () => Response.json({ name: "Incomplete" }))).rejects.toThrow(
			"invalid theme document",
		);
		await expect(
			fetchCustomTheme(URL, async () => Response.json(registry({ radius: "1rem", admin: "#000" }))),
		).rejects.toThrow("no usable colours");
	});

	it("requires JSON content and checks parse errors and transport failures", async () => {
		await expect(
			fetchCustomTheme(URL, async () => new Response(JSON.stringify(registry({ background: "#fff" })))),
		).rejects.toThrow("invalid theme document");
		await expect(
			fetchCustomTheme(URL, async () => new Response("{", { headers: { "Content-Type": "application/json" } })),
		).rejects.toThrow("invalid theme document");
		await expect(
			fetchCustomTheme(URL, async () => {
				throw new TypeError("fetch failed");
			}),
		).rejects.toThrow("Could not reach tweakcn");
	});

	it("handles a redirect response without a second request", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.redirect("https://example.com/theme"));
		await expect(fetchCustomTheme(URL, fetcher)).rejects.toThrow("could not provide");
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	it("bounds declared and streamed size and cancels oversized bodies", async () => {
		const limit = 128 * 1024;
		await expect(
			fetchCustomTheme(
				URL,
				async () =>
					new Response("{}", {
						headers: { "Content-Type": "application/json", "Content-Length": String(limit + 1) },
					}),
			),
		).rejects.toThrow("too large");

		const cancel = vi.fn();
		const chunks = [new Uint8Array(limit), new Uint8Array(1)];
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				const chunk = chunks.shift();
				if (chunk) controller.enqueue(chunk);
			},
			cancel,
		});
		await expect(
			fetchCustomTheme(
				URL,
				async () =>
					new Response(body, {
						headers: { "Content-Type": "application/json" },
					}),
			),
		).rejects.toThrow("too large");
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("passes a five-second timeout that stays active while reading the body", async () => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const spy = vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(() => timeout(15));
		try {
			const fetcher: typeof fetch = async (_url, init) =>
				new Response(
					new ReadableStream({
						start(controller) {
							const signal = init?.signal;
							signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
						},
					}),
					{ headers: { "Content-Type": "application/json" } },
				);
			await expect(fetchCustomTheme(URL, fetcher)).rejects.toThrow("timed out");
			expect(spy).toHaveBeenCalledWith(5_000);
		} finally {
			spy.mockRestore();
		}
	});
});
