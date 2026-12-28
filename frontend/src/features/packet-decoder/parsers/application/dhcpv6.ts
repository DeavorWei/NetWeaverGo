// frontend/src/features/packet-decoder/parsers/application/dhcpv6.ts
// DHCPv6 (RFC 3315 / RFC 8415) parser: depth-limited option parsing (DoS guard),
// recursive Relay Message (option 9) decoding, nested IA_Prefix sub-options,
// and the full documented option set incl. Remote-ID / Client FQDN / Domain Search.
import type { ParsedLayer, ParseContext, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv6, bytesToString, toHex } from '../../engine/utils';

const MAX_OPTION_DEPTH = 8;

const DHCPV6_MESSAGE_TYPES: Record<number, string> = {
  1: 'Solicit (1)',
  2: 'Advertise (2)',
  3: 'Request (3)',
  4: 'Confirm (4)',
  5: 'Renew (5)',
  6: 'Rebind (6)',
  7: 'Reply (7)',
  8: 'Release (8)',
  9: 'Decline (9)',
  10: 'Reconfigure (10)',
  11: 'Information-Request (11)',
  12: 'Relay-Forw (12)',
  13: 'Relay-Repl (13)',
};

const DHCPV6_OPTION_NAMES: Record<number, string> = {
  1: 'Client Identifier (DUID)',
  2: 'Server Identifier (DUID)',
  3: 'Identity Association for Non-temporary Addresses (IA_NA)',
  4: 'Identity Association for Temporary Addresses (IA_TA)',
  5: 'Identity Association Address (IAADDR)',
  6: 'Option Request (ORO)',
  7: 'Preference',
  8: 'Elapsed Time',
  9: 'Relay Message',
  11: 'Authentication',
  12: 'Server Unicast Address',
  13: 'Status Code',
  14: 'Rapid Commit',
  15: 'User Class',
  16: 'Vendor Class',
  17: 'Vendor-specific Information',
  18: 'Interface ID',
  19: 'Reconfigure Message (Reconf Msg)',
  20: 'Reconfigure Accept',
  21: 'SIP Server Domain Name List',
  22: 'SIP Server IPv6 Address List',
  23: 'DNS Recursive Name Server',
  24: 'Domain Search List',
  25: 'Identity Association for Prefix Delegation (IA_PD)',
  26: 'IA Prefix (IAPREFIX)',
  27: 'NIS Server',
  28: 'NISP Server',
  32: 'Information Refresh Time',
  37: 'Remote-ID',
  38: 'Subscriber-ID',
  39: 'Client FQDN',
  64: 'AFTR Name',
};

const DHCPV6_STATUS_CODES: Record<number, string> = {
  0: 'Success (0)',
  1: 'UnspecFail (1)',
  2: 'NoAddrsAvail (2)',
  3: 'NoBinding (3)',
  4: 'NotOnLink (4)',
  5: 'UseMulticast (5)',
  6: 'NoPrefixAvail (6)',
};

/** Format a DHCP Unique Identifier (DUID). */
function parseDUID(bytes: Uint8Array): string {
  if (bytes.length < 2) return bytesToHex(bytes);
  const type = ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0);
  if (type === 1 && bytes.length >= 8) {
    return `DUID-LLT (HW type ${((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)}, time ${(((bytes[4] ?? 0) << 24) | ((bytes[5] ?? 0) << 16) | ((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0)) >>> 0}, ${bytesToHex(bytes.subarray(8))})`;
  }
  if (type === 2 && bytes.length >= 6) {
    return `DUID-EN (Enterprise ${(((bytes[2] ?? 0) << 24) | ((bytes[3] ?? 0) << 16) | ((bytes[4] ?? 0) << 8) | (bytes[5] ?? 0)) >>> 0}, ${bytesToHex(bytes.subarray(6))})`;
  }
  if (type === 3 && bytes.length >= 4) {
    return `DUID-LL (HW type ${((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)}, ${bytesToHex(bytes.subarray(4))})`;
  }
  if (type === 4 && bytes.length >= 18) {
    return `DUID-UUID (${bytesToHex(bytes.subarray(2, 18))})`;
  }
  return `DUID type ${type}: ${bytesToHex(bytes)}`;
}

