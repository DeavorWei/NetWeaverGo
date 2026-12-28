// frontend/src/features/packet-decoder/parsers/application/dns.ts
// DNS (RFC 1035) parser: TCP-framed length prefix (RFC 1035 Section 4.2.2),
// loop-safe name decompression (max 32 jumps + visited-offset set + guaranteed
// reader progress), bounded RDATA via createSubReader, EDNS0 OPT pseudo-RR
// and modern/DNSSEC record types (DS/RRSIG/NSEC/DNSKEY/NSEC3/TLSA/SVCB/HTTPS/CAA/NAPTR).
import type { ParsedLayer, ParseContext, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToString, toHex } from '../../engine/utils';

const DNS_OPCODES: Record<number, string> = {
  0: 'Standard Query (0)',
  1: 'Inverse Query (1)',
  2: 'Server Status Request (2)',
  4: 'Notify (4)',
  5: 'Update (5)',
};

const DNS_RCODES: Record<number, string> = {
  0: 'No Error (0)',
  1: 'Format Error (1)',
  2: 'Server Failure (2)',
  3: 'Non-Existent Domain / NXDOMAIN (3)',
  4: 'Not Implemented (4)',
  5: 'Query Refused (5)',
  6: 'YXDomain (6)',
  7: 'YXRRSet (7)',
  8: 'NXRRSet (8)',
  9: 'NotAuth (9)',
  10: 'NotZone (10)',
  16: 'BADVERS / BADSIG (16)',
  17: 'BADKEY (17)',
  18: 'BADTIME (18)',
};

const DNS_TYPES: Record<number, string> = {
  1: 'A (Host Address)',
  2: 'NS (Authoritative Name Server)',
  3: 'MD (Mail Destination - obsolete)',
  4: 'MF (Mail Forwarder - obsolete)',
  5: 'CNAME (Canonical Name)',
  6: 'SOA (Start of Authority)',
  7: 'MB (Mailbox Domain Name - experimental)',
  8: 'MG (Mail Group Member - experimental)',
  9: 'MR (Mail Rename Domain Name - experimental)',
  10: 'NULL (Null RR - experimental)',
  11: 'WKS (Well-Known Service)',
  12: 'PTR (Domain Name Pointer)',
  13: 'HINFO (Host Information)',
  14: 'MINFO (Mailbox or Mail List Information)',
  15: 'MX (Mail Exchange)',
  16: 'TXT (Text Strings)',
  28: 'AAAA (IPv6 Host Address)',
  33: 'SRV (Service Locator)',
  35: 'NAPTR (Naming Authority Pointer)',
  41: 'OPT (EDNS0 Pseudo-RR)',
  43: 'DS (Delegation Signer)',
  46: 'RRSIG (DNSSEC Signature)',
  47: 'NSEC (Authenticated Denial)',
  48: 'DNSKEY (DNSSEC Key)',
  50: 'NSEC3 (Hashed Authenticated Denial)',
  52: 'TLSA (TLS Authentication)',
  64: 'SVCB (Service Binding)',
  65: 'HTTPS (HTTPS Service Binding)',
  252: 'AXFR (Zone Transfer)',
  253: 'MAILB (Mailbox-Related RRs)',
  254: 'MAILA (Mail Agent RR - obsolete)',
  257: 'CAA (Certification Authority Authorization)',
  255: 'ANY (All records)',
};

const DNS_CLASSES: Record<number, string> = {
  1: 'IN (Internet)',
  3: 'CH (Chaos)',
  4: 'HS (Hesiod)',
  255: 'ANY (255)',
};

const EDNS_OPTION_NAMES: Record<number, string> = {
  3: 'NSID (Name Server ID)',
  8: 'ECS (EDNS Client Subnet)',
  10: 'Cookie (DNS Cookie)',
  11: 'TCP Keepalive (EDNS)',
  12: 'Padding',
};

const SVCB_PARAM_NAMES: Record<number, string> = {
  0: 'Mandatory',
  1: 'alpn',
  2: 'no-default-alpn',
  3: 'port',
  4: 'ipv4hint',
  5: 'ech',
  6: 'ipv6hint',
};

function typeName(t: number): string {
  return DNS_TYPES[t] ?? `TYPE ${t}`;
}

function className(c: number): string {
  return DNS_CLASSES[c] ?? `CLASS ${c}`;
}

