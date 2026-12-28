// frontend/src/features/packet-decoder/parsers/application/vxlan.ts
import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, toHex } from '../../engine/utils';

const VXLAN_GPE_NEXT_PROTOS: Record<number, { name: string; next: ProtocolRef | string }> = {
  0x01: { name: 'IPv4 (0x01)', next: { ns: 'ethertype', value: 0x0800 } },
  0x02: { name: 'IPv6 (0x02)', next: { ns: 'ethertype', value: 0x86dd } },
  0x03: { name: 'Ethernet (0x03)', next: 'ethernet' },
  0x04: { name: 'NSH (0x04)', next: 'nsh' },
  0x05: { name: 'MPLS (0x05)', next: { ns: 'ethertype', value: 0x8847 } },
};

export function parseVXLAN(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 8) return null;

  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  const isGpe = context.dstPort === 4790 || context.srcPort === 4790;

  // Byte 0: Flags
  const flagsOff = reader.absoluteOffset;
  const flags = reader.readUint8();
  const iFlag = (flags & 0x08) !== 0; // VNI valid
  const pFlag = (flags & 0x04) !== 0; // Next Protocol valid (GPE)
  const oFlag = (flags & 0x01) !== 0; // OAM (GPE)

  fields.push({
    name: 'Flags',
    value: flags,
    displayValue: `${toHex(flags, 2)} (VNI Valid: ${iFlag ? 1 : 0}${isGpe ? `, NP Valid: ${pFlag ? 1 : 0}, OAM: ${oFlag ? 1 : 0}` : ''})`,
    offset: flagsOff,
    length: 1,
    children: [
      { name: 'VNI Valid (I)', value: iFlag, displayValue: iFlag ? 'Valid VNI (1)' : 'Invalid (0)', offset: flagsOff, length: 1, bitOffset: 4, bitLength: 1 },
      ...(isGpe ? [
        { name: 'Next Protocol Valid (P)', value: pFlag, displayValue: pFlag ? 'Present (1)' : 'Not present (0)', offset: flagsOff, length: 1, bitOffset: 5, bitLength: 1 },
        { name: 'OAM Flag (O)', value: oFlag, displayValue: oFlag ? 'OAM packet (1)' : 'Data packet (0)', offset: flagsOff, length: 1, bitOffset: 7, bitLength: 1 },
      ] : []),
    ],
  });

  let nextProtocol: ProtocolRef | string = 'ethernet'; // default Ethernet

  if (isGpe) {
    // Bytes 1-2: Reserved (16 bits)
    const resOff = reader.absoluteOffset;
    const res = reader.readUint16();
    fields.push({ name: 'Reserved', value: res, displayValue: toHex(res, 4), offset: resOff, length: 2 });

    // Byte 3: Next Protocol
    const npOff = reader.absoluteOffset;
    const nextProtoVal = reader.readUint8();
    const npInfo = VXLAN_GPE_NEXT_PROTOS[nextProtoVal] || { name: toHex(nextProtoVal, 2), next: 'raw' };
    nextProtocol = npInfo.next;

    fields.push({
      name: 'Next Protocol',
      value: nextProtoVal,
      displayValue: npInfo.name,
      offset: npOff,
      length: 1,
    });
  } else {
    // Bytes 1-3: Reserved (24 bits)
    const resOff = reader.absoluteOffset;
    const res = reader.readUint24();
    fields.push({
      name: 'Reserved',
      value: res,
      displayValue: toHex(res, 6),
      offset: resOff,
      length: 3,
    });
  }

  // Bytes 4-6: VNI (24 bits)
  const vniOff = reader.absoluteOffset;
  const vni = reader.readUint24();
  fields.push({
    name: 'VXLAN Network Identifier (VNI)',
    value: vni,
    displayValue: `${vni} (${toHex(vni, 6)})`,
    offset: vniOff,
    length: 3,
  });

  // Byte 7: Reserved
  const res8Off = reader.absoluteOffset;
  const res8 = reader.readUint8();
  fields.push({
    name: 'Reserved',
    value: res8,
    displayValue: toHex(res8, 2),
    offset: res8Off,
    length: 1,
  });

  // Extract Payload
  let payload: Uint8Array | null = null;
  let payloadOffset: number | undefined;

  if (reader.remaining > 0) {
    payloadOffset = reader.absoluteOffset;
    payload = reader.readRemaining();
  }

  return {
    id: `vxlan_${startOffset}`,
    protocol: isGpe ? 'VXLAN-GPE' : 'VXLAN',
    layerCategory: 'Link',
    summary: `${isGpe ? 'VXLAN-GPE' : 'VXLAN'} Overlay, VNI: ${vni} (${toHex(vni, 6)})`,
    headerLength: 8,
    offset: startOffset,
    length: 8 + (payload?.length ?? 0),
    fields,
    payload,
    payloadOffset,
    nextProtocol,
    color: '#0d9488',
    docKey: 'cd_feature_vxlan',
  };
}

export const GENEVE_PROTOCOLS: Record<number, string> = {
  0x0800: 'IPv4 (0x0800)',
  0x86dd: 'IPv6 (0x86dd)',
  0x6558: 'Transparent Ethernet Bridging (0x6558)',
  0x8847: 'MPLS Unicast (0x8847)',
  0x8848: 'MPLS Multicast (0x8848)',
  0x22eb: 'ERSPAN Type III (0x22eb)',
  0x88be: 'ERSPAN Type II (0x88be)',
};