/** Decode a domain name stored as RFC 1035 labels (no compression inside DHCPv6). */
function readLabels(reader: PacketReader): { name: string; bytes: number } {
  const start = reader.cursor;
  const labels: string[] = [];
  let guard = 0;
  while (reader.remaining >= 1 && guard++ < 64) {
    const len = reader.readUint8();
    if (len === 0) break;
    labels.push(bytesToString(reader.createSubReader(len).readRemaining()));
  }
  return { name: labels.join('.') || '<root>', bytes: reader.cursor - start };
}

/** Decode one DHCPv6 option body into structured child fields (bounded by body). */
function parseOptionBody(code: number, body: PacketReader, base: number, depth: number): ParsedField[] {
  const children: ParsedField[] = [];
  if (code === 1 || code === 2) {
    const duid = body.readRemaining();
    children.push({ name: 'DUID', value: parseDUID(duid), displayValue: parseDUID(duid), offset: base, length: duid.length });
  } else if (code === 3 || code === 25) { // IA_NA / IA_PD
    if (body.remaining >= 12) {
      const iaid = body.readUint32();
      const t1 = body.readUint32();
      const t2 = body.readUint32();
      const subOptions = parseDhcpv6Options(body, depth + 1);
      children.push(
        { name: 'IAID', value: iaid, displayValue: `${iaid}`, offset: base, length: 4 },
        { name: 'T1 (Renew Time)', value: t1, displayValue: t1 === 0xffffffff ? 'infinity' : `${t1} s`, offset: base + 4, length: 4 },
        { name: 'T2 (Rebind Time)', value: t2, displayValue: t2 === 0xffffffff ? 'infinity' : `${t2} s`, offset: base + 8, length: 4 },
        { name: 'IA Sub-Options', value: subOptions.length, displayValue: `${subOptions.length} option(s)`, offset: base + 12, length: body.length - 12, children: subOptions.length > 0 ? subOptions : undefined },
      );
    }
  } else if (code === 4) { // IA_TA
    if (body.remaining >= 4) {
      const iaid = body.readUint32();
      const subOptions = parseDhcpv6Options(body, depth + 1);
      children.push(
        { name: 'IAID', value: iaid, displayValue: `${iaid}`, offset: base, length: 4 },
        { name: 'IA Sub-Options', value: subOptions.length, displayValue: `${subOptions.length} option(s)`, offset: base + 4, length: body.length - 4, children: subOptions.length > 0 ? subOptions : undefined },
      );
    }
  } else if (code === 5) { // IAADDR
    if (body.remaining >= 24) {
      const addrBytes = body.readBytes(16);
      const preferred = body.readUint32();
      const valid = body.readUint32();
      const subOptions = parseDhcpv6Options(body, depth + 1);
      children.push(
        { name: 'IPv6 Address', value: bytesToIPv6(addrBytes), displayValue: bytesToIPv6(addrBytes), offset: base, length: 16 },
        { name: 'Preferred Lifetime', value: preferred, displayValue: preferred === 0xffffffff ? 'infinity' : `${preferred} s`, offset: base + 16, length: 4 },
        { name: 'Valid Lifetime', value: valid, displayValue: valid === 0xffffffff ? 'infinity' : `${valid} s`, offset: base + 20, length: 4 },
        { name: 'IAADDR Sub-Options', value: subOptions.length, displayValue: `${subOptions.length} option(s)`, offset: base + 24, length: body.length - 24, children: subOptions.length > 0 ? subOptions : undefined },
      );
    }
  } else if (code === 6) { // ORO
    let guard = 0;
    const requested: string[] = [];
    while (body.remaining >= 2 && guard++ < 64) {
      const opt = body.readUint16();
      requested.push(DHCPV6_OPTION_NAMES[opt] ?? `Option ${opt}`);
    }
    children.push({ name: 'Requested Options', value: requested.length, displayValue: requested.join(', '), offset: base, length: body.length });
  } else if (code === 7 && body.remaining >= 1) { // Preference
    const pref = body.readUint8();
    children.push({ name: 'Preference Value', value: pref, displayValue: `${pref}`, offset: base, length: 1 });
 } else if (code === 8 && body.remaining >= 2) { // Elapsed Time
   const tenths = body.readUint16();
    children.push({ name: 'Elapsed Time', value: tenths, displayValue: `${(tenths * 0.01).toFixed(2)} s (${tenths} units of hundredths of a second, RFC 3315 section 22.8)`, offset: base, length: 2 });
  } else if (code === 9) { // Relay Message: recursively decode the encapsulated message
    const inner = parseDhcpv6Message(body, depth + 1);
    children.push({
      name: 'Encapsulated DHCPv6 Message',
      value: inner.length,
      displayValue: `${inner.length} field(s) (nested DHCPv6 message)`,
      offset: base,
      length: body.length,
      children: inner.length > 0 ? inner : undefined,
    });
  } else if (code === 11 && body.remaining >= 11) { // Authentication (RFC 3315 section 22.11)
    const protocol = body.readUint8();
    const algorithm = body.readUint8();
    const rdm = body.readUint8();
    const replay = body.readBytes(8);
    const info = body.readRemaining();
    children.push(
      { name: 'Protocol', value: protocol, displayValue: `${protocol} (1 = HMAC-SHA1, 2 = HMAC-SHA256, 3 = Reconfigure Key Auth)`, offset: base, length: 1 },
      { name: 'Algorithm', value: algorithm, displayValue: `${algorithm}`, offset: base + 1, length: 1 },
      { name: 'RDM', value: rdm, displayValue: `${rdm} (0 = Monotonic Counter)`, offset: base + 2, length: 1 },
      { name: 'Replay Detection', value: bytesToHex(replay), displayValue: bytesToHex(replay), offset: base + 3, length: 8 },
      { name: 'Authentication Information', value: bytesToHex(info), displayValue: `${info.length} bytes`, offset: base + 11, length: info.length },
    );
  } else if (code === 12 && body.remaining >= 16) { // Server Unicast
    const addr = bytesToIPv6(body.readBytes(16));
    children.push({ name: 'Server Unicast Address', value: addr, displayValue: addr, offset: base, length: 16 });
  } else if (code === 13 && body.remaining >= 2) { // Status Code
    const status = body.readUint16();
    const message = bytesToString(body.readRemaining());
    children.push(
      { name: 'Status Code', value: status, displayValue: DHCPV6_STATUS_CODES[status] ?? `${status}`, offset: base, length: 2 },
      { name: 'Status Message', value: message, displayValue: message.length > 0 ? message : '(absent)', offset: base + 2, length: body.length - 2 },
    );
  } else if (code === 17 && body.remaining >= 4) { // Vendor-specific
    const enterprise = body.readUint32();
    const vendorOptions: ParsedField[] = [];
    let guard = 0;
    while (body.remaining >= 4 && guard++ < 32) {
      const vOffset = base + (body.length - body.remaining);
      const vCode = body.readUint16();
      const vLen = body.readUint16();
      const vData = body.createSubReader(vLen).readRemaining();
      vendorOptions.push({ name: `Vendor Option ${vCode}`, value: vCode, displayValue: `${vCode}: ${bytesToHex(vData)}`, offset: vOffset, length: 4 + vData.length });
    }
    children.push(
      { name: 'Enterprise Number', value: enterprise, displayValue: `${enterprise}`, offset: base, length: 4 },
      { name: 'Vendor Options', value: vendorOptions.length, displayValue: `${vendorOptions.length} TLV(s)`, offset: base + 4, length: body.length - 4, children: vendorOptions.length > 0 ? vendorOptions : undefined },
    );
  } else if (code === 18) { // Interface ID
    const id = body.readRemaining();
    children.push({ name: 'Interface ID', value: bytesToHex(id), displayValue: bytesToString(id), offset: base, length: id.length });
  } else if (code === 24) { // Domain Search List (RFC 1035 labels)
    const names: string[] = [];
    let guard = 0;
    while (body.remaining >= 1 && guard++ < 32) {
      const label = readLabels(body);
      if (label.name !== '<root>') names.push(label.name);
    }
    children.push({ name: 'Domain Search List', value: names.length, displayValue: names.join(', '), offset: base, length: body.length });
  } else if (code === 23) { // DNS Recursive Name Server (RFC 3646): list of 16-byte IPv6 addresses
    let guard = 0;
    while (body.remaining >= 16 && guard++ < 64) {
      const addrOff = body.absoluteOffset;
      const addrBytes = body.readBytes(16);
      const addr = bytesToIPv6(addrBytes);
      children.push({ name: `DNS Server ${children.length + 1}`, value: addr, displayValue: addr, offset: addrOff, length: 16 });
    }
    if (body.remaining > 0) {
      const restOff = body.absoluteOffset;
      const rest = body.readRemaining();
      children.push({ name: 'Trailing Data', value: bytesToHex(rest), displayValue: `${rest.length} bytes: ${bytesToHex(rest)}`, offset: restOff, length: rest.length });
    }
  } else if (code === 26) { // IAPREFIX
    // Preferred(4) + Valid(4) + PrefixLength(1) + IPv6 Prefix(16) = 25 bytes minimum.
    if (body.remaining >= 25) {
      const preferred = body.readUint32();
      const valid = body.readUint32();
      const prefixLen = body.readUint8();
      const prefix = bytesToIPv6(body.readBytes(16));
      const subOptions = parseDhcpv6Options(body, depth + 1);
      children.push(
        { name: 'Preferred Lifetime', value: preferred, displayValue: preferred === 0xffffffff ? 'infinity' : `${preferred} s`, offset: base, length: 4 },
        { name: 'Valid Lifetime', value: valid, displayValue: valid === 0xffffffff ? 'infinity' : `${valid} s`, offset: base + 4, length: 4 },
        { name: 'Prefix Length', value: prefixLen, displayValue: `/${prefixLen}`, offset: base + 8, length: 1 },
        { name: 'IPv6 Prefix', value: prefix, displayValue: `${prefix}/${prefixLen}`, offset: base + 9, length: 16 },
        { name: 'IAPREFIX Sub-Options', value: subOptions.length, displayValue: `${subOptions.length} option(s)`, offset: base + 25, length: body.length - 25, children: subOptions.length > 0 ? subOptions : undefined },
      );
    }
  } else if (code === 37 && body.remaining >= 4) { // Remote-ID
    const enterprise = body.readUint32();
    const remoteId = body.readRemaining();
    children.push(
      { name: 'Enterprise Number', value: enterprise, displayValue: `${enterprise}`, offset: base, length: 4 },
      { name: 'Remote ID', value: bytesToHex(remoteId), displayValue: bytesToString(remoteId) || bytesToHex(remoteId), offset: base + 4, length: remoteId.length },
    );
  } else if (code === 38) { // Subscriber-ID (RFC 6607): opaque identifier
    const subscriberId = body.readRemaining();
    const text = bytesToString(subscriberId);
    const printable = subscriberId.length > 0 && /^[\x20-\x7e]+$/.test(text);
    const display = printable ? text : bytesToHex(subscriberId);
    children.push({ name: 'Subscriber ID', value: display, displayValue: display, offset: base, length: subscriberId.length });
  } else if (code === 39 && body.remaining >= 1) { // Client FQDN
    const flags = body.readUint8();
    const fqdn = readLabels(body);
    children.push(
      { name: 'FQDN Flags', value: flags, displayValue: `${toHex(flags, 2)} (S=${(flags & 0x01) !== 0 ? 1 : 0}, O=${(flags & 0x02) !== 0 ? 1 : 0}, N=${(flags & 0x04) !== 0 ? 1 : 0})`, offset: base, length: 1 },
      { name: 'Client FQDN', value: fqdn.name, displayValue: fqdn.name, offset: base + 1, length: fqdn.bytes },
    );
  } else if (code === 14 || code === 20) { // Rapid Commit / Reconfigure Accept
    children.push({ name: 'Option Data', value: body.length, displayValue: 'empty (flag option)', offset: base, length: body.length });
  } else if (code === 32 && body.remaining >= 4) { // Information Refresh Time
    const secs = body.readUint32();
    children.push({ name: 'Information Refresh Time', value: secs, displayValue: `${secs} s`, offset: base, length: 4 });
  } else if (body.remaining > 0) {
    const rest = body.readRemaining();
    children.push({ name: 'Option Data', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: base, length: rest.length });
  }
  return children;
}

