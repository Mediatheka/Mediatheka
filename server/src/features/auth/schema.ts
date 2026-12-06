// LoginSerializer (user/serializers.py) with DRF's field rules and messages, because the web UI shows them.

export type LoginBody = { username: string; password: string; rememberMe: boolean };

export type LoginErrors = Record<string, string[]>;

const REQUIRED = "This field is required.";

// Python's names for JSON values, as DRF reports a body that is not an object.
function pythonType(value: unknown): string {
	if (Array.isArray(value)) return "list";
	if (typeof value === "string") return "str";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	return "dict";
}

function pythonString(value: string | number | boolean): string {
	if (typeof value === "boolean") return value ? "True" : "False";
	return String(value);
}

// serializers.CharField: trims whitespace, refuses null, blanks and non-scalars.
function charField(data: Record<string, unknown>, name: string, errors: LoginErrors): string {
	if (!(name in data)) {
		errors[name] = [REQUIRED];
		return "";
	}
	const value = data[name];
	if (value === null) {
		errors[name] = ["This field may not be null."];
		return "";
	}
	if (typeof value !== "string" && typeof value !== "number") {
		errors[name] = ["Not a valid string."];
		return "";
	}
	const text = String(value).trim();
	if (!text) errors[name] = ["This field may not be blank."];
	return text;
}

// serializers.ChoiceField(choices=["on", "off"], default="off").
function rememberMe(data: Record<string, unknown>, errors: LoginErrors): boolean {
	if (!("remember_me" in data)) return false;
	const value = data.remember_me;
	if (value === null) {
		errors.remember_me = ["This field may not be null."];
		return false;
	}
	const text =
		typeof value === "string" || typeof value === "number" || typeof value === "boolean"
			? pythonString(value)
			: JSON.stringify(value);
	if (text !== "on" && text !== "off") {
		errors.remember_me = [`"${text}" is not a valid choice.`];
		return false;
	}
	return text === "on";
}

export function parseLogin(data: unknown): { body: LoginBody } | { errors: LoginErrors } {
	if (data === null || data === undefined) return { errors: { non_field_errors: ["No data provided"] } };
	if (typeof data !== "object" || Array.isArray(data)) {
		return { errors: { non_field_errors: [`Invalid data. Expected a dictionary, but got ${pythonType(data)}.`] } };
	}
	const record = data as Record<string, unknown>;
	const errors: LoginErrors = {};
	const username = charField(record, "username", errors);
	const password = charField(record, "password", errors);
	const remember = rememberMe(record, errors);
	if (Object.keys(errors).length > 0) return { errors };
	return { body: { username, password, rememberMe: remember } };
}
