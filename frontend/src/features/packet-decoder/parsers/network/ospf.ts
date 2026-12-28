// Packet Decoder - OSPFv2 parser (network/ospf.ts).
// Huawei《报文详细介绍》alignment: OSPFv2 报文格式 (Hello / DD / LSR / LSU / LSAck),
// full LSA body decoding (RFC 2328) + Opaque LSAs (RFC 5250 / RFC 3630 TE /
// RFC 7684 Extended Prefix & Link / RFC 8665 SR-MPLS Router Information).

import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToString, calculateChecksum16, toHex } from '../../engine/utils';

export const OSPF_MESSAGE_TYPES: Record<number, string> = {
  1: 'Hello Packet',
  2: 'Database Description (DD)',
  3: 'Link State Request (LSR)',
  4: 'Link State Update (LSU)',
  5: 'Link State Acknowledgment (LSAck)',
};

export const OSPF_AUTH_TYPES: Record<number, string> = {
  0: 'Null Authentication',
  1: 'Simple Password',
  2: 'Cryptographic (MD5/HMAC)',
};

export const OSPF_LSA_TYPES: Record<number, string> = {
  1: 'Router-LSA (Type 1)',
  2: 'Network-LSA (Type 2)',
  3: 'Summary-LSA (IP network, Type 3)',
  4: 'Summary-LSA (ASBR, Type 4)',
  5: 'AS-External-LSA (Type 5)',
  7: 'NSSA AS-External-LSA (Type 7)',
  9: 'Link-Local Opaque LSA (Type 9)',
  10: 'Area-Local Opaque LSA (Type 10)',
  11: 'AS-Scope Opaque LSA (Type 11)',
};

/** Opaque LSA types (RFC 5250): 1 = TE, 4 = Router Information, 7 = Extended Prefix, 8 = Extended Link. */
const OPAQUE_TYPE_NAMES: Record<number, string> = {
  1: 'Traffic Engineering LSA (1)',
  3: 'Grace-LSA (3)',
  4: 'Router Information LSA - SR-MPLS (4)',
  7: 'Extended Prefix Opaque LSA (7)',
  8: 'Extended Link Opaque LSA (8)',
};

/** Router Information TLV types (RFC 7770 / RFC 8665). */
const RI_TLV_NAMES: Record<number, string> = {
  1: 'Informational Capabilities',
  2: 'Functional Capabilities',
  3: 'Local TE Node ID',
  4: 'SRgb Label Ranges',
  7: 'Node/Prefix Tag',
  8: 'SR-Algorithm',
  9: 'SID/Label Range',
  14: 'SRLB (Segment Routing Local Block)',
  15: 'SRMS Preference',
};

/** TE LSA TLV & Sub-TLV names (RFC 3630). */
const TE_TLV_NAMES: Record<number, string> = {
  1: 'Router Address TLV',
  2: 'Link TLV',
  3: 'Reserved',
};

const TE_LINK_SUBTLV_NAMES: Record<number, string> = {
  1: 'Link Type',
  2: 'Link ID',
  3: 'Local Interface IP Address',
  4: 'Remote Interface IP Address',
  5: 'Traffic Engineering Metric',
  6: 'Maximum Bandwidth',
  7: 'Maximum Reservable Bandwidth',
  8: 'Unreserved Bandwidth',
  9: 'Administrative Group',
};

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

/** OSPFv2 Options bits (RFC 2328 / RFC 5250 / RFC 5340): 8-bit field. */
const OSPF_OPTION_BITS: { mask: number; name: string }[] = [
  { mask: 0x80, name: 'DN' },
  { mask: 0x40, name: 'O' },
  { mask: 0x20, name: 'DC' },
  { mask: 0x10, name: 'L' },
  { mask: 0x08, name: 'NP' },
  { mask: 0x04, name: 'MC' },
  { mask: 0x02, name: 'E' },
  { mask: 0x01, name: 'MT' },
];

function formatOspfOptions(value: number): string {
  const parts = OSPF_OPTION_BITS.map((b) => `${b.name}:${(value & b.mask) !== 0 ? 1 : 0}`);
  return `${toHex(value, 2)} (${parts.join(', ')})`;
}

/** Build a unified 8-bit OSPFv2 Options field (Hello / DD / every LSA header). */
function makeOspfOptionsField(name: string, value: number, offset: number): ParsedField {
  const children: ParsedField[] = OSPF_OPTION_BITS.map((b, i) => ({
    name: b.name,
    value: (value & b.mask) !== 0 ? 1 : 0,
    displayValue: `${(value & b.mask) !== 0 ? 1 : 0}`,
    offset,
    length: 1,
    bitOffset: i,
    bitLength: 1,
  }));
  return { name, value, displayValue: formatOspfOptions(value), offset, length: 1, children };
}

interface OspfDecodeState { sr: boolean }

/** Verify the OSPFv2 checksum (AuType 0/1): zero the checksum + auth bytes, RFC 1071. */
function verifyOspfChecksum(reader: PacketReader, startCursor: number, packetLength: number, stored: number): 'valid' | 'invalid' | 'unchecked' {
  if (stored === 0) return 'unchecked';
  const end = Math.min(startCursor + packetLength, reader.buffer.length);
  if (end - startCursor < 24) return 'unchecked';
  const bytes = reader.buffer.slice(startCursor, end);
  bytes[12] = 0;
  bytes[13] = 0;
  for (let i = 16; i < 24; i++) bytes[i] = 0;
  return calculateChecksum16(bytes) === stored ? 'valid' : 'invalid';
}

/** Generic OSPF TLV loop (2B type + 2B length + value + 4-byte padding). */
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

/** Read a 3-byte label (20 rightmost bits) or a 4-byte SID from SID/Label value bytes. */
function readSidValue(sub: PacketReader): { value: number; label: boolean; display: string; offset: number; length: number } | null {
  if (sub.remaining >= 4) {
    const offset = sub.absoluteOffset;
    const sid = sub.readUint32();
    return { value: sid, label: false, display: `SID ${sid} (${toHex(sid, 8)})`, offset, length: 4 };
  }
  if (sub.remaining >= 3) {
    const offset = sub.absoluteOffset;
    const raw = sub.readUint24();
    const label = raw & 0xfffff; // 20 rightmost bits (RFC 8665 §2.1)
    return { value: label, label: true, display: `Label ${label} (raw ${toHex(raw, 6)})`, offset, length: 3 };
  }
  return null;
}