/**
 * Parse DHCPv6 options. depth-limited to MAX_OPTION_DEPTH so recursive Relay
 * Message / sub-option nesting can never cause a stack overflow.
 */
function parseDhcpv6Options(reader: PacketReader, depth: number): ParsedField[] {
  if (depth > MAX_OPTION_DEPTH) {
    return [{
      name: 'Option Nesting Limit',
      value: depth,
      displayValue: `Maximum option depth (${MAX_OPTION_DEPTH}) exceeded, remaining ${reader.remaining} bytes not parsed`,
      tags: ['Warning'],
      offset: reader.absoluteOffset,
      length: reader.remaining,
    }];
  }
  const options: ParsedField[] = [];
  let guard = 0;
  while (reader.remaining >= 4 && guard++ < 128) {
    const optStart = reader.absoluteOffset;
    const code = reader.readUint16();
    const optLen = reader.readUint16();
    const body = reader.createSubReader(optLen);
    const truncated = body.length < optLen;
    const children = parseOptionBody(code, body, optStart + 4, depth);
    if (body.remaining > 0) body.skip(body.remaining);
    options.push({
      name: `Option ${code}: ${DHCPV6_OPTION_NAMES[code] ?? 'Unknown'}`,
      value: code,
      displayValue: `${DHCPV6_OPTION_NAMES[code] ?? `Option ${code}`} (Code ${code}, Length ${optLen})${truncated ? ' [truncated]' : ''}`,
      offset: optStart,
      length: 4 + body.length,
      isError: truncated ? true : undefined,
      children: children.length > 0 ? children : undefined,
    });
  }
  return options;
}

