// frontend/src/features/packet-decoder/parsers/application/sflow.ts
// sFlow v5 (RFC 3176 / sFlow.org v5) parser: correct Expanded Flow Sample header
// (44-byte body incl. input/output interface format+value pairs), unsigned
// enterprise/format split, pad checks BEFORE skips, bounded sample/record
// sub-readers and full core flow + counter record decoding.
import type { ParsedLayer, ParseContext, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToMac, toHex } from '../../engine/utils';

const SAMPLE_TYPES: Record<number, string> = {
  1: 'Flow Sample',
  2: 'Counter Sample',
  3: 'Expanded Flow Sample',
  4: 'Expanded Counter Sample',
};

const FLOW_FORMATS: Record<number, string> = {
  1: 'Raw Packet Header',
  2: 'Ethernet Frame Data',
  3: 'IPv4 Data',
  4: 'IPv6 Data',
  1001: 'Extended Switch Data',
  1002: 'Extended Router Data',
  1003: 'Extended Gateway Data',
  1004: 'Extended User Data',
  1005: 'Extended URL Data',
  1006: 'Extended MPLS Data',
};

const COUNTER_FORMATS: Record<number, string> = {
  1: 'Generic Interface Counters',
  2: 'Ethernet Interface Counters',
  3: 'Token Ring Counters',
  1001: 'VLAN Counters',
};

const HEADER_PROTOCOLS: Record<number, string> = {
  1: 'Ethernet (1)',
  11: 'IPv4 (11)',
  12: 'IPv6 (12)',
  13: 'MPLS (13)',
};

const INTERFACE_FORMATS: Record<number, string> = {
  0: 'Invalid / drop (0)',
  1: 'ifIndex (1)',
  2: 'SMI-LAN (2)',
};

function addressType(t: number): string {
  return t === 1 ? 'IPv4 (1)' : t === 2 ? 'IPv6 (2)' : `Type ${t}`;
}

/** Read one sFlow address (4-byte type + value). */
function readAddress(reader: PacketReader, offset: number): { field: ParsedField; length: number } {
  // FIX: return the bytes ACTUALLY consumed so a truncated address can never
  // produce an out-of-bounds field span.
  const startCur = reader.cursor;
  const type = reader.readUint32();
  if (type === 1 && reader.remaining >= 4) {
    const ip = bytesToIPv4(reader.readBytes(4));
    return { field: { name: 'Address', value: ip, displayValue: `${ip} (${addressType(type)})`, offset, length: 8 }, length: 8 };
  }
  if (type === 2 && reader.remaining >= 16) {
    const ip = bytesToIPv6(reader.readBytes(16));
    return { field: { name: 'Address', value: ip, displayValue: `${ip} (${addressType(type)})`, offset, length: 20 }, length: 20 };
  }
  reader.skip(Math.min(4, reader.remaining));
  const consumed = reader.cursor - startCur;
  return { field: { name: 'Address', value: type, displayValue: `${addressType(type)} (unsupported/truncated)`, offset, length: consumed }, length: consumed };
}

