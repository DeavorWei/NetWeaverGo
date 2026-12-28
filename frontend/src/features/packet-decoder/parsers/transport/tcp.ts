// frontend/src/features/packet-decoder/parsers/transport/tcp.ts
// TCP (RFC 793 / 9293) parser: bounded options, checksum verification, and
// port-based upper-protocol resolution via the registry.
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { calculateIPv4PseudoChecksum, calculateIPv6PseudoChecksum, bytesToHex, toHex } from '../../engine/utils';

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

export const WELL_KNOWN_PORTS: Record<number, string> = {
  20: 'FTP-Data',
  21: 'FTP-Control',
  22: 'SSH',
  23: 'Telnet',
  25: 'SMTP',
  53: 'DNS',
  79: 'Finger',
  80: 'HTTP',
  110: 'POP3',
  113: 'Ident',
  123: 'NTP',
  143: 'IMAP',
  161: 'SNMP',
  162: 'SNMP-Trap',
  179: 'BGP',
  389: 'LDAP',
  443: 'HTTPS',
  465: 'SMTPS',
  500: 'IKE',
  514: 'Syslog',
  515: 'LPD',
  520: 'RIP',
  546: 'DHCPv6-Client',
  547: 'DHCPv6-Server',
  587: 'SMTP-Submission',
  636: 'LDAPS',
  639: 'MSDP',
  646: 'LDP',
  830: 'NETCONF-SSH',
  853: 'DNS-over-TLS',
  993: 'IMAPS',
  995: 'POP3S',
  1812: 'RADIUS-Auth',
  1813: 'RADIUS-Acct',
  3260: 'iSCSI',
  3306: 'MySQL',
  3389: 'RDP',
  4500: 'NAT-T-IKE',
  5060: 'SIP',
  5061: 'SIP-TLS',
  5432: 'PostgreSQL',
  6379: 'Redis',
  8080: 'HTTP-Alt',
  8443: 'HTTPS-Alt',
  8629: 'Oracle DB',
  9100: 'Printer',
};

/** TCP option names for kinds without special decoding. */
const OPTION_NAMES: Record<number, string> = {
  5: 'SACK (Selective Acknowledgment)',
  14: 'TCP Alternative Checksum Request',
  15: 'TCP Alternative Checksum Data',
  18: 'Trailer Checksum Option',
  19: 'MD5 Signature (RFC 2385)',
  27: 'Quick-Start Response',
  28: 'Quick-Start Request',
  29: 'TCP Authentication Option (TCP-AO, RFC 5925)',
  30: 'User Timeout (RFC 5482)',
  34: 'TCP Fast Open (RFC 7413)',
  253: 'MPTCP Join',
  254: 'MPTCP / Experimental',
  255: 'MPTCP Multipath TCP',
};

/** SACK block names for the sub-TLV display. */
function portName(port: number): string {
  return WELL_KNOWN_PORTS[port] ? `${port} (${WELL_KNOWN_PORTS[port]})` : `${port}`;
}

