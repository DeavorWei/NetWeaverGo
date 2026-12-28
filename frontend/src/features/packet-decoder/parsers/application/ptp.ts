// frontend/src/features/packet-decoder/parsers/application/ptp.ts
// IEEE 1588v2 (PTPv2) - Huawei eDeskPro doc keys cd_feature_1588v2_format-*.
//
// Header is exactly 34 bytes; the whole message body is bounded via
// createSubReader(messageLength - 34) so Ethernet 0x00 padding can never
// be parsed as fake TLV (0x0000) entries.
import type { ParsedField, ParsedLayer } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToPtpTime, toHex } from '../../engine/utils';

const PTP_MESSAGE_TYPES: Record<number, string> = {
  0x0: 'Sync',
  0x1: 'Delay_Req',
  0x2: 'Pdelay_Req',
  0x3: 'Pdelay_Resp',
  0x4: 'Reserved (0x4)',
  0x5: 'Reserved (0x5)',
  0x6: 'Reserved (0x6)',
  0x7: 'Reserved (0x7)',
  0x8: 'Follow_Up',
  0x9: 'Delay_Resp',
  0xa: 'Pdelay_Resp_Follow_Up',
  0xb: 'Announce',
  0xc: 'Signaling',
  0xd: 'Management',
};

/** Exact subtype docKeys per IEEE 1588v2 message type. */
const PTP_DOC_KEYS: Record<number, string> = {
  0x0: 'cd_feature_1588v2_format-sync',
  // The Huawei docs bundle Sync and Delay_Req into one document
  // (cd_feature_1588v2_format-sync = "PTP Sync消息和Delay_Req消息"),
  // so Delay_Req maps to the same doc as legacy docMatcher did.
  0x1: 'cd_feature_1588v2_format-sync',
  0x2: 'cd_feature_1588v2_format-Pdelay_Req',
  0x3: 'cd_feature_1588v2_format-Pdelay_Resp',
  0x8: 'cd_feature_1588v2_format-Follow_Up',
  0x9: 'cd_feature_1588v2_format-Delay_Resp',
  0xa: 'cd_feature_1588v2_format-Pdelay_Resp_Follow_Up',
  0xb: 'cd_feature_1588v2_format-announce',
  0xc: 'cd_feature_1588v2_format-Signaling',
  0xd: 'cd_feature_1588v2_format-Management',
};

const PTP_TLV_NAMES: Record<number, string> = {
  0x0001: 'Management',
  0x0002: 'Management Error Status',
  0x0003: 'Organization Extension',
  0x0004: 'Unicast Negotiation (REQUEST_UNICAST_TRANSMISSION)',
  0x0005: 'Unicast Negotiation (GRANT_UNICAST_TRANSMISSION)',
  0x0006: 'Unicast Negotiation (CANCEL_UNICAST_TRANSMISSION)',
  0x0007: 'Unicast Negotiation (ACKNOWLEDGE_CANCEL_UNICAST_TRANSMISSION)',
  0x0008: 'Path Trace',
};

const TIME_SOURCES: Record<number, string> = {
  0x10: 'ATOMIC_CLOCK',
  0x20: 'GPS',
  0x30: 'TERRESTRIAL_RADIO',
  0x40: 'PTP',
  0x50: 'NTP',
  0x60: 'HAND_SET',
  0x90: 'INTERNAL_OSCILLATOR',
  0xa0: 'OTHER',
};

const MANAGEMENT_ACTIONS: Record<number, string> = {
  0x0: 'GET',
  0x1: 'SET',
  0x2: 'RESPONSE',
  0x3: 'COMMAND',
  0x4: 'ACKNOWLEDGE',
};

const MANAGEMENT_ERROR_IDS: Record<number, string> = {
  0x0000: 'RESPONSE_TOO_BIG',
  0x0001: 'NO_SUCH_ID',
  0x0002: 'WRONG_LENGTH',
  0x0003: 'WRONG_VALUE',
  0x0004: 'NOT_SETABLE',
  0x0005: 'NOT_SUPPORTED',
  0x0006: 'GENERAL_ERROR',
};

/**
 * IEEE 1588v2 message flag bits, standard MSB-0 numbering.
 * For each flag, `octet` is 0 / 1 inside the 2-byte flagField, `bit` is the
 * MSB-0 bit index inside that octet and `mask` is the corresponding bit
 * value in the raw 16-bit big-endian flags field.
 */
interface PtpFlagDef {
  name: string;
  octet: 0 | 1;
  bit: number;
  mask: number;
  set: string;
  clear: string;
}