/** SID/Label Sub-TLV (Type 1; legacy Type 116 accepted): 3B label or 4B SID. */
function decodeSidLabelSubTlv(sub: PacketReader, list: ParsedField[], tlvStart: number, tlvType: number): string {
  const isSidLabel = tlvType === 1 || tlvType === 116;
  const name = isSidLabel ? 'SID/Label Sub-TLV' : `Sub-TLV ${tlvType}`;
  const children: ParsedField[] = [];
  let display = bytesToHex(sub.peekBytes(sub.remaining));
  if (isSidLabel) {
    const v = readSidValue(sub);
    if (v) {
      addField(children, v.label ? 'SID (Label)' : 'SID', v.value, v.display, v.offset, v.length);
      display = v.display;
    } else if (sub.remaining > 0) {
      const rest = sub.readRemaining();
      display = bytesToHex(rest);
      addField(children, 'Raw Data', bytesToHex(rest), bytesToHex(rest), tlvStart + 4, rest.length);
    }
  } else if (sub.remaining > 0) {
    const rest = sub.readRemaining();
    display = bytesToHex(rest);
    addField(children, 'Raw Data', bytesToHex(rest), bytesToHex(rest), tlvStart + 4, rest.length);
  }
  addField(list, name, display, display, tlvStart, 4 + sub.length, children);
  return display;
}

/** Router Information LSA TLVs (Opaque Type 4): SR-Algorithm (8), SID/Label Range (9), SRLB (14), SRMS Preference (15). */
function decodeRouterInformation(sub: PacketReader, list: ParsedField[], tlvStart: number, tlvType: number): void {
  const name = RI_TLV_NAMES[tlvType] ?? `Router Information TLV ${tlvType}`;
  const children: ParsedField[] = [];
  let display = bytesToHex(sub.peekBytes(sub.remaining));
  if (tlvType === 8) {
    const algos: string[] = [];
    while (sub.remaining >= 1) {
      const off = sub.absoluteOffset;
      const algo = sub.readUint8();
      algos.push(`${algo}`);
      addField(children, `Algorithm[${algos.length - 1}]`, algo, `${algo}${algo === 0 ? ' (SPF)' : algo === 1 ? ' (Strict SPF)' : ''}`, off, 1);
    }
    display = `SR-Algorithm: ${algos.join(', ')}`;
  } else if (tlvType === 9 || tlvType === 14) {
    // RFC 8665 §3.2/§3.3: Range Size (3B) + Reserved (1B) + SID/Label Sub-TLV.
    if (sub.remaining >= 4) {
      const rangeOff = sub.absoluteOffset;
      const rangeSize = sub.readUint24();
      const reserved = sub.readUint8();
      addField(children, 'Range Size', rangeSize, `${rangeSize} labels/SIDs`, rangeOff, 3);
      addField(children, 'Reserved', reserved, toHex(reserved, 2), rangeOff + 3, 1);
      let startDisplay = '';
      while (sub.remaining >= 4) {
        const stStart = sub.absoluteOffset;
        const stType = sub.readUint16();
        const stLen = sub.readUint16();
        const vSub = sub.createSubReader(stLen);
        startDisplay = decodeSidLabelSubTlv(vSub, children, stStart, stType);
        const pad = (4 - (stLen % 4)) % 4;
        if (pad > 0 && sub.remaining > 0) sub.skip(Math.min(pad, sub.remaining));
      }
      display = `${tlvType === 9 ? 'SID/Label Range' : 'SRLB'}: Size ${rangeSize}${startDisplay ? `, Start ${startDisplay}` : ''}`;
    }
  } else if (tlvType === 15) {
    // RFC 8665 §3.4: SRMS Preference (1B) + Reserved (3B).
    if (sub.remaining >= 4) {
      const off = sub.absoluteOffset;
      const preference = sub.readUint8();
      const reserved = sub.readUint24();
      addField(children, 'Preference', preference, `${preference}`, off, 1);
      addField(children, 'Reserved', reserved, toHex(reserved, 6), off + 1, 3);
      display = `SRMS Preference: ${preference}`;
    }
  }
  addField(list, name, display, display, tlvStart, 4 + sub.length, children);
}

/** Prefix-SID Sub-TLV (RFC 8665 §5): Flags + Reserved + MT-ID + Algorithm + 3B label / 4B index. */
function decodePrefixSid(sub: PacketReader, list: ParsedField[], tlvStart: number, tlvType: number): void {
  const name = tlvType === 2 ? 'Prefix-SID Sub-TLV' : `Sub-TLV ${tlvType}`;
  const children: ParsedField[] = [];
  let display = bytesToHex(sub.peekBytes(sub.remaining));
  if (sub.remaining >= 4) {
    const flagOff = sub.absoluteOffset;
    const flags = sub.readUint8();
    const reserved = sub.readUint8();
    const mtid = sub.readUint8();
    const algo = sub.readUint8();
    addField(children, 'Flags', flags, `${toHex(flags, 2)} (NP:${(flags >>> 6) & 1}, M:${(flags >>> 5) & 1}, E:${(flags >>> 4) & 1}, V:${(flags >>> 3) & 1}, L:${(flags >>> 2) & 1})`, flagOff, 1);
    addField(children, 'Reserved', reserved, toHex(reserved, 2), flagOff + 1, 1);
    addField(children, 'MT ID', mtid, `${mtid}`, flagOff + 2, 1);
    addField(children, 'Algorithm', algo, `${algo}`, flagOff + 3, 1);
    const vFlag = (flags & 0x08) !== 0;
    const lFlag = (flags & 0x04) !== 0;
    let sidDisplay = '';
    if (vFlag && lFlag && sub.remaining >= 3) {
      const off = sub.absoluteOffset;
      const label = sub.readUint24() & 0xfffff;
      sidDisplay = `Label ${label}`;
      addField(children, 'SID (Label)', label, `${label}`, off, 3);
    } else if (sub.remaining >= 4) {
      const off = sub.absoluteOffset;
      const index = sub.readUint32();
      sidDisplay = `Index ${index}`;
      addField(children, 'SID Index', index, `${index}`, off, 4);
    } else if (sub.remaining >= 3) {
      const off = sub.absoluteOffset;
      const label = sub.readUint24() & 0xfffff;
      sidDisplay = `Label ${label}`;
      addField(children, 'SID (Label)', label, `${label}`, off, 3);
    }
    display = `${name}: Flags ${toHex(flags, 2)}, MT-ID ${mtid}, Algorithm ${algo}${sidDisplay ? `, ${sidDisplay}` : ''}`;
  }
  addField(list, name, display, display, tlvStart, 4 + sub.length, children);
}

