// Packet Decoder - BGP EVPN NLRI parser (application/evpn.ts).
// Huawei《报文详细介绍》alignment: EVPN Route Type 1-8.
// RFC 7432 (EVPN), RFC 8365 (VXLAN VNI), RFC 9136 (IP Prefix route), RFC 9251 (SMET), RFC 9572 (IGMP Synch).
//
// parseEVPN / parseEVPNEntries are exported so application/bgp.ts can reuse them
// cleanly from MP_REACH_NLRI / MP_UNREACH_NLRI without a circular dependency.

import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToMac, toHex } from '../../engine/utils';

/** EVPN route types (RFC 7432 + RFC 9251 SMET + RFC 9572 IGMP Synch). */
export const EVPN_ROUTE_TYPES: Record<number, string> = {
  1: 'Ethernet Auto-Discovery (A-D) Route',
  2: 'MAC/IP Advertisement Route',
  3: 'Inclusive Multicast Ethernet Tag (IMET) Route',
  4: 'Ethernet Segment Route',
  5: 'IP Prefix Route',
  6: 'Selective Multicast Ethernet Tag (SMET) Route',
  7: 'IGMP Join Synch Route',
  8: 'IGMP Leave Synch Route',
};

/** ESI Type (RFC 7432 section 7.8) -> display name. */
const ESI_TYPES: Record<number, string> = {
  0: 'Single-Homed / Reserved',
  1: 'LACP-based',
  2: 'Bridge-based',
  3: 'MAC-based',
  4: 'Router-ID-based',
  5: 'AS-based',
};

/** Terse field construction helper. */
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

