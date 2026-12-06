/**
 * DRF's DateTimeField.to_representation with USE_TZ: the instant in the TIME_ZONE (the TZ variable) as
 * Python's isoformat(), microseconds only when non-zero, "+00:00" written as "Z".
 * utc is "YYYY-MM-DD HH:MM:SS.ffffff" in UTC, as PostgreSQL's to_char gives it.
 */
export function drfDateTime(utc: string, timeZone: string): string {
	const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{6})$/.exec(utc);
	if (!match) throw new Error(`unexpected timestamp ${utc}`);
	const [, year, month, day, hour, minute, second, micros = "000000"] = match;
	const instant = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		})
			.formatToParts(instant)
			.map((part) => [part.type, part.value]),
	);
	const local = Date.UTC(
		Number(parts.year),
		Number(parts.month) - 1,
		Number(parts.day),
		Number(parts.hour),
		Number(parts.minute),
		Number(parts.second),
	);
	const offset = Math.round((local - instant) / 60000);
	const pad = (value: number) => String(value).padStart(2, "0");
	const zone =
		offset === 0
			? "Z"
			: `${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
	const fraction = micros === "000000" ? "" : `.${micros}`;
	const yearText = String(parts.year).padStart(4, "0");
	return `${yearText}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${fraction}${zone}`;
}
