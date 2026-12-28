// Packet Decoder - OSPFv3 parser (network/ospfv3.ts).
// Huawei《报文详细介绍》alignment: OSPFv3 报文格式, full LSA body decoding
// (RFC 5340) + RFC 7166 Authentication Trailer + RFC 8362 Extended LSAs.

import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, calculateIPv6PseudoChecksum, toHex } from '../../engine/utils';

const OSPFV3_MESSAGE_TYPES: Record<number, string> = {
  1: 'Hello Packet',
  2: 'Database Description (DD)',
  3: 'Link State Request (LSR)',
  4: 'Link State Update (LSU)',
  5: 'Link State Acknowledgment (LSAck)',
};

export const OSPFV3_LSA_TYPES: Record<number, string> = {
  0x2001: 'Router-LSA (0x2001)',
  0x2002: 'Network-LSA (0x2002)',
  0x2003: 'Inter-Area-Prefix-LSA (0x2003)',
  0x2004: 'Inter-Area-Router-LSA (0x2004)',
  0x2007: 'NSSA-LSA (0x2007)',
  0x4005: 'AS-External-LSA (0x4005)',
  0x0008: 'Link-LSA (0x0008)',
  0x2009: 'Intra-Area-Prefix-LSA (0x2009)',
  0xa021: 'E-Router-LSA (0xA021, RFC 8362)',
  0xa022: 'E-Network-LSA (0xA022, RFC 8362)',
  0xa023: 'E-Inter-Area-Prefix-LSA (0xA023, RFC 8362)',
  0xa024: 'E-Inter-Area-Router-LSA (0xA024, RFC 8362)',
  0xa027: 'E-NSSA-LSA (E-Type-7, 0xA027, RFC 8362)',
  0xc025: 'E-AS-External-LSA (0xC025, RFC 8362)',
  0x8028: 'E-Link-LSA (0x8028, RFC 8362)',
  0xa029: 'E-Intra-Area-Prefix-LSA (0xA029, RFC 8362)',
};

const EXTENDED_V3_LSA_TYPES = new Set<number>([0xa021, 0xa022, 0xa023, 0xa024, 0xc025, 0xa027, 0x8028, 0xa029]);

const EXTENDED_V3_TLV_NAMES: Record<number, string> = {
  1: 'Router-Link TLV',
  2: 'Attached-Routers TLV',
  3: 'Inter-Area-Prefix TLV',
  4: 'Inter-Area-Router TLV',
  5: 'External-Prefix TLV',
  6: 'Intra-Area-Prefix TLV',
  7: 'IPv6 Link-Local Address TLV',
  8: 'IPv4 Link-Local Address TLV',
};

const EXTENDED_V3_SUBTLV_NAMES: Record<number, string> = {
  1: 'IPv6 Forwarding Address Sub-TLV',
  2: 'IPv4 Forwarding Address Sub-TLV',
  3: 'Route Tag Sub-TLV',
};

/** OSPFv3 Options bit masks (RFC 5340 / RFC 7166, 24-bit field). */
const OSPFV3_OPTION_BITS: { mask: number; name: string }[] = [
  { mask: 0x400, name: 'AT' },
  { mask: 0x200, name: 'L' },
  { mask: 0x100, name: 'AF' },
  { mask: 0x20, name: 'DC' },
  { mask: 0x10, name: 'R' },
  { mask: 0x08, name: 'N' },
  { mask: 0x04, name: 'MC' },
  { mask: 0x02, name: 'E' },
  { mask: 0x01, name: 'V6' },
];

function formatOptions24(value: number): string {
  const set = OSPFV3_OPTION_BITS.filter((b) => (value & b.mask) !== 0).map((b) => b.name);
  return `${toHex(value, 6)}${set.length > 0 ? ` (|${set.join('|')}|)` : ''}`;
}

function addField(
  list: ParsedField[],
  name: string,
  value: unknown,
  displayValue: string,
  offset: number,
  length: number,
  children?: ParsedField[],
): ParsedField {
  const field: ParsedField = { name, value, displayValue, offset, length };
  if (children && children.length > 0) field.children = children;
  list.push(field);
  return field;
}

/** LS Type (2B): U bit (0x8000), S2 (0x4000), S1 (0x2000), function code (0x1FFF). */
function formatLsType(lsType: number): { display: string; u: number; s2: number; s1: number; func: number } {
  const u = (lsType >>> 15) & 1;
  const s2 = (lsType >>> 14) & 1;
  const s1 = (lsType >>> 13) & 1;
  const func = lsType & 0x1fff;
  const scope = s2 === 1 ? 'AS scope' : s1 === 1 ? 'Area scope' : 'Link-local scope';
  const name = OSPFV3_LSA_TYPES[lsType];
  const display = name ?? `Type ${toHex(lsType, 4)} (func ${func}, ${scope}${u === 1 ? ', U-bit set (flood unknown)' : ''})`;
  return { display, u, s2, s1, func };
}

/** RFC 7166 §2.3 Authentication Trailer: Auth Type(2) + Auth Data Len(2) + Reserved(2) + SA ID(2) + Seq(8) + digest. */
function parseAuthTrailer(reader: PacketReader, list: ParsedField[]): void {
  if (reader.remaining < 16) return;
  const tOff = reader.absoluteOffset;
  const authType = reader.readUint16();
  const authDataLen = reader.readUint16();
  const reserved = reader.readUint16();
  const saId = reader.readUint16();
  const seq = reader.readUint64();
  const declaredDigest = authDataLen > 16 ? authDataLen - 16 : 0;
  const digestLen = declaredDigest > 0 ? Math.min(declaredDigest, reader.remaining) : reader.remaining;
  const digest = reader.readBytes(digestLen);
  let extraLen = 0;
  let extraHex = '';
  if (reader.remaining > 0) {
    const extra = reader.readRemaining();
    extraLen = extra.length;
    extraHex = bytesToHex(extra);
  }
  const children: ParsedField[] = [
    { name: 'Authentication Type', value: authType, displayValue: `${authType}`, offset: tOff, length: 2 },
    { name: 'Auth Data Len', value: authDataLen, displayValue: `${authDataLen} bytes`, offset: tOff + 2, length: 2 },
    { name: 'Reserved', value: reserved, displayValue: toHex(reserved, 4), offset: tOff + 4, length: 2 },
    { name: 'SA ID', value: saId, displayValue: `${saId} (${toHex(saId, 4)})`, offset: tOff + 6, length: 2 },
    { name: 'Authentication Sequence Number', value: seq, displayValue: seq.toString(16), offset: tOff + 8, length: 8 },
  ];
  if (digest.length > 0) {
    children.push({ name: 'Authentication Data (HMAC)', value: bytesToHex(digest), displayValue: bytesToHex(digest), offset: tOff + 16, length: digest.length });
  }
  if (extraLen > 0) {
    children.push({ name: 'Trailing Data', value: extraHex, displayValue: extraHex, offset: tOff + 16 + digest.length, length: extraLen });
  }
  addField(
    list,
    'Authentication Trailer (RFC 7166)',
    `Type ${authType}, SA ID ${saId}`,
    `AT Trailer: Type ${authType}, SA ID ${saId}, Seq ${seq.toString(16)}`,
    tOff,
    16 + digest.length + extraLen,
    children,
  );
}