/**
 * Decode a (possibly compressed) DNS name from the FULL DNS message buffer.
 *
 * `start` is the name's offset inside `buffer` and `consumeEnd` bounds the
 * octets the name itself may consume there (the end of RDATA for an RDATA
 * name, the end of the DNS message for an owner name). Compression pointers
 * are always resolved against the full DNS message, never against a truncated
 * RDATA slice, so pointers such as 0xC00C work inside CNAME/NS/PTR/MX/SOA/
 * SRV/NSEC/RRSIG/SVCB/HTTPS/NAPTR RDATA. Pointers are followed outside the
 * consume window, but the starting name never consumes beyond `consumeEnd`.
 * Zero infinite loops: at most 32 jumps, a visited set, and the starting
 * cursor always advances (an invalid pointer consumes 2 bytes or to the end).
 */
function readDNSName(
  buffer: Uint8Array,
  baseOffset: number,
  start: number,
  consumeEnd: number,
): { name: string; bytes: number; malformed: boolean; offset: number } {
  const end = Math.min(Math.max(0, consumeEnd), buffer.length);
  const labels: string[] = [];
  const visited = new Set<number>([start]);
  let cur = start;
  let consumed = 0;
  let jumped = false;
  let malformed = false;
  let jumps = 0;
  while (true) {
    if (jumps >= 32) {
      malformed = true;
      break;
    }
    if (!jumped) {
      if (cur >= end) {
        // The name does not fit in its allowed RDATA / RR window.
        malformed = true;
        consumed = Math.max(0, end - start);
        break;
      }
    } else if (cur < 0 || cur >= buffer.length) {
      malformed = true;
      break;
    }
    const len = buffer[cur] ?? 0;
    if (len === 0) {
      if (!jumped) consumed = Math.max(0, Math.min(cur + 1, end) - start);
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) {
        // A pointer always consumes 2 bytes at the starting position, even
        // when the target itself is invalid (prevents a no-progress cursor).
        const available = Math.max(0, Math.min(2, end - cur));
        consumed = Math.max(0, cur + available - start);
        if (available < 2) {
          malformed = true;
          break;
        }
      }
      const ptr = ((len & 0x3f) << 8) | (buffer[cur + 1] ?? 0);
      if (ptr >= buffer.length || visited.has(ptr)) {
        malformed = true;
        break;
      }
      visited.add(ptr);
      cur = ptr;
      jumped = true;
      jumps++;
      continue;
    }
    if ((len & 0xc0) !== 0) {
      // Reserved label type (top two bits 01): malformed, but ALWAYS advance.
      malformed = true;
      if (!jumped) consumed = Math.max(0, Math.min(cur + 1, end) - start);
      break;
    }
    const labelTotal = 1 + len;
    if (cur + labelTotal > buffer.length) {
      malformed = true;
      if (!jumped) consumed = Math.max(0, Math.min(cur + labelTotal, end) - start);
      break;
    }
    if (!jumped && cur + labelTotal > end) {
      malformed = true;
      consumed = Math.max(0, end - start);
      break;
    }
    labels.push(bytesToString(buffer.subarray(cur + 1, cur + labelTotal)));
    cur += labelTotal;
    if (!jumped) consumed = Math.max(0, Math.min(cur, end) - start);
  }
  const name = malformed
    ? `${labels.join('.')}<malformed>`
    : labels.length > 0 ? labels.join('.') : '<root>';
  return { name, bytes: consumed, malformed, offset: baseOffset + start };
}

/** Decode one name directly from the main DNS message reader. */
function readDNSNameFromReader(dns: PacketReader): { name: string; bytes: number; malformed: boolean } {
  const result = readDNSName(dns.buffer, dns.baseOffset, dns.cursor, dns.buffer.length);
  dns.skip(result.bytes);
  return result;
}

/**
 * Decode RDATA of one RR from its own bounded sub-reader (ttl = the RR's TTL
 * field, needed for OPT). Name decompression uses the FULL DNS message
 * (`dnsBuffer` / `dnsBaseOffset`) while consumption is bounded by the RDATA
 * range [rdataStartInDns, rdataEndInDns) inside that message.
 */
