// Packet Decoder - PIMv2 parser (network/pim.ts).
// Huawei《报文详细介绍》alignment: PIM 报文格式 - all 9 documented message
// types (Hello / Register / Register-Stop / Join-Prune / Bootstrap / Assert /
// Graft / Graft-Ack / Candidate-RP-Advertisement) per RFC 4601 + RFC 5059.

import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, calculateChecksum16, calculateIPv6PseudoChecksum, toHex } from '../../engine/utils';

export const PIM_TYPES: Record<number, string> = {
  0: 'Hello',
  1: 'Register',
  2: 'Register-Stop',
  3: 'Join/Prune',
  4: 'Bootstrap',
  5: 'Assert',
  6: 'Graft',
  7: 'Graft-Ack',
  8: 'Candidate-RP-Advertisement',
  9: 'State Refresh',
};

export const PIM_HELLO_OPTIONS: Record<number, string> = {
  1: 'Holdtime',
  2: 'LAN Prune Delay',
  19: 'DR Priority',
  20: 'Generation ID',
  21: 'State Refresh Capable',
  24: 'Address List',
};

const PIM_DOCKEY_BY_TYPE: Record<number, string> = {
  0: 'cd_feature_pim_message-hello',
  1: 'cd_feature_pim_message-register',
  2: 'cd_feature_pim_message-Register-Stop',
  3: 'cd_feature_pim_message-join_prume',
  4: 'cd_feature_pim_message-Bootstrap',
  5: 'cd_feature_pim_message-Assert',
  6: 'cd_feature_pim_message-Graft',
  7: 'cd_feature_pim_message-Graft',
  8: 'cd_feature_pim_message-C-RP',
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

/** Encoded-Group Address: AFI (1B) + Encoding (1B) + Flags (1B) + Mask Len (1B) + address (4/16 by AF). */
function readEncodedGroup(sub: PacketReader, list: ParsedField[], name: string): string {
  const off = sub.absoluteOffset;
  const children: ParsedField[] = [];
  const afOff = sub.absoluteOffset;
  const af = sub.readUint8();
  const afLen = sub.absoluteOffset - afOff;
  if (afLen > 0) children.push({ name: 'Address Family', value: af, displayValue: af === 1 ? 'IPv4 (1)' : af === 2 ? 'IPv6 (2)' : `${af}`, offset: afOff, length: afLen });
  const encOff = sub.absoluteOffset;
  const enc = sub.readUint8();
  const encLen = sub.absoluteOffset - encOff;
  if (encLen > 0) children.push({ name: 'Encoding Type', value: enc, displayValue: `${enc}`, offset: encOff, length: encLen });
  const flagsOff = sub.absoluteOffset;
  const flags = sub.readUint8();
  const flagsLen = sub.absoluteOffset - flagsOff;
  if (flagsLen > 0) children.push({ name: 'Flags', value: flags, displayValue: `${toHex(flags, 2)} (B:${(flags >>> 7) & 1}, Z:${flags & 1})`, offset: flagsOff, length: flagsLen });
  const maskOff = sub.absoluteOffset;
  const maskLen = sub.readUint8();
  const maskFieldLen = sub.absoluteOffset - maskOff;
  if (maskFieldLen > 0) children.push({ name: 'Mask Len', value: maskLen, displayValue: `${maskLen} bits`, offset: maskOff, length: maskFieldLen });
  const addrOff = sub.absoluteOffset;
  const addrBytes = sub.readBytes(af === 2 ? 16 : 4);
  const addr = af === 2 ? bytesToIPv6(addrBytes) : bytesToIPv4(addrBytes);
  if (addrBytes.length > 0) children.push({ name: 'Group Address', value: addr, displayValue: addr, offset: addrOff, length: addrBytes.length });
  addField(list, name, addr, `${addr}/${maskLen}`, off, sub.absoluteOffset - off, children);
  return addr;
}

/** Encoded-Source Address: AFI + Encoding + S/W/R flags + Mask Len + address (4/16 by AF). */
function readEncodedSource(sub: PacketReader, list: ParsedField[], name: string): string {
  const off = sub.absoluteOffset;
  const children: ParsedField[] = [];
  const afOff = sub.absoluteOffset;
  const af = sub.readUint8();
  const afLen = sub.absoluteOffset - afOff;
  if (afLen > 0) children.push({ name: 'Address Family', value: af, displayValue: af === 1 ? 'IPv4 (1)' : af === 2 ? 'IPv6 (2)' : `${af}`, offset: afOff, length: afLen });
  const encOff = sub.absoluteOffset;
  const enc = sub.readUint8();
  const encLen = sub.absoluteOffset - encOff;
  if (encLen > 0) children.push({ name: 'Encoding Type', value: enc, displayValue: `${enc}`, offset: encOff, length: encLen });
  const flagsOff = sub.absoluteOffset;
  const flags = sub.readUint8();
  const flagsLen = sub.absoluteOffset - flagsOff;
  if (flagsLen > 0) children.push({ name: 'Flags', value: flags, displayValue: `${toHex(flags, 2)} (S:${(flags >>> 2) & 1}, W:${(flags >>> 1) & 1}, R:${flags & 1})`, offset: flagsOff, length: flagsLen });
  const maskOff = sub.absoluteOffset;
  const maskLen = sub.readUint8();
  const maskFieldLen = sub.absoluteOffset - maskOff;
  if (maskFieldLen > 0) children.push({ name: 'Mask Len', value: maskLen, displayValue: `${maskLen} bits`, offset: maskOff, length: maskFieldLen });
  const addrOff = sub.absoluteOffset;
  const addrBytes = sub.readBytes(af === 2 ? 16 : 4);
  const addr = af === 2 ? bytesToIPv6(addrBytes) : bytesToIPv4(addrBytes);
  if (addrBytes.length > 0) children.push({ name: 'Source Address', value: addr, displayValue: addr, offset: addrOff, length: addrBytes.length });
  addField(list, name, addr, `${addr}/${maskLen}`, off, sub.absoluteOffset - off, children);
  return addr;
}

/** Encoded-Unicast Address: AFI (1B) + Encoding (1B) + address (4/16 by AF). */
function readEncodedUnicast(sub: PacketReader, list: ParsedField[], name: string): string {
  const off = sub.absoluteOffset;
  const children: ParsedField[] = [];
  const afOff = sub.absoluteOffset;
  const af = sub.readUint8();
  const afLen = sub.absoluteOffset - afOff;
  if (afLen > 0) children.push({ name: 'Address Family', value: af, displayValue: af === 1 ? 'IPv4 (1)' : af === 2 ? 'IPv6 (2)' : `${af}`, offset: afOff, length: afLen });
  const encOff = sub.absoluteOffset;
  const enc = sub.readUint8();
  const encLen = sub.absoluteOffset - encOff;
  if (encLen > 0) children.push({ name: 'Encoding Type', value: enc, displayValue: `${enc}`, offset: encOff, length: encLen });
  const addrOff = sub.absoluteOffset;
  const byteLen = af === 2 ? 16 : 4;
  const addrBytes = sub.readBytes(byteLen);
  const addr = af === 2 ? bytesToIPv6(addrBytes) : bytesToIPv4(addrBytes);
  if (addrBytes.length > 0) children.push({ name: 'Address', value: addr, displayValue: addr, offset: addrOff, length: addrBytes.length });
  addField(list, name, addr, addr, off, sub.absoluteOffset - off, children);
  return addr;
}

/** Hello options loop (RFC 4601 section 4.9.2). */
function parsePimHello(reader: PacketReader, list: ParsedField[]): void {
  let guard = 0;
  while (reader.remaining >= 4 && guard++ < 64) {
    const oStart = reader.absoluteOffset;
    const oType = reader.readUint16();
    const oLen = reader.readUint16();
    const oName = PIM_HELLO_OPTIONS[oType] ?? `Option ${oType}`;
    const oSub = reader.createSubReader(oLen);
    const optChildren: ParsedField[] = [
      { name: 'Option Type', value: oType, displayValue: `${oName} (${oType})`, offset: oStart, length: 2 },
      { name: 'Option Length', value: oLen, displayValue: `${oLen} bytes`, offset: oStart + 2, length: 2 },
    ];
    let display = bytesToHex(oSub.readBytes(oSub.remaining));
    oSub.seek(0);
    if (oType === 1 && oSub.remaining >= 2) {
      const off = oSub.absoluteOffset;
      const holdtime = oSub.readUint16();
      addField(optChildren, 'Holdtime', holdtime, `${holdtime} seconds`, off, 2);
      display = `Holdtime: ${holdtime} seconds`;
   } else if (oType === 2 && oSub.remaining >= 4) {
     const off = oSub.absoluteOffset;
      // RFC 4601 section 4.9.2: T-bit (MSB) + 15-bit Propagation Delay share one 16-bit word.
      const word = oSub.readUint16();
      const tBit = (word >>> 15) & 1;
      const propDelay = word & 0x7fff;
      const override = oSub.readUint16();
      addField(optChildren, 'T-bit', tBit, `${tBit}`, off, 2);
      addField(optChildren, 'Propagation Delay', propDelay, `${propDelay} ms`, off, 2);
      addField(optChildren, 'Override Interval', override, `${override} ms`, off + 2, 2);
      display = `LAN Prune Delay: T=${tBit}, Propagation ${propDelay} ms, Override ${override} ms`;
    } else if (oType === 19 && oSub.remaining >= 4) {
      const off = oSub.absoluteOffset;
      const dr = oSub.readUint32() >>> 0;
      addField(optChildren, 'DR Priority', dr, `${dr}`, off, 4);
      display = `DR Priority: ${dr}`;
    } else if (oType === 20 && oSub.remaining >= 4) {
      const off = oSub.absoluteOffset;
      const genId = oSub.readUint32() >>> 0;
      addField(optChildren, 'Generation ID', genId, toHex(genId, 8), off, 4);
      display = `Generation ID: ${toHex(genId, 8)}`;
    } else if (oType === 21 && oSub.remaining >= 4) {
      const off = oSub.absoluteOffset;
      const version = oSub.readUint8();
      const interval = oSub.readUint8();
      const reserved = oSub.readUint16();
      addField(optChildren, 'Version', version, `${version}`, off, 1);
      addField(optChildren, 'Interval', interval, `${interval} s`, off + 1, 1);
      addField(optChildren, 'Reserved', reserved, toHex(reserved, 4), off + 2, 2);
      display = `State Refresh: Version ${version}, Interval ${interval} s, Reserved ${toHex(reserved, 4)}`;
   } else if (oType === 24) {
     let idx = 0;
      // RFC 4601 section 4.9.2: Encoded-Unicast entries (af 1B + encoding 1B + 4/16B address), no length byte.
      while (oSub.remaining >= 2) {
        const off = oSub.absoluteOffset;
        const af = oSub.readUint8();
        oSub.readUint8(); // encoding type
        const addrLen = af === 2 ? 16 : 4;
        if (oSub.remaining < addrLen) break;
        const bytes = oSub.readBytes(addrLen);
        const addr = af === 2 ? bytesToIPv6(bytes) : bytesToIPv4(bytes);
        addField(optChildren, `Address[${idx}]`, addr, addr, off, 2 + addrLen);
        idx++;
      }
      display = `Address List: ${idx} address(es)`;
    }
    addField(list, `Hello Option: ${oName}`, display, display, oStart, 4 + oSub.length, optChildren);
  }
}

/** Join/Prune (3) / Graft (6) / Graft-Ack (7): full group + source loop. */
function parsePimJoinPrune(reader: PacketReader, list: ParsedField[]): { neighbor: string; groups: number } {
  if (reader.remaining < 6) return { neighbor: '', groups: 0 };
  const neighbor = readEncodedUnicast(reader, list, 'Upstream Neighbor');
  if (reader.remaining < 4) return { neighbor, groups: 0 };
  const rOff = reader.absoluteOffset;
  const reserved = reader.readUint8();
  const numGroups = reader.readUint8();
  const holdtime = reader.readUint16();
  addField(list, 'Reserved', reserved, toHex(reserved, 2), rOff, 1);
  addField(list, 'Number of Groups', numGroups, `${numGroups}`, rOff + 1, 1);
  addField(list, 'Holdtime', holdtime, `${holdtime} seconds`, rOff + 2, 2);
  // The group list consumes the rest of the message: bound it.
  const gSub = reader.createSubReader(reader.remaining);
  const groupFields: ParsedField[] = [];
  for (let g = 0; g < numGroups && gSub.remaining >= 6; g++) {
    const groupChildren: ParsedField[] = [];
    const groupStart = gSub.absoluteOffset;
    readEncodedGroup(gSub, groupChildren, 'Multicast Group Address');
    if (gSub.remaining < 4) break;
    const jOff = gSub.absoluteOffset;
    const joined = gSub.readUint16();
    const pruned = gSub.readUint16();
    addField(groupChildren, 'Number of Joined Sources', joined, `${joined}`, jOff, 2);
    addField(groupChildren, 'Number of Pruned Sources', pruned, `${pruned}`, jOff + 2, 2);
    for (let s = 0; s < joined && gSub.remaining >= 6; s++) {
      readEncodedSource(gSub, groupChildren, `Joined Source[${s}]`);
    }
    for (let s = 0; s < pruned && gSub.remaining >= 6; s++) {
      readEncodedSource(gSub, groupChildren, `Pruned Source[${s}]`);
    }
    groupFields.push({
      name: `Multicast Group Record[${g}]`,
      value: `Groups ${g + 1}/${numGroups}`,
      displayValue: `Group Record ${g + 1}: ${joined} joined, ${pruned} pruned`,
      offset: groupStart,
      length: gSub.absoluteOffset - groupStart,
      children: groupChildren,
    });
  }
  const firstGroup = groupFields[0];
  if (firstGroup) {
    addField(list, 'Multicast Group Records', `${groupFields.length} groups`, `${groupFields.length} groups`, firstGroup.offset, groupFields.reduce((acc, f) => acc + f.length, 0), groupFields);
  }
  return { neighbor, groups: numGroups };
}

/** Bootstrap (4): Fragment Tag, Hash Mask Len, BSR Priority, BSR Address, Group/RP entries. */
function parsePimBootstrap(reader: PacketReader, list: ParsedField[]): void {
  if (reader.remaining < 6) return;
  const fragOff = reader.absoluteOffset;
  const fragTag = reader.readUint16();
  const hashMaskLen = reader.readUint8();
  const bsrPriority = reader.readUint8();
  addField(list, 'Fragment Tag', fragTag, toHex(fragTag, 4), fragOff, 2);
  addField(list, 'Hash Mask Len', hashMaskLen, `${hashMaskLen} bits`, fragOff + 2, 1);
  addField(list, 'BSR Priority', bsrPriority, `${bsrPriority}`, fragOff + 3, 1);
  readEncodedUnicast(reader, list, 'BSR Address');
  let g = 0;
  while (reader.remaining >= 8) {
    const groupChildren: ParsedField[] = [];
    const gStart = reader.absoluteOffset;
    readEncodedGroup(reader, groupChildren, `Group Prefix[${g}]`);
    if (reader.remaining < 4) break;
    const rpOff = reader.absoluteOffset;
    const rpCount = reader.readUint8();
    const fragRpCount = reader.readUint8();
    const reserved = reader.readUint16();
    addField(groupChildren, 'RP Count', rpCount, `${rpCount}`, rpOff, 1);
    addField(groupChildren, 'Fragment RP Count', fragRpCount, `${fragRpCount}`, rpOff + 1, 1);
    addField(groupChildren, 'Reserved', reserved, toHex(reserved, 4), rpOff + 2, 2);
    for (let r = 0; r < rpCount; r++) {
      if (reader.remaining < 2) break;
      readEncodedUnicast(reader, groupChildren, `RP Address[${r}]`);
      if (reader.remaining >= 4) {
        const off = reader.absoluteOffset;
        const holdtime = reader.readUint16();
        const rpPriority = reader.readUint8();
        const rpReserved = reader.readUint8();
        addField(groupChildren, `RP Holdtime[${r}]`, holdtime, `${holdtime} seconds`, off, 2);
        addField(groupChildren, `RP Priority[${r}]`, rpPriority, `${rpPriority}`, off + 2, 1);
        addField(groupChildren, `RP Reserved[${r}]`, rpReserved, toHex(rpReserved, 2), off + 3, 1);
      }
    }
    addField(list, `BSM Group Entry[${g}]`, `Entry ${g + 1}`, `${rpCount} RP(s), Frag RP ${fragRpCount}`, gStart, reader.absoluteOffset - gStart, groupChildren);
    g++;
  }
}

/** Assert (5): Encoded-Group + Encoded-Unicast Source + R-bit + Metric Preference + Metric. */
function parsePimAssert(reader: PacketReader, list: ParsedField[]): void {
  if (reader.remaining < 8) return;
  const group = readEncodedGroup(reader, list, 'Multicast Group Address');
  if (reader.remaining < 2) return;
  const source = readEncodedUnicast(reader, list, 'Source Address');
  if (reader.remaining < 8) return;
  const mOff = reader.absoluteOffset;
  const prefWord = reader.readUint32() >>> 0;
  const rBit = (prefWord >>> 31) & 1;
  const metricPref = prefWord & 0x7fffffff;
  const metric = reader.readUint32() >>> 0;
  addField(list, 'R-bit', rBit, `${rBit}${rBit === 1 ? ' (RPT)' : ' (SPT)'}`, mOff, 4, [
    { name: 'R', value: rBit, displayValue: `${rBit}`, offset: mOff, length: 4, bitOffset: 0, bitLength: 1 },
  ]);
  addField(list, 'Metric Preference', metricPref, `${metricPref}`, mOff, 4);
  addField(list, 'Metric', metric, `${metric}`, mOff + 4, 4);
  addField(list, 'Assert Summary', `${group} <- ${source}`, `Group: ${group}, Source: ${source}, Preference: ${metricPref}, Metric: ${metric}`, mOff, 0);
}

/** Candidate-RP-Advertisement (8): Prefix-Count, Priority, Holdtime, RP Address, Group Prefixes. */
function parsePimCRP(reader: PacketReader, list: ParsedField[]): void {
  if (reader.remaining < 5) return;
  const cOff = reader.absoluteOffset;
  const prefixCount = reader.readUint8();
  const priority = reader.readUint8();
  const holdtime = reader.readUint16();
  addField(list, 'Prefix-Count', prefixCount, `${prefixCount}`, cOff, 1);
  addField(list, 'Priority', priority, `${priority}`, cOff + 1, 1);
  addField(list, 'Holdtime', holdtime, `${holdtime} seconds`, cOff + 2, 2);
  readEncodedUnicast(reader, list, 'RP Address');
  for (let i = 0; i < prefixCount && reader.remaining >= 4; i++) {
    readEncodedGroup(reader, list, `Group Prefix[${i}]`);
  }
}

/**
 * PIM (IP Proto 103). PIM checksum: RFC 1071 over the whole message for IPv4;
 * IPv6 adds the standard pseudo-header.
 */
export function parsePIM(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) return null;
  const peekVersion = (reader.peekUint8() >>> 4) & 0x0f;
  if (peekVersion !== 2) return null;
  const startOffset = reader.absoluteOffset;
  const verType = reader.readUint8();
  const version = (verType >>> 4) & 0x0f;
  const type = verType & 0x0f;
  const reserved = reader.readUint8();
  const ckOff = reader.absoluteOffset;
  const checksum = reader.readUint16();

  const fields: ParsedField[] = [];
  fields.push({
    name: 'Version & Type',
    value: verType,
    displayValue: `PIMv${version}, Type: ${PIM_TYPES[type] ?? type}`,
    offset: startOffset,
    length: 1,
    children: [
      { name: 'Version', value: version, displayValue: `PIMv${version}`, offset: startOffset, length: 1, bitOffset: 0, bitLength: 4 },
      { name: 'Type', value: type, displayValue: `${PIM_TYPES[type] ?? 'Unknown'} (${type})`, offset: startOffset, length: 1, bitOffset: 4, bitLength: 4 },
    ],
  });
  fields.push({ name: 'Reserved', value: reserved, displayValue: toHex(reserved, 2), offset: startOffset + 1, length: 1 });
  const ckField = addField(fields, 'Checksum', checksum, toHex(checksum, 4), ckOff, 2);

  let summary = `PIMv${version} ${PIM_TYPES[type] ?? `Type ${type}`}`;
  let nextProtocol: ProtocolRef | null = null;
  let payload: Uint8Array | null = null;
  let payloadOffset: number | undefined;

  switch (type) {
    case 0:
      parsePimHello(reader, fields);
      break;
    case 1: {
      // Register: Border / Null-Register flags + encapsulated multicast packet.
      if (reader.remaining >= 4) {
        const fOff = reader.absoluteOffset;
        const flagsWord = reader.readUint32() >>> 0;
        const bFlag = (flagsWord >>> 31) & 1;
        const nFlag = (flagsWord >>> 30) & 1;
        addField(fields, 'Register Flags', flagsWord, `${toHex(flagsWord, 8)} (Border:${bFlag}, Null-Register:${nFlag})`, fOff, 4, [
          { name: 'Border bit (B)', value: bFlag, displayValue: `${bFlag}`, offset: fOff, length: 4, bitOffset: 0, bitLength: 1 },
          { name: 'Null-Register bit (N)', value: nFlag, displayValue: `${nFlag}`, offset: fOff, length: 4, bitOffset: 1, bitLength: 1 },
          { name: 'Reserved2', value: flagsWord & 0x3fffffff, displayValue: `${flagsWord & 0x3fffffff} (30 bits)`, offset: fOff, length: 4, bitOffset: 2, bitLength: 30 },
        ]);
      }
      if (reader.remaining > 0) {
        payloadOffset = reader.absoluteOffset;
        payload = reader.readBytes(reader.remaining);
        const innerVer = payload.length > 0 ? ((payload[0] ?? 0) >>> 4) & 0x0f : 0;
        if (innerVer === 4) {
          nextProtocol = { ns: 'name', value: 'ipv4' };
          summary = 'PIM Register, encapsulated IPv4 packet';
        } else if (innerVer === 6) {
          nextProtocol = { ns: 'name', value: 'ipv6' };
          summary = 'PIM Register, encapsulated IPv6 packet';
        } else {
          summary = 'PIM Register, encapsulated packet';
        }
      }
      break;
    }
    case 2: {
      // Register-Stop: Encoded-Group + Encoded-Unicast Source.
      if (reader.remaining >= 6) {
        const group = readEncodedGroup(reader, fields, 'Multicast Group Address');
        const source = readEncodedUnicast(reader, fields, 'Encoded-Unicast Source Address');
        summary = `PIM Register-Stop: Group ${group}, Source ${source}`;
      }
      break;
    }
    case 3:
    case 6:
    case 7: {
      const r = parsePimJoinPrune(reader, fields);
      if (r.neighbor) {
        summary = `PIM ${PIM_TYPES[type]} to ${r.neighbor} (${r.groups} group${r.groups === 1 ? '' : 's'})`;
      }
      break;
    }
    case 4:
      parsePimBootstrap(reader, fields);
      break;
    case 5:
      parsePimAssert(reader, fields);
      break;
    case 8:
      parsePimCRP(reader, fields);
      break;
    default: {
      const raw = reader.readBytes(reader.remaining);
      if (raw.length > 0) addField(fields, 'Raw Message Data', bytesToHex(raw), bytesToHex(raw), reader.absoluteOffset - raw.length, raw.length);
      break;
    }
  }

  // Checksum verification (RFC 4601 §4.9: PIM Register checksum covers only the 8-byte Register header).
  let ckStatus: 'valid' | 'invalid' | 'unchecked' = 'unchecked';
  const end = Math.min(reader.buffer.length, reader.length);
  const ckEnd = type === 1 ? Math.min(8, end) : end;
  if (ckEnd >= 4) {
    if (context.ipVersion === 6 && context.srcIpBytes && context.dstIpBytes) {
      const zeroed = reader.buffer.slice(0, ckEnd);
      zeroed[2] = 0;
      zeroed[3] = 0;
      ckStatus = calculateIPv6PseudoChecksum(context.srcIpBytes, context.dstIpBytes, 103, zeroed) === checksum ? 'valid' : 'invalid';
    } else if (context.ipVersion !== 6) {
      const zeroed = reader.buffer.slice(0, ckEnd);
      zeroed[2] = 0;
      zeroed[3] = 0;
      ckStatus = calculateChecksum16(zeroed) === checksum ? 'valid' : 'invalid';
    }
  }
  ckField.checksumStatus = ckStatus;

  const headerLength = payload ? (payloadOffset ?? startOffset) - startOffset : reader.absoluteOffset - startOffset;
  const totalLen = headerLength + (payload ? payload.length : 0);
  context.metadata['pim'] = { version, type, checksumStatus: ckStatus };
  return {
    id: `layer_pim_${startOffset}`,
    protocol: 'PIM',
    layerCategory: 'Routing',
    summary,
    headerLength,
    offset: startOffset,
    length: totalLen,
    fields,
    payload,
    payloadOffset,
    nextProtocol,
    docKey: PIM_DOCKEY_BY_TYPE[type] ?? 'cd_feature_pim_message-general',
    color: '#fb923c',
  };
}

// Register PIM (IP Protocol 103).
registry.register('pim', parsePIM);
registry.registerIpProto(103, 'pim');