/** Decode a Raw Packet Header flow record, incl. a summary of the inner packet. */
function parseRawPacketHeader(record: PacketReader, base: number): { children: ParsedField[]; summary: string | null } {
  const children: ParsedField[] = [];
  if (record.remaining < 16) return { children, summary: null };
  const protocol = record.readUint32();
  const frameLength = record.readUint32();
  const stripped = record.readUint32();
  // Field 4 is the captured header length (Huawei docs call it Original packet
  // length): it bounds the captured header slice. Field 2 (Frame Length) is the
  // full on-wire frame size used in summaries.
  const capturedLength = record.readUint32();
  const headerBytes = record.readBytes(Math.min(capturedLength, record.remaining));
  children.push(
    { name: 'Header Protocol', value: protocol, displayValue: HEADER_PROTOCOLS[protocol] ?? `${protocol}`, offset: base, length: 4 },
    { name: 'Frame Length', value: frameLength, displayValue: `${frameLength} bytes`, offset: base + 4, length: 4 },
    { name: 'Stripped Bytes', value: stripped, displayValue: `${stripped} bytes`, offset: base + 8, length: 4 },
    { name: 'Captured Header Length', value: capturedLength, displayValue: `${capturedLength} bytes`, offset: base + 12, length: 4, description: 'Huawei doc field 4 (Original packet length): number of captured header bytes' },
    { name: 'Header Bytes', value: bytesToHex(headerBytes), displayValue: `${headerBytes.length} bytes captured`, offset: base + 16, length: headerBytes.length },
  );
  if (record.remaining > 0) {
    const off = record.absoluteOffset;
    const pad = record.readRemaining();
    children.push({ name: 'Record Trailing Bytes', value: bytesToHex(pad), displayValue: `${pad.length} bytes`, offset: off, length: pad.length });
  }
  let summary: string | null = null;
  if (protocol === 1 && headerBytes.length >= 14) {
    const dstMac = bytesToMac(headerBytes.subarray(0, 6));
    const srcMac = bytesToMac(headerBytes.subarray(6, 12));
    const etherType = (((headerBytes[12] ?? 0) << 8) | (headerBytes[13] ?? 0)) & 0xffff;
    children.push(
      { name: 'Inner Destination MAC', value: dstMac, displayValue: dstMac, offset: base + 16, length: 6 },
      { name: 'Inner Source MAC', value: srcMac, displayValue: srcMac, offset: base + 22, length: 6 },
      { name: 'Inner EtherType', value: etherType, displayValue: toHex(etherType, 4), offset: base + 28, length: 2 },
    );
    summary = `Ethernet frame ${srcMac} -> ${dstMac}, EtherType ${toHex(etherType, 4)}, ${frameLength} bytes`;
  } else if (protocol === 11 && headerBytes.length >= 20) {
    const ihl = ((headerBytes[0] ?? 0) & 0x0f) * 4;
    const ttl = headerBytes[8] ?? 0;
    const proto = headerBytes[9];
    const src = bytesToIPv4(headerBytes.subarray(12, 16));
    const dst = bytesToIPv4(headerBytes.subarray(16, 20));
    children.push(
      { name: 'Inner IPv4 Header Length', value: ihl, displayValue: `${ihl} bytes`, offset: base + 16, length: 1 },
      { name: 'Inner TTL', value: ttl, displayValue: `${ttl}`, offset: base + 24, length: 1 },
      { name: 'Inner Protocol', value: proto, displayValue: `${proto}`, offset: base + 25, length: 1 },
      { name: 'Inner Source IP', value: src, displayValue: src, offset: base + 28, length: 4 },
      { name: 'Inner Destination IP', value: dst, displayValue: dst, offset: base + 32, length: 4 },
    );
    summary = `IPv4 packet ${src} -> ${dst}, protocol ${proto}, ${frameLength} bytes`;
  } else if (protocol === 12 && headerBytes.length >= 40) {
    const src = bytesToIPv6(headerBytes.subarray(8, 24));
    const dst = bytesToIPv6(headerBytes.subarray(24, 40));
    children.push(
      { name: 'Inner Source IPv6', value: src, displayValue: src, offset: base + 24, length: 16 },
      { name: 'Inner Destination IPv6', value: dst, displayValue: dst, offset: base + 40, length: 16 },
    );
    summary = `IPv6 packet ${src} -> ${dst}, ${frameLength} bytes`;
  }
  return { children, summary };
}

