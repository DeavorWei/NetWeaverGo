// frontend/src/features/packet-decoder/parsers/application/twamp.ts
// TWAMP (RFC 5357, TWAMP-Control over TCP 862 + TWAMP-Test) and a dedicated
// STAMP parser (RFC 8762 / RFC 8972 optional TLVs) for Huawei cd_feature_* docs.
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv6, bytesToNtpTime, bytesToPtpTime, bytesToString, toHex } from '../../engine/utils';

// ------------------------------------------------------------------
// Shared helpers
// ------------------------------------------------------------------

/** RFC 5357 / OWAMP error estimate word: S / Z / Scale / Multiplier. */
function parseErrorEstimate(reader: PacketReader, name: string, display: string): number {
  const off = reader.absoluteOffset;
  const errEst = reader.readUint16();
  const sBit = (errEst & 0x8000) !== 0;
  const zBit = (errEst & 0x4000) !== 0;
  const scale = (errEst >> 8) & 0x3f;
  const mult = errEst & 0xff;
  reader.customField(name, errEst, display, off, 2, {
    children: [
      { name: 'Sync (S)', value: sBit, displayValue: sBit ? 'Synchronized (1)' : 'Unsynchronized (0)', offset: off, length: 2, bitOffset: 0, bitLength: 1 },
      { name: 'Time Format (Z)', value: zBit, displayValue: zBit ? 'PTP format (1)' : 'NTP format (0)', offset: off, length: 2, bitOffset: 1, bitLength: 1 },
      { name: 'Scale', value: scale, displayValue: `${scale}`, offset: off, length: 2, bitOffset: 2, bitLength: 6 },
      { name: 'Multiplier', value: mult, displayValue: `${mult}`, offset: off + 1, length: 1 },
    ],
  });
  return errEst;
}

/** 8-byte test timestamp: NTP format (Z=0) or PTP format (Z=1). */
function readTestTimestamp(reader: PacketReader, name: string, ptpFormat: boolean): ParsedField | null {
  if (reader.remaining < 8) return null;
  const off = reader.absoluteOffset;
  const ts = reader.readBytes(8);
  const display = ptpFormat ? bytesToPtpTime(ts) : bytesToNtpTime(ts);
  return { name, value: display, displayValue: display, offset: off, length: 8 };
}

/** Modes bitfield used by TWAMP-Control connection setup. */
function describeModes(modes: number): string {
  const bits: string[] = [];
  if (modes & 0x01) bits.push('Unauthenticated');
  if (modes & 0x02) bits.push('Authenticated');
  if (modes & 0x04) bits.push('Encrypted');
  if (modes & 0x08) bits.push('TWAMP-Dark');
  return bits.length > 0 ? bits.join(', ') : 'None';
}

// ------------------------------------------------------------------
// TWAMP-Control (TCP 862)
// ------------------------------------------------------------------

/** Command PDUs: byte 0 = command number (RFC 5357 IANA registry). */
const TWAMP_COMMANDS: Record<number, string> = {
  0: 'Reserved (0) / Start-Ack style Accept PDU',
  1: 'Forbidden (1, RFC 5357 registry)',
  2: 'Start-Sessions',
  3: 'Stop-Sessions',
  4: 'Reserved (4)',
  5: 'Request-TW-Session',
  6: 'Experimentation (6)',
};