/** Format Route Distinguisher (8 bytes, RFC 4364 Type 0/1/2). */
export function formatRouteDistinguisher(bytes: Uint8Array): string {
  if (bytes.length < 8) return bytesToHex(bytes);
  const type = ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0);
  if (type === 0) {
    const as = ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0);
    const val = (((bytes[4] ?? 0) << 24) | ((bytes[5] ?? 0) << 16) | ((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0)) >>> 0;
    return `${as}:${val}`;
  }
  if (type === 1) {
    const ip = bytesToIPv4(bytes.subarray(2, 6));
    const val = ((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0);
    return `${ip}:${val}`;
  }
  if (type === 2) {
    const as = (((bytes[2] ?? 0) << 24) | ((bytes[3] ?? 0) << 16) | ((bytes[4] ?? 0) << 8) | (bytes[5] ?? 0)) >>> 0;
    const val = ((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0);
    return `${as}:${val}`;
  }
  return bytesToHex(bytes);
}

/** Format Ethernet Segment Identifier (10 bytes) with ESI Type decode. */
export function formatESI(bytes: Uint8Array): string {
  if (bytes.length < 10) return bytesToHex(bytes);
  const isZero = bytes.every((b) => b === 0);
  if (isZero) return `00:00:00:00:00:00:00:00:00:00 (ESI Type 0: ${ESI_TYPES[0]})`;
  const hex = bytesToHex(bytes);
  const esiType = bytes[0] ?? 0;
  const name = ESI_TYPES[esiType];
  return name ? `${hex} (ESI Type ${esiType}: ${name})` : `${hex} (ESI Type ${esiType}: Unknown)`;
}

/**
 * Decode a 24-bit MPLS Label / VXLAN VNI field.
 * Shows BOTH the MPLS label (raw >>> 4 with TC / BoS split) and the raw 24-bit
 * value (which is the VNI for VXLAN encapsulation) cleanly.
 */
export function parseMplsLabel24(bytes: Uint8Array): { label: number; vni: number; exp: number; s: boolean; display: string } {
  if (bytes.length < 3) {
    return { label: 0, vni: 0, exp: 0, s: false, display: 'Invalid (truncated)' };
  }
  const raw = (((bytes[0] ?? 0) << 16) | ((bytes[1] ?? 0) << 8) | (bytes[2] ?? 0)) >>> 0;
  const label = raw >>> 4;
  const exp = (raw >>> 1) & 0x07;
  const s = (raw & 0x01) === 1;
  const display = `MPLS Label: ${label}, VNI (raw 24-bit): ${raw}, TC: ${exp}, BoS: ${s ? 1 : 0}`;
  return { label, vni: raw, exp, s, display };
}

/** Read a 1-octet bit-length prefixed address (MCAST-VPN / SMET / IGMP Synch NLRI). */
function readLenPrefixedAddress(sub: PacketReader, list: ParsedField[], name: string): string | null {
  if (sub.remaining < 1) return null;
  const off = sub.absoluteOffset;
  const bitLen = sub.readUint8();
  const byteLen = Math.ceil(bitLen / 8);
  if (byteLen === 0) {
    addField(list, `${name} Length`, 0, `0 bits (wildcard)`, off, 1);
    return null;
  }
  const bytes = sub.readBytes(Math.min(byteLen, sub.remaining));
  const padded = bitLen <= 32 ? new Uint8Array(4) : new Uint8Array(16);
  padded.set(bytes.subarray(0, padded.length));
  const addr = bitLen <= 32 ? bytesToIPv4(padded) : bytesToIPv6(padded);
  addField(list, name, addr, `${addr}/${bitLen}`, off, 1 + bytes.length);
  return addr;
}

/** Read IP Length (bits, 1 octet) + fixed 4/16 byte address (IMET / Ethernet Segment route). */
function readFixedIpByBits(sub: PacketReader, list: ParsedField[], name: string): string | null {
  if (sub.remaining < 1) return null;
  const off = sub.absoluteOffset;
  const bitLen = sub.readUint8();
  const isV6 = bitLen > 32;
  const byteLen = isV6 ? 16 : 4;
  if (sub.remaining < byteLen) return null;
  const bytes = sub.readBytes(byteLen);
  const addr = isV6 ? bytesToIPv6(bytes) : bytesToIPv4(bytes);
  addField(list, name, addr, `${addr} (${bitLen} bits)`, off, 1 + byteLen);
  return addr;
}

/** Parse ONE EVPN NLRI entry (strictly bounded by Route Length). */
export function parseEvpnNlriEntry(reader: PacketReader): ParsedField | null {
  if (reader.remaining < 2) return null;
  const entryStart = reader.absoluteOffset;
  const routeType = reader.readUint8();
  const routeLen = reader.readUint8();
  const typeName = EVPN_ROUTE_TYPES[routeType] ?? `Route Type ${routeType}`;
  // Every NLRI entry is a length-delimited record: bound it with createSubReader
  // so parsing can NEVER overrun into the next route.
  const sub = reader.createSubReader(routeLen);
  const children: ParsedField[] = [];
  addField(children, 'Route Type', routeType, `${typeName} (${routeType})`, entryStart, 1);
  addField(children, 'Route Length', routeLen, `${routeLen} bytes`, entryStart + 1, 1);
  let summary = typeName;

  switch (routeType) {
    case 1: { // Ethernet Auto-Discovery (A-D) Route
      if (sub.remaining >= 8) {
        const off = sub.absoluteOffset;
        const rd = formatRouteDistinguisher(sub.readBytes(8));
        addField(children, 'Route Distinguisher (RD)', rd, rd, off, 8);
      }
      if (sub.remaining >= 10) {
        const off = sub.absoluteOffset;
        const esi = formatESI(sub.readBytes(10));
        addField(children, 'Ethernet Segment Identifier (ESI)', esi, esi, off, 10);
      }
      if (sub.remaining >= 4) {
        const off = sub.absoluteOffset;
        const tag = sub.readUint32();
        addField(children, 'Ethernet Tag ID', tag, `${tag} (${toHex(tag, 8)})`, off, 4);
      }
      if (sub.remaining >= 3) {
        const off = sub.absoluteOffset;
        const lbl = parseMplsLabel24(sub.readBytes(3));
        addField(children, 'MPLS Label / VNI', lbl.label, lbl.display, off, 3);
      }
      summary = 'Type 1 (EVPN A-D)';
      break;
    }
    case 2: { // MAC/IP Advertisement Route
      if (sub.remaining >= 8) {
        const off = sub.absoluteOffset;
        const rd = formatRouteDistinguisher(sub.readBytes(8));
        addField(children, 'Route Distinguisher (RD)', rd, rd, off, 8);
      }
      if (sub.remaining >= 10) {
        const off = sub.absoluteOffset;
        const esi = formatESI(sub.readBytes(10));
        addField(children, 'Ethernet Segment Identifier (ESI)', esi, esi, off, 10);
      }
      if (sub.remaining >= 4) {
        const off = sub.absoluteOffset;
        const tag = sub.readUint32();
        addField(children, 'Ethernet Tag ID', tag, `${tag} (${toHex(tag, 8)})`, off, 4);
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const macLen = sub.readUint8();
        addField(children, 'MAC Address Length', macLen, `${macLen} bits`, off, 1);
        if (macLen === 48 && sub.remaining >= 6) {
          const off2 = sub.absoluteOffset;
          const mac = bytesToMac(sub.readBytes(6));
          addField(children, 'MAC Address', mac, mac, off2, 6);
          summary = `Type 2 (MAC/IP): MAC ${mac}`;
        }
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const ipLen = sub.readUint8();
        addField(children, 'IP Address Length', ipLen, `${ipLen} bits`, off, 1);
        if ((ipLen === 32 && sub.remaining >= 4) || (ipLen === 128 && sub.remaining >= 16)) {
          const off2 = sub.absoluteOffset;
          const bytes = sub.readBytes(ipLen === 32 ? 4 : 16);
          const ip = ipLen === 32 ? bytesToIPv4(bytes) : bytesToIPv6(bytes);
          addField(children, 'IP Address', ip, ip, off2, bytes.length);
          summary = `Type 2 (MAC/IP): IP ${ip}`;
        }
      }
      if (sub.remaining >= 3) {
        const off = sub.absoluteOffset;
        const lbl = parseMplsLabel24(sub.readBytes(3));
        addField(children, 'MPLS Label 1 (L2 VNI / MPLS)', lbl.label, lbl.display, off, 3);
      }
      if (sub.remaining >= 3) {
        const off = sub.absoluteOffset;
        const lbl = parseMplsLabel24(sub.readBytes(3));
        addField(children, 'MPLS Label 2 (L3 VNI / MPLS)', lbl.label, lbl.display, off, 3);
      }
      break;
    }
    case 3: { // Inclusive Multicast Ethernet Tag (IMET) Route - RFC 7432 section 7.3
      // Layout is RD (8B) + Eth Tag ID (4B) + IP Addr Length (1B, bits) +
      // Originating Router IP (4B or 16B). There is NO MPLS label here.
      if (sub.remaining >= 8) {
        const off = sub.absoluteOffset;
        const rd = formatRouteDistinguisher(sub.readBytes(8));
        addField(children, 'Route Distinguisher (RD)', rd, rd, off, 8);
      }
      if (sub.remaining >= 4) {
        const off = sub.absoluteOffset;
        const tag = sub.readUint32();
        addField(children, 'Ethernet Tag ID', tag, `${tag} (${toHex(tag, 8)})`, off, 4);
      }
      const origin = readFixedIpByBits(sub, children, 'Originating Router IP');
      if (origin) summary = `Type 3 (IMET): Origin ${origin}`;
      break;
    }
    case 4: { // Ethernet Segment Route
      if (sub.remaining >= 8) {
        const off = sub.absoluteOffset;
        const rd = formatRouteDistinguisher(sub.readBytes(8));
        addField(children, 'Route Distinguisher (RD)', rd, rd, off, 8);
      }
      if (sub.remaining >= 10) {
        const off = sub.absoluteOffset;
        const esi = formatESI(sub.readBytes(10));
        addField(children, 'Ethernet Segment Identifier (ESI)', esi, esi, off, 10);
      }
      const origin = readFixedIpByBits(sub, children, 'Originating Router IP');
      if (origin) summary = `Type 4 (Ethernet Segment): Origin ${origin}`;
      break;
    }
    case 5: { // IP Prefix Route - RFC 9136 section 4.3
      // IP Prefix is a FIXED 4B (IPv4, routeLen=34) or FIXED 16B (IPv6, routeLen=58)
      // field; IPv4/IPv6 is determined strictly from routeLen, never from remaining.
      if (sub.remaining >= 8) {
        const off = sub.absoluteOffset;
        const rd = formatRouteDistinguisher(sub.readBytes(8));
        addField(children, 'Route Distinguisher (RD)', rd, rd, off, 8);
      }
      if (sub.remaining >= 10) {
        const off = sub.absoluteOffset;
        const esi = formatESI(sub.readBytes(10));
        addField(children, 'Ethernet Segment Identifier (ESI)', esi, esi, off, 10);
      }
      if (sub.remaining >= 4) {
        const off = sub.absoluteOffset;
        const tag = sub.readUint32();
        addField(children, 'Ethernet Tag ID', tag, `${tag} (${toHex(tag, 8)})`, off, 4);
      }
      let ipLen: number;
      if (routeLen === 58) ipLen = 16;
      else if (routeLen === 34) ipLen = 4;
      else {
        // Non-standard length: fall back to the prefix-length byte after reading it.
        const pLenPeek = sub.peekUint8();
        ipLen = pLenPeek > 32 ? 16 : 4;
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const pLen = sub.readUint8();
        addField(children, 'IP Prefix Length', pLen, `${pLen} bits`, off, 1);
      }
      if (sub.remaining >= ipLen) {
        const off = sub.absoluteOffset;
        const bytes = sub.readBytes(ipLen);
        const prefix = ipLen === 4 ? bytesToIPv4(bytes) : bytesToIPv6(bytes);
        addField(children, `IP Prefix (fixed ${ipLen}B)`, prefix, prefix, off, ipLen);
        summary = `Type 5 (IP Prefix): ${prefix}`;
      }
      if (sub.remaining >= ipLen) {
        const off = sub.absoluteOffset;
        const bytes = sub.readBytes(ipLen);
        const gw = ipLen === 4 ? bytesToIPv4(bytes) : bytesToIPv6(bytes);
        addField(children, `Gateway IP Address (fixed ${ipLen}B)`, gw, gw, off, ipLen);
      }
      if (sub.remaining >= 3) {
        const off = sub.absoluteOffset;
        const lbl = parseMplsLabel24(sub.readBytes(3));
        addField(children, 'MPLS Label / L3 VNI', lbl.label, lbl.display, off, 3);
      }
      break;
    }
    case 6: { // SMET Route - RFC 9251 section 9.1
      // RD (8B) + Ethernet Tag ID (4B) + Multicast Source (len-prefixed) +
      // Multicast Group (len-prefixed) + Originating Router (len-prefixed) + Flags (1B).
      if (sub.remaining >= 8) {
        const off = sub.absoluteOffset;
        const rd = formatRouteDistinguisher(sub.readBytes(8));
        addField(children, 'Route Distinguisher (RD)', rd, rd, off, 8);
      }
      if (sub.remaining >= 4) {
        const off = sub.absoluteOffset;
        const tag = sub.readUint32();
        addField(children, 'Ethernet Tag ID', tag, `${tag} (${toHex(tag, 8)})`, off, 4);
      }
      const src = readLenPrefixedAddress(sub, children, 'Multicast Source');
      const grp = readLenPrefixedAddress(sub, children, 'Multicast Group');
      readLenPrefixedAddress(sub, children, 'Originating Router IP');
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const flags = sub.readUint8();
        addField(children, 'Flags', flags, toHex(flags, 2), off, 1);
      }
      if (grp) summary = `Type 6 (SMET): Group ${grp}${src ? `, Source ${src}` : ''}`;
      break;
    }
    case 7: { // Multicast Membership Report Synch (IGMP Join Synch) Route - RFC 9251 section 9.2
      // RD (8B) + ESI (10B) + Ethernet Tag ID (4B) + Multicast Source +
      // Multicast Group + Originating Router + Flags (1B).
      if (sub.remaining >= 8) {
        const off = sub.absoluteOffset;
        const rd = formatRouteDistinguisher(sub.readBytes(8));
        addField(children, 'Route Distinguisher (RD)', rd, rd, off, 8);
      }
      if (sub.remaining >= 10) {
        const off = sub.absoluteOffset;
        const esi = formatESI(sub.readBytes(10));
        addField(children, 'Ethernet Segment Identifier (ESI)', esi, esi, off, 10);
      }
      if (sub.remaining >= 4) {
        const off = sub.absoluteOffset;
        const tag = sub.readUint32();
        addField(children, 'Ethernet Tag ID', tag, `${tag} (${toHex(tag, 8)})`, off, 4);
      }
      readLenPrefixedAddress(sub, children, 'Multicast Source');
      const grp = readLenPrefixedAddress(sub, children, 'Multicast Group');
      readLenPrefixedAddress(sub, children, 'Originating Router IP');
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const flags = sub.readUint8();
        addField(children, 'Flags', flags, toHex(flags, 2), off, 1);
      }
      if (grp) summary = `Type 7 (IGMP Join Synch): Group ${grp}`;
      break;
    }
    case 8: { // Multicast Leave Synch Route - RFC 9251 section 9.3
      // RD (8B) + ESI (10B) + Ethernet Tag ID (4B) + Multicast Source +
      // Multicast Group + Originating Router + Reserved (4B) +
      // Maximum Response Time (1B) + Flags (1B).
      if (sub.remaining >= 8) {
        const off = sub.absoluteOffset;
        const rd = formatRouteDistinguisher(sub.readBytes(8));
        addField(children, 'Route Distinguisher (RD)', rd, rd, off, 8);
      }
      if (sub.remaining >= 10) {
        const off = sub.absoluteOffset;
        const esi = formatESI(sub.readBytes(10));
        addField(children, 'Ethernet Segment Identifier (ESI)', esi, esi, off, 10);
      }
      if (sub.remaining >= 4) {
        const off = sub.absoluteOffset;
        const tag = sub.readUint32();
        addField(children, 'Ethernet Tag ID', tag, `${tag} (${toHex(tag, 8)})`, off, 4);
      }
      readLenPrefixedAddress(sub, children, 'Multicast Source');
      const grp = readLenPrefixedAddress(sub, children, 'Multicast Group');
      readLenPrefixedAddress(sub, children, 'Originating Router IP');
      if (sub.remaining >= 4) {
        const off = sub.absoluteOffset;
        const reserved = sub.readUint32();
        addField(children, 'Reserved', reserved, toHex(reserved, 8), off, 4);
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const maxResp = sub.readUint8();
        addField(children, 'Max Response Time', maxResp, `${maxResp} s`, off, 1);
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const flags = sub.readUint8();
        addField(children, 'Flags', flags, toHex(flags, 2), off, 1);
      }
      if (grp) summary = `Type 8 (IGMP Leave Synch): Group ${grp}`;
      break;
    }
    default: {
      if (sub.remaining > 0) {
        const off = sub.absoluteOffset;
        const raw = sub.readBytes(sub.remaining);
        addField(children, 'Raw NLRI Data', bytesToHex(raw), bytesToHex(raw), off, raw.length);
      }
      break;
    }
  }

  return {
    name: `EVPN NLRI - ${typeName}`,
    value: summary,
    displayValue: summary,
    offset: entryStart,
    length: 2 + sub.length,
    tags: [`EVPN Route Type ${routeType}`],
    children,
  };
}