const PTP_FLAGS: PtpFlagDef[] = [
  { name: 'Security / Reserved', octet: 0, bit: 0, mask: 0x8000, set: 'Set (1)', clear: 'Not set (0)' },
  { name: 'Alternate Master Flag', octet: 0, bit: 7, mask: 0x0100, set: 'Set (1)', clear: 'Not set (0)' },
  { name: 'Two Step Flag', octet: 0, bit: 6, mask: 0x0200, set: 'Two-step mode (1)', clear: 'One-step mode (0)' },
  { name: 'Unicast Flag', octet: 0, bit: 5, mask: 0x0400, set: 'Unicast (1)', clear: 'Multicast (0)' },
  { name: 'PTP Profile Specific 1', octet: 0, bit: 2, mask: 0x2000, set: 'Set (1)', clear: 'Not set (0)' },
  { name: 'PTP Profile Specific 2', octet: 0, bit: 1, mask: 0x4000, set: 'Set (1)', clear: 'Not set (0)' },
  { name: 'Leap 61', octet: 1, bit: 7, mask: 0x0001, set: 'Last minute has 61s (1)', clear: 'Not set (0)' },
  { name: 'Leap 59', octet: 1, bit: 6, mask: 0x0002, set: 'Last minute has 59s (1)', clear: 'Not set (0)' },
  { name: 'Current UTC Offset Valid', octet: 1, bit: 5, mask: 0x0004, set: 'Valid (1)', clear: 'Invalid (0)' },
  { name: 'PTP Timescale', octet: 1, bit: 4, mask: 0x0008, set: 'PTP timescale (1)', clear: 'ARB timescale (0)' },
  { name: 'Time Traceable', octet: 1, bit: 3, mask: 0x0010, set: 'Traceable (1)', clear: 'Not traceable (0)' },
  { name: 'Frequency Traceable', octet: 1, bit: 2, mask: 0x0020, set: 'Traceable (1)', clear: 'Not traceable (0)' },
];

/** Format an 8-byte PTP clock identity as xx:xx:xx:xx:xx:xx:xx:xx (no EUI-64 ff:fe injection). */
function formatClockIdentity(bytes: Uint8Array): string {
  if (!bytes || bytes.length < 8) return bytesToHex(bytes);
  const pairs: string[] = [];
  for (let i = 0; i < 8; i++) {
    pairs.push(((bytes[i] ?? 0) & 0xff).toString(16).padStart(2, '0'));
  }
  return pairs.join(':');
}

/** Read one 10-byte PTP timestamp (48-bit seconds + 32-bit nanoseconds). */
function readPtpTimestampField(sub: PacketReader, name: string): ParsedField | null {
  if (sub.remaining < 10) return null;
  const off = sub.absoluteOffset;
  const ts = sub.readBytes(10);
  const display = bytesToPtpTime(ts);
  const nanos =
    ((((ts[6] ?? 0) & 0xff) << 24) | (((ts[7] ?? 0) & 0xff) << 16) | (((ts[8] ?? 0) & 0xff) << 8) | ((ts[9] ?? 0) & 0xff)) >>> 0;
  return {
    name,
    value: display,
    displayValue: display,
    offset: off,
    length: 10,
    children: [
      { name: 'Seconds (48-bit)', value: bytesToHex(ts.subarray(0, 6)), displayValue: bytesToHex(ts.subarray(0, 6)), offset: off, length: 6 },
      { name: 'Nanoseconds', value: nanos, displayValue: `${nanos} ns`, offset: off + 6, length: 4 },
    ],
  };
}

/** Read one 10-byte PTP port identity (clock identity + port number). */
function readPortIdentityField(sub: PacketReader, name: string): ParsedField | null {
  if (sub.remaining < 10) return null;
  const off = sub.absoluteOffset;
  const cid = sub.readBytes(8);
  const port = sub.readUint16();
  const cidStr = formatClockIdentity(cid);
  return {
    name,
    value: `${cidStr} / port ${port}`,
    displayValue: `${cidStr}, Port: ${port}`,
    offset: off,
    length: 10,
    children: [
      { name: 'Clock Identity', value: cidStr, displayValue: cidStr, offset: off, length: 8 },
      { name: 'Port Number', value: port, displayValue: `${port}`, offset: off + 8, length: 2 },
    ],
  };
}

/**
 * Parse the whole bounded message body (after the 34-byte header) for the
 * given PTP message type, then any trailing PTP TLVs inside the same bound.
 */
