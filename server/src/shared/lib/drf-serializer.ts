import { type Field, FieldError, type Json } from "./drf-fields.ts";

// Serializer(data=…).is_valid() of DRF's flat serializers (rest_framework 3.18 serializers.py), so validation
// answers stay equal (decision 3).

/** DRF's validation answer: failing fields with their messages, or nested errors of a list field. */
export type FieldErrors = Record<string, Json>;
export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

export type Spec = { field: Field<unknown>; required: boolean; emptyHtml?: unknown };

const EMPTY = Symbol("empty");

/**
 * Serializer(data=…).is_valid() of a flat serializer. html marks QueryDict input (query strings and form bodies),
 * where a missing BooleanField reads as its default_empty_html and "" of an optional field as missing.
 */
export function parseFlat(
	data: Json,
	specs: Record<string, Spec>,
	{ html = false } = {},
): Parsed<Record<string, unknown>> {
	if (data === null) return { ok: false, errors: { non_field_errors: ["No data provided"] } };
	if (typeof data !== "object" || Array.isArray(data)) {
		return {
			ok: false,
			errors: { non_field_errors: [`Invalid data. Expected a dictionary, but got ${pyTypeName(data)}.`] },
		};
	}
	const value: Record<string, unknown> = {};
	const errors: FieldErrors = {};
	for (const [name, spec] of Object.entries(specs)) {
		let raw: Json | typeof EMPTY = name in data ? (data[name] ?? null) : EMPTY;
		if (html) {
			if (raw === EMPTY && spec.emptyHtml !== undefined) {
				value[name] = spec.emptyHtml;
				continue;
			}
			if (raw === "" && spec.field.allowNull) raw = null;
			else if (raw === "" && !spec.required) raw = EMPTY;
		}
		if (raw === EMPTY) {
			if (spec.required) errors[name] = ["This field is required."];
			continue;
		}
		if (raw === null) {
			if (spec.field.allowNull) value[name] = null;
			else errors[name] = ["This field may not be null."];
			continue;
		}
		try {
			value[name] = spec.field.parse(raw);
		} catch (error) {
			if (!(error instanceof FieldError)) throw error;
			errors[name] = [error.message];
		}
	}
	return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value };
}

// type(data).__name__ of a decoded JSON value that is not a dict.
export function pyTypeName(data: Json): string {
	if (data === null) return "NoneType";
	if (typeof data === "boolean") return "bool";
	if (typeof data === "number") return Number.isInteger(data) ? "int" : "float";
	if (typeof data === "string") return "str";
	return Array.isArray(data) ? "list" : "dict";
}

// DRF reads these through QueryDict, where "" of a nullable field means null.
const HTML_MEDIA_TYPES = ["application/x-www-form-urlencoded", "multipart/form-data"];

/** Whether DRF parses a body of this Content-Type as QueryDict (html.is_html_input). */
export function isHtmlInput(contentType: string | undefined): boolean {
	const mediaType = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	return HTML_MEDIA_TYPES.includes(mediaType);
}