/**
 * RFC 7166 §2 & §4.1 / RFC 5613: after the packet-length-bounded body,
 * optionally parse an LLS data block (L-bit, Hello/DD only) and an
 * Authentication Trailer.
 * - Hello (1) / DD (2) carry a packet-level Options field: strictly require
 *   L-bit (0x200) for LLS and AT-bit (0x400) for the Authentication Trailer.
 * - LSR (3) / LSU (4) / LSAck (5) have no packet-level Options field and
 *   never carry LLS (RFC 5613 §2.1): accept a structurally valid RFC 7166 §2.3
 *   Authentication Trailer (AuthType 1, AuthDataLen in [16, remaining],
 *   Reserved == 0) when trailing bytes are present.
 */
function parseV3OptionalTrailer(reader: PacketReader, list: ParsedField[], options: number, msgType: number): void {
  const hasPacketOptions = msgType === 1 || msgType === 2;
  const llsBit = hasPacketOptions && (options & 0x200) !== 0;
  let atActive = hasPacketOptions && (options & 0x400) !== 0;
  if (llsBit && reader.remaining >= 4) {
    const llsStart = reader.absoluteOffset;
    const llsLength = reader.readUint16();
    const llsChecksum = reader.readUint16();
    const dataLen = Math.max(0, Math.min(llsLength - 4, reader.remaining));
    const data = reader.readBytes(dataLen);
    const children: ParsedField[] = [
      { name: 'LLS Data Block Length', value: llsLength, displayValue: `${llsLength} bytes`, offset: llsStart, length: 2 },
      { name: 'LLS Checksum', value: llsChecksum, displayValue: toHex(llsChecksum, 4), offset: llsStart + 2, length: 2 },
    ];
    if (data.length > 0) {
      children.push({ name: 'LLS Data', value: bytesToHex(data), displayValue: bytesToHex(data), offset: llsStart + 4, length: data.length });
    }
    addField(list, 'LLS Data Block', data.length, `LLS Data Block: ${llsLength} bytes`, llsStart, 4 + data.length, children);
  }
  if (!hasPacketOptions && reader.remaining >= 16) {
    const authType = reader.peekUint16(0);
    const authDataLen = reader.peekUint16(2);
    const reserved = reader.peekUint16(4);
    if (authType === 1 && authDataLen >= 16 && authDataLen <= reader.remaining && reserved === 0) {
      atActive = true;
    }
  }
  if (atActive) {
    parseAuthTrailer(reader, list);
  }
  if (reader.remaining > 0) {
    const rawOff = reader.absoluteOffset;
    const raw = reader.readRemaining();
    addField(
      list,
      'Optional Trailing Data (LLS/raw)',
      bytesToHex(raw),
      `${raw.length} trailing byte(s)${atActive ? '' : ' (AT-bit not set)'}`,
      rawOff,
      raw.length,
    );
  }
}

/** Verify the OSPFv3 IPv6 pseudo-header checksum (RFC 5340 §A.3.1). */
function verifyOspfV3Checksum(
  reader: PacketReader,
  startCursor: number,
  packetLength: number,
  stored: number,
  context: ParseContext,
): 'valid' | 'invalid' | 'unchecked' {
  if (stored === 0) return 'unchecked';
  if (context.ipVersion !== 6 || context.srcIpBytes?.length !== 16 || context.dstIpBytes?.length !== 16) {
    return 'unchecked';
  }
  const end = Math.min(startCursor + packetLength, reader.buffer.length);
  if (end - startCursor < 16) return 'unchecked';
  const bytes = reader.buffer.slice(startCursor, end);
  bytes[12] = 0;
  bytes[13] = 0;
  return calculateIPv6PseudoChecksum(context.srcIpBytes, context.dstIpBytes, 89, bytes) === stored ? 'valid' : 'invalid';
}

function forEachTlv(sub: PacketReader, cb: (tlvType: number, tlvStart: number, vSub: PacketReader) => void): void {
  while (sub.remaining >= 4) {
    const tlvStart = sub.absoluteOffset;
    const tlvType = sub.readUint16();
    const tlvLen = sub.readUint16();
    const vSub = sub.createSubReader(tlvLen);
    cb(tlvType, tlvStart, vSub);
    const pad = (4 - (tlvLen % 4)) % 4;
    if (pad > 0 && sub.remaining > 0) sub.skip(Math.min(pad, sub.remaining));
  }
}

/** PrefixOptions (RFC 5340 §A.4.1): N(0x20) / DN(0x10) / P(0x08) / MC(0x04) / LA(0x02) / NU(0x01). */
function formatPrefixOptions(opts: number): string {
  return `${toHex(opts, 2)} (P:${(opts >>> 3) & 1}, MC:${(opts >>> 2) & 1}, LA:${(opts >>> 1) & 1}, NU:${opts & 1}, DN:${(opts >>> 4) & 1}, N:${(opts >>> 5) & 1})`;
}

/**
 * OSPFv3 IPv6 Prefix encoding (RFC 5340 §A.4.1):
 *   PrefixLength (1B) + PrefixOptions (1B) + Reserved/Metric/RefLsType (2B) +
 *   Address Prefix (padded to 32-bit word boundary: ceil(pLen/32) * 4 bytes).
 */
