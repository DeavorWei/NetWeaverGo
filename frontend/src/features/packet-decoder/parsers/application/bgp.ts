// Packet Decoder - BGP parser (application/bgp.ts).
// Huawei《报文详细介绍》alignment: BGP 报文格式 (OPEN / UPDATE / NOTIFICATION / KEEPALIVE /
// ROUTE-REFRESH / CAPABILITY), RFC 4271 / RFC 2918 / RFC 4760 / RFC 4360 / RFC 6514 (NG MVPN) /
// RFC 7432 (EVPN) / RFC 8669 + RFC 9252 (BGP-PREFIX-SID & SRv6 Services) / RFC 9072 (Extended OPEN) /
// RFC 9234 (OTC).

import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToMac, toHex } from '../../engine/utils';
import { parseEVPNEntries } from './evpn';

const BGP_MESSAGE_TYPES: Record<number, string> = {
  1: 'OPEN',
  2: 'UPDATE',
  3: 'NOTIFICATION',
  4: 'KEEPALIVE',
  5: 'ROUTE-REFRESH',
  6: 'CAPABILITY',
};

const BGP_ERROR_CODES: Record<number, { name: string; subcodes: Record<number, string> }> = {
  1: {
    name: 'Message Header Error',
    subcodes: { 1: 'Connection Not Synchronized', 2: 'Bad Message Length', 3: 'Bad Message Type' },
  },
  2: {
    name: 'OPEN Message Error',
    subcodes: {
      1: 'Unsupported Version Number',
      2: 'Bad Peer AS',
      3: 'Bad BGP Identifier',
      4: 'Unsupported Optional Parameter',
      5: 'Authentication Failure',
      6: 'Unacceptable Hold Time',
      7: 'Unsupported Capability',
    },
  },
  3: {
    name: 'UPDATE Message Error',
    subcodes: {
      1: 'Malformed Attribute List',
      2: 'Unrecognized Well-known Attribute',
      3: 'Missing Well-known Attribute',
      4: 'Attribute Flags Error',
      5: 'Attribute Length Error',
      6: 'Invalid ORIGIN Attribute',
      7: 'AS Routing Loop',
      8: 'Invalid NEXT_HOP Attribute',
      9: 'Optional Attribute Error',
      10: 'Invalid Network Field',
      11: 'Malformed AS_PATH',
    },
  },
  4: { name: 'Hold Timer Expired', subcodes: { 0: 'Unspecified' } },
  5: {
    name: 'Finite State Machine Error',
    subcodes: {
      0: 'Unspecified',
      1: 'Unexpected Message in OpenSent State',
      2: 'Unexpected Message in OpenConfirm State',
      3: 'Unexpected Message in Established State',
    },
  },
  6: {
    name: 'Cease',
    subcodes: {
      1: 'Maximum Number of Prefixes Reached',
      2: 'Administrative Shutdown',
      3: 'Peer De-configured',
      4: 'Administrative Reset',
      5: 'Connection Rejected',
      6: 'Other Configuration Change',
      7: 'Connection Collision Resolution',
      8: 'Out of Resources',
      9: 'BFD Down',
    },
  },
};

/**
 * Attribute Type Codes.
 * Audit fix: 35 = ONLY_TO_CUSTOMER (RFC 9234) and 40 = BGP-PREFIX-SID
 * (RFC 8669 / SRv6 Service TLVs RFC 9252) - the legacy table mapped 35 to
 * BGP-PREFIX-SID, which is wrong.
 */
const BGP_ATTR_TYPES: Record<number, string> = {
  1: 'ORIGIN',
  2: 'AS_PATH',
  3: 'NEXT_HOP',
  4: 'MULTI_EXIT_DISC (MED)',
  5: 'LOCAL_PREF',
  6: 'ATOMIC_AGGREGATE',
  7: 'AGGREGATOR',
  8: 'COMMUNITIES',
  9: 'ORIGINATOR_ID',
  10: 'CLUSTER_LIST',
  14: 'MP_REACH_NLRI',
  15: 'MP_UNREACH_NLRI',
  16: 'EXTENDED_COMMUNITIES',
  17: 'AS4_PATH',
  18: 'AS4_AGGREGATOR',
  22: 'PMSI_TUNNEL',
  23: 'TUNNEL_ENCAPSULATION',
  26: 'AIGP',
  29: 'BGP-LS',
  32: 'LARGE_COMMUNITY',
  35: 'ONLY_TO_CUSTOMER (OTC)',
  40: 'BGP-PREFIX-SID',
};

const AFI_NAMES: Record<number, string> = {
  1: 'IPv4 (1)',
  2: 'IPv6 (2)',
  25: 'L2VPN (25)',
  16388: 'BGP-LS (16388)',
};

const SAFI_NAMES: Record<number, string> = {
  1: 'Unicast (1)',
  2: 'Multicast (2)',
  4: 'Labeled Unicast (4)',
  5: 'NG MVPN / MCAST-VPN (5)',
  65: 'VPLS (65)',
  70: 'EVPN (70)',
  128: 'MPLS-labeled VPN (128)',
  129: 'NG MVPN / MCAST-VPN (129)',
};

/** PMSI Tunnel Types (RFC 6514 section 6, BIER = RFC 8296). */
const PMSI_TUNNEL_TYPES: Record<number, string> = {
  0: 'No Tunneling (0)',
  1: 'RSVP-TE P2MP LSP (1)',
  2: 'mLDP P2MP LSP (2)',
  3: 'PIM-SSM Tree (3)',
  4: 'PIM-SM Tree (4)',
  5: 'BIDIR-PIM Tree (5)',
  6: 'Ingress Replication (6)',
  7: 'mLDP MP2MP LSP (7)',
  8: 'Transport Tunnel (8)',
  9: 'Reserved (9)',
  10: 'Assisted Replication (10)',
  11: 'BIER (11)',
  12: 'SR P2MP LSP (12)',
  13: 'SR P2MP Policy (13)',
};

/** MCAST-VPN NLRI Route Types (RFC 6514 section 4.6, Huawei NG MVPN). */
const MCAST_VPN_ROUTE_TYPES: Record<number, string> = {
  1: 'Intra-AS I-PMSI A-D Route',
  2: 'Inter-AS I-PMSI A-D Route',
  3: 'S-PMSI A-D Route',
  4: 'Leaf A-D Route',
  5: 'Source Active A-D Route',
  6: 'Shared Tree Join Route',
  7: 'Source Tree Join Route',
};

const SEGMENT_TYPES: Record<number, string> = {
  1: 'AS_SET',
  2: 'AS_SEQUENCE',
  3: 'AS_CONFED_SEQUENCE',
  4: 'AS_CONFED_SET',
};

