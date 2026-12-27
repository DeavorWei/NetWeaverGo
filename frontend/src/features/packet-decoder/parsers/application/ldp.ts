// Packet Decoder - LDP (MPLS Label Distribution Protocol) parser (application/ldp.ts).
// Huawei《报文详细介绍》alignment: MPLS LDP 报文格式. TLV type codes fixed to
// RFC 5036 section 3.3 (the legacy map had almost every code wrong).

import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, toHex } from '../../engine/utils';

/** LDP message types (RFC 5036 section 3.1). */
const LDP_MESSAGE_TYPES: Record<number, string> = {
  0x0001: 'Notification',
  0x0100: 'Hello',
  0x0200: 'Initialization',
  0x0201: 'KeepAlive',
  0x0300: 'Address',
  0x0301: 'Address Withdraw',
  0x0400: 'Label Mapping',
  0x0401: 'Label Request',
  0x0402: 'Label Abort Request',
  0x0403: 'Label Withdraw',
  0x0404: 'Label Release',
};

/** Huawei docKey subtype per message type. */
const LDP_MESSAGE_DOCKEY: Record<number, string> = {
  0x0001: 'cd_feature_mpls_ldp_message_format_notification',
  0x0100: 'cd_feature_mpls_ldp_message_format_hello',
  0x0200: 'cd_feature_mpls_ldp_message_format_initial',
  0x0201: 'cd_feature_mpls_ldp_message_format_keepalive',
  0x0300: 'cd_feature_mpls_ldp_message_format_address',
  0x0301: 'cd_feature_mpls_ldp_message_format_address_withdraw',
  0x0400: 'cd_feature_mpls_ldp_message_format_label_mapping',
  0x0401: 'cd_feature_mpls_ldp_message_format_label_request',
  0x0402: 'cd_feature_mpls_ldp_message_format_label_abort_request',
  0x0403: 'cd_feature_mpls_ldp_message_format_label_withdraw',
  0x0404: 'cd_feature_mpls_ldp_message_format_label_release',
};

/**
 * LDP TLV type codes (RFC 5036 section 3.3).
 * Audit fix: FEC = 0x0100, Address List = 0x0101, Hop Count = 0x0103,
 * Path Vector = 0x0104, Generic Label = 0x0200, ATM Label = 0x0201,
 * Frame Relay Label = 0x0202, Status = 0x0300, Extended Status = 0x0301,
 * Returned PDU = 0x0302, Returned Message = 0x0303, Common Hello Params = 0x0400,
 * IPv4 Transport Address = 0x0401, Configuration Sequence Number = 0x0402,
 * IPv6 Transport Address = 0x0403, Common Session Parameters = 0x0500,
 * ATM Session = 0x0501, FR Session = 0x0502, FT Session = 0x0503,
 * Label Request Message ID = 0x0600.
 */
export const LDP_TLV_NAMES: Record<number, string> = {
  0x0100: 'FEC (Forwarding Equivalence Class) TLV',
  0x0101: 'Address List TLV',
  0x0103: 'Hop Count TLV',
  0x0104: 'Path Vector TLV',
  0x0200: 'Generic Label TLV',
  0x0201: 'ATM Label TLV',
  0x0202: 'Frame Relay Label TLV',
  0x0300: 'Status TLV',
  0x0301: 'Extended Status TLV',
  0x0302: 'Returned PDU TLV',
  0x0303: 'Returned Message TLV',
  0x0400: 'Common Hello Parameters TLV',
  0x0401: 'IPv4 Transport Address TLV',
  0x0402: 'Configuration Sequence Number TLV',
  0x0403: 'IPv6 Transport Address TLV',
  0x0500: 'Common Session Parameters TLV',
  0x0501: 'ATM Session Parameters TLV',
  0x0502: 'Frame Relay Session Parameters TLV',
  0x0503: 'FT Session TLV',
  0x0505: 'LDP Capability TLV',
  0x0600: 'Label Request Message ID TLV',
};

