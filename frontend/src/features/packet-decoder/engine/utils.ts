/**
 * Core Packet Decoder Engine - shared byte/hex utilities.
 *
 * extractHexFromInput understands the formats network engineers really
 * paste: continuous/grouped hex, Wireshark-style hexdumps, tcpdump -xx,
 * Huawei VRP dumps and C arrays - without ever corrupting payload data.
 */

export interface ExtractedHex {
  hex: string;
  detectedFormat: string;
  warnings: string[];
}

/** Tokens on a dump data line: pure hex words of even nibble length. */
const DUMP_TOKEN_RE = /^[0-9a-fA-F]+$/;
/**
 * The ASCII sidebar starts after a run of >= 3 blanks / a tab, after the
 * 2-space Wireshark column separator when the sidebar begins with a pipe or
 * other non-hex glyph, or directly at a `|...|` pipe column.
 */
const ASCII_COLUMN_RE = /[ \t]{3,}|\t| {2,}(?=\|)| {2,}(?=[^0-9a-fA-F\s])/;

interface DumpLineMatch {
  offset: number;
  rest: string;
  marker: 'bracket' | 'colon' | 'spaced';
}

/**
 * Match one hexdump line against the known offset markers:
 *   [0000] 00 11 ...        (Huawei VRP display / debugging)
 *   0000: 0011 2233 ...     (Huawei VRP, xxd-like)
 *   0x0000:  4500 003c ...  (tcpdump -xx, optional leading whitespace)
 *   0000  00 11 22 ...      (Wireshark style, offset + >= 2 blanks)
 */
function matchDumpLine(line: string): DumpLineMatch | null {
  let m = /^\[\s*(?:0[xX])?([0-9a-fA-F]{4,8})\s*\]\s*/.exec(line);
  if (m && m[1] !== undefined) return { offset: parseInt(m[1], 16), rest: line.slice(m[0].length), marker: 'bracket' };

  // A colon marker is only an offset when followed by whitespace; otherwise
  // single-line colon-grouped hex such as `0011:2233:4455` would lose its
  // first group to a bogus offset.
  m = /^(?:0[xX])?([0-9a-fA-F]{4,8})[ \t]*:[ \t]+/.exec(line);
  if (m && m[1] !== undefined) return { offset: parseInt(m[1], 16), rest: line.slice(m[0].length), marker: 'colon' };

  m = /^(?:0[xX])?([0-9a-fA-F]{4,8})[ \t]{2,}/.exec(line);
  if (m && m[1] !== undefined) return { offset: parseInt(m[1], 16), rest: line.slice(m[0].length), marker: 'spaced' };

  return null;
}

/**
 * Relax the offset prefix scan for dumps whose data lines carry a header
 * prefix (Huawei debugging output may prefix each line with context text).
 */
function matchDumpLineRelaxed(line: string): DumpLineMatch | null {
  const exact = matchDumpLine(line);
  if (exact) return exact;
  if (line.length > 160) return null;
  let m = /\[\s*(?:0[xX])?([0-9a-fA-F]{4,8})\s*\]\s*/.exec(line);
  if (m && m[1] !== undefined) return { offset: parseInt(m[1], 16), rest: line.slice(m[0].length), marker: 'bracket' };
  m = /(?:^|[^0-9a-fA-F/])(?:0[xX])?([0-9a-fA-F]{4,8})\s*:\s+/.exec(line);
  if (m && m.index !== undefined && m[1] !== undefined) {
    const rest = line.slice(m.index + m[0].length);
    return { offset: parseInt(m[1], 16), rest, marker: 'colon' };
  }
  return null;
}

/**
 * Extract hex data tokens from the text after the offset marker.
 * Stops before the ASCII sidebar column (>= 3 blanks, a tab, or a 2-space
 * pipe/non-hex sidebar start),
 * at the first non-hex token, and at the expected per-line byte stride so
 * hex-looking ASCII words ("dead", "cafe", "0123456789abcdef") are never absorbed.
 */
function extractDumpLineData(rest: string, capBytes: number | null): string {
  const cut = rest.search(ASCII_COLUMN_RE);
  const hexRegion = cut >= 0 ? rest.slice(0, cut) : rest;
  const tokens = hexRegion.split(/[\s,:-]+/).filter((t) => t.length > 0);
  let taken = 0;
  let out = '';
  for (const token of tokens) {
    if (!DUMP_TOKEN_RE.test(token) || token.length % 2 !== 0) break;
    const byteLen = token.length / 2;
    if (capBytes !== null && taken + byteLen > capBytes) break;
    out += token.toLowerCase();
    taken += byteLen;
  }
  return out;
}

