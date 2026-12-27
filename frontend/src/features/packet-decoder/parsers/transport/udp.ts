// frontend/src/features/packet-decoder/parsers/transport/udp.ts
// UDP (RFC 768) parser: strict length handling, checksum verification, and
// port-based upper-protocol resolution via the registry.
import type { ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { calculateIPv4PseudoChecksum, calculateIPv6PseudoChecksum, toHex } from '../../engine/utils';

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

export const WELL_KNOWN_PORTS: Record<number, string> = {
  53: 'DNS',
  67: 'DHCP-Server',
  68: 'DHCP-Client',
  69: 'TFTP',
  123: 'NTP',
  137: 'NetBIOS-NS',
  138: 'NetBIOS-DGM',
  161: 'SNMP',
  162: 'SNMP-Trap',
  389: 'LDAP',
  500: 'IKE',
  514: 'Syslog',
  520: 'RIP',
  546: 'DHCPv6-Client',
  547: 'DHCPv6-Server',
  1719: 'H.323 RAS',
  1812: 'RADIUS-Auth',
  1813: 'RADIUS-Acct',
  3232: 'MDNS',
  4500: 'NAT-T-IKE',
  4789: 'VXLAN',
  5060: 'SIP',
  5353: 'mDNS',
};

function portName(port: number): string {
  return WELL_KNOWN_PORTS[port] ? `${port} (${WELL_KNOWN_PORTS[port]})` : `${port}`;
}

/** Pick the upper-protocol candidate that actually parses the payload. */
function probeCandidates(
  cands: string[],
  payload: Uint8Array | null,
  payloadOffset: number,
  context: ParseContext,
): string | null {
  if (!payload || payload.length <= 0) return null;
  for (const name of cands) {
    const fn = registry.getParser(name);
    if (!fn) continue;
    const probe = new PacketReader(payload, payloadOffset);
    try {
      const probeResult = fn(probe, context);
      if (probeResult !== null) return name;
    } catch {
      // Probing must never break the UDP parse.
      continue;
    }
  }
  return null;
}

/**
 * UDP parser.
 */
export function parseUDP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 8) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const segLen = reader.remaining;
  const segCopy = reader.peekBytes(segLen);

  // 1. Source Port.
  const srcPort = reader.fieldUint16('Source Port', {
    displayValue: (v) => portName(v),
    description: 'Source port number',
  });
  // 2. Destination Port.
  const dstPort = reader.fieldUint16('Destination Port', {
    displayValue: (v) => portName(v),
    description: 'Destination port number',
  });
  // 3. Length.
  const udpLen = reader.fieldUint16('Length', {
    displayValue: (v) => `${v} bytes`,
    description: 'Total UDP length (8-byte header plus data)',
  });
  // 4. Checksum.
  const storedChecksumOffset = reader.absoluteOffset;
  const storedChecksum = reader.fieldUint16('Checksum', {
    displayValue: (v) => (v === 0 ? '0x0000 (not computed)' : hx(v, 4)),
    description: 'UDP checksum (over pseudo-header, header and data)',
  });

  const isIPv6Jumbogram = udpLen === 0 && context.srcIpBytes?.length === 16;
  const effectiveUdpLen = isIPv6Jumbogram ? segLen : udpLen;

  let isError = false;
  let errorSummary = '';
  if (udpLen > 0 && udpLen < 8) {
    isError = true;
    errorSummary = ' (malformed: declared length < 8)';
  } else if (udpLen === 0 && !isIPv6Jumbogram) {
    isError = true;
    errorSummary = ' (malformed: zero declared length)';
  } else if (effectiveUdpLen - 8 > reader.remaining) {
    isError = true;
    errorSummary = ' (truncated: payload shorter than declared)';
  }

  // Payload: strictly bounded by the declared length. A valid empty UDP
  // (Length = 8) yields 0 bytes - never leak Ethernet padding as payload.
  const payloadLen = isError && effectiveUdpLen <= 8 ? reader.remaining : Math.max(0, Math.min(effectiveUdpLen - 8, reader.remaining));
  const payloadOffset = reader.absoluteOffset;
  const payload = payloadLen > 0 ? reader.readBytes(payloadLen) : null;

  // Checksum verification (0 is valid in IPv4, invalid in IPv6 per RFC 2460).
  let checksumDisplay = storedChecksum === 0 ? '0x0000 (not computed)' : hx(storedChecksum, 4);
  let checksumStatus: 'valid' | 'invalid' | 'unchecked' | 'zero' = 'unchecked';
  if (context.srcIpBytes && context.dstIpBytes && !isError && effectiveUdpLen >= 8) {
    if (storedChecksum === 0 && context.srcIpBytes.length === 16) {
      checksumStatus = 'invalid';
      checksumDisplay += ' [invalid: zero checksum not allowed in IPv6]';
    } else if (storedChecksum !== 0) {
      const verifyLen = Math.min(effectiveUdpLen, segLen);
      const verifyCopy = new Uint8Array(segCopy.subarray(0, verifyLen));
      verifyCopy[storedChecksumOffset - startOffset] = 0;
      verifyCopy[storedChecksumOffset - startOffset + 1] = 0;
      const proto = 17;
      const computed =
        context.srcIpBytes.length === 4
          ? calculateIPv4PseudoChecksum(context.srcIpBytes, context.dstIpBytes, proto, verifyCopy)
          : calculateIPv6PseudoChecksum(context.srcIpBytes, context.dstIpBytes, proto, verifyCopy);
      const expected = (computed & 0xffff) === 0 ? 0xffff : (computed & 0xffff);
      const ok = expected === storedChecksum;
      checksumStatus = ok ? 'valid' : 'invalid';
      checksumDisplay += ` [${ok ? 'correct' : 'incorrect, expected ' + hx(expected, 4)}]`;
    } else {
      checksumStatus = 'zero';
      checksumDisplay += ' [valid in IPv4]';
    }
  } else {
    checksumDisplay += ' [not verified]';
  }
  reader.customField('Checksum Verification', checksumDisplay, checksumDisplay, storedChecksumOffset, 2, {
    description: 'UDP checksum verification result (pseudo-header based)',
    checksumStatus,
    isError: checksumStatus === 'invalid' ? true : undefined,
  });

  // Upper-protocol resolution via both ports (probe when ambiguous).
  const cands = registry.getCandidatesByUdpPort(srcPort, dstPort);
  let nextProtocol: string | null = null;
  if (cands.length === 1) {
    nextProtocol = cands[0] ?? null;
  } else if (cands.length > 1) {
    nextProtocol = probeCandidates(cands, payload, payloadOffset, context) ?? cands[0] ?? null;
  }

  context.transportProto = 'udp';
  context.srcPort = srcPort;
  context.dstPort = dstPort;

  return {
    id: `layer_udp_${startOffset}`,
    protocol: 'UDP',
    layerCategory: 'Transport',
    summary: `User Datagram Protocol, Src Port: ${portName(srcPort)}, Dst Port: ${portName(dstPort)}, Length: ${udpLen} bytes${errorSummary}`,
    headerLength: 8,
    offset: startOffset,
    length: 8 + (payload === null ? 0 : payload.length),
    fields: reader.fields,
    payload,
    payloadOffset: payload === null ? undefined : payloadOffset,
    nextProtocol,
    isError: isError ? true : undefined,
    docKey: 'cd_feature_udp_message_format',
    color: '#0284c7',
  };
}

// Registration.
registry.register('udp', parseUDP);
registry.registerIpProto(17, 'udp');
registry.registerUdpPort(53, 'dns');
registry.registerUdpPort(161, 'snmp');
registry.registerUdpPort(69, 'tftp');
registry.registerUdpPort(123, 'ntp');
registry.registerUdpPort(514, 'syslog');
registry.registerUdpPort(4789, 'vxlan');
registry.registerUdpPort(5060, 'sip');