function parseRData(
  type: number,
  rdata: PacketReader,
  base: number,
  ttl: number,
  dnsBuffer: Uint8Array,
  dnsBaseOffset: number,
  rdataStartInDns: number,
  rdataEndInDns: number,
): ParsedField[] {
  const fields: ParsedField[] = [];
  const pos = (): number => base + (rdata.length - rdata.remaining);
  const readRDataName = (): { name: string; bytes: number; malformed: boolean } => {
    const startInDns = rdataStartInDns + rdata.cursor;
    const result = readDNSName(dnsBuffer, dnsBaseOffset, startInDns, rdataEndInDns);
    rdata.skip(Math.min(result.bytes, rdata.remaining));
    return result;
  };
  if (type === 1 && rdata.remaining >= 4) {
    const fOff = pos();
    const ip = bytesToIPv4(rdata.readBytes(4));
    fields.push({ name: 'IPv4 Address', value: ip, displayValue: ip, offset: fOff, length: 4 });
  } else if (type === 28 && rdata.remaining >= 16) {
    const fOff = pos();
    const ip = bytesToIPv6(rdata.readBytes(16));
    fields.push({ name: 'IPv6 Address', value: ip, displayValue: ip, offset: fOff, length: 16 });
  } else if (type === 2 || type === 5 || type === 12) { // NS / CNAME / PTR
    const fOff = pos();
    const name = readRDataName();
    fields.push({ name: 'Name', value: name.name, displayValue: name.name, offset: fOff, length: name.bytes });
  } else if (type === 15 && rdata.remaining >= 2) {
    const pref = rdata.readUint16();
    const fOff = pos();
    const exchange = readRDataName();
    fields.push(
      { name: 'Preference', value: pref, displayValue: `${pref}`, offset: base, length: 2 },
      { name: 'Mail Exchange', value: exchange.name, displayValue: exchange.name, offset: fOff, length: exchange.bytes },
    );
  } else if (type === 16) { // TXT
    let guard = 0;
    while (rdata.remaining >= 1 && guard++ < 64) {
      const strOffset = pos();
      const strLen = rdata.readUint8();
      const text = bytesToString(rdata.createSubReader(strLen).readRemaining());
      fields.push({ name: `Text String ${fields.length + 1}`, value: text, displayValue: `"${text}"`, offset: strOffset, length: 1 + text.length });
    }
  } else if (type === 33 && rdata.remaining >= 6) { // SRV
    const prio = rdata.readUint16();
    const weight = rdata.readUint16();
    const port = rdata.readUint16();
    const fOff = pos();
    const target = readRDataName();
    fields.push(
      { name: 'Priority', value: prio, displayValue: `${prio}`, offset: base, length: 2 },
      { name: 'Weight', value: weight, displayValue: `${weight}`, offset: base + 2, length: 2 },
      { name: 'Port', value: port, displayValue: `${port}`, offset: base + 4, length: 2 },
      { name: 'Target', value: target.name, displayValue: target.name, offset: fOff, length: target.bytes },
    );
  } else if (type === 6 && rdata.remaining >= 20) { // SOA
    const mname = readRDataName();
    const rnameOff = pos();
    const rname = readRDataName();
    const serialOff = pos();
    const serial = rdata.readUint32();
    const refreshOff = pos();
    const refresh = rdata.readUint32();
    const retryOff = pos();
    const retry = rdata.readUint32();
    const expireOff = pos();
    const expire = rdata.readUint32();
    const minimumOff = pos();
    const minimum = rdata.readUint32();
    fields.push(
      { name: 'Primary Name Server (MNAME)', value: mname.name, displayValue: mname.name, offset: base, length: mname.bytes },
      { name: 'Responsible Mailbox (RNAME)', value: rname.name, displayValue: rname.name, offset: rnameOff, length: rname.bytes },
      { name: 'Serial Number', value: serial, displayValue: `${serial}`, offset: serialOff, length: 4 },
      { name: 'Refresh Interval', value: refresh, displayValue: `${refresh} s`, offset: refreshOff, length: 4 },
      { name: 'Retry Interval', value: retry, displayValue: `${retry} s`, offset: retryOff, length: 4 },
      { name: 'Expire Limit', value: expire, displayValue: `${expire} s`, offset: expireOff, length: 4 },
      { name: 'Minimum TTL', value: minimum, displayValue: `${minimum} s`, offset: minimumOff, length: 4 },
    );
  } else if (type === 41) { // OPT (EDNS0, RFC 6891): Extended RCODE / Version / DO / Z live in the 4-byte TTL field
    const ttlStart = base - 6; // rrStart + name.bytes + 4
    const extCode = (ttl >>> 24) & 0xff;
    const version = (ttl >>> 16) & 0xff;
    const flags = ttl & 0xffff;
    fields.push(
      { name: 'Extended RCODE', value: extCode, displayValue: `${extCode} (upper 8 bits)`, offset: ttlStart, length: 1 },
      { name: 'EDNS Version', value: version, displayValue: `${version}`, offset: ttlStart + 1, length: 1 },
      { name: 'Z Flags', value: flags, displayValue: `${flags & 0x7fff} (DO=${(flags & 0x8000) !== 0 ? 1 : 0})`, offset: ttlStart + 2, length: 2, bitOffset: 0, bitLength: 16 },
      { name: 'DO (DNSSEC OK)', value: (flags & 0x8000) !== 0 ? 1 : 0, displayValue: `${(flags & 0x8000) !== 0 ? 1 : 0}`, offset: ttlStart + 2, length: 2, bitOffset: 0, bitLength: 1 },
    );
    let guard = 0;
    while (rdata.remaining >= 4 && guard++ < 32) {
      const optOffset = pos();
      const optCode = rdata.readUint16();
      const optLen = rdata.readUint16();
      const optBody = rdata.createSubReader(optLen);
      const optData = optBody.readRemaining();
      const optName = EDNS_OPTION_NAMES[optCode] ?? `Option ${optCode}`;
      const optChildren: ParsedField[] = [];
      if (optCode === 8 && optData.length >= 4) {
        const family = ((optData[0] ?? 0) << 8) | (optData[1] ?? 0);
        const srcLen = optData[2];
        const scope = optData[3];
        optChildren.push(
          { name: 'Address Family', value: family, displayValue: family === 1 ? 'IPv4 (1)' : family === 2 ? 'IPv6 (2)' : `${family}`, offset: optOffset + 4, length: 2 },
          { name: 'Source Prefix Length', value: srcLen, displayValue: `${srcLen}`, offset: optOffset + 6, length: 1 },
          { name: 'Scope Prefix Length', value: scope, displayValue: `${scope}`, offset: optOffset + 7, length: 1 },
          { name: 'Client Subnet Address', value: bytesToHex(optData.subarray(4)), displayValue: bytesToHex(optData.subarray(4)), offset: optOffset + 8, length: Math.max(0, optData.length - 4) },
        );
      } else if (optCode === 11 && optData.length >= 2) {
        const idle = ((optData[0] ?? 0) << 8) | (optData[1] ?? 0);
        optChildren.push({ name: 'Idle Timeout', value: idle, displayValue: `${idle} ms`, offset: optOffset + 4, length: 2 });
      }
      fields.push({
        name: `EDNS Option: ${optName}`,
        value: optCode,
        displayValue: `${optName} (Code ${optCode}, ${optLen} bytes)`,
        offset: optOffset,
        length: 4 + optData.length,
        children: optChildren.length > 0 ? optChildren : undefined,
      });
    }
  } else if (type === 43 && rdata.remaining >= 4) { // DS
    const keyTag = rdata.readUint16();
    const alg = rdata.readUint8();
    const digestType = rdata.readUint8();
    const digest = rdata.readRemaining();
    fields.push(
      { name: 'Key Tag', value: keyTag, displayValue: `${keyTag}`, offset: base, length: 2 },
      { name: 'Algorithm', value: alg, displayValue: `${alg}`, offset: base + 2, length: 1 },
      { name: 'Digest Type', value: digestType, displayValue: `${digestType}`, offset: base + 3, length: 1 },
      { name: 'Digest', value: bytesToHex(digest), displayValue: `${digest.length} bytes`, offset: base + 4, length: digest.length },
    );
  } else if (type === 46 && rdata.remaining >= 18) { // RRSIG
    const covered = rdata.readUint16();
    const alg = rdata.readUint8();
    const labels = rdata.readUint8();
    const origTtl = rdata.readUint32();
    const expiration = rdata.readUint32();
    const inception = rdata.readUint32();
    const keyTag = rdata.readUint16();
    const signerOff = pos();
    const signer = readRDataName();
    const sigOff = pos();
    const sig = rdata.readRemaining();
    fields.push(
      { name: 'Type Covered', value: covered, displayValue: typeName(covered), offset: base, length: 2 },
      { name: 'Algorithm', value: alg, displayValue: `${alg}`, offset: base + 2, length: 1 },
      { name: 'Original Labels', value: labels, displayValue: `${labels}`, offset: base + 3, length: 1 },
      { name: 'Original TTL', value: origTtl, displayValue: `${origTtl} s`, offset: base + 4, length: 4 },
      { name: 'Signature Expiration', value: expiration, displayValue: `${new Date(expiration * 1000).toISOString()}`, offset: base + 8, length: 4 },
      { name: 'Signature Inception', value: inception, displayValue: `${new Date(inception * 1000).toISOString()}`, offset: base + 12, length: 4 },
      { name: 'Key Tag', value: keyTag, displayValue: `${keyTag}`, offset: base + 16, length: 2 },
      { name: 'Signer Name', value: signer.name, displayValue: signer.name, offset: signerOff, length: signer.bytes },
      { name: 'Signature', value: bytesToHex(sig), displayValue: `${sig.length} bytes`, offset: sigOff, length: sig.length },
    );
  } else if (type === 47) { // NSEC
    const next = readRDataName();
    const bitmapOff = pos();
    const bitmap = rdata.readRemaining();
    fields.push(
      { name: 'Next Domain Name', value: next.name, displayValue: next.name, offset: base, length: next.bytes },
      { name: 'Type Bitmap', value: bytesToHex(bitmap), displayValue: `${bitmap.length} bytes`, offset: bitmapOff, length: bitmap.length },
    );
  } else if (type === 48 && rdata.remaining >= 4) { // DNSKEY
    const flags = rdata.readUint16();
    const proto = rdata.readUint8();
    const alg = rdata.readUint8();
    const key = rdata.readRemaining();
    fields.push(
      { name: 'Flags', value: flags, displayValue: `${flags === 256 ? 'Zone Key' : flags === 257 ? 'Zone Key + SEP (KSK)' : flags}`, offset: base, length: 2 },
      { name: 'Protocol', value: proto, displayValue: `${proto}`, offset: base + 2, length: 1 },
      { name: 'Algorithm', value: alg, displayValue: `${alg}`, offset: base + 3, length: 1 },
      { name: 'Public Key', value: bytesToHex(key), displayValue: `${key.length} bytes`, offset: base + 4, length: key.length },
    );
  } else if (type === 50 && rdata.remaining >= 2) { // NSEC3 (RFC 5155 Section 3.1.1)
    // RDATA layout: Hash Algorithm(1) | Flags(1) | Iterations(2) | Salt Length(1) |
    // Salt(saltLen) | Hash Length(1) | Next Hashed Owner Name(hashLen) | Type Bitmaps.
    const rdataEnd = base + rdata.length;
    const hashAlg = rdata.readUint8();
    const nsecFlags = rdata.readUint8();
    const iterOff = rdata.absoluteOffset;
    const iterStart = rdata.cursor;
    const iterations = rdata.readUint16();
    const iterLen = rdata.cursor - iterStart;
    const saltLen = rdata.readUint8();
    // Salt begins at base + 5 (after the 1-byte Salt Length at base + 4).
    const saltOff = Math.min(base + 5, rdataEnd);
    const salt = rdata.createSubReader(saltLen).readRemaining();
    const hashLen = rdata.readUint8();
    // Next Hashed Owner Name begins at base + 6 + salt.length
    // (Salt Length + Salt + Hash Length precede it).
    const hashOff = Math.min(base + 6 + salt.length, rdataEnd);
    const hash = rdata.createSubReader(hashLen).readRemaining();
    const bitmapOff = pos();
    const bitmap = rdata.readRemaining();
    fields.push(
      { name: 'Hash Algorithm', value: hashAlg, displayValue: `${hashAlg}`, offset: base, length: 1 },
      { name: 'Flags', value: nsecFlags, displayValue: toHex(nsecFlags, 2), offset: base + 1, length: 1 },
      { name: 'Iterations', value: iterations, displayValue: `${iterations}`, offset: iterOff, length: iterLen },
      { name: 'Salt', value: bytesToHex(salt), displayValue: `${salt.length} bytes`, offset: saltOff, length: salt.length },
      { name: 'Next Hashed Owner Name', value: bytesToHex(hash), displayValue: `${hash.length} bytes`, offset: hashOff, length: hash.length },
      { name: 'Type Bitmap', value: bytesToHex(bitmap), displayValue: `${bitmap.length} bytes`, offset: bitmapOff, length: bitmap.length },
    );
  } else if (type === 52 && rdata.remaining >= 3) { // TLSA
    const usage = rdata.readUint8();
    const selector = rdata.readUint8();
    const matching = rdata.readUint8();
    const data = rdata.readRemaining();
    fields.push(
      { name: 'Certificate Usage', value: usage, displayValue: `${usage}`, offset: base, length: 1 },
      { name: 'Selector', value: selector, displayValue: `${selector}`, offset: base + 1, length: 1 },
      { name: 'Matching Type', value: matching, displayValue: `${matching}`, offset: base + 2, length: 1 },
      { name: 'Certificate Association Data', value: bytesToHex(data), displayValue: `${data.length} bytes`, offset: base + 3, length: data.length },
    );
  } else if ((type === 64 || type === 65) && rdata.remaining >= 2) { // SVCB / HTTPS
    const priority = rdata.readUint16();
    const targetOff = pos();
    const target = readRDataName();
    fields.push(
      { name: 'SvcPriority', value: priority, displayValue: `${priority === 0 ? '0 (AliasMode)' : `${priority} (ServiceMode)`}`, offset: base, length: 2 },
      { name: 'TargetName', value: target.name, displayValue: target.name, offset: targetOff, length: target.bytes },
    );
    let guard = 0;
    while (rdata.remaining >= 4 && guard++ < 32) {
      const paramOffset = pos();
      const key = rdata.readUint16();
      const plen = rdata.readUint16();
      const val = rdata.createSubReader(plen).readRemaining();
      fields.push({
        name: `SvcParam: ${SVCB_PARAM_NAMES[key] ?? key}`,
        value: key,
        displayValue: `${SVCB_PARAM_NAMES[key] ?? `Key ${key}`} (${plen} bytes)`,
        offset: paramOffset,
        length: 4 + val.length,
      });
    }
  } else if (type === 257 && rdata.remaining >= 2) { // CAA (RFC 8659 Section 4.1)
    // RDATA layout: Flags(1) | Tag Length(1) | Tag(tagLen) | Value(remaining).
    const caaFlags = rdata.readUint8();
    const tagLen = rdata.readUint8();
    const tagRaw = rdata.createSubReader(tagLen).readRemaining();
    const tag = bytesToString(tagRaw);
    const valOff = pos();
    const valBytes = rdata.readRemaining();
    const value = bytesToString(valBytes);
    fields.push(
      { name: 'Issuer Critical Flag', value: caaFlags, displayValue: `${caaFlags}`, offset: base, length: 1 },
      // Property Tag spans the Tag Length octet + the tag bytes actually consumed
      // (a truncated tag must not report the declared tagLen past the packet end).
      { name: 'Property Tag', value: tag, displayValue: tag, offset: base + 1, length: 1 + tagRaw.length },
      { name: 'Property Value', value: value, displayValue: value, offset: valOff, length: valBytes.length },
    );
  } else if (type === 35 && rdata.remaining >= 4) { // NAPTR (RFC 2915)
    const order = rdata.readUint16();
    const pref = rdata.readUint16();
    const flagsOff = pos();
    const flagsLen = rdata.readUint8();
    const flagsStr = bytesToString(rdata.readBytes(flagsLen));
    const flagsEnd = pos();
    const serviceOff = pos();
    const serviceLen = rdata.readUint8();
    const serviceStr = bytesToString(rdata.readBytes(serviceLen));
    const serviceEnd = pos();
    const regexpOff = pos();
    const regexpLen = rdata.readUint8();
    const regexpStr = bytesToString(rdata.readBytes(regexpLen));
    const regexpEnd = pos();
    const replaceOff = pos();
    const replacement = readRDataName();
    fields.push(
      { name: 'Order', value: order, displayValue: `${order}`, offset: base, length: 2 },
      { name: 'Preference', value: pref, displayValue: `${pref}`, offset: base + 2, length: 2 },
      { name: 'NAPTR Flags', value: flagsStr, displayValue: flagsStr, offset: flagsOff, length: flagsEnd - flagsOff },
      { name: 'Service', value: serviceStr, displayValue: serviceStr, offset: serviceOff, length: serviceEnd - serviceOff },
      { name: 'Regexp', value: regexpStr, displayValue: regexpStr, offset: regexpOff, length: regexpEnd - regexpOff },
      { name: 'Replacement', value: replacement.name, displayValue: replacement.name, offset: replaceOff, length: replacement.bytes },
    );
  } else if (rdata.remaining > 0) {
    const rest = rdata.readRemaining();
    fields.push({ name: 'RDATA (raw)', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: base, length: rest.length });
  }
  return fields;
}

