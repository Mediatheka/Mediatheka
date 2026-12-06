export type Body = { data: unknown } | { status: 400 | 415; detail: string };

// DRF's JSON, form and multipart parsers; an empty body is an empty object.
export async function readBody(request: Request): Promise<Body> {
	const contentType = request.headers.get("Content-Type") ?? "";
	const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase();
	if (mediaType === "multipart/form-data") {
		const form = await request.formData();
		return { data: Object.fromEntries([...form].filter(([, value]) => typeof value === "string")) };
	}
	const raw = await request.text();
	if (!raw) return { data: {} };
	if (mediaType === "application/json" || mediaType.endsWith("+json")) {
		try {
			return { data: JSON.parse(raw) };
		} catch (error) {
			return { status: 400, detail: `JSON parse error - ${error instanceof Error ? error.message : String(error)}` };
		}
	}
	if (mediaType === "application/x-www-form-urlencoded") {
		return { data: Object.fromEntries(new URLSearchParams(raw)) };
	}
	return { status: 415, detail: `Unsupported media type "${contentType}" in request.` };
}