/** Adj-SID (Type 2) / LAN Adj-SID (Type 3) Sub-TLV (RFC 8665 §6): Flags + Reserved + MT-ID + Weight [+ Neighbor] + SID. */
function decodeAdjSid(sub: PacketReader, list: ParsedField[], tlvStart: number, tlvType: number): void {
  const lan = tlvType === 3;
  const name = lan ? 'LAN Adj-SID Sub-TLV' : 'Adj-SID Sub-TLV';
  const children: ParsedField[] = [];
  let display = bytesToHex(sub.peekBytes(sub.remaining));
  if (sub.remaining >= 4) {
    const flagOff = sub.absoluteOffset;
    const flags = sub.readUint8();
    const reserved = sub.readUint8();
    const mtid = sub.readUint8();
    const weight = sub.readUint8();
    addField(children, 'Flags', flags, `${toHex(flags, 2)} (B:${(flags >>> 7) & 1}, V:${(flags >>> 6) & 1}, L:${(flags >>> 5) & 1}, G:${(flags >>> 4) & 1}, P:${(flags >>> 3) & 1})`, flagOff, 1);
    addField(children, 'Reserved', reserved, toHex(reserved, 2), flagOff + 1, 1);
    addField(children, 'MT ID', mtid, `${mtid}`, flagOff + 2, 1);
    addField(children, 'Weight', weight, `${weight}`, flagOff + 3, 1);
    let neighbor = '';
    if (lan && sub.remaining >= 4) {
      const off = sub.absoluteOffset;
      neighbor = bytesToIPv4(sub.readBytes(4));
      addField(children, 'Neighbor Router ID', neighbor, neighbor, off, 4);
    }
    const vFlag = (flags & 0x40) !== 0;
    const lFlag = (flags & 0x20) !== 0;
    let sidDisplay = '';
    if (vFlag && lFlag && sub.remaining >= 3) {
      const off = sub.absoluteOffset;
      const label = sub.readUint24() & 0xfffff;
      sidDisplay = `Label ${label}`;
      addField(children, 'SID (Label)', label, `${label}`, off, 3);
    } else if (sub.remaining >= 4) {
      const off = sub.absoluteOffset;
      const index = sub.readUint32();
      sidDisplay = `Index ${index}`;
      addField(children, 'SID Index', index, `${index}`, off, 4);
    } else if (sub.remaining >= 3) {
      const off = sub.absoluteOffset;
      const label = sub.readUint24() & 0xfffff;
      sidDisplay = `Label ${label}`;
      addField(children, 'SID (Label)', label, `${label}`, off, 3);
    }
    display = `${name}: Weight ${weight}${neighbor ? `, Neighbor ${neighbor}` : ''}${sidDisplay ? `, ${sidDisplay}` : ''}`;
  }
  addField(list, name, display, display, tlvStart, 4 + sub.length, children);
}

/** Extended Link TLV sub-TLVs (RFC 7684 §3.1 / RFC 8665 §6). */
function decodeExtendedLinkSubTlv(sub: PacketReader, list: ParsedField[], tlvStart: number, tlvType: number): void {
  if (tlvType === 1 || tlvType === 116) {
    decodeSidLabelSubTlv(sub, list, tlvStart, tlvType);
  } else if (tlvType === 2 || tlvType === 3) {
    decodeAdjSid(sub, list, tlvStart, tlvType);
  } else {
    const raw = sub.readBytes(sub.remaining);
    addField(list, `Sub-TLV ${tlvType}`, bytesToHex(raw), `Sub-TLV ${tlvType}: ${bytesToHex(raw)}`, tlvStart, 4 + raw.length);
  }
}

/** Extended Link TLV (RFC 7684 §3.1): Link Type + Reserved + Link ID + Link Data + Sub-TLVs. */
function decodeExtendedLinkTlv(sub: PacketReader, list: ParsedField[], tlvStart: number): void {
  const children: ParsedField[] = [];
  let display = bytesToHex(sub.peekBytes(sub.remaining));
  if (sub.remaining >= 12) {
    const ltOff = sub.absoluteOffset;
    const linkType = sub.readUint8();
    const reserved = sub.readUint24();
    const linkId = bytesToIPv4(sub.readBytes(4));
    const linkData = bytesToIPv4(sub.readBytes(4));
    addField(children, 'Link Type', linkType, `${linkType} (1=P2P, 2=Transit, 3=Stub, 4=Virtual)`, ltOff, 1);
    addField(children, 'Reserved', reserved, toHex(reserved, 6), ltOff + 1, 3);
    addField(children, 'Link ID', linkId, linkId, ltOff + 4, 4);
    addField(children, 'Link Data', linkData, linkData, ltOff + 8, 4);
    forEachTlv(sub, (st, stStart, stSub) => {
      decodeExtendedLinkSubTlv(stSub, children, stStart, st);
    });
    display = `Extended Link TLV: Link Type ${linkType}, ID ${linkId}`;
  }
  addField(list, 'Extended Link TLV', display, display, tlvStart, 4 + sub.length, children);
}

/** TE LSA TLVs (Opaque Type 1, RFC 3630): Router Address / Link TLV. */
function decodeTeLsaTlv(sub: PacketReader, list: ParsedField[], tlvStart: number, tlvType: number): void {
  const name = TE_TLV_NAMES[tlvType] ?? `TE TLV ${tlvType}`;
  const children: ParsedField[] = [];
  let display = bytesToHex(sub.readBytes(sub.remaining));
  sub.seek(0);
  if (tlvType === 1 && sub.remaining >= 4) {
    const off = sub.absoluteOffset;
    const addr = bytesToIPv4(sub.readBytes(4));
    addField(children, 'Router Address', addr, addr, off, 4);
    display = `Router Address: ${addr}`;
  } else if (tlvType === 2) {
    // RFC 3630 §2.5.3: Link TLV contains Sub-TLVs directly (Sub-TLV 1 = Link Type).
    forEachTlv(sub, (st, stStart, stSub) => {
      const stName = TE_LINK_SUBTLV_NAMES[st] ?? `TE Link Sub-TLV ${st}`;
      const stChildren: ParsedField[] = [];
      let stDisplay = bytesToHex(stSub.readBytes(stSub.remaining));
      stSub.seek(0);
      if (st === 1 && stSub.remaining >= 1) {
        const off = stSub.absoluteOffset;
        const linkType = stSub.readUint8();
        stDisplay = `${linkType} (${linkType === 1 ? 'Point-to-Point' : linkType === 2 ? 'Multi-access' : 'Unknown'})`;
        addField(stChildren, 'Link Type', linkType, stDisplay, off, 1);
      } else if ((st === 2 || st === 3 || st === 4) && stSub.remaining >= 4) {
        const off = stSub.absoluteOffset;
        const ip = bytesToIPv4(stSub.readBytes(4));
        stDisplay = ip;
        addField(stChildren, 'Value', ip, ip, off, 4);
      } else if (st === 5 && stSub.remaining >= 4) {
        const off = stSub.absoluteOffset;
        const metric = stSub.readUint32();
        stDisplay = `${metric}`;
        addField(stChildren, 'TE Metric', metric, `${metric}`, off, 4);
      } else if ((st === 6 || st === 7) && stSub.remaining >= 4) {
        const off = stSub.absoluteOffset;
        const bw = stSub.readUint32();
        stDisplay = `Raw: ${toHex(bw, 8)} (IEEE 754 float)`;
        addField(stChildren, 'Bandwidth (raw)', bw, stDisplay, off, 4);
      } else if (st === 8) {
        const parts: string[] = [];
        let i = 0;
        while (stSub.remaining >= 4 && i < 8) {
          const off = stSub.absoluteOffset;
          const bw = stSub.readUint32();
          parts.push(toHex(bw, 8));
          addField(stChildren, `Unreserved BW[p${i}]`, bw, toHex(bw, 8), off, 4);
          i++;
        }
        stDisplay = parts.join(', ');
      } else if (st === 9 && stSub.remaining >= 4) {
        const off = stSub.absoluteOffset;
        const group = stSub.readUint32();
        stDisplay = toHex(group, 8);
        addField(stChildren, 'Administrative Group', group, stDisplay, off, 4);
      }
      addField(children, stName, stDisplay, stDisplay, stStart, 4 + stSub.length, stChildren);
    });
    display = `Link TLV: ${children.length} Sub-TLVs`;
  }
  addField(list, name, display, display, tlvStart, 4 + sub.length, children);
}

