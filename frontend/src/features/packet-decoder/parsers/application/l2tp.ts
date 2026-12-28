// frontend/src/features/packet-decoder/parsers/application/l2tp.ts
// L2TP parser with explicit L2TPv2 (UDP 1701, RFC 2661) / L2TPv3 (IP Proto 115,
// RFC 3931) split: L2TPv3 control vs data header disambiguation, guarded v2
// header lengths, bounded AVPs (0-38) with the RFC 2661 4-byte Call Serial fix,
// and clean PPP payload chaining for v2 data messages.
import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToString, toHex } from '../../engine/utils';

type NextRef = ProtocolRef | string | null;

const L2TP_CONTROL_MESSAGES: Record<number, string> = {
  1: 'Start-Control-Connection-Request (SCCRQ)',
  2: 'Start-Control-Connection-Reply (SCCRP)',
  3: 'Start-Control-Connection-Connected (SCCCN)',
  4: 'Stop-Control-Connection-Notification (StopCCN)',
  6: 'Hello (HELLO)',
  7: 'Incoming-Call-Request (ICRQ)',
  8: 'Incoming-Call-Reply (ICRP)',
  9: 'Incoming-Call-Connected (ICCN)',
  10: 'Outgoing-Call-Request (OCRQ)',
  11: 'Outgoing-Call-Reply (OCRP)',
  12: 'Outgoing-Call-Connected (OCCN)',
  13: 'Call-Status-Update (CSUN)',
  14: 'Call-Disconnect-Notify (CDN)',
  15: 'WAN-Error-Notify (WEN)',
  16: 'Set-Link-Info (SLI)',
};

const L2TP_AVP_NAMES: Record<number, string> = {
  0: 'Message Type',
  1: 'Result / Error Code',
  2: 'Protocol Version',
  3: 'Framing Capabilities',
  4: 'Bearer Capabilities',
  5: 'Tie Breaker',
  6: 'Firmware Revision',
  7: 'Host Name',
  8: 'Vendor Name',
  9: 'Assigned Tunnel ID',
  10: 'Receive Window Size',
  11: 'Challenge',
  12: 'Cause Code',
  13: 'Challenge Response',
  14: 'Assigned Session ID',
  15: 'Call Serial Number',
  16: 'Minimum BPS',
  17: 'Maximum BPS',
  18: 'Bearer Type',
  19: 'Framing Type',
  21: 'Called Number',
  22: 'Calling Number',
  23: 'Sub-Address',
  24: 'Tx Connect Speed',
  25: 'Physical Channel ID',
  26: 'Initial Received LCP Confreq',
  27: 'Last Sent LCP Confreq',
  28: 'Last Received LCP Confreq',
  29: 'Proxy Authen Type',
  30: 'Proxy Authen Name',
  31: 'Proxy Authen Challenge',
  32: 'Proxy Authen ID',
  33: 'Proxy Authen Response',
  34: 'Call Status',
  36: 'Rx Speed (v1 style, 4 bytes)',
  38: 'Rx Connect Speed',
};

const L2TP_FRAMING_TYPES: Record<number, string> = { 1: 'Synchronous', 2: 'Asynchronous', 3: 'Any' };
const L2TP_BEARER_TYPES: Record<number, string> = { 1: 'Digital', 2: 'Analog', 3: 'Any' };
const L2TP_AUTH_TYPES: Record<number, string> = { 0: 'Reserved', 1: 'Text', 2: 'PPP CHAP', 3: 'PPP PAP', 4: 'PPP MSCHAP', 5: 'MSCHAPv2', 6: 'EAP' };