/** Server Greeting: 12B unused + Modes + Challenge + Salt + Count + MBZ (64B). */
function parseServerGreeting(reader: PacketReader, fields: ParsedField[]): void {
  const unusedOff = reader.absoluteOffset;
  const unused = reader.readBytes(12);
  fields.push({ name: 'Unused', value: bytesToHex(unused), displayValue: bytesToHex(unused), offset: unusedOff, length: 12 });
  const modesOff = reader.absoluteOffset;
  const modes = reader.readUint32();
  fields.push({
    name: 'Modes',
    value: modes,
    displayValue: `${describeModes(modes)} (${toHex(modes, 8)})`,
    offset: modesOff,
    length: 4,
  });
  const challengeOff = reader.absoluteOffset;
  const challenge = reader.readBytes(16);
  fields.push({ name: 'Challenge', value: bytesToHex(challenge), displayValue: bytesToHex(challenge), offset: challengeOff, length: 16 });
  const saltOff = reader.absoluteOffset;
  const salt = reader.readBytes(16);
  fields.push({ name: 'Salt', value: bytesToHex(salt), displayValue: bytesToHex(salt), offset: saltOff, length: 16 });
  const countOff = reader.absoluteOffset;
  const count = reader.readUint32();
  fields.push({ name: 'Count', value: count, displayValue: `${count} (PKCS#5 iterations)`, offset: countOff, length: 4 });
  const mbzOff = reader.absoluteOffset;
  const mbz = reader.readBytes(12);
  fields.push({ name: 'MBZ', value: bytesToHex(mbz), displayValue: bytesToHex(mbz), offset: mbzOff, length: 12 });
}

/** Set-Up-Response: Modes + KeyID(80) + Token(64) + Client IV(16) (164B). */
function parseSetUpResponse(reader: PacketReader, fields: ParsedField[]): void {
  const modesOff = reader.absoluteOffset;
  const modes = reader.readUint32();
  fields.push({ name: 'Modes', value: modes, displayValue: `${describeModes(modes)} (${toHex(modes, 8)})`, offset: modesOff, length: 4 });
  const keyOff = reader.absoluteOffset;
  const keyId = reader.readBytes(80);
  fields.push({ name: 'Key ID', value: bytesToString(keyId).trim() || bytesToHex(keyId), displayValue: bytesToString(keyId).trim() || bytesToHex(keyId), offset: keyOff, length: 80 });
  const tokenOff = reader.absoluteOffset;
  const token = reader.readBytes(64);
  fields.push({ name: 'Token', value: bytesToHex(token), displayValue: bytesToHex(token), offset: tokenOff, length: 64 });
  const ivOff = reader.absoluteOffset;
  const iv = reader.readBytes(16);
  fields.push({ name: 'Client IV', value: bytesToHex(iv), displayValue: bytesToHex(iv), offset: ivOff, length: 16 });
}

/** Server-Start: MBZ(15) + Accept + Server IV(16) + Start Time(8) + MBZ(8) (48B). */
function parseServerStart(reader: PacketReader, fields: ParsedField[]): void {
  const mbzOff = reader.absoluteOffset;
  const mbz = reader.readBytes(15);
  fields.push({ name: 'MBZ', value: bytesToHex(mbz), displayValue: bytesToHex(mbz), offset: mbzOff, length: 15 });
  const acceptOff = reader.absoluteOffset;
  const accept = reader.readUint8();
  fields.push({
    name: 'Accept',
    value: accept,
    displayValue: accept === 0 ? '0 (OK, connection accepted)' : `${accept} (rejected)`,
    offset: acceptOff,
    length: 1,
  });
  const ivOff = reader.absoluteOffset;
  const iv = reader.readBytes(16);
  fields.push({ name: 'Server IV', value: bytesToHex(iv), displayValue: bytesToHex(iv), offset: ivOff, length: 16 });
  const ts = readTestTimestamp(reader, 'Start Time (NTP)', false);
  if (ts) fields.push(ts);
  const mbz2Off = reader.absoluteOffset;
  const mbz2 = reader.readBytes(8);
  fields.push({ name: 'MBZ', value: bytesToHex(mbz2), displayValue: bytesToHex(mbz2), offset: mbz2Off, length: 8 });
}

