/** Format bytes with decimal SI units, powers of 1000: B, kB, MB, GB, TB. */
function humanFileSize(bytes: number, dp = 1) {
  if (Math.round(Math.abs(bytes)) < 1000) {
    return Math.round(bytes) + ' B';
  }

  const units = ['kB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];
  let u = -1;
  const r = 10 ** dp;

  do {
    bytes /= 1000;
    ++u;
  } while (Math.round(Math.abs(bytes) * r) / r >= 1000 && u < units.length - 1);

  return bytes.toFixed(dp) + ' ' + units[u];
}

/** A transfer speed in bytes per second in the same units: B/s, kB/s, MB/s, GB/s. */
export function humanRate(bytesPerSecond: number, dp = 1) {
  return humanFileSize(bytesPerSecond, dp) + '/s';
}

const BIT_UNITS = ['bit/s', 'kbit/s', 'Mbit/s', 'Gbit/s', 'Tbit/s'];
const bitrateNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

/** A media bitrate in bits per second, decimal SI as codecs state it: 128 kbit/s, 2.5 Mbit/s. */
export function humanBitrate(bitsPerSecond: number) {
  let value = bitsPerSecond;
  let unit = 0;
  while (Math.abs(value) >= 1000 && unit < BIT_UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${bitrateNumber.format(value)} ${BIT_UNITS[unit]}`;
}

export default humanFileSize;
