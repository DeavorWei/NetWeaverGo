// frontend/src/features/packet-decoder/parsers/link/linuxSll.ts
// Linux cooked capture v1 (SLL, DLT 113) and v2 (SLL2, DLT 276) link headers.
import type { ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { toHex } from '../../engine/utils';

type NextProto = ProtocolRef | string | null;

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

const SLL_PACKET_TYPES: Record<number, string> = {
  0: 'Unicast to us',
  1: 'Broadcast',
  2: 'Multicast',
  3: 'Unicast to another host',
  4: 'Outgoing (sent by us)',
};

const ARPHRD_NAMES: Record<number, string> = {
  0: 'NetROM',
  1: 'Ethernet',
  2: 'Experimental Ethernet',
  3: 'AX.25',
  6: 'IEEE 802',
  7: 'ARCNET',
  8: 'LocalTalk',
  15: 'Frame Relay DLCI',
  19: 'ATM',
  24: 'IEEE 1394 (FireWire)',
  256: 'SLIP',
  512: 'PPP',
  519: 'Raw IP',
  768: 'IP-in-IP Tunnel',
  769: 'IPv6 Tunnel',
  772: 'Loopback',
  774: 'FDDI',
  776: 'IPv6-in-IPv4 (SIT)',
  778: 'IPGRE',
  801: 'IEEE 802.11',
  803: 'IEEE 802.11 Radiotap',
  823: 'IPv6 GRE (IP6GRE)',
  65534: 'None',
};

function packetTypeName(value: number): string {
  return SLL_PACKET_TYPES[value] ?? `Unknown (${value})`;
}

function arphrdName(value: number): string {
  return ARPHRD_NAMES[value] ?? `Unknown (${value})`;
}

/** Linux cooked capture v1 (SLL, DLT 113): fixed 16-byte header. */
export function parseLinuxSll(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 16) return null;

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;

  // 16-byte SLL header: Packet Type(2) ARPHRD(2) LL Addr Len(2) Address(8) Protocol(2).
  const packetType = reader.fieldUint16('Packet Type', {
    displayValue: (v) => `${packetTypeName(v)} (${hx(v, 4)})`,
    description: 'SLL packet type (0 unicast, 1 broadcast, 2 multicast, 3 other host, 4 outgoing)',
  });
  const arphrd = reader.fieldUint16('ARPHRD Type', {
    displayValue: (v) => `${arphrdName(v)} (${hx(v, 4)})`,
    description: 'Link-layer device type (ARPHRD_*)',
  });
  reader.fieldUint16('Link-Layer Address Length', {
    displayValue: (v) => `${v} byte(s)`,
    description: 'Length of the link-layer address field (0-8)',
  });
  reader.fieldBytes('Link-Layer Address', 8, 'Link-layer address (padded to 8 bytes)');
  const protocol = reader.fieldUint16('Protocol', {
    displayValue: (v) => `EtherType ${hx(v, 4)}`,
    description: 'Upper-layer protocol in EtherType namespace (big-endian)',
  });

  const headerLength = reader.cursor - initialCursor;
  const payloadOffset = reader.absoluteOffset;
  const payloadBytes = reader.readRemaining();
  const payload = payloadBytes.length > 0 ? payloadBytes : null;
  const nextProtocol: NextProto = { ns: 'ethertype', value: protocol };

  context.l2Protocol = 'linux-sll';
  context.etherType = protocol;
  context.metadata['sllPacketType'] = packetType;
  context.metadata['arphrd'] = arphrd;

  return {
    id: `layer_linux_sll_${startOffset}`,
    protocol: 'Linux Cooked Capture v1',
    layerCategory: 'Link',
    summary: `Linux cooked capture v1 (SLL), Packet Type: ${packetTypeName(packetType)}, ARPHRD: ${arphrdName(arphrd)}, Protocol: ${hx(protocol, 4)}`,
    headerLength,
    offset: startOffset,
    length: headerLength + payloadBytes.length,
    fields: reader.fields,
    payload,
    payloadOffset,
    nextProtocol,
    color: '#3b82f6',
    truncated: reader.truncated ? true : undefined,
  };
}

/** Linux cooked capture v2 (SLL2, DLT 276): fixed 20-byte header. */
export function parseLinuxSll2(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 20) return null;

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;

  // 20-byte SLL2 header: Protocol(2) Reserved(2) Interface Index(4) ARPHRD(2)
  // Packet Type(1) LL Addr Len(1) Address(8).
  const protocol = reader.fieldUint16('Protocol', {
    displayValue: (v) => `EtherType ${hx(v, 4)}`,
    description: 'Upper-layer protocol in EtherType namespace (big-endian)',
  });
  reader.fieldUint16('Reserved', {
    displayValue: (v) => hx(v, 4),
    description: 'Reserved (must be zero on transmission)',
  });
  reader.fieldUint32('Interface Index', {
    displayValue: (v) => `${v}`,
    description: 'Interface index the packet was captured on',
  });
  const arphrd = reader.fieldUint16('ARPHRD Type', {
    displayValue: (v) => `${arphrdName(v)} (${hx(v, 4)})`,
    description: 'Link-layer device type (ARPHRD_*)',
  });
  const packetType = reader.fieldUint8('Packet Type', {
    displayValue: (v) => `${packetTypeName(v)} (${hx(v, 2)})`,
    description: 'SLL packet type',
  });
  reader.fieldUint8('Link-Layer Address Length', {
    displayValue: (v) => `${v} byte(s)`,
    description: 'Length of the link-layer address field (0-8)',
  });
  reader.fieldBytes('Link-Layer Address', 8, 'Link-layer address (padded to 8 bytes)');

  const headerLength = reader.cursor - initialCursor;
  const payloadOffset = reader.absoluteOffset;
  const payloadBytes = reader.readRemaining();
  const payload = payloadBytes.length > 0 ? payloadBytes : null;
  const nextProtocol: NextProto = { ns: 'ethertype', value: protocol };

  context.l2Protocol = 'linux-sll2';
  context.etherType = protocol;
  context.metadata['sllPacketType'] = packetType;
  context.metadata['arphrd'] = arphrd;

  return {
    id: `layer_linux_sll2_${startOffset}`,
    protocol: 'Linux Cooked Capture v2',
    layerCategory: 'Link',
    summary: `Linux cooked capture v2 (SLL2), Packet Type: ${packetTypeName(packetType)}, ARPHRD: ${arphrdName(arphrd)}, Protocol: ${hx(protocol, 4)}`,
    headerLength,
    offset: startOffset,
    length: headerLength + payloadBytes.length,
    fields: reader.fields,
    payload,
    payloadOffset,
    nextProtocol,
    color: '#3b82f6',
    truncated: reader.truncated ? true : undefined,
  };
}

// Registration (DLT 113 / 276 are mapped in the engine registry).
registry.register('linux-sll', parseLinuxSll, ['sll', 'linux-cooked', 'linux-cooked-v1']);
registry.register('linux-sll2', parseLinuxSll2, ['sll2', 'linux-cooked-v2']);