const ENCAP_NAMES: Record<number, string> = {
  0: 'Reserved', 1: 'VXLAN', 2: 'NVGRE', 3: 'MPLS', 4: 'GRE', 5: 'L2TPv3',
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

/** Unsigned 32-bit read from a byte array (fixes all signed-shift bugs with >>> 0). */
function u32At(bytes: Uint8Array, i: number): number {
  return ((((bytes[i] ?? 0) << 24) >>> 0) | (((bytes[i + 1] ?? 0) << 16) >>> 0) | (((bytes[i + 2] ?? 0) << 8) >>> 0) | ((bytes[i + 3] ?? 0) >>> 0)) >>> 0;
}

/**
 * Parse one IP prefix: 1 octet prefix length (bits) + ceil(bits / 8) address bytes.
 * ALWAYS takes an explicit AFI (1 = IPv4, 2 = IPv6) so IPv6 prefixes <= /32
 * (like 2001:db8::/32) are never formatted as IPv4.
 */
function parseIpPrefix(reader: PacketReader, afi: number): { prefix: string; offset: number; lengthBytes: number; bitLength: number } | null {
  if (reader.remaining < 1) return null;
  const offset = reader.absoluteOffset;
  const bitLen = reader.readUint8();
  const byteLen = Math.ceil(bitLen / 8);
  if (reader.remaining < byteLen) return null;
  const bytes = reader.readBytes(byteLen);
  const isV6 = afi === 2;
  const padded = isV6 ? new Uint8Array(16) : new Uint8Array(4);
  padded.set(bytes.subarray(0, padded.length));
  const prefix = `${isV6 ? bytesToIPv6(padded) : bytesToIPv4(padded)}/${bitLen}`;
  return { prefix, offset, lengthBytes: 1 + byteLen, bitLength: bitLen };
}

/** Auto-detect 4-byte vs 2-byte AS numbers by walking the whole AS_PATH. */
function detectAsSize(val: Uint8Array): number {
  for (const size of [4, 2]) {
    let cur = 0;
    let ok = true;
    while (cur < val.length) {
      if (cur + 2 > val.length) {
        ok = false;
        break;
      }
      const segLen = val[cur + 1] ?? 0;
      cur += 2 + segLen * size;
      if (cur > val.length) {
        ok = false;
        break;
      }
    }
    if (ok && cur === val.length) return size;
  }
  return 2;
}

/** Format AS_PATH / AS4_PATH with per-segment decode. */
function formatAsPath(val: Uint8Array, list: ParsedField[], offset: number, forcedAsSize?: number): string {
  if (val.length === 0) return 'Empty AS_PATH';
  const asSize = forcedAsSize ?? detectAsSize(val);
  const parts: string[] = [];
  let cur = 0;
  while (cur < val.length) {
    if (cur + 2 > val.length) break;
    const segType = val[cur] ?? 0;
    const segLen = val[cur + 1] ?? 0;
    const segName = SEGMENT_TYPES[segType] ?? `Type ${segType}`;
    const asList: number[] = [];
    const segStart = cur;
    cur += 2;
    for (let i = 0; i < segLen && cur + asSize <= val.length; i++) {
      asList.push(asSize === 4 ? u32At(val, cur) : (((val[cur] ?? 0) << 8) | (val[cur + 1] ?? 0)) >>> 0);
      cur += asSize;
    }
    parts.push(`${segName}: [${asList.join(' ')}]`);
    addField(list, segName, asList.join(' '), `${segName}: [${asList.join(' ')}] (${asSize}-byte ASN)`, offset + segStart, 2 + asList.length * asSize);
  }
  return parts.join(', ');
}

/** Decode EXTENDED_COMMUNITIES (RFC 4360) incl. EVPN (RFC 9136), Color & Encap (RFC 9012). */
function formatExtendedCommunities(val: Uint8Array, absBase: number, list: ParsedField[]): string {
  const parts: string[] = [];
  for (let i = 0; i + 8 <= val.length; i += 8) {
    const hi = val[i] ?? 0;
    const lo = val[i + 1] ?? 0;
    const v = val.subarray(i + 2, i + 8);
    const v0 = v[0] ?? 0;
    const v1 = v[1] ?? 0;
    const v2 = v[2] ?? 0;
    const v3 = v[3] ?? 0;
    const v4 = v[4] ?? 0;
    const v5 = v[5] ?? 0;
    const off = absBase + i + 2;
    let name = `Ext-Comm ${toHex(hi, 2)}/${toHex(lo, 2)}`;
    let display = bytesToHex(v);
    if (lo === 0x02 || lo === 0x03) {
      name = lo === 0x02 ? 'Route Target' : 'Route Origin';
      if (hi === 0x00) display = `${(v0 << 8) | v1}:${u32At(v, 2)}`;
      else if (hi === 0x01) display = `${bytesToIPv4(v.subarray(0, 4))}:${(v4 << 8) | v5}`;
      else if (hi === 0x02) display = `${u32At(v, 0)}:${(v4 << 8) | v5}`;
    } else if (hi === 0x06) {
      // EVPN extended communities (RFC 9136).
      if (lo === 0x00) {
        name = 'MAC Mobility';
        display = `Sequence Number: ${u32At(v, 2)}`;
      } else if (lo === 0x01) {
        name = 'ESI Label';
        // RFC 7432 section 7.5: Flags (1B) + Reserved (1B) + Reserved (1B)
        // + ESI Label (3B). The MPLS-style 20-bit label occupies value[3..5]
        // (value[2] is Reserved, not part of the label).
        const raw = ((v3 << 16) | (v4 << 8) | v5) >>> 0;
        display = `ESI Label: ${raw >>> 4}, Flags: ${toHex(v0, 2)}, Reserved: ${toHex((v1 << 8) | v2, 4)}`;
      } else if (lo === 0x02) {
        name = 'ES-Import Route Target';
        display = bytesToMac(v.subarray(0, 6));
      } else if (lo === 0x03) {
        name = 'Routers MAC';
        display = bytesToMac(v.subarray(0, 6));
      } else if (lo === 0x04) {
        // RFC 8214 section 3.1: Control Flags (2B) + L2 MTU (2B) + Reserved (2B).
        name = 'EVPN Layer 2 Attributes';
        const controlFlags = (v0 << 8) | v1;
        const l2Mtu = (v2 << 8) | v3;
        const reserved = (v4 << 8) | v5;
        const bits: string[] = [];
        if ((controlFlags & 0x0001) !== 0) bits.push('B');
        if ((controlFlags & 0x0002) !== 0) bits.push('P');
        if ((controlFlags & 0x0004) !== 0) bits.push('C');
        display = `Control Flags: ${toHex(controlFlags, 4)}${bits.length > 0 ? ` (${bits.join(', ')})` : ''}, L2 MTU: ${l2Mtu}, Reserved: ${toHex(reserved, 4)}`;
      }
    } else if (lo === 0x0b) {
      name = 'Color';
      display = `CO: ${(v0 & 0xc0) >>> 6}, Color: ${u32At(v, 2)}`;
    } else if (lo === 0x0c) {
      name = 'Encapsulation';
      // RFC 9012 section 4.1: the last two octets of the value encode the
      // Tunnel Type (value[4..5]); the preceding four octets are Reserved.
      const tunnelType = (v4 << 8) | v5;
      display = `Encap Type: ${ENCAP_NAMES[tunnelType] ?? tunnelType}`;
    }
    parts.push(`${name}: ${display}`);
    addField(list, name, display, `${name}: ${display}`, off, 6);
  }
  return parts.join('; ');
}

/** Decode PMSI_TUNNEL (RFC 6514 section 6): Flags, Tunnel Type 0-11, 3B label, Tunnel ID. */
function formatPmsiTunnel(sub: PacketReader, list: ParsedField[]): string {
  if (sub.remaining < 5) return bytesToHex(sub.readBytes(sub.remaining));
  const flagsOff = sub.absoluteOffset;
  const flags = sub.readUint8();
  const tType = sub.readUint8();
  const lblOff = sub.absoluteOffset;
  const lblRaw = sub.readUint24();
  const label = lblRaw >>> 4;
  const tunIdOff = sub.absoluteOffset;
  const tName = PMSI_TUNNEL_TYPES[tType] ?? `Tunnel Type ${tType}`;
  // RFC 6514 section 5: bit 0 (LSB) is the Leaf Information Required (L) bit.
  const leafRequired = (flags & 0x01) !== 0 ? 1 : 0;
  addField(list, 'PMSI Flags', flags, `${toHex(flags, 2)} (Bit 0 - Leaf Info required: ${leafRequired})`, flagsOff, 1);
  addField(list, 'Tunnel Type', tType, tName, flagsOff + 1, 1);
  addField(list, 'MPLS Label', label, `${label} (raw 24-bit: ${lblRaw})`, lblOff, 3);
  let summary = '';
  const tunIdLen = sub.remaining;
  if (tunIdLen > 0) {
    const raw = sub.readBytes(tunIdLen);
    addField(list, 'Tunnel Identifier', bytesToHex(raw), bytesToHex(raw), tunIdOff, raw.length);
    const readU16 = (o: number): number => ((raw[o] ?? 0) << 8) | (raw[o + 1] ?? 0);
    if (tType === 1 && raw.length >= 12) {
      // RSVP-TE P2MP LSP: <Extended Tunnel ID (4), Reserved (2), Tunnel ID (2), P2MP ID (4)>.
      const extId = bytesToIPv4(raw.subarray(0, 4));
      const reserved = readU16(4);
      const tunnelId = readU16(6);
      const p2mpId = u32At(raw, 8);
      addField(list, 'Extended Tunnel ID', extId, extId, tunIdOff, 4);
      addField(list, 'Reserved', reserved, toHex(reserved, 4), tunIdOff + 4, 2);
      addField(list, 'Tunnel ID', tunnelId, `${tunnelId} (${toHex(tunnelId, 4)})`, tunIdOff + 6, 2);
      addField(list, 'P2MP ID', p2mpId, `0x${toHex(p2mpId, 8)}`, tunIdOff + 8, 4);
      summary = `Ext ID: ${extId}, Tunnel ID: ${tunnelId}, P2MP ID: ${p2mpId}`;
    } else if ((tType === 2 || tType === 7) && raw.length >= 2) {
      // mLDP FEC Element (RFC 6388): FEC Type (1) + AF (1) + Root Node Address + Opaque Length (2) + Opaque.
      const fecType = raw[0] ?? 0;
      const af = raw[1] ?? 0;
      const addrLen = af === 2 ? 16 : af === 1 ? 4 : 0;
      let cur = 2;
      let root = '';
      if (addrLen > 0 && raw.length >= cur + addrLen) {
        const addrBytes = raw.subarray(cur, cur + addrLen);
        root = af === 2 ? bytesToIPv6(addrBytes) : bytesToIPv4(addrBytes);
        addField(list, 'Root Node Address', root, root, tunIdOff + cur, addrLen);
        cur += addrLen;
      }
      let opaqueLen = 0;
      if (raw.length >= cur + 2) {
        opaqueLen = readU16(cur);
        addField(list, 'Opaque Length', opaqueLen, `${opaqueLen} bytes`, tunIdOff + cur, 2);
        cur += 2;
        if (raw.length > cur) {
          const opaque = raw.subarray(cur);
          addField(list, 'Opaque Value', bytesToHex(opaque), bytesToHex(opaque), tunIdOff + cur, opaque.length);
        }
      }
      summary = `FEC Type: ${fecType}, Root: ${root || '(none)'}${opaqueLen > 0 ? `, Opaque Length: ${opaqueLen}` : ''}`;
    } else if (tType === 6) {
      // Ingress Replication: unicast tunnel endpoint IP address.
      if (raw.length >= 16) {
        const ip = bytesToIPv6(raw.subarray(0, 16));
        addField(list, 'Tunnel Endpoint IP', ip, ip, tunIdOff, 16);
        summary = `Endpoint IP: ${ip}`;
      } else if (raw.length >= 4) {
        const ip = bytesToIPv4(raw.subarray(0, 4));
        addField(list, 'Tunnel Endpoint IP', ip, ip, tunIdOff, 4);
        summary = `Endpoint IP: ${ip}`;
      }
    } else if ((tType === 3 || tType === 4 || tType === 5) && raw.length >= 8) {
      // PIM tree: <Sender Address, P-Multicast Group>.
      const sender = bytesToIPv4(raw.subarray(0, 4));
      const group = bytesToIPv4(raw.subarray(4, 8));
      addField(list, 'Sender Address', sender, sender, tunIdOff, 4);
      addField(list, 'P-Multicast Group', group, group, tunIdOff + 4, 4);
      summary = `Sender: ${sender}, Group: ${group}`;
    }
  }
  return `${tName}, Label: ${label}${summary ? `, ${summary}` : ''}`;
}

/** Result of decoding the BGP-PREFIX-SID attribute (RFC 8669 / RFC 9252). */
interface PrefixSidDecodeResult {
  srv6: boolean;
  /** SRv6 service TLV types seen (Legacy 4, L3 Service 5, L2 Service 6). */
  serviceTlvTypes: number[];
}

/**
 * Decode BGP-PREFIX-SID (40, RFC 8669) including the legacy SRv6-VPN SID TLV
 * (4) and the SRv6 L3/L2 Service TLVs (5/6, RFC 9252) with SRv6 SID
 * Information Sub-TLV and SRv6 SID Structure Sub-Sub-TLV.
 */
function parseBgpPrefixSid(sub: PacketReader, list: ParsedField[]): PrefixSidDecodeResult {
  let srv6 = false;
  const serviceTlvTypes: number[] = [];
  while (sub.remaining >= 3) {
    const tlvStart = sub.absoluteOffset;
    const tlvType = sub.readUint8();
    const tlvLen = sub.readUint16();
    const vSub = sub.createSubReader(tlvLen);
    let display = bytesToHex(vSub.readBytes(vSub.remaining));
    vSub.seek(0);
    const children: ParsedField[] = [];
    if (tlvType === 1 && vSub.remaining >= 7) {
      // RFC 8669 section 3.1: Reserved (1B) + Flags (2B) + Label Index (4B).
      const rsvOff = vSub.absoluteOffset;
      const reserved = vSub.readUint8();
      addField(children, 'Reserved', reserved, toHex(reserved, 2), rsvOff, 1);
      const flagsOff = vSub.absoluteOffset;
      const flags = vSub.readUint16();
      addField(children, 'Flags', flags, toHex(flags, 4), flagsOff, 2);
      const idxOff = vSub.absoluteOffset;
      const index = vSub.readUint32();
      addField(children, 'Label Index', index, `${index} (${toHex(index, 8)})`, idxOff, 4);
      display = `Label-Index: ${index}${flags !== 0 ? `, Flags: ${toHex(flags, 4)}` : ''}`;
    } else if (tlvType === 3 && vSub.remaining >= 2) {
      // Originator SRGB: Flags (2B) + zero or more 6-byte {Base (3B), Range (3B)} descriptors.
      const flagsOff = vSub.absoluteOffset;
      const flags = vSub.readUint16();
      addField(children, 'Flags', flags, toHex(flags, 4), flagsOff, 2);
      const bases: string[] = [];
      while (vSub.remaining >= 6) {
        const dOff = vSub.absoluteOffset;
        const base = vSub.readUint24();
        const range = vSub.readUint24();
        bases.push(`Base: ${base}, Range: ${range}`);
        addField(children, 'SRGB Descriptor', `Base ${base}, Range ${range}`, `Base: ${base}, Range: ${range}`, dOff, 6);
      }
      display = `Originator SRGB: ${bases.join('; ') || '(empty)'}`;
    } else if (tlvType === 4 && vSub.remaining >= 19) {
      // Legacy early-draft SRv6-VPN SID TLV (Huawei message_5):
      // SID (16B) + Flags (1B) + Endpoint Behavior (2B). A 20-octet value
      // (one leading Reserved octet) is also accepted defensively.
      srv6 = true;
      serviceTlvTypes.push(4);
      if (vSub.remaining === 20) {
        const rsvOff = vSub.absoluteOffset;
        const reserved = vSub.readUint8();
        addField(children, 'RESERVED', reserved, toHex(reserved, 2), rsvOff, 1);
      }
      const sidOff = vSub.absoluteOffset;
      const sid = bytesToIPv6(vSub.readBytes(16));
      addField(children, 'SRv6 SID', sid, sid, sidOff, 16);
      const flagOff = vSub.absoluteOffset;
      const flags = vSub.readUint8();
      addField(children, 'Flags', flags, toHex(flags, 2), flagOff, 1);
      const behOff = vSub.absoluteOffset;
      const behavior = vSub.readUint16();
      addField(children, 'Endpoint Behavior', behavior, toHex(behavior, 4), behOff, 2);
      display = `SRv6-VPN SID TLV (legacy): SID: ${sid}, Flags: ${toHex(flags, 2)}, Endpoint Behavior: ${toHex(behavior, 4)}`;
    } else if (tlvType === 5 || tlvType === 6 || tlvType === 1088 || tlvType === 1089) {
      srv6 = true;
      const normalizedType = tlvType === 1088 ? 5 : tlvType === 1089 ? 6 : tlvType;
      if (normalizedType === 4 || normalizedType === 5 || normalizedType === 6) serviceTlvTypes.push(normalizedType);
      display = parseSrv6ServiceTlv(vSub, children, tlvType === 5 || tlvType === 1088 ? 'SRv6 L3 Service' : 'SRv6 L2 Service');
    } else {
      vSub.readBytes(vSub.remaining);
    }
    addField(list, `TLV ${tlvType}`, display, display, tlvStart, 3 + vSub.length, children);
  }
  return { srv6, serviceTlvTypes };
}

/** SRv6 Service TLV (RFC 9252 section 2): RESERVED (1B) + SID Information Sub-TLV (1) + SID Structure Sub-Sub-TLV (1). */
function parseSrv6ServiceTlv(sub: PacketReader, list: ParsedField[], tlvName: string): string {
  // RFC 9252 section 2: the first octet of the TLV Value is RESERVED.
  if (sub.remaining >= 1) {
    const rsvOff = sub.absoluteOffset;
    const reserved = sub.readUint8();
    addField(list, 'RESERVED', reserved, toHex(reserved, 2), rsvOff, 1);
  }
  const sids: string[] = [];
  while (sub.remaining >= 3) {
    const stStart = sub.absoluteOffset;
    const stType = sub.readUint8();
    const stLen = sub.readUint16();
    const vSub = sub.createSubReader(stLen);
    const children: ParsedField[] = [];
    let display = bytesToHex(vSub.readBytes(vSub.remaining));
    vSub.seek(0);
    if (stType === 1 && vSub.remaining >= 21) {
      // RFC 9252 section 3.1: RESERVED1 (1B) + SRv6 SID (16B) + Flags (1B)
      // + Endpoint Behavior (2B) + RESERVED2 (1B) + Sub-Sub-TLVs.
      const r1Off = vSub.absoluteOffset;
      const reserved1 = vSub.readUint8();
      addField(children, 'RESERVED1', reserved1, toHex(reserved1, 2), r1Off, 1);
      const sidOff = vSub.absoluteOffset;
      const sid = bytesToIPv6(vSub.readBytes(16));
      addField(children, 'SRv6 SID', sid, sid, sidOff, 16);
      const flagOff = vSub.absoluteOffset;
      const flags = vSub.readUint8();
      addField(children, 'Flags', flags, toHex(flags, 2), flagOff, 1);
      const behOff = vSub.absoluteOffset;
      const behavior = vSub.readUint16();
      addField(children, 'Endpoint Behavior', behavior, toHex(behavior, 4), behOff, 2);
      const r2Off = vSub.absoluteOffset;
      const reserved2 = vSub.readUint8();
      addField(children, 'RESERVED2', reserved2, toHex(reserved2, 2), r2Off, 1);
      let structureDisplay = '';
      while (vSub.remaining >= 3) {
        const sstStart = vSub.absoluteOffset;
        const sstType = vSub.readUint8();
        const sstLen = vSub.readUint16();
        const sSub = vSub.createSubReader(sstLen);
        if (sstType === 1 && sSub.remaining >= 6) {
          // SRv6 SID Structure Sub-Sub-TLV (RFC 9252 section 3.2.1):
          // BL / NL / FL / AL / Transposition Len / Transposition Offset.
          const base = sSub.absoluteOffset;
          const block = sSub.readUint8();
          const node = sSub.readUint8();
          const func = sSub.readUint8();
          const arg = sSub.readUint8();
          const transLen = sSub.readUint8();
          const transOff = sSub.readUint8();
          structureDisplay = `Block: ${block}, Node: ${node}, Function: ${func}, Argument: ${arg}, Transposition: ${transLen}/${transOff}`;
          const structureChildren: ParsedField[] = [];
          addField(structureChildren, 'Block Length (BL)', block, `${block}`, base, 1);
          addField(structureChildren, 'Node Length (NL)', node, `${node}`, base + 1, 1);
          addField(structureChildren, 'Function Length (FL)', func, `${func}`, base + 2, 1);
          addField(structureChildren, 'Argument Length (AL)', arg, `${arg}`, base + 3, 1);
          addField(structureChildren, 'Transposition Length', transLen, `${transLen}`, base + 4, 1);
          addField(structureChildren, 'Transposition Offset', transOff, `${transOff}`, base + 5, 1);
          addField(children, 'SRv6 SID Structure', structureDisplay, structureDisplay, sstStart, 3 + sSub.length, structureChildren);
        } else {
          const raw = sSub.readBytes(sSub.remaining);
          addField(children, `Sub-Sub-TLV ${sstType}`, bytesToHex(raw), bytesToHex(raw), sstStart, 3 + sSub.length);
        }
      }
      display = `SID: ${sid}, Behavior: ${toHex(behavior, 4)}${structureDisplay ? `, ${structureDisplay}` : ''}`;
    } else {
      vSub.readBytes(vSub.remaining);
    }
    sids.push(display);
    addField(list, `SRv6 SID Information Sub-TLV ${stType}`, display, display, stStart, 3 + vSub.length, children);
  }
  return `${tlvName} TLV: ${sids.join('; ') || '(empty)'}`;
}

/** True when bytes parse completely as a sequence of BGP capability TLVs. */
function capabilitiesConsumeExactly(bytes: Uint8Array, lengthSize: 1 | 2): boolean {
  if (bytes.length === 0) return false;
  let pos = 0;
  let count = 0;
  while (pos < bytes.length) {
    if (pos + 1 + lengthSize > bytes.length) return false;
    const hi = bytes[pos + 1] ?? 0;
    const len = lengthSize === 1 ? hi : ((hi << 8) | (bytes[pos + 2] ?? 0));
    const next = pos + 1 + lengthSize + len;
    if (next > bytes.length) return false;
    pos = next;
    if (++count > 256) return false;
  }
  return pos === bytes.length;
}

/** Decode a BGP capability value (OPEN parameter type 2 / CAPABILITY message). */
function formatCapability(code: number, sub: PacketReader, capStart: number, list: ParsedField[], headerLen = 2): string {
  const val = sub.readBytes(sub.remaining);
  let display = bytesToHex(val);
  let name = `Capability Code ${code}`;
  if (code === 1) {
    // RFC 4760 §8: AFI (2B) + Reserved (1B) + SAFI (1B).
    name = 'Multiprotocol Extensions (1)';
    const items: string[] = [];
    for (let i = 0; i + 4 <= val.length; i += 4) {
      const afi = ((val[i] ?? 0) << 8) | (val[i + 1] ?? 0);
      const safi = val[i + 3] ?? 0;
      items.push(`AFI: ${AFI_NAMES[afi] ?? afi}, SAFI: ${SAFI_NAMES[safi] ?? safi}`);
    }
    display = items.join('; ') || '(empty)';
  } else if (code === 2) {
    name = 'Route Refresh (2)';
    display = 'Supported';
  } else if (code === 5) {
    // RFC 8950: Extended Next Hop Encoding, repeated 6-byte
    // <NLRI AFI (2B), NLRI SAFI (2B), Nexthop AFI (2B)> tuples.
    name = 'Extended Next Hop Encoding (5)';
    const items: string[] = [];
    for (let i = 0; i + 6 <= val.length; i += 6) {
      const nlriAfi = ((val[i] ?? 0) << 8) | (val[i + 1] ?? 0);
      const nlriSafi = ((val[i + 2] ?? 0) << 8) | (val[i + 3] ?? 0);
      const nhAfi = ((val[i + 4] ?? 0) << 8) | (val[i + 5] ?? 0);
      items.push(`NLRI AFI: ${AFI_NAMES[nlriAfi] ?? nlriAfi}, NLRI SAFI: ${nlriSafi}, Nexthop AFI: ${AFI_NAMES[nhAfi] ?? nhAfi}`);
    }
    display = items.join('; ') || '(empty)';
  } else if (code === 64 && val.length >= 2) {
    // RFC 4724 §3: 2B Restart Flags/Time + repeated [AFI (2B) + SAFI (1B) + Flags (1B)].
    name = 'Graceful Restart (64)';
    const grWord = ((val[0] ?? 0) << 8) | (val[1] ?? 0);
    const restartFlag = (grWord >>> 15) & 1;
    const restartTime = grWord & 0x0fff;
    const entries: string[] = [];
    for (let i = 2; i + 4 <= val.length; i += 4) {
      const afi = ((val[i] ?? 0) << 8) | (val[i + 1] ?? 0);
      const safi = val[i + 2] ?? 0;
      const fwd = ((val[i + 3] ?? 0) >>> 7) & 1;
      entries.push(`AFI: ${AFI_NAMES[afi] ?? afi}, SAFI: ${SAFI_NAMES[safi] ?? safi}, Fwd: ${fwd}`);
    }
    display = `Restart Flag: ${restartFlag}, Restart Time: ${restartTime}s${entries.length > 0 ? `; ${entries.join('; ')}` : ''}`;
  } else if (code === 65 && val.length >= 4) {
    name = 'Support for 4-Octet AS Number (65)';
    display = `AS ${u32At(val, 0)}`;
  } else if (code === 69) {
    name = 'ADD-PATH (69)';
    const items: string[] = [];
    for (let i = 0; i + 4 <= val.length; i += 4) {
      const afi = ((val[i] ?? 0) << 8) | (val[i + 1] ?? 0);
      const safi = val[i + 2] ?? 0;
      const sr = val[i + 3] ?? 0;
      items.push(`AFI: ${AFI_NAMES[afi] ?? afi}, SAFI: ${SAFI_NAMES[safi] ?? safi}, Send/Receive: ${sr}`);
    }
    display = items.join('; ') || '(empty)';
  } else if (code === 70) {
    name = 'Enhanced Route Refresh (70)';
    display = 'Supported';
  }
  addField(list, name, display, `${name}: ${display}`, capStart, headerLen + val.length);
  return display;
}

/** Format the next hop bytes of MP_REACH_NLRI / MP_UNREACH_NLRI. */
function formatMpNextHop(bytes: Uint8Array, safi: number): string {
  if (bytes.length === 4) return bytesToIPv4(bytes);
  if (bytes.length === 16) return bytesToIPv6(bytes);
  if (bytes.length === 12) {
    return `RD ${bytesToHex(bytes.subarray(0, 8))} / ${bytesToIPv4(bytes.subarray(8, 12))}`;
  }
  if (bytes.length === 24) {
    // RFC 4364 / RFC 4659: for SAFI 128, 24 bytes = RD (8B) + IPv6 (16B).
    if (safi === 128) {
      return `RD ${bytesToHex(bytes.subarray(0, 8))} / ${bytesToIPv6(bytes.subarray(8, 24))}`;
    }
    return `${bytesToHex(bytes)}${safi === 4 ? ' (RD-qualified)' : ''}`;
  }
  if (bytes.length === 32) {
    // RFC 2545: IPv6 global + link-local next hop.
    return `${bytesToIPv6(bytes.subarray(0, 16))} (Global), ${bytesToIPv6(bytes.subarray(16, 32))} (Link-Local)`;
  }
  if (bytes.length === 40 && safi === 128) {
    // RFC 4659: RD (8B) + IPv6 global (16B) + IPv6 link-local (16B).
    return `RD ${bytesToHex(bytes.subarray(0, 8))} / ${bytesToIPv6(bytes.subarray(8, 24))} (Global), ${bytesToIPv6(bytes.subarray(24, 40))} (Link-Local)`;
  }
  return `${bytesToHex(bytes)}${safi === 128 || safi === 4 ? ' (RD-qualified)' : ''}`;
}

/** NG MVPN MCAST-VPN NLRI (RFC 6514 section 4.6) - Route Types 1-7. */
function parseMcastVpnNlri(sub: PacketReader, afi: number): ParsedField | null {
  if (sub.remaining < 2) return null;
  const entryStart = sub.absoluteOffset;
  const routeType = sub.readUint8();
  const routeLen = sub.readUint8();
  const typeName = MCAST_VPN_ROUTE_TYPES[routeType] ?? `Route Type ${routeType}`;
  const rSub = sub.createSubReader(routeLen);
  const children: ParsedField[] = [];
  const rdOff = rSub.absoluteOffset;
  const hasRd = routeType !== 4;
  if (hasRd && rSub.remaining >= 8) {
    const rd = formatRouteDistinguisherBytes(rSub.readBytes(8));
    addField(children, 'Route Distinguisher (RD)', rd, rd, rdOff, 8);
  }
  const addrLen = afi === 2 ? 16 : 4;
  const readFixed = (name: string): void => {
    if (rSub.remaining >= addrLen) {
      const off = rSub.absoluteOffset;
      const bytes = rSub.readBytes(addrLen);
      const addr = afi === 2 ? bytesToIPv6(bytes) : bytesToIPv4(bytes);
      addField(children, name, addr, addr, off, addrLen);
    }
  };
  switch (routeType) {
    case 1:
      readFixed('Sender PE IP');
      break;
    case 2:
      if (rSub.remaining >= 4) {
        const off = rSub.absoluteOffset;
        const as = rSub.readUint32();
        addField(children, 'Source AS', as, `AS ${as}`, off, 4);
      }
      break;
    case 3:
      readLenPrefixedAddr(rSub, children, 'Multicast Source');
      readLenPrefixedAddr(rSub, children, 'Multicast Group');
      readFixed('Sender PE IP');
      break;
    case 4:
      parseLeafAdRouteKey(rSub, children, afi);
      break;
    case 5:
      // Source Active A-D route (RFC 6514 section 4.5):
      // RD + Multicast Source + Multicast Group.
      readLenPrefixedAddr(rSub, children, 'Multicast Source');
      readLenPrefixedAddr(rSub, children, 'Multicast Group');
      break;
    case 6:
    case 7:
      // Shared Tree Join / Source Tree Join route (RFC 6514 section 4.6):
      // RD + Source AS (4B) + Multicast Source + Multicast Group.
      if (rSub.remaining >= 4) {
        const off = rSub.absoluteOffset;
        const as = rSub.readUint32();
        addField(children, 'Source AS', as, `AS ${as}`, off, 4);
      }
      readLenPrefixedAddr(rSub, children, 'Multicast Source');
      readLenPrefixedAddr(rSub, children, 'Multicast Group');
      break;
    default:
      {
        const raw = rSub.readBytes(rSub.remaining);
        if (raw.length > 0) addField(children, 'Raw NLRI Data', bytesToHex(raw), bytesToHex(raw), entryStart + 2, raw.length);
      }
      break;
  }
  return {
    name: `NG MVPN NLRI - ${typeName}`,
    value: typeName,
    displayValue: `${typeName} (Type ${routeType})`,
    offset: entryStart,
    length: 2 + rSub.length,
    children,
  };
}

function formatRouteDistinguisherBytes(bytes: Uint8Array): string {
  if (bytes.length < 8) return bytesToHex(bytes);
  const type = ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0);
  if (type === 0) return `${((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)}:${u32At(bytes, 4)}`;
  if (type === 1) return `${bytesToIPv4(bytes.subarray(2, 6))}:${((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0)}`;
  if (type === 2) return `${u32At(bytes, 2)}:${((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0)}`;
  return bytesToHex(bytes);
}