/** Parse the full EVPN NLRI stream, one bounded entry at a time. */
export function parseEVPNEntries(reader: PacketReader): ParsedField[] {
  const entries: ParsedField[] = [];
  while (reader.remaining >= 2) {
    const entry = parseEvpnNlriEntry(reader);
    if (!entry) break;
    entries.push(entry);
  }
  return entries;
}

/** Standalone EVPN layer (used when the detector hands us raw EVPN NLRI). */
export function parseEVPN(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  const startOffset = reader.absoluteOffset;
  const totalLen = reader.remaining;
  const entries = parseEVPNEntries(reader);
  const firstEntry = entries[0];
  if (!firstEntry) return null;
  const firstTag = firstEntry.tags?.[0] ?? '';
  const firstType = Number(firstTag.replace('EVPN Route Type ', ''));
  const singleKnown = entries.length === 1 && firstType >= 1 && firstType <= 5;
  const docKey = singleKnown ? `cd_feature_evpn_message_Route${firstType}` : 'cd_feature_evpn_message';
  const summaries = entries.map((e) => e.displayValue ?? '');
  context.metadata['evpn'] = { routes: entries.length, routeType: singleKnown ? firstType : 0 };
  return {
    id: `evpn_${startOffset}`,
    protocol: 'EVPN',
    layerCategory: 'Routing',
    summary: `BGP EVPN NLRI (${entries.length} routes): ${summaries.slice(0, 2).join('; ')}`,
    headerLength: totalLen,
    offset: startOffset,
    length: totalLen,
    fields: entries,
    payload: null,
    nextProtocol: null as ProtocolRef | null,
    docKey,
    color: '#8b5cf6',
  };
}

// Register the standalone EVPN parser.
registry.register('EVPN', parseEVPN, ['bgp-evpn', 'ethernet-vpn']);