/** Parse one RR section of the DNS message. */
function parseRRSection(dns: PacketReader, dnsStart: number, title: string, count: number, isQuestion: boolean): ParsedField[] {
  const rrFields: ParsedField[] = [];
  for (let i = 0; i < count; i++) {
    const rrStart = dnsStart + (dns.length - dns.remaining);
    if (dns.remaining <= 0) break;
    const name = readDNSNameFromReader(dns);
    // Question RRs carry only QTYPE + QCLASS (4 bytes); answer-style RRs carry
    // TTL + RDLENGTH + RDATA (6 bytes more).
    if (dns.remaining < (isQuestion ? 4 : 10)) break;
    const type = dns.readUint16();
    const cls = dns.readUint16();
    let ttl = 0;
    let rdLength = 0;
    let actualRdLen = 0;
    let rdataFields: ParsedField[] = [];
    if (!isQuestion) {
      ttl = dns.readUint32();
      rdLength = dns.readUint16();
      // FIX: RDATA is parsed from its own bounded sub-reader, so it can NEVER
      // overrun the end of the DNS message.
      const rdataStartInDns = dns.cursor;
      const rdata = dns.createSubReader(rdLength);
      actualRdLen = rdata.length;
      const rdataEndInDns = rdataStartInDns + rdata.length;
      const rdataStart = dns.baseOffset + rdataStartInDns;
      rdataFields = parseRData(
        type,
        rdata,
        rdataStart,
        ttl,
        dns.buffer,
        dns.baseOffset,
        rdataStartInDns,
        rdataEndInDns,
      );
      if (rdata.remaining > 0) rdata.skip(rdata.remaining);
    }
    rrFields.push({
      name: `${title} #${i + 1}: ${name.name}`,
      value: name.name,
      displayValue: `${name.name}, ${typeName(type)}, ${className(cls)}${type === 41 ? `, UDP payload ${cls}` : ''}`,
      offset: rrStart,
      length: name.bytes + 4 + (isQuestion ? 0 : 6 + actualRdLen),
      children: [
        { name: 'Name', value: name.name, displayValue: name.name, offset: rrStart, length: name.bytes },
        { name: 'Type', value: type, displayValue: typeName(type), offset: rrStart + name.bytes, length: 2 },
        { name: 'Class / UDP Payload Size', value: cls, displayValue: type === 41 ? `${cls} bytes (EDNS0)` : className(cls), offset: rrStart + name.bytes + 2, length: 2 },
        ...(isQuestion ? [] : [
          { name: 'TTL', value: ttl, displayValue: `${ttl} s`, offset: rrStart + name.bytes + 4, length: 4 },
          { name: 'RDLENGTH', value: rdLength, displayValue: `${rdLength} bytes`, offset: rrStart + name.bytes + 8, length: 2 },
          ...rdataFields,
        ]),
      ],
    });
  }
  return rrFields;
}

