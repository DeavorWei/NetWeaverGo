// frontend/src/features/packet-decoder/parsers/network/rsvp.ts
// RSVP / RSVP-TE (RFC 2205 / RFC 3209 / RFC 3473) parser: checksum verification,
// strict object-loop bounding and decoding of 14+ major object classes incl.
// LSP_TUNNEL_IPv4 SESSION (C-Type 7), ERO/RRO subobjects, FAST_REROUTE, HELLO.
import type { ParsedLayer, ParseContext, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToString, calculateChecksum16, toHex } from '../../engine/utils';

export const RSVP_MESSAGE_TYPES: Record<number, string> = {
  1: 'Path Message',
  2: 'Resv Message',
  3: 'PathErr Message',
  4: 'ResvErr Message',
  5: 'PathTear Message',
  6: 'ResvTear Message',
  7: 'ResvConf Message',
  12: 'Bundle Message',
  13: 'Ack Message',
  15: 'Srefresh (Summary Refresh)',
  20: 'Hello Message',
  21: 'Notify Message',
};

export const RSVP_CLASS_NAMES: Record<number, string> = {
  1: 'SESSION',
  3: 'RSVP_HOP',
  4: 'INTEGRITY',
  5: 'TIME_VALUES',
  6: 'ERROR_SPEC',
  7: 'SCOPE',
  8: 'STYLE',
  9: 'FLOWSPEC',
  10: 'FILTER_SPEC',
  11: 'SENDER_TEMPLATE',
  12: 'SENDER_TSPEC',
  13: 'ADSPEC',
  14: 'POLICY_DATA',
  15: 'RESV_CONFIRM',
  16: 'LABEL',
  19: 'LABEL_REQUEST',
  20: 'EXPLICIT_ROUTE (ERO)',
  21: 'RECORD_ROUTE (RRO)',
  22: 'HELLO',
  23: 'MESSAGE_ID',
  24: 'MESSAGE_ID_ACK',
  193: 'LSP_TUNNEL_INTERFACE_ID',
  197: 'LSP_ATTRIBUTES',
  207: 'SESSION_ATTRIBUTE',
  209: 'FAST_REROUTE',
};

const RSVP_ERROR_CODES: Record<number, string> = {
  1: 'Admission Control failure',
  2: 'Unspecified error',
  3: 'Conflicting/unknown style',
  5: 'Policy Control failure',
  10: 'Traffic Control failure',
  11: 'Traffic Control System error',
  12: 'Unknown object class',
  13: 'Unknown object C-Type',
};

const RSVP_STYLES: Record<number, string> = { 1: 'WF (Wildcard Filter)', 2: 'FF (Fixed Filter)', 10: 'SE (Shared Explicit)' };

const ERO_SUBOBJECT_TYPES: Record<number, string> = {
  1: 'IPv4 Prefix',
  2: 'IPv6 Prefix',
  3: 'Label',
  4: 'Unnumbered Interface',
  32: 'AS Number',
  36: 'Unnumbered Interface (RFC 3477)',
};

