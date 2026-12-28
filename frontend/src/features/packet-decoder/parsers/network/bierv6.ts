// frontend/src/features/packet-decoder/parsers/network/bierv6.ts
// True Huawei BIERv6 data plane (cd_feature_bierv6_1_message_format) plus
// RFC 8296 MPLS-BIER. Handles the BIER header as:
//   - a bare RFC 8296 header (nibble 0101, e.g. Decode-As / MPLS-BIER),
//   - a Huawei BIERv6 IPv6 DOH option (types 0x7A / 0x3E / 0x70),
//   - a DOH header (Next Header + Hdr Ext Len + options),
//   - an EtherType 0xAB37 frame carrying an IPv6 packet with the DOH option.
import type { ParsedField, ParsedLayer, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, toHex } from '../../engine/utils';

/** RFC 8296 Section 2.1.2 next-protocol identifiers. */
const BIER_NEXT_PROTOCOLS: Record<number, { name: string; target: string | null }> = {
  1: { name: 'MPLS (downstream-assigned label)', target: 'mpls' },
  2: { name: 'MPLS (upstream-assigned label)', target: 'mpls' },
  3: { name: 'Ethernet', target: 'ethernet' },
  4: { name: 'IPv4', target: 'ipv4' },
  5: { name: 'OAM', target: null },
  6: { name: 'IPv6', target: 'ipv6' },
};

/** BIERv6 option types (Huawei). */
const BIERV6_OPTION_TYPES = new Set<number>([0x7a, 0x3e, 0x70]);

/** BitString length: BSL n encodes 2^(n+5) bits (BSL 0 -> 32 bits). */
function bitStringBytes(bsl: number): number {
  if (bsl <= 0) return 4;
  const bits = 1 << (bsl + 5);
  return bits / 8;
}

/**
 * Maximum number of active BFR-IDs collected/expanded for very large
 * BitStrings (BSL >= 5 can carry up to 1024+ set bits). Every collected id is
 * expanded as a child; when a BitString has more set bits than this, the
 * display and description report the exact total explicitly, so truncation
 * is never silent.
 */
const MAX_BFR_IDS = 512;

/**
 * Collect the BFR-IDs whose bits are set in the BitString (bit j = BFR-ID j+1).
 * Returns both the expanded ids (capped at maxIds) and the exact total count.
 */
function activeBfrIds(bitString: Uint8Array, maxIds = MAX_BFR_IDS): { ids: number[]; total: number } {
  const ids: number[] = [];
  let total = 0;
  for (let byteIdx = 0; byteIdx < bitString.length; byteIdx++) {
    const b = (bitString[byteIdx] ?? 0) & 0xff;
    if (b === 0) continue;
    for (let bit = 0; bit < 8; bit++) {
      if ((b & (1 << (7 - bit))) !== 0) {
        total++;
        if (ids.length < maxIds) ids.push(byteIdx * 8 + bit + 1);
      }
    }
  }
  return { ids, total };
}

interface BierCoreResult {
  proto: number;
  protoName: string;
  nextTarget: string | null;
  /** Bytes of the fixed header + BitString actually consumed. */
  coreBytes: number;
}