function parsePtpBody(sub: PacketReader, messageType: number, fields: ParsedField[]): void {
  switch (messageType) {
    case 0x0: // Sync
    case 0x1: // Delay_Req
    case 0x8: { // Follow_Up
      const ts = readPtpTimestampField(sub, 'Origin Timestamp');
      if (ts) fields.push(ts);
      break;
    }
    case 0x2: { // Pdelay_Req
      const ts = readPtpTimestampField(sub, 'Origin Timestamp');
      if (ts) fields.push(ts);
      if (sub.remaining >= 10) {
        const off = sub.absoluteOffset;
        const res = sub.readBytes(10);
        fields.push({
          name: 'Reserved',
          value: bytesToHex(res),
          displayValue: bytesToHex(res),
          offset: off,
          length: 10,
        });
      }
      break;
    }
    case 0x3: { // Pdelay_Resp
      const ts = readPtpTimestampField(sub, 'Request Receipt Timestamp');
      if (ts) fields.push(ts);
      const reqPort = readPortIdentityField(sub, 'Requesting Port Identity');
      if (reqPort) fields.push(reqPort);
      break;
    }
    case 0x9: { // Delay_Resp
      const ts = readPtpTimestampField(sub, 'Receive Timestamp');
      if (ts) fields.push(ts);
      const reqPort = readPortIdentityField(sub, 'Requesting Port Identity');
      if (reqPort) fields.push(reqPort);
      break;
    }
    case 0xa: { // Pdelay_Resp_Follow_Up
      const ts = readPtpTimestampField(sub, 'Response Origin Timestamp');
      if (ts) fields.push(ts);
      const reqPort = readPortIdentityField(sub, 'Requesting Port Identity');
      if (reqPort) fields.push(reqPort);
      break;
    }
    case 0xb: { // Announce
      const ts = readPtpTimestampField(sub, 'Origin Timestamp');
      if (ts) fields.push(ts);
      if (sub.remaining >= 2) {
        const off = sub.absoluteOffset;
        const utcOff = sub.readInt16();
        fields.push({
          name: 'Current UTC Offset',
          value: utcOff,
          displayValue: `${utcOff} s`,
          offset: off,
          length: 2,
        });
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const res = sub.readUint8();
        fields.push({
          name: 'Reserved',
          value: res,
          displayValue: toHex(res, 2),
          offset: off,
          length: 1,
        });
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const p1 = sub.readUint8();
        fields.push({
          name: 'Grandmaster Priority 1',
          value: p1,
          displayValue: `${p1}`,
          offset: off,
          length: 1,
        });
      }
      if (sub.remaining >= 4) {
        const off = sub.absoluteOffset;
        const cClass = sub.readUint8();
        const cAcc = sub.readUint8();
        const cVar = sub.readUint16();
        fields.push({
          name: 'Grandmaster Clock Quality',
          value: `class ${cClass}, accuracy ${toHex(cAcc, 2)}, variance ${cVar}`,
          displayValue: `Class: ${cClass}, Accuracy: ${toHex(cAcc, 2)}, Variance: ${cVar}`,
          offset: off,
          length: 4,
          children: [
            { name: 'Clock Class', value: cClass, displayValue: `${cClass}`, offset: off, length: 1 },
            { name: 'Clock Accuracy', value: cAcc, displayValue: toHex(cAcc, 2), offset: off + 1, length: 1 },
            { name: 'Offset Scaled Log Variance', value: cVar, displayValue: `${cVar}`, offset: off + 2, length: 2 },
          ],
        });
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const p2 = sub.readUint8();
        fields.push({
          name: 'Grandmaster Priority 2',
          value: p2,
          displayValue: `${p2}`,
          offset: off,
          length: 1,
        });
      }
      if (sub.remaining >= 8) {
        const off = sub.absoluteOffset;
        const gmId = formatClockIdentity(sub.readBytes(8));
        fields.push({
          name: 'Grandmaster Identity',
          value: gmId,
          displayValue: gmId,
          offset: off,
          length: 8,
        });
      }
      if (sub.remaining >= 2) {
        const off = sub.absoluteOffset;
        const steps = sub.readUint16();
        fields.push({
          name: 'Steps Removed',
          value: steps,
          displayValue: `${steps}`,
          offset: off,
          length: 2,
        });
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const tSrc = sub.readUint8();
        const srcName = TIME_SOURCES[tSrc] || toHex(tSrc, 2);
        fields.push({
          name: 'Time Source',
          value: srcName,
          displayValue: `${srcName} (${tSrc})`,
          offset: off,
          length: 1,
        });
      }
      break;
    }
    case 0xc: { // Signaling
      const targetPort = readPortIdentityField(sub, 'Target Port Identity');
      if (targetPort) fields.push(targetPort);
      break;
    }
    case 0xd: { // Management
      const targetPort = readPortIdentityField(sub, 'Target Port Identity');
      if (targetPort) fields.push(targetPort);
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const sbh = sub.readUint8();
        fields.push({ name: 'Starting Boundary Hops', value: sbh, displayValue: `${sbh}`, offset: off, length: 1 });
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const bh = sub.readUint8();
        fields.push({ name: 'Boundary Hops', value: bh, displayValue: `${bh}`, offset: off, length: 1 });
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const actionByte = sub.readUint8();
        const reserved4 = (actionByte >> 4) & 0x0f;
        const action = actionByte & 0x0f;
        const actionName = MANAGEMENT_ACTIONS[action] || toHex(action, 2);
        fields.push({
          name: 'Reserved4',
          value: reserved4,
          displayValue: toHex(reserved4, 1),
          offset: off,
          length: 1,
          bitOffset: 0,
          bitLength: 4,
        });
        fields.push({
          name: 'Action Field',
          value: actionName,
          displayValue: `${actionName} (${action})`,
          offset: off,
          length: 1,
          bitOffset: 4,
          bitLength: 4,
        });
      }
      if (sub.remaining >= 1) {
        const off = sub.absoluteOffset;
        const res = sub.readUint8();
        fields.push({
          name: 'Reserved5',
          value: res,
          displayValue: toHex(res, 2),
          offset: off,
          length: 1,
        });
      }
      break;
    }
    default:
      break; // 0x4..0x7 reserved / unknown message types
  }
}