function parseV3PrefixEntry(
  sub: PacketReader,
  list: ParsedField[],
  name: string,
  thirdLabel: 'Reserved' | 'Metric' | 'Referenced LS Type',
): { prefix: string; thirdVal: number } | null {
  if (sub.remaining < 4) return null;
  const off = sub.absoluteOffset;
  const pLen = sub.readUint8();
  const opts = sub.readUint8();
  const thirdVal = sub.readUint16();
  const paddedByteLen = Math.ceil(pLen / 32) * 4;
  if (sub.remaining < paddedByteLen) return null;
  const bytes = sub.readBytes(paddedByteLen);
  const padded = new Uint8Array(16);
  padded.set(bytes.subarray(0, Math.min(16, bytes.length)));
  const prefix = `${bytesToIPv6(padded)}/${pLen}`;
  const children: ParsedField[] = [
    { name: 'Prefix Length', value: pLen, displayValue: `${pLen} bits`, offset: off, length: 1 },
    {
      name: 'Prefix Options',
      value: opts,
      displayValue: formatPrefixOptions(opts),
      offset: off + 1,
      length: 1,
    },
    {
      name: thirdLabel,
      value: thirdVal,
      displayValue: thirdLabel === 'Metric' ? `${thirdVal}` : toHex(thirdVal, 4),
      offset: off + 2,
      length: 2,
    },
  ];
  if (paddedByteLen > 0) {
    children.push({ name: 'Address Prefix', value: prefix, displayValue: prefix, offset: off + 4, length: paddedByteLen });
  }
  addField(list, name, prefix, prefix, off, 4 + paddedByteLen, children);
  return { prefix, thirdVal };
}

interface V3DecodeState { options: number }

/** OSPFv3 LSA body decoding (RFC 5340) for the LSU message. */
function decodeV3LsaBody(lsType: number, body: PacketReader, children: ParsedField[], state: V3DecodeState): void {
  switch (lsType) {
    case 0x2001: { // Router-LSA (RFC 5340 §A.4.3): Flags (1B) + Options (3B) + 16B interface descriptors.
      if (body.remaining < 4) break;
      const flagOff = body.absoluteOffset;
      const flags = body.readUint8();
      const optOff = body.absoluteOffset;
      const options = body.readUint24();
      state.options |= options;
      addField(children, 'Flags', flags, `${toHex(flags, 2)} (W:${(flags >>> 3) & 1}, V:${(flags >>> 2) & 1}, E:${(flags >>> 1) & 1}, B:${flags & 1})`, flagOff, 1);
      addField(children, 'Options', options, formatOptions24(options), optOff, 3);
      let i = 0;
      while (body.remaining >= 16) {
        const dOff = body.absoluteOffset;
        const dType = body.readUint8();
        body.readUint8(); // reserved
        const metric = body.readUint16();
        const ifId = body.readUint32();
        const nbrIfId = body.readUint32();
        const nbrRtrId = bytesToIPv4(body.readBytes(4));
        const dName = dType === 1 ? 'P2P' : dType === 2 ? 'Transit' : dType === 4 ? 'Virtual' : `Type ${dType}`;
        addField(
          children,
          `Interface[${i}]`,
          ifId,
          `${dName}: Metric ${metric}, IF ID ${ifId}, Nbr IF ${nbrIfId}, Nbr Router ${nbrRtrId}`,
          dOff,
          16,
          [
            { name: 'Interface Type', value: dType, displayValue: `${dName} (${dType})`, offset: dOff, length: 1 },
            { name: 'Metric', value: metric, displayValue: `${metric}`, offset: dOff + 2, length: 2 },
            { name: 'Interface ID', value: ifId, displayValue: `${ifId} (${toHex(ifId, 8)})`, offset: dOff + 4, length: 4 },
            { name: 'Neighbor Interface ID', value: nbrIfId, displayValue: `${nbrIfId} (${toHex(nbrIfId, 8)})`, offset: dOff + 8, length: 4 },
            { name: 'Neighbor Router ID', value: nbrRtrId, displayValue: nbrRtrId, offset: dOff + 12, length: 4 },
          ],
        );
        i++;
      }
      break;
    }
    case 0x2002: { // Network-LSA (RFC 5340 §A.4.4): Reserved (1B) + Options (3B) + attached routers.
      if (body.remaining < 4) break;
      body.readUint8(); // reserved
      const optOff = body.absoluteOffset;
      const options = body.readUint24();
      state.options |= options;
      addField(children, 'Options', options, formatOptions24(options), optOff, 3);
      const routers: ParsedField[] = [];
      while (body.remaining >= 4) {
        const off = body.absoluteOffset;
        const r = bytesToIPv4(body.readBytes(4));
        addField(routers, `Attached Router[${routers.length}]`, r, r, off, 4);
      }
      const firstRouter = routers[0];
      if (firstRouter) {
        addField(children, 'Attached Routers', `${routers.length} routers`, `${routers.length} routers`, firstRouter.offset, routers.length * 4, routers);
      }
      break;
    }
    case 0x2003: { // Inter-Area-Prefix-LSA (RFC 5340 §A.4.5): Reserved (1B) + Metric (3B) + Prefix.
      if (body.remaining < 4) break;
      body.readUint8(); // reserved
      const mOff = body.absoluteOffset;
      const metric = body.readUint24();
      addField(children, 'Metric', metric, `${metric}`, mOff, 3);
      parseV3PrefixEntry(body, children, 'Prefix', 'Reserved');
      break;
    }
    case 0x2004: { // Inter-Area-Router-LSA (RFC 5340 §A.4.6): Rsv(1B) + Options(3B) + Rsv(1B) + Metric(3B) + Dest Router ID(4B).
      if (body.remaining < 12) break;
      body.readUint8(); // reserved
      const optOff = body.absoluteOffset;
      const options = body.readUint24();
      state.options |= options;
      body.readUint8(); // reserved
      const mOff = body.absoluteOffset;
      const metric = body.readUint24();
      const dOff = body.absoluteOffset;
      const destId = bytesToIPv4(body.readBytes(4));
      addField(children, 'Options', options, formatOptions24(options), optOff, 3);
      addField(children, 'Metric', metric, `${metric}`, mOff, 3);
      addField(children, 'Destination Router ID', destId, destId, dOff, 4);
      break;
    }
    case 0x4005:
    case 0x2007: { // AS-External-LSA / NSSA-LSA (RFC 5340 §A.4.7).
      if (body.remaining < 4) break;
      const fOff = body.absoluteOffset;
      const flagsByte = body.readUint8();
      const eBit = (flagsByte >>> 2) & 1;
      const fBit = (flagsByte >>> 1) & 1;
      const tBit = flagsByte & 1;
      const metric = body.readUint24();
      addField(children, 'E/F/T Flags', flagsByte, `${toHex(flagsByte, 2)} (E:${eBit}, F:${fBit}, T:${tBit})`, fOff, 1);
      addField(children, 'Metric', metric, `${metric}`, fOff + 1, 3);
      const p = parseV3PrefixEntry(body, children, 'Prefix', 'Referenced LS Type');
      if (p) {
        if (fBit === 1 && body.remaining >= 16) {
          const off = body.absoluteOffset;
          const fa = bytesToIPv6(body.readBytes(16));
          addField(children, 'Forwarding Address', fa, fa, off, 16);
        }
        if (tBit === 1 && body.remaining >= 4) {
          const off = body.absoluteOffset;
          const tag = body.readUint32();
          addField(children, 'External Route Tag', tag, `${tag} (${toHex(tag, 8)})`, off, 4);
        }
        if (p.thirdVal !== 0 && body.remaining >= 4) {
          const off = body.absoluteOffset;
          const refLsId = bytesToIPv4(body.readBytes(4));
          addField(children, 'Referenced Link State ID', refLsId, refLsId, off, 4);
        }
      }
      break;
    }
    case 0x0008: { // Link-LSA (RFC 5340 §A.4.9): Rtr Priority (1B) + Options (3B) + Link-Local (16B) + # Prefixes (4B).
      if (body.remaining < 24) break;
      const pOff = body.absoluteOffset;
      const priority = body.readUint8();
      const optOff = body.absoluteOffset;
      const options = body.readUint24();
      state.options |= options;
      const llOff = body.absoluteOffset;
      const linkLocal = bytesToIPv6(body.readBytes(16));
      const cntOff = body.absoluteOffset;
      const prefixCount = body.readUint32();
      addField(children, 'Rtr Priority', priority, `${priority}`, pOff, 1);
      addField(children, 'Options', options, formatOptions24(options), optOff, 3);
      addField(children, 'Link-Local Address', linkLocal, linkLocal, llOff, 16);
      addField(children, 'Number of Prefixes', prefixCount, `${prefixCount}`, cntOff, 4);
      for (let i = 0; i < prefixCount && body.remaining >= 4; i++) {
        const p = parseV3PrefixEntry(body, children, `Prefix[${i}]`, 'Reserved');
        if (!p) break;
      }
      break;
    }
    case 0x2009: { // Intra-Area-Prefix-LSA (RFC 5340 §A.4.10): # Prefixes (2B) + Ref LS Type (2B) + Ref LS ID (4B) + Ref Adv Rtr (4B).
      if (body.remaining < 12) break;
      const cntOff = body.absoluteOffset;
      const prefixCount = body.readUint16();
      const refLsType = body.readUint16();
      const refLsId = bytesToIPv4(body.readBytes(4));
      const refAdvRtr = bytesToIPv4(body.readBytes(4));
      addField(children, 'Number of Prefixes', prefixCount, `${prefixCount}`, cntOff, 2);
      addField(children, 'Referenced LS Type', refLsType, `${toHex(refLsType, 4)} (${refLsType === 0x2001 ? 'Router-LSA' : refLsType === 0x2002 ? 'Network-LSA' : `Type ${toHex(refLsType, 4)}`})`, cntOff + 2, 2);
      addField(children, 'Referenced Link State ID', refLsId, refLsId, cntOff + 4, 4);
      addField(children, 'Referenced Advertising Router', refAdvRtr, refAdvRtr, cntOff + 8, 4);
      for (let i = 0; i < prefixCount && body.remaining >= 4; i++) {
        const p = parseV3PrefixEntry(body, children, `Prefix[${i}]`, 'Metric');
        if (!p) break;
      }
      break;
    }
    default:
      break;
  }
}