/** Parse the fixed 12-byte BIER header + BitString inside a bounded sub-reader. */
function parseBierCore(sub: PacketReader, fields: ParsedField[]): BierCoreResult | null {
  if (sub.remaining < 12) return null;

  // Word 1: BIFT-ID (20b), TC (3b), S (1b), TTL (8b).
  const w1Off = sub.absoluteOffset;
  const word1 = sub.readUint32();
  const biftId = word1 >>> 12;
  const biftBsl = (biftId >>> 16) & 0x0f;
  const subDomain = (biftId >>> 8) & 0xff;
  const setId = biftId & 0xff;
  const tc = (word1 >>> 9) & 0x07;
  const sBit = (word1 >>> 8) & 0x01;
  const ttl = word1 & 0xff;
  fields.push({
    name: 'Word 1 (BIFT-ID / TC / S / TTL)',
    value: word1,
    displayValue: `BIFT-ID: ${biftId}, TC: ${tc}, S: ${sBit}, TTL: ${ttl}`,
    offset: w1Off,
    length: 4,
    children: [
      {
        name: 'BIFT-ID',
        value: biftId,
        displayValue: `${biftId} (${toHex(biftId, 5)}): BSL=${biftBsl}, Sub-Domain=${subDomain}, Set ID=${setId}`,
        offset: w1Off,
        length: 4,
        bitOffset: 0,
        bitLength: 20,
        children: [
          { name: 'BSL', value: biftBsl, displayValue: `${biftBsl}`, offset: w1Off, length: 4, bitOffset: 0, bitLength: 4 },
          { name: 'Sub-Domain', value: subDomain, displayValue: `${subDomain}`, offset: w1Off, length: 4, bitOffset: 4, bitLength: 8 },
          { name: 'Set ID', value: setId, displayValue: `${setId}`, offset: w1Off, length: 4, bitOffset: 12, bitLength: 8 },
        ],
      },
      { name: 'Traffic Class (TC)', value: tc, displayValue: `${tc}`, offset: w1Off, length: 4, bitOffset: 20, bitLength: 3 },
      { name: 'S bit', value: sBit, displayValue: `${sBit}`, offset: w1Off, length: 4, bitOffset: 23, bitLength: 1 },
      { name: 'TTL', value: ttl, displayValue: `${ttl}`, offset: w1Off, length: 4, bitOffset: 24, bitLength: 8 },
    ],
  });

  // Word 2: Nibble (4b), Ver (4b), BSL (4b), Entropy (20b).
  const w2Off = sub.absoluteOffset;
  const word2 = sub.readUint32();
  const nibble = word2 >>> 28;
  const ver = (word2 >>> 24) & 0x0f;
  const bsl = (word2 >>> 20) & 0x0f;
  const entropy = word2 & 0xfffff;
  const bits = bsl <= 0 ? 32 : 1 << (bsl + 5);
  fields.push({
    name: 'Word 2 (Nibble / Ver / BSL / Entropy)',
    value: word2,
    displayValue: `Nibble: ${toHex(nibble, 1)} (Huawei BIERv6 doc: fixed 0 / reserved; RFC 8296 BIER nibble=5), Ver: ${ver}, BSL: ${bits} bits (BSL=${bsl}), Entropy: ${toHex(entropy, 5)}`,
    offset: w2Off,
    length: 4,
    children: [
      { name: 'Nibble', value: nibble, displayValue: `${toHex(nibble, 1)} (Huawei BIERv6: fixed 0 / reserved; RFC 8296 BIER nibble = 5 / 0101)`, description: 'Huawei BIERv6 文档封装时固定填 0/接收忽略; RFC 8296 MPLS-BIER 使用 Nibble=0101(5)', offset: w2Off, length: 4, bitOffset: 0, bitLength: 4 },
      { name: 'Version', value: ver, displayValue: `${ver}`, offset: w2Off, length: 4, bitOffset: 4, bitLength: 4 },
      { name: 'BitString Length (BSL)', value: bsl, displayValue: `${bits} bits (BSL=${bsl})`, offset: w2Off, length: 4, bitOffset: 8, bitLength: 4 },
      ...(bsl === 0 || bsl === 4 || bsl === 5
        ? [{ name: 'BSL Reserved Hint', value: bsl, displayValue: `BSL=${bsl} is reserved/unsupported by the Huawei BIERv6 document (supported: 1=64, 2=128, 3=256 bits)`, offset: w2Off, length: 4, bitOffset: 8, bitLength: 4, tags: ['Warning'] }]
        : []),
      { name: 'Entropy', value: entropy, displayValue: `${toHex(entropy, 5)} (${entropy})`, offset: w2Off, length: 4, bitOffset: 12, bitLength: 20 },
    ],
  });

  // Word 3: OAM (2b), Rsv (2b), DSCP (6b), Proto (6b), BFIR-ID (16b).
  const w3Off = sub.absoluteOffset;
  const word3 = sub.readUint32();
  const oam = word3 >>> 30;
  const rsv = (word3 >>> 28) & 0x03;
  const dscp = (word3 >>> 22) & 0x3f;
  const proto = (word3 >>> 16) & 0x3f;
  const bfirId = word3 & 0xffff;
  const protoInfo = BIER_NEXT_PROTOCOLS[proto];
  const protoName = protoInfo ? protoInfo.name : `Unknown Proto ${proto}`;
  fields.push({
    name: 'Word 3 (OAM / DSCP / Proto / BFIR-ID)',
    value: word3,
    displayValue: `OAM: ${oam}, DSCP: ${dscp}, Proto: ${protoName}, BFIR-ID: ${bfirId}`,
    offset: w3Off,
    length: 4,
    children: [
      { name: 'OAM', value: oam, displayValue: `${oam}`, offset: w3Off, length: 4, bitOffset: 0, bitLength: 2 },
      { name: 'Reserved', value: rsv, displayValue: `${rsv}`, offset: w3Off, length: 4, bitOffset: 2, bitLength: 2 },
      { name: 'DSCP', value: dscp, displayValue: `${dscp}`, offset: w3Off, length: 4, bitOffset: 4, bitLength: 6 },
      { name: 'Next Protocol', value: proto, displayValue: `${protoName} (${proto})`, offset: w3Off, length: 4, bitOffset: 10, bitLength: 6 },
      { name: 'BFIR-ID', value: bfirId, displayValue: `${bfirId} (${toHex(bfirId, 4)})`, offset: w3Off, length: 4, bitOffset: 16, bitLength: 16 },
    ],
  });

  // BitString: exact bytes = 2^(bsl+5) bits / 8 (never bsl * 64).
  const bsLen = Math.min(bitStringBytes(bsl), sub.remaining);
  const bsOff = sub.absoluteOffset;
  const bitString = sub.readBytes(bsLen);
  const active = activeBfrIds(bitString);
  const ids = active.ids;
  const truncatedIds = active.total > ids.length;
  const idsText = ids.length > 0
    ? `, BFR-IDs: [${ids.join(', ')}]${truncatedIds ? ` ... (+${active.total - ids.length} more, total ${active.total})` : ''}`
    : '';
  fields.push({
    name: 'BitString',
    value: bytesToHex(bitString),
    displayValue: `${bsLen * 8} bits: ${bytesToHex(bitString)}${idsText}`,
    description:
      'BitString bits identify the set of destination BFR-IDs (bit j = BFR-ID j+1)' +
      (truncatedIds ? `; ${active.total} active BFR-IDs total, first ${ids.length} expanded` : ''),
    offset: bsOff,
    length: bsLen,
    // Expand every active BFR-ID (not just a prefix): the display above lists
    // the ids in full, capped only at MAX_BFR_IDS with an explicit total.
    children: ids.map((id) => ({
      name: `BFR-ID ${id}`,
      value: id,
      displayValue: `${id}`,
      offset: bsOff + Math.floor((id - 1) / 8),
      length: 1,
      bitOffset: (id - 1) % 8,
      bitLength: 1,
    })),
  });

  return { proto, protoName, nextTarget: protoInfo ? protoInfo.target : null, coreBytes: 12 + bsLen };
}