/** L2TPv2 control: decode one AVP (RFC 2661 Section 5). */
function parseV2Avp(avp: PacketReader, mandatory: boolean, hidden: boolean, vendor: number, type: number, avpStart: number, rawFlags: number): ParsedField {
  const name = L2TP_AVP_NAMES[type] ?? `AVP ${type}`;
  const children: ParsedField[] = [
    { name: 'Mandatory (M)', value: mandatory ? 1 : 0, displayValue: `${mandatory ? 1 : 0}`, offset: avpStart, length: 2, bitOffset: 0, bitLength: 1 },
    { name: 'Hidden (H)', value: hidden ? 1 : 0, displayValue: `${hidden ? 1 : 0}`, offset: avpStart, length: 2, bitOffset: 1, bitLength: 1 },
    { name: 'Reserved', value: (rawFlags >>> 10) & 0x0f, displayValue: toHex((rawFlags >>> 10) & 0x0f, 1), offset: avpStart, length: 2, bitOffset: 2, bitLength: 4 },
    { name: 'Length', value: rawFlags & 0x03ff, displayValue: `${rawFlags & 0x03ff} bytes`, offset: avpStart, length: 2, bitOffset: 6, bitLength: 10 },
    { name: 'Vendor ID', value: vendor, displayValue: `${vendor}`, offset: avpStart + 2, length: 2 },
    { name: 'Attribute Type', value: type, displayValue: `${type}`, offset: avpStart + 4, length: 2 },
  ];
  // Capture the value cursor BEFORE each read so every child field's
  // offset/length always describes the bytes actually consumed, even when
  // the AVP body is truncated by the enclosing packet.
  const at = (): number => avp.absoluteOffset;
  const actual = (off: number): number => avp.absoluteOffset - off;
  if (hidden) {
    // RFC 2661: an H-bit AVP carries an encrypted value whose plaintext
    // layout is unknown to the receiver. Show it as hex and skip the
    // normal plaintext type decoding entirely.
    const off = at();
    const encrypted = avp.readRemaining();
    const encryptedHex = bytesToHex(encrypted);
    if (encrypted.length > 0) {
      children.push({ name: 'Hidden AVP Data (Encrypted)', value: encryptedHex, displayValue: encryptedHex, offset: off, length: encrypted.length });
    }
    return {
      name: `AVP: ${name}`,
      value: type,
      displayValue: `${name} (Type ${type}${vendor !== 0 ? `, Vendor ${vendor}` : ''}, Hidden, Length ${avp.length + 6}): ${encrypted.length > 0 ? encryptedHex : '(empty)'}`,
      description: 'Hidden AVP: value is encrypted, plaintext layout decoding skipped',
      offset: avpStart,
      length: avp.length + 6,
      tags: mandatory ? ['Mandatory', 'Hidden'] : ['Hidden'],
      isError: true,
      children: children.length > 0 ? children : undefined,
    };
  }
  if (type === 0 && avp.remaining >= 2) {
    const off = at();
    const mt = avp.readUint16();
    children.push({ name: 'Message Type', value: mt, displayValue: `${L2TP_CONTROL_MESSAGES[mt] ?? mt} (${mt})`, offset: off, length: actual(off) });
  } else if (type === 1 && avp.remaining >= 2) {
    const resultOff = at();
    const result = avp.readUint16();
    let detail = `Result Code ${result}`;
    children.push({ name: 'Result Code', value: result, displayValue: detail, offset: resultOff, length: actual(resultOff) });
    if (avp.remaining >= 2) {
      const errOff = at();
      const err = avp.readUint16();
      detail += `, Error Code ${err}`;
      children.push({ name: 'Error Code', value: err, displayValue: `${err}`, offset: errOff, length: actual(errOff) });
    }
    if (avp.remaining > 0) {
      const msgOff = at();
      const msg = bytesToString(avp.readRemaining());
      children.push({ name: 'Error Message', value: msg, displayValue: msg, offset: msgOff, length: actual(msgOff) });
    }
    const resultChild = children[0];
    if (resultChild) resultChild.displayValue = detail;
  } else if (type === 2 && avp.remaining >= 2) {
    const off = at();
    const ver = avp.readUint8();
    const rev = avp.readUint8();
    children.push({ name: 'Protocol Version', value: ver, displayValue: `V${ver} Rev ${rev}`, offset: off, length: actual(off) });
  } else if ((type === 3 || type === 4) && avp.remaining >= 4) {
    const off = at();
    const caps = avp.readUint32();
    if (type === 3) {
      // Framing Capabilities (RFC 2661): bit 0 = S (Synchronous), bit 1 = A (Asynchronous).
      const syncCap = (caps & 0x00000001) !== 0;
      const asyncCap = (caps & 0x00000002) !== 0;
      children.push({
        name: 'Framing Capabilities',
        value: caps,
        displayValue: `${toHex(caps, 8)} (Synchronous: ${syncCap ? 1 : 0}, Asynchronous: ${asyncCap ? 1 : 0})`,
        offset: off,
        length: actual(off),
        children: [
          { name: 'Synchronous Framing Capable (S)', value: syncCap ? 1 : 0, displayValue: `${syncCap ? 1 : 0}`, offset: off + 3, length: 1, bitOffset: 7, bitLength: 1 },
          { name: 'Asynchronous Framing Capable (A)', value: asyncCap ? 1 : 0, displayValue: `${asyncCap ? 1 : 0}`, offset: off + 3, length: 1, bitOffset: 6, bitLength: 1 },
        ],
      });
    } else {
      // Bearer Capabilities (RFC 2661): bit 0 = D (Digital), bit 1 = A (Analog).
      const digitalCap = (caps & 0x00000001) !== 0;
      const analogCap = (caps & 0x00000002) !== 0;
      children.push({
        name: 'Bearer Capabilities',
        value: caps,
        displayValue: `${toHex(caps, 8)} (Digital: ${digitalCap ? 1 : 0}, Analog: ${analogCap ? 1 : 0})`,
        offset: off,
        length: actual(off),
        children: [
          { name: 'Digital Bearer Capable (D)', value: digitalCap ? 1 : 0, displayValue: `${digitalCap ? 1 : 0}`, offset: off + 3, length: 1, bitOffset: 7, bitLength: 1 },
          { name: 'Analog Bearer Capable (A)', value: analogCap ? 1 : 0, displayValue: `${analogCap ? 1 : 0}`, offset: off + 3, length: 1, bitOffset: 6, bitLength: 1 },
        ],
      });
    }
  } else if (type === 5 && avp.remaining >= 8) {
    const off = at();
    const tie = avp.readBytes(8);
    children.push({ name: 'Tie Breaker', value: bytesToHex(tie), displayValue: bytesToHex(tie), offset: off, length: actual(off) });
  } else if (type === 6 && avp.remaining >= 2) {
    const off = at();
    const fw = avp.readUint16();
    children.push({ name: 'Firmware Revision', value: fw, displayValue: `${fw}`, offset: off, length: actual(off) });
  } else if (type === 7 || type === 8) {
    const off = at();
    const str = bytesToString(avp.readRemaining());
    children.push({ name: type === 7 ? 'Host Name' : 'Vendor Name', value: str, displayValue: str, offset: off, length: actual(off) });
  } else if (type === 9 || type === 14) { // Assigned Tunnel / Session ID (16-bit in v2)
    if (avp.remaining >= 2) {
      const off = at();
      const id = avp.readUint16();
      children.push({ name: type === 9 ? 'Assigned Tunnel ID' : 'Assigned Session ID', value: id, displayValue: `${id} (${toHex(id, 4)})`, offset: off, length: actual(off) });
    }
  } else if (type === 10 && avp.remaining >= 2) {
    const off = at();
    const win = avp.readUint16();
    children.push({ name: 'Receive Window Size', value: win, displayValue: `${win}`, offset: off, length: actual(off) });
  } else if (type === 11 || type === 12) {
    const off = at();
    const data = avp.readRemaining();
    children.push({ name: 'Data', value: bytesToHex(data), displayValue: `${data.length} bytes`, offset: off, length: actual(off) });
  } else if (type === 13 && avp.remaining >= 16) {
    const off = at();
    const resp = avp.readBytes(16);
    children.push({ name: 'Challenge Response (MD5 digest, 16 bytes)', value: bytesToHex(resp), displayValue: bytesToHex(resp), offset: off, length: actual(off) });
  } else if (type === 15 && avp.remaining >= 4) {
    // FIX (RFC 2661 Section 5.4.5): Call Serial Number is a 32-bit unsigned integer.
    const off = at();
    const serial = avp.readUint32();
    children.push({ name: 'Call Serial Number', value: serial, displayValue: `${serial}`, offset: off, length: actual(off) });
  } else if (type === 18 && avp.remaining >= 1) {
    const off = at();
    const bt = avp.readUint8();
    children.push({ name: 'Bearer Type', value: bt, displayValue: L2TP_BEARER_TYPES[bt] ?? `${bt}`, offset: off, length: actual(off) });
  } else if (type === 19 && avp.remaining >= 1) {
    const off = at();
    const ft = avp.readUint8();
    children.push({ name: 'Framing Type', value: ft, displayValue: L2TP_FRAMING_TYPES[ft] ?? `${ft}`, offset: off, length: actual(off) });
  } else if (type === 21 || type === 22 || type === 23) {
    const off = at();
    const str = bytesToString(avp.readRemaining());
    children.push({ name: type === 21 ? 'Called Number' : type === 22 ? 'Calling Number' : 'Sub-Address', value: str, displayValue: str, offset: off, length: actual(off) });
  } else if (type === 16 || type === 17 || type === 24 || type === 38) {
    if (avp.remaining >= 4) {
      const off = at();
      const bps = avp.readUint32();
      const n = type === 16 ? 'Minimum BPS' : type === 17 ? 'Maximum BPS' : type === 24 ? 'Tx Connect Speed' : 'Rx Connect Speed';
      children.push({ name: n, value: bps, displayValue: `${bps} bps`, offset: off, length: actual(off) });
    }
  } else if (type === 29 && avp.remaining >= 1) {
    const off = at();
    const t = avp.readUint8();
    children.push({ name: 'Proxy Authen Type', value: t, displayValue: L2TP_AUTH_TYPES[t] ?? `${t}`, offset: off, length: actual(off) });
  } else if (avp.remaining > 0) {
    const off = at();
    const data = avp.readRemaining();
    children.push({ name: 'Value', value: bytesToHex(data), displayValue: `${data.length} bytes`, offset: off, length: actual(off) });
  }
  return {
    name: `AVP: ${name}`,
    value: type,
    displayValue: `${name} (Type ${type}${vendor !== 0 ? `, Vendor ${vendor}` : ''}, Length ${avp.length + 6})`,
    offset: avpStart,
    length: avp.length + 6,
    tags: mandatory ? ['Mandatory'] : undefined,
    isError: hidden ? true : undefined,
    children: children.length > 0 ? children : undefined,
  };
}