/** Decode one ERO / RRO subobject. */
function parseSubObject(reader: PacketReader, offset: number, allowLoose: boolean): ParsedField {
  const startAbs = reader.absoluteOffset;
  const typeByte = reader.readUint8();
  const looseBit = allowLoose ? (typeByte & 0x80) !== 0 : false;
  const type = typeByte & 0x7f;
  const len = reader.readUint8();
  const body = reader.createSubReader(Math.max(0, len - 2));
  // Actual bytes available for this subobject (declared Length may exceed the
  // truncated capture); never report a span past the end of the buffer.
  const span = reader.absoluteOffset - startAbs;
  const bodyOffset = offset + 2;
  const children: ParsedField[] = [];
  if (type === 1 && body.remaining >= 5) {
    const ip = bytesToIPv4(body.readBytes(4));
    const prefixLen = body.readUint8();
    children.push(
      { name: 'IPv4 Prefix', value: ip, displayValue: `${ip}/${prefixLen}`, offset: bodyOffset, length: 4 },
      { name: 'Prefix Length', value: prefixLen, displayValue: `${prefixLen}`, offset: bodyOffset + 4, length: 1 },
    );
    if (allowLoose && body.remaining >= 1) {
      const flags = body.readUint8();
      children.push({ name: 'Flags', value: flags, displayValue: toHex(flags, 2), offset: bodyOffset + 5, length: 1 });
    }
  } else if (type === 2 && body.remaining >= 17) {
    const ip = bytesToIPv6(body.readBytes(16));
    const prefixLen = body.readUint8();
    children.push(
      { name: 'IPv6 Prefix', value: ip, displayValue: `${ip}/${prefixLen}`, offset: bodyOffset, length: 16 },
      { name: 'Prefix Length', value: prefixLen, displayValue: `${prefixLen}`, offset: bodyOffset + 16, length: 1 },
    );
    if (allowLoose && body.remaining >= 1) {
      const flags = body.readUint8();
      children.push({ name: 'Flags', value: flags, displayValue: toHex(flags, 2), offset: bodyOffset + 17, length: 1 });
    }
  } else if (type === 3 && body.remaining >= 4) {
    const flags = body.readUint8();
    const label = ((body.readUint8() << 16) | (body.readUint8() << 8) | body.readUint8()) >>> 0;
    children.push(
      { name: 'Label Flags', value: flags, displayValue: toHex(flags, 2), offset: bodyOffset, length: 1 },
      { name: 'Label', value: label, displayValue: `${label} (${toHex(label, 5)})`, offset: bodyOffset + 1, length: 3, bitOffset: 0, bitLength: 24 },
    );
  } else if (type === 4 && body.remaining >= 8) {
    const nodeId = body.readUint32();
    const ifId = body.readUint32();
    children.push(
      { name: 'Node ID', value: nodeId, displayValue: `${nodeId}`, offset: bodyOffset, length: 4 },
      { name: 'Interface ID', value: ifId, displayValue: `${ifId}`, offset: bodyOffset + 4, length: 4 },
    );
  } else if (type === 32 && body.remaining >= 2) {
    const as = body.readUint16();
    children.push({ name: 'AS Number', value: as, displayValue: `AS ${as}`, offset: bodyOffset, length: 2 });
  } else if (type === 36 && body.remaining >= 8) {
    const routerId = body.readUint32();
    const ifId = body.readUint32();
    children.push(
      { name: 'Router ID', value: routerId, displayValue: `${routerId} (${bytesToIPv4(new Uint8Array([(routerId >>> 24) & 0xff, (routerId >>> 16) & 0xff, (routerId >>> 8) & 0xff, routerId & 0xff]))})`, offset: bodyOffset, length: 4 },
      { name: 'Interface ID', value: ifId, displayValue: `${ifId}`, offset: bodyOffset + 4, length: 4 },
    );
  } else if (body.remaining > 0) {
    const rest = body.readRemaining();
    children.push({ name: 'Subobject Data', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: bodyOffset, length: rest.length });
  }
  return {
    name: `Subobject: ${ERO_SUBOBJECT_TYPES[type] ?? `Type ${type}`}`,
    value: type,
    displayValue: `${allowLoose ? (looseBit ? 'LOOSE ' : 'STRICT ') : ''}${ERO_SUBOBJECT_TYPES[type] ?? `Type ${type}`} (Type ${type}, Length ${len})`,
    offset,
    length: span,
    children: children.length > 0 ? children : undefined,
  };
}