/** Opaque LSA (Types 9/10/11): split Link State ID into Opaque Type + Opaque ID and decode TLVs. */
function decodeOpaqueLsaBody(
  body: PacketReader,
  lsIdBytes: Uint8Array,
  lsIdOffset: number,
  list: ParsedField[],
  state: OspfDecodeState,
): void {
  const opaqueType = lsIdBytes[0] ?? 0;
  const opaqueId = (((lsIdBytes[1] ?? 0) << 16) | ((lsIdBytes[2] ?? 0) << 8) | (lsIdBytes[3] ?? 0)) >>> 0;
  addField(list, 'Opaque Type', opaqueType, OPAQUE_TYPE_NAMES[opaqueType] ?? `Opaque Type ${opaqueType}`, lsIdOffset, 1);
  addField(list, 'Opaque ID', opaqueId, toHex(opaqueId, 6), lsIdOffset + 1, 3);
  forEachTlv(body, (tlvType, tlvStart, vSub) => {
    if (opaqueType === 4) {
      decodeRouterInformation(vSub, list, tlvStart, tlvType);
      if (tlvType === 8 || tlvType === 9 || tlvType === 14 || tlvType === 15) state.sr = true;
    } else if (opaqueType === 7) {
      if (tlvType === 1) {
        decodeExtendedPrefixTlv(vSub, list, tlvStart);
        state.sr = true;
      } else if (tlvType === 2) {
        decodeExtendedPrefixRangeTlv(vSub, list, tlvStart);
        state.sr = true;
      } else {
        const raw = vSub.readBytes(vSub.remaining);
        const hex = bytesToHex(raw);
        addField(list, `TLV ${tlvType}`, hex, `TLV ${tlvType}: ${hex.slice(0, 48)}`, tlvStart, 4 + vSub.length);
      }
    } else if (opaqueType === 8) {
      if (tlvType === 1) {
        decodeExtendedLinkTlv(vSub, list, tlvStart);
      } else {
        const raw = vSub.readBytes(vSub.remaining);
        const hex = bytesToHex(raw);
        addField(list, `TLV ${tlvType}`, hex, `TLV ${tlvType}: ${hex.slice(0, 48)}`, tlvStart, 4 + vSub.length);
      }
      state.sr = true;
    } else if (opaqueType === 1) {
      decodeTeLsaTlv(vSub, list, tlvStart, tlvType);
    } else {
      const raw = vSub.readBytes(vSub.remaining);
      addField(list, `TLV ${tlvType}`, bytesToHex(raw), `TLV ${tlvType}: ${bytesToHex(raw)}`, tlvStart, 4 + raw.length);
    }
  });
}

function formatExtAf(af: number): string {
  return af === 0 ? 'IPv4 Unicast (0)' : af === 2 ? 'IPv6 (2)' : `AF ${af}`;
}

/** Extended Prefix sub-TLVs: SID/Label (1), Prefix-SID (2). */
function decodeExtendedPrefixSubTlv(sub: PacketReader, list: ParsedField[], tlvStart: number, tlvType: number): void {
  if (tlvType === 1 || tlvType === 116) {
    decodeSidLabelSubTlv(sub, list, tlvStart, tlvType);
  } else if (tlvType === 2) {
    decodePrefixSid(sub, list, tlvStart, tlvType);
  } else {
    const raw = sub.readBytes(sub.remaining);
    addField(list, `Sub-TLV ${tlvType}`, bytesToHex(raw), `Sub-TLV ${tlvType}: ${bytesToHex(raw)}`, tlvStart, 4 + raw.length);
  }
}

/** Extended Prefix TLV (RFC 7684 §2.1): Route Type + Prefix Length + AF + Flags + Prefix(4B-aligned) + Sub-TLVs. */
function decodeExtendedPrefixTlv(sub: PacketReader, list: ParsedField[], tlvStart: number): void {
  const children: ParsedField[] = [];
  let display = bytesToHex(sub.peekBytes(sub.remaining));
  if (sub.remaining >= 4) {
    const rtOff = sub.absoluteOffset;
    const routeType = sub.readUint8();
    const pLen = sub.readUint8();
    const afi = sub.readUint8();
    const flags = sub.readUint8();
    addField(children, 'Route Type', routeType, `${routeType} (1=Intra, 3=Inter, 5=External, 7=NSSA)`, rtOff, 1);
    addField(children, 'Prefix Length', pLen, `${pLen} bits`, rtOff + 1, 1);
    addField(children, 'Address Family', afi, formatExtAf(afi), rtOff + 2, 1);
    addField(children, 'Flags', flags, `${toHex(flags, 2)} (A:${(flags >>> 7) & 1}, N:${(flags >>> 6) & 1})`, rtOff + 3, 1);
    // For IPv4 unicast the prefix is always encoded as a 32-bit value.
    // The address area is consumed as a 4-byte-aligned block before Sub-TLVs.
    const addrLen = afi === 2 ? 16 : 4;
    if (sub.remaining >= addrLen) {
      const off = sub.absoluteOffset;
      const bytes = sub.readBytes(addrLen);
      const prefix = `${afi === 2 ? bytesToIPv6(bytes) : bytesToIPv4(bytes)}/${pLen}`;
      addField(children, 'Prefix', prefix, prefix, off, addrLen);
      display = `Extended Prefix: ${prefix}`;
    }
    forEachTlv(sub, (st, stStart, stSub) => {
      decodeExtendedPrefixSubTlv(stSub, children, stStart, st);
    });
  }
  addField(list, 'Extended Prefix TLV', display, display, tlvStart, 4 + sub.length, children);
}