/** L2TPv3 over IP (IP Proto 115): control vs data message. */
/** L2TPv3 control message body after the flags word (RFC 3931 Section 3.2.1). */
function parseV3ControlBody(reader: PacketReader, startOffset: number, flagsWord: number): ParsedLayer | null {
  const hasLength = (flagsWord & 0x4000) !== 0;
  if (hasLength) {
    if (reader.remaining < 2) return null;
    reader.fieldUint16('Length', { displayValue: (v) => `${v} bytes`, description: '整个 L2TPv3 报文长度 (不含 IP 头)' });
  }
  if (reader.remaining < 4) return null;
  const ccid = reader.fieldUint32('Control Connection ID', { displayValue: (v) => `${v} (${toHex(v, 8)})`, description: '控制连接标识, 0 表示未建立' });
  let ns = 0;
  let nr = 0;
  // FIX (RFC 3931 Section 3.2.1): the S (Sequence) bit is 0x0800, not 0x1000.
  if ((flagsWord & 0x0800) !== 0) {
    if (reader.remaining < 4) return null;
    ns = reader.fieldUint16('Ns (Sent Sequence Number)', { displayValue: (v) => `${v}` });
    nr = reader.fieldUint16('Nr (Received Sequence Number)', { displayValue: (v) => `${v}` });
  }
  const avpArea = reader.createSubReader(reader.remaining);
  const avpFields: ParsedField[] = [];
  let guard = 0;
  while (avpArea.remaining >= 6 && guard++ < 64) {
    // FIX: capture the AVP start offset from the reader cursor, not from a
    // recomputed reader.length - remaining span.
    const avpStart = avpArea.absoluteOffset;
    const flags = avpArea.readUint16();
    const vendor = avpArea.readUint16();
    const type = avpArea.readUint16();
    const avpLen = flags & 0x03ff;
    if (avpLen < 6) break;
    const body = avpArea.createSubReader(avpLen - 6);
    avpFields.push(parseV2Avp(body, (flags & 0x8000) !== 0, (flags & 0x4000) !== 0, vendor, type, avpStart, flags));
  }
  if (avpArea.remaining > 0) avpArea.skip(avpArea.remaining);
  reader.skip(reader.remaining);
  const firstAvp = avpFields[0];
  const msgTypeField = firstAvp?.children?.find((c) => c.name === 'Message Type');
  const msgType = typeof msgTypeField?.value === 'number' ? msgTypeField.value : 0;
  const msgName = L2TP_CONTROL_MESSAGES[msgType] ?? 'Control Message';
  return {
    id: `layer_l2tpv3_${startOffset}`,
    protocol: 'L2TPv3 Control',
    layerCategory: 'Application',
    summary: `L2TPv3 Control (${msgName}), CCID ${ccid}, Ns ${ns}, Nr ${nr}, ${avpFields.length} AVP(s)`,
    headerLength: reader.absoluteOffset - startOffset,
    offset: startOffset,
    length: reader.absoluteOffset - startOffset,
    fields: [...reader.fields, { name: 'AVPs', value: avpFields.length, displayValue: `${avpFields.length} AVP(s)`, offset: startOffset, length: reader.absoluteOffset - startOffset, children: avpFields.length > 0 ? avpFields : undefined }],
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_l2tp-message_format',
    color: '#ec4899',
    truncated: reader.truncated ? true : undefined,
  };
}

