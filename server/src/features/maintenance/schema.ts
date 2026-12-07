import { charField, choiceField, FieldError, type Json } from "../../shared/lib/drf-fields.ts";
import type { QueryDict } from "../../shared/lib/python.ts";
import { REINDEX_KINDS, type ReindexKind } from "./refresh.ts";

// RefreshQuerySerializer and RefreshAddDataSerializer of backend/common/serializers.py with DRF's messages.

export type FieldErrors = Record<string, Json>;
export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

export type RefreshQuery = { type?: ReindexKind; id?: string };

/** RefreshQuerySerializer: an optional kind and ID; an empty value counts as not given. */
export function parseRefreshQuery(query: QueryDict): Parsed<RefreshQuery> {
	const errors: FieldErrors = {};
	const value: RefreshQuery = {};
	const type = query.get("type");
	if (type) {
		try {
			value.type = choiceField(REINDEX_KINDS, { allowNull: false }).parse(type);
		} catch (error) {
			if (!(error instanceof FieldError)) throw error;
			errors.type = [error.message];
		}
	}
	const id = query.get("id");
	if (id) {
		try {
			value.id = charField({ allowNull: false }).parse(id);
		} catch (error) {
			if (!(error instanceof FieldError)) throw error;
			errors.id = [error.message];
		}
	}
	return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value };
}

export type RefreshAdd = Partial<Record<ReindexKind, string[]>>;

function pyTypeName(value: Json): string {
	if (value === null) return "NoneType";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	if (typeof value === "string") return "str";
	return Array.isArray(value) ? "list" : "dict";
}

/** ListField(child=CharField(), allow_empty=False). */
function idList(raw: Json): { value: string[] } | { errors: Json } {
	if (raw === null) return { errors: ["This field may not be null."] };
	if (!Array.isArray(raw)) return { errors: [`Expected a list of items but got type "${pyTypeName(raw)}".`] };
	if (raw.length === 0) return { errors: ["This list may not be empty."] };
	const ids: string[] = [];
	const errors: Record<string, string[]> = {};
	for (const [index, item] of raw.entries()) {
		if (item === null) {
			errors[index] = ["This field may not be null."];
			continue;
		}
		try {
			ids.push(charField({ allowNull: false }).parse(item));
		} catch (error) {
			if (!(error instanceof FieldError)) throw error;
			errors[index] = [error.message];
		}
	}
	return Object.keys(errors).length ? { errors } : { value: ids };
}

/**
 * RefreshAddDataSerializer: channel and playlist ID lists, neither required, at least one given; video refresh is
 * retired. A form body (HTML input) gives every value of a key as its list.
 */
export function parseRefreshAdd(data: Json): Parsed<RefreshAdd> {
	if (data === null) return { ok: false, errors: { non_field_errors: ["No data provided"] } };
	if (typeof data !== "object" || Array.isArray(data)) {
		return {
			ok: false,
			errors: { non_field_errors: [`Invalid data. Expected a dictionary, but got ${pyTypeName(data)}.`] },
		};
	}
	const errors: FieldErrors = {};
	const value: RefreshAdd = {};
	for (const kind of REINDEX_KINDS) {
		if (!(kind in data)) continue;
		const parsed = idList(data[kind] as Json);
		if ("errors" in parsed) errors[kind] = parsed.errors;
		else value[kind] = parsed.value;
	}
	if (Object.keys(errors).length) return { ok: false, errors };
	if ("video" in data) return { ok: false, errors: { video: ["Video refresh was retired."] } };
	if (!Object.keys(value).length)
		return { ok: false, errors: { non_field_errors: ["Supply channel or playlist IDs."] } };
	return { ok: true, value };
}