/** Next-header dispatch for a DOH-wrapped BIERv6 payload. */
function resolveDohNext(nextHeader: number): ProtocolRef | string | null {
  if (nextHeader === 59) return null;
  if (nextHeader === 143) return 'ethernet';
  if (nextHeader === 4) return 'ipv4';
  if (nextHeader === 41) return 'ipv6';
  if (nextHeader === 17) return 'udp';
  if (nextHeader === 6) return 'tcp';
  return { ns: 'ipproto', value: nextHeader };
}

/** Parse the BIERv6 option inside a DOH/HBH options area (after Type + Length). */
function parseOptionCore(sub: PacketReader, fields: ParsedField[]): BierCoreResult | null {
  return parseBierCore(sub, fields);
}

/** Generic DOH/HBH options walker: returns the BIERv6 core result when found. */
function parseDohOptions(options: PacketReader, fields: ParsedField[]): { core: BierCoreResult | null; consumed: number } {
  let core: BierCoreResult | null = null;
  while (options.remaining >= 2) {
    const optStart = options.absoluteOffset;
    const optType = options.readUint8();
    if (optType === 0x00) {
      fields.push({ name: 'Pad1 Option', value: 0, displayValue: 'Pad1 (0x00)', offset: optStart, length: 1 });
      continue;
    }
    const optLen = options.readUint8();
    if (optLen > options.remaining) {
      options.seek(options.length);
      break;
    }
    if (BIERV6_OPTION_TYPES.has(optType)) {
      const coreStart = optStart + 2;
      const coreSub = options.createSubReader(optLen);
      core = parseOptionCore(coreSub, fields);
      fields.push({
        name: 'BIERv6 Option',
        value: optType,
        displayValue: `BIERv6 option (${toHex(optType, 2)}), ${optLen + 2} bytes`,
        offset: coreStart - 2,
        length: optLen + 2,
      });
    } else {
      const data = options.createSubReader(optLen).readRemaining();
      const isPadN = optType === 0x01;
      fields.push({
        name: isPadN ? `PadN Option (${optLen} bytes)` : `Option ${toHex(optType, 2)}`,
        value: bytesToHex(data),
        displayValue: isPadN ? `PadN (0x01), ${optLen} pad byte(s)` : `Type ${toHex(optType, 2)}, Length ${optLen}`,
        offset: optStart,
        length: optLen + 2,
      });
    }
  }
  return { core, consumed: options.length };
}