function parseL2TPv3(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) return null;
  void context; // L2TPv3-over-IP dispatch already used ipProto

  const startOffset = reader.absoluteOffset;
  const sessionId = reader.readUint32();
  if (sessionId === 0) {
    // Control message: L2TPv3 Control Connection header (RFC 3931 Section 3.2.1).
    if (reader.remaining < 2) return null;
    const flagsWord = reader.fieldUint16('Flags / Version', {
      displayValue: (v) => `T=${(v & 0x8000) !== 0 ? 1 : 0}, L=${(v & 0x4000) !== 0 ? 1 : 0}, S=${(v & 0x0800) !== 0 ? 1 : 0}, Ver=${v & 0x000f}`,
      description: 'T=控制报文, L=含 Length 字段, S=含 Ns/Nr 序列号, Ver=3 (RFC 3931)',
    });
    return parseV3ControlBody(reader, startOffset, flagsWord);
  }
  // Data message: Session ID + (optional cookie / L2-specific sublayer) + payload.
  reader.customField('Session ID', sessionId, `${sessionId} (${toHex(sessionId, 8)})`, startOffset, 4, {
    description: 'L2TPv3 数据报文的 Session ID (非零)',
  });
  reader.customField('Cookie / L2-Specific Sublayer', 0, 'not present by default (session-dependent optional 0/4/8-byte cookie and L2-specific sublayer are not self-delimiting)', startOffset + 4, 0, {
    description: 'Cookie 与 L2-Specific Sublayer 是否存在由会话协商决定, 报文内无自描述标记',
  });
  const payload = reader.readRemaining();
  return {
    id: `layer_l2tpv3_data_${startOffset}`,
    protocol: 'L2TPv3 Data',
    layerCategory: 'Application',
    summary: `L2TPv3 Data, Session ID ${sessionId}${payload.length > 0 ? `, ${payload.length} bytes payload` : ''}`,
    headerLength: 4,
    offset: startOffset,
    length: 4 + payload.length,
    fields: reader.fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset: payload.length > 0 ? startOffset + 4 : undefined,
    nextProtocol: payload.length > 0 ? 'ethernet' : null,
    docKey: 'cd_feature_l2tp-message_format',
    color: '#ec4899',
    truncated: reader.truncated ? true : undefined,
  };
}