/** Decode common RFC 8362 Sub-TLVs: IPv6/IPv4 Forwarding Address and Route Tag. */
function decodeV3ExtSubTlvs(sub: PacketReader, list: ParsedField[]): void {
  forEachTlv(sub, (st, stStart, stSub) => {
    const name = EXTENDED_V3_SUBTLV_NAMES[st] ?? `Sub-TLV ${st}`;
    const children: ParsedField[] = [];
    let display = bytesToHex(stSub.peekBytes(stSub.remaining));
    if (st === 1 && stSub.remaining >= 16) {
      const off = stSub.absoluteOffset;
      const ip = bytesToIPv6(stSub.readBytes(16));
      addField(children, 'IPv6 Forwarding Address', ip, ip, off, 16);
      display = ip;
    } else if (st === 2 && stSub.remaining >= 4) {
      const off = stSub.absoluteOffset;
      const ip = bytesToIPv4(stSub.readBytes(4));
      addField(children, 'IPv4 Forwarding Address', ip, ip, off, 4);
      display = ip;
    } else if (st === 3 && stSub.remaining >= 4) {
      const off = stSub.absoluteOffset;
      const tag = stSub.readUint32();
      addField(children, 'Route Tag', tag, `${tag} (${toHex(tag, 8)})`, off, 4);
      display = `${tag} (${toHex(tag, 8)})`;
    } else if (stSub.remaining > 0) {
      const raw = stSub.readRemaining();
      display = bytesToHex(raw);
      addField(children, 'Data', bytesToHex(raw), bytesToHex(raw), stStart + 4, raw.length);
    }
    addField(list, name, display, display, stStart, 4 + stSub.length, children);
  });
}

/** OSPFv3 Extended Prefix fields (RFC 8362 §3.4/3.6/3.7): PrefixLength + PrefixOptions + Reserved + Address Prefix. */
function parseV3ExtPrefixEntry(sub: PacketReader, list: ParsedField[]): void {
  if (sub.remaining < 4) {
    const rawOff = sub.absoluteOffset;
    const raw = sub.readBytes(sub.remaining);
    list.push({
      name: 'Prefix',
      value: bytesToHex(raw),
      displayValue: `Truncated prefix header (${raw.length}/4 bytes)`,
      offset: rawOff,
      length: raw.length,
      tags: ['Truncated'],
      isError: true,
    });
    return;
  }
  const off = sub.absoluteOffset;
  const pLen = sub.readUint8();
  const opts = sub.readUint8();
  const reserved = sub.readUint16();
  const clampedLen = Math.min(pLen, 128);
  const paddedByteLen = Math.ceil(clampedLen / 32) * 4;
  const children: ParsedField[] = [
    { name: 'Prefix Length', value: pLen, displayValue: `${pLen} bits`, offset: off, length: 1 },
    { name: 'Prefix Options', value: opts, displayValue: formatPrefixOptions(opts), offset: off + 1, length: 1 },
    { name: 'Reserved', value: reserved, displayValue: toHex(reserved, 4), offset: off + 2, length: 2 },
  ];
  if (sub.remaining < paddedByteLen) {
    const actual = sub.readBytes(sub.remaining);
    children.push({
      name: 'Truncated Address Prefix',
      value: bytesToHex(actual),
      displayValue: `Truncated: address prefix requires ${paddedByteLen} byte(s), only ${actual.length} present`,
      offset: off + 4,
      length: actual.length,
      tags: ['Truncated'],
      isError: true,
    });
    list.push({
      name: 'Prefix',
      value: bytesToHex(actual),
      displayValue: `Truncated prefix (declared /${pLen}, need ${paddedByteLen} byte(s), got ${actual.length})`,
      offset: off,
      length: 4 + actual.length,
      tags: ['Truncated'],
      isError: true,
      children,
    });
    return;
  }
  const bytes = sub.readBytes(paddedByteLen);
  const padded = new Uint8Array(16);
  padded.set(bytes.subarray(0, Math.min(16, bytes.length)));
  const prefix = `${bytesToIPv6(padded)}/${pLen}`;
  if (paddedByteLen > 0) {
    children.push({ name: 'Address Prefix', value: prefix, displayValue: prefix, offset: off + 4, length: bytes.length });
  }
  addField(list, 'Prefix', prefix, prefix, off, 4 + bytes.length, children);
}