/** 1-octet bit-length prefixed address inside MCAST-VPN NLRI. */
function readLenPrefixedAddr(sub: PacketReader, list: ParsedField[], name: string): void {
  if (sub.remaining < 1) return;
  const off = sub.absoluteOffset;
  const bitLen = sub.readUint8();
  const byteLen = Math.ceil(bitLen / 8);
  if (byteLen === 0) {
    addField(list, `${name} Length`, 0, '0 bits (wildcard)', off, 1);
    return;
  }
  const bytes = sub.readBytes(Math.min(byteLen, sub.remaining));
  const padded = bitLen <= 32 ? new Uint8Array(4) : new Uint8Array(16);
  padded.set(bytes.subarray(0, padded.length));
  const addr = bitLen <= 32 ? bytesToIPv4(padded) : bytesToIPv6(padded);
  addField(list, name, addr, `${addr}/${bitLen}`, off, 1 + bytes.length);
}

/** Decode optional RD + S-PMSI/I-PMSI subfields inside a Leaf A-D Route Key. */
function decodeLeafRouteKeyChildren(keyBytes: Uint8Array, keyOff: number, afi: number): ParsedField[] | undefined {
  if (keyBytes.length < 8) return undefined;
  const rd = formatRouteDistinguisherBytes(keyBytes.subarray(0, 8));
  // S-PMSI A-D Route Key: RD + length-prefixed Multicast Source + Multicast Group.
  const trySPmsi = (): ParsedField[] | null => {
    const fields: ParsedField[] = [];
    let pos = 8;
    for (const name of ['Multicast Source', 'Multicast Group'] as const) {
      if (pos + 1 > keyBytes.length) return null;
      const bitLen = keyBytes[pos] ?? 0;
      const byteLen = Math.ceil(bitLen / 8);
      if (bitLen > 128 || byteLen > (bitLen <= 32 ? 4 : 16)) return null;
      if (pos + 1 + byteLen > keyBytes.length) return null;
      if (byteLen === 0) {
        fields.push({ name: `${name} Length`, value: 0, displayValue: '0 bits (wildcard)', offset: keyOff + pos, length: 1 });
      } else {
        const b = keyBytes.subarray(pos + 1, pos + 1 + byteLen);
        const padded = new Uint8Array(bitLen <= 32 ? 4 : 16);
        padded.set(b.subarray(0, padded.length));
        const addr = bitLen <= 32 ? bytesToIPv4(padded) : bytesToIPv6(padded);
        fields.push({ name, value: addr, displayValue: `${addr}/${bitLen}`, offset: keyOff + pos, length: 1 + byteLen });
      }
      pos += 1 + byteLen;
    }
    if (pos !== keyBytes.length) return null;
    return fields;
  };
  const spmsi = trySPmsi();
  if (spmsi !== null) {
    return [
      { name: 'Route Distinguisher (RD)', value: rd, displayValue: rd, offset: keyOff, length: 8 },
      ...spmsi,
    ];
  }
  // I-PMSI A-D Route Key: RD + fixed Originating Router IP (4B IPv4 / 16B IPv6).
  const addrLen = afi === 2 ? 16 : 4;
  if (keyBytes.length - 8 === addrLen) {
    const ab = keyBytes.subarray(8);
    const addr = afi === 2 ? bytesToIPv6(ab) : bytesToIPv4(ab);
    return [
      { name: 'Route Distinguisher (RD)', value: rd, displayValue: rd, offset: keyOff, length: 8 },
      { name: 'Originating Router', value: addr, displayValue: addr, offset: keyOff + 8, length: addrLen },
    ];
  }
  return undefined;
}