function addField(
  list: ParsedField[],
  name: string,
  value: unknown,
  displayValue: string,
  offset: number,
  length: number,
  children?: ParsedField[],
): ParsedField {
  const field: ParsedField = { name, value, displayValue, offset, length };
  if (children && children.length > 0) field.children = children;
  list.push(field);
  return field;
}

/** Decode one FEC TLV value (RFC 5036 section 3.4). */
function decodeFecTlv(vSub: PacketReader, children: ParsedField[]): string {
  const parts: string[] = [];
  while (vSub.remaining >= 1) {
    const fecStart = vSub.absoluteOffset;
    const fecType = vSub.readUint8();
    if (fecType === 0x01) {
      // Wildcard FEC element: exactly 1 byte (RFC 5036 section 3.4.1).
      parts.push('Wildcard FEC');
      addField(children, 'Wildcard FEC Element', 1, 'Type 0x01 (Wildcard, 1 byte)', fecStart, 1);
    } else if (fecType === 0x02 && vSub.remaining >= 3) {
      // Prefix FEC element: AF (2B) + PreLen (1B) + prefix.
      const afi = vSub.readUint16();
      const preLen = vSub.readUint8();
      const byteLen = Math.ceil(preLen / 8);
      if (vSub.remaining < byteLen) break;
      const bytes = vSub.readBytes(byteLen);
      const isV6 = afi === 2;
      const padded = isV6 ? new Uint8Array(16) : new Uint8Array(4);
      padded.set(bytes.subarray(0, padded.length));
      const prefix = `${isV6 ? bytesToIPv6(padded) : bytesToIPv4(padded)}/${preLen}`;
      parts.push(`Prefix: ${prefix}`);
      addField(children, 'Prefix FEC Element', prefix, `Type 0x02, AF: ${afi === 1 ? 'IPv4 (1)' : afi === 2 ? 'IPv6 (2)' : afi}, Prefix: ${prefix}`, fecStart, 4 + byteLen);
    } else if (fecType === 0x03 && vSub.remaining >= 2) {
      // Host Address FEC element: AF (2B) + address.
      const afi = vSub.readUint16();
      const addrLen = afi === 2 ? 16 : 4;
      if (vSub.remaining < addrLen) break;
      const bytes = vSub.readBytes(addrLen);
      const addr = afi === 2 ? bytesToIPv6(bytes) : bytesToIPv4(bytes);
      parts.push(`Host: ${addr}`);
      addField(children, 'Host Address FEC Element', addr, `Type 0x03, AF: ${afi === 1 ? 'IPv4 (1)' : afi === 2 ? 'IPv6 (2)' : afi}, Host: ${addr}`, fecStart, 3 + addrLen);
    } else if (fecType === 0x80 && vSub.remaining >= 13) {
      // PWid FEC element (RFC 4447): C/T bits + PW Type, PW Info Len, Group ID, PW ID.
      const off = vSub.absoluteOffset;
      const flagsWord = vSub.readUint16();
      const cBit = (flagsWord >>> 15) & 1;
      const tBit = (flagsWord >>> 14) & 1;
      const pwType = flagsWord & 0x3fff;
      const pwInfoLen = vSub.readUint8();
      const groupId = vSub.readUint32() >>> 0;
      const pwId = vSub.readUint32() >>> 0;
      const params = vSub.readBytes(vSub.remaining);
      parts.push(`PWid: PW ID ${pwId}, PW Type ${pwType}`);
      addField(children, 'PWid FEC Element', pwId, `Type 0x80, C-bit: ${cBit}, T-bit: ${tBit}, PW Type: ${pwType}, PW Info Len: ${pwInfoLen}, Group ID: ${groupId}, PW ID: ${pwId}${params.length > 0 ? `, Interface Params: ${bytesToHex(params)}` : ''}`, fecStart, vSub.absoluteOffset - fecStart, [
        { name: 'C-bit', value: cBit, displayValue: `${cBit}`, offset: off, length: 2, bitOffset: 0, bitLength: 1 },
        { name: 'T-bit', value: tBit, displayValue: `${tBit}`, offset: off, length: 2, bitOffset: 1, bitLength: 1 },
        { name: 'PW Type', value: pwType, displayValue: `${pwType} (5 = Ethernet, 11 = Ethernet VLAN)`, offset: off, length: 2, bitOffset: 2, bitLength: 14 },
        { name: 'PW Info Length', value: pwInfoLen, displayValue: `${pwInfoLen} bytes`, offset: off + 2, length: 1 },
        { name: 'Group ID', value: groupId, displayValue: toHex(groupId, 8), offset: off + 3, length: 4 },
        { name: 'PW ID', value: pwId, displayValue: toHex(pwId, 8), offset: off + 7, length: 4 },
      ]);
    } else if (fecType === 0x81) {
      // Generalized PWid FEC element: FAEC TLV + Interface Parameter TLVs.
      let count = 0;
      while (vSub.remaining >= 4) {
        const tOff = vSub.absoluteOffset;
        const tType = vSub.readUint16();
        const tLen = vSub.readUint16();
        const tSub = vSub.createSubReader(tLen);
        const raw = tSub.readBytes(tSub.remaining);
        addField(children, `Gen-PWid FEC Element TLV ${toHex(tType, 4)}`, bytesToHex(raw), `TLV ${toHex(tType, 4)}: ${bytesToHex(raw)}`, tOff, 4 + raw.length);
        count++;
      }
      parts.push(`Generalized PWid (${count} TLVs)`);
    } else {
      const raw = vSub.readBytes(vSub.remaining);
      parts.push(`FEC Type ${toHex(fecType, 2)}`);
      addField(children, `FEC Element ${toHex(fecType, 2)}`, bytesToHex(raw), `Type ${toHex(fecType, 2)}: ${bytesToHex(raw)}`, fecStart, 1 + raw.length);
      break;
    }
  }
  return parts.join(', ') || 'FEC Element';
}

