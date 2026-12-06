// Django's wire formats of dates and durations (common/src/helper.py).

function pad(value: number, width = 2): string {
	return String(value).padStart(width, "0");
}

/** date_parser() of epoch seconds: datetime.fromtimestamp(seconds, UTC).isoformat(). */
export function isoFromEpoch(seconds: number): string {
	const date = new Date(Math.trunc(seconds) * 1000);
	if (Number.isNaN(date.getTime())) throw new RangeError(`invalid timestamp: ${seconds}`);
	const year = date.getUTCFullYear();
	if (year < 1 || year > 9999) throw new RangeError(`year ${year} is out of range`);
	return (
		`${pad(year, 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
		`T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}+00:00`
	);
}

const UNITS: readonly (readonly [string, number])[] = [
	["y", 31536000],
	["d", 86400],
	["h", 3600],
	["m", 60],
	["s", 1],
];

/** get_duration_str(): "NA" for 0, otherwise e.g. "7m 30s" or "1h 05s". */
export function durationString(seconds: number): string {
	if (!seconds) return "NA";
	let rest = Math.trunc(seconds);
	const parts: string[] = [];
	for (const [label, size] of UNITS) {
		if (rest >= size) {
			const count = Math.floor(rest / size);
			rest -= count * size;
			parts.push(`${pad(count)}${label}`);
		}
	}
	const [first] = parts;
	// Python raises IndexError here for a positive duration below one second.
	if (first === undefined) throw new RangeError(`no duration parts for ${seconds}`);
	parts[0] = first.replace(/^0+/, "");
	return parts.join(" ");
}
