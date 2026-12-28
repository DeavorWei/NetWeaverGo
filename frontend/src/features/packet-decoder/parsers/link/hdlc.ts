// frontend/src/features/packet-decoder/parsers/link/hdlc.ts
// Cisco HDLC (RFC 1549-style addressing) / PPP-in-HDLC / SLARP (RFC 1548 appendix).
import type { ParsedField, ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToIPv4, toHex } from '../../engine/utils';

type NextProto = ProtocolRef | string | null;

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

export const HDLC_PROTO_NAMES: Record<number, string> = {
  0x0800: 'IPv4 (Internet Protocol version 4)',
  0x0806: 'ARP (Address Resolution Protocol)',
  0x2000: 'CDP (Cisco Discovery Protocol)',
  0x8035: 'SLARP (Serial Line Address Resolution Protocol)',
  0xfefe: 'IS-IS (Intermediate System to Intermediate System)',
  0x86dd: 'IPv6 (Internet Protocol version 6)',
  0x88cc: 'LLDP (Link Layer Discovery Protocol)',
  0x8847: 'MPLS Unicast',
  0x8848: 'MPLS Multicast',
};

const SLARP_CODES: Record<number, string> = {
  0: 'Address Request',
  1: 'Address Reply',
  2: 'Line Keepalive',
};

/** Parse an SLARP address request/reply body (IP 4B, Netmask 4B, Reserved 2B). */
function parseSlarpAddress(reader: PacketReader): ParsedField[] {
  const children: ParsedField[] = [];
  if (reader.remaining >= 4) {
    const ipOffset = reader.absoluteOffset;
    const ip = bytesToIPv4(reader.readBytes(4));
    children.push({ name: 'IP Address', value: ip, displayValue: ip, offset: ipOffset, length: 4 });
  }
  if (reader.remaining >= 4) {
    const maskOffset = reader.absoluteOffset;
    const mask = bytesToIPv4(reader.readBytes(4));
    children.push({ name: 'Netmask', value: mask, displayValue: mask, offset: maskOffset, length: 4 });
  }
  if (reader.remaining >= 2) {
    const resOffset = reader.absoluteOffset;
    const reserved = reader.readUint16();
    children.push({ name: 'Reserved', value: reserved, displayValue: hx(reserved, 4), offset: resOffset, length: 2 });
  }
  return children;
}

/**
 * Parse an SLARP keepalive body: My Sequence (4B), Peer Sequence (4B),
 * Reliability (2B), and Uptime (4B, seconds since reboot).
 */
function parseSlarpKeepalive(reader: PacketReader): ParsedField[] {
  const children: ParsedField[] = [];
  if (reader.remaining >= 4) {
    const off = reader.absoluteOffset;
    const mySeq = reader.readUint32();
    children.push({ name: 'My Sequence Number', value: mySeq, displayValue: `${mySeq} (${hx(mySeq, 8)})`, offset: off, length: 4 });
  }
  if (reader.remaining >= 4) {
    const off = reader.absoluteOffset;
    const peerSeq = reader.readUint32();
    children.push({ name: 'Peer Sequence Number', value: peerSeq, displayValue: `${peerSeq} (${hx(peerSeq, 8)})`, offset: off, length: 4 });
  }
  if (reader.remaining >= 2) {
    const off = reader.absoluteOffset;
    const reliability = reader.readUint16();
    children.push({ name: 'Reliability', value: reliability, displayValue: `${hx(reliability, 4)} (0xFFFF = fully reliable)`, offset: off, length: 2 });
  }
  if (reader.remaining >= 4) {
    const off = reader.absoluteOffset;
    const uptime = reader.readUint32();
    children.push({ name: 'Uptime', value: uptime, displayValue: `${uptime} seconds (${Math.floor(uptime / 3600)}h ${Math.floor((uptime % 3600) / 60)}m)`, offset: off, length: 4 });
  }
  return children;
}

/**
 * HDLC parser: PPP in HDLC framing (0xFF 0x03) or Cisco HDLC with an
 * EtherType-style protocol field.
 */