/**
 * Interpret a line list as an offset-prefixed hexdump. Returns null when
 * the lines are not a verified dump (>= 2 lines with strictly monotonic
 * offsets and a sane per-line stride) so plain hex is never corrupted.
 */
function tryParseDump(
  lines: string[],
): { parts: string[]; format: string; warnings: string[] } | null {
  const matches: DumpLineMatch[] = [];
  for (const line of lines) {
    const m = matchDumpLine(line);
    if (!m) return null;
    matches.push(m);
  }

  const markers = new Set(matches.map((m) => m.marker));
  const singleLine = matches.length === 1;
  // A single line with a "spaced" marker is ambiguous (16-bit grouped hex);
  // bracket/colon markers are unambiguous even on a single line.
  if (singleLine && markers.has('spaced')) return null;

  // Monotonic offset verification.
  for (let i = 1; i < matches.length; i++) {
    const cur = matches[i];
    const prev = matches[i - 1];
    if (!cur || !prev || cur.offset <= prev.offset) return null;
  }

  const warnings: string[] = [];
  const parts: string[] = [];
  let sawShortLine = false;
  // Known byte column width derived from verified offset strides. Used to
  // cap the final line so a Wireshark ASCII sidebar (whose words can look
  // like hex) is never absorbed after the last data bytes.
  let columnWidth: number | null = null;
  for (let i = 1; i < matches.length; i++) {
    const cur = matches[i];
    const prev = matches[i - 1];
    if (!cur || !prev) continue;
    const delta = cur.offset - prev.offset;
    if (delta < 1 || delta > 256) return null;
    if (columnWidth === null || delta > columnWidth) columnWidth = delta;
  }
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    if (!cur) continue;
    // Interior lines are capped at the expected byte stride derived from
    // the (verified) offset deltas; the final line is capped at the known
    // byte column width when one has been established.
    const next = i < matches.length - 1 ? matches[i + 1] : undefined;
    const cap = next ? next.offset - cur.offset : columnWidth;
    if (cap !== null && (cap < 1 || cap > 256)) return null;
    const data = extractDumpLineData(cur.rest, cap);
    if (next && cap !== null && data.length / 2 < cap) sawShortLine = true;
    parts.push(data);
  }
  if (sawShortLine) warnings.push('Dump line carries fewer data bytes than its offset stride implies');

  let format = 'offset-hexdump';
  if (markers.has('bracket') && markers.size === 1) format = 'huawei-vrp-hexdump';
  else if (markers.has('colon') && markers.size === 1) format = 'tcpdump-hexdump';
  else if (markers.has('spaced') && markers.size === 1) format = 'wireshark-hexdump';
  return { parts, format, warnings };
}

/**
 * Fallback for dumps whose lines are not all offset-prefixed: strip only
 * the unambiguous bracket/colon markers (never "spaced" markers) per line.
 */
function stripUnambiguousMarkers(lines: string[]): string[] {
  return lines.map((line) => {
    const m = matchDumpLineRelaxed(line);
    if (!m || m.marker === 'spaced') return line;
    return m.rest;
  });
}

/** Locate the initializer body of a C array declaration (`... = { ... };`). */
function extractCArrayBody(text: string): string | null {
  const open = text.indexOf('{');
  if (open < 0) return null;
  const close = text.lastIndexOf('}');
  if (close <= open) return null;
  return text.slice(open + 1, close);
}