/** Leaf A-D route: Route Key (variable) + fixed Originating Router IP (RFC 6514 §4.4). */
function parseLeafAdRouteKey(sub: PacketReader, list: ParsedField[], afi: number): void {
  const addrLen = afi === 2 ? 16 : 4;
  if (sub.remaining <= 0) return;
  if (sub.remaining < addrLen) {
    const rawOff = sub.absoluteOffset;
    const raw = sub.readBytes(sub.remaining);
    addField(list, 'Route Key (S-PMSI A-D NLRI)', bytesToHex(raw), bytesToHex(raw), rawOff, raw.length);
    return;
  }
  const keyLen = sub.remaining - addrLen;
  const keyOff = sub.absoluteOffset;
  const keyBytes = sub.readBytes(keyLen);
  const keyChildren = decodeLeafRouteKeyChildren(keyBytes, keyOff, afi);
  addField(list, 'Route Key (S-PMSI A-D NLRI)', bytesToHex(keyBytes), bytesToHex(keyBytes), keyOff, keyBytes.length, keyChildren);
  const originOff = sub.absoluteOffset;
  const originBytes = sub.readBytes(addrLen);
  const origin = afi === 2 ? bytesToIPv6(originBytes) : bytesToIPv4(originBytes);
  addField(list, 'Originating Router IP', origin, origin, originOff, addrLen);
}