export function parseHDLC(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;

  // 1. Address Field (1 byte).
  const addrOffset = reader.absoluteOffset;
  const address = reader.readUint8();
  let addrDisplay = `${hx(address, 2)}`;
  if (address === 0x0f) addrDisplay += ' (Cisco HDLC Unicast)';
  else if (address === 0x8f) addrDisplay += ' (Cisco HDLC Broadcast)';
  else if (address === 0xff) addrDisplay += ' (PPP All-Stations)';
  reader.customField('Address', address, addrDisplay, addrOffset, 1, {
    description: 'HDLC address field (0x0F unicast, 0x8F broadcast, 0xFF PPP)',
  });

  // 2. Control Field (1 byte).
  const ctrlOffset = reader.absoluteOffset;
  const control = reader.readUint8();
  let ctrlDisplay = `${hx(control, 2)}`;
  if (control === 0x00) ctrlDisplay += ' (Cisco HDLC)';
  else if (control === 0x03) ctrlDisplay += ' (Unnumbered Information)';
  reader.customField('Control', control, ctrlDisplay, ctrlOffset, 1, {
    description: 'HDLC control field (0x00 unnumbered info, 0x03 UI frame)',
  });

  // 3. PPP in HDLC framing: hand the whole payload to the PPP parser.
  if (address === 0xff && control === 0x03) {
    const headerLength = reader.cursor - initialCursor;
    const payloadOffset = reader.absoluteOffset;
    const payload = reader.readRemaining();
    context.metadata['l2Protocol'] = 'hdlc-ppp';
    return {
      id: `layer_hdlc_${startOffset}`,
      protocol: 'HDLC-Framed PPP',
      layerCategory: 'Link',
      summary: 'PPP in HDLC Framing (Address: 0xFF, Control: 0x03)',
      headerLength,
      offset: startOffset,
      length: headerLength + payload.length,
      fields: reader.fields,
      payload,
      payloadOffset,
      nextProtocol: 'ppp',
      docKey: 'cd_feature_hdlc_ppp',
      color: '#3b82f6',
    };
  }

  // 4. Cisco HDLC: 2-byte protocol (EtherType namespace).
  const protoOffset = reader.absoluteOffset;
  const protocol = reader.readUint16();
  const protoName = HDLC_PROTO_NAMES[protocol] || `Unknown Protocol (${hx(protocol, 4)})`;
  reader.customField('Protocol', protocol, `${protoName} (${hx(protocol, 4)})`, protoOffset, 2, {
    description: 'Cisco HDLC carried protocol (EtherType namespace)',
  });

  let nextProtocol: NextProto = null;
  let payload: Uint8Array | null;
  let payloadOffset: number | undefined;
  let summary = `Cisco HDLC, Type: ${protoName.split(' ')[0]}`;
  let isError = false;

  let headerLength: number;
  if (protocol === 0x8035 && reader.remaining >= 4) {
    // SLARP: parsed inline (HDLC-specific, not a real EtherType).
    const slarpStart = reader.absoluteOffset;
    const slarpCode = reader.fieldUint32('SLARP Code', {
      displayValue: (v) => `${SLARP_CODES[v] || 'Unknown Code'} (${v})`,
      description: 'SLARP message type (0 = Request, 1 = Reply, 2 = Keepalive)',
    });
    if (slarpCode === 0 || slarpCode === 1) {
      const children = parseSlarpAddress(reader);
      reader.customField('SLARP Address', slarpCode, `${SLARP_CODES[slarpCode] || 'Code ' + slarpCode}`, slarpStart, reader.absoluteOffset - slarpStart, {
        description: 'SLARP address request/reply (IP, netmask, reserved)',
        children,
      });
      summary = `Cisco HDLC SLARP, ${SLARP_CODES[slarpCode] || 'Code ' + slarpCode}`;
    } else if (slarpCode === 2) {
      const keepStart = reader.absoluteOffset;
      const children = parseSlarpKeepalive(reader);
      const keepLen = reader.absoluteOffset - keepStart;
      reader.customField('SLARP Keepalive', slarpCode, 'SLARP Line Keepalive', keepStart, keepLen, {
        description: 'SLARP keepalive (sequences, reliability, uptime)',
        children,
      });
      summary = 'Cisco HDLC SLARP Keepalive';
    } else {
      isError = true;
      summary = `Cisco HDLC SLARP, Unknown Code ${slarpCode}`;
    }
    headerLength = reader.cursor - initialCursor;
    payloadOffset = reader.absoluteOffset;
    payload = reader.readRemaining();
  } else {
    // Broad dispatch: any EtherType value resolves through the registry.
    if (protocol === 0xfefe) {
      nextProtocol = 'isis';
    } else if (protocol === 0x88cc) {
      nextProtocol = 'lldp';
    } else {
      nextProtocol = { ns: 'ethertype', value: protocol };
    }
    headerLength = reader.cursor - initialCursor;
    payloadOffset = reader.absoluteOffset;
    payload = reader.readRemaining();
  }

  context.metadata['l2Protocol'] = 'hdlc';

  return {
    id: `layer_hdlc_${startOffset}`,
    protocol: 'Cisco HDLC',
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength + (payload === null ? 0 : payload.length),
    fields: reader.fields,
    payload,
    payloadOffset,
    nextProtocol,
    isError: isError ? true : undefined,
    docKey: 'cd_feature_hdlc_ip',
    color: '#0284c7',
  };
}

// Registration.
registry.register('hdlc', parseHDLC, ['cisco-hdlc', 'hdlc-ppp']);
registry.registerEtherType(0x2000, 'cdp');
registry.registerEtherType(0x0800, 'ipv4');
registry.registerEtherType(0x86dd, 'ipv6');
registry.registerEtherType(0x8847, 'mpls');
registry.registerEtherType(0x8848, 'mpls');