/** Plain / grouped / C-array interpretation: strip 0x prefixes and separators. */
function plainExtract(text: string, warnings: string[]): ExtractedHex {
  const hadDelimiters = /[\s,:-]/.test(text);
  const had0x = /0[xX][0-9a-fA-F]/.test(text);
  // C arrays carry a declaration prefix (`uint8_t pkt[] = { ... };`); only the
  // initializer body is packet data. Never mine hex letters out of prose.
  const arrayBody = extractCArrayBody(text);
  const source = arrayBody ?? text;
  const tokens = source.split(/[^0-9A-Za-z]+/);
  let hex = '';
  for (const rawToken of tokens) {
    if (!rawToken) continue;
    let token = rawToken;
    while (/^0[xX]/.test(token)) token = token.slice(2);
    if (token.length === 0) continue;
    // A plain-text blob containing an alphanumeric token with non-hex letters
    // is prose, not packet hex: reject the whole blob instead of mining the
    // hex-looking words ("Please decode dead beef" must not yield deadbeef).
    if (!DUMP_TOKEN_RE.test(token)) {
      return { hex: '', detectedFormat: 'invalid', warnings };
    }
    hex += token.toLowerCase();
  }
  if (hex.length > 0 && hex.length % 2 !== 0) {
    warnings.push('The hexadecimal string length is odd, the last nibble will be padded with 0 when converted to bytes');
  }
  let detectedFormat = 'continuous-hex';
  if (had0x || arrayBody !== null) detectedFormat = 'c-array';
  else if (hadDelimiters) detectedFormat = 'grouped-hex';
  return { hex, detectedFormat, warnings };
}

/**
 * Extract the pure hexadecimal payload from arbitrary user input without
 * corrupting the data. Handles continuous / 16-bit / 32-bit grouped hex,
 * Wireshark hexdumps (with ASCII sidebar), tcpdump -xx, Huawei VRP dumps
 * and C arrays. The first word of a plain dump is NEVER treated as an
 * offset unless strictly monotonic line offsets were verified.
 */
export function extractHexFromInput(input: string): ExtractedHex {
  const warnings: string[] = [];
  const text = (input ?? '').trim();
  if (!text) return { hex: '', detectedFormat: 'empty', warnings };

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return { hex: '', detectedFormat: 'empty', warnings };

  const dump = tryParseDump(lines);
  if (dump) {
    return { hex: dump.parts.join('').toLowerCase(), detectedFormat: dump.format, warnings: [...warnings, ...dump.warnings] };
  }

  // Mixed dumps: only strip unambiguous markers, keep everything else.
  const matchedDumpLines = lines.filter((l) => matchDumpLine(l) !== null).length;
  if (matchedDumpLines >= 2) {
    const relaxed = stripUnambiguousMarkers(lines);
    return plainExtract(relaxed.join('\n'), warnings);
  }

  return plainExtract(lines.join('\n'), warnings);
}

/**
 * Remove all non-hex characters from user input (delegates to
 * extractHexFromInput so dump offsets / ASCII sidebars are dropped).
 */
export function sanitizeHexString(input: string): string {
  if (!input) return '';
  return extractHexFromInput(input).hex;
}

/** Convert a (possibly dirty) hex string to a byte array. */
export function hexToBytes(hex: string): Uint8Array {
  const clean = sanitizeHexString(hex);
  if (clean.length === 0) return new Uint8Array(0);
  const padded = clean.length % 2 !== 0 ? clean + '0' : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(padded.substring(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Convert bytes to a continuous hex string (lowercase by default). */
export function bytesToHex(bytes: Uint8Array | number[] | ArrayBuffer, upper = false): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += ((arr[i] ?? 0) & 0xff).toString(16).padStart(2, '0');
  }
  return upper ? hex.toUpperCase() : hex;
}

/** Format bytes as MAC address (XX:XX:XX:XX:XX:XX). */
export function bytesToMac(bytes: Uint8Array): string {
  if (!bytes || bytes.length === 0) return 'Invalid MAC';
  const pairs = Array.from(bytes.subarray(0, 6)).map((b) =>
    b.toString(16).padStart(2, '0').toUpperCase(),
  );
  const text = pairs.join(':');
  return bytes.length < 6 ? text + ' (incomplete)' : text;
}

/** Format bytes as dotted IPv4 address. */
export function bytesToIPv4(bytes: Uint8Array): string {
  if (!bytes || bytes.length === 0) return 'Invalid IPv4';
  const octets = Array.from(bytes.subarray(0, 4)).map((b) => String(b));
  const text = octets.join('.');
  return bytes.length < 4 ? text + ' (incomplete)' : text;
}

/** Format bytes as RFC 5952 canonical IPv6 address (zero-compressed). */
export function bytesToIPv6(bytes: Uint8Array): string {
  if (!bytes || bytes.length === 0) return 'Invalid IPv6';
  if (bytes.length < 16) {
    const hextets: string[] = [];
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      hextets.push(((((bytes[i] ?? 0) & 0xff) << 8) | ((bytes[i + 1] ?? 0) & 0xff)).toString(16));
    }
    const odd = bytes.length % 2 !== 0;
    return (hextets.length > 0 ? hextets.join(':') : '0') + ' (incomplete)' + (odd ? '*' : '');
  }

  const hextets: number[] = [];
  for (let i = 0; i < 16; i += 2) {
    hextets.push((((bytes[i] ?? 0) & 0xff) << 8) | ((bytes[i + 1] ?? 0) & 0xff));
  }

  // RFC 5952: compress the longest run of zero groups (>= 2); on a tie the
  // leftmost run wins; a single zero group is never compressed.
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < hextets.length; i++) {
    if (hextets[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
    } else {
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
      }
      curStart = -1;
      curLen = 0;
    }
  }
  if (curLen > bestLen) {
    bestLen = curLen;
    bestStart = curStart;
  }

  if (bestLen <= 1) {
    return hextets.map((h) => h.toString(16)).join(':');
  }
  const left = hextets.slice(0, bestStart).map((h) => h.toString(16)).join(':');
  const right = hextets.slice(bestStart + bestLen).map((h) => h.toString(16)).join(':');
  return `${left}::${right}`;
}