/** Decode one RFC 8362 top-level TLV. */
function decodeExtendedV3Tlv(tlvType: number, sub: PacketReader, list: ParsedField[], tlvStart: number): void {
  const name = EXTENDED_V3_TLV_NAMES[tlvType] ?? `TLV ${tlvType}`;
  const children: ParsedField[] = [];
  let display = bytesToHex(sub.peekBytes(sub.remaining));
  switch (tlvType) {
    case 1: { // Router-Link TLV (RFC 8362 §3.2)
      if (sub.remaining >= 16) {
        const o = sub.absoluteOffset;
        const linkType = sub.readUint8();
        const reserved = sub.readUint8();
        const metric = sub.readUint16();
        const ifId = sub.readUint32();
        const nbrIfId = sub.readUint32();
        const nbrRtrId = bytesToIPv4(sub.readBytes(4));
        const ltName = linkType === 1 ? 'P2P' : linkType === 2 ? 'Transit' : linkType === 4 ? 'Virtual' : `Type ${linkType}`;
        addField(children, 'Link Type', linkType, `${ltName} (${linkType})`, o, 1);
        addField(children, 'Reserved', reserved, toHex(reserved, 2), o + 1, 1);
        addField(children, 'Metric', metric, `${metric}`, o + 2, 2);
        addField(children, 'Interface ID', ifId, `${ifId}`, o + 4, 4);
        addField(children, 'Neighbor Interface ID', nbrIfId, `${nbrIfId}`, o + 8, 4);
        addField(children, 'Neighbor Router ID', nbrRtrId, nbrRtrId, o + 12, 4);
        decodeV3ExtSubTlvs(sub, children);
        display = `Router-Link: ${ltName}, Metric ${metric}, Neighbor ${nbrRtrId}`;
      }
      break;
    }
    case 2: { // Attached-Routers TLV (RFC 8362 §3.3)
      let i = 0;
      while (sub.remaining >= 4) {
        const off = sub.absoluteOffset;
        const r = bytesToIPv4(sub.readBytes(4));
        addField(children, `Attached Router[${i}]`, r, r, off, 4);
        i++;
      }
      display = `Attached-Routers: ${i} router(s)`;
      break;
    }
    case 3: { // Inter-Area-Prefix TLV (RFC 8362 §3.4)
      if (sub.remaining >= 4) {
        const o = sub.absoluteOffset;
        const reserved = sub.readUint8();
        const metric = sub.readUint24();
        addField(children, 'Reserved', reserved, toHex(reserved, 2), o, 1);
        addField(children, 'Metric', metric, `${metric}`, o + 1, 3);
        parseV3ExtPrefixEntry(sub, children);
        decodeV3ExtSubTlvs(sub, children);
        display = `Inter-Area-Prefix: Metric ${metric}`;
      }
      break;
    }
    case 4: { // Inter-Area-Router TLV (RFC 8362 §3.5)
      if (sub.remaining >= 12) {
        const o = sub.absoluteOffset;
        const reserved = sub.readUint8();
        const options = sub.readUint24();
        const reserved2 = sub.readUint8();
        const metric = sub.readUint24();
        const destId = bytesToIPv4(sub.readBytes(4));
        addField(children, 'Reserved', reserved, toHex(reserved, 2), o, 1);
        addField(children, 'Options', options, formatOptions24(options), o + 1, 3);
        addField(children, 'Reserved (2)', reserved2, toHex(reserved2, 2), o + 4, 1);
        addField(children, 'Metric', metric, `${metric}`, o + 5, 3);
        addField(children, 'Destination Router ID', destId, destId, o + 8, 4);
        decodeV3ExtSubTlvs(sub, children);
        display = `Inter-Area-Router: ${destId}, Metric ${metric}`;
      }
      break;
    }
    case 5: { // External-Prefix TLV (RFC 8362 §3.6)
      if (sub.remaining >= 4) {
        const o = sub.absoluteOffset;
        const flagsByte = sub.readUint8();
        const eBit = (flagsByte >>> 2) & 1;
        const metric = sub.readUint24();
        addField(children, 'Flags', flagsByte, `${toHex(flagsByte, 2)} (E:${eBit})`, o, 1);
        addField(children, 'E-bit', eBit, `${eBit}`, o, 1, [
          { name: 'E-bit', value: eBit, displayValue: `${eBit}`, offset: o, length: 1, bitOffset: 5, bitLength: 1 },
        ]);
        addField(children, 'Metric', metric, `${metric}`, o + 1, 3);
        parseV3ExtPrefixEntry(sub, children);
        decodeV3ExtSubTlvs(sub, children);
        display = `External-Prefix: E=${eBit}, Metric ${metric}`;
      }
      break;
    }
    case 6: { // Intra-Area-Prefix TLV (RFC 8362 §3.7)
      if (sub.remaining >= 4) {
        const o = sub.absoluteOffset;
        const reserved = sub.readUint8();
        const metric = sub.readUint24();
        addField(children, 'Reserved', reserved, toHex(reserved, 2), o, 1);
        addField(children, 'Metric', metric, `${metric}`, o + 1, 3);
        parseV3ExtPrefixEntry(sub, children);
        decodeV3ExtSubTlvs(sub, children);
        display = `Intra-Area-Prefix: Metric ${metric}`;
      }
      break;
    }
    case 7: { // IPv6 Link-Local Address TLV (RFC 8362 §3.8)
      if (sub.remaining >= 16) {
        const off = sub.absoluteOffset;
        const ip = bytesToIPv6(sub.readBytes(16));
        addField(children, 'IPv6 Link-Local Address', ip, ip, off, 16);
        decodeV3ExtSubTlvs(sub, children);
        display = `IPv6 Link-Local: ${ip}`;
      }
      break;
    }
    case 8: { // IPv4 Link-Local Address TLV (RFC 8362 §3.9)
      if (sub.remaining >= 4) {
        const off = sub.absoluteOffset;
        const ip = bytesToIPv4(sub.readBytes(4));
        addField(children, 'IPv4 Link-Local Address', ip, ip, off, 4);
        decodeV3ExtSubTlvs(sub, children);
        display = `IPv4 Link-Local: ${ip}`;
      }
      break;
    }
    default: {
      const raw = sub.readRemaining();
      display = bytesToHex(raw);
      addField(children, 'Raw Data', bytesToHex(raw), bytesToHex(raw), tlvStart + 4, raw.length);
      break;
    }
  }
  addField(list, name, display, display, tlvStart, 4 + sub.length, children);
}