/** MP_REACH_NLRI / MP_UNREACH_NLRI shared NLRI dispatch. */
interface MpNlriResult {
  fields: ParsedField[];
  display: string;
  ngMvpn: boolean;
  /** EVPN route types (1..8) found in AFI 25 / SAFI 70 NLRI, in order. */
  evpnRouteTypes: number[];
  /** EVPN Type 5 IP family when a Type 5 route was present. */
  evpnType5IpFamily: 'v4' | 'v6' | null;
  afi: number;
  safi: number;
}

function parseMpNlri(sub: PacketReader, afi: number, safi: number, withdrawn: boolean): MpNlriResult {
  const fields: ParsedField[] = [];
  let ngMvpn = false;
  const evpnRouteTypes: number[] = [];
  let evpnType5IpFamily: 'v4' | 'v6' | null = null;
  let display: string;
  if (afi === 25 && safi === 70) {
    const entries = parseEVPNEntries(sub);
    fields.push(...entries);
    for (const entry of entries) {
      const tag = entry.tags?.find((t) => t.startsWith('EVPN Route Type '));
      if (tag) {
        const rt = Number(tag.slice('EVPN Route Type '.length));
        if (Number.isFinite(rt)) {
          evpnRouteTypes.push(rt);
          if (rt === 5) {
            const routeLenField = entry.children?.find((c) => c.name === 'Route Length');
            const routeLen = Number(routeLenField?.value ?? 0);
            const pLenField = entry.children?.find((c) => c.name === 'IP Prefix Length');
            const pLen = Number(pLenField?.value ?? 0);
            evpnType5IpFamily = routeLen === 58 || pLen > 32 ? 'v6' : 'v4';
          }
        }
      }
    }
    display = `${entries.length} EVPN route${entries.length === 1 ? '' : 's'}: ${entries.map((e) => e.displayValue ?? '').slice(0, 2).join('; ')}`;
  } else if (safi === 5 || safi === 129) {
    ngMvpn = true;
    const entries: ParsedField[] = [];
    while (sub.remaining >= 2) {
      const entry = parseMcastVpnNlri(sub, afi);
      if (!entry) break;
      entries.push(entry);
    }
    fields.push(...entries);
    display = `${entries.length} NG MVPN route${entries.length === 1 ? '' : 's'}: ${entries.map((e) => e.displayValue ?? '').slice(0, 2).join('; ')}`;
  } else if (safi === 4 || safi === 128) {
    // RFC 8277 labeled NLRI / RFC 4364 VPN NLRI:
    // Length (1B, bits) + MPLS label stack (3B per label, BoS bit0) +
    // [RD (8B) when SAFI 128] + prefix (ceil(remaining bits / 8) bytes).
    const entries: ParsedField[] = [];
    while (sub.remaining >= 2) {
      const entryStart = sub.absoluteOffset;
      const lenBits = sub.readUint8();
      if (lenBits === 0) break;
      const byteLen = Math.ceil(lenBits / 8);
      const body = sub.createSubReader(byteLen);
      const children: ParsedField[] = [];
      const labels: number[] = [];
      let labelBits = 0;
      while (body.remaining >= 3 && labelBits + 24 <= lenBits) {
        const lOff = body.absoluteOffset;
        const raw = body.readUint24();
        const label = raw >>> 4;
        const bos = (raw & 0x01) === 1 ? 1 : 0;
        labels.push(label);
        addField(children, `MPLS Label ${labels.length}`, label, `Label: ${label} (raw 24-bit: ${toHex(raw, 6)}, BoS: ${bos})`, lOff, 3);
        labelBits += 24;
        // Bottom-of-Stack or the special withdraw label 0x800000 ends the stack.
        if (bos === 1 || raw === 0x800000) break;
      }
      let rdDisplay = '';
      if (safi === 128) {
        if (lenBits >= labelBits + 64 && body.remaining >= 8) {
          const rdOff = body.absoluteOffset;
          const rd = formatRouteDistinguisherBytes(body.readBytes(8));
          rdDisplay = `, RD: ${rd}`;
          addField(children, `RD ${rd}`, rd, `RD: ${rd}`, rdOff, 8);
        }
      }
      const rdBits = safi === 128 ? 64 : 0;
      const prefixBits = Math.max(0, lenBits - labelBits - rdBits);
      let prefixText: string;
      if (prefixBits > 0 && body.remaining > 0) {
        const pOff = body.absoluteOffset;
        const bytes = body.readBytes(Math.ceil(prefixBits / 8));
        const padded = new Uint8Array(afi === 2 ? 16 : 4);
        padded.set(bytes.subarray(0, padded.length));
        prefixText = `${afi === 2 ? bytesToIPv6(padded) : bytesToIPv4(padded)}/${prefixBits}`;
        addField(children, 'Prefix', prefixText, prefixText, pOff, bytes.length);
      } else if (prefixBits === 0) {
        const padded = new Uint8Array(afi === 2 ? 16 : 4);
        prefixText = `${afi === 2 ? bytesToIPv6(padded) : bytesToIPv4(padded)}/0`;
        addField(children, 'Prefix', prefixText, prefixText, body.absoluteOffset, 0);
      } else {
        prefixText = '(truncated)';
      }
      const labelText = labels.length > 0 ? `, Label: ${labels.join('/')}` : '';
      addField(
        entries,
        `${withdrawn ? 'Withdrawn' : 'Advertised'} Labeled Prefix`,
        prefixText,
        `${prefixText}${rdDisplay}${labelText}`,
        entryStart,
        sub.absoluteOffset - entryStart,
        children,
      );
    }
    fields.push(...entries);
    display = `${entries.length} labeled prefix${entries.length === 1 ? '' : 'es'}`;
  } else {
    const entries: ParsedField[] = [];
    while (sub.remaining > 0) {
      const p = parseIpPrefix(sub, afi);
      if (!p) break;
      addField(entries, `${withdrawn ? 'Withdrawn' : 'NLRI'} Prefix`, p.prefix, p.prefix, p.offset, p.lengthBytes);
    }
    fields.push(...entries);
    display = `${entries.length} prefix${entries.length === 1 ? '' : 'es'}`;
  }
  return { fields, display, ngMvpn, evpnRouteTypes, evpnType5IpFamily, afi, safi };
}

/** MP_REACH_NLRI (14, RFC 4760). */
function parseMpReach(vSub: PacketReader): MpNlriResult | null {
  if (vSub.remaining < 4) return null;
  const afi = vSub.readUint16();
  const safi = vSub.readUint8();
  const nhLen = vSub.readUint8();
  const nhOff = vSub.absoluteOffset;
  const nhSub = vSub.createSubReader(nhLen);
  const nhDisplay = formatMpNextHop(nhSub.readBytes(nhSub.remaining), safi);
  vSub.skip(1); // reserved
  const children: ParsedField[] = [];
  addField(children, 'AFI', afi, AFI_NAMES[afi] ?? String(afi), vSub.baseOffset, 2);
  addField(children, 'SAFI', safi, SAFI_NAMES[safi] ?? String(safi), vSub.baseOffset + 2, 1);
  // The length octet sits right after AFI+SAFI (base+3); the next-hop bytes
  // start at nhOff. Using nhOff for the length field could exceed the packet
  // by one byte when the attribute ends right after the length octet.
  addField(children, 'Next Hop Network Address Length', nhLen, `${nhLen} bytes`, vSub.baseOffset + 3, 1);
  addField(children, 'Network Address of Next Hop', nhDisplay, nhDisplay, nhOff, nhSub.length);
  const nlriStart = vSub.absoluteOffset;
  const nlri = parseMpNlri(vSub, afi, safi, false);
  if (nlri.fields.length > 0) {
    addField(children, 'NLRI', nlri.display, nlri.display, nlriStart, vSub.absoluteOffset - nlriStart, nlri.fields);
  }
  const display = `AFI: ${AFI_NAMES[afi] ?? afi}, SAFI: ${SAFI_NAMES[safi] ?? safi}, Next Hop: ${nhDisplay}, ${nlri.display}`;
  return { fields: [{ name: 'MP_REACH_NLRI (14)', value: display, displayValue: display, offset: vSub.baseOffset, length: vSub.length, children }], display, ngMvpn: nlri.ngMvpn, evpnRouteTypes: nlri.evpnRouteTypes, evpnType5IpFamily: nlri.evpnType5IpFamily, afi: nlri.afi, safi: nlri.safi };
}

/** MP_UNREACH_NLRI (15, RFC 4760). */
function parseMpUnreach(vSub: PacketReader): MpNlriResult | null {
  if (vSub.remaining < 3) return null;
  const afi = vSub.readUint16();
  const safi = vSub.readUint8();
  const children: ParsedField[] = [];
  addField(children, 'AFI', afi, AFI_NAMES[afi] ?? String(afi), vSub.baseOffset, 2);
  addField(children, 'SAFI', safi, SAFI_NAMES[safi] ?? String(safi), vSub.baseOffset + 2, 1);
  const nlriStart = vSub.absoluteOffset;
  const nlri = parseMpNlri(vSub, afi, safi, true);
  if (nlri.fields.length > 0) {
    addField(children, 'Withdrawn Routes', nlri.display, nlri.display, nlriStart, vSub.absoluteOffset - nlriStart, nlri.fields);
  }
  const display = `AFI: ${AFI_NAMES[afi] ?? afi}, SAFI: ${SAFI_NAMES[safi] ?? safi}, ${nlri.display}`;
  return { fields: [{ name: 'MP_UNREACH_NLRI (15)', value: display, displayValue: display, offset: vSub.baseOffset, length: vSub.length, children }], display, ngMvpn: nlri.ngMvpn, evpnRouteTypes: nlri.evpnRouteTypes, evpnType5IpFamily: nlri.evpnType5IpFamily, afi: nlri.afi, safi: nlri.safi };
}