/** Generic token-bucket (TSPEC/FLOWSPEC) parameter block. */
function parseTokenBucket(reader: PacketReader, offset: number, title: string): ParsedField {
  const verOffset = offset;
  const version = reader.readUint8();
  reader.readUint8(); // reserved
  const dataLen = reader.readUint16();
  const body = reader.createSubReader(Math.max(0, dataLen - 4));
  const children: ParsedField[] = [];
  const f = (): number => body.readUint32();
  const float32 = (raw: number): string => {
    const view = new DataView(new ArrayBuffer(4));
    view.setUint32(0, raw, false);
    return view.getFloat32(0).toPrecision(6);
  };
  if (body.remaining >= 20) {
    const tbOffset = verOffset + 4;
    const rate = f();
    const size = f();
    const peak = f();
    const minUnit = f();
    const maxUnit = f();
    children.push(
      { name: 'Token Bucket Rate (r)', value: rate, displayValue: `${float32(rate)} B/s`, offset: tbOffset, length: 4 },
      { name: 'Token Bucket Size (b)', value: size, displayValue: `${float32(size)} bytes`, offset: tbOffset + 4, length: 4 },
      { name: 'Peak Data Rate (p)', value: peak, displayValue: `${float32(peak)} B/s`, offset: tbOffset + 8, length: 4 },
      { name: 'Minimum Policed Unit (m)', value: minUnit, displayValue: `${minUnit} bytes`, offset: tbOffset + 12, length: 4 },
      { name: 'Maximum Packet Size (M)', value: maxUnit, displayValue: `${maxUnit} bytes`, offset: tbOffset + 16, length: 4 },
    );
  }
  if (body.remaining > 0) {
    const rest = body.readRemaining();
    children.push({ name: 'Additional Parameters', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: verOffset + 4 + body.length - rest.length, length: rest.length });
  }
  return {
    name: title,
    value: version,
    displayValue: `${title} (IS version ${version}, ${dataLen} bytes)`,
    offset: verOffset,
    length: 4 + body.length,
    children: children.length > 0 ? children : undefined,
  };
}

