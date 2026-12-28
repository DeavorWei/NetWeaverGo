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
  // RFC 5357 Section 3.5 / cd_feature_twamp_message: after SID(16B) come
  // Padding Length(4B) | Start Time(8B) | Timeout(8B) | Type-P Descriptor(4B) |
  // MBZ(8B) | HMAC(16B).
  if (reader.remaining >= 4) {
    const padOff = reader.absoluteOffset;
    const padLen = reader.readUint32();
    fields.push({ name: 'Padding Length', value: padLen, displayValue: `${padLen} bytes`, offset: padOff, length: 4 });
  }
  if (reader.remaining >= 8) {
    const start = readTestTimestamp(reader, 'Start Time (NTP)', false);
    if (start) fields.push(start);
  }
  if (reader.remaining >= 8) {
    const timeout = readTestTimestamp(reader, 'Timeout (NTP)', false);
    if (timeout) fields.push(timeout);
  }
  if (reader.remaining >= 4) {
    const tpOff = reader.absoluteOffset;
    const typeP = reader.readUint32();
    const mode = (typeP >>> 30) & 0x03;
    const dscp = (typeP >>> 24) & 0x3f;
    const phbId = (typeP >>> 14) & 0xffff;
    const modeText = mode === 0 ? '00 (DSCP)' : mode === 1 ? '01 (PHB ID)' : `0b${mode.toString(2).padStart(2, '0')} (reserved)`;
    const tpDisplay = mode === 0 ? `Mode ${modeText}, DSCP ${dscp} (0x${dscp.toString(16).padStart(2, '0')})` : mode === 1 ? `Mode ${modeText}, PHB ID ${phbId} (0x${phbId.toString(16).padStart(4, '0')})` : `Mode ${modeText}, raw 0x${typeP.toString(16).padStart(8, '0')}`;
    fields.push({
      name: 'Type-P Descriptor',
      value: typeP,
      displayValue: tpDisplay,
      offset: tpOff,
      length: 4,
      children: [
        { name: 'Type-P Mode', value: mode, displayValue: modeText, offset: tpOff, length: 4, bitOffset: 0, bitLength: 2 },
        mode === 0
          ? { name: 'DSCP', value: dscp, displayValue: `${dscp} (0x${dscp.toString(16).padStart(2, '0')})`, offset: tpOff, length: 4, bitOffset: 2, bitLength: 6 }
          : { name: mode === 1 ? 'PHB ID' : 'Reserved / Raw', value: mode === 1 ? phbId : typeP, displayValue: mode === 1 ? `${phbId} (0x${phbId.toString(16).padStart(4, '0')})` : toHex(typeP, 8), offset: tpOff, length: 4, bitOffset: 2, bitLength: 16 },
      ],
    });
  }
  if (reader.remaining >= 8) {
    const mbzOff = reader.absoluteOffset;
    const mbz = reader.readBytes(8);
    fields.push({ name: 'MBZ', value: bytesToHex(mbz), displayValue: `${mbz.length} bytes: ${bytesToHex(mbz)}`, offset: mbzOff, length: 8 });
  }
  if (reader.remaining >= 16) {
    const hmacOff = reader.absoluteOffset;
    const hmac = reader.readBytes(16);
    fields.push({ name: 'HMAC', value: bytesToHex(hmac), displayValue: `${hmac.length} bytes: ${bytesToHex(hmac)}`, offset: hmacOff, length: 16 });
  }
  if (reader.remaining > 0) {
    const restOff = reader.absoluteOffset;
    const rest = reader.readRemaining();
    fields.push({
      name: 'Trailing Data',
      value: bytesToHex(rest),
      displayValue: `${rest.length} bytes: ${bytesToHex(rest)}`,
      offset: restOff,
      length: rest.length,
      tags: ['Truncated'],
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
  const totalLen = reader.remaining;
  if (totalLen < 16) return null;
  const startOffset = reader.absoluteOffset;
  const fields = reader.fields;
  const rangeZero = (from: number, to: number): boolean => {
    if (to > reader.remaining) return false;
    for (let i = from; i < to; i++) {
      if (reader.peekUint8(i) !== 0) return false;
    }
    return true;
  };
  const isServerStart48 = (off: number): boolean =>
    rangeZero(off, off + 15) && reader.peekUint8(off + 15) <= 6;
  const isAcceptSession48 = (off: number): boolean =>
    reader.peekUint8(off) <= 6 && reader.peekUint8(off + 1) === 0 && reader.peekUint16(off + 2) !== 0;
  const pick48 = (off: number): 'server-start' | 'accept-session' => {
    if (isServerStart48(off)) return 'server-start';
    if (isAcceptSession48(off)) return 'accept-session';
    return rangeZero(off, off + 15) ? 'server-start' : 'accept-session';
  };
  const classifyAt = (off: number, rem: number): { kind: string; len: number } | null => {
    if (rem < 16) return null;
    const b0 = reader.peekUint8(off);
    const isStartAckShape = b0 <= 6 && rangeZero(off + 1, off + 16);
    if (b0 === 2 || b0 === 3) {
      if (rem >= 32) return { kind: b0 === 2 ? 'start' : 'stop', len: 32 };
      return null;
    }
    // A 32B Start-Ack (including Accept=5, whose bytes 1-15 are all MBZ=0 unlike
    // Request-TW-Session which carries IPVN=4/6 at byte 1) must be recognized
    // before Request-TW-Session and before the 48/64-byte fast paths.
    if (isStartAckShape && rem === 32) return { kind: 'start-ack', len: 32 };
    if (isStartAckShape && rem >= 64 && !rangeZero(off + 32, off + rem)) {
      const next = classifyAt(off + 32, rem - 32);
      if (next !== null) return { kind: 'start-ack', len: 32 };
    }
    if (b0 === 5) {
      if (rem > 112) {
        const restZero = rangeZero(off + 112, off + rem);
        const next = classifyAt(off + 112, rem - 112);
        if (next !== null && !restZero) return { kind: 'request', len: 112 };
      }
      return { kind: 'request', len: rem };
    }
    // 64B Server Greeting fast path requires non-zero Modes (bytes 12-15).
    if (rem === 64 && reader.peekUint32(off + 12) !== 0) return { kind: 'greeting', len: 64 };
    if (rem === 164) return { kind: 'setup-response', len: 164 };
    if (rem === 48) return { kind: pick48(off), len: 48 };
    if (rem === 32) return null;
    // Coalesced (TCP sticky) multiple PDUs: identify the leading fixed-size PDU
    // only when the remainder also classifies as a valid control PDU.
    if (rem > 64 && rangeZero(off, off + 12)) {
      const next = classifyAt(off + 64, rem - 64);
      if (next !== null) return { kind: 'greeting', len: 64 };
    }
    if (rem > 164) {
      const modes = reader.peekUint32(off);
      if (modes !== 0 && (modes & ~0x0f) === 0) return { kind: 'setup-response', len: 164 };
    }
    if (rem > 48) {
      const kind48 = pick48(off);
      if ((kind48 === 'server-start' ? isServerStart48(off) : isAcceptSession48(off))) {
        const next = classifyAt(off + 48, rem - 48);
        if (next !== null) return { kind: kind48, len: 48 };
      }
    }
    if (rem > 32 && b0 <= 6 && rangeZero(off + 1, off + 16)) {
      const next = classifyAt(off + 32, rem - 32);
      if (next !== null) return { kind: 'start-ack', len: 32 };
    }
    return null;
  };
  const kindLabel: Record<string, string> = {
    greeting: 'Server Greeting (connection setup)',
    'setup-response': 'Set-Up-Response (chosen mode + key material)',
    'server-start': 'Server-Start (accept + server IV + start time)',
    'accept-session': 'Accept-Session (per-session accept + SID)',
    request: 'Request-TW-Session',
    start: 'Start-Sessions',
    stop: 'Stop-Sessions',
    'start-ack': 'Start-Ack (Accept)',
  };
  const parseFixed32 = (sub: PacketReader, target: ParsedField[], kind: string): string => {
    const cmd = sub.peekUint8(0);
    if (kind === 'start' || kind === 'stop') {
      const name = TWAMP_COMMANDS[cmd] || `Unknown Command (${cmd})`;
      const b0Off = sub.absoluteOffset;
      const b0 = sub.readUint8();
      target.push({ name: 'Command', value: b0, displayValue: `${b0} (${name})`, offset: b0Off, length: 1 });
      if (cmd === 3) {
        const acceptOff = sub.absoluteOffset;
        const accept = sub.readUint8();
        target.push({ name: 'Accept', value: accept, displayValue: accept === 0 ? '0 (OK)' : `${accept} (rejected)`, offset: acceptOff, length: 1 });
        const mbz1Off = sub.absoluteOffset;
        const mbz1 = sub.readUint16();
        target.push({ name: 'MBZ', value: mbz1, displayValue: toHex(mbz1, 4), offset: mbz1Off, length: 2 });
        const nsOff = sub.absoluteOffset;
        const sessions = sub.readUint32();
        target.push({ name: 'Number of Sessions', value: sessions, displayValue: `${sessions}`, offset: nsOff, length: 4 });
        const mbz2Off = sub.absoluteOffset;
        const mbz2 = sub.readBytes(8);
        target.push({ name: 'MBZ', value: bytesToHex(mbz2), displayValue: bytesToHex(mbz2), offset: mbz2Off, length: 8 });
      }
      if (sub.remaining > 16) sub.skip(sub.remaining - 16);
      const restOff = sub.absoluteOffset;
      const rest = sub.readRemaining();
      if (rest.length > 0) {
        target.push({ name: 'HMAC', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: restOff, length: rest.length });
      }
      return `TWAMP-Control ${name}`;
    }
    // Start-Ack: byte 0 = Accept, bytes 1-15 MBZ, bytes 16-31 HMAC.
    const acceptOff = sub.absoluteOffset;
    const accept = sub.readUint8();
    target.push({ name: 'Accept', value: accept, displayValue: accept === 0 ? '0 (OK)' : `${accept} (rejected)`, offset: acceptOff, length: 1 });
    if (sub.remaining > 16) sub.skip(sub.remaining - 16);
    const restOff = sub.absoluteOffset;
    const rest = sub.readRemaining();
    if (rest.length > 0) {
      target.push({ name: 'HMAC', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: restOff, length: rest.length });
    }
    return 'TWAMP-Control Start-Ack (Accept)';
  };
  let summary = '';
  let pduIndex = 0;
  let guard = 0;
  while (reader.remaining >= 16 && guard++ < 32) {
    const pduStart = reader.absoluteOffset;
    const rem = reader.remaining;
    const info = classifyAt(0, rem);
    if (info === null) {
      const restOff = reader.absoluteOffset;
      const rest = reader.readRemaining();
      if (pduIndex === 0) {
        fields.push({ name: 'TWAMP-Control Data', value: bytesToHex(rest), displayValue: `${rest.length} bytes (unrecognized control PDU)`, offset: restOff, length: rest.length });
        summary = 'TWAMP-Control (unrecognized control PDU)';
      } else {
        fields.push({ name: 'TWAMP-Control Trailing / Coalesced Data', value: bytesToHex(rest), displayValue: `${rest.length} bytes (unrecognized trailing data)`, offset: restOff, length: rest.length });
        summary += ', trailing unrecognized data';
      }
      break;
    }
    const pduLen = Math.min(info.len, rem);
    const sub = reader.createSubReader(pduLen);
    const target: ParsedField[] = pduIndex === 0 ? fields : [];
    let pduSummary: string;
    if (info.kind === 'request') {
      parseRequestTwSession(sub, target);
      pduSummary = 'TWAMP-Control Request-TW-Session';
    } else if (info.kind === 'greeting') {
      parseServerGreeting(sub, target);
      pduSummary = 'TWAMP-Control Server Greeting (connection setup)';
    } else if (info.kind === 'setup-response') {
      parseSetUpResponse(sub, target);
      pduSummary = 'TWAMP-Control Set-Up-Response (chosen mode + key material)';
    } else if (info.kind === 'server-start') {
      parseServerStart(sub, target);
      pduSummary = 'TWAMP-Control Server-Start (accept + server IV + start time)';
    } else if (info.kind === 'accept-session') {
      parseAcceptSession(sub, target);
      pduSummary = 'TWAMP-Control Accept-Session (per-session accept + SID)';
    } else {
      pduSummary = parseFixed32(sub, target, info.kind);
    }
    if (pduIndex === 0) {
      summary = pduSummary;
    } else {
      const label = kindLabel[info.kind] ?? info.kind;
      fields.push({
        name: `TWAMP-Control PDU ${pduIndex + 1}: ${label}`,
        value: label,
        displayValue: `${label} (${pduLen} bytes, coalesced in one TCP segment)`,
        offset: pduStart,
        length: pduLen,
        children: target.length > 0 ? target : undefined,
      });
    }
    pduIndex++;
  }
  if (reader.remaining > 0) {
    const restOff = reader.absoluteOffset;
    const rest = reader.readRemaining();
    if (pduIndex === 0) {
      fields.push({ name: 'TWAMP-Control Data', value: bytesToHex(rest), displayValue: `${rest.length} bytes (unrecognized control PDU)`, offset: restOff, length: rest.length });
      summary = 'TWAMP-Control (unrecognized control PDU)';
    } else {
      fields.push({ name: 'TWAMP-Control Trailing / Coalesced Data', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: restOff, length: rest.length });
    }
  }
  if (pduIndex > 1) summary += `, +${pduIndex - 1} coalesced PDU(s)`;
  const consumed = reader.absoluteOffset - startOffset;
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

/** True when reader-relative [from, to) exists and is all zero bytes. */
function readerRangeZero(reader: PacketReader, from: number, to: number): boolean {
  if (from < 0 || to > reader.remaining || to < from) return false;
  for (let i = from; i < to; i++) {
    if (reader.peekUint8(i) !== 0) return false;
  }
  return true;
}

/** Validate a STAMP extension TLV chain at reader-relative [from, to). */
function hasValidStampTlvChain(reader: PacketReader, from: number, to: number): boolean {
  if (from < 0 || to > reader.remaining) return false;
  let pos = from;
  let count = 0;
  while (pos + 4 <= to) {
    const tlvType = reader.peekUint8(pos + 1);
    const tlvLen = reader.peekUint16(pos + 2);
    // Type 0 is reserved: reject zero padding from being mistaken for TLVs.
    if (tlvType === 0) return false;
    if (tlvLen > to - (pos + 4)) return false;
    pos += 4 + tlvLen;
    count++;
    if (count > 64) return false;
  }
  return count > 0 && pos === to;
}

/** Parse RFC 8972 STAMP TLVs at the current reader cursor (bounded by remaining). */
function parseStampTlvArea(reader: PacketReader, fields: ParsedField[]): void {
  let guard = 0;
  while (reader.remaining >= 4 && guard++ < 64) {
    if (reader.peekUint8(1) === 0 && reader.peekUint16(2) === 0 && readerRangeZero(reader, 0, reader.remaining)) {
      const padOff = reader.absoluteOffset;
      const pad = reader.readBytes(reader.remaining);
      fields.push({ name: 'STAMP Padding', value: bytesToHex(pad), displayValue: `${pad.length} bytes zero padding`, offset: padOff, length: pad.length });
      break;
    }
    const headerOff = reader.absoluteOffset;
    const flags = reader.peekUint8(0);
    const tlvType = reader.peekUint8(1);
    const tlvLen = reader.peekUint16(2);
    if (tlvLen > reader.remaining - 4) {
      const rest = reader.readBytes(reader.remaining);
      fields.push({ name: 'STAMP TLV Trailing / Malformed', value: bytesToHex(rest), displayValue: `${rest.length} bytes (truncated/malformed TLV from offset ${headerOff})`, offset: headerOff, length: rest.length, tags: ['Truncated'] });
      return;
    }
    reader.skip(4);
    const value = reader.readBytes(tlvLen);
    const name = STAMP_TLV_TYPES[tlvType] || `TLV Type ${tlvType}`;
    fields.push({
      name: `STAMP ${name}`,
      value: bytesToHex(value),
      displayValue: `${name}, Flags ${toHex(flags, 2)}, Length ${tlvLen}`,
      offset: headerOff,
      length: 4 + value.length,
      children: [
        { name: 'STAMP TLV Flags', value: flags, displayValue: toHex(flags, 2), offset: headerOff, length: 1 },
        { name: 'TLV Type', value: tlvType, displayValue: `${tlvType} (${name})`, offset: headerOff + 1, length: 1 },
        { name: 'TLV Length', value: tlvLen, displayValue: `${tlvLen} bytes`, offset: headerOff + 2, length: 2 },
        { name: 'TLV Value', value: bytesToHex(value), displayValue: bytesToHex(value), offset: headerOff + 4, length: value.length },
      ],
    });
  }
  if (reader.remaining > 0) {
    const restOff = reader.absoluteOffset;
    const rest = reader.readBytes(reader.remaining);
    fields.push({ name: 'STAMP TLV Trailing / Padding', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: restOff, length: rest.length });
  }
}

/** Show TWAMP-Test padding, or the authenticated/encrypted mode HMAC/IV tail (>=104B). */
function emitTwampTestTrailer(reader: PacketReader, fields: ParsedField[], paddingName: string): void {
  const totalLen = reader.length;
  if (totalLen >= 104 && reader.remaining >= 16) {
    // Encrypted mode appends IV(16) + HMAC(16); authenticated mode appends
    // HMAC(16) only. The control session mode is not available here, so when
    // there are 32+ trailing bytes treat the 16 bytes before HMAC as IV if the
    // packet is long enough (>=120) or those bytes are non-zero (preferring the
    // encrypted layout without hiding an all-zero auth-mode padding).
    let preHmacNonZero = false;
    if (reader.remaining >= 32) {
      for (let i = reader.remaining - 32; i < reader.remaining - 16; i++) {
        if (reader.peekUint8(i) !== 0) { preHmacNonZero = true; break; }
      }
    }
    const hasIv = reader.remaining >= 32 && (totalLen >= 120 || preHmacNonZero);
    const trailerLen = hasIv ? 32 : 16;
    const padLen = reader.remaining - trailerLen;
    if (padLen > 0) {
      const padOff = reader.absoluteOffset;
      const pad = reader.readBytes(padLen);
      fields.push({ name: paddingName, value: bytesToHex(pad), displayValue: `${pad.length} bytes padding`, offset: padOff, length: pad.length });
    }
    if (hasIv) {
      const ivOff = reader.absoluteOffset;
      const iv = reader.readBytes(16);
      fields.push({ name: 'IV', value: bytesToHex(iv), displayValue: `${iv.length} bytes IV (encrypted-mode trailer heuristic, packet >= 104B)`, offset: ivOff, length: iv.length });
    }
    const hmacOff = reader.absoluteOffset;
    const hmac = reader.readBytes(16);
    fields.push({ name: 'HMAC', value: bytesToHex(hmac), displayValue: `${hmac.length} bytes HMAC (authenticated-mode trailer heuristic, packet >= 104B)`, offset: hmacOff, length: hmac.length });
    return;
  }
  if (reader.remaining > 0) {
    const padOff = reader.absoluteOffset;
    const pad = reader.readBytes(reader.remaining);
    fields.push({
      name: paddingName,
      value: bytesToHex(pad),
      displayValue: `${pad.length} bytes padding`,
      offset: padOff,
      length: pad.length,
    });
  }
}

export function parseTWAMP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  const isTcp = context.ipProto === 6;
  if (isTcp) {
    return parseTWAMPControl(reader);
  }
  // A manual Decode-As 'stamp' selection must always reach parseSTAMP directly.
  if (context.metadata?.initialProtocol === 'stamp') return null;

  // TWAMP-Test (UDP): sender packet 14B (+ padding), reflected packet 41B.
  const len = reader.remaining;
  if (len < 14) return null;
  const startOffset = reader.absoluteOffset;
  const fields = reader.fields;

  // Defer structurally valid STAMP packets to the dedicated parser (probed after
  // 'twamp' on UDP 862). Do NOT key off bytes 14-15 alone: a TWAMP-Test Sender
  // with non-zero random padding is still valid TWAMP.
  if (context.metadata?.initialProtocol !== 'twamp' && len >= 44) {
    // Plain 44B STAMP Session-Reflector: MBZ(38..39), TTL(40), MBZ(41..43).
    // Huawei Eth-Trunk TWAMP-Test Reflector 44B must stay with TWAMP (nonzero
    // micro-session IDs at 38..39 or 42..43); TWAMP-Test 41B is also unaffected.
    if (len >= 44 && readerRangeZero(reader, 38, 40) && reader.peekUint8(40) !== 0 && readerRangeZero(reader, 41, 44)) return null;
    // 44B STAMP base with MBZ(28) after the 2-byte SSID/MBZ field.
    if (readerRangeZero(reader, 16, 44)) return null;
    // Authenticated STAMP format (96B base without HMAC, or >=112B with HMAC
    // and optional RFC 8972 TLVs): MBZ(12) at bytes 4-15.
    if ((len === 96 || len >= 112) && readerRangeZero(reader, 4, 16)) return null;
    // Extended STAMP: valid Flags/Type/Length/Value TLV chain after the 44B base.
    if (hasValidStampTlvChain(reader, 44, len)) return null;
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

  // At cursor 14: reflected packets have MBZ(2) at bytes 14-15 and non-zero
  // receive timestamp / sender sequence / sender TTL later in the base header.
  const isReflected = len >= 41 && reader.peekUint16(0) === 0 &&
    (reader.peekUint32(2) !== 0 || reader.peekUint32(10) !== 0 || reader.peekUint8(26) !== 0);

  if (isReflected) {
    const mbz1Off = reader.absoluteOffset;
    const mbz1 = reader.readBytes(2);
    fields.push({ name: 'MBZ', value: bytesToHex(mbz1), displayValue: bytesToHex(mbz1), offset: mbz1Off, length: mbz1.length });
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
    // Huawei Eth-Trunk member-link micro-session IDs replace the two MBZ blocks:
    // Sender Micro-session ID (2B) | TTL (1B) | MBZ (1B) | Reflector Micro-session ID (2B).
    const isEthTrunk = len >= 44 && (reader.peekUint16(0) !== 0 || (reader.peekUint8(3) === 0 && reader.peekUint16(4) !== 0));
    if (isEthTrunk) {
      const smOff = reader.absoluteOffset;
      const sm = reader.readUint16();
      fields.push({ name: 'Sender Micro-session ID', value: sm, displayValue: `${sm} (0x${toHex(sm, 4)})`, offset: smOff, length: 2, description: 'Huawei Eth-Trunk member-link sender micro-session ID' });
      const ttlOff = reader.absoluteOffset;
      const senderTtl = reader.readUint8();
      fields.push({ name: 'Sender TTL', value: senderTtl, displayValue: `${senderTtl}`, offset: ttlOff, length: 1 });
      const ethMbzOff = reader.absoluteOffset;
      const ethMbz = reader.readBytes(1);
      fields.push({ name: 'MBZ', value: bytesToHex(ethMbz), displayValue: bytesToHex(ethMbz), offset: ethMbzOff, length: ethMbz.length });
      const rmOff = reader.absoluteOffset;
      const rm = reader.readUint16();
      fields.push({ name: 'Reflector Micro-session ID', value: rm, displayValue: `${rm} (0x${toHex(rm, 4)})`, offset: rmOff, length: 2, description: 'Huawei Eth-Trunk member-link reflector micro-session ID' });
    } else {
      const mbz2Off = reader.absoluteOffset;
      const mbz2 = reader.readBytes(2);
      fields.push({ name: 'MBZ', value: bytesToHex(mbz2), displayValue: bytesToHex(mbz2), offset: mbz2Off, length: mbz2.length });
      const ttlOff = reader.absoluteOffset;
      const senderTtl = reader.readUint8();
      fields.push({ name: 'Sender TTL', value: senderTtl, displayValue: `${senderTtl}`, offset: ttlOff, length: 1 });
    }
  }

  emitTwampTestTrailer(reader, fields, isReflected ? 'Packet Padding' : 'Sender Packet Padding');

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

export function parseSTAMP(reader: PacketReader, context?: ParseContext): ParsedLayer | null {
  // A manual Decode-As 'twamp' selection must stay with TWAMP.
  if (context?.metadata?.initialProtocol === 'twamp') return null;
  // STAMP base packets are 44 bytes; tolerate truncated captures >= 16 bytes.
  if (reader.remaining < 16) return null;
  const startOffset = reader.absoluteOffset;
  const len = reader.remaining;
  const fields = reader.fields;

  // ---------------- RFC 8762/8972 authenticated mode (96B base / >=112B with HMAC + TLVs) ----------------
  const isAuthMode = (len === 96 || len >= 112) && readerRangeZero(reader, 4, 16);
  if (isAuthMode) {
    const errEstPeek = reader.peekUint16(24);
    const ptpFormat = (errEstPeek & 0x4000) !== 0;
    const seqOff = reader.absoluteOffset;
    const seqNum = reader.readUint32();
    fields.push({ name: 'Sequence Number', value: seqNum, displayValue: `${seqNum} (${toHex(seqNum, 8)})`, offset: seqOff, length: 4 });
    const mbz12Off = reader.absoluteOffset;
    const mbz12 = reader.readBytes(12);
    fields.push({ name: 'MBZ', value: bytesToHex(mbz12), displayValue: `${mbz12.length} bytes MBZ (authenticated-mode alignment)`, offset: mbz12Off, length: mbz12.length });
    const tsOff = reader.absoluteOffset;
    const tsBytes = reader.readBytes(8);
    const tsDisplay = ptpFormat ? bytesToPtpTime(tsBytes) : bytesToNtpTime(tsBytes);
    fields.push({ name: 'Timestamp', value: tsDisplay, displayValue: tsDisplay, offset: tsOff, length: 8 });
    parseErrorEstimate(reader, 'Error Estimate', toHex(errEstPeek, 4));
    // RFC 8972 §3: authenticated-mode SSID is at bytes 26-27, before the
    // fixed 96-byte base and the 16-byte HMAC at offset 96.
    const ssidOff = reader.absoluteOffset;
    const ssid = reader.readUint16();
    fields.push({
      name: 'Session-Sender Identifier (SSID)',
      value: ssid,
      displayValue: ssid !== 0 ? `${ssid} (${toHex(ssid, 4)}, RFC 8972)` : '0 (RFC 8762 base / unset)',
      offset: ssidOff,
      length: 2,
    });
    const isReflectorAuth = len >= 112 && readerRangeZero(reader, 0, 4) &&
      (reader.peekUint32(4) !== 0 || reader.peekUint32(20) !== 0 || reader.peekUint8(52) !== 0);
    if (isReflectorAuth) {
      const mbz4Off = reader.absoluteOffset;
      const mbz4 = reader.readBytes(4);
      fields.push({ name: 'MBZ', value: bytesToHex(mbz4), displayValue: `${mbz4.length} bytes MBZ`, offset: mbz4Off, length: mbz4.length });
      const rxTs = readTestTimestamp(reader, 'Receive Timestamp', ptpFormat);
      if (rxTs) fields.push(rxTs);
      const mbz8Off = reader.absoluteOffset;
      const mbz8 = reader.readBytes(8);
      fields.push({ name: 'MBZ', value: bytesToHex(mbz8), displayValue: `${mbz8.length} bytes MBZ`, offset: mbz8Off, length: mbz8.length });
      const senderSeqOff = reader.absoluteOffset;
      const senderSeq = reader.readUint32();
      fields.push({ name: 'Sender Sequence Number', value: senderSeq, displayValue: `${senderSeq}`, offset: senderSeqOff, length: 4 });
      const mbz12bOff = reader.absoluteOffset;
      const mbz12b = reader.readBytes(12);
      fields.push({ name: 'MBZ', value: bytesToHex(mbz12b), displayValue: `${mbz12b.length} bytes MBZ`, offset: mbz12bOff, length: mbz12b.length });
      const senderTs = readTestTimestamp(reader, 'Sender Timestamp', ptpFormat);
      if (senderTs) fields.push(senderTs);
      const senderErrOff = reader.absoluteOffset;
      const senderErr = reader.readUint16();
      fields.push({ name: 'Sender Error Estimate', value: senderErr, displayValue: toHex(senderErr, 4), offset: senderErrOff, length: 2 });
      const mbz6bOff = reader.absoluteOffset;
      const mbz6b = reader.readBytes(6);
      fields.push({ name: 'MBZ', value: bytesToHex(mbz6b), displayValue: `${mbz6b.length} bytes MBZ`, offset: mbz6bOff, length: mbz6b.length });
      const ttlOff = reader.absoluteOffset;
      const senderTtl = reader.readUint8();
      fields.push({ name: 'Sender TTL', value: senderTtl, displayValue: `${senderTtl}`, offset: ttlOff, length: 1 });
      const mbz15Off = reader.absoluteOffset;
      const mbz15 = reader.readBytes(15);
      fields.push({ name: 'MBZ', value: bytesToHex(mbz15), displayValue: `${mbz15.length} bytes MBZ`, offset: mbz15Off, length: mbz15.length });
    } else {
      const mbzOff = reader.absoluteOffset;
      const mbz = reader.readBytes(68);
      fields.push({ name: 'MBZ', value: bytesToHex(mbz), displayValue: `${mbz.length} bytes MBZ (authenticated-mode alignment)`, offset: mbzOff, length: mbz.length });
    }
    if (reader.remaining >= 16) {
      const hmacOff = reader.absoluteOffset;
      const hmac = reader.readBytes(16);
      fields.push({ name: 'HMAC', value: bytesToHex(hmac), displayValue: `${hmac.length} bytes HMAC-SHA-256 truncated to 128 bits (authenticated mode)`, offset: hmacOff, length: hmac.length });
    }
    if (reader.remaining > 0) parseStampTlvArea(reader, fields);
    const totalLength = reader.absoluteOffset - startOffset;
    return {
      id: `stamp_${startOffset}`,
      protocol: 'STAMP',
      layerCategory: 'Application',
      summary: `${isReflectorAuth ? 'STAMP Session-Reflector Packet' : 'STAMP Session-Sender Packet'} (Authenticated Mode), Seq: ${seqNum}, ${tsDisplay}`,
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

  // ---------------- Unauthenticated mode (44B base + optional TLVs) ----------------
  const seqOff = reader.absoluteOffset;
  const seqNum = reader.readUint32();
  fields.push({ name: 'Sequence Number', value: seqNum, displayValue: `${seqNum} (${toHex(seqNum, 8)})`, offset: seqOff, length: 4 });

  // After the Sequence Number the cursor is at 4, so Error Estimate is at +8.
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

  // At cursor 16, reflector signature: non-zero Receive Timestamp / Sender fields / TTL.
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
    fields.push({ name: 'MBZ', value: bytesToHex(mbz1), displayValue: bytesToHex(mbz1), offset: mbz1Off, length: mbz1.length });
    const ttlOff = reader.absoluteOffset;
    const senderTtl = reader.readUint8();
    fields.push({ name: 'Sender TTL', value: senderTtl, displayValue: `${senderTtl}`, offset: ttlOff, length: 1 });
    const mbz2Off = reader.absoluteOffset;
    const mbz2 = reader.readBytes(3);
    fields.push({ name: 'MBZ', value: bytesToHex(mbz2), displayValue: bytesToHex(mbz2), offset: mbz2Off, length: mbz2.length });
  } else {
    // Session-Sender base: 28B MBZ (RFC 8972) after the 16B common header.
    // Bounded to 28 bytes so extension TLVs after the 44B base are not eaten.
    const mbzLen = len >= 44 ? 28 : Math.min(28, reader.remaining);
    if (mbzLen > 0) {
      const mbzOff = reader.absoluteOffset;
      const mbz = reader.readBytes(mbzLen);
      fields.push({
        name: 'MBZ',
        value: bytesToHex(mbz),
        displayValue: `${mbz.length} bytes MBZ`,
        offset: mbzOff,
        length: mbz.length,
      });
    }
  }

  // Post-base bytes: authenticated trailer HMAC for 96B/112B, else RFC 8972 TLVs
  // (Flags 1B + Type 1B + Length 2B + Value).
  if (reader.remaining > 0) {
    const isAuthTrailer = (len === 96 || len === 112) && reader.remaining >= 16 &&
      !hasValidStampTlvChain(reader, 0, reader.remaining);
    if (isAuthTrailer) {
      const rem = reader.remaining;
      const padLen = rem - 16;
      if (padLen > 0) {
        const padOff = reader.absoluteOffset;
        const pad = reader.readBytes(padLen);
        fields.push({ name: 'MBZ / Padding (Authenticated Mode)', value: bytesToHex(pad), displayValue: `${pad.length} bytes trailing padding / MBZ before HMAC`, offset: padOff, length: pad.length });
      }
      const hmacOff = reader.absoluteOffset;
      const hmac = reader.readBytes(16);
      fields.push({ name: 'HMAC', value: bytesToHex(hmac), displayValue: `${hmac.length} bytes HMAC (authenticated-mode trailer)`, offset: hmacOff, length: hmac.length });
    } else {
      parseStampTlvArea(reader, fields);
    }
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