/** OPEN (Type 1): RFC 9072 extended optional parameters + full capability loop. */
function parseBgpOpen(body: PacketReader, msgFields: ParsedField[]): string {
  if (body.remaining < 10) {
    const off = body.absoluteOffset;
    const raw = body.readBytes(body.remaining);
    addField(msgFields, 'Raw OPEN Data', bytesToHex(raw), bytesToHex(raw), off, raw.length);
    return 'OPEN';
  }
  const verOff = body.absoluteOffset;
  const version = body.readUint8();
  const myAs = body.readUint16();
  const holdTime = body.readUint16();
  const bgpId = bytesToIPv4(body.readBytes(4));
  const optLen = body.readUint8();
  addField(msgFields, 'Version', version, `${version}`, verOff, 1);
  addField(msgFields, 'My Autonomous System', myAs, `AS ${myAs}`, verOff + 1, 2);
  addField(msgFields, 'Hold Time', holdTime, `${holdTime} s`, verOff + 3, 2);
  addField(msgFields, 'BGP Identifier (Router ID)', bgpId, bgpId, verOff + 5, 4);
  addField(msgFields, 'Optional Parameters Length', optLen, `${optLen} bytes`, verOff + 9, 1);
  // RFC 9072 (Extended Optional Parameters Length for BGP OPEN): when the
  // 1-octet Non-Ext OP Len is non-zero and the first octet of the Optional
  // Parameters field (Non-Ext OP Type, immediately after the length field) is
  // 255, the extended encoding is in use. A 2-octet Extended Optional
  // Parameters Length then bounds the parameter area; the 1-octet Non-Ext OP
  // Len (normally 255) MUST be ignored once the marker is seen, so the
  // parameter area is sliced from the remaining OPEN body rather than from the
  // optLen sentinel (which would truncate extended lists longer than 255B).
  let paramsArea: PacketReader;
  let extended = false;
  if (optLen !== 0 && body.remaining >= 3 && body.peekUint8(0) === 0xff) {
    const markerOff = body.absoluteOffset;
    body.readUint8(); // Non-Ext OP Type = 0xFF (Extended Length marker)
    const extLen = body.readUint16();
    extended = true;
    const available = body.remaining;
    addField(
      msgFields,
      'Extended Optional Parameters Length (RFC 9072)',
      extLen,
      `ExtMarker 0xFF, ${extLen} bytes${extLen > available ? ` (truncated: only ${available} bytes present)` : ''}`,
      markerOff,
      3,
    );
    // extLen governs the parameter area; createSubReader() clamps to the bytes
    // actually present so a truncated extended length can never overrun.
    paramsArea = body.createSubReader(extLen);
  } else {
    paramsArea = body.createSubReader(optLen);
  }
  while (paramsArea.remaining >= 2) {
    const pStart = paramsArea.absoluteOffset;
    const pType = paramsArea.readUint8();
    // RFC 4271 section 4.2 / RFC 9072: the Parameter Length is 1 byte in the
    // standard BGP-4 OPEN and ONLY 2 bytes for extended optional parameters
    // (RFC 9072, `extended` marked by the 0xFF ext-marker above).
    // Capture the length-field offset BEFORE reading and keep the number of
    // length octets actually captured so ranges stay inside the packet.
    const lenFieldStart = paramsArea.absoluteOffset;
    const lenFieldSize = extended ? 2 : 1;
    let pLen = 0;
    let pLenActual = 0;
    if (lenFieldSize === 1) {
      if (paramsArea.remaining >= 1) {
        pLen = paramsArea.readUint8();
        pLenActual = 1;
      }
    } else if (paramsArea.remaining >= 2) {
      pLen = paramsArea.readUint16();
      pLenActual = 2;
    } else if (paramsArea.remaining >= 1) {
      pLen = paramsArea.readUint8();
      pLenActual = 1;
    }
    const vSub = paramsArea.createSubReader(pLen);
    const paramChildren: ParsedField[] = [];
    addField(paramChildren, 'Parameter Type', pType, pType === 2 ? 'Capabilities (2)' : `Type ${pType}`, pStart, 1);
    addField(paramChildren, 'Parameter Length', pLen, pLenActual < lenFieldSize ? `${pLen} bytes (length field truncated: ${pLenActual}/${lenFieldSize} bytes captured)` : `${pLen} bytes`, lenFieldStart, pLenActual);
    if (pType === 2) {
      // Loop ALL capabilities inside each parameter. RFC 9072 keeps the 1B
      // Capability Length while the Huawei extended OPEN layout uses a 2B
      // Capability Length; select the length size that parses the parameter
      // value completely.
      const capAreaOffset = vSub.absoluteOffset;
      const capBytes = vSub.readBytes(vSub.remaining);
      const capLenSize: 1 | 2 = extended && capabilitiesConsumeExactly(capBytes, 2) ? 2 : 1;
      let capPos = 0;
      while (capPos < capBytes.length) {
        if (capPos + 1 + capLenSize > capBytes.length) break;
        const capStart = capAreaOffset + capPos;
        const capCode = capBytes[capPos] ?? 0;
        let capLen = capLenSize === 1
          ? (capBytes[capPos + 1] ?? 0)
          : (((capBytes[capPos + 1] ?? 0) << 8) | (capBytes[capPos + 2] ?? 0));
        const valStart = capPos + 1 + capLenSize;
        const avail = capBytes.length - valStart;
        if (capLen > avail) capLen = avail;
        const capSub = new PacketReader(capBytes.subarray(valStart, valStart + capLen), capAreaOffset + valStart);
        formatCapability(capCode, capSub, capStart, paramChildren, 1 + capLenSize);
        if (capLen === 0 && valStart >= capBytes.length) break;
        capPos = valStart + capLen;
      }
    } else {
      const raw = vSub.readBytes(vSub.remaining);
      if (raw.length > 0) addField(paramChildren, 'Parameter Value', bytesToHex(raw), bytesToHex(raw), vSub.baseOffset, raw.length);
    }
    addField(msgFields, 'Optional Parameter', pType, pType === 2 ? 'Capabilities' : `Type ${pType}`, pStart, (lenFieldStart - pStart) + pLenActual + vSub.length, paramChildren);
    if (pLenActual < lenFieldSize) break; // truncated parameter length field
  }
  return `OPEN, AS: ${myAs}, Router ID: ${bgpId}, Hold Time: ${holdTime}s${extended ? ', Extended Parameters (RFC 9072)' : ''}`;
}

/** UPDATE (Type 2): withdrawn routes + path attributes + IPv4 NLRI. */
interface BgpDecodeState {
  ngMvpn: boolean;
  srv6: boolean;
  /** SRv6 service TLV types seen in BGP-PREFIX-SID (4 legacy / 5 L3 / 6 L2). */
  srv6ServiceTlvTypes: number[];
  /** AFI/SAFI pairs seen in MP_REACH_NLRI / MP_UNREACH_NLRI. */
  mpAfiSafis: { afi: number; safi: number }[];
  /** EVPN route types (1..8) seen in MP_REACH/MP_UNREACH NLRI (AFI 25 / SAFI 70). */
  evpnRouteTypes: number[];
  /** IP family of the last EVPN Type 5 (IP Prefix) route seen. */
  evpnType5IpFamily: 'v4' | 'v6' | null;
  /** True when an IPv4-unicast NLRI (body NLRI or MP AFI 1 / SAFI 1) was present. */
  hasIpv4UnicastNlri: boolean;
}