/** Decode one RSVP object into a structured field. */
function parseObject(reader: PacketReader, classNum: number, cType: number, objOffset: number, title: string): ParsedField {
  const children: ParsedField[] = [];
  // FIX: capture each field's exact offset BEFORE reading the field, instead of
  // recomputing it from the (already advanced) cursor after all reads completed.
  const add = (name: string, value: unknown, display: string, len: number, offset: number, desc?: string): void => {
    children.push({ name, value, displayValue: display, offset, length: len, description: desc });
  };
  let detail = '';
  if (classNum === 1) { // SESSION
    if (cType === 1 && reader.remaining >= 8) {
      const o = reader.absoluteOffset;
      const addr = bytesToIPv4(reader.readBytes(4));
      const proto = reader.readUint8();
      const flags = reader.readUint8();
      const port = reader.readUint16();
      detail = `${addr}, Proto ${proto}, Dst Port ${port}`;
      add('Tunnel End Point Address', addr, addr, 4, o);
      add('Protocol ID', proto, `${proto}`, 1, o + 4);
      add('Flags', flags, toHex(flags, 2), 1, o + 5);
      add('UDP/TCP Destination Port', port, `${port}`, 2, o + 6);
    } else if (cType === 7 && reader.remaining >= 12) {
      // FIX (RFC 3209 Section 4.6.1.1): 0..3 endpoint, 4..5 must-be-zero, 6..7 tunnel id, 8..11 extended id.
      const o = reader.absoluteOffset;
      const addr = bytesToIPv4(reader.readBytes(4));
      const reserved = reader.readUint16();
      const tunnelId = reader.readUint16();
      const extId = reader.readUint32();
      detail = `LSP_TUNNEL_IPv4: ${addr}, Tunnel ID ${tunnelId}, Ext ID ${extId}`;
      add('IPv4 Tunnel End Point Address', addr, addr, 4, o);
      add('Must Be Zero (Reserved)', reserved, toHex(reserved, 4), 2, o + 4);
      add('Tunnel ID', tunnelId, `${tunnelId} (${toHex(tunnelId, 4)})`, 2, o + 6);
      add('Extended Tunnel ID', extId, `${extId} (${toHex(extId, 8)})`, 4, o + 8);
    } else if (cType === 8 && reader.remaining >= 36) {
      const o = reader.absoluteOffset;
      const addr = bytesToIPv6(reader.readBytes(16));
      const reserved = reader.readUint16();
      const tunnelId = reader.readUint16();
      const extBytes = reader.readBytes(16);
      detail = `LSP_TUNNEL_IPv6: ${addr}, Tunnel ID ${tunnelId}`;
      add('IPv6 Tunnel End Point Address', addr, addr, 16, o);
      add('Must Be Zero (Reserved)', reserved, toHex(reserved, 4), 2, o + 16);
      add('Tunnel ID', tunnelId, `${tunnelId}`, 2, o + 18);
      add('Extended Tunnel ID', bytesToIPv6(extBytes), bytesToIPv6(extBytes), 16, o + 20);
    }
  } else if (classNum === 3) { // RSVP_HOP
    if (cType === 1 && reader.remaining >= 8) {
      const o = reader.absoluteOffset;
      const hop = bytesToIPv4(reader.readBytes(4));
      const lih = reader.readUint32();
      detail = `Next/Prev Hop ${hop}, LIH ${lih}`;
      add('Next/Previous Hop Address', hop, hop, 4, o);
      add('Logical Interface Handle (LIH)', lih, `${lih} (${toHex(lih, 8)})`, 4, o + 4);
    } else if (cType === 2 && reader.remaining >= 20) {
      const o = reader.absoluteOffset;
      const hop = bytesToIPv6(reader.readBytes(16));
      const lih = reader.readUint32();
      detail = `Next/Prev Hop ${hop}, LIH ${lih}`;
      add('Next/Previous Hop Address (IPv6)', hop, hop, 16, o);
      add('Logical Interface Handle (LIH)', lih, `${lih}`, 4, o + 16);
    }
  } else if (classNum === 5 && cType === 1 && reader.remaining >= 4) { // TIME_VALUES
    const o = reader.absoluteOffset;
    const period = reader.readUint32();
    detail = `Refresh Period R = ${period} ms`;
    add('Refresh Period R', period, `${period} ms`, 4, o);
  } else if (classNum === 6) { // ERROR_SPEC
    if (cType === 1 && reader.remaining >= 8) {
      const o = reader.absoluteOffset;
      const node = bytesToIPv4(reader.readBytes(4));
      const flags = reader.readUint8();
      const code = reader.readUint8();
      const value = reader.readUint16();
      detail = `Error node ${node}, Code ${code}/${value}`;
      add('Error Node Address', node, node, 4, o);
      add('Flags', flags, toHex(flags, 2), 1, o + 4);
      add('Error Code', code, `${RSVP_ERROR_CODES[code] ?? code} (${code})`, 1, o + 5);
      add('Error Value', value, toHex(value, 4), 2, o + 6);
    } else if (cType === 2 && reader.remaining >= 20) {
      const o = reader.absoluteOffset;
      const node = bytesToIPv6(reader.readBytes(16));
      const flags = reader.readUint8();
      const code = reader.readUint8();
      const value = reader.readUint16();
      detail = `Error node ${node}, Code ${code}/${value}`;
      add('Error Node Address (IPv6)', node, node, 16, o);
      add('Flags', flags, toHex(flags, 2), 1, o + 16);
      add('Error Code', code, `${RSVP_ERROR_CODES[code] ?? code} (${code})`, 1, o + 17);
      add('Error Value', value, toHex(value, 4), 2, o + 18);
    }
  } else if (classNum === 8 && cType === 1 && reader.remaining >= 4) { // STYLE
    const o = reader.absoluteOffset;
    const flags = reader.readUint8();
    const vector = reader.readUint24();
    const styleName = RSVP_STYLES[vector] ?? `Option Vector ${toHex(vector, 6)}`;
    detail = styleName;
    add('Flags', flags, toHex(flags, 2), 1, o);
    add('Option Vector', vector, `${styleName} (${toHex(vector, 6)})`, 3, o + 1);
  } else if (classNum === 9) { // FLOWSPEC
    if (cType === 2 && reader.remaining >= 4) {
      const ts = parseTokenBucket(reader, objOffset + 4 + (reader.length - reader.remaining), 'Flowspec Token Bucket');
      children.push(ts);
      detail = 'IntServ controlled-load / guaranteed flowspec';
    }
  } else if (classNum === 10 || classNum === 11) { // FILTER_SPEC / SENDER_TEMPLATE
    if (cType === 1 && reader.remaining >= 8) {
      const o = reader.absoluteOffset;
      const src = bytesToIPv4(reader.readBytes(4));
      const proto = reader.readUint8();
      const port = reader.readUint16();
      detail = `Src ${src}, Port ${port}`;
      add('Source Address', src, src, 4, o);
      add('IP Protocol', proto, `${proto}`, 1, o + 4);
      add('UDP/TCP Source Port', port, `${port}`, 2, o + 5);
    } else if (cType === 7 && reader.remaining >= 8) {
      // RFC 3209 Section 4.7.2.1: sender IP + reserved + LSP ID.
      const o = reader.absoluteOffset;
      const src = bytesToIPv4(reader.readBytes(4));
      const reserved = reader.readUint16();
      const lspId = reader.readUint16();
      detail = `Tunnel Sender ${src}, LSP ID ${lspId}`;
      add('Tunnel Sender Address', src, src, 4, o);
      add('Must Be Zero (Reserved)', reserved, toHex(reserved, 4), 2, o + 4);
      add('LSP ID', lspId, `${lspId} (${toHex(lspId, 4)})`, 2, o + 6);
    } else if (cType === 2 && reader.remaining >= 20) {
      const o = reader.absoluteOffset;
      const src = bytesToIPv6(reader.readBytes(16));
      const port = reader.readUint16();
      detail = `Src ${src}, Port ${port}`;
      add('Source Address (IPv6)', src, src, 16, o);
      add('UDP/TCP Source Port', port, `${port}`, 2, o + 16);
    }
  } else if (classNum === 12) { // SENDER_TSPEC
    if (cType === 2 && reader.remaining >= 4) {
      const ts = parseTokenBucket(reader, objOffset + 4 + (reader.length - reader.remaining), 'Sender TSPEC Token Bucket');
      children.push(ts);
      detail = 'Sender TSPEC';
    }
  } else if (classNum === 16 && reader.remaining >= 4) { // LABEL
    const o = reader.absoluteOffset;
    const word = reader.readUint32();
    const label = word >>> 12;
    const exp = (word >>> 9) & 0x07;
    const s = (word >>> 8) & 0x01;
    const ttl = word & 0xff;
    detail = `Label ${label}`;
    add('Label', label, `${label} (20 bits)`, 4, o, '20-bit MPLS label');
    add('EXP / Traffic Class', exp, `${exp}`, 4, o, '3-bit EXP/TC field');
    add('S (Bottom of Stack)', s, `${s}`, 4, o, '1-bit bottom-of-stack flag');
    add('TTL', ttl, `${ttl}`, 4, o, '8-bit MPLS TTL');
  } else if (classNum === 19 && reader.remaining >= 4) { // LABEL_REQUEST
    const o = reader.absoluteOffset;
    const l3pid = reader.readUint16();
    const reserved = reader.readUint16();
    detail = `L3PID 0x${l3pid.toString(16)}`;
    add('L3PID', l3pid, l3pid === 0x0800 ? '0x0800 (IPv4)' : l3pid === 0x86dd ? '0x86dd (IPv6)' : toHex(l3pid, 4), 2, o);
    add('Reserved', reserved, toHex(reserved, 4), 2, o + 2);
  } else if (classNum === 20 || classNum === 21) { // ERO / RRO
    let guard = 0;
    while (reader.remaining >= 2 && guard++ < 32) {
      const subOffset = objOffset + 4 + (reader.length - reader.remaining);
      children.push(parseSubObject(reader, subOffset, classNum === 20));
    }
    detail = `${children.length} subobject(s)`;
  } else if (classNum === 22 && reader.remaining >= 8) { // HELLO
    const o = reader.absoluteOffset;
    const srcInstance = reader.readUint32();
    const dstInstance = reader.readUint32();
    detail = `Src Instance ${toHex(srcInstance, 8)}, Dst Instance ${toHex(dstInstance, 8)}`;
    add('Source Instance', srcInstance, toHex(srcInstance, 8), 4, o);
    add('Destination Instance', dstInstance, toHex(dstInstance, 8), 4, o + 4);
  } else if (classNum === 207 && reader.remaining >= 4) { // SESSION_ATTRIBUTE (RFC 4090 Section 6.1)
    const o = reader.absoluteOffset;
    const setup = reader.readUint8();
    const hold = reader.readUint8();
    const flags = reader.readUint8();
    const nameLen = reader.readUint8();
    const name = bytesToString(reader.createSubReader(nameLen).readRemaining());
    detail = `Session ${name.length > 0 ? name : '(unnamed)'}`;
    add('Setup Priority', setup, `${setup} (0=highest, 7=lowest)`, 1, o);
    add('Holding Priority', hold, `${hold} (0=highest, 7=lowest)`, 1, o + 1);
    add('Flags', flags, [
      (flags & 0x01) !== 0 ? 'Local Protection desired' : null,
      (flags & 0x02) !== 0 ? 'Label Recording desired' : null,
      (flags & 0x04) !== 0 ? 'SE Style desired' : null,
      (flags & 0x08) !== 0 ? 'Bandwidth Protection desired' : null,
      (flags & 0x10) !== 0 ? 'Node Protection desired' : null,
    ].filter((x): x is string => x !== null).join(', ') || toHex(flags, 2), 1, o + 2);
    add('Session Name', name, name.length > 0 ? name : '(absent)', nameLen, o + 4);
  } else if (classNum === 209 && reader.remaining >= 16) { // FAST_REROUTE (RFC 4090 Section 6.2)
    const o = reader.absoluteOffset;
    const flags = reader.readUint8();
    const setup = reader.readUint8();
    const hold = reader.readUint8();
    reader.readUint8(); // Reserved
    const bw = reader.readUint32();
    const includeAny = reader.readUint32();
    const excludeAny = reader.readUint32();
    const view = new DataView(new ArrayBuffer(4));
    view.setUint32(0, bw, false);
    detail = `FRR flags ${toHex(flags, 2)}, BW ${view.getFloat32(0).toPrecision(6)}`;
    add('FRR Flags', flags, [
      (flags & 0x01) !== 0 ? 'One-to-One Backup desired' : null,
      (flags & 0x02) !== 0 ? 'Facility Backup desired' : null,
    ].filter((x): x is string => x !== null).join(', ') || toHex(flags, 2), 1, o);
    add('Setup Priority', setup, `${setup}`, 1, o + 1);
    add('Holding Priority', hold, `${hold}`, 1, o + 2);
    add('Reserved', 0, '0x00 (must be zero)', 1, o + 3);
    add('Bandwidth', bw, `${view.getFloat32(0).toPrecision(6)} B/s`, 4, o + 4);
    add('Include-Any Colors', includeAny, toHex(includeAny, 8), 4, o + 8);
    add('Exclude-Any Colors', excludeAny, toHex(excludeAny, 8), 4, o + 12);
  } else if (reader.remaining > 0) {
    const rest = reader.readRemaining();
    detail = `${rest.length} bytes (raw)`;
    children.push({ name: 'Object Data', value: bytesToHex(rest), displayValue: bytesToHex(rest), offset: objOffset + 4, length: rest.length });
  }
  return {
    name: `Object: ${title}`,
    value: classNum,
    displayValue: `${title} (Class ${classNum}, C-Type ${cType})${detail !== '' ? `: ${detail}` : ''}`,
    offset: objOffset,
    length: 4 + (reader.length - reader.remaining),
    children: children.length > 0 ? children : undefined,
  };
}