/** Decode a flow record body by (enterprise, format). */
function parseFlowRecord(enterprise: number, format: number, record: PacketReader, base: number): { children: ParsedField[]; summary: string | null } {
  const children: ParsedField[] = [];
  let summary: string | null = null;
  if (enterprise === 0 && format === 1) {
    const raw = parseRawPacketHeader(record, base);
    children.push(...raw.children);
    summary = raw.summary;
  } else if (enterprise === 0 && format === 2) {
    // Ethernet Frame Data (sFlow format 2, 24-byte body: MAC fields are XDR-padded to 8 bytes).
    const bodyLen = record.remaining;
    if (bodyLen >= 20) {
      const padded = bodyLen >= 24;
      const lengthOff = record.absoluteOffset;
      const macPacketLength = record.readUint32();
      const srcOff = record.absoluteOffset;
      const srcMac = record.readMac();
      if (padded) record.readBytes(2);
      const dstOff = record.absoluteOffset;
      const dstMac = record.readMac();
      if (padded) record.readBytes(2);
      const typeOff = record.absoluteOffset;
      const etherType = record.readUint32();
      children.push(
        { name: 'Length of MAC Packet', value: macPacketLength, displayValue: `${macPacketLength} bytes`, offset: lengthOff, length: 4 },
        { name: 'Source MAC Address', value: srcMac, displayValue: srcMac, offset: srcOff, length: 6 },
        { name: 'Destination MAC Address', value: dstMac, displayValue: dstMac, offset: dstOff, length: 6 },
        { name: 'Ethernet Packet Type', value: etherType, displayValue: `${etherType} (${toHex(etherType & 0xffff, 4)})`, offset: typeOff, length: 4 },
      );
      summary = `Ethernet frame ${srcMac} -> ${dstMac}, EtherType ${toHex(etherType & 0xffff, 4)}, ${macPacketLength} bytes`;
    } else if (bodyLen > 0) {
      const data = record.readRemaining();
      children.push({ name: 'Ethernet Frame Data (truncated)', value: bytesToHex(data), displayValue: `${data.length} bytes`, offset: base, length: data.length });
    }
  } else if (enterprise === 0 && format === 3) {
    // IPv4 Data (sFlow format 3, 32-byte body).
    const bodyLen = record.remaining;
    if (bodyLen >= 32) {
      const lengthOff = record.absoluteOffset;
      const ipLength = record.readUint32();
      const protoOff = record.absoluteOffset;
      const ipProto = record.readUint32();
      const srcOff = record.absoluteOffset;
      const src = record.readIPv4();
      const dstOff = record.absoluteOffset;
      const dst = record.readIPv4();
      const srcPortOff = record.absoluteOffset;
      const srcPort = record.readUint32();
      const dstPortOff = record.absoluteOffset;
      const dstPort = record.readUint32();
      const flagsOff = record.absoluteOffset;
      const tcpFlags = record.readUint32();
      const tosOff = record.absoluteOffset;
      const tos = record.readUint32();
      const protoText = ipProto === 6 ? 'TCP' : ipProto === 17 ? 'UDP' : ipProto === 1 ? 'ICMP' : `${ipProto}`;
      children.push(
        { name: 'Length of IP Packet', value: ipLength, displayValue: `${ipLength} bytes`, offset: lengthOff, length: 4 },
        { name: 'IP Protocol', value: ipProto, displayValue: `${protoText} (${ipProto})`, offset: protoOff, length: 4 },
        { name: 'Source IP Address', value: src, displayValue: src, offset: srcOff, length: 4 },
        { name: 'Destination IP Address', value: dst, displayValue: dst, offset: dstOff, length: 4 },
        { name: 'Source Port', value: srcPort, displayValue: `${srcPort}`, offset: srcPortOff, length: 4 },
        { name: 'Destination Port', value: dstPort, displayValue: `${dstPort}`, offset: dstPortOff, length: 4 },
        { name: 'TCP Flags', value: tcpFlags, displayValue: toHex(tcpFlags, 8), offset: flagsOff, length: 4 },
        { name: 'Type of Service', value: tos, displayValue: toHex(tos, 8), offset: tosOff, length: 4 },
      );
      summary = `IPv4 ${src}:${srcPort} -> ${dst}:${dstPort}, protocol ${protoText}, ${ipLength} bytes`;
    } else if (bodyLen > 0) {
      const data = record.readRemaining();
      children.push({ name: 'IPv4 Data (truncated)', value: bytesToHex(data), displayValue: `${data.length} bytes`, offset: base, length: data.length });
    }
  } else if (enterprise === 0 && format === 4) {
    // IPv6 Data (sFlow format 4, 56-byte body).
    const bodyLen = record.remaining;
    if (bodyLen >= 56) {
      const lengthOff = record.absoluteOffset;
      const ipLength = record.readUint32();
      const nextOff = record.absoluteOffset;
      const nextHeader = record.readUint32();
      const srcOff = record.absoluteOffset;
      const src = record.readIPv6();
      const dstOff = record.absoluteOffset;
      const dst = record.readIPv6();
      const srcPortOff = record.absoluteOffset;
      const srcPort = record.readUint32();
      const dstPortOff = record.absoluteOffset;
      const dstPort = record.readUint32();
      const flagsOff = record.absoluteOffset;
      const tcpFlags = record.readUint32();
      const prioOff = record.absoluteOffset;
      const priority = record.readUint32();
      const nextText = nextHeader === 6 ? 'TCP' : nextHeader === 17 ? 'UDP' : nextHeader === 58 ? 'ICMPv6' : `${nextHeader}`;
      children.push(
        { name: 'Length of IP Packet', value: ipLength, displayValue: `${ipLength} bytes`, offset: lengthOff, length: 4 },
        { name: 'Next Header', value: nextHeader, displayValue: `${nextText} (${nextHeader})`, offset: nextOff, length: 4 },
        { name: 'Source IPv6 Address', value: src, displayValue: src, offset: srcOff, length: 16 },
        { name: 'Destination IPv6 Address', value: dst, displayValue: dst, offset: dstOff, length: 16 },
        { name: 'Source Port', value: srcPort, displayValue: `${srcPort}`, offset: srcPortOff, length: 4 },
        { name: 'Destination Port', value: dstPort, displayValue: `${dstPort}`, offset: dstPortOff, length: 4 },
        { name: 'TCP Flags', value: tcpFlags, displayValue: toHex(tcpFlags, 8), offset: flagsOff, length: 4 },
        { name: 'Priority', value: priority, displayValue: toHex(priority, 8), offset: prioOff, length: 4 },
      );
      summary = `IPv6 [${src}]:${srcPort} -> [${dst}]:${dstPort}, next header ${nextText}, ${ipLength} bytes`;
    } else if (bodyLen > 0) {
      const data = record.readRemaining();
      children.push({ name: 'IPv6 Data (truncated)', value: bytesToHex(data), displayValue: `${data.length} bytes`, offset: base, length: data.length });
    }
  } else if (enterprise === 0 && format === 1001 && record.remaining >= 16) { // Extended Switch
    const srcVlan = record.readUint32();
    const srcPrio = record.readUint32();
    const dstVlan = record.readUint32();
    const dstPrio = record.readUint32();
    children.push(
      { name: 'Source VLAN', value: srcVlan, displayValue: `${srcVlan}`, offset: base, length: 4 },
      { name: 'Source Priority', value: srcPrio, displayValue: `${srcPrio}`, offset: base + 4, length: 4 },
      { name: 'Destination VLAN', value: dstVlan, displayValue: `${dstVlan}`, offset: base + 8, length: 4 },
      { name: 'Destination Priority', value: dstPrio, displayValue: `${dstPrio}`, offset: base + 12, length: 4 },
    );
  } else if (enterprise === 0 && format === 1002 && record.remaining >= 4) { // Extended Router
    const hop = readAddress(record, base);
    children.push({ ...hop.field, name: 'Next Hop' });
    if (record.remaining >= 8) {
      const srcMask = record.readUint32();
      const dstMask = record.readUint32();
      children.push(
        { name: 'Source Mask Length', value: srcMask, displayValue: `/${srcMask}`, offset: base + hop.length, length: 4 },
        { name: 'Destination Mask Length', value: dstMask, displayValue: `/${dstMask}`, offset: base + hop.length + 4, length: 4 },
      );
    }
  } else if (enterprise === 0 && format === 1003 && record.remaining >= 16) { // Extended Gateway
    const hop = readAddress(record, base);
    children.push({ ...hop.field, name: 'Next Hop' });
    if (record.remaining >= 12) {
      const as = record.readUint32();
      const srcAs = record.readUint32();
      const srcPeerAs = record.readUint32();
      children.push(
        { name: 'AS Number', value: as, displayValue: `AS ${as}`, offset: base + hop.length, length: 4 },
        { name: 'Source AS', value: srcAs, displayValue: `AS ${srcAs}`, offset: base + hop.length + 4, length: 4 },
        { name: 'Source Peer AS', value: srcPeerAs, displayValue: `AS ${srcPeerAs}`, offset: base + hop.length + 8, length: 4 },
      );
    }
    if (record.remaining >= 4) {
      const pathOff = record.absoluteOffset;
      const pathLen = record.readUint32();
      const asPath: number[] = [];
      for (let i = 0; i < pathLen && record.remaining >= 4; i++) asPath.push(record.readUint32());
      children.push({ name: 'AS Path', value: asPath.length, displayValue: asPath.map((x) => `AS ${x}`).join(' '), offset: pathOff, length: 4 + asPath.length * 4 });
    }
    if (record.remaining >= 4) {
      const commOff = record.absoluteOffset;
      const comLen = record.readUint32();
      const communities: string[] = [];
      for (let i = 0; i < comLen && record.remaining >= 4; i++) {
        const c = record.readUint32();
        communities.push(`${c >> 16}:${c & 0xffff}`);
      }
      children.push({ name: 'Communities', value: communities.length, displayValue: communities.join(' '), offset: commOff, length: 4 + communities.length * 4 });
    }
    if (record.remaining >= 4) {
      const localPrefOff = record.absoluteOffset;
      const localPref = record.readUint32();
      children.push({ name: 'Local Preference', value: localPref, displayValue: `${localPref}`, offset: localPrefOff, length: 4 });
    }
  } else if (enterprise === 0 && format === 1006) { // Extended MPLS
    if (record.remaining >= 4) {
      const hop = readAddress(record, base);
      children.push({ ...hop.field, name: 'Next Hop' });
    }
    for (const label of ['In', 'Out'] as const) {
      if (record.remaining >= 4) {
        const stackOff = record.absoluteOffset;
        const stackLen = record.readUint32();
        const labels: string[] = [];
        for (let i = 0; i < stackLen && record.remaining >= 4; i++) {
          const word = record.readUint32();
          labels.push(`${word >>> 12}`);
        }
        children.push({ name: `${label} MPLS Label Stack`, value: labels.length, displayValue: labels.join(', ') || '(empty)', offset: stackOff, length: 4 + labels.length * 4 });
      }
    }
  } else if (record.remaining > 0) {
    const data = record.readRemaining();
    children.push({ name: 'Record Data', value: bytesToHex(data), displayValue: `${data.length} bytes (enterprise ${enterprise}, format ${format})`, offset: base, length: data.length });
  }
  return { children, summary };
}