const NTP_EPOCH_DELTA = 2208988800;

/** Format an 8-byte NTP timestamp (seconds since 1900 + 32-bit fraction). */
export function bytesToNtpTime(bytes: Uint8Array): string {
  if (!bytes || bytes.length < 8) return 'Invalid NTP timestamp';
  const seconds = ((((bytes[0] ?? 0) & 0xff) << 24) | (((bytes[1] ?? 0) & 0xff) << 16) | (((bytes[2] ?? 0) & 0xff) << 8) | ((bytes[3] ?? 0) & 0xff)) >>> 0;
  const fraction = ((((bytes[4] ?? 0) & 0xff) << 24) | (((bytes[5] ?? 0) & 0xff) << 16) | (((bytes[6] ?? 0) & 0xff) << 8) | ((bytes[7] ?? 0) & 0xff)) >>> 0;
  if (seconds === 0 && fraction === 0) return '0 (Not set)';

  if (seconds < NTP_EPOCH_DELTA) return `${seconds}.${fraction} (NTP raw)`;
  const unixMs = (seconds - NTP_EPOCH_DELTA) * 1000 + Math.round((fraction / 0x100000000) * 1000);
  const d = new Date(unixMs);
  if (Number.isNaN(d.getTime())) return `${seconds}.${fraction} (NTP raw)`;
  return formatUnixDate(d) + ` (fraction ${fraction})`;
}

/**
 * Format a PTP timestamp.
 * 10 bytes: IEEE 1588v2 - 48-bit seconds + 32-bit nanoseconds.
 *  8 bytes: STAMP / TWAMP style - 32-bit seconds + 32-bit nanoseconds.
 * PTP epoch (IEEE 1588v2) is 1970-01-01, same as UNIX.
 */
export function bytesToPtpTime(bytes: Uint8Array): string {
  if (!bytes || bytes.length < 8) return 'Invalid PTP timestamp';

  let secondsBig: bigint;
  let nanos: number;
  if (bytes.length >= 10) {
    secondsBig =
      (BigInt((bytes[0] ?? 0) & 0xff) << 40n) |
      (BigInt((bytes[1] ?? 0) & 0xff) << 32n) |
      (BigInt((bytes[2] ?? 0) & 0xff) << 24n) |
      (BigInt((bytes[3] ?? 0) & 0xff) << 16n) |
      (BigInt((bytes[4] ?? 0) & 0xff) << 8n) |
      BigInt((bytes[5] ?? 0) & 0xff);
    nanos =
      ((((bytes[6] ?? 0) & 0xff) << 24) | (((bytes[7] ?? 0) & 0xff) << 16) | (((bytes[8] ?? 0) & 0xff) << 8) | ((bytes[9] ?? 0) & 0xff)) >>> 0;
  } else {
    secondsBig = BigInt(
      ((((bytes[0] ?? 0) & 0xff) << 24) | (((bytes[1] ?? 0) & 0xff) << 16) | (((bytes[2] ?? 0) & 0xff) << 8) | ((bytes[3] ?? 0) & 0xff)) >>> 0,
    );
    nanos =
      ((((bytes[4] ?? 0) & 0xff) << 24) | (((bytes[5] ?? 0) & 0xff) << 16) | (((bytes[6] ?? 0) & 0xff) << 8) | ((bytes[7] ?? 0) & 0xff)) >>> 0;
  }
  if (secondsBig === 0n && nanos === 0) return '0 (Not set)';

  const seconds = secondsBig <= 0x1fffffffffffffn ? Number(secondsBig) : null;
  if (seconds === null) {
    return `${secondsBig.toString()}s ${nanos}ns (PTP raw)`;
  }
  const d = new Date(seconds * 1000);
  if (Number.isNaN(d.getTime())) return `${secondsBig.toString()}s ${nanos}ns (PTP raw)`;
  const base = d.toISOString().slice(0, 19).replace('T', ' ');
  const nsFraction = String(nanos).padStart(9, '0');
  return `${base}.${nsFraction} UTC`;
}