/** Accept-Session (OWAMP shape, 48B): Accept + Port + SID + MBZ + HMAC. */
function parseAcceptSession(reader: PacketReader, fields: ParsedField[]): void {
  const acceptOff = reader.absoluteOffset;
  const accept = reader.readUint8();
  fields.push({
    name: 'Accept',
    value: accept,
    displayValue: accept === 0 ? '0 (session accepted)' : `${accept} (rejected)`,
    offset: acceptOff,
    length: 1,
  });
  reader.skip(1); // MBZ
  const portOff = reader.absoluteOffset;
  const port = reader.readUint16();
  fields.push({ name: 'Port', value: port, displayValue: `${port}`, offset: portOff, length: 2 });
  const sidOff = reader.absoluteOffset;
  const sid = reader.readBytes(16);
  fields.push({ name: 'SID', value: bytesToHex(sid), displayValue: bytesToHex(sid), offset: sidOff, length: 16 });
  const mbzOff = reader.absoluteOffset;
  const mbz = reader.readBytes(12);
  fields.push({ name: 'MBZ', value: bytesToHex(mbz), displayValue: bytesToHex(mbz), offset: mbzOff, length: 12 });
  const hmacOff = reader.absoluteOffset;
  const hmac = reader.readBytes(16);
  fields.push({ name: 'HMAC', value: bytesToHex(hmac), displayValue: bytesToHex(hmac), offset: hmacOff, length: 16 });
}

/** Request-TW-Session (command 5) common head + bounded address fields. */
function parseRequestTwSession(reader: PacketReader, fields: ParsedField[]): void {
  // FIX (RFC 5357 Section 3.5): the command number is the first byte.
  const cmdOff = reader.absoluteOffset;
  const cmd = reader.readUint8();
  fields.push({
    name: 'Command',
    value: cmd,
    displayValue: `${TWAMP_COMMANDS[cmd] ?? cmd} (${cmd})`,
    offset: cmdOff,
    length: 1,
  });
  const flagsOff = reader.absoluteOffset;
  const flags = reader.readUint8();
  const ipvn = flags & 0x0f;
  fields.push({
    name: 'MBZ / IPVN',
    value: flags,
    displayValue: `IPVN: ${ipvn} (${ipvn === 4 ? 'IPv4' : ipvn === 6 ? 'IPv6' : 'unknown'})`,
    offset: flagsOff,
    length: 1,
  });
  const confOff = reader.absoluteOffset;
  const confSender = reader.readUint8();
  const confReceiver = reader.readUint8();
  fields.push({
    name: 'Conf Flags',
    value: confSender,
    displayValue: `Conf-Sender: ${toHex(confSender, 2)}, Conf-Receiver: ${toHex(confReceiver, 2)}`,
    offset: confOff,
    length: 2,
  });
  const slotsOff = reader.absoluteOffset;
  const slots = reader.readUint32();
  fields.push({ name: 'Number of Schedule Slots', value: slots, displayValue: `${slots}`, offset: slotsOff, length: 4 });
  const pktsOff = reader.absoluteOffset;
  const packets = reader.readUint32();
  fields.push({ name: 'Number of Packets', value: packets, displayValue: `${packets}`, offset: pktsOff, length: 4 });
  const spOff = reader.absoluteOffset;
  const senderPort = reader.readUint16();
  fields.push({ name: 'Sender Port', value: senderPort, displayValue: `${senderPort}`, offset: spOff, length: 2 });
  const rpOff = reader.absoluteOffset;
  const receiverPort = reader.readUint16();
  fields.push({ name: 'Receiver Port', value: receiverPort, displayValue: `${receiverPort}`, offset: rpOff, length: 2 });
  // FIX: IPVN selects the address format - 4 = IPv4 (16-byte slot with 12B MBZ),
  // 6 = IPv6 (full 16-byte address). Other values fall back to the IPv4 layout.
  if (ipvn === 6 && reader.remaining >= 16) {
    const saOff = reader.absoluteOffset;
    const senderAddr = bytesToIPv6(reader.readBytes(16));
    fields.push({ name: 'Sender Address', value: senderAddr, displayValue: `${senderAddr} (IPv6)`, offset: saOff, length: 16 });
  } else if (reader.remaining >= 16) {
    const saOff = reader.absoluteOffset;
    const senderAddr = reader.readIPv4();
    const mbz1 = reader.readBytes(12);
    fields.push({ name: 'Sender Address', value: senderAddr, displayValue: `${senderAddr} (IPv4)`, offset: saOff, length: 16 });
    fields.push({ name: 'Sender Address MBZ', value: bytesToHex(mbz1), displayValue: bytesToHex(mbz1), offset: saOff + 4, length: 12 });
  }
  if (ipvn === 6 && reader.remaining >= 16) {
    const raOff = reader.absoluteOffset;
    const receiverAddr = bytesToIPv6(reader.readBytes(16));
    fields.push({ name: 'Receiver Address', value: receiverAddr, displayValue: `${receiverAddr} (IPv6)`, offset: raOff, length: 16 });
  } else if (reader.remaining >= 16) {
    const raOff = reader.absoluteOffset;
    const receiverAddr = reader.readIPv4();
    const mbz2 = reader.readBytes(12);
    fields.push({ name: 'Receiver Address', value: receiverAddr, displayValue: `${receiverAddr} (IPv4)`, offset: raOff, length: 16 });
    fields.push({ name: 'Receiver Address MBZ', value: bytesToHex(mbz2), displayValue: bytesToHex(mbz2), offset: raOff + 4, length: 12 });
  }
  if (reader.remaining >= 16) {
    const sidOff = reader.absoluteOffset;
    const sid = reader.readBytes(16);
    fields.push({ name: 'SID', value: bytesToHex(sid), displayValue: bytesToHex(sid), offset: sidOff, length: 16 });
  }
  if (reader.remaining >= 2) {
    const padOff = reader.absoluteOffset;
    const padLen = reader.readUint16();
    fields.push({ name: 'Padding Length', value: padLen, displayValue: `${padLen} bytes`, offset: padOff, length: 2 });
  }
  if (reader.remaining >= 4) {
    const tpOff = reader.absoluteOffset;
    const typeP = reader.readUint32();
    fields.push({ name: 'Type-P Descriptor', value: typeP, displayValue: toHex(typeP, 8), offset: tpOff, length: 4 });
  }
  if (reader.remaining > 0) {
    const restOff = reader.absoluteOffset;
    const rest = reader.readRemaining();
    fields.push({
      name: reader.remaining === 0 ? 'HMAC / Trailing Data' : 'Trailing Data (HMAC / encryption block)',
      value: bytesToHex(rest),
      displayValue: `${rest.length} bytes: ${bytesToHex(rest)}`,
      offset: restOff,
      length: rest.length,
    });
  }
}