/** Decode one LDP TLV value; returns a display string. */
function decodeLdpTlvValue(tlvType: number, vSub: PacketReader, children: ParsedField[]): string {
  switch (tlvType) {
    case 0x0100:
      return decodeFecTlv(vSub, children);
    case 0x0101: { // Address List TLV: AF + address loop.
      if (vSub.remaining < 2) break;
      const off = vSub.absoluteOffset;
      const af = vSub.readUint16();
      const addrLen = af === 2 ? 16 : 4;
      const ips: string[] = [];
      let idx = 0;
      while (vSub.remaining >= addrLen) {
        const aOff = vSub.absoluteOffset;
        const bytes = vSub.readBytes(addrLen);
        const addr = af === 2 ? bytesToIPv6(bytes) : bytesToIPv4(bytes);
        ips.push(addr);
        addField(children, `IP Address ${++idx}`, addr, addr, aOff, addrLen);
      }
      addField(children, 'Address Family', af, af === 1 ? 'IPv4 (1)' : af === 2 ? 'IPv6 (2)' : `${af}`, off, 2);
      return `AF: ${af === 1 ? 'IPv4' : af === 2 ? 'IPv6' : af}, Addresses: [${ips.join(', ')}]`;
    }
    case 0x0103: { // Hop Count TLV: 1B hops.
      if (vSub.remaining < 1) break;
      const off = vSub.absoluteOffset;
      const hops = vSub.readUint8();
      addField(children, 'Hop Count', hops, `${hops}`, off, 1);
      return `Hop Count: ${hops}`;
    }
    case 0x0104: { // Path Vector TLV: 4B LSR ID loop.
      const ids: string[] = [];
      let idx = 0;
      while (vSub.remaining >= 4) {
        const off = vSub.absoluteOffset;
        const id = bytesToIPv4(vSub.readBytes(4));
        ids.push(id);
        addField(children, `LSR ID ${++idx}`, id, id, off, 4);
      }
      return `Path Vector: [${ids.join(', ')}]`;
    }
    case 0x0200: { // Generic Label TLV: 20-bit label in 4 bytes.
      if (vSub.remaining < 4) break;
      const off = vSub.absoluteOffset;
      const raw = vSub.readUint32() >>> 0;
      const label = raw & 0x000fffff;
      addField(children, 'MPLS Label', label, `${label} (${toHex(label, 5)})`, off, 4);
      return `Label: ${label} (${toHex(label, 5)})`;
    }
    case 0x0201: { // ATM Label TLV.
      if (vSub.remaining < 2) break;
      const off = vSub.absoluteOffset;
      const control = vSub.readUint16();
      const vBits = (control >>> 14) & 3;
      const maxMerge = (control >>> 8) & 0x3f;
      const children2: ParsedField[] = [
        { name: 'V-bits (Control)', value: vBits, displayValue: `${vBits}`, offset: off, length: 2, bitOffset: 0, bitLength: 2 },
        { name: 'Max Merge Count', value: maxMerge, displayValue: `${maxMerge}`, offset: off, length: 2, bitOffset: 2, bitLength: 6 },
      ];
      const ranges: string[] = [];
      while (vSub.remaining >= 4) {
        const rOff = vSub.absoluteOffset;
        const vpi = vSub.readUint16();
        const vci = vSub.readUint16();
        ranges.push(`VPI ${vpi} / VCI ${vci}`);
        children2.push({ name: 'ATM Range', value: `${vpi}/${vci}`, displayValue: `VPI: ${vpi}, VCI: ${vci}`, offset: rOff, length: 4 });
      }
      return `ATM Label: V-bits ${vBits}, Max Merge ${maxMerge}${ranges.length > 0 ? `, ${ranges.join('; ')}` : ''}`;
    }
    case 0x0202: { // Frame Relay Label TLV.
      if (vSub.remaining < 2) break;
      const off = vSub.absoluteOffset;
      const control = vSub.readUint16();
      const lenBits = (control >>> 14) & 3;
      const children2: ParsedField[] = [
        { name: 'Len bits (Control)', value: lenBits, displayValue: `${lenBits}`, offset: off, length: 2, bitOffset: 0, bitLength: 2 },
      ];
      const ranges: string[] = [];
      while (vSub.remaining >= 4) {
        const rOff = vSub.absoluteOffset;
        const dlci1 = vSub.readUint16();
        const dlci2 = vSub.readUint16();
        ranges.push(`DL-Core ${toHex(dlci1, 4)}${toHex(dlci2, 4)}`);
        children2.push({ name: 'FR Range', value: toHex(dlci1, 4), displayValue: `DL-Core: ${toHex(dlci1, 4)}${toHex(dlci2, 4)}`, offset: rOff, length: 4 });
      }
      return `Frame Relay Label: Len bits ${lenBits}${ranges.length > 0 ? `, ${ranges.join('; ')}` : ''}`;
    }
    case 0x0300: { // Status TLV: E/F bits + Status Data + Message ID + Message Type.
      if (vSub.remaining < 10) break;
      const off = vSub.absoluteOffset;
      const statusRaw = vSub.readUint32() >>> 0;
      const eBit = (statusRaw >>> 31) & 1;
      const fBit = (statusRaw >>> 30) & 1;
      const statusData = statusRaw & 0x3fffffff;
      const msgId = vSub.readUint32() >>> 0;
      const msgType = vSub.readUint16();
      addField(children, 'Status Code (E/F + Data)', statusData, `${toHex(statusData, 8)} (E:${eBit}, F:${fBit})`, off, 4);
      addField(children, 'Referenced Message ID', msgId, toHex(msgId, 8), off + 4, 4);
      addField(children, 'Referenced Message Type', msgType, `${LDP_MESSAGE_TYPES[msgType] ?? toHex(msgType, 4)}`, off + 8, 2);
      return `Status: ${toHex(statusData, 8)} (${eBit === 1 ? 'Fatal Error' : 'Advisory'}), Ref Msg: ${toHex(msgId, 8)}`;
    }
    case 0x0400: { // Common Hello Parameters TLV: Hold Time + T/R flags.
      if (vSub.remaining < 3) break;
      const off = vSub.absoluteOffset;
      const holdTime = vSub.readUint16();
      const flags = vSub.readUint8();
      const tBit = (flags >>> 6) & 1;
      const rBit = (flags >>> 7) & 1;
      addField(children, 'Hold Time', holdTime, `${holdTime} s`, off, 2);
      addField(children, 'Targeted Hello (T)', tBit, tBit === 1 ? '1 (Targeted Hello)' : '0 (Link Hello)', off + 2, 1, undefined);
      addField(children, 'Request Targeted (R)', rBit, `${rBit}`, off + 2, 1, undefined);
      return `Hold Time: ${holdTime}s, T: ${tBit}, R: ${rBit}`;
    }
    case 0x0401: { // IPv4 Transport Address TLV.
      if (vSub.remaining < 4) break;
      const off = vSub.absoluteOffset;
      const ip = bytesToIPv4(vSub.readBytes(4));
      addField(children, 'Transport IPv4', ip, ip, off, 4);
      return ip;
    }
    case 0x0402: { // Configuration Sequence Number TLV.
      if (vSub.remaining < 4) break;
      const off = vSub.absoluteOffset;
      const seq = vSub.readUint32() >>> 0;
      addField(children, 'Configuration Sequence Number', seq, toHex(seq, 8), off, 4);
      return `Config Seq: ${toHex(seq, 8)}`;
    }
    case 0x0403: { // IPv6 Transport Address TLV.
      if (vSub.remaining < 16) break;
      const off = vSub.absoluteOffset;
      const ip = bytesToIPv6(vSub.readBytes(16));
      addField(children, 'Transport IPv6', ip, ip, off, 16);
      return ip;
    }
    case 0x0500: { // Common Session Parameters TLV (RFC 5036 section 3.5.7).
      if (vSub.remaining < 14) break;
      const off = vSub.absoluteOffset;
      const protoVer = vSub.readUint16();
      const kaTime = vSub.readUint16();
      const flags = vSub.readUint8();
      const aBit = (flags >>> 7) & 1;
      const dBit = (flags >>> 6) & 1;
      const pvLim = vSub.readUint8();
      const maxPdu = vSub.readUint16();
      const rxLsrId = bytesToIPv4(vSub.readBytes(4));
      const rxLabelSpace = vSub.readUint16();
      addField(children, 'Protocol Version', protoVer, `${protoVer}`, off, 2);
      addField(children, 'KeepAlive Time', kaTime, `${kaTime} s`, off + 2, 2);
      addField(children, 'A-bit (Label Advertisement)', aBit, aBit === 1 ? '1 (Downstream Unsolicited)' : '0 (Downstream on Demand)', off + 4, 1, undefined);
      addField(children, 'D-bit (Loop Detection)', dBit, `${dBit}`, off + 4, 1, undefined);
      addField(children, 'Path Vector Limit', pvLim, `${pvLim}`, off + 5, 1);
      addField(children, 'Max PDU Length', maxPdu, `${maxPdu} bytes`, off + 6, 2);
      addField(children, 'Receiver LDP Identifier', `${rxLsrId}:${rxLabelSpace}`, `${rxLsrId}:${rxLabelSpace}`, off + 8, 6);
      return `KeepAlive: ${kaTime}s, Max PDU: ${maxPdu}, Receiver LDP ID: ${rxLsrId}:${rxLabelSpace}`;
    }
    case 0x0503: { // FT Session TLV: Flags + Reconnect Timeout.
      if (vSub.remaining < 4) break;
      const off = vSub.absoluteOffset;
      const flags = vSub.readUint8();
      const recon = ((vSub.readUint8() << 16) | (vSub.readUint8() << 8) | vSub.readUint8()) >>> 0;
      addField(children, 'Flags', flags, `${toHex(flags, 2)} (S:${(flags >>> 7) & 1}, C:${(flags >>> 6) & 1}, R:${(flags >>> 5) & 1})`, off, 1);
      addField(children, 'Reconnect Timeout', recon, `${recon} ms`, off + 1, 3);
      return `FT Session: Flags ${toHex(flags, 2)}, Reconnect: ${recon} ms`;
    }
    case 0x0600: { // Label Request Message ID TLV.
      if (vSub.remaining < 4) break;
      const off = vSub.absoluteOffset;
      const msgId = vSub.readUint32() >>> 0;
      addField(children, 'Label Request Message ID', msgId, toHex(msgId, 8), off, 4);
      return `Label Request Msg ID: ${toHex(msgId, 8)}`;
    }
    default:
      break;
  }
  const raw = vSub.readBytes(vSub.remaining);
  if (raw.length > 0) {
    addField(children, 'Value', bytesToHex(raw), bytesToHex(raw), vSub.baseOffset, raw.length);
  }
  return raw.length > 0 ? bytesToHex(raw) : '(empty)';
}