/** Decode a counter record body by (enterprise, format). */
function parseCounterRecord(enterprise: number, format: number, record: PacketReader, base: number): ParsedField[] {
  const children: ParsedField[] = [];
  const u32 = (): number => record.readUint32();
  const u64 = (): bigint => record.readUint64();
  // FIX: the Generic Interface Counters body is 88 bytes (19 fields), not 44.
  if (enterprise === 0 && format === 1 && record.remaining >= 88) { // Generic Interface Counters
    const ifIndex = u32();
    const ifType = u32();
    const ifSpeed = u64();
    const ifDirection = u32();
    const ifStatus = u32();
    const inOctets = u64();
    const inUcast = u32();
    const inMulticast = u32();
    const inBroadcast = u32();
    const inDiscards = u32();
    const inErrors = u32();
    const inUnknown = u32();
    const outOctets = u64();
    const outUcast = u32();
    const outMulticast = u32();
    const outBroadcast = u32();
    const outDiscards = u32();
    const outErrors = u32();
    const promiscuous = u32();
    children.push(
      { name: 'ifIndex', value: ifIndex, displayValue: `${ifIndex}`, offset: base, length: 4 },
      { name: 'ifType', value: ifType, displayValue: `${ifType}`, offset: base + 4, length: 4 },
      { name: 'ifSpeed', value: ifSpeed, displayValue: `${ifSpeed} bps`, offset: base + 8, length: 8 },
      { name: 'ifDirection', value: ifDirection, displayValue: ifDirection === 0 ? 'unknown (0)' : ifDirection === 1 ? 'full-duplex (1)' : ifDirection === 2 ? 'half-duplex (2)' : ifDirection === 3 ? 'in (3)' : ifDirection === 4 ? 'out (4)' : `${ifDirection}`, offset: base + 16, length: 4 },
      { name: 'ifStatus', value: ifStatus, displayValue: `${(ifStatus & 1) === 1 ? 'up' : 'down'}, ${(ifStatus >> 1) === 1 ? 'full-duplex' : (ifStatus >> 1) === 2 ? 'half-duplex' : 'unknown'}`, offset: base + 20, length: 4 },
      { name: 'ifInOctets', value: inOctets, displayValue: `${inOctets}`, offset: base + 24, length: 8 },
      { name: 'ifInUcastPkts', value: inUcast, displayValue: `${inUcast}`, offset: base + 32, length: 4 },
      { name: 'ifInMulticastPkts', value: inMulticast, displayValue: `${inMulticast}`, offset: base + 36, length: 4 },
      { name: 'ifInBroadcastPkts', value: inBroadcast, displayValue: `${inBroadcast}`, offset: base + 40, length: 4 },
      { name: 'ifInDiscards', value: inDiscards, displayValue: `${inDiscards}`, offset: base + 44, length: 4 },
      { name: 'ifInErrors', value: inErrors, displayValue: `${inErrors}`, offset: base + 48, length: 4 },
      { name: 'ifInUnknownProtos', value: inUnknown, displayValue: `${inUnknown}`, offset: base + 52, length: 4 },
      { name: 'ifOutOctets', value: outOctets, displayValue: `${outOctets}`, offset: base + 56, length: 8 },
      { name: 'ifOutUcastPkts', value: outUcast, displayValue: `${outUcast}`, offset: base + 64, length: 4 },
      { name: 'ifOutMulticastPkts', value: outMulticast, displayValue: `${outMulticast}`, offset: base + 68, length: 4 },
      { name: 'ifOutBroadcastPkts', value: outBroadcast, displayValue: `${outBroadcast}`, offset: base + 72, length: 4 },
      { name: 'ifOutDiscards', value: outDiscards, displayValue: `${outDiscards}`, offset: base + 76, length: 4 },
      { name: 'ifOutErrors', value: outErrors, displayValue: `${outErrors}`, offset: base + 80, length: 4 },
      { name: 'ifPromiscuousMode', value: promiscuous, displayValue: `${promiscuous}`, offset: base + 84, length: 4 },
    );
  } else if (enterprise === 0 && format === 2 && record.remaining >= 52) { // Ethernet Interface Counters
    const names = ['dot3StatsAlignmentErrors', 'dot3StatsFCSErrors', 'dot3StatsSingleCollisionFrames', 'dot3StatsMultipleCollisionFrames', 'dot3StatsSQETestErrors', 'dot3StatsDeferredTransmissions', 'dot3StatsLateCollisions', 'dot3StatsExcessiveCollisions', 'dot3StatsInternalMacTransmitErrors', 'dot3StatsCarrierSenseErrors', 'dot3StatsFrameTooLongs', 'dot3StatsInternalMacReceiveErrors', 'dot3StatsSymbolErrors'];
    for (let i = 0; i < names.length; i++) {
      const v = u32();
      children.push({ name: names[i] ?? `dot3Stats${i}`, value: v, displayValue: `${v}`, offset: base + i * 4, length: 4 });
    }
  // FIX: the VLAN Counters body is 28 bytes (u32 + u64 + 4 x u32), not 24.
  } else if (enterprise === 0 && format === 1001 && record.remaining >= 28) { // VLAN Counters
    const vlanId = u32();
    const octets = u64();
    const ucast = u32();
    const multicast = u32();
    const broadcast = u32();
    const discards = u32();
    children.push(
      { name: 'VLAN ID', value: vlanId, displayValue: `${vlanId}`, offset: base, length: 4 },
      { name: 'VLAN Octets', value: octets, displayValue: `${octets}`, offset: base + 4, length: 8 },
      { name: 'VLAN Unicast Packets', value: ucast, displayValue: `${ucast}`, offset: base + 12, length: 4 },
      { name: 'VLAN Multicast Packets', value: multicast, displayValue: `${multicast}`, offset: base + 16, length: 4 },
      { name: 'VLAN Broadcast Packets', value: broadcast, displayValue: `${broadcast}`, offset: base + 20, length: 4 },
      { name: 'VLAN Discards', value: discards, displayValue: `${discards}`, offset: base + 24, length: 4 },
    );
  } else if (record.remaining > 0) {
    const data = record.readRemaining();
    children.push({ name: 'Counter Data', value: bytesToHex(data), displayValue: `${data.length} bytes (enterprise ${enterprise}, format ${format})`, offset: base, length: data.length });
  }
  return children;
}