/** Extended Prefix Range TLV (RFC 8665 §4): Prefix Length + AF + Range Size + Flags + Reserved + Prefix + Sub-TLVs. */
function decodeExtendedPrefixRangeTlv(sub: PacketReader, list: ParsedField[], tlvStart: number): void {
  const children: ParsedField[] = [];
  let display = bytesToHex(sub.peekBytes(sub.remaining));
  if (sub.remaining >= 12) {
    const o = sub.absoluteOffset;
    const pLen = sub.readUint8();
    const afi = sub.readUint8();
    const rangeSize = sub.readUint16();
    const flags = sub.readUint8();
    const reserved = sub.readUint24();
    const addr = bytesToIPv4(sub.readBytes(4));
    const prefix = `${addr}/${pLen}`;
    addField(children, 'Prefix Length', pLen, `${pLen} bits`, o, 1);
    addField(children, 'Address Family', afi, formatExtAf(afi), o + 1, 1);
    addField(children, 'Range Size', rangeSize, `${rangeSize} prefixes`, o + 2, 2);
    addField(children, 'Flags', flags, `${toHex(flags, 2)} (IA:${(flags >>> 7) & 1})`, o + 4, 1);
    addField(children, 'Reserved', reserved, toHex(reserved, 6), o + 5, 3);
    addField(children, 'Address Prefix', prefix, prefix, o + 8, 4);
    display = `Extended Prefix Range: ${prefix}, ${rangeSize} prefixes`;
    forEachTlv(sub, (st, stStart, stSub) => {
      decodeExtendedPrefixSubTlv(stSub, children, stStart, st);
    });
  }
  addField(list, 'Extended Prefix Range TLV', display, display, tlvStart, 4 + sub.length, children);
}

/** Full LSA body decoding for the LSU message body (RFC 2328 + Opaque). */
function decodeLsaBody(
  lsType: number,
  lsIdBytes: Uint8Array,
  lsIdOffset: number,
  body: PacketReader,
  children: ParsedField[],
  state: OspfDecodeState,
): void {
  if (lsType >= 9 && lsType <= 11) {
    decodeOpaqueLsaBody(body, lsIdBytes, lsIdOffset, children, state);
    return;
  }
  switch (lsType) {
    case 1: { // Router-LSA (RFC 2328 §A.4.2): Flags (1B) + Reserved (1B) + # Links (2B).
      if (body.remaining < 4) break;
      const flagOff = body.absoluteOffset;
      const flags = body.readUint8();
      body.readUint8(); // reserved (0)
      const linkCount = body.readUint16();
      addField(children, 'Flags', flags, `${toHex(flags, 2)} (V:${(flags >>> 2) & 1}, E:${(flags >>> 1) & 1}, B:${flags & 1})`, flagOff, 1);
      addField(children, 'Number of Links', linkCount, `${linkCount}`, flagOff + 2, 2);
      for (let i = 0; i < linkCount && body.remaining >= 12; i++) {
        const lStart = body.absoluteOffset;
        const linkId = bytesToIPv4(body.readBytes(4));
        const linkData = bytesToIPv4(body.readBytes(4));
        const linkType = body.readUint8();
        const tos = body.readUint8();
        const metric = body.readUint16();
        const ltName = linkType === 1 ? 'P2P' : linkType === 2 ? 'Transit' : linkType === 3 ? 'Stub' : linkType === 4 ? 'Virtual' : `Type ${linkType}`;
        const linkChildren: ParsedField[] = [
          { name: 'Link ID', value: linkId, displayValue: linkId, offset: lStart, length: 4 },
          { name: 'Link Data', value: linkData, displayValue: linkData, offset: lStart + 4, length: 4 },
          { name: 'Link Type', value: linkType, displayValue: `${ltName} (${linkType})`, offset: lStart + 8, length: 1 },
          { name: 'Number of TOS', value: tos, displayValue: `${tos}`, offset: lStart + 9, length: 1 },
          { name: 'Metric', value: metric, displayValue: `${metric}`, offset: lStart + 10, length: 2 },
        ];
        // RFC 2328 §A.4.2: each TOS entry is TOS (1B) + 0 (1B) + TOS metric (2B).
        for (let t = 0; t < tos; t++) {
          if (body.remaining < 4) break;
          const tOff = body.absoluteOffset;
          const tosValue = body.readUint8();
          const reservedZero = body.readUint8();
          const tosMetric = body.readUint16();
          linkChildren.push({
            name: `TOS[${t}]`,
            value: tosMetric,
            displayValue: `TOS ${tosValue}, Metric ${tosMetric}`,
            offset: tOff,
            length: 4,
            children: [
              { name: 'TOS', value: tosValue, displayValue: `${tosValue}`, offset: tOff, length: 1 },
              { name: 'Reserved', value: reservedZero, displayValue: toHex(reservedZero, 2), offset: tOff + 1, length: 1 },
              { name: 'TOS Metric', value: tosMetric, displayValue: `${tosMetric}`, offset: tOff + 2, length: 2 },
            ],
          });
        }
        addField(
          children,
          `Link[${i}]`,
          linkId,
          `${ltName}: ID ${linkId}, Data ${linkData}, Metric ${metric}${tos > 0 ? `, ${tos} TOS metric(s)` : ''}`,
          lStart,
          body.absoluteOffset - lStart,
          linkChildren,
        );
      }
      break;
    }
    case 2: { // Network-LSA: mask + attached routers.
      if (body.remaining < 4) break;
      const mOff = body.absoluteOffset;
      const mask = bytesToIPv4(body.readBytes(4));
      addField(children, 'Network Mask', mask, mask, mOff, 4);
      const routers: ParsedField[] = [];
      while (body.remaining >= 4) {
        const off = body.absoluteOffset;
        const r = bytesToIPv4(body.readBytes(4));
        addField(routers, `Attached Router[${routers.length}]`, r, r, off, 4);
      }
      const firstRouter = routers[0];
      if (firstRouter) {
        addField(children, 'Attached Routers', routers.map((f) => String(f.value)).join(', '), `${routers.length} routers`, firstRouter.offset, routers.length * 4, routers);
      }
      break;
    }
    case 3:
    case 4: { // Summary-LSA / ASBR-Summary-LSA (RFC 2328 §A.4.4): mask (4B) + 0 (1B) + metric (3B).
      if (body.remaining < 8) break;
      const mOff = body.absoluteOffset;
      const mask = bytesToIPv4(body.readBytes(4));
      const metric = body.readUint32() & 0xffffff;
      addField(children, 'Network Mask', mask, mask, mOff, 4);
      addField(children, 'Metric', metric, `${metric}`, mOff + 5, 3);
      // RFC 2328 §A.4.4: optional TOS entries are TOS (1B) + TOS metric (3B).
      let tosIndex = 0;
      while (body.remaining >= 4) {
        const tOff = body.absoluteOffset;
        const tosValue = body.readUint8();
        const tosMetric = body.readUint24();
        addField(children, `TOS[${tosIndex}]`, tosMetric, `TOS ${tosValue}, Metric ${tosMetric}`, tOff, 4, [
          { name: 'TOS', value: tosValue, displayValue: `${tosValue}`, offset: tOff, length: 1 },
          { name: 'TOS Metric', value: tosMetric, displayValue: `${tosMetric}`, offset: tOff + 1, length: 3 },
        ]);
        tosIndex++;
      }
      break;
    }
    case 5:
    case 7: { // AS-External-LSA / NSSA-LSA (RFC 2328 §A.4.5): mask (4B) + [E(1b)|0(7b)|Metric(24b)] (4B) + FwdAddr (4B) + Tag (4B) = 16B.
      if (body.remaining < 16) break;
      const mOff = body.absoluteOffset;
      const mask = bytesToIPv4(body.readBytes(4));
      const eMetric = body.readUint32();
      const eBit = (eMetric >>> 31) & 1;
      const metric = eMetric & 0xffffff;
      const fwdAddr = bytesToIPv4(body.readBytes(4));
      const tag = body.readUint32();
      addField(children, 'Network Mask', mask, mask, mOff, 4);
      addField(children, 'External Metric Type (E-bit)', eBit, eBit ? 'Type 2 (E=1)' : 'Type 1 (E=0)', mOff + 4, 1, [
        { name: 'E-bit', value: eBit, displayValue: `${eBit}`, offset: mOff + 4, length: 1, bitOffset: 0, bitLength: 1 },
      ]);
      addField(children, 'Metric', metric, `${metric}`, mOff + 5, 3);
      addField(children, 'Forwarding Address', fwdAddr, fwdAddr, mOff + 8, 4);
      addField(children, 'External Route Tag', tag, `${tag} (${toHex(tag, 8)})`, mOff + 12, 4);
      // RFC 2328 §A.4.5: additional TOS records are E(1b)+TOS(7b), TOS metric (3B),
      // Forwarding Address (4B), External Route Tag (4B) = 12 bytes.
      let tosIndex = 0;
      while (body.remaining >= 12) {
        const tOff = body.absoluteOffset;
        const eTos = body.readUint8();
        const extraEBit = (eTos >>> 7) & 1;
        const tosValue = eTos & 0x7f;
        const tosMetric = body.readUint24();
        const tosFwd = bytesToIPv4(body.readBytes(4));
        const tosTag = body.readUint32();
        addField(children, `TOS[${tosIndex}]`, tosMetric, `E-bit ${extraEBit}, TOS ${tosValue}, Metric ${tosMetric}`, tOff, 12, [
          { name: 'E-bit', value: extraEBit, displayValue: `${extraEBit}`, offset: tOff, length: 1, bitOffset: 0, bitLength: 1 },
          { name: 'TOS', value: tosValue, displayValue: `${tosValue}`, offset: tOff, length: 1 },
          { name: 'TOS Metric', value: tosMetric, displayValue: `${tosMetric}`, offset: tOff + 1, length: 3 },
          { name: 'Forwarding Address', value: tosFwd, displayValue: tosFwd, offset: tOff + 4, length: 4 },
          { name: 'External Route Tag', value: tosTag, displayValue: `${tosTag} (${toHex(tosTag, 8)})`, offset: tOff + 8, length: 4 },
        ]);
        tosIndex++;
      }
      break;
    }
    default:
      break;
  }
}