/** Decode one DHCPv6 message (top level or encapsulated in a Relay Message). */
function parseDhcpv6Message(reader: PacketReader, depth: number): ParsedField[] {
  if (reader.remaining < 1) return [];
  const msgStart = reader.absoluteOffset;
  const msgType = reader.readUint8();
  const typeName = DHCPV6_MESSAGE_TYPES[msgType] ?? `Type ${msgType}`;
  const isRelay = msgType === 12 || msgType === 13;
  const fields: ParsedField[] = [];
  if (isRelay) {
    // Relay header after the 1B message type: 1B hop count + 16B link address
    // + 16B peer address = 33 bytes (34 bytes including the message type).
    if (reader.remaining < 33) {
      fields.push({
        name: 'Truncated Relay Header',
        value: reader.remaining,
        displayValue: `Truncated ${typeName}: relay header needs 33 more bytes, only ${reader.remaining} present`,
        isError: true,
        tags: ['Warning'],
        offset: msgStart + 1,
        length: reader.remaining,
      });
      reader.skip(reader.remaining);
      return fields;
    }
    const hopCount = reader.readUint8();
    const linkAddr = bytesToIPv6(reader.readBytes(16));
    const peerAddr = bytesToIPv6(reader.readBytes(16));
    const options = parseDhcpv6Options(reader, depth);
    fields.push({
      name: `Relay Header (${typeName})`,
      value: hopCount,
      displayValue: `${typeName}, Hop Count ${hopCount}, Link-Address ${linkAddr}, Peer-Address ${peerAddr}`,
      offset: msgStart,
      length: 34,
      children: [
        { name: 'Hop Count', value: hopCount, displayValue: `${hopCount}`, offset: msgStart + 1, length: 1 },
        { name: 'Link-Address', value: linkAddr, displayValue: linkAddr, offset: msgStart + 2, length: 16 },
        { name: 'Peer-Address', value: peerAddr, displayValue: peerAddr, offset: msgStart + 18, length: 16 },
        { name: 'Relay Options', value: options.length, displayValue: `${options.length} option(s)`, offset: msgStart + 34, length: reader.length - 34, children: options.length > 0 ? options : undefined },
      ],
    });
    return fields;
  }
  // Client / Server message layout (RFC 3315 §5 / RFC 8415 §8): 1B msg-type,
  // then a 3B Transaction ID, then the options. The relay header branch above
  // has no Transaction ID.
  const xidOff = reader.absoluteOffset;
  const xid = reader.readUint24();
  const xidLen = reader.absoluteOffset - xidOff;
  const xidDisplay = xidLen === 3 ? `0x${xid.toString(16).padStart(6, '0')}` : `0x${xid.toString(16)} (truncated, ${xidLen} byte(s))`;
  const options = parseDhcpv6Options(reader, depth);
  if (reader.remaining > 0) reader.skip(reader.remaining);
  const msgEnd = reader.absoluteOffset;
  const optionsOff = xidOff + xidLen;
  fields.push({
    name: 'DHCPv6 Message',
    value: msgType,
    displayValue: xidLen === 3 ? `${typeName}, Transaction ID ${xidDisplay}` : typeName,
    offset: msgStart,
    length: msgEnd - msgStart,
    children: [
      { name: 'Message Type', value: msgType, displayValue: typeName, offset: msgStart, length: 1 },
      ...(xidLen > 0
        ? [{ name: 'Transaction ID', value: xid, displayValue: xidDisplay, offset: xidOff, length: xidLen, tags: xidLen < 3 ? ['Truncated'] : undefined, isError: xidLen < 3 ? true : undefined }]
        : []),
      { name: 'Options', value: options.length, displayValue: `${options.length} option(s)`, offset: optionsOff, length: Math.max(0, msgEnd - optionsOff), children: options.length > 0 ? options : undefined },
    ],
  });
  return fields;
}

/**
 * DHCPv6 parser (UDP 546 client / UDP 547 server).
 */
export function parseDHCPv6(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 1) return null;
  const startOffset = reader.absoluteOffset;
  void context; // DHCPv6 has no context dependencies
  const msgFields = parseDhcpv6Message(reader, 0);
  const isRelay = msgFields.length > 0 && (msgFields[0]?.name.startsWith('Relay Header') ?? false);
  const summary = msgFields[0]?.displayValue ?? 'malformed';
  return {
    id: `layer_dhcpv6_${startOffset}`,
    protocol: 'DHCPv6',
    layerCategory: 'Application',
    summary: `DHCPv6 ${isRelay ? 'Relay Message: ' : ''}${summary}`,
    headerLength: reader.absoluteOffset - startOffset,
    offset: startOffset,
    length: reader.absoluteOffset - startOffset,
    fields: [...reader.fields, ...msgFields],
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_dhcpv6_message_format',
    color: '#f59e0b',
    truncated: reader.truncated ? true : undefined,
  };
}

// Registration.
registry.register('dhcpv6', parseDHCPv6, ['dhcp6']);
registry.registerUdpPort(546, 'dhcpv6');
registry.registerUdpPort(547, 'dhcpv6');