/**
 * TWAMP-Control parser (TCP 862).
 * Request-TW-Session is selected by its command byte (5) first; the remaining
 * connection-setup PDUs are distinguished by PDU length and command PDUs by
 * the command byte. Accept-Session (48B) vs Server-Start (48B) is resolved by
 * the Accept field position.
 */
function parseTWAMPControl(reader: PacketReader): ParsedLayer | null {
  const len = reader.remaining;
  if (len < 16) return null;
  const startOffset = reader.absoluteOffset;
  const fields = reader.fields;
  let summary: string;
  let consumed = len;

  // FIX (RFC 5357 Section 3.5): Request-TW-Session is identified by Command
  // byte 5, not by its length (112 bytes normally). Route it BEFORE the
  // length-based connection-setup branches so a 48/64/164-byte truncated
  // Request is not reported as Server-Greeting / Set-Up-Response /
  // Server-Start. A 32-byte cmd=5 PDU keeps the existing Start-Ack reading
  // (where byte 0 is the Accept field, not a command).
  const firstByte = reader.peekUint8(0);
  if (firstByte === 5 && len !== 32) {
    parseRequestTwSession(reader, fields);
    summary = 'TWAMP-Control Request-TW-Session';
  } else if (len === 64) {
    parseServerGreeting(reader, fields);
    summary = 'TWAMP-Control Server Greeting (connection setup)';
  } else if (len === 164) {
    parseSetUpResponse(reader, fields);
    summary = 'TWAMP-Control Set-Up-Response (chosen mode + key material)';
  } else if (len === 48) {
    // Server-Start (Accept at byte 15) vs Accept-Session (Accept at byte 0, Port at byte 2).
    const byte15 = reader.peekUint8(15);
    const portBytes = reader.peekUint16(2);
    if (byte15 !== 0 || portBytes === 0) {
      parseServerStart(reader, fields);
      summary = 'TWAMP-Control Server-Start (accept + server IV + start time)';
    } else {
      parseAcceptSession(reader, fields);
      summary = 'TWAMP-Control Accept-Session (per-session accept + SID)';
    }
  } else if (len === 32) {
    const cmd = reader.peekUint8(0);
    if (cmd === 2 || cmd === 3) {
      const name = TWAMP_COMMANDS[cmd] || `Unknown Command (${cmd})`;
      const b0Off = reader.absoluteOffset;
      const b0 = reader.readUint8();
      fields.push({ name: 'Command', value: b0, displayValue: `${b0} (${name})`, offset: b0Off, length: 1 });
      if (cmd === 3) {
        // FIX (RFC 5357 Section 3.8): Command(0) | Accept(1) | MBZ(2-3) |
        // Number of Sessions(4-7) | MBZ(8-15) | HMAC(16-31). The previous code
        // skipped byte 1 before reading Accept, shifting Accept/Number by one
        // byte and reading Number of Sessions from bytes 5-8.
        const acceptOff = reader.absoluteOffset;
        const accept = reader.readUint8();
        fields.push({ name: 'Accept', value: accept, displayValue: accept === 0 ? '0 (OK)' : `${accept} (rejected)`, offset: acceptOff, length: 1 });
        const mbz1Off = reader.absoluteOffset;
        const mbz1 = reader.readUint16();
        fields.push({ name: 'MBZ', value: mbz1, displayValue: toHex(mbz1, 4), offset: mbz1Off, length: 2 });
        const nsOff = reader.absoluteOffset;
        const sessions = reader.readUint32();
        fields.push({ name: 'Number of Sessions', value: sessions, displayValue: `${sessions}`, offset: nsOff, length: 4 });
        const mbz2Off = reader.absoluteOffset;
        const mbz2 = reader.readBytes(8);
        fields.push({ name: 'MBZ', value: bytesToHex(mbz2), displayValue: bytesToHex(mbz2), offset: mbz2Off, length: 8 });
      }
      if (reader.remaining > 16) reader.skip(reader.remaining - 16);
      const restOff = reader.absoluteOffset;
      const rest = reader.readRemaining();
      if (rest.length > 0) {
        fields.push({ name: 'HMAC', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: restOff, length: rest.length });
      }
      summary = `TWAMP-Control ${name}`;
    } else {
      // Start-Ack: byte 0 = Accept, bytes 1-15 MBZ, bytes 16-31 HMAC.
      const acceptOff = reader.absoluteOffset;
      const accept = reader.readUint8();
      fields.push({ name: 'Accept', value: accept, displayValue: accept === 0 ? '0 (OK)' : `${accept} (rejected)`, offset: acceptOff, length: 1 });
      if (reader.remaining > 16) reader.skip(reader.remaining - 16);
      const restOff = reader.absoluteOffset;
      const rest = reader.readRemaining();
      if (rest.length > 0) {
        fields.push({ name: 'HMAC', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: restOff, length: rest.length });
      }
      summary = 'TWAMP-Control Start-Ack (Accept)';
    }
  } else {
    const cmd = reader.peekUint8(0);
    const known = TWAMP_COMMANDS[cmd];
    if (known === 'Start-Sessions' || known === 'Stop-Sessions' || known === 'Request-TW-Session') {
      if (known === 'Request-TW-Session') {
        parseRequestTwSession(reader, fields);
      } else {
        const b0Off = reader.absoluteOffset;
        const b0 = reader.readUint8();
        fields.push({ name: 'Command', value: b0, displayValue: `${b0} (${known})`, offset: b0Off, length: 1 });
        const restOff = reader.absoluteOffset;
        const rest = reader.readRemaining();
        fields.push({ name: 'Parameters', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: restOff, length: rest.length });
      }
      summary = `TWAMP-Control ${known}`;
    } else {
      const rest = reader.readRemaining();
      fields.push({
        name: 'TWAMP-Control Data',
        value: bytesToHex(rest),
        displayValue: `${rest.length} bytes (unrecognized control PDU)`,
        offset: startOffset,
        length: rest.length,
      });
      summary = 'TWAMP-Control (unrecognized control PDU)';
    }
    consumed = reader.absoluteOffset - startOffset;
  }

  return {
    id: `twamp_control_${startOffset}`,
    protocol: 'TWAMP-Control',
    layerCategory: 'Application',
    summary,
    headerLength: consumed,
    offset: startOffset,
    length: consumed,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_twamp_message',
    color: '#06b6d4',
  };
}

