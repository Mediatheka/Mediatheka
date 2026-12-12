// Sizes and rates as the web UI shows them (frontend/src/functions/humanFileSize.ts): decimal SI units, powers of
// 1000, one decimal from kB up.

const UNITS = ["kB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"] as const;

/** "999 B", "1.0 kB", "120.5 MB", "2.5 GB". */
export function formatBytes(bytes: number): string {
	if (Math.round(Math.abs(bytes)) < 1000) return `${Math.round(bytes)} B`;
	let value = bytes;
	let unit = -1;
	do {
		value /= 1000;
		unit += 1;
	} while (Math.round(Math.abs(value) * 10) / 10 >= 1000 && unit < UNITS.length - 1);
	return `${value.toFixed(1)} ${UNITS[unit]}`;
}

/** A rate in bytes per second: "512 B/s", "3.2 MB/s". */
export function formatRate(bytesPerSecond: number): string {
	return `${formatBytes(bytesPerSecond)}/s`;
}
