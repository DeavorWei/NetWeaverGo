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
  0xa025: 'E-AS-External-LSA (0xA025, RFC 8362)',
  0xa028: 'E-Link-LSA (0xA028, RFC 8362)',
  0xa029: 'E-Intra-Area-Prefix-LSA (0xA029, RFC 8362)',
};

const EXTENDED_V3_TLV_NAMES: Record<number, string> = {
  1: 'Router TLV',
  2: 'Link TLV',
  3: 'Inter-Area-Prefix TLV',
  4: 'Inter-Area-Router TLV',
  5: 'AS-External TLV',
  9: 'Intra-Area-Prefix TLV',
};

/** OSPFv3 Options bit masks (MSB-0 numbering over 24 bits). */
const OSPFV3_OPTION_BITS: { mask: number; name: string }[] = [
  { mask: 0x400000, name: 'AT' },
  { mask: 0x200000, name: 'DC' },
  { mask: 0x100000, name: 'L' },
  { mask: 0x100, name: 'AF' },
  { mask: 0x10, name: 'N' },
  { mask: 0x08, name: 'MC' },
  { mask: 0x04, name: 'E' },
  { mask: 0x02, name: 'V6' },
  { mask: 0x01, name: 'R' },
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

/** RFC 7166 Authentication Trailer: Auth Type + SPI + Sequence Number + digest. */
function parseAuthTrailer(reader: PacketReader, list: ParsedField[]): void {
  if (reader.remaining < 12) return;
  const tOff = reader.absoluteOffset;
  const authType = reader.readUint16();
  const spi = reader.readUint16();
  const seq = reader.readUint64();
  const digest = reader.readBytes(reader.remaining);
  const children: ParsedField[] = [
    { name: 'Authentication Type', value: authType, displayValue: `${authType} (1 = HMAC-SHA-1, 2 = HMAC-SHA-256/128)`, offset: tOff, length: 2 },
    { name: 'Authentication SPI', value: spi, displayValue: `${spi} (${toHex(spi, 4)})`, offset: tOff + 2, length: 2 },
    { name: 'Authentication Sequence Number', value: seq, displayValue: seq.toString(16), offset: tOff + 4, length: 8 },
  ];
  if (digest.length > 0) {
    children.push({ name: 'Authentication Data (HMAC)', value: bytesToHex(digest), displayValue: bytesToHex(digest), offset: tOff + 12, length: digest.length });
  }
  addField(list, 'Authentication Trailer (RFC 7166)', `Type ${authType}, SPI ${spi}`, `AT Trailer: Type ${authType}, SPI ${spi}, Seq ${seq.toString(16)}`, tOff, 12 + digest.length, children);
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
      displayValue: `${toHex(opts, 2)} (NU:${opts & 1}, LA:${(opts >>> 1) & 1}, P:${(opts >>> 3) & 1}, DN:${(opts >>> 4) & 1})`,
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

/** OSPFv3 LSA body decoding (RFC 5340) for the LSU message. */
function decodeV3LsaBody(lsType: number, body: PacketReader, children: ParsedField[]): void {
  switch (lsType) {
    case 0x2001: { // Router-LSA (RFC 5340 §A.4.3): Flags (1B) + Options (3B) + 16B interface descriptors.
      if (body.remaining < 4) break;
      const flagOff = body.absoluteOffset;
      const flags = body.readUint8();
      const optOff = body.absoluteOffset;
      const options = body.readUint24();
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

/** RFC 8362 Extended LSA bodies: TLV loop (2B type + 2B length), nested Sub-TLVs for containers. */
function decodeExtendedV3LsaBody(body: PacketReader, children: ParsedField[]): void {
  forEachTlv(body, (tlvType, tlvStart, vSub) => {
    const name = EXTENDED_V3_TLV_NAMES[tlvType] ?? `TLV ${tlvType}`;
    const tlvChildren: ParsedField[] = [];
    let display = bytesToHex(vSub.readBytes(vSub.remaining));
    vSub.seek(0);
    if (tlvType === 1 || tlvType === 2) {
      // Router TLV / Link TLV contain nested Sub-TLVs.
      let subCount = 0;
      forEachTlv(vSub, (st, stStart, stSub) => {
        const raw = stSub.readBytes(stSub.remaining);
        tlvChildren.push({ name: `Sub-TLV ${st}`, value: bytesToHex(raw), displayValue: bytesToHex(raw), offset: stStart, length: 4 + raw.length });
        subCount++;
      });
      display = `${name}: ${subCount} Sub-TLV${subCount === 1 ? '' : 's'}`;
    }
    addField(children, name, display, display, tlvStart, 4 + vSub.length, tlvChildren);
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
function parseV3Lsu(sub: PacketReader, list: ParsedField[]): number {
  if (sub.remaining < 4) return 0;
  const numOff = sub.absoluteOffset;
  const numLsas = sub.readUint32() >>> 0;
  addField(list, 'Number of LSAs', numLsas, `${numLsas} LSAs`, numOff, 4);
  const lsas: ParsedField[] = [];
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
    if ((lsTypeRaw & 0x8000) !== 0) {
      decodeExtendedV3LsaBody(body, children);
    } else {
      decodeV3LsaBody(lsTypeRaw, body, children);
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
  return lsas.length;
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
  switch (msgType) {
    case 1:
      parseV3Hello(body, fields);
      break;
    case 2:
      parseV3Dd(body, fields);
      break;
    case 3:
      parseV3Lsr(body, fields);
      break;
    case 4:
      summary = `OSPFv3 LSU, ${parseV3Lsu(body, fields)} LSAs decoded, Router ID: ${routerId}`;
      break;
    case 5:
      parseV3LsaHeaders(body, fields);
      break;
    default:
      break;
  }
  parseAuthTrailer(reader, fields);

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
function parseV3Hello(body: PacketReader, list: ParsedField[]): void {
  if (body.remaining < 20) {
    const rawOff = body.absoluteOffset;
    const raw = body.readBytes(body.remaining);
    if (raw.length > 0) addField(list, 'Raw Hello Data', bytesToHex(raw), bytesToHex(raw), rawOff, raw.length);
    return;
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
}

/** OSPFv3 DD: Options, MTU, I/M/MS flags, sequence number + LSA headers. */
function parseV3Dd(body: PacketReader, list: ParsedField[]): void {
  if (body.remaining < 12) {
    const rawOff = body.absoluteOffset;
    const raw = body.readBytes(body.remaining);
    if (raw.length > 0) addField(list, 'Raw DD Data', bytesToHex(raw), bytesToHex(raw), rawOff, raw.length);
    return;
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