/** Format seconds since UNIX epoch as UTC date string. */
export function bytesToUnixTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return String(seconds);
  const d = new Date(seconds * 1000);
  if (Number.isNaN(d.getTime())) return String(seconds);
  return formatUnixDate(d);
}

function formatUnixDate(d: Date): string {
  return d.toISOString().replace('T', ' ').replace('Z', ' UTC');
}

/**
 * Internet checksum (RFC 1071) over 16-bit big-endian words.
 * All folding uses unsigned shifts so byte 0x80+ never flips the sign.
 */
export function calculateChecksum16(bytes: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 2) {
    let word = ((bytes[i] ?? 0) & 0xff) << 8;
    if (i + 1 < bytes.length) word |= (bytes[i + 1] ?? 0) & 0xff;
    sum += word;
  }
  while ((sum >>> 16) !== 0) {
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  return ~sum & 0xffff;
}

/** Sum 16-bit big-endian words of a buffer (odd length padded with 0). */
function sum16Words(bytes: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 2) {
    let word = ((bytes[i] ?? 0) & 0xff) << 8;
    if (i + 1 < bytes.length) word |= (bytes[i + 1] ?? 0) & 0xff;
    sum += word;
  }
  return sum;
}

/**
 * One's-complement sum for the IPv4 pseudo header (TCP / UDP checksum).
 * Returns the value that goes into the checksum field (complement taken).
 */
export function calculateIPv4PseudoChecksum(
  srcIp: Uint8Array,
  dstIp: Uint8Array,
  proto: number,
  payload: Uint8Array,
): number {
  let sum = sum16Words(srcIp) + sum16Words(dstIp);
  sum += (proto & 0xff) + payload.length;
  sum += sum16Words(payload);
  while ((sum >>> 16) !== 0) {
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  return ~sum & 0xffff;
}

/** One's-complement sum for the IPv6 pseudo header (TCP / UDP / SCTP). */
export function calculateIPv6PseudoChecksum(
  srcIp: Uint8Array,
  dstIp: Uint8Array,
  nextHeader: number,
  payload: Uint8Array,
): number {
  let sum = sum16Words(srcIp) + sum16Words(dstIp);
  sum += (payload.length >>> 16) + (payload.length & 0xffff);
  sum += nextHeader & 0xff;
  sum += sum16Words(payload);
  while ((sum >>> 16) !== 0) {
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  return ~sum & 0xffff;
}

/**
 * CRC-32c (Castagnoli, polynomial 0x82F63B78, reflected), used by SCTP.
 * Initial value 0xFFFFFFFF, final XOR 0xFFFFFFFF; result is unsigned.
 */
export function calculateCRC32c(bytes: Uint8Array): number {
  const table = getCrc32cTable();
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = (table[(crc ^ ((bytes[i] ?? 0) & 0xff)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

let crc32cTable: number[] | null = null;

function getCrc32cTable(): number[] {
  if (crc32cTable) return crc32cTable;
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crc32cTable = table;
  return table;
}

/** Safe UTF-8 / ASCII decode; unprintable bytes become "." in the fallback. */
export function bytesToString(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return Array.from(bytes)
      .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.'))
      .join('');
  }
}

/**
 * Format a number / bigint as "0x..." (default 2 digits, uppercase-free).
 * Negative bigint values are safely rendered in two's complement (64-bit)
 * so "0x-1" can never appear.
 */
export function toHex(val: number | bigint, pad = 2): string {
  if (typeof val === 'number') {
    const unsigned = val < 0 ? val >>> 0 : val;
    return '0x' + unsigned.toString(16).padStart(pad, '0');
  }
  const unsignedBig = val < 0n ? val & 0xffffffffffffffffn : val;
  return '0x' + unsignedBig.toString(16).padStart(pad, '0');
}