/** Decode one bounded PTP TLV value. */
function parsePtpTlvValue(val: PacketReader, tlvType: number): { display: string; children: ParsedField[] } {
  const children: ParsedField[] = [];
  let display = bytesToHex(val.readRemaining());
  if (tlvType === 0x0008) {
    // Path Trace: sequence of 8-byte clock identities.
    val.seek(0);
    const ids: string[] = [];
    let idx = 1;
    while (val.remaining >= 8) {
      const off = val.absoluteOffset;
      const id = formatClockIdentity(val.readBytes(8));
      ids.push(id);
      children.push({
        name: `Node ${idx}`,
        value: id,
        displayValue: id,
        offset: off,
        length: 8,
      });
      idx++;
    }
    display = `${idx - 1} node(s): ${ids.join(' > ')}`;
  } else if (tlvType === 0x0003) {
    // Organization Extension: 3B organization ID + 3B sub-type + vendor data.
    val.seek(0);
    if (val.remaining >= 6) {
      const off = val.absoluteOffset;
      const orgId = bytesToHex(val.readBytes(3));
      const subType = val.readUint24();
      const data = bytesToHex(val.readRemaining());
      display = `Org ${orgId}, Sub-Type ${toHex(subType, 6)}, ${data.length / 2}B data`;
      children.push(
        { name: 'Organization ID', value: orgId, displayValue: orgId, offset: off, length: 3 },
        { name: 'Organization Sub-Type', value: subType, displayValue: toHex(subType, 6), offset: off + 3, length: 3 },
        { name: 'Organization-Specific Data', value: data, displayValue: data, offset: off + 6, length: Math.max(0, data.length / 2) },
      );
    }
  } else if (tlvType === 0x0001) {
    // Management: managementId (2B) + dataField.
    val.seek(0);
    if (val.remaining >= 2) {
      const off = val.absoluteOffset;
      const mgmtId = val.readUint16();
      const data = bytesToHex(val.readRemaining());
      display = `ManagementId ${mgmtId}${data ? `, Data ${data}` : ''}`;
      children.push(
        { name: 'Management ID', value: mgmtId, displayValue: `${mgmtId} (${toHex(mgmtId, 4)})`, offset: off, length: 2 },
        { name: 'Management Data', value: data, displayValue: data, offset: off + 2, length: Math.max(0, data.length / 2) },
      );
    }
  } else if (tlvType === 0x0002) {
    // Management Error Status: managementErrorId (2B) + managementId (2B) + reserved (4B in the standard).
    val.seek(0);
    if (val.remaining >= 2) {
      const off = val.absoluteOffset;
      const errorId = val.readUint16();
      const errorName = MANAGEMENT_ERROR_IDS[errorId] || `Error ${errorId}`;
      children.push({
        name: 'Management Error ID',
        value: errorId,
        displayValue: `${errorName} (${toHex(errorId, 4)})`,
        offset: off,
        length: 2,
      });
      let mgmtDesc = '';
      if (val.remaining >= 2) {
        const mgmtId = val.readUint16();
        mgmtDesc = `, ManagementId ${mgmtId}`;
        children.push({
          name: 'Management ID',
          value: mgmtId,
          displayValue: `${mgmtId} (${toHex(mgmtId, 4)})`,
          offset: off + 2,
          length: 2,
        });
      }
      if (val.remaining > 0) {
        const resOff = val.absoluteOffset;
        const reserved = val.readRemaining();
        const reservedHex = bytesToHex(reserved);
        children.push({
          name: 'Reserved',
          value: reservedHex,
          displayValue: reservedHex,
          offset: resOff,
          length: reserved.length,
        });
      }
      display = `Management Error ${errorName} (${toHex(errorId, 4)})${mgmtDesc}`;
    }
  } else if (tlvType >= 0x0004 && tlvType <= 0x0007) {
    // Unicast Negotiation: message type of the negotiation PDU + parameters.
    val.seek(0);
    if (val.remaining >= 1) {
      const off = val.absoluteOffset;
      const negType = val.readUint8();
      const data = bytesToHex(val.readRemaining());
      display = `Negotiation Type ${toHex(negType, 2)}, ${data.length / 2}B parameters`;
      children.push(
        { name: 'Message Type', value: negType, displayValue: toHex(negType, 2), offset: off, length: 1 },
        { name: 'Parameters', value: data, displayValue: data, offset: off + 1, length: Math.max(0, data.length / 2) },
      );
    }
  }
  return { display, children };
}