/** Parse TCP options inside a strictly bounded sub reader. */
function parseTcpOptions(body: PacketReader): ParsedField[] {
  const fields: ParsedField[] = [];
  while (body.remaining >= 1) {
    const optStart = body.absoluteOffset;
    const optKind = body.readUint8();

    if (optKind === 0) {
      // End of Option List.
      fields.push({ name: 'End of Option List (EOL)', value: 0, displayValue: 'EOL (0x00)', offset: optStart, length: 1 });
      if (body.remaining > 0) {
        const pad = body.readRemaining();
        fields.push({ name: 'Padding', value: pad.length, displayValue: `${pad.length} bytes padding`, offset: optStart + 1, length: pad.length });
      }
      break;
    }
    if (optKind === 1) {
      fields.push({ name: 'No-Operation (NOP)', value: 1, displayValue: 'NOP (0x01)', offset: optStart, length: 1 });
      continue;
    }

    if (body.remaining < 1) break;
    const optLen = body.readUint8();
    if (optLen < 2 || optLen - 2 > body.remaining) {
      // Malformed option length: stop instead of reading into the payload.
      fields.push({ name: `Malformed TCP Option (${optKind})`, value: optKind, displayValue: `Kind ${optKind}, invalid length`, offset: optStart, length: 1 });
      break;
    }
    const dataLen = optLen - 2;
    const dataOffset = body.absoluteOffset;
    // Every option gets its own strictly bounded sub-reader of exactly
    // dataLen bytes so a decoder can never consume the following option.
    const dataReader = body.createSubReader(dataLen);

    if (optKind === 2 && optLen === 4) {
      // MSS.
      const mssVal = dataReader.readUint16();
      fields.push({
        name: 'Maximum Segment Size (MSS)',
        value: mssVal,
        displayValue: `MSS: ${mssVal} bytes`,
        offset: optStart,
        length: 4,
        children: [
          { name: 'Kind', value: 2, displayValue: 'MSS (2)', offset: optStart, length: 1 },
          { name: 'Length', value: 4, displayValue: '4', offset: optStart + 1, length: 1 },
          { name: 'MSS Value', value: mssVal, displayValue: `${mssVal} bytes`, offset: dataOffset, length: 2 },
        ],
      });
    } else if (optKind === 3 && optLen === 3) {
      // Window Scale.
      const shift = dataReader.readUint8();
      fields.push({
        name: 'Window Scale (WSOPT)',
        value: shift,
        displayValue: `Shift count: ${shift} (multiply by ${2 ** shift})`,
        offset: optStart,
        length: 3,
        children: [
          { name: 'Kind', value: 3, displayValue: 'Window Scale (3)', offset: optStart, length: 1 },
          { name: 'Length', value: 3, displayValue: '3', offset: optStart + 1, length: 1 },
          { name: 'Shift count', value: shift, displayValue: `${shift} (factor: ${2 ** shift})`, offset: dataOffset, length: 1 },
        ],
      });
    } else if (optKind === 4 && optLen === 2) {
      fields.push({ name: 'SACK Permitted', value: 1, displayValue: 'SACK Permitted (2 bytes)', offset: optStart, length: 2 });
    } else if (optKind === 5 && optLen >= 2) {
      // SACK: Left/Right edge block pairs.
      const sackChildren: ParsedField[] = [
        { name: 'Kind', value: 5, displayValue: 'SACK (5)', offset: optStart, length: 1 },
        { name: 'Length', value: optLen, displayValue: `${optLen}`, offset: optStart + 1, length: 1 },
      ];
      let blockIndex = 1;
      while (dataReader.remaining >= 8) {
        const blockOffset = dataReader.absoluteOffset;
        const leftEdge = dataReader.readUint32();
        const rightEdge = dataReader.readUint32();
        sackChildren.push({
          name: `SACK Block ${blockIndex}`,
          value: [leftEdge, rightEdge],
          displayValue: `Left Edge: ${leftEdge}, Right Edge: ${rightEdge} (${rightEdge - leftEdge + 1} bytes acked)`,
          offset: blockOffset,
          length: 8,
        });
        blockIndex++;
      }
      const leftoverOffset = dataReader.absoluteOffset;
      const leftover = dataReader.readRemaining();
      if (leftover.length > 0) {
        sackChildren.push({ name: 'Malformed Trailing Data', value: bytesToHex(leftover), displayValue: `${leftover.length} bytes`, offset: leftoverOffset, length: leftover.length });
      }
      fields.push({
        name: OPTION_NAMES[5] ?? 'SACK',
        value: 5,
        displayValue: `SACK, ${blockIndex - 1} block(s)`,
        description: 'Selective Acknowledgment blocks (RFC 2018)',
        offset: optStart,
        length: optLen,
        children: sackChildren,
      });
    } else if (optKind === 8 && optLen === 10) {
      // Timestamps.
      const tsVal = dataReader.readUint32();
      const tsEcr = dataReader.readUint32();
      fields.push({
        name: 'Timestamps (TSopt)',
        value: tsVal,
        displayValue: `TSval: ${tsVal}, TSecr: ${tsEcr}`,
        offset: optStart,
        length: 10,
        children: [
          { name: 'Kind', value: 8, displayValue: 'Timestamps (8)', offset: optStart, length: 1 },
          { name: 'Length', value: 10, displayValue: '10', offset: optStart + 1, length: 1 },
          { name: 'Timestamp Value (TSval)', value: tsVal, displayValue: `${tsVal}`, offset: dataOffset, length: 4 },
          { name: 'Timestamp Echo Reply (TSecr)', value: tsEcr, displayValue: `${tsEcr}`, offset: dataOffset + 4, length: 4 },
        ],
      });
    } else if (optKind === 19 && optLen === 18) {
      // MD5 Signature.
      const digest = dataReader.readBytes(16);
      fields.push({
        name: OPTION_NAMES[19] ?? 'MD5 Signature',
        value: bytesToHex(digest),
        displayValue: `MD5 digest: ${bytesToHex(digest)}`,
        description: 'BGP/RSVP MD5 signature (RFC 2385)',
        offset: optStart,
        length: 18,
      });
    } else if (optKind === 29 && optLen >= 4) {
      // TCP-AO: KeyID (1B) + RNextKeyID (1B) + optional MAC.
      const keyId = dataReader.readUint8();
      const rNextKeyId = dataReader.readUint8();
      const mac = dataReader.readRemaining();
      fields.push({
        name: OPTION_NAMES[29] ?? 'TCP-AO',
        value: keyId,
        displayValue: `KeyID: ${keyId}, RNextKeyID: ${rNextKeyId}${mac.length > 0 ? `, MAC: ${bytesToHex(mac)}` : ''}`,
        description: 'TCP Authentication Option (RFC 5925)',
        offset: optStart,
        length: optLen,
      });
    } else if (optKind === 34 && optLen >= 2) {
      // TCP Fast Open.
      const cookie = dataReader.readRemaining();
      fields.push({
        name: OPTION_NAMES[34] ?? 'TCP Fast Open',
        value: cookie.length,
        displayValue: cookie.length === 0 ? 'TFO (empty: request/advertise)' : `TFO Cookie: ${bytesToHex(cookie)}`,
        description: 'TCP Fast Open (RFC 7413)',
        offset: optStart,
        length: optLen,
      });
    } else {
      const optData = dataReader.readBytes(dataLen);
      fields.push({
        name: OPTION_NAMES[optKind] || `TCP Option (${optKind})`,
        value: optKind,
        displayValue: `Kind ${optKind}, Length ${optLen}`,
        offset: optStart,
        length: optLen,
        children: [
          { name: 'Kind', value: optKind, displayValue: `${optKind}`, offset: optStart, length: 1 },
          { name: 'Length', value: optLen, displayValue: `${optLen}`, offset: optStart + 1, length: 1 },
          { name: 'Data', value: optData, displayValue: bytesToHex(optData), offset: dataOffset, length: dataLen },
        ],
      });
    }
  }
  return fields;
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
      // Probing must never break the TCP parse.
      continue;
    }
  }
  return null;
}