/** RFC 8362 Extended LSA bodies: type-specific base fields followed by top-level TLVs. */
function decodeExtendedV3LsaBody(lsType: number, body: PacketReader, children: ParsedField[], state: V3DecodeState): void {
  switch (lsType) {
    case 0xa021: { // E-Router-LSA (RFC 8362 §4.1): Flags(1) + Options(3) + TLVs
      if (body.remaining >= 4) {
        const o = body.absoluteOffset;
        const flags = body.readUint8();
        const options = body.readUint24();
        state.options |= options;
        addField(children, 'Flags', flags, `${toHex(flags, 2)} (Nt:${(flags >>> 4) & 1}, V:${(flags >>> 2) & 1}, E:${(flags >>> 1) & 1}, B:${flags & 1})`, o, 1);
        addField(children, 'Options', options, formatOptions24(options), o + 1, 3);
      }
      break;
    }
    case 0xa022: { // E-Network-LSA (RFC 8362 §4.2): Reserved(1) + Options(3) + TLVs
      if (body.remaining >= 4) {
        const o = body.absoluteOffset;
        const reserved = body.readUint8();
        const options = body.readUint24();
        state.options |= options;
        addField(children, 'Reserved', reserved, toHex(reserved, 2), o, 1);
        addField(children, 'Options', options, formatOptions24(options), o + 1, 3);
      }
      break;
    }
    case 0x8028: { // E-Link-LSA (RFC 8362 §4.7): Rtr Priority(1) + Options(3) + TLVs
      if (body.remaining >= 4) {
        const o = body.absoluteOffset;
        const priority = body.readUint8();
        const options = body.readUint24();
        state.options |= options;
        addField(children, 'Rtr Priority', priority, `${priority}`, o, 1);
        addField(children, 'Options', options, formatOptions24(options), o + 1, 3);
      }
      break;
    }
    case 0xa029: { // E-Intra-Area-Prefix-LSA (RFC 8362 §4.8): Reserved(2) + Ref LS Type(2) + Ref LS ID(4) + Ref Adv Rtr(4) + TLVs
      if (body.remaining >= 12) {
        const o = body.absoluteOffset;
        const reserved = body.readUint16();
        const refLsType = body.readUint16();
        const refLsId = bytesToIPv4(body.readBytes(4));
        const refAdvRtr = bytesToIPv4(body.readBytes(4));
        addField(children, 'Reserved', reserved, toHex(reserved, 4), o, 2);
        addField(children, 'Referenced LS Type', refLsType, toHex(refLsType, 4), o + 2, 2);
        addField(children, 'Referenced Link State ID', refLsId, refLsId, o + 4, 4);
        addField(children, 'Referenced Advertising Router', refAdvRtr, refAdvRtr, o + 8, 4);
      }
      break;
    }
    default:
      break;
  }
  forEachTlv(body, (tlvType, tlvStart, vSub) => {
    decodeExtendedV3Tlv(tlvType, vSub, children, tlvStart);
  });
}

/** LSA headers (DD / LSAck), 20 bytes each. */
function parseV3LsaHeaders(sub: PacketReader, list: ParsedField[]): void {
  const lsas: ParsedField[] = [];
  while (sub.remaining >= 20) {
    const lsaStart = sub.absoluteOffset;
    const lsAge = sub.readUint16();
    const lsType = sub.readUint16();
    const lsId = bytesToIPv4(sub.readBytes(4));
    const advRtr = bytesToIPv4(sub.readBytes(4));
    const lsSeq = sub.readUint32();
    const cksum = sub.readUint16();
    const lsaLength = sub.readUint16();
    const t = formatLsType(lsType);
    lsas.push({
      name: `LSA Header: ${t.display}`,
      value: lsId,
      displayValue: `${t.display}, ID: ${lsId}, Adv: ${advRtr}, Age: ${lsAge}s`,
      offset: lsaStart,
      length: 20,
      children: [
        { name: 'LS Age', value: lsAge, displayValue: `${lsAge} seconds`, offset: lsaStart, length: 2 },
        { name: 'LS Type', value: lsType, displayValue: t.display, offset: lsaStart + 2, length: 2 },
        { name: 'Link State ID', value: lsId, displayValue: lsId, offset: lsaStart + 4, length: 4 },
        { name: 'Advertising Router', value: advRtr, displayValue: advRtr, offset: lsaStart + 8, length: 4 },
        { name: 'LS Sequence Number', value: lsSeq, displayValue: toHex(lsSeq, 8), offset: lsaStart + 12, length: 4 },
        { name: 'LS Checksum', value: cksum, displayValue: toHex(cksum, 4), offset: lsaStart + 16, length: 2 },
        { name: 'Length', value: lsaLength, displayValue: `${lsaLength} bytes`, offset: lsaStart + 18, length: 2 },
      ],
    });
  }
  const firstHeader = lsas[0];
  if (firstHeader) {
    addField(list, 'OSPFv3 LSA Headers', `${lsas.length} LSA Headers`, `${lsas.length} LSA Headers`, firstHeader.offset, lsas.length * 20, lsas);
  }
}