function parseBgpUpdate(body: PacketReader, msgFields: ParsedField[], state: BgpDecodeState): string {
  // 1. Withdrawn Routes (strictly bounded).
  if (body.remaining >= 2) {
    const wLenOff = body.absoluteOffset;
    const wLen = body.readUint16();
    const wSub = body.createSubReader(wLen);
    const withdrawn: ParsedField[] = [];
    while (wSub.remaining > 0) {
      const p = parseIpPrefix(wSub, 1);
      if (!p) break;
      addField(withdrawn, 'Withdrawn Prefix', p.prefix, p.prefix, p.offset, p.lengthBytes);
    }
    addField(msgFields, 'Withdrawn Routes Length', wLen, `${wLen} bytes (${withdrawn.length} routes)`, wLenOff, 2);
    if (withdrawn.length > 0) {
      state.hasIpv4UnicastNlri = true;
      addField(msgFields, 'Withdrawn Routes', withdrawn.map((f) => String(f.value)).join(', '), `${withdrawn.length} routes: ${withdrawn.map((f) => String(f.value)).slice(0, 3).join(', ')}`, wLenOff + 2, wSub.length, withdrawn);
    }
  }
  // 2. Path Attributes (strictly bounded).
  if (body.remaining >= 2) {
    const attrLenOff = body.absoluteOffset;
    const attrLen = body.readUint16();
    const aSub = body.createSubReader(attrLen);
    const attrChildren: ParsedField[] = [];
    addField(msgFields, 'Total Path Attribute Length', attrLen, `${attrLen} bytes`, attrLenOff, 2);
    while (aSub.remaining >= 1) {
      const aStart = aSub.absoluteOffset;
      const aFlags = aSub.readUint8();
      // A path attribute needs at least Flags + Type + Length. When the
      // capture/message is cut inside the header, record only the bytes that
      // actually exist and stop the attribute walk (never fabricate offsets).
      if (aSub.remaining < 1) {
        attrChildren.push({
          name: 'Path Attribute - Truncated',
          value: toHex(aFlags, 2),
          displayValue: `Truncated attribute header (Flags ${toHex(aFlags, 2)} only)`,
          offset: aStart,
          length: 1,
          tags: ['Truncated'],
          isError: true,
          children: [
            {
              name: 'Flags',
              value: aFlags,
              displayValue: `${toHex(aFlags, 2)} (Opt:${(aFlags >>> 7) & 1}, Trans:${(aFlags >>> 6) & 1}, Partial:${(aFlags >>> 5) & 1}, Ext:${(aFlags & 0x10) !== 0 ? 1 : 0})`,
              offset: aStart,
              length: 1,
            },
          ],
        });
        break;
      }
      const aType = aSub.readUint8();
      const isExtended = (aFlags & 0x10) !== 0;
      // The Length field is 1 byte normally and 2 bytes with the
      // Extended-Length flag (0x10). Capture its offset BEFORE reading so the
      // reported range always reflects the octets that really exist.
      const lenFieldStart = aSub.absoluteOffset;
      const lenFieldSize = isExtended ? 2 : 1;
      let aLength = 0;
      let lenActual = 0;
      if (lenFieldSize === 1) {
        if (aSub.remaining >= 1) {
          aLength = aSub.readUint8();
          lenActual = 1;
        }
      } else if (aSub.remaining >= 2) {
        aLength = aSub.readUint16();
        lenActual = 2;
      } else if (aSub.remaining >= 1) {
        // Extended length cut after its first octet.
        aLength = aSub.readUint8();
        lenActual = 1;
      }
      const vSub = aSub.createSubReader(aLength);
      const aValStart = vSub.baseOffset;
      const headerActual = lenFieldStart - aStart + lenActual;
      const headerComplete = lenActual === lenFieldSize;
      const aTypeName = BGP_ATTR_TYPES[aType] ?? `Attribute Type ${aType}`;
      const itemChildren: ParsedField[] = [];
      addField(itemChildren, 'Flags', aFlags, `${toHex(aFlags, 2)} (Opt:${(aFlags >>> 7) & 1}, Trans:${(aFlags >>> 6) & 1}, Partial:${(aFlags >>> 5) & 1}, Ext:${isExtended ? 1 : 0})`, aStart, 1);
      addField(itemChildren, 'Type Code', aType, `${aTypeName} (${aType})`, aStart + 1, 1);
      addField(itemChildren, 'Length', aLength, lenActual < lenFieldSize ? `${aLength} bytes (length field truncated: ${lenActual}/${lenFieldSize} bytes captured)` : `${aLength} bytes`, lenFieldStart, lenActual);
      let attrDisplay = bytesToHex(vSub.readBytes(vSub.remaining));
      vSub.seek(0);
      switch (aType) {
        case 1: {
          if (vSub.remaining >= 1) {
            const off = vSub.absoluteOffset;
            const origin = vSub.readUint8();
            attrDisplay = origin === 0 ? 'IGP (0)' : origin === 1 ? 'EGP (1)' : 'INCOMPLETE (2)';
            addField(itemChildren, 'Origin', origin, attrDisplay, off, 1);
          }
          break;
        }
        case 2: {
          const val = vSub.readBytes(vSub.remaining);
          attrDisplay = formatAsPath(val, itemChildren, aValStart);
          break;
        }
        case 17: {
          // AS4_PATH always encodes 4-octet AS numbers (RFC 6793).
          const val = vSub.readBytes(vSub.remaining);
          attrDisplay = formatAsPath(val, itemChildren, aValStart, 4);
          break;
        }
        case 3: {
          if (vSub.remaining >= 4) {
            const off = vSub.absoluteOffset;
            const ip = bytesToIPv4(vSub.readBytes(4));
            attrDisplay = ip;
            addField(itemChildren, 'Next Hop IP', ip, ip, off, 4);
          }
          break;
        }
        case 4:
        case 5: {
          if (vSub.remaining >= 4) {
            const off = vSub.absoluteOffset;
            const val = u32At(vSub.readBytes(4), 0);
            attrDisplay = `${val}`;
            addField(itemChildren, aType === 4 ? 'MED' : 'Local Preference', val, attrDisplay, off, 4);
          }
          break;
        }
        case 6: {
          attrDisplay = 'Atomic Aggregate';
          break;
        }
        case 7:
        case 18: {
          if (vSub.remaining >= 6) {
            const off = vSub.absoluteOffset;
            const val = vSub.readBytes(vSub.remaining);
            const is4 = val.length >= 8;
            const as = is4 ? u32At(val, 0) : ((val[0] ?? 0) << 8) | (val[1] ?? 0);
            const ip = bytesToIPv4(val.subarray(val.length - 4));
            attrDisplay = `AS ${as}, Aggregator: ${ip}`;
            addField(itemChildren, 'Aggregator AS', as, `AS ${as}`, off, is4 ? 4 : 2);
            addField(itemChildren, 'Aggregator IP', ip, ip, off + (is4 ? 4 : 2), 4);
          }
          break;
        }
        case 8: {
          const val = vSub.readBytes(vSub.remaining);
          const comms: string[] = [];
          for (let i = 0; i + 4 <= val.length; i += 4) {
            const cAs = ((val[i] ?? 0) << 8) | (val[i + 1] ?? 0);
            const cVal = ((val[i + 2] ?? 0) << 8) | (val[i + 3] ?? 0);
            let str = `${cAs}:${cVal}`;
            if (cAs === 0xffff && cVal === 0xff01) str = 'NO_EXPORT (0xFFFFFF01)';
            else if (cAs === 0xffff && cVal === 0xff02) str = 'NO_ADVERTISE (0xFFFFFF02)';
            else if (cAs === 0xffff && cVal === 0xff03) str = 'NO_EXPORT_SUBCONFED (0xFFFFFF03)';
            comms.push(str);
          }
          attrDisplay = comms.join(', ');
          if (comms.length > 0) addField(itemChildren, 'Communities', attrDisplay, attrDisplay, aValStart, val.length);
          break;
        }
        case 9: {
          if (vSub.remaining >= 4) {
            const off = vSub.absoluteOffset;
            const ip = bytesToIPv4(vSub.readBytes(4));
            attrDisplay = ip;
            addField(itemChildren, 'Originator ID', ip, ip, off, 4);
          }
          break;
        }
        case 10: {
          const val = vSub.readBytes(vSub.remaining);
          const clusters: string[] = [];
          for (let i = 0; i + 4 <= val.length; i += 4) {
            const off = aValStart + i;
            const ip = bytesToIPv4(val.subarray(i, i + 4));
            clusters.push(ip);
            addField(itemChildren, `Cluster ID ${Math.floor(i / 4) + 1}`, ip, ip, off, 4);
          }
          attrDisplay = clusters.join(', ');
          break;
        }
        case 14: {
          const result = parseMpReach(vSub);
          if (result) {
            attrDisplay = result.display;
            itemChildren.push(...result.fields);
            if (result.ngMvpn) state.ngMvpn = true;
            if (result.evpnRouteTypes.length > 0) state.evpnRouteTypes.push(...result.evpnRouteTypes);
            if (result.evpnType5IpFamily) state.evpnType5IpFamily = result.evpnType5IpFamily;
            state.mpAfiSafis.push({ afi: result.afi, safi: result.safi });
            if (result.afi === 1 && result.safi === 1) state.hasIpv4UnicastNlri = true;
          }
          break;
        }
        case 15: {
          const result = parseMpUnreach(vSub);
          if (result) {
            attrDisplay = result.display;
            itemChildren.push(...result.fields);
            if (result.ngMvpn) state.ngMvpn = true;
            if (result.evpnRouteTypes.length > 0) state.evpnRouteTypes.push(...result.evpnRouteTypes);
            if (result.evpnType5IpFamily) state.evpnType5IpFamily = result.evpnType5IpFamily;
            state.mpAfiSafis.push({ afi: result.afi, safi: result.safi });
            if (result.afi === 1 && result.safi === 1) state.hasIpv4UnicastNlri = true;
          }
          break;
        }
        case 16: {
          const val = vSub.readBytes(vSub.remaining);
          attrDisplay = formatExtendedCommunities(val, aValStart, itemChildren);
          break;
        }
        case 22: {
          attrDisplay = formatPmsiTunnel(vSub, itemChildren);
          break;
        }
        case 32: {
          const val = vSub.readBytes(vSub.remaining);
          const lcs: string[] = [];
          for (let i = 0; i + 12 <= val.length; i += 12) {
            const lc = `${u32At(val, i)}:${u32At(val, i + 4)}:${u32At(val, i + 8)}`;
            lcs.push(lc);
            addField(itemChildren, `Large Community ${Math.floor(i / 12) + 1}`, lc, lc, aValStart + i, 12);
          }
          attrDisplay = lcs.join(', ');
          break;
        }
        case 35: {
          if (vSub.remaining >= 4) {
            const off = vSub.absoluteOffset;
            const as = u32At(vSub.readBytes(4), 0);
            attrDisplay = `AS ${as}`;
            addField(itemChildren, 'OTC AS', as, attrDisplay, off, 4);
          }
          break;
        }
        case 40: {
          const sidResult = parseBgpPrefixSid(vSub, itemChildren);
          if (sidResult.srv6) state.srv6 = true;
          for (const t of sidResult.serviceTlvTypes) {
            if (!state.srv6ServiceTlvTypes.includes(t)) state.srv6ServiceTlvTypes.push(t);
          }
          attrDisplay = 'BGP-PREFIX-SID TLVs';
          break;
        }
        default: {
          addField(itemChildren, 'Attribute Value', attrDisplay, attrDisplay, aValStart, vSub.length);
          break;
        }
      }
      // Actual captured extent of this attribute: header bytes that really
      // exist + value bytes that really exist (never the declared length).
      const truncatedAttr = !headerComplete || vSub.length < aLength;
      if (truncatedAttr && attrDisplay === '') attrDisplay = '(truncated: no captured value)';
      const attrField: ParsedField = {
        name: `Path Attribute - ${aTypeName}`,
        value: attrDisplay,
        displayValue: `${aTypeName}: ${attrDisplay}`,
        offset: aStart,
        length: headerActual + vSub.length,
        children: itemChildren,
      };
      if (truncatedAttr) {
        attrField.tags = ['Truncated'];
        attrField.isError = true;
      }
      attrChildren.push(attrField);
      if (!headerComplete) break; // truncated attribute header: stop walking
    }
    if (attrChildren.length > 0) {
      addField(msgFields, 'Path Attributes', `${attrChildren.length} attributes`, `${attrChildren.length} attributes: ${attrChildren.map((c) => c.name.replace('Path Attribute - ', '')).join(', ')}`, attrLenOff, 2 + aSub.length, attrChildren);
    }
  }
  // 3. IPv4 NLRI - strictly inside THIS message's body, so the next
  // message's 0xFF marker can never leak into the prefixes.
  if (body.remaining > 0) {
    const nlriStart = body.absoluteOffset;
    const prefixes: ParsedField[] = [];
    while (body.remaining > 0) {
      const p = parseIpPrefix(body, 1);
      if (!p) break;
      addField(prefixes, 'NLRI Prefix', p.prefix, p.prefix, p.offset, p.lengthBytes);
    }
    if (prefixes.length > 0) {
      state.hasIpv4UnicastNlri = true;
      addField(msgFields, 'NLRI (Advertised Routes)', prefixes.map((f) => String(f.value)).join(', '), `${prefixes.length} routes: ${prefixes.map((f) => String(f.value)).slice(0, 5).join(', ')}`, nlriStart, body.absoluteOffset - nlriStart, prefixes);
    }
  }
  return 'BGP Update';
}

/** NOTIFICATION (Type 3). */
function parseBgpNotification(body: PacketReader, msgFields: ParsedField[]): string {
  if (body.remaining < 2) {
    const off = body.absoluteOffset;
    const raw = body.readBytes(body.remaining);
    addField(msgFields, 'Raw NOTIFICATION Data', bytesToHex(raw), bytesToHex(raw), off, raw.length);
    return 'NOTIFICATION';
  }
  const errOff = body.absoluteOffset;
  const errCode = body.readUint8();
  const errSubcode = body.readUint8();
  const errInfo = BGP_ERROR_CODES[errCode];
  const errName = errInfo?.name ?? `Error Code ${errCode}`;
  const subName = errInfo?.subcodes[errSubcode] ?? `Subcode ${errSubcode}`;
  addField(msgFields, 'Error Code', errCode, `${errName} (${errCode})`, errOff, 1);
  addField(msgFields, 'Error Subcode', errSubcode, `${subName} (${errSubcode})`, errOff + 1, 1);
  if (body.remaining > 0) {
    const off = body.absoluteOffset;
    const data = body.readBytes(body.remaining);
    addField(msgFields, 'Notification Data', bytesToHex(data), bytesToHex(data), off, data.length);
  }
  return `Error: ${errName} - ${subName}`;
}

