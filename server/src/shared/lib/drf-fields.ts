// Django REST framework's field conversions, as the serializers apply them to request data
// (rest_framework 3.18 fields.py). Messages and coercions are DRF's, so answers stay equal (decision 3).

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A field's input was invalid; DRF answers with the messages as the field's error list. */
export class FieldError extends Error {}

/** A value DRF cannot handle and fails on with an uncaught exception, so Django answers 500. */
export class ServerError extends Error {}

// Python's str.isspace() characters, which str.strip(), int() and the regex \s use.
export const PY_SPACE = "\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000";
const STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "gu");
// IntegerField.re_decimal: "1.0" counts as an integer, "1.2" does not.
const DECIMAL_TAIL = new RegExp(`\\.0*[${PY_SPACE}]*$`, "u");
// int(): optional sign, Unicode decimal digits, single underscores between digits.
const PY_INT = /^[+-]?\p{Decimal_Number}+(?:_\p{Decimal_Number}+)*$/u;
const DIGIT = /^\p{Decimal_Number}$/u;

export function pyStrip(text: string): string {
	return text.replace(STRIP, "");
}

// Every Unicode digit belongs to a contiguous run of whole 0–9 blocks.
function digitValue(char: string): number {
	const point = char.codePointAt(0) ?? 0;
	let start = point;
	while (DIGIT.test(String.fromCodePoint(start - 1))) start -= 1;
	return (point - start) % 10;
}

/** Python's int() of a string, or null where it raises ValueError. */
export function pyInt(text: string): number | null {
	const stripped = pyStrip(text);
	if (!PY_INT.test(stripped)) return null;
	let value = 0;
	for (const char of stripped.replace(/^[+-]/, "").replaceAll("_", "")) value = value * 10 + digitValue(char);
	return stripped.startsWith("-") ? -value || 0 : value;
}