/**
 * sFlow v5 parser (UDP 6343).
 */
export function parseSFlow(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 28) return null;
  const startOffset = reader.absoluteOffset;
  const version = reader.readUint32();
  if (version !== 5) return null;
  const addrType = reader.readUint32();
  if (addrType === 2 && reader.remaining < 32) return null;
  const agentIpOffset = reader.absoluteOffset;
  let agentIp: string;
  if (addrType === 2 && reader.remaining >= 16) {
    agentIp = bytesToIPv6(reader.readBytes(16));
  } else {
    agentIp = bytesToIPv4(reader.readBytes(4));
  }
  const agentLen = reader.absoluteOffset - agentIpOffset;
  reader.customField('Agent Address', agentIp, `${agentIp} (${addressType(addrType)})`, agentIpOffset, agentLen);
  const subAgentId = reader.fieldUint32('Sub-Agent ID', { displayValue: (v) => `${v}` });
  const seqNum = reader.fieldUint32('Sequence Number', { displayValue: (v) => `${v}` });
  const sysUptime = reader.fieldUint32('System Uptime', { displayValue: (v) => `${v} ms (${(v / 1000).toFixed(2)} s)` });
  const samplesCount = reader.fieldUint32('Samples Count', { displayValue: (v) => `${v} sample(s)` });
  const samplesStart = reader.absoluteOffset;

  const sampleChildren: ParsedField[] = [];
  const sampleSummaries: string[] = [];
  let firstPacketSummary: string | null = null;
  for (let i = 0; i < samplesCount && reader.remaining >= 8; i++) {
    const sStart = reader.absoluteOffset;
    const formatRaw = reader.readUint32();
    const sampleLen = reader.readUint32();
    // FIX: unsigned shift for the enterprise field (>>> instead of >>).
    const enterprise = formatRaw >>> 12;
    const formatType = formatRaw & 0x0fff;
    const typeName = SAMPLE_TYPES[formatType] ?? `Sample Type ${formatType}`;
    sampleSummaries.push(typeName);
    const sample = reader.createSubReader(sampleLen);
    const itemChildren: ParsedField[] = [
      { name: 'Enterprise', value: enterprise, displayValue: enterprise === 0 ? 'Standard (0)' : `${enterprise}`, offset: sStart, length: 4, bitOffset: 0, bitLength: 20 },
      { name: 'Sample Format', value: formatType, displayValue: `${typeName} (${formatType})`, offset: sStart, length: 4, bitOffset: 20, bitLength: 12 },
      { name: 'Sample Length', value: sampleLen, displayValue: `${sampleLen} bytes`, offset: sStart + 4, length: 4 },
    ];
    const isFlow = formatType === 1 || formatType === 3;
    const isCounter = formatType === 2 || formatType === 4;
    const headerLen = formatType === 3 ? 44 : formatType === 1 ? 32 : formatType === 4 ? 16 : 12;
    if ((isFlow || isCounter) && sample.remaining >= headerLen) {
      const sSeq = sample.readUint32();
      itemChildren.push({ name: 'Sequence Number', value: sSeq, displayValue: `${sSeq}`, offset: sStart + 8, length: 4 });
      if (formatType === 3 || formatType === 4) {
        const srcType = sample.readUint32();
        const srcIndex = sample.readUint32();
        itemChildren.push(
          { name: 'Source Type', value: srcType, displayValue: `${srcType}`, offset: sStart + 12, length: 4 },
          { name: 'Source Index', value: srcIndex, displayValue: `${srcIndex}`, offset: sStart + 16, length: 4 },
        );
      } else {
        const srcId = sample.readUint32();
        itemChildren.push({ name: 'Source ID', value: srcId, displayValue: `${srcId} (type ${srcId >>> 24}, index ${srcId & 0xffffff})`, offset: sStart + 12, length: 4 });
      }
      if (isFlow) {
        const rate = sample.readUint32();
        const pool = sample.readUint32();
        const drops = sample.readUint32();
        itemChildren.push(
          { name: 'Sampling Rate', value: rate, displayValue: `1-in-${rate}`, offset: sStart + (formatType === 3 ? 20 : 16), length: 4 },
          { name: 'Sample Pool', value: pool, displayValue: `${pool}`, offset: sStart + (formatType === 3 ? 24 : 20), length: 4 },
          { name: 'Drops', value: drops, displayValue: `${drops}`, offset: sStart + (formatType === 3 ? 28 : 24), length: 4 },
        );
        if (formatType === 3) {
          // FIX: Expanded Flow Sample carries interface format+value pairs (44-byte header).
          const inFmt = sample.readUint32();
          const inVal = sample.readUint32();
          const outFmt = sample.readUint32();
          const outVal = sample.readUint32();
          itemChildren.push(
            { name: 'Input Interface Format', value: inFmt, displayValue: INTERFACE_FORMATS[inFmt] ?? `${inFmt}`, offset: sStart + 32, length: 4 },
            { name: 'Input Interface Value', value: inVal, displayValue: `${inVal}`, offset: sStart + 36, length: 4 },
            { name: 'Output Interface Format', value: outFmt, displayValue: INTERFACE_FORMATS[outFmt] ?? `${outFmt}`, offset: sStart + 40, length: 4 },
            { name: 'Output Interface Value', value: outVal, displayValue: `${outVal}`, offset: sStart + 44, length: 4 },
          );
        } else {
          const inIf = sample.readUint32();
          const outIf = sample.readUint32();
          itemChildren.push(
            { name: 'Input Interface', value: inIf, displayValue: `${inIf}`, offset: sStart + 28, length: 4 },
            { name: 'Output Interface', value: outIf, displayValue: `${outIf}`, offset: sStart + 32, length: 4 },
          );
        }
      }
      const numRecords = sample.readUint32();
      itemChildren.push({ name: 'Records Count', value: numRecords, displayValue: `${numRecords} record(s)`, offset: sStart + 8 + headerLen - 4, length: 4 });
      // Flow / counter records, each bounded by its own sub-reader; padding is
      // checked BEFORE the skip.
      for (let r = 0; r < numRecords && sample.remaining >= 8; r++) {
        const rStart = sample.absoluteOffset;
        const rFormatRaw = sample.readUint32();
        const rLen = sample.readUint32();
        const rEnterprise = rFormatRaw >>> 12;
        const rFormat = rFormatRaw & 0x0fff;
        const record = sample.createSubReader(Math.min(rLen, sample.remaining));
        const base = rStart + 8;
        const flowParsed = isFlow ? parseFlowRecord(rEnterprise, rFormat, record, base) : null;
        const bodyChildren = flowParsed !== null ? flowParsed.children : parseCounterRecord(rEnterprise, rFormat, record, base);
        if (flowParsed !== null && flowParsed.summary !== null && firstPacketSummary === null) {
          firstPacketSummary = flowParsed.summary;
        }
        // Record consumed record.length bytes; compute the XDR padding against
        // the DECLARED length and only skip when the remaining bytes allow it.
        const consumed = record.length;
        const pad = (4 - (rLen % 4)) % 4;
        const hasPad = sample.remaining >= pad;
        if (hasPad) sample.skip(pad);
        itemChildren.push({
          name: `${isFlow ? 'Flow' : 'Counter'} Record: ${(isFlow ? FLOW_FORMATS : COUNTER_FORMATS)[rFormat] ?? `Format ${rFormat}`}`,
          value: rLen,
          displayValue: `${(isFlow ? FLOW_FORMATS : COUNTER_FORMATS)[rFormat] ?? `Format ${rFormat}`} (${rEnterprise === 0 ? 'standard' : `enterprise ${rEnterprise}`}, ${rLen} bytes)`,
          offset: rStart,
          length: 8 + consumed + (hasPad ? pad : 0),
          children: bodyChildren.length > 0 ? bodyChildren : undefined,
        });
      }
    } else if (sample.remaining > 0) {
      const rest = sample.readRemaining();
      itemChildren.push({ name: 'Sample Data', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: sStart + 8, length: rest.length });
    }
    if (sample.remaining > 0) sample.skip(sample.remaining);
    sampleChildren.push({
      name: `Sample ${i + 1}: ${typeName}`,
      value: typeName,
      displayValue: `${typeName} (${sampleLen} bytes)`,
      offset: sStart,
      length: 8 + sample.length,
      children: itemChildren,
    });
  }
  if (reader.remaining > 0) reader.skip(reader.remaining);
  reader.customField('sFlow Samples', sampleChildren.length, `${sampleChildren.length} sample(s): ${sampleSummaries.join(', ')}`, samplesStart, reader.absoluteOffset - samplesStart, {
    description: '采样数据报文里的 sample 列表',
    children: sampleChildren.length > 0 ? sampleChildren : undefined,
  });
  if (firstPacketSummary !== null) {
    context.metadata.firstSampledPacket = firstPacketSummary;
  }
  return {
    id: `layer_sflow_${startOffset}`,
    protocol: 'sFlow',
    layerCategory: 'Application',
    summary: `sFlow v5, Agent ${agentIp}, Sub-Agent ${subAgentId}, Seq ${seqNum}, Uptime ${sysUptime} ms, ${sampleChildren.length} sample(s): ${sampleSummaries.slice(0, 3).join(', ')}`,
    headerLength: reader.absoluteOffset - startOffset,
    offset: startOffset,
    length: reader.absoluteOffset - startOffset,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_sflow_message_format',
    color: '#0ea5e9',
    truncated: reader.truncated ? true : undefined,
  };
}

// Registration.
registry.register('sflow', parseSFlow, ['sflow5', 'sflowv5']);
registry.registerUdpPort(6343, 'sflow');