/**
 * LDP (TCP 646 session / UDP 646 discovery).
 * PDU bounded by createSubReader(pduLength), each message by
 * createSubReader(msgLength) and each TLV by createSubReader(tlvLen).
 */
export function parseLDP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 10) return null;
  const startOffset = reader.absoluteOffset;

  const verOff = reader.absoluteOffset;
  const version = reader.readUint16();
  const pduLenOff = reader.absoluteOffset;
  const pduLength = reader.readUint16();
  const pduSub = reader.createSubReader(pduLength); // LDP Identifier + all messages

  const idOff = pduSub.absoluteOffset;
  const lsrId = bytesToIPv4(pduSub.readBytes(4));
  const labelSpace = pduSub.readUint16();
  const ldpIdStr = `${lsrId}:${labelSpace}`;

  const fields: ParsedField[] = [];
  addField(fields, 'Version', version, `LDP Version ${version}`, verOff, 2);
  addField(fields, 'PDU Length', pduLength, `${pduLength} bytes`, pduLenOff, 2);
  addField(fields, 'LDP Identifier', ldpIdStr, `${ldpIdStr} (LSR ID: ${lsrId}, Label Space: ${labelSpace})`, idOff, 6, [
    { name: 'LSR ID', value: lsrId, displayValue: lsrId, offset: idOff, length: 4 },
    { name: 'Label Space ID', value: labelSpace, displayValue: `${labelSpace}`, offset: idOff + 4, length: 2 },
  ]);

  const messageChildren: ParsedField[] = [];
  const summaries: string[] = [];
  let firstMsgType = -1;

  while (pduSub.remaining >= 8) {
    const msgStart = pduSub.absoluteOffset;
    const msgTypeRaw = pduSub.readUint16();
    const uBit = (msgTypeRaw >>> 15) & 1;
    const msgType = msgTypeRaw & 0x7fff;
    const msgLength = pduSub.readUint16();
    const mSub = pduSub.createSubReader(msgLength); // Message ID + TLVs
    const msgId = mSub.readUint32() >>> 0;
    const msgTypeName = LDP_MESSAGE_TYPES[msgType] ?? `Message ${toHex(msgType, 4)}`;
    const msgFields: ParsedField[] = [];
    msgFields.push({
      name: 'Unknown Bit (U)',
      value: uBit,
      displayValue: uBit === 1 ? '1 (Ignore unknown message)' : '0 (Notify unknown message)',
      offset: msgStart,
      length: 2,
      bitOffset: 0,
      bitLength: 1,
    });
    msgFields.push({
      name: 'Message Type',
      value: msgType,
      displayValue: `${msgTypeName} (${toHex(msgType, 4)})`,
      offset: msgStart,
      length: 2,
      bitOffset: 1,
      bitLength: 15,
    });
    msgFields.push({
      name: 'Message Length',
      value: msgLength,
      displayValue: `${msgLength} bytes`,
      offset: msgStart + 2,
      length: 2,
    });
    msgFields.push({
      name: 'Message ID',
      value: msgId,
      displayValue: toHex(msgId, 8),
      offset: mSub.baseOffset,
      length: 4,
    });

    while (mSub.remaining >= 4) {
      const tlvStart = mSub.absoluteOffset;
      const tlvTypeRaw = mSub.readUint16();
      const tlvUBit = (tlvTypeRaw >>> 15) & 1;
      const tlvFBit = (tlvTypeRaw >>> 14) & 1;
      const tlvType = tlvTypeRaw & 0x3fff;
      const tlvLen = mSub.readUint16();
      const vSub = mSub.createSubReader(tlvLen);
      const tlvName = LDP_TLV_NAMES[tlvType] ?? `TLV (${toHex(tlvType, 4)})`;
      const tlvChildren: ParsedField[] = [
        { name: 'U-bit', value: tlvUBit, displayValue: `${tlvUBit}`, offset: tlvStart, length: 2, bitOffset: 0, bitLength: 1 },
        { name: 'F-bit', value: tlvFBit, displayValue: tlvFBit === 1 ? '1 (Forward unknown)' : '0 (Do not forward)', offset: tlvStart, length: 2, bitOffset: 1, bitLength: 1 },
        { name: 'TLV Type', value: tlvType, displayValue: `${tlvName} (${toHex(tlvType, 4)})`, offset: tlvStart, length: 2, bitOffset: 2, bitLength: 14 },
        { name: 'Length', value: tlvLen, displayValue: `${tlvLen} bytes`, offset: tlvStart + 2, length: 2 },
      ];
      const tlvDisplay = decodeLdpTlvValue(tlvType, vSub, tlvChildren);
      messageChildren.push({
        name: `TLV: ${tlvName}`,
        value: tlvDisplay,
        displayValue: `${tlvName}: ${tlvDisplay}`,
        offset: tlvStart,
        length: 4 + vSub.length,
        children: tlvChildren,
      });
    }

    const thisTlvs = messageChildren.splice(0, messageChildren.length);
    const messageField: ParsedField = {
      name: `LDP Message: ${msgTypeName}`,
      value: `ID: ${toHex(msgId, 8)}`,
      displayValue: `${msgTypeName} (Msg ID: ${toHex(msgId, 8)})`,
      offset: msgStart,
      length: 4 + mSub.length,
    };
    messageField.children = msgFields.concat(thisTlvs);
    fields.push(messageField);
    summaries.push(msgTypeName);
    if (firstMsgType < 0) firstMsgType = msgType;
  }

  const totalLen = reader.absoluteOffset - startOffset;
  const docKey = LDP_MESSAGE_DOCKEY[firstMsgType] ?? 'cd_feature_mpls_ldp_message_format_general';
  context.metadata['ldp'] = { ldpId: ldpIdStr, messages: summaries.length };
  return {
    id: `ldp_${startOffset}`,
    protocol: 'LDP',
    layerCategory: 'Routing',
    summary: `Label Distribution Protocol, LSR ID: ${ldpIdStr}, Messages: [${summaries.join(', ')}]`,
    headerLength: totalLen,
    offset: startOffset,
    length: totalLen,
    fields,
    payload: null,
    nextProtocol: null as ProtocolRef | null,
    docKey,
    color: '#84cc16',
  };
}

// Register LDP (TCP 646 session, UDP 646 discovery).
registry.register('LDP', parseLDP, ['mpls-ldp', 'label distribution protocol']);
registry.registerTcpPort(646, 'LDP');
registry.registerUdpPort(646, 'LDP');