/**
 * RSVP parser (IP Proto 46).
 */
export function parseRSVP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  const startCursor = reader.cursor;
  if (reader.remaining < 8) return null;
  const startOffset = reader.absoluteOffset;
  const versionFlags = reader.readUint8();
  const version = versionFlags >> 4;
  if (version !== 1) return null;
  const flags = versionFlags & 0x0f;
  const messageType = reader.readUint8();
  const checksumOffset = reader.absoluteOffset;
  const storedChecksum = reader.readUint16();
  const ttl = reader.readUint8();
  reader.readUint8(); // reserved / sender handle
  const rsvpLength = reader.readUint16();

  const totalAvail = Math.min(rsvpLength, reader.remaining + 8);
  let checksumNote = 'not verified';
  if (totalAvail >= 8) {
    // FIX (RFC 2205 Appendix): the RSVP checksum covers the WHOLE message from
    // message byte 0 with the checksum field itself (bytes 2-3) zeroed.
    const full = reader.buffer.slice(startCursor, Math.min(startCursor + rsvpLength, reader.buffer.length));
    const copy = new Uint8Array(full);
    copy[2] = 0;
    copy[3] = 0;
    const computed = calculateChecksum16(copy);
    // With bytes 2-3 zeroed, calculateChecksum16() returns the checksum value
    // that SHOULD be stored in the header, so a valid message has
    // computed === storedChecksum (NOT computed === 0).
    // toHex() already prepends "0x" - do not double the prefix.
    checksumNote = `${toHex(storedChecksum, 4)}${computed === storedChecksum ? ' (correct)' : ` (incorrect, computed ${toHex(computed, 4)})`}`;
  }

  const msgName = RSVP_MESSAGE_TYPES[messageType] ?? `Type ${messageType}`;
  reader.customField('Version / Flags', versionFlags, `Version: ${version}, Flags: ${toHex(flags, 1)}`, startOffset, 1);
  reader.customField('Message Type', messageType, `${msgName} (${messageType})`, startOffset + 1, 1);
  reader.customField('Checksum', storedChecksum, checksumNote, checksumOffset, 2);
  reader.customField('Send TTL', ttl, `${ttl}`, startOffset + 4, 1);
  reader.customField('Reserved', 0, toHex(0, 2), startOffset + 5, 1);
  reader.customField('RSVP Length', rsvpLength, `${rsvpLength} bytes${rsvpLength > reader.remaining + 8 ? ' (truncated)' : ''}`, startOffset + 6, 2);

  // Object loop strictly bounded by the RSVP message length.
  const objTotal = Math.max(0, Math.min(rsvpLength, reader.remaining + 8) - 8);
  const objArea = reader.createSubReader(objTotal);
  const objectFields: ParsedField[] = [];
  let objCount = 0;
  while (objArea.remaining >= 4 && objCount++ < 100) {
    const objOffset = startOffset + 8 + (objArea.length - objArea.remaining);
    const objLen = objArea.readUint16();
    if (objLen < 4) break;
    const classNum = objArea.readUint8();
    const cType = objArea.readUint8();
    const obj = objArea.createSubReader(objLen - 4);
    const title = RSVP_CLASS_NAMES[classNum] ?? `Class ${classNum}`;
    objectFields.push(parseObject(obj, classNum, cType, objOffset, title));
  }
  if (objArea.remaining > 0) objArea.skip(objArea.remaining);
  reader.skip(reader.remaining);

  const consumed = reader.absoluteOffset - startOffset;
  reader.customField('RSVP Objects', objectFields.length, `${objectFields.length} object(s)`, startOffset + 8, consumed - 8, {
    description: 'RSVP 对象列表 (RFC 2205 Section 3.1.1), 每个对象 4 字节头 + 对象体',
    children: objectFields.length > 0 ? objectFields : undefined,
  });
  context.ipProto = 46;

  return {
    id: `layer_rsvp_${startOffset}`,
    protocol: 'RSVP',
    layerCategory: 'Network',
    summary: `RSVP ${msgName}, ${objectFields.length} object(s), Length ${rsvpLength} bytes`,
    headerLength: Math.min(rsvpLength, consumed),
    offset: startOffset,
    length: consumed,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_rsvp_message_format',
    color: '#a855f7',
    truncated: reader.truncated ? true : undefined,
  };
}

// Registration.
registry.register('rsvp', parseRSVP, ['rsvp-te']);
registry.registerIpProto(46, 'rsvp');