/** LSU: Number of LSAs + full LSA decoding (header 20B + createSubReader(len - 20) body). */
function parseV3Lsu(sub: PacketReader, list: ParsedField[]): { count: number; options: number } {
  if (sub.remaining < 4) return { count: 0, options: 0 };
  const numOff = sub.absoluteOffset;
  const numLsas = sub.readUint32() >>> 0;
  addField(list, 'Number of LSAs', numLsas, `${numLsas} LSAs`, numOff, 4);
  const lsas: ParsedField[] = [];
  const state: V3DecodeState = { options: 0 };
  for (let i = 0; i < numLsas && sub.remaining >= 20; i++) {
    const lsaStart = sub.absoluteOffset;
    const lsAge = sub.readUint16();
    const lsTypeRaw = sub.readUint16();
    const lsId = bytesToIPv4(sub.readBytes(4));
    const advRtr = bytesToIPv4(sub.readBytes(4));
    const lsSeq = sub.readUint32();
    const cksum = sub.readUint16();
    const lsaLength = sub.readUint16();
    const t = formatLsType(lsTypeRaw);
    const children: ParsedField[] = [
      { name: 'LS Age', value: lsAge, displayValue: `${lsAge} seconds`, offset: lsaStart, length: 2 },
      { name: 'LS Type', value: lsTypeRaw, displayValue: t.display, offset: lsaStart + 2, length: 2, children: [
        { name: 'U-bit', value: t.u, displayValue: `${t.u}`, offset: lsaStart + 2, length: 2, bitOffset: 0, bitLength: 1 },
        { name: 'S2 (scope)', value: t.s2, displayValue: `${t.s2}`, offset: lsaStart + 2, length: 2, bitOffset: 1, bitLength: 1 },
        { name: 'S1 (scope)', value: t.s1, displayValue: `${t.s1}`, offset: lsaStart + 2, length: 2, bitOffset: 2, bitLength: 1 },
        { name: 'Function Code', value: t.func, displayValue: `${t.func}`, offset: lsaStart + 2, length: 2, bitOffset: 3, bitLength: 13 },
      ] },
      { name: 'Link State ID', value: lsId, displayValue: lsId, offset: lsaStart + 4, length: 4 },
      { name: 'Advertising Router', value: advRtr, displayValue: advRtr, offset: lsaStart + 8, length: 4 },
      { name: 'LS Sequence Number', value: lsSeq, displayValue: toHex(lsSeq, 8), offset: lsaStart + 12, length: 4 },
      { name: 'LS Checksum', value: cksum, displayValue: toHex(cksum, 4), offset: lsaStart + 16, length: 2 },
      { name: 'Length', value: lsaLength, displayValue: `${lsaLength} bytes`, offset: lsaStart + 18, length: 2 },
    ];
    const body = sub.createSubReader(Math.max(0, lsaLength - 20));
    if (EXTENDED_V3_LSA_TYPES.has(lsTypeRaw)) {
      decodeExtendedV3LsaBody(lsTypeRaw, body, children, state);
    } else {
      decodeV3LsaBody(lsTypeRaw, body, children, state);
    }
    lsas.push({
      name: `LSA[${i}]: ${t.display}`,
      value: lsId,
      displayValue: `${t.display}, ID: ${lsId}, Adv: ${advRtr}, Len: ${lsaLength} bytes`,
      offset: lsaStart,
      length: 20 + body.length,
      children,
    });
  }
  const firstLsa = lsas[0];
  if (firstLsa) {
    addField(list, 'OSPFv3 LSAs', `${lsas.length} LSAs`, `${lsas.length} LSAs`, firstLsa.offset, lsas.reduce((acc, l) => acc + l.length, 0), lsas);
  }
  return { count: lsas.length, options: state.options };
}

const OSPFV3_DOCKEY_SUBTYPES: Record<number, string> = {
  1: 'hello',
  2: 'dd',
  3: 'lsr',
  4: 'lsu',
  5: 'lsack',
};

/** OSPFv3 (IP Protocol 89, Version 3) with 16-byte header + RFC 7166 Auth Trailer. */
export function parseOSPFv3(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 16) return null;
  if (reader.peekUint8() !== 3) return null;
  const startCursor = reader.cursor;
  const startOffset = reader.absoluteOffset;

  reader.fieldUint8('OSPF Version', {
    displayValue: (val) => `OSPFv3 (${val})`,
    description: 'OSPF version (3 for OSPFv3)',
  });
  const msgType = reader.fieldUint8('Message Type', {
    displayValue: (val) => `${OSPFV3_MESSAGE_TYPES[val] ?? 'Unknown'} (${val})`,
  });
  const packetLength = reader.fieldUint16('Packet Length', {
    displayValue: (val) => `${val} bytes`,
    description: 'Total OSPFv3 packet length, including the 16-byte header',
  });
  const routerId = reader.fieldIPv4('Source OSPF Router ID');
  const areaId = reader.fieldIPv4('Area ID');
  const checksum = reader.fieldUint16('Checksum', { displayValue: (val) => toHex(val, 4) });
  const ckField = reader.fields[reader.fields.length - 1];
  reader.fieldUint8('Instance ID', { description: 'Supports multiple OSPFv3 instances on one link' });
  reader.fieldUint8('Reserved');

  // Checksum verification (0 when the RFC 7166 Auth Trailer is in use).
  const ckStatus = verifyOspfV3Checksum(reader, startCursor, packetLength, checksum, context);
  if (ckField) ckField.checksumStatus = ckStatus;

  const msgTypeName = OSPFV3_MESSAGE_TYPES[msgType] ?? `Type ${msgType}`;
  let summary = `OSPFv3 ${msgTypeName}, Router ID: ${routerId}, Area: ${areaId}`;
  const fields: ParsedField[] = [];
  // Body is bounded by createSubReader(packetLength - 16): the trailing RFC 7166
  // Authentication Trailer is parsed separately, never as fake LSA records.
  const body = reader.createSubReader(Math.max(0, packetLength - 16));
  let options = 0;
  switch (msgType) {
    case 1:
      options = parseV3Hello(body, fields);
      break;
    case 2:
      options = parseV3Dd(body, fields);
      break;
    case 3:
      parseV3Lsr(body, fields);
      break;
    case 4: {
      const lsu = parseV3Lsu(body, fields);
      options = lsu.options;
      summary = `OSPFv3 LSU, ${lsu.count} LSAs decoded, Router ID: ${routerId}`;
      break;
    }
    case 5:
      parseV3LsaHeaders(body, fields);
      break;
    default:
      break;
  }
  parseV3OptionalTrailer(reader, fields, options, msgType);

  const totalLen = reader.absoluteOffset - startOffset;
  const docKey = `cd_feature_ospfv3_message_${OSPFV3_DOCKEY_SUBTYPES[msgType] ?? 'general'}`;
  context.metadata['ospfv3'] = { routerId, areaId, msgType };
  return {
    id: `layer_ospfv3_${startOffset}`,
    protocol: 'OSPFv3',
    layerCategory: 'Routing',
    summary,
    headerLength: totalLen,
    offset: startOffset,
    length: totalLen,
    fields: reader.fields.concat(fields),
    payload: null,
    nextProtocol: null as ProtocolRef | null,
    docKey,
    color: '#f97316',
  };
}