/** LSU: Number of LSAs + full LSA decode (20B header + createSubReader(len - 20) body). */
function parseOspfLsu(sub: PacketReader, list: ParsedField[], state: OspfDecodeState): number {
  if (sub.remaining < 4) return 0;
  const numOff = sub.absoluteOffset;
  const numLsas = sub.readUint32();
  addField(list, 'Number of LSAs', numLsas, `${numLsas} LSAs`, numOff, 4);
  const lsas: ParsedField[] = [];
  for (let i = 0; i < numLsas && sub.remaining >= 20; i++) {
    const lsaStart = sub.absoluteOffset;
    const lsAge = sub.readUint16();
    const options = sub.readUint8();
    const lsType = sub.readUint8();
    const lsIdBytes = sub.readBytes(4);
    const lsId = bytesToIPv4(lsIdBytes);
    const advRtr = bytesToIPv4(sub.readBytes(4));
    const lsSeq = sub.readUint32();
    const cksum = sub.readUint16();
    const lsaLength = sub.readUint16();
    const typeName = OSPF_LSA_TYPES[lsType] ?? `Type ${lsType}`;
    const children: ParsedField[] = [
      { name: 'LS Age', value: lsAge, displayValue: `${lsAge} seconds`, offset: lsaStart, length: 2 },
      makeOspfOptionsField('Options', options, lsaStart + 2),
      { name: 'LS Type', value: lsType, displayValue: `${typeName} (${lsType})`, offset: lsaStart + 3, length: 1 },
      { name: 'Link State ID', value: lsId, displayValue: lsId, offset: lsaStart + 4, length: 4 },
      { name: 'Advertising Router', value: advRtr, displayValue: advRtr, offset: lsaStart + 8, length: 4 },
      { name: 'LS Sequence Number', value: lsSeq, displayValue: toHex(lsSeq, 8), offset: lsaStart + 12, length: 4 },
      { name: 'LS Checksum', value: cksum, displayValue: toHex(cksum, 4), offset: lsaStart + 16, length: 2 },
      { name: 'Length', value: lsaLength, displayValue: `${lsaLength} bytes`, offset: lsaStart + 18, length: 2 },
    ];
    // LSA body is length-delimited: createSubReader(length - 20) keeps every
    // decode inside THIS LSA, never the next header.
    const body = sub.createSubReader(Math.max(0, lsaLength - 20));
    decodeLsaBody(lsType, lsIdBytes, lsaStart + 4, body, children, state);
    lsas.push({
      name: `LSA[${i}]: ${typeName}`,
      value: lsId,
      displayValue: `${typeName}, ID: ${lsId}, Adv: ${advRtr}, Len: ${lsaLength} bytes`,
      offset: lsaStart,
      length: 20 + body.length,
      children,
    });
  }
  const firstLsa = lsas[0];
  if (firstLsa) {
    addField(list, 'Link State Updates (LSAs)', `${lsas.length} LSAs`, `${lsas.length} LSAs`, firstLsa.offset, lsas.reduce((acc, l) => acc + l.length, 0), lsas);
  }
  return lsas.length;
}