/** ROUTE-REFRESH (Type 5, RFC 2918 / RFC 7313). */
const REFRESH_SUBTYPES: Record<number, string> = {
  0: 'Standard Route-Refresh (0)',
  1: 'Orphan Route-Refresh (1)',
  2: 'Beginning of Route-Refresh (2)',
  3: 'End of Route-Refresh (3)',
};

function parseBgpRefresh(body: PacketReader, msgFields: ParsedField[]): string {
  if (body.remaining < 4) return 'ROUTE-REFRESH';
  const afiOff = body.absoluteOffset;
  const afi = body.readUint16();
  const subtype = body.readUint8();
  const safi = body.readUint8();
  addField(msgFields, 'AFI', afi, AFI_NAMES[afi] ?? `${afi}`, afiOff, 2);
  addField(msgFields, 'Sub-Type', subtype, REFRESH_SUBTYPES[subtype] ?? `${subtype}`, afiOff + 2, 1);
  addField(msgFields, 'SAFI', safi, SAFI_NAMES[safi] ?? `${safi}`, afiOff + 3, 1);
  return `Route-Refresh (AFI: ${afi}, SAFI: ${safi})`;
}

/** CAPABILITY (Type 6) - Dynamic Capability (RFC 2918 / draft-ietf-idr-dynamic-cap). */
function parseBgpCapability(body: PacketReader, msgFields: ParsedField[]): string {
  if (body.remaining < 5) {
    const off = body.absoluteOffset;
    const raw = body.readBytes(body.remaining);
    addField(msgFields, 'Raw CAPABILITY Data', bytesToHex(raw), bytesToHex(raw), off, raw.length);
    return 'CAPABILITY';
  }
  const flagOff = body.absoluteOffset;
  const flags = body.readUint8();
  const seqOff = body.absoluteOffset;
  const seq = body.readUint32();
  // Dynamic Capability Flags (draft-ietf-idr-dynamic-cap):
  // bit 7 Init/Ack, bit 6 Ack Request, bits 5..1 Reserved, bit 0 Action.
  const initAck = (flags >>> 7) & 1;
  const ackRequest = (flags >>> 6) & 1;
  const reservedFlags = (flags >>> 1) & 0x1f;
  const action = flags & 1;
  const flagChildren: ParsedField[] = [
    { name: 'Init/Ack', value: initAck, displayValue: initAck === 1 ? 'Ack (1)' : 'Init (0)', offset: flagOff, length: 1, bitOffset: 0, bitLength: 1 },
    { name: 'Ack Request', value: ackRequest, displayValue: `${ackRequest}`, offset: flagOff, length: 1, bitOffset: 1, bitLength: 1 },
    { name: 'Reserved', value: reservedFlags, displayValue: toHex(reservedFlags, 2), offset: flagOff, length: 1, bitOffset: 2, bitLength: 5 },
    { name: 'Action', value: action, displayValue: action === 1 ? 'Remove a capability (1)' : 'Advertise a capability (0)', offset: flagOff, length: 1, bitOffset: 7, bitLength: 1 },
  ];
  addField(msgFields, 'Flags', flags, `${toHex(flags, 2)} (Init/Ack:${initAck}, Ack Request:${ackRequest}, Reserved:${toHex(reservedFlags, 2)}, Action:${action})`, flagOff, 1, flagChildren);
  addField(msgFields, 'Sequence Number', seq, toHex(seq, 8), seqOff, 4);
  while (body.remaining >= 3) {
    const capStart = body.absoluteOffset;
    const capCode = body.readUint8();
    const capLen = body.readUint16();
    const capSub = body.createSubReader(capLen);
    // CAPABILITY message capabilities have a 3-byte header (Code 1B + Length 2B).
    formatCapability(capCode, capSub, capStart, msgFields, 3);
  }
  return 'CAPABILITY (Dynamic Capability)';
}

/** Shared BGP message loop: one message at a time, each body strictly bounded. */
function parseBgpMessage(body: PacketReader, msgType: number, msgFields: ParsedField[], state: BgpDecodeState): string {
  switch (msgType) {
   case 1:
      return parseBgpOpen(body, msgFields);
    case 2:
      return parseBgpUpdate(body, msgFields, state);
    case 3:
      return parseBgpNotification(body, msgFields);
    case 4:
      return 'KeepAlive';
    case 5:
      return parseBgpRefresh(body, msgFields);
    case 6:
      return parseBgpCapability(body, msgFields);
    default: {
      const off = body.absoluteOffset;
      const raw = body.readBytes(body.remaining);
      if (raw.length > 0) addField(msgFields, 'Raw Message Data', bytesToHex(raw), bytesToHex(raw), off, raw.length);
      return `Type ${msgType}`;
    }
  }
}

const BGP_DOCKEY_BY_TYPE: Record<number, string> = {
  1: 'cd_feature_bgp_message_OPEN',
  2: 'cd_feature_bgp_message_Update',
  3: 'cd_feature_bgp_message_NOTIFICATION',
  4: 'cd_feature_bgp_message_KEEPALIVE',
  5: 'cd_feature_bgp_message_REFRESH',
  6: 'cd_feature_bgp_message_Capability',
};

/** BGP over TCP/179: loop cleanly over ALL messages in the stream. */
export function parseBGP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 19) return null;
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];
  const summaries: string[] = [];
  const state: BgpDecodeState = {
    ngMvpn: false,
    srv6: false,
    srv6ServiceTlvTypes: [],
    mpAfiSafis: [],
    evpnRouteTypes: [],
    evpnType5IpFamily: null,
    hasIpv4UnicastNlri: false,
  };
  let firstMsgType = -1;
  let messageCount = 0;

  while (reader.remaining >= 19) {
    const msgStart = reader.absoluteOffset;
    const marker = reader.readBytes(16);
    const isSync = marker.length === 16 && marker.every((b) => b === 0xff);
    if (!isSync) break; // not a BGP message boundary
    const lenOff = reader.absoluteOffset;
    const msgLength = reader.readUint16();
    const msgType = reader.readUint8();
    if (msgLength < 19) break;
    // The message body is EXACTLY (msgLength - 19) bytes: createSubReader
    // guarantees parsing can never leak the NEXT message's 0xFF marker into
    // NLRI, path attributes, or anything else.
    const body = reader.createSubReader(msgLength - 19);
    const typeName = BGP_MESSAGE_TYPES[msgType] ?? `Type ${msgType}`;
    const msgFields: ParsedField[] = [];
    addField(msgFields, 'Marker', bytesToHex(marker), '16 bytes (All 0xFF - Synchronized)', msgStart, 16);
    addField(msgFields, 'Length', msgLength, `${msgLength} bytes`, lenOff, 2);
    addField(msgFields, 'Type', msgType, `${typeName} (${msgType})`, lenOff + 2, 1);
    const summaryExtra = parseBgpMessage(body, msgType, msgFields, state);
    fields.push({
      name: `BGP ${typeName} Message`,
      value: summaryExtra,
      displayValue: `${typeName} (${summaryExtra})`,
      offset: msgStart,
      length: 19 + body.length,
      children: msgFields,
    });
    summaries.push(`${typeName}: ${summaryExtra}`);
    if (firstMsgType < 0) firstMsgType = msgType;
    messageCount++;
  }
  if (messageCount === 0) return null;

  const totalLen = reader.absoluteOffset - startOffset;
  // EVPN route docKey: any EVPN NLRI in the stream selects the EVPN route
  // document, regardless of trailing attributes (AGGREGATOR / NEXT_HOP) or a
  // multi-message stream (e.g. OPEN + UPDATE). A single route type 1..5 selects
  // the route-specific doc; several distinct route types (or types 6..8) fall
  // back to the generic EVPN doc.
  let evpnDocKey: string | null = null;
  if (state.evpnRouteTypes.length > 0) {
    const uniqueTypes = [...new Set(state.evpnRouteTypes)];
    const only = uniqueTypes[0];
    if (uniqueTypes.length === 1 && only !== undefined && only >= 1 && only <= 5) {
      evpnDocKey = `cd_feature_evpn_message_Route${only}`;
    } else {
      evpnDocKey = 'cd_feature_evpn_message';
    }
  }
  // BGP over SRv6 scenario documents (cd_feature_segment_routing_ipv6_message_3..9).
  let srv6DocKey: string | null = null;
  if (state.srv6) {
    const hasEvpnRoute = (rt: number): boolean => state.evpnRouteTypes.includes(rt);
    const hasL2ServiceTlv = state.srv6ServiceTlvTypes.includes(6);
    const hasAfiSafi = (afi: number, safi: number): boolean => state.mpAfiSafis.some((p) => p.afi === afi && p.safi === safi);
    if (hasEvpnRoute(5)) {
      if (state.evpnType5IpFamily === 'v6') srv6DocKey = 'cd_feature_segment_routing_ipv6_message_4';
      else if (state.evpnType5IpFamily === 'v4') srv6DocKey = 'cd_feature_segment_routing_ipv6_message_3';
      else srv6DocKey = 'cd_feature_segment_routing_ipv6_message_2';
    } else if (hasAfiSafi(1, 128)) {
      srv6DocKey = 'cd_feature_segment_routing_ipv6_message_5';
    } else if (hasEvpnRoute(1) && hasL2ServiceTlv) {
      srv6DocKey = 'cd_feature_segment_routing_ipv6_message_8';
    } else if ((hasEvpnRoute(2) || hasEvpnRoute(3)) && hasL2ServiceTlv) {
      srv6DocKey = 'cd_feature_segment_routing_ipv6_message_9';
    } else if (hasAfiSafi(1, 1) || state.hasIpv4UnicastNlri) {
      srv6DocKey = 'cd_feature_segment_routing_ipv6_message_6';
    } else if (hasAfiSafi(2, 1)) {
      srv6DocKey = 'cd_feature_segment_routing_ipv6_message_7';
    } else {
      srv6DocKey = 'cd_feature_segment_routing_ipv6_message_2';
    }
  }
  let docKey: string;
  if (state.ngMvpn) docKey = 'cd_feature_ngmvpn_message';
  else if (state.srv6) docKey = srv6DocKey ?? 'cd_feature_segment_routing_ipv6_message_2';
  else if (evpnDocKey) docKey = evpnDocKey;
  else docKey = BGP_DOCKEY_BY_TYPE[firstMsgType] ?? 'cd_feature_bgp_message_general';
  context.metadata['bgp'] = { messages: messageCount, type: firstMsgType };
  return {
    id: `bgp_${startOffset}`,
    protocol: 'BGP',
    layerCategory: 'Routing',
    summary: `Border Gateway Protocol (${summaries[0]})`,
    headerLength: totalLen,
    offset: startOffset,
    length: totalLen,
    fields,
    payload: null,
    nextProtocol: null as ProtocolRef | null,
    docKey,
    color: '#d97706',
  };
}

// Register BGP (TCP 179).
registry.register('BGP', parseBGP, ['bgp-4', 'bgp4', 'border gateway protocol']);
registry.registerTcpPort(179, 'BGP');