/**
 * DNS parser (UDP 53 / TCP 53 / mDNS 5353).
 */
export function parseDNS(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  const isTcp = context.transportProto === 'tcp' || context.ipProto === 6;
  let tcpMsgLen: number | null = null;
  let dns: PacketReader;
  if (isTcp) {
    // CRITICAL FIX (RFC 1035 Section 4.2.2): TCP DNS carries a mandatory 2-byte
    // big-endian message length prefix. Compression pointers must resolve relative
    // to the START of the DNS message (i.e. excluding this prefix), which is
    // exactly what the bounded sub-reader's baseOffset guarantees.
    if (reader.remaining < 2) return null;
    tcpMsgLen = reader.fieldUint16('TCP DNS Message Length', {
      displayValue: (v) => `${v} bytes (RFC 1035 Section 4.2.2 length prefix)`,
      description: 'TCP DNS 消息长度前缀 (2 字节大端), 不计入 DNS 报文本身',
    });
    if (tcpMsgLen < 12) return null;
    dns = reader.createSubReader(Math.min(tcpMsgLen, reader.remaining));
  } else {
    dns = reader.createSubReader(reader.remaining);
  }
  if (dns.remaining < 12) return null;

  const dnsStart = dns.absoluteOffset;
  const id = dns.readUint16();
  const flagsWord = dns.readUint16();
  const qr = (flagsWord >> 15) & 0x01;
  const opcode = (flagsWord >> 11) & 0x0f;
  const aa = (flagsWord >> 10) & 0x01;
  const tc = (flagsWord >> 9) & 0x01;
  const rd = (flagsWord >> 8) & 0x01;
  const ra = (flagsWord >> 7) & 0x01;
  const ad = (flagsWord >> 5) & 0x01;
  const cd = (flagsWord >> 4) & 0x01;
  const rcode = flagsWord & 0x0f;
  const qdCount = dns.readUint16();
  const anCount = dns.readUint16();
  const nsCount = dns.readUint16();
  const arCount = dns.readUint16();

  const headerChildren: ParsedField[] = [
    { name: 'Transaction ID', value: id, displayValue: toHex(id, 4), offset: dnsStart, length: 2 },
    { name: 'Flags', value: flagsWord, displayValue: toHex(flagsWord, 4), offset: dnsStart + 2, length: 2 },
    { name: 'QR (Response)', value: qr, displayValue: qr === 1 ? '1 (Response)' : '0 (Query)', offset: dnsStart + 2, length: 2, bitOffset: 0, bitLength: 1 },
    { name: 'Opcode', value: opcode, displayValue: DNS_OPCODES[opcode] ?? `${opcode}`, offset: dnsStart + 2, length: 2, bitOffset: 1, bitLength: 4 },
    { name: 'AA (Authoritative Answer)', value: aa, displayValue: `${aa}`, offset: dnsStart + 2, length: 2, bitOffset: 5, bitLength: 1 },
    { name: 'TC (Truncated)', value: tc, displayValue: `${tc}`, offset: dnsStart + 2, length: 2, bitOffset: 6, bitLength: 1 },
    { name: 'RD (Recursion Desired)', value: rd, displayValue: `${rd}`, offset: dnsStart + 2, length: 2, bitOffset: 7, bitLength: 1 },
    { name: 'RA (Recursion Available)', value: ra, displayValue: `${ra}`, offset: dnsStart + 2, length: 2, bitOffset: 8, bitLength: 1 },
    { name: 'Z', value: (flagsWord >> 6) & 0x01, displayValue: `${(flagsWord >> 6) & 0x01}`, offset: dnsStart + 2, length: 2, bitOffset: 9, bitLength: 1 },
    { name: 'AD (Authentic Data)', value: ad, displayValue: `${ad}`, offset: dnsStart + 2, length: 2, bitOffset: 10, bitLength: 1 },
    { name: 'CD (Checking Disabled)', value: cd, displayValue: `${cd}`, offset: dnsStart + 2, length: 2, bitOffset: 11, bitLength: 1 },
    { name: 'RCODE (Response Code)', value: rcode, displayValue: DNS_RCODES[rcode] ?? `${rcode}`, offset: dnsStart + 2, length: 2, bitOffset: 12, bitLength: 4 },
    { name: 'Questions (QDCOUNT)', value: qdCount, displayValue: `${qdCount}`, offset: dnsStart + 4, length: 2 },
    { name: 'Answers (ANCOUNT)', value: anCount, displayValue: `${anCount}`, offset: dnsStart + 6, length: 2 },
    { name: 'Authoritative RRs (NSCOUNT)', value: nsCount, displayValue: `${nsCount}`, offset: dnsStart + 8, length: 2 },
    { name: 'Additional RRs (ARCOUNT)', value: arCount, displayValue: `${arCount}`, offset: dnsStart + 10, length: 2 },
  ];

  dns.addField({
    name: 'DNS Header',
    value: id,
    displayValue: `${qr === 1 ? 'Response' : 'Query'}, ${DNS_OPCODES[opcode] ?? `Opcode ${opcode}`}, RCODE ${rcode}`,
    offset: dnsStart,
    length: 12,
    children: headerChildren,
  });

  const questionFields = parseRRSection(dns, dnsStart, 'Question', qdCount, true);
  const answerFields = parseRRSection(dns, dnsStart, 'Answer', anCount, false);
  const authorityFields = parseRRSection(dns, dnsStart, 'Authority', nsCount, false);
  const additionalFields = parseRRSection(dns, dnsStart, 'Additional', arCount, false);
  if (dns.remaining > 0) dns.skip(dns.remaining);
  reader.skip(reader.remaining);

  const dnsMessageLength = dns.length;
  const warnings: string[] = [];
  if (tcpMsgLen !== null && dnsMessageLength < tcpMsgLen) {
    warnings.push(`TCP DNS message truncated: ${dnsMessageLength} of ${tcpMsgLen} bytes present`);
  }

  const section = (list: ParsedField[]): ParsedField[] => (list.length > 0
    ? [{
      name: list[0]?.name.replace(/ #1:.*/, 's') ?? 'Records',
      value: list.length,
      displayValue: `${list.length} record(s)`,
      offset: list[0]?.offset ?? 0,
      length: list.reduce((acc, f) => acc + f.length, 0),
      children: list,
    }]
    : []);

  const layerOffset = tcpMsgLen !== null ? dnsStart - 2 : dnsStart;
  const totalLayerLen = (tcpMsgLen !== null ? 2 : 0) + dnsMessageLength;
  return {
    id: `layer_dns_${layerOffset}`,
    protocol: 'DNS',
    layerCategory: 'Application',
    summary: `DNS ${qr === 1 ? 'Response' : 'Query'}, ${DNS_OPCODES[opcode] ?? `Opcode ${opcode}`}, RCODE: ${DNS_RCODES[rcode] ?? rcode}, ${qdCount} query, ${anCount} answer, ${nsCount} authority, ${arCount} additional`,
    headerLength: totalLayerLen,
    offset: layerOffset,
    length: totalLayerLen,
    fields: [...reader.fields, ...dns.fields, ...section(questionFields), ...section(answerFields), ...section(authorityFields), ...section(additionalFields)],
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_dns_message_format',
    color: '#22c55e',
    truncated: reader.truncated || dns.truncated ? true : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

// Registration.
registry.register('dns', parseDNS, ['domain name system']);
registry.registerUdpPort(53, 'dns');
registry.registerTcpPort(53, 'dns');
registry.registerUdpPort(5353, 'dns'); // mDNS