// ------------------------------------------------------------------
// TWAMP-Test (UDP) - RFC 5357 Section 4
// ------------------------------------------------------------------

export function parseTWAMP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  const isTcp = context.ipProto === 6;
  if (isTcp) {
    return parseTWAMPControl(reader);
  }

  // TWAMP-Test (UDP): sender packet 14B (+ padding), reflected packet 41B.
  const len = reader.remaining;
  if (len < 14) return null;
  const startOffset = reader.absoluteOffset;
  const fields = reader.fields;

  // A non-zero word at bytes 14-15 means RFC 8972 STAMP SSID -> defer to
  // the dedicated STAMP parser (probed after 'twamp' on UDP 862).
  if (len >= 16 && reader.peekUint16(14) !== 0) {
    return null;
  }

  const seqOff = reader.absoluteOffset;
  const seqNum = reader.readUint32();
  fields.push({ name: 'Sequence Number', value: seqNum, displayValue: `${seqNum} (${toHex(seqNum, 8)})`, offset: seqOff, length: 4 });

  // FIX: after the Sequence Number the cursor is at 4, so the Error Estimate
  // at bytes 12-13 sits at relative offset +8.
  const errEstPeek = reader.peekUint16(8);
  const ptpFormat = (errEstPeek & 0x4000) !== 0;
  const tsOff = reader.absoluteOffset;
  const tsBytes = reader.readBytes(8);
  const tsDisplay = ptpFormat ? bytesToPtpTime(tsBytes) : bytesToNtpTime(tsBytes);
  fields.push({ name: 'Timestamp', value: tsDisplay, displayValue: tsDisplay, offset: tsOff, length: 8 });

  parseErrorEstimate(reader, 'Error Estimate', toHex(errEstPeek, 4));

  // FIX: the cursor is at 14 here (4B seq + 8B timestamp + 2B error estimate);
  // probe the receive timestamp (+2), sender sequence (+10) and sender TTL (+26).
  const isReflected = len >= 41 &&
    (reader.peekUint32(2) !== 0 || reader.peekUint32(10) !== 0 || reader.peekUint8(26) !== 0);

  if (isReflected) {
    // Unauthenticated reflected packet (RFC 5357 Section 4.2.1, 41 bytes).
    const mbz1Off = reader.absoluteOffset;
    const mbz1 = reader.readBytes(2);
    fields.push({ name: 'MBZ', value: bytesToHex(mbz1), displayValue: bytesToHex(mbz1), offset: mbz1Off, length: 2 });
    const rxTs = readTestTimestamp(reader, 'Receive Timestamp', ptpFormat);
    if (rxTs) fields.push(rxTs);
    const senderSeqOff = reader.absoluteOffset;
    const senderSeq = reader.readUint32();
    fields.push({ name: 'Sender Sequence Number', value: senderSeq, displayValue: `${senderSeq}`, offset: senderSeqOff, length: 4 });
    const senderTs = readTestTimestamp(reader, 'Sender Timestamp', ptpFormat);
    if (senderTs) fields.push(senderTs);
    const senderErrOff = reader.absoluteOffset;
    const senderErr = reader.readUint16();
    fields.push({ name: 'Sender Error Estimate', value: senderErr, displayValue: toHex(senderErr, 4), offset: senderErrOff, length: 2 });
    const mbz2Off = reader.absoluteOffset;
    const mbz2 = reader.readBytes(2);
    fields.push({ name: 'MBZ', value: bytesToHex(mbz2), displayValue: bytesToHex(mbz2), offset: mbz2Off, length: 2 });
    const ttlOff = reader.absoluteOffset;
    const senderTtl = reader.readUint8();
    fields.push({ name: 'Sender TTL', value: senderTtl, displayValue: `${senderTtl}`, offset: ttlOff, length: 1 });
  }

  if (reader.remaining > 0) {
    const padOff = reader.absoluteOffset;
    const pad = reader.readRemaining();
    fields.push({
      name: isReflected ? 'Packet Padding' : 'Sender Packet Padding',
      value: bytesToHex(pad),
      displayValue: `${pad.length} bytes padding`,
      offset: padOff,
      length: pad.length,
    });
  }

  const totalLength = reader.absoluteOffset - startOffset;

  return {
    id: `twamp_${startOffset}`,
    protocol: 'TWAMP-Test',
    layerCategory: 'Application',
    summary: `${isReflected ? 'TWAMP-Test Reflected Packet' : 'TWAMP-Test Sender Packet'}, Seq: ${seqNum}, ${tsDisplay}`,
    headerLength: totalLength,
    offset: startOffset,
    length: totalLength,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_twamp_message',
    color: '#06b6d4',
  };
}