/** 20-byte LSA headers (DD / LSAck). */
function parseLsaHeaders(sub: PacketReader, list: ParsedField[]): void {
  const lsas: ParsedField[] = [];
  while (sub.remaining >= 20) {
    const lsaStart = sub.absoluteOffset;
    const lsAge = sub.readUint16();
    const options = sub.readUint8();
    const lsType = sub.readUint8();
    const lsId = bytesToIPv4(sub.readBytes(4));
    const advRtr = bytesToIPv4(sub.readBytes(4));
    const lsSeq = sub.readUint32();
    const cksum = sub.readUint16();
    const lsaLength = sub.readUint16();
    const typeName = OSPF_LSA_TYPES[lsType] ?? `Type ${lsType}`;
    lsas.push({
      name: `LSA Header: ${typeName}`,
      value: lsId,
      displayValue: `${typeName}, ID: ${lsId}, Adv: ${advRtr}, Age: ${lsAge}s`,
      offset: lsaStart,
      length: 20,
      children: [
        { name: 'LS Age', value: lsAge, displayValue: `${lsAge} seconds`, offset: lsaStart, length: 2 },
        makeOspfOptionsField('Options', options, lsaStart + 2),
        { name: 'LS Type', value: lsType, displayValue: `${typeName} (${lsType})`, offset: lsaStart + 3, length: 1 },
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
    addField(list, 'LSA Headers', `${lsas.length} LSA Headers`, `${lsas.length} LSA Headers`, firstHeader.offset, lsas.length * 20, lsas);
  }
}

/** OSPFv2 (IP Proto 89). OSPFv3 packets are handed over to the ospfv3 parser. */
export function parseOSPF(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 16) return null;
  const version = reader.peekUint8();
  if (version === 3) {
    const forked = reader.fork();
    const res = registry.parseLayer('ospfv3', forked, context);
    if (res) {
      reader.adopt(forked);
      return res;
    }
    return null;
  }
  if (version !== 2 || reader.remaining < 24) return null;
  const startCursor = reader.cursor;
  const startOffset = reader.absoluteOffset;

  reader.fieldUint8('OSPF Version', {
    displayValue: (val) => `OSPFv2 (${val})`,
    description: 'OSPF version (2 for OSPFv2)',
  });
  const msgType = reader.fieldUint8('Message Type', {
    displayValue: (val) => `${OSPF_MESSAGE_TYPES[val] ?? 'Unknown'} (${val})`,
    description: '1=Hello, 2=DD, 3=LSR, 4=LSU, 5=LSAck',
  });
  const packetLength = reader.fieldUint16('Packet Length', {
    displayValue: (val) => `${val} bytes`,
    description: 'Total OSPF packet length, including the 24-byte header',
  });
  const routerId = reader.fieldIPv4('Source OSPF Router ID');
  const areaId = reader.fieldIPv4('Area ID');
  const checksum = reader.fieldUint16('Checksum', { displayValue: (val) => toHex(val, 4) });
  const ckField = reader.fields[reader.fields.length - 1];
  const auType = reader.fieldUint16('Auth Type', {
    displayValue: (val) => `${OSPF_AUTH_TYPES[val] ?? 'Unknown'} (${val})`,
  });

  // Authentication: real bytes for AuType 0/1, structured Key ID / Auth Data
  // Len / Crypto Sequence Number for AuType 2 (fixes the legacy '0x08' bug).
  const authOff = reader.absoluteOffset;
  const authBytes = reader.readBytes(8);
  if (auType === 2) {
    const b0 = authBytes[0] ?? 0;
    const b1 = authBytes[1] ?? 0;
    const keyId = authBytes[2] ?? 0;
    const authLen = authBytes[3] ?? 0;
    const cryptoSeq = ((((authBytes[4] ?? 0) << 24) >>> 0) | ((authBytes[5] ?? 0) << 16) | ((authBytes[6] ?? 0) << 8) | (authBytes[7] ?? 0)) >>> 0;
    const rsv = ((b0 << 8) | b1) >>> 0;
    reader.customField('Authentication (MD5)', authBytes, `Key ID: ${keyId}, Auth Data Len: ${authLen}, Crypto Sequence Number: ${toHex(cryptoSeq, 8)}`, authOff, 8, {
      children: [
        { name: 'Reserved', value: rsv, displayValue: toHex(rsv, 4), offset: authOff, length: 2 },
        { name: 'Key ID', value: keyId, displayValue: `${keyId}`, offset: authOff + 2, length: 1 },
        { name: 'Auth Data Len', value: authLen, displayValue: `${authLen} bytes`, offset: authOff + 3, length: 1 },
        { name: 'Crypto Sequence Number', value: cryptoSeq, displayValue: toHex(cryptoSeq, 8), offset: authOff + 4, length: 4 },
      ],
    });
  } else if (auType === 1) {
    let password = bytesToString(authBytes);
    while (password.length > 0 && password.charCodeAt(password.length - 1) === 0) password = password.slice(0, -1);
    reader.customField('Authentication (Simple Password)', authBytes, `Password: ${password.length > 0 ? password : bytesToHex(authBytes)}`, authOff, 8, {
      description: 'Simple password, padded with zeros to 8 bytes',
    });
  } else {
    reader.customField('Authentication (Null)', authBytes, bytesToHex(authBytes), authOff, 8, {
      description: 'Null authentication: all zeros',
    });
  }

  // Checksum verification: AuType 0/1 only (AuType 2 packets carry 0x0000).
  const ckStatus = verifyOspfChecksum(reader, startCursor, packetLength, checksum);
  if (ckField) ckField.checksumStatus = ckStatus;

  const msgTypeName = OSPF_MESSAGE_TYPES[msgType] ?? `Type ${msgType}`;
  let summary = `OSPFv2 ${msgTypeName}, Router ID: ${routerId}, Area: ${areaId}`;
  const fields: ParsedField[] = [];
  // Body is bounded by createSubReader(packetLength - 24): a trailing MD5
  // Authentication Digest can never be parsed as fake Neighbors/LSRs/LSAs.
  const body = reader.createSubReader(Math.max(0, packetLength - 24));
  const state: OspfDecodeState = { sr: false };
  switch (msgType) {
    case 1:
      parseOspfHello(body, fields);
      break;
    case 2:
      parseOspfDd(body, fields);
      break;
    case 3:
      parseOspfLsr(body, fields);
      break;
    case 4:
      summary = `OSPFv2 LSU, ${parseOspfLsu(body, fields, state)} LSAs decoded, Router ID: ${routerId}`;
      break;
    case 5:
      parseLsaHeaders(body, fields);
      break;
    default:
      break;
  }
  // Trailing MD5 Authentication Digest (AuType 2, 16 bytes after the packet).
  if (auType === 2 && reader.remaining >= 16) {
    const dOff = reader.absoluteOffset;
    const digest = reader.readBytes(16);
    fields.push({ name: 'MD5 Authentication Digest', value: bytesToHex(digest), displayValue: bytesToHex(digest), offset: dOff, length: 16 });
  }

  const totalLen = reader.absoluteOffset - startOffset;
  const docKey = state.sr ? 'cd_feature_segment_routing_message_OSPF' : `cd_feature_ospf_message_${OSPF_DOCKEY_SUBTYPES[msgType] ?? 'general'}`;
  context.metadata['ospf'] = { routerId, areaId, messageCount: msgType };
  return {
    id: `layer_ospf_${startOffset}`,
    protocol: 'OSPFv2',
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

const OSPF_DOCKEY_SUBTYPES: Record<number, string> = {
  1: 'hello',
  2: 'dd',
  3: 'lsr',
  4: 'lsu',
  5: 'lsack',
};

/** Hello: mask, timers, options, DR/BDR, active neighbors. */
function parseOspfHello(body: PacketReader, list: ParsedField[]): void {
  if (body.remaining < 20) {
    const rawOff = body.absoluteOffset;
    const raw = body.readBytes(body.remaining);
    if (raw.length > 0) addField(list, 'Raw Hello Data', bytesToHex(raw), bytesToHex(raw), rawOff, raw.length);
    return;
  }
  const mask = bytesToIPv4(body.readBytes(4));
  const helloOff = body.absoluteOffset;
  const helloInterval = body.readUint16();
  const optOff = body.absoluteOffset;
  const options = body.readUint8();
  const priority = body.readUint8();
  const deadInterval = body.readUint32() >>> 0;
  const dr = bytesToIPv4(body.readBytes(4));
  const bdr = bytesToIPv4(body.readBytes(4));
  addField(list, 'Network Mask', mask, mask, helloOff - 4, 4);
  addField(list, 'Hello Interval', helloInterval, `${helloInterval} seconds`, helloOff, 2);
  list.push(makeOspfOptionsField('Options', options, optOff));
  addField(list, 'Router Priority', priority, `${priority}`, optOff + 1, 1);
  addField(list, 'Router Dead Interval', deadInterval, `${deadInterval} seconds`, optOff + 2, 4);
  addField(list, 'Designated Router (DR)', dr, dr, optOff + 6, 4);
  addField(list, 'Backup Designated Router (BDR)', bdr, bdr, optOff + 10, 4);
  const neighbors: ParsedField[] = [];
  while (body.remaining >= 4) {
    const off = body.absoluteOffset;
    const nId = bytesToIPv4(body.readBytes(4));
    addField(neighbors, `Active Neighbor[${neighbors.length}]`, nId, nId, off, 4);
  }
  const firstNeighbor = neighbors[0];
  if (firstNeighbor) {
    addField(list, 'Active Neighbors', neighbors.map((f) => String(f.value)).join(', '), `${neighbors.length} active neighbors`, firstNeighbor.offset, neighbors.length * 4, neighbors);
  }
}

/** DD: MTU, options, I/M/MS flags, sequence number + LSA headers. */
function parseOspfDd(body: PacketReader, list: ParsedField[]): void {
  if (body.remaining < 8) {
    const rawOff = body.absoluteOffset;
    const raw = body.readBytes(body.remaining);
    if (raw.length > 0) addField(list, 'Raw DD Data', bytesToHex(raw), bytesToHex(raw), rawOff, raw.length);
    return;
  }
  const mtuOff = body.absoluteOffset;
  const mtu = body.readUint16();
  const optOff = body.absoluteOffset;
  const options = body.readUint8();
  const flagsOff = body.absoluteOffset;
  const flags = body.readUint8();
  const seq = body.readUint32() >>> 0;
  addField(list, 'Interface MTU', mtu, `${mtu} bytes`, mtuOff, 2);
  list.push(makeOspfOptionsField('Options', options, optOff));
  addField(list, 'DD Flags', flags, `Init(I)=${(flags >>> 2) & 1}, More(M)=${(flags >>> 1) & 1}, Master/Slave(MS)=${flags & 1}`, flagsOff, 1, [
    { name: 'Init (I)', value: (flags >>> 2) & 1, displayValue: ((flags >>> 2) & 1) === 1 ? '1 (Initial DD packet)' : '0', offset: flagsOff, length: 1, bitOffset: 5, bitLength: 1 },
    { name: 'More (M)', value: (flags >>> 1) & 1, displayValue: `${(flags >>> 1) & 1}`, offset: flagsOff, length: 1, bitOffset: 6, bitLength: 1 },
    { name: 'Master/Slave (MS)', value: flags & 1, displayValue: (flags & 1) === 1 ? '1 (Master)' : '0 (Slave)', offset: flagsOff, length: 1, bitOffset: 7, bitLength: 1 },
  ]);
  addField(list, 'DD Sequence Number', seq, toHex(seq, 8), flagsOff + 1, 4);
  parseLsaHeaders(body, list);
}

/** LSR: 12-byte entries (LS Type + Link State ID + Advertising Router). */
function parseOspfLsr(body: PacketReader, list: ParsedField[]): void {
  const reqs: ParsedField[] = [];
  while (body.remaining >= 12) {
    const lsrStart = body.absoluteOffset;
    const lsType = body.readUint32() >>> 0;
    const lsId = bytesToIPv4(body.readBytes(4));
    const advRtr = bytesToIPv4(body.readBytes(4));
    const typeName = OSPF_LSA_TYPES[lsType] ?? `Type ${lsType}`;
    reqs.push({
      name: `LSR Request[${reqs.length}]`,
      value: lsId,
      displayValue: `${typeName}, Link State ID: ${lsId}, Adv Router: ${advRtr}`,
      offset: lsrStart,
      length: 12,
      children: [
        { name: 'LS Type', value: lsType, displayValue: `${typeName} (${lsType})`, offset: lsrStart, length: 4 },
        { name: 'Link State ID', value: lsId, displayValue: lsId, offset: lsrStart + 4, length: 4 },
        { name: 'Advertising Router', value: advRtr, displayValue: advRtr, offset: lsrStart + 8, length: 4 },
      ],
    });
  }
  const firstReq = reqs[0];
  if (firstReq) {
    addField(list, 'Link State Requests', reqs.map((f) => f.displayValue ?? '').join('; '), `${reqs.length} requests`, firstReq.offset, reqs.length * 12, reqs);
  }
}

// Register OSPF (IP Protocol 89); OSPFv3 dispatches via registry name 'ospfv3'.
registry.register('ospf', parseOSPF, ['ospfv2']);
registry.registerIpProto(89, 'ospf');