/** OSPFv3 Hello (RFC 5340 §A.3.2): Interface ID(4) + Priority(1) + Options(3) + Hello(2) + Dead(2) + DR(4) + BDR(4) = 20B. */
function parseV3Hello(body: PacketReader, list: ParsedField[]): number {
  if (body.remaining < 20) {
    const rawOff = body.absoluteOffset;
    const raw = body.readBytes(body.remaining);
    if (raw.length > 0) addField(list, 'Raw Hello Data', bytesToHex(raw), bytesToHex(raw), rawOff, raw.length);
    return 0;
  }
  const ifOff = body.absoluteOffset;
  const interfaceId = body.readUint32();
  const pOff = body.absoluteOffset;
  const priority = body.readUint8();
  const optOff = body.absoluteOffset;
  const options = body.readUint24();
  const helloOff = body.absoluteOffset;
  const helloInterval = body.readUint16();
  const deadInterval = body.readUint16();
  const dr = bytesToIPv4(body.readBytes(4));
  const bdr = bytesToIPv4(body.readBytes(4));
  addField(list, 'Interface ID', interfaceId, `${interfaceId} (${toHex(interfaceId, 8)})`, ifOff, 4);
  addField(list, 'Router Priority', priority, `${priority}`, pOff, 1);
  addField(list, 'Options', options, formatOptions24(options), optOff, 3);
  addField(list, 'Hello Interval', helloInterval, `${helloInterval} seconds`, helloOff, 2);
  addField(list, 'Router Dead Interval', deadInterval, `${deadInterval} seconds`, helloOff + 2, 2);
  addField(list, 'Designated Router (DR)', dr, dr, helloOff + 4, 4);
  addField(list, 'Backup Designated Router (BDR)', bdr, bdr, helloOff + 8, 4);
  const neighbors: ParsedField[] = [];
  while (body.remaining >= 4) {
    const off = body.absoluteOffset;
    const nId = bytesToIPv4(body.readBytes(4));
    addField(neighbors, `Neighbor Router ID[${neighbors.length}]`, nId, nId, off, 4);
  }
  const firstNeighbor = neighbors[0];
  if (firstNeighbor) {
    addField(list, 'Neighbors', `${neighbors.length} neighbors`, `${neighbors.length} neighbors`, firstNeighbor.offset, neighbors.length * 4, neighbors);
  }
  return options;
}

/** OSPFv3 DD: Options, MTU, I/M/MS flags, sequence number + LSA headers. */
function parseV3Dd(body: PacketReader, list: ParsedField[]): number {
  if (body.remaining < 12) {
    const rawOff = body.absoluteOffset;
    const raw = body.readBytes(body.remaining);
    if (raw.length > 0) addField(list, 'Raw DD Data', bytesToHex(raw), bytesToHex(raw), rawOff, raw.length);
    return 0;
  }
  body.readUint8(); // reserved
  const optOff = body.absoluteOffset;
  const options = body.readUint24();
  const mtu = body.readUint16();
  body.readUint8(); // reserved
  const flagsOff = body.absoluteOffset;
  const flags = body.readUint8();
  const seq = body.readUint32();
  addField(list, 'Options', options, formatOptions24(options), optOff, 3);
  addField(list, 'Interface MTU', mtu, `${mtu} bytes`, optOff + 3, 2);
  addField(list, 'DD Flags', flags, `Init(I)=${(flags >>> 2) & 1}, More(M)=${(flags >>> 1) & 1}, Master/Slave(MS)=${flags & 1}`, flagsOff, 1, [
    { name: 'Init (I)', value: (flags >>> 2) & 1, displayValue: `${(flags >>> 2) & 1}`, offset: flagsOff, length: 1, bitOffset: 5, bitLength: 1 },
    { name: 'More (M)', value: (flags >>> 1) & 1, displayValue: `${(flags >>> 1) & 1}`, offset: flagsOff, length: 1, bitOffset: 6, bitLength: 1 },
    { name: 'Master/Slave (MS)', value: flags & 1, displayValue: `${flags & 1}`, offset: flagsOff, length: 1, bitOffset: 7, bitLength: 1 },
  ]);
  addField(list, 'DD Sequence Number', seq, toHex(seq, 8), flagsOff + 1, 4);
  parseV3LsaHeaders(body, list);
  return options;
}

/** OSPFv3 LSR: 12-byte entries (Reserved + LS Type + LS ID + Adv Router). */
function parseV3Lsr(body: PacketReader, list: ParsedField[]): void {
  const reqs: ParsedField[] = [];
  while (body.remaining >= 12) {
    const rStart = body.absoluteOffset;
    const reserved = body.readUint16();
    const lsType = body.readUint16();
    const lsId = bytesToIPv4(body.readBytes(4));
    const advRtr = bytesToIPv4(body.readBytes(4));
    const t = formatLsType(lsType);
    reqs.push({
      name: `LSR Request[${reqs.length}]`,
      value: lsId,
      displayValue: `${t.display}, ID: ${lsId}, Adv: ${advRtr}`,
      offset: rStart,
      length: 12,
      children: [
        { name: 'Reserved', value: reserved, displayValue: toHex(reserved, 4), offset: rStart, length: 2 },
        { name: 'LS Type', value: lsType, displayValue: t.display, offset: rStart + 2, length: 2 },
        { name: 'Link State ID', value: lsId, displayValue: lsId, offset: rStart + 4, length: 4 },
        { name: 'Advertising Router', value: advRtr, displayValue: advRtr, offset: rStart + 8, length: 4 },
      ],
    });
  }
  const firstReq = reqs[0];
  if (firstReq) {
    addField(list, 'Link State Requests', `${reqs.length} requests`, `${reqs.length} requests`, firstReq.offset, reqs.length * 12, reqs);
  }
}

// Register OSPFv3 by name only: IP Protocol 89 is owned by 'ospf' which dispatches version 3 here.
registry.register('ospfv3', parseOSPFv3);