export function parseGeneve(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 8) return null;

  const startOffset = reader.absoluteOffset;
  const byte0 = reader.readUint8();
  const ver = (byte0 >> 6) & 0x03;
  const optLen = byte0 & 0x3f; // in 4-byte multiples

  const byte1 = reader.readUint8();
  const oam = (byte1 >> 7) & 0x01;
  const crit = (byte1 >> 6) & 0x01;

  const protoType = reader.readUint16();
  const vni = reader.readUint24();
  const rsvd2 = reader.readUint8();

  const totalHeaderLen = 8 + optLen * 4;
  if (reader.remaining < optLen * 4) return null;

  const fields: ParsedField[] = [
    {
      name: 'Version',
      value: ver,
      displayValue: `${ver}`,
      offset: startOffset,
      length: 1,
      bitOffset: 0,
      bitLength: 2,
    },
    {
      name: 'Option Length',
      value: optLen,
      displayValue: `${optLen} (${optLen * 4} bytes)`,
      offset: startOffset,
      length: 1,
      bitOffset: 2,
      bitLength: 6,
    },
    {
      name: 'OAM Packet (O)',
      value: oam,
      displayValue: oam ? '1 (OAM)' : '0 (Data)',
      offset: startOffset + 1,
      length: 1,
      bitOffset: 0,
      bitLength: 1,
    },
    {
      name: 'Critical Options (C)',
      value: crit,
      displayValue: crit ? '1 (Critical)' : '0 (Non-critical)',
      offset: startOffset + 1,
      length: 1,
      bitOffset: 1,
      bitLength: 1,
    },
    {
      name: 'Protocol Type',
      value: protoType,
      displayValue: GENEVE_PROTOCOLS[protoType] || toHex(protoType, 4),
      offset: startOffset + 2,
      length: 2,
    },
    {
      name: 'Virtual Network Identifier (VNI)',
      value: vni,
      displayValue: `${vni} (${toHex(vni, 6)})`,
      offset: startOffset + 4,
      length: 3,
    },
    {
      name: 'Reserved',
      value: rsvd2,
      displayValue: toHex(rsvd2, 2),
      offset: startOffset + 7,
      length: 1,
    },
  ];

  // Geneve Option TLVs: Class 2B + Type 1B + R/Length 1B + Data 4*len B, 使用 createSubReader 有界解析
  if (optLen > 0) {
    const optReader = reader.createSubReader(optLen * 4);
    const optAreaStart = optReader.absoluteOffset;
    const optionChildren: ParsedField[] = [];
    while (optReader.remaining >= 4) {
      const tlvStart = optReader.absoluteOffset;
      const optClass = optReader.readUint16();
      const optType = optReader.readUint8();
      const lenFlags = optReader.readUint8();
      const isCritical = (optType & 0x80) !== 0;
      const rBits = (lenFlags >> 5) & 0x07;
      const dataLen = (lenFlags & 0x1f) * 4;
      if (optReader.remaining < dataLen) break;
      const dataBytes = optReader.readBytes(dataLen);
      optionChildren.push({
        name: `Option (Class ${toHex(optClass, 4)}, Type ${optType})`,
        value: bytesToHex(dataBytes),
        displayValue: `Class: ${toHex(optClass, 4)}, Type: ${optType & 0x7f}${isCritical ? ' (Critical)' : ''}, Len: ${dataLen} bytes`,
        offset: tlvStart,
        length: 4 + dataBytes.length,
        children: [
          { name: 'Option Class', value: optClass, displayValue: toHex(optClass, 4), offset: tlvStart, length: 2 },
          { name: 'Option Type', value: optType, displayValue: `${optType & 0x7f}${isCritical ? ' (Critical=1)' : ' (Critical=0)'}`, offset: tlvStart + 2, length: 1 },
          { name: 'R / Length', value: lenFlags, displayValue: `R=${rBits}, Len: ${dataLen} bytes`, offset: tlvStart + 3, length: 1 },
          { name: 'Option Data', value: bytesToHex(dataBytes), displayValue: dataLen > 0 ? bytesToHex(dataBytes) : '(empty)', offset: tlvStart + 4, length: dataBytes.length },
        ],
      });
    }
    if (optionChildren.length > 0) {
      fields.push({
        name: 'Geneve Options',
        value: `${optionChildren.length} TLVs`,
        displayValue: `${optionChildren.length} option TLV(s)`,
        offset: optAreaStart,
        length: optLen * 4,
        children: optionChildren,
      });
    }
  }

  // 内层协议: 类型化 ProtocolRef, TEB -> ethernet
  let nextProtocol: ProtocolRef | string | null = { ns: 'ethertype', value: protoType };
  if (protoType === 0x6558) {
    nextProtocol = 'ethernet';
  }

  const payload = reader.readRemaining();
  const payloadOffset = payload.length > 0 ? reader.absoluteOffset - payload.length : undefined;

  return {
    id: `geneve_${startOffset}`,
    protocol: 'Geneve',
    layerCategory: 'Link',
    summary: `Geneve Overlay, VNI: ${vni} (${toHex(vni, 6)}), Proto: ${GENEVE_PROTOCOLS[protoType] || toHex(protoType, 4)}`,
    headerLength: totalHeaderLen,
    offset: startOffset,
    length: totalHeaderLen + payload.length,
    fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset,
    nextProtocol,
    color: '#0284c7',
    docKey: 'cd_feature_vxlan',
  };
}

// 注册协议
registry.register('VXLAN', parseVXLAN, ['vxlan-gpe', 'virtual extensible lan']);
registry.registerUdpPort(4789, 'VXLAN'); // Standard VXLAN
registry.registerUdpPort(8472, 'VXLAN'); // Legacy VXLAN (Linux pre-IANA)
registry.registerUdpPort(4790, 'VXLAN'); // VXLAN-GPE

registry.register('Geneve', parseGeneve, ['geneve-encap', 'geneve']);
registry.registerUdpPort(6081, 'Geneve');