/** L2TPv2 over UDP 1701 (RFC 2661). */
function parseL2TPv2(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) return null;
  void context; // PPP chaining is version-based, not context-based

  const startOffset = reader.absoluteOffset;
  const flagsWord = reader.fieldUint16('Flags / Type / Version', {
    displayValue: (v) => `T=${(v & 0x8000) !== 0 ? 1 : 0}, L=${(v & 0x4000) !== 0 ? 1 : 0}, S=${(v & 0x0800) !== 0 ? 1 : 0}, O=${(v & 0x0200) !== 0 ? 1 : 0}, P=${(v & 0x0100) !== 0 ? 1 : 0}, Ver=${v & 0x000f}`,
  });
  const isControl = (flagsWord & 0x8000) !== 0;
  // FIX (RFC 2661 Section 3.1): the L (Length) bit is 0x4000, not 0x0400.
  const hasLength = (flagsWord & 0x4000) !== 0;
  const hasSeq = (flagsWord & 0x0800) !== 0;
  const hasOffset = (flagsWord & 0x0200) !== 0;
  if ((flagsWord & 0x000f) === 3) {
    // RFC 3931 Section 4.1: L2TPv3 shares UDP 1701 with L2TPv2; inspect Ver
    // first before acting on the deprecated L2TPv2 bit positions.
    if (isControl) {
      // Control messages over UDP use the RFC 3931 Section 3.2.1 header.
      return parseV3ControlBody(reader, startOffset, flagsWord);
    }
    // Data message over UDP (RFC 3931 Section 4.1.2.1): Reserved (2B) +
    // Session ID (4B) + optional cookie, then the tunneled Ethernet frame.
    // FIX: Reserved occupies bytes 2-3 and MUST be consumed before reading the
    // Session ID at bytes 4-7. Previously it was only reported as a custom
    // field, so the cursor stayed at +2, the Session ID read Reserved + the
    // high half of the real Session ID, and every payload offset shifted.
    const reservedOff = reader.absoluteOffset;
    const reserved = reader.readUint16();
    reader.customField('Reserved', reserved, `${toHex(reserved, 4)} (RFC 3931 Section 4.1.2.1)`, reservedOff, 2, {
      description: 'L2TPv3 over UDP 数据报文的保留字段',
    });
    if (reader.remaining < 4) return null;
    const v3SessionId = reader.readUint32();
    reader.customField('Session ID', v3SessionId, `${v3SessionId} (${toHex(v3SessionId, 8)})`, startOffset + 4, 4, {
      description: 'L2TPv3 over UDP 数据报文的 Session ID',
    });
    const payload = reader.readRemaining();
    return {
      id: `layer_l2tpv3_udp_${startOffset}`,
      protocol: 'L2TPv3 Data (over UDP)',
      layerCategory: 'Application',
      summary: `L2TPv3 Data (over UDP), Session ID ${v3SessionId}${payload.length > 0 ? `, ${payload.length} bytes payload` : ''}`,
      headerLength: 8,
      offset: startOffset,
      length: 8 + payload.length,
      fields: reader.fields,
      payload: payload.length > 0 ? payload : null,
      payloadOffset: payload.length > 0 ? startOffset + 8 : undefined,
      nextProtocol: payload.length > 0 ? 'ethernet' : null,
      docKey: 'cd_feature_l2tp-message_format',
      color: '#ec4899',
      truncated: reader.truncated ? true : undefined,
    };
  }
  if ((flagsWord & 0x000f) !== 2) {
    reader.customField('Version Warning', flagsWord & 0x000f, `Unknown L2TP version ${flagsWord & 0x000f} (expected 2)`, startOffset, 2, { tags: ['Warning'] });
    return null;
  }
  // Guard: the L bit adds a mandatory 2-byte length field that must be present.
  const headerLen = 2 + (hasLength ? 2 : 0) + 4 + (hasSeq ? 4 : 0) + (hasOffset ? 2 : 0);
  if (reader.remaining < headerLen - 2) {
    reader.customField('Truncated Header', reader.remaining, `L2TPv2 header declares ${headerLen - 2} more bytes, only ${reader.remaining} present`, startOffset, 2, {
      isError: true,
      tags: ['Warning'],
    });
    return null;
  }
  if (hasLength) {
    reader.fieldUint16('Length', { displayValue: (v) => `${v} bytes`, description: '整个 L2TP 报文长度' });
  }
  const tunnelId = reader.fieldUint16('Tunnel ID', { displayValue: (v) => `${v} (${toHex(v, 4)})` });
  const sessionId = reader.fieldUint16('Session ID', { displayValue: (v) => `${v} (${toHex(v, 4)})` });
  if (hasSeq) {
    reader.fieldUint16('Ns', { displayValue: (v) => `${v}` });
    reader.fieldUint16('Nr', { displayValue: (v) => `${v}` });
  }
  if (hasOffset) {
    const offsetSize = reader.fieldUint16('Offset Size', { displayValue: (v) => `${v} bytes` });
    reader.skip(offsetSize);
  }

  if (isControl) {
    // Control message: AVP chain.
    const avpArea = reader.createSubReader(reader.remaining);
    const avpFields: ParsedField[] = [];
    let guard = 0;
    while (avpArea.remaining >= 6 && guard++ < 64) {
      const avpStart = startOffset + (reader.length - avpArea.remaining);
      const flags = avpArea.readUint16();
      const vendor = avpArea.readUint16();
      const type = avpArea.readUint16();
      const avpLen = flags & 0x03ff;
      if (avpLen < 6) {
        avpFields.push({ name: 'Malformed AVP', value: avpLen, displayValue: `AVP length ${avpLen} < 6, stop parsing`, isError: true, tags: ['Warning'], offset: avpStart, length: 6 });
        break;
      }
      const body = avpArea.createSubReader(avpLen - 6);
      avpFields.push(parseV2Avp(body, (flags & 0x8000) !== 0, (flags & 0x4000) !== 0, vendor, type, avpStart, flags));
    }
    if (avpArea.remaining > 0) avpArea.skip(avpArea.remaining);
    reader.skip(reader.remaining);
    const firstAvp = avpFields[0];
    const msgTypeField = firstAvp?.children?.find((c) => c.name === 'Message Type');
    const msgType = typeof msgTypeField?.value === 'number' ? msgTypeField.value : 0;
    const msgName = L2TP_CONTROL_MESSAGES[msgType] ?? 'Control Message';
    return {
      id: `layer_l2tp_${startOffset}`,
      protocol: 'L2TP Control',
      layerCategory: 'Application',
      summary: `L2TPv2 ${msgName}, Tunnel ${tunnelId}, ${avpFields.length} AVP(s)`,
      headerLength: reader.absoluteOffset - startOffset,
      offset: startOffset,
      length: reader.absoluteOffset - startOffset,
      fields: [...reader.fields, { name: 'AVPs', value: avpFields.length, displayValue: `${avpFields.length} AVP(s)`, offset: startOffset, length: reader.absoluteOffset - startOffset, children: avpFields.length > 0 ? avpFields : undefined }],
      payload: null,
      nextProtocol: null,
      docKey: 'cd_feature_l2tp-message_format',
      color: '#ec4899',
      truncated: reader.truncated ? true : undefined,
    };
  }
  // Data message: payload is a PPP frame (L2TPv2 carries PPP).
  // Capture the header length BEFORE reading the remaining payload so
  // headerLength never includes the PPP payload bytes.
  const payloadOffset = reader.absoluteOffset;
  const headerLength = payloadOffset - startOffset;
  const payload = reader.readRemaining();
  const next: NextRef = payload.length > 0 ? 'ppp' : null;
  void next; // referenced below as nextProtocol: next
  return {
    id: `layer_l2tp_data_${startOffset}`,
    protocol: 'L2TP Data',
    layerCategory: 'Application',
    summary: `L2TPv2 Data, Tunnel ${tunnelId}, Session ${sessionId}, ${payload.length} bytes PPP payload`,
    headerLength,
    offset: startOffset,
    length: headerLength + payload.length,
    fields: reader.fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset: payload.length > 0 ? payloadOffset : undefined,
    nextProtocol: next,
    docKey: 'cd_feature_l2tp-message_format',
    color: '#ec4899',
    truncated: reader.truncated ? true : undefined,
  };
}

/**
 * L2TP entry point: splits L2TPv3-over-IP (IP Proto 115, no UDP header)
 * from L2TPv2-over-UDP (UDP 1701).
 */
export function parseL2TP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (context.ipProto === 115) return parseL2TPv3(reader, context);
  return parseL2TPv2(reader, context);
}

// Registration.
registry.register('l2tp', parseL2TP, ['l2tpv2', 'l2tpv3', 'layer 2 tunneling protocol']);
registry.registerUdpPort(1701, 'l2tp');
registry.registerIpProto(115, 'l2tp');
