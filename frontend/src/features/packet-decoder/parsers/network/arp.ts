// frontend/src/features/packet-decoder/parsers/network/arp.ts
import type { ParsedLayer } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToMac, toHex } from '../../engine/utils';

export const ARP_OPCODES: Record<number, string> = {
  1: 'ARP Request',
  2: 'ARP Reply',
  3: 'RARP Request',
  4: 'RARP Reply',
  8: 'InARP Request',
  9: 'InARP Reply',
  10: 'ARP NAK',
};

export const HARDWARE_TYPES: Record<number, string> = {
  1: 'Ethernet (10Mb/100Mb/1Gb)',
  6: 'IEEE 802 Networks',
  7: 'ARCNET',
  15: 'Frame Relay',
  16: 'ATM',
  17: 'HDLC',
  18: 'Fibre Channel',
};

function formatHardwareAddr(bytes: Uint8Array): string {
  if (bytes.length === 6) return bytesToMac(bytes);
  return bytesToHex(bytes);
}

function formatProtocolAddr(bytes: Uint8Array): string {
  if (bytes.length === 4) return bytesToIPv4(bytes);
  return bytesToHex(bytes);
}

function isZeroBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function parseARP(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 8) return null;

  const startOffset = reader.absoluteOffset;

  // 1. Hardware Type
  reader.fieldUint16('Hardware Type', {
    displayValue: val => `${HARDWARE_TYPES[val] || 'Unknown'} (${val})`,
    description: '硬件地址类型 (1 为以太网 Ethernet)',
  });

  // 2. Protocol Type
  reader.fieldUint16('Protocol Type', {
    displayValue: val => (val === 0x0800 ? 'IPv4 (0x0800)' : toHex(val, 4)),
    description: '协议地址类型 (0x0800 为 IPv4)',
  });

  // 3. Hardware Size (动态, 不再假定 6)
  const hlen = reader.fieldUint8('Hardware Size', {
    displayValue: val => `${val} bytes`,
    description: '硬件地址长度 (以太网 MAC 为 6 字节)',
  });

  // 4. Protocol Size (动态, 不再假定 4)
  const plen = reader.fieldUint8('Protocol Size', {
    displayValue: val => `${val} bytes`,
    description: '协议地址长度 (IPv4 为 4 字节)',
  });

  // 5. Opcode
  const opcode = reader.fieldUint16('Opcode', {
    displayValue: val => `${ARP_OPCODES[val] || 'Unknown Opcode'} (${val})`,
    description: '操作码 (1=请求 Request, 2=应答 Reply, 3=RARP请求, 4=RARP应答)',
  });

  // 按 hlen/plen 动态读取地址, 非以太网/非 IPv4 组合或截断报文不再越界
  if (reader.remaining < 2 * hlen + 2 * plen) return null;

  const shaOff = reader.absoluteOffset;
  const shaBytes = reader.readBytes(hlen);
  const senderMac = formatHardwareAddr(shaBytes);
  reader.customField('Sender Hardware Address', senderMac, senderMac, shaOff, hlen, {
    description: hlen === 6 ? '发送方物理 MAC 地址' : '发送方硬件地址',
  });

  const spaOff = reader.absoluteOffset;
  const spaBytes = reader.readBytes(plen);
  const senderIp = formatProtocolAddr(spaBytes);
  reader.customField('Sender IP Address', senderIp, senderIp, spaOff, plen, {
    description: plen === 4 ? '发送方协议 IPv4 地址' : '发送方协议地址',
  });

  const thaOff = reader.absoluteOffset;
  const thaBytes = reader.readBytes(hlen);
  const targetMac = formatHardwareAddr(thaBytes);
  reader.customField('Target Hardware Address', targetMac, targetMac, thaOff, hlen, {
    description: hlen === 6 ? '目标物理 MAC 地址' : '目标硬件地址',
  });

  const tpaOff = reader.absoluteOffset;
  const tpaBytes = reader.readBytes(plen);
  const targetIp = formatProtocolAddr(tpaBytes);
  reader.customField('Target IP Address', targetIp, targetIp, tpaOff, plen, {
    description: plen === 4 ? '目标协议 IPv4 地址' : '目标协议地址',
  });

  // 摘要: 区分 ARP Probe / Gratuitous ARP
  let summary: string;
  const opName = ARP_OPCODES[opcode] || `Opcode ${opcode}`;
  if (opcode === 1) {
    if (isZeroBytes(spaBytes) && !isZeroBytes(tpaBytes)) {
      summary = `ARP Probe: who has ${targetIp}?`;
    } else if (bytesEqual(spaBytes, tpaBytes)) {
      summary = `Gratuitous ARP for ${senderIp} (Request)`;
    } else {
      summary = `Who has ${targetIp}? Tell ${senderIp}`;
    }
  } else if (opcode === 2) {
    if (bytesEqual(spaBytes, tpaBytes)) {
      summary = `Gratuitous ARP for ${senderIp} (Reply)`;
    } else {
      summary = `${senderIp} is at ${senderMac}`;
    }
  } else if (opcode === 3) {
    summary = `RARP Request for ${targetMac}`;
  } else if (opcode === 4) {
    summary = `RARP Reply: ${targetMac} is at ${targetIp}`;
  } else {
    summary = `${opName}, Sender: ${senderIp} (${senderMac}), Target: ${targetIp} (${targetMac})`;
  }

  const headerLength = reader.absoluteOffset - startOffset;
  const payload = reader.readRemaining();

  return {
    id: `layer_arp_${startOffset}`,
    protocol: opcode >= 3 && opcode <= 4 ? 'RARP' : 'ARP',
    layerCategory: 'Network',
    summary: `${opcode >= 3 && opcode <= 4 ? 'Reverse Address Resolution Protocol' : 'Address Resolution Protocol'} (${summary})`,
    headerLength,
    offset: startOffset,
    length: headerLength + payload.length,
    fields: reader.fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset: payload.length > 0 ? reader.absoluteOffset - payload.length : undefined,
    nextProtocol: null,
    color: '#eab308',
    docKey: 'cd_feature_ARP_message_format',
  };
}

// 注册 ARP / RARP
registry.register('arp', parseARP, ['rarp']);
registry.registerEtherType(0x0806, 'arp');
registry.registerEtherType(0x8035, 'arp');