/**
 * TCP parser.
 */
export function parseTCP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 20) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const segLen = reader.remaining;
  const segCopy = reader.peekBytes(segLen);

  // 1-4. Ports, sequence, acknowledgment.
  const srcPort = reader.fieldUint16('Source Port', {
    displayValue: (v) => portName(v),
    description: 'Source port number',
  });
  const dstPort = reader.fieldUint16('Destination Port', {
    displayValue: (v) => portName(v),
    description: 'Destination port number',
  });
  const seqNum = reader.fieldUint32('Sequence Number', {
    displayValue: (v) => `${v} (${hx(v, 8)})`,
    description: 'Sequence number',
  });
  const ackNum = reader.fieldUint32('Acknowledgment Number', {
    displayValue: (v) => `${v} (${hx(v, 8)})`,
    description: 'Acknowledgment number',
  });

  // 5. Data Offset & Flags (16 bits).
  const flagsWordOffset = reader.absoluteOffset;
  const flagsWord = reader.readUint16();
  const dataOffsetWords = flagsWord >>> 12;
  const headerLength = dataOffsetWords * 4;

  // RFC 9293: the 4 bits between Data Offset and CWR are Reserved. The
  // lowest of them (bit 8) was historically the Nonce Sum (NS) bit from
  // RFC 3540; keep decoding it only as a compatibility note.
  const reserved = (flagsWord >> 8) & 0x0f;
  const ns = reserved & 0x01;
  const cwr = (flagsWord >> 7) & 0x01;
  const ece = (flagsWord >> 6) & 0x01;
  const urg = (flagsWord >> 5) & 0x01;
  const ack = (flagsWord >> 4) & 0x01;
  const psh = (flagsWord >> 3) & 0x01;
  const rst = (flagsWord >> 2) & 0x01;
  const syn = (flagsWord >> 1) & 0x01;
  const fin = flagsWord & 0x01;

  const activeFlags = [
    cwr ? 'CWR' : '',
    ece ? 'ECE' : '',
    urg ? 'URG' : '',
    ack ? 'ACK' : '',
    psh ? 'PSH' : '',
    rst ? 'RST' : '',
    syn ? 'SYN' : '',
    fin ? 'FIN' : '',
  ].filter((f) => f.length > 0);

  const flagSummary = activeFlags.length > 0 ? `[${activeFlags.join(', ')}]` : '[None]';

  reader.customField('Data Offset', dataOffsetWords, `${headerLength} bytes (${dataOffsetWords} words)`, flagsWordOffset, 2, {
    description: 'TCP header length (in 32-bit words)',
    bitOffset: 0,
    bitLength: 4,
  });

  reader.customField('Flags', flagsWord & 0x00ff, `${hx(flagsWord & 0x00ff, 2)} ${flagSummary}`, flagsWordOffset, 2, {
    description: 'TCP control flags (8 bits CWR..FIN, separate from the 4 reserved bits)',
    children: [
      {
        name: 'Reserved',
        value: reserved,
        displayValue: `${reserved}${ns ? ' (bit 8 = legacy NS/Nonce Sum, RFC 3540)' : ''}`,
        description: '4 reserved bits (RFC 9293); bit 8 is the historical Nonce Sum (NS) bit',
        offset: flagsWordOffset,
        length: 2,
        bitOffset: 4,
        bitLength: 4,
      },
      { name: 'Congestion Window Reduced (CWR)', value: cwr, displayValue: `${cwr}`, offset: flagsWordOffset, length: 2, bitOffset: 8, bitLength: 1 },
      { name: 'ECN-Echo (ECE)', value: ece, displayValue: `${ece}`, offset: flagsWordOffset, length: 2, bitOffset: 9, bitLength: 1 },
      { name: 'Urgent (URG)', value: urg, displayValue: `${urg}`, offset: flagsWordOffset, length: 2, bitOffset: 10, bitLength: 1 },
      { name: 'Acknowledgment (ACK)', value: ack, displayValue: `${ack}`, offset: flagsWordOffset, length: 2, bitOffset: 11, bitLength: 1 },
      { name: 'Push (PSH)', value: psh, displayValue: `${psh}`, offset: flagsWordOffset, length: 2, bitOffset: 12, bitLength: 1 },
      { name: 'Reset (RST)', value: rst, displayValue: `${rst}`, offset: flagsWordOffset, length: 2, bitOffset: 13, bitLength: 1 },
      { name: 'Synchronize (SYN)', value: syn, displayValue: `${syn}`, offset: flagsWordOffset, length: 2, bitOffset: 14, bitLength: 1 },
      { name: 'Finish (FIN)', value: fin, displayValue: `${fin}`, offset: flagsWordOffset, length: 2, bitOffset: 15, bitLength: 1 },
    ],
  });

  // 6-8. Window, checksum, urgent pointer.
  reader.fieldUint16('Window Size', { displayValue: (v) => `${v}`, description: 'Receive window size' });
  const storedChecksumOffset = reader.absoluteOffset;
  const storedChecksum = reader.fieldUint16('Checksum', {
    displayValue: (v) => hx(v, 4),
    description: 'TCP checksum (verified below when IP context is known)',
  });
  reader.fieldUint16('Urgent Pointer', { displayValue: (v) => `${v}`, description: 'Urgent pointer' });

  let isError = false;
  if (dataOffsetWords < 5) {
    isError = true; // invalid data offset
  }

  // 9. TCP Options: strictly bounded by a sub reader so the option parser can
  //    never read payload bytes as optLen or overrun the options area.
  if (!isError && headerLength > 20) {
    const optionsLen = headerLength - 20;
    const availOptionsLen = Math.min(optionsLen, reader.remaining);
    if (availOptionsLen < optionsLen) {
      isError = true; // truncated options
    }
    const optionsOffset = reader.absoluteOffset;
    const baseCursor = reader.cursor;
    const body = reader.createSubReader(availOptionsLen);
    const optionFields = parseTcpOptions(body);
    const consumed = reader.cursor - baseCursor;
    if (consumed === 0) reader.skip(availOptionsLen);
    else if (consumed !== availOptionsLen) reader.seek(baseCursor + availOptionsLen);

    reader.customField('Options', availOptionsLen, `${optionsLen} bytes of options`, optionsOffset, availOptionsLen, {
      description: 'TCP options (bounded by Data Offset)',
      children: optionFields,
    });
  }

  // Payload (bounded by the declared header length so options never leak into it).
  const payloadLen = isError ? reader.remaining : Math.max(0, Math.min(reader.remaining, segLen - headerLength));
  const payloadOffset = reader.absoluteOffset;
  const payload = payloadLen > 0 ? reader.readBytes(payloadLen) : null;

  // 10. Checksum verification with the IP pseudo header.
  let checksumDisplay = hx(storedChecksum, 4);
  let checksumStatus: 'valid' | 'invalid' | 'unchecked' = 'unchecked';
  if (context.srcIpBytes && context.dstIpBytes && !isError && headerLength >= 20) {
    const verifyCopy = new Uint8Array(segCopy);
    verifyCopy[storedChecksumOffset - startOffset] = 0;
    verifyCopy[storedChecksumOffset - startOffset + 1] = 0;
    const proto = 6;
    const computed =
      context.srcIpBytes.length === 4
        ? calculateIPv4PseudoChecksum(context.srcIpBytes, context.dstIpBytes, proto, verifyCopy)
        : calculateIPv6PseudoChecksum(context.srcIpBytes, context.dstIpBytes, proto, verifyCopy);
    const ok = (computed & 0xffff) === storedChecksum;
    checksumStatus = ok ? 'valid' : 'invalid';
    checksumDisplay += ` [${ok ? 'correct' : 'incorrect, expected ' + hx(computed & 0xffff, 4)}]`;
  } else {
    checksumDisplay += ' [not verified]';
  }
  reader.customField('Checksum Verification', checksumDisplay, checksumDisplay, storedChecksumOffset, 2, {
    description: 'TCP checksum verification result (pseudo-header based)',
    checksumStatus,
    isError: checksumStatus === 'invalid' ? true : undefined,
  });

  // 11. Upper-protocol resolution via both ports.
  const cands = registry.getCandidatesByTcpPort(srcPort, dstPort);
  let nextProtocol: string | null = null;
  if (cands.length === 1) {
    nextProtocol = cands[0] ?? null;
  } else if (cands.length > 1) {
    nextProtocol = probeCandidates(cands, payload, payloadOffset, context) ?? cands[0] ?? null;
  }

  context.transportProto = 'tcp';
  context.srcPort = srcPort;
  context.dstPort = dstPort;

  return {
    id: `layer_tcp_${startOffset}`,
    protocol: 'TCP',
    layerCategory: 'Transport',
    summary: `Transmission Control Protocol, Src Port: ${portName(srcPort)}, Dst Port: ${portName(dstPort)}, Seq: ${seqNum}, Ack: ${ackNum}, Flags: ${flagSummary}`,
    headerLength: isError ? Math.min(headerLength, segLen) : headerLength,
    offset: startOffset,
    length: Math.min(segLen, headerLength + (payload === null ? 0 : payload.length)),
    fields: reader.fields,
    payload,
    payloadOffset: payload === null ? undefined : payloadOffset,
    nextProtocol,
    isError: isError ? true : undefined,
    docKey: 'cd_feature_tcp_message_format',
    color: '#3b82f6',
  };
}

// Registration.
registry.register('tcp', parseTCP);
registry.registerIpProto(6, 'tcp');
registry.registerTcpPort(80, 'http');
registry.registerTcpPort(179, 'bgp');
registry.registerTcpPort(646, 'ldp');
registry.registerTcpPort(639, 'msdp');
registry.registerTcpPort(830, 'netconf');
registry.registerTcpPort(5060, 'sip');