// ------------------------------------------------------------------
// Dedicated STAMP parser (RFC 8762 / RFC 8972)
// ------------------------------------------------------------------

/** RFC 8972 STAMP extension TLV types (IANA STAMP TLV registry). */
const STAMP_TLV_TYPES: Record<number, string> = {
  1: 'Extra Padding TLV',
  2: 'Location TLV',
  3: 'Timestamp Information TLV',
  4: 'Class of Service TLV',
  5: 'Direct Measurement TLV',
  6: 'Access Report TLV',
  7: 'Follow-Up Telemetry Report TLV',
  8: 'HMAC TLV',
};

export function parseSTAMP(reader: PacketReader): ParsedLayer | null {
  // STAMP base packets are 44 bytes; tolerate truncated captures >= 16 bytes.
  if (reader.remaining < 16) return null;
  const startOffset = reader.absoluteOffset;
  const len = reader.remaining;
  const fields = reader.fields;

  const seqOff = reader.absoluteOffset;
  const seqNum = reader.readUint32();
  fields.push({ name: 'Sequence Number', value: seqNum, displayValue: `${seqNum} (${toHex(seqNum, 8)})`, offset: seqOff, length: 4 });

  // FIX: after the Sequence Number the cursor is at 4, so the Error Estimate
  // at bytes 12-13 sits at relative offset +8.
  const errEstPeek = reader.peekUint16(8);
  const ptpFormat = (errEstPeek & 0x4000) !== 0;
  const tsOff = reader.absoluteOffset;
  const tsBytes = reader.readBytes(8);
  const tsDisplay = ptpFormat ? bytesToPtpTime(tsBytes) : bytesToNtpTime(tsBytes);
  fields.push({ name: 'Timestamp', value: tsDisplay, displayValue: tsDisplay, offset: tsOff, length: 8 });

  parseErrorEstimate(reader, 'Error Estimate', toHex(errEstPeek, 4));

  const ssidOff = reader.absoluteOffset;
  const ssid = reader.readUint16();
  fields.push({
    name: len >= 44 ? 'Session-Sender Identifier (SSID)' : 'SSID / MBZ (RFC 8762 base)',
    value: ssid,
    displayValue: ssid !== 0 ? `${ssid} (${toHex(ssid, 4)}, RFC 8972)` : '0 (RFC 8762 base / unset)',
    offset: ssidOff,
    length: 2,
  });

  // Reflector signature: non-zero Receive Timestamp / Sender fields / Sender TTL.
  // FIX: the cursor is at 16 here (4B seq + 8B timestamp + 2B error estimate +
  // 2B SSID); probe the receive timestamp (+0), sender sequence (+8), TTL (+24).
  const isReflector = len >= 44 &&
    (reader.peekUint32(0) !== 0 || reader.peekUint32(8) !== 0 || reader.peekUint8(24) !== 0);

  if (isReflector) {
    const rxTs = readTestTimestamp(reader, 'Receive Timestamp', ptpFormat);
    if (rxTs) fields.push(rxTs);
    const senderSeqOff = reader.absoluteOffset;
    const senderSeq = reader.readUint32();
    fields.push({ name: 'Sender Sequence Number', value: senderSeq, displayValue: `${senderSeq}`, offset: senderSeqOff, length: 4 });
    const senderTs = readTestTimestamp(reader, 'Sender Timestamp', ptpFormat);
    if (senderTs) fields.push(senderTs);
    const senderErrOff = reader.absoluteOffset;
    const senderErr = reader.readUint16();
    fields.push({ name: 'Sender Error Estimate', value: senderErr, displayValue: toHex(senderErr, 4), offset: senderErrOff, length: 2 });
    const mbz1Off = reader.absoluteOffset;
    const mbz1 = reader.readBytes(2);
    fields.push({ name: 'MBZ', value: bytesToHex(mbz1), displayValue: bytesToHex(mbz1), offset: mbz1Off, length: 2 });
    const ttlOff = reader.absoluteOffset;
    const senderTtl = reader.readUint8();
    fields.push({ name: 'Sender TTL', value: senderTtl, displayValue: `${senderTtl}`, offset: ttlOff, length: 1 });
    const mbz2Off = reader.absoluteOffset;
    const mbz2 = reader.readBytes(3);
    fields.push({ name: 'MBZ', value: bytesToHex(mbz2), displayValue: bytesToHex(mbz2), offset: mbz2Off, length: 3 });
  } else {
    // Session-Sender base: 28B MBZ (RFC 8972) / 30B MBZ (RFC 8762, incl. SSID).
    const mbzOff = reader.absoluteOffset;
    const mbz = reader.readRemaining();
    fields.push({
      name: 'MBZ',
      value: bytesToHex(mbz),
      displayValue: `${mbz.length} bytes MBZ`,
      offset: mbzOff,
      length: mbz.length,
    });
  }

  // STAMP extension TLVs (RFC 8972): Flags(1B) + Type(1B) + Length(2B) + value.
  while (reader.remaining >= 4) {
    const tlvStart = reader.absoluteOffset;
    const flags = reader.readUint8();
    const tlvType = reader.readUint8();
    const tlvLen = reader.readUint16();
    if (tlvLen > reader.remaining) break;
    const val = reader.createSubReader(tlvLen);
    const value = val.readRemaining();
    const name = STAMP_TLV_TYPES[tlvType] || `TLV Type ${tlvType}`;
    fields.push({
      name: `STAMP ${name}`,
      value: bytesToHex(value),
      displayValue: `${name}, Flags ${toHex(flags, 2)}, Length ${tlvLen}`,
      offset: tlvStart,
      length: 4 + value.length,
      children: [
        { name: 'STAMP TLV Flags', value: flags, displayValue: toHex(flags, 2), offset: tlvStart, length: 1 },
        { name: 'TLV Type', value: tlvType, displayValue: `${tlvType} (${name})`, offset: tlvStart + 1, length: 1 },
        { name: 'TLV Length', value: tlvLen, displayValue: `${tlvLen} bytes`, offset: tlvStart + 2, length: 2 },
        { name: 'TLV Value', value: bytesToHex(value), displayValue: bytesToHex(value), offset: tlvStart + 4, length: value.length },
      ],
    });
  }

  const totalLength = reader.absoluteOffset - startOffset;

  return {
    id: `stamp_${startOffset}`,
    protocol: 'STAMP',
    layerCategory: 'Application',
    summary: `${isReflector ? 'STAMP Session-Reflector Packet' : 'STAMP Session-Sender Packet'}, Seq: ${seqNum}, ${tsDisplay}`,
    headerLength: totalLength,
    offset: startOffset,
    length: totalLength,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_stamp_message',
    color: '#0891b2',
  };
}

// Registration.
registry.register('twamp', parseTWAMP, ['twamp-control', 'twamp-test']);
registry.registerTcpPort(862, 'twamp'); // TWAMP-Control
registry.registerUdpPort(862, 'twamp'); // TWAMP-Test
registry.register('stamp', parseSTAMP, ['rfc8762', 'rfc8972']);
registry.registerUdpPort(862, 'stamp'); // second candidate: probed after 'twamp'