// repr() of a float; JSON integers arrive as Python ints and never get here.
function pyFloat(value: number): string {
	if (!Number.isFinite(value)) return Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
	const [mantissa = "", exponentText = "0"] = value.toExponential().split("e");
	const exponent = Number(exponentText);
	const digits = mantissa.replace("-", "").replace(".", "");
	const sign = value < 0 ? "-" : "";
	if (exponent >= -4 && exponent < 16) {
		if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${digits}`;
		return `${sign}${digits.slice(0, exponent + 1).padEnd(exponent + 1, "0")}.${digits.slice(exponent + 1) || "0"}`;
	}
	const head = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
	return `${sign}${head}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
}

// JSON.parse cannot tell 5 from 5.0; a safe integer was almost surely an integer literal, which
// Python decodes as int. Beyond 2^53 the digits are lost anyway, so it formats as the float it is.
function pyNumber(value: number): string {
	return Number.isSafeInteger(value) ? String(value) : pyFloat(value);
}

function pyStringRepr(text: string): string {
	const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
	let out = quote;
	for (const char of text) {
		const point = char.codePointAt(0) ?? 0;
		if (char === quote || char === "\\") out += `\\${char}`;
		else if (char === "\n") out += "\\n";
		else if (char === "\r") out += "\\r";
		else if (char === "\t") out += "\\t";
		else if (point < 0x20 || point === 0x7f) out += `\\x${point.toString(16).padStart(2, "0")}`;
		else out += char;
	}
	return out + quote;
}

function pyRepr(value: Json): string {
	return typeof value === "string" ? pyStringRepr(value) : pyStr(value);
}

/** Python's str() of a decoded JSON value, as DRF formats it into messages and coercions. */
export function pyStr(value: Json): string {
	if (value === null) return "None";
	if (value === true) return "True";
	if (value === false) return "False";
	if (typeof value === "number") return pyNumber(value);
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
	return `{${Object.entries(value)
		.map(([key, item]) => `${pyStringRepr(key)}: ${pyRepr(item)}`)
		.join(", ")}}`;
}

export type Field<T> = {
	allowNull: boolean;
	/** to_internal_value plus validators; throws FieldError. */
	parse(value: Exclude<Json, null>): T;
	/** to_representation of a stored value. */
	represent(value: Json): Json;
};

const MESSAGES = {
	integer: "A valid integer is required.",
	boolean: "Must be a valid boolean.",
	string: "Not a valid string.",
	blank: "This field may not be blank.",
} as const;

function reprInt(value: Json): number {
	if (typeof value === "boolean") return value ? 1 : 0;
	if (typeof value === "number") return Math.trunc(value);
	const parsed = typeof value === "string" ? pyInt(value) : null;
	if (parsed === null) throw new ServerError(`int() of a stored ${pyStr(value)}`);
	return parsed;
}

export function integerField({
	allowNull,
	min,
	max,
}: {
	allowNull: boolean;
	/** min_value and max_value, checked after the conversion. */
	min?: number;
	max?: number;
}): Field<number> {
	return {
		allowNull,
		parse(value) {
			if (typeof value === "string" && value.length > 1000) throw new FieldError("String value too large.");
			const parsed = pyInt(pyStr(value).replace(DECIMAL_TAIL, ""));
			if (parsed === null) throw new FieldError(MESSAGES.integer);
			// Both validators cannot fail at once, so one message is the whole list.
			if (max !== undefined && parsed > max) throw new FieldError(`Ensure this value is less than or equal to ${max}.`);
			if (min !== undefined && parsed < min) {
				throw new FieldError(`Ensure this value is greater than or equal to ${min}.`);
			}
			return parsed;
		},
		represent: reprInt,
	};
}

const TRUE_VALUES = new Set<Json>(["t", "y", "yes", "true", "on", "1", 1, true]);
const FALSE_VALUES = new Set<Json>(["f", "n", "no", "false", "off", "0", 0, false]);

function lowerIfString(value: Json): Json {
	return typeof value === "string" ? value.toLowerCase() : value;
}

function truthy(value: Json): boolean {
	if (Array.isArray(value)) return value.length > 0;
	if (typeof value === "object" && value !== null) return Object.keys(value).length > 0;
	return Boolean(value);
}

// Compared after lower-casing strings; a JSON null never reaches parse.
const NULL_VALUES = new Set<Json>(["null", ""]);

export function booleanField(options: { allowNull: true }): Field<boolean | null>;
export function booleanField(options?: { allowNull: false }): Field<boolean>;
export function booleanField({ allowNull = false }: { allowNull?: boolean } = {}): Field<boolean | null> {
	return {
		allowNull,
		parse(value) {
			const key = lowerIfString(value);
			if (TRUE_VALUES.has(key)) return true;
			if (FALSE_VALUES.has(key)) return false;
			if (allowNull && NULL_VALUES.has(key)) return null;
			throw new FieldError(MESSAGES.boolean);
		},
		represent(value) {
			const key = lowerIfString(value);
			if (TRUE_VALUES.has(key)) return true;
			if (FALSE_VALUES.has(key)) return false;
			if (allowNull && NULL_VALUES.has(key)) return null;
			return truthy(value);
		},
	};
}

export function charField({ allowNull }: { allowNull: boolean }): Field<string> {
	return {
		allowNull,
		parse(value) {
			// CharField.run_validation tests for blank before conversion.
			if (pyStrip(pyStr(value)) === "") throw new FieldError(MESSAGES.blank);
			if (typeof value !== "string" && typeof value !== "number") throw new FieldError(MESSAGES.string);
			const text = pyStrip(pyStr(value));
			if (text.includes("\0")) throw new FieldError("Null characters are not allowed.");
			for (let i = 0; i < text.length; i += 1) {
				const unit = text.charCodeAt(i);
				const pair = unit >= 0xd800 && unit <= 0xdbff && /[\udc00-\udfff]/.test(text[i + 1] ?? "");
				if (pair) i += 1;
				else if (unit >= 0xd800 && unit <= 0xdfff) {
					throw new FieldError(`Surrogate characters are not allowed: U+${unit.toString(16).toUpperCase()}.`);
				}
			}
			return text;
		},
		represent: (value) => pyStr(value),
	};
}

export function choiceField<const T extends string>(
	choices: readonly T[],
	{ allowNull }: { allowNull: boolean },
): Field<T> {
	const find = (text: string) => choices.find((choice) => choice === text);
	return {
		allowNull,
		parse(value) {
			const choice = find(pyStr(value));
			if (choice === undefined) throw new FieldError(`"${pyStr(value)}" is not a valid choice.`);
			return choice;
		},
		represent: (value) => (value === "" || value === null ? value : (find(pyStr(value)) ?? value)),
	};
}

/** channel.serializers.RollingWindowSizeField: a JSON integer from 1 to 2147483647, nothing coerced. */
export function rollingWindowSizeField(): Field<number> {
	return {
		allowNull: false,
		parse(value) {
			if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2147483647) {
				throw new FieldError("Must be an integer from 1 to 2147483647 or null.");
			}
			return value;
		},
		represent: reprInt,
	};
}