/**
 * Locate the first BIERv6 option (0x7A / 0x3E / 0x70) inside a DOH options
 * area, skipping leading Pad1 / PadN and any other options. Bounds are
 * clamped to [start, end) so a malformed option never escapes the area.
 */
function findBierOptionOffset(bytes: Uint8Array, start: number, end: number): number | null {
  let pos = start;
  while (pos < end) {
    const optType = bytes[pos] ?? 0;
    if (optType === 0x00) {
      pos += 1; // Pad1
      continue;
    }
    if (pos + 1 >= end) return null;
    const optLen = bytes[pos + 1] ?? 0;
    if (BIERV6_OPTION_TYPES.has(optType)) return pos;
    pos += 2 + optLen;
  }
  return null;
}

export function parseBIERv6(reader: PacketReader): ParsedLayer | null {
  const len = reader.remaining;
  if (len < 12) return null;
  const startOffset = reader.absoluteOffset;
  const fields = reader.fields;

  const b0 = reader.peekUint8(0);
  const b1 = reader.peekUint8(1);

  let core: BierCoreResult | null;
  let headerLength: number;
  let nextRef: ProtocolRef | string | null;
  let summaryPrefix: string;

  if ((b0 >> 4) === 6) {
    // Mode 4: EtherType 0xAB37 frame (or bare IPv6 packet) carrying a DOH
    // header with the BIERv6 option. The IPv6 base header's Next Header byte
    // (byte 6) MUST be 60 (Destination Options); the DOH itself starts at
    // byte 40 and its own Next Header byte may be any upper-layer protocol
    // (e.g. 41 IPv6 / 59 No Next Header).
    if (len < 42) return null;
    const ipv6NextHeader = reader.peekUint8(6);
    if (ipv6NextHeader !== 60) return null;
    const dohOffset = startOffset + 40;
    const nextHeader = reader.peekUint8(40);
    const hdrExtLen = reader.peekUint8(41);
    const optionsLen = (hdrExtLen + 1) * 8 - 2;
    if (optionsLen < 0 || 42 + optionsLen > len) return null;
    fields.push({ name: 'IPv6 Payload (BIERv6 EtherType 0xAB37)', value: len, displayValue: `${len} bytes IPv6 packet`, offset: startOffset, length: len });
    fields.push({ name: 'DOH Next Header', value: nextHeader, displayValue: `${nextHeader} (protocol after DOH)`, offset: dohOffset, length: 1 });
    fields.push({ name: 'DOH Hdr Ext Len', value: hdrExtLen, displayValue: `${hdrExtLen} (${(hdrExtLen + 1) * 8} bytes)`, offset: dohOffset + 1, length: 1 });
    const optionsRegion = reader.peekBytes(optionsLen, 42);
    const options = new PacketReader(optionsRegion, startOffset + 42);
    const result = parseDohOptions(options, fields);
    core = result.core;
    headerLength = 42 + optionsLen;
    // Advance past the IPv6 base header + complete DOH options area so the
    // payload (if any) starts right after it and the whole packet is never
    // duplicated as payload.
    reader.seek(Math.min(headerLength, len));
    summaryPrefix = 'BIERv6 (EtherType 0xAB37 / IPv6 DOH option)';
    // Dispatch the payload after the DOH through the DOH Next Header
    // (typical: 4 IPv4 / 41 IPv6 / 143 Ethernet).
    nextRef = resolveDohNext(nextHeader);
  } else if (BIERV6_OPTION_TYPES.has(b0)) {
    // Mode 3: single DOH option at the cursor (BIERv6 option without the DOH header).
    const optType = reader.readUint8();
    const optLen = reader.readUint8();
    if (optLen < 12 || optLen > reader.remaining) return null;
    const coreSub = reader.createSubReader(optLen);
    core = parseOptionCore(coreSub, fields);
    fields.push({
      name: 'BIERv6 Option',
      value: optType,
      displayValue: `BIERv6 option (${toHex(optType, 2)}), ${optLen + 2} bytes`,
      offset: startOffset,
      length: optLen + 2,
    });
    headerLength = optLen + 2;
    summaryPrefix = 'BIERv6 (DOH option)';
    nextRef = core ? core.nextTarget : null;
  } else {
    // Mode 1: DOH header (Next Header + Hdr Ext Len + options) whose options
    // area contains the BIERv6 option. Leading Pad1/PadN/other options before
    // 0x7A / 0x3E / 0x70 are tolerated by scanning the bounded options area.
    const optionsLen = (b1 + 1) * 8 - 2;
    const hasMode1Doh =
      optionsLen >= 0 &&
      2 + optionsLen <= len &&
      findBierOptionOffset(reader.peekBytes(2 + optionsLen), 2, 2 + optionsLen) !== null;
    if (hasMode1Doh) {
      const nhOff = reader.absoluteOffset;
      const nextHeader = reader.readUint8();
      const hdrExtLenOff = reader.absoluteOffset;
      const hdrExtLen = reader.readUint8();
      const options = reader.createSubReader(Math.max(0, optionsLen));
      fields.push({ name: 'Next Header', value: nextHeader, displayValue: `${nextHeader}`, offset: nhOff, length: 1 });
      fields.push({ name: 'Hdr Ext Len', value: hdrExtLen, displayValue: `${hdrExtLen} (${(hdrExtLen + 1) * 8} bytes)`, offset: hdrExtLenOff, length: 1 });
      const result = parseDohOptions(options, fields);
      core = result.core;
      headerLength = 2 + result.consumed;
      summaryPrefix = 'BIERv6 (IPv6 DOH option)';
      // Mode 1: the DOH Next Header is authoritative. Word3.Proto is fixed to
      // 0 in the Huawei BIERv6 document and must not override it.
      nextRef = resolveDohNext(nextHeader);
    } else {
      // Mode 2: bare RFC 8296 / MPLS-BIER header (nibble 0101 at byte 4) or
      // Huawei BIERv6 documentation layout (nibble 0000). Keep the bare-header
      // validation tight so non-BIER packets are not misclassified.
      const b4 = reader.peekUint8(4);
      const nibble = b4 >>> 4;
      const ver = b4 & 0x0f;
      const bslField = (reader.peekUint8(5) >>> 4) & 0x0f;
      const word3 = reader.peekUint32(8);
      const reservedBits = (word3 >>> 28) & 0x03;
      const bitStringLen = bslField <= 5 ? bitStringBytes(bslField) : 0;
      const expectedCoreLen = 12 + bitStringLen;
      const validBareHeader =
        (nibble === 5 || nibble === 0) &&
        ver === 0 &&
        bslField <= 5 &&
        reservedBits === 0 &&
        len >= expectedCoreLen;
      if (!validBareHeader) return null;
      // Parsed directly on the reader: bytes after the BitString become the
      // encapsulated payload dispatched through the Proto field.
      core = parseBierCore(reader, fields);
      headerLength = core ? core.coreBytes : reader.cursor;
      summaryPrefix = nibble === 0 ? 'BIER (Huawei BIERv6 nibble 0)' : 'BIER (RFC 8296 MPLS-BIER)';
      nextRef = core ? core.nextTarget : null;
    }
  }

  if (!core) return null;

  const payload = reader.readRemaining();
  const payloadOffset = payload.length > 0 ? reader.absoluteOffset - payload.length : undefined;

  return {
    id: `layer_bierv6_${startOffset}`,
    protocol: 'BIERv6',
    layerCategory: 'Network',
    summary: `${summaryPrefix}, BIFT-ID / BFIR-ID in fields, Proto: ${core.protoName}`,
    headerLength,
    offset: startOffset,
    length: headerLength + payload.length,
    fields: reader.fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset,
    nextProtocol: nextRef,
    docKey: 'cd_feature_bierv6_1_message_format',
    color: '#059669',
  };
}

// Registration.
registry.register('bierv6', parseBIERv6, ['bier']);
registry.registerEtherType(0xab37, 'bierv6'); // BIERv6 Ethernet (Huawei)