/**
 * IEEE 1588v2 (PTP) parser.
 * Supports over EtherType 0x88F7 and UDP ports 319 / 320.
 */
export function parsePTP(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 34) {
    return null;
  }

  const startOffset = reader.absoluteOffset;

  // Byte 0: majorSdoId / transportSpecific (MSB-0 bits 0-3) + messageType (bits 4-7).
  const byte0Offset = reader.absoluteOffset;
  const byte0 = reader.readUint8();
  const majorSdoId = (byte0 >> 4) & 0x0f;
  const messageType = byte0 & 0x0f;
  const msgTypeName = PTP_MESSAGE_TYPES[messageType] || `Unknown (${toHex(messageType, 2)})`;
  reader.customField(
    'Transport Specific (Major SDO ID) & Message Type',
    byte0,
    `${msgTypeName} (${toHex(byte0, 2)})`,
    byte0Offset,
    1,
    {
      children: [
        { name: 'Major SDO ID / Transport Specific', value: majorSdoId, displayValue: `${majorSdoId}`, offset: byte0Offset, length: 1, bitOffset: 0, bitLength: 4 },
        { name: 'Message Type', value: messageType, displayValue: msgTypeName, offset: byte0Offset, length: 1, bitOffset: 4, bitLength: 4 },
      ],
    },
  );

  // Byte 1: minorVersionPTP + versionPTP.
  const byte1Offset = reader.absoluteOffset;
  const byte1 = reader.readUint8();
  const minorVersion = (byte1 >> 4) & 0x0f;
  const versionPtp = byte1 & 0x0f;
  reader.customField(
    'Version',
    versionPtp,
    `IEEE 1588 Version ${versionPtp}.${minorVersion}`,
    byte1Offset,
    1,
    {
      children: [
        { name: 'Minor Version', value: minorVersion, displayValue: `${minorVersion}`, offset: byte1Offset, length: 1, bitOffset: 0, bitLength: 4 },
        { name: 'PTP Version', value: versionPtp, displayValue: `${versionPtp}`, offset: byte1Offset, length: 1, bitOffset: 4, bitLength: 4 },
      ],
    },
  );

  const messageLength = reader.fieldUint16('Message Length', {
    displayValue: (v) => `${v} bytes`,
  });
  const domainNumber = reader.fieldUint8('Domain Number');
  reader.fieldUint8('Minor SDO ID / Reserved');

  // Bytes 6-7: Flags, fixed to the standard MSB-0 bit numbering.
  const flagsOffset = reader.absoluteOffset;
  const flags = reader.readUint16();
  const flagChildren: ParsedField[] = PTP_FLAGS.map((def) => {
    const set = (flags & def.mask) !== 0;
    return {
      name: def.name,
      value: set,
      displayValue: set ? def.set : def.clear,
      offset: flagsOffset + def.octet,
      length: 1,
      bitOffset: def.bit,
      bitLength: 1,
    };
  });
  reader.customField('Flags', flags, toHex(flags, 4), flagsOffset, 2, { children: flagChildren });

  // Bytes 8-15: Correction Field as SIGNED 64-bit scaled nanoseconds (ns << 16).
  const corrOffset = reader.absoluteOffset;
  const corrRaw = reader.readInt64();
  const corrNs = Number(corrRaw >> 16n);
  const corrSubNs = Number(corrRaw & 0xffffn) / 65536;
  reader.customField(
    'Correction Field',
    corrRaw.toString(),
    `${corrNs} ns + ${corrSubNs.toFixed(4)} sub-ns (${toHex(corrRaw, 16)})`,
    corrOffset,
    8,
    {
      description: 'Signed scaled nanoseconds (ns * 2^16), int64 twos complement',
      children: [
        { name: 'Nanoseconds (int)', value: corrNs, displayValue: `${corrNs} ns`, offset: corrOffset, length: 6 },
        { name: 'Fractional sub-nanoseconds', value: corrSubNs, displayValue: corrSubNs.toFixed(4), offset: corrOffset + 6, length: 2 },
      ],
    },
  );

  reader.fieldUint32('Message Type Specific / Reserved');

  // Bytes 20-27: Source Clock Identity - clean xx:xx:xx:xx:xx:xx:xx:xx.
  const clockIdOffset = reader.absoluteOffset;
  const clockIdStr = formatClockIdentity(reader.readBytes(8));
  reader.customField('Source Clock Identity', clockIdStr, clockIdStr, clockIdOffset, 8);

  const sourcePortId = reader.fieldUint16('Source Port ID');
  void sourcePortId;
  const sequenceId = reader.fieldUint16('Sequence ID');
  reader.fieldUint8('Control Field');
  const logIntOffset = reader.absoluteOffset;
  const logInterval = reader.readInt8();
  reader.customField('Log Message Interval', logInterval, `${logInterval} (${Math.pow(2, logInterval)} s)`, logIntOffset, 1);

  // Bound the ENTIRE message body so trailing Ethernet 0x00 padding is
  // never parsed as fake TLV (0x0000) entries.
  const bodyLength = Math.max(0, messageLength - 34);
  const body = reader.createSubReader(bodyLength);
  const fields = reader.fields;
  parsePtpBody(body, messageType, fields);

  // Trailing TLVs (inside the bounded body): 2B type + 2B lengthField.
  // IEEE 1588 / the Huawei docs define lengthField as the number of octets
  // in the TLV value only (it excludes the 4-byte TLV header).
  while (body.remaining >= 4) {
    const tlvStart = body.absoluteOffset;
    const tlvType = body.readUint16();
    const lengthField = body.readUint16();
    if (lengthField > body.remaining) break;
    const val = body.createSubReader(lengthField);
    const result = parsePtpTlvValue(val, tlvType);
    fields.push({
      name: `TLV: ${PTP_TLV_NAMES[tlvType] || toHex(tlvType, 4)}`,
      value: tlvType,
      displayValue: result.display,
      offset: tlvStart,
      length: 4 + lengthField,
      description: `PTP TLV (Type: ${toHex(tlvType, 4)}, LengthField: ${lengthField})`,
      children: result.children,
    });
  }

  const headerLength = 34;
  // The declared Message Length may exceed the bytes actually captured
  // (truncated capture): never report a layer longer than the buffer.
  const totalLength = headerLength + body.length;
  const docKey = PTP_DOC_KEYS[messageType] || 'cd_feature_1588v2_format-general';

  return {
    id: `ptp_${startOffset}`,
    protocol: 'PTP',
    layerCategory: 'Application',
    summary: `Precision Time Protocol (${msgTypeName}), Seq: ${sequenceId}, Domain: ${domainNumber}`,
    headerLength,
    offset: startOffset,
    length: totalLength,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey,
    color: '#0284c7',
  };
}

// Registration.
registry.register('ptp', parsePTP, ['1588', '1588v2', 'ptpv2', 'precision time protocol']);
registry.registerEtherType(0x88f7, 'ptp');
registry.registerUdpPort(319, 'ptp'); // PTP event messages
registry.registerUdpPort(320, 'ptp'); // PTP general messages
