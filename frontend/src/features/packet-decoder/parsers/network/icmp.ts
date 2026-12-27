// frontend/src/features/packet-decoder/parsers/network/icmp.ts
import type { ParsedLayer, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, calculateChecksum16, toHex } from '../../engine/utils';
import { IP_PROTOCOLS } from './ipv4';

export const ICMP_TYPES: Record<number, string> = {
  0: 'Echo Reply (Ping Response)',
  3: 'Destination Unreachable',
  4: 'Source Quench (Congestion Control)',
  5: 'Redirect (Change Route)',
  8: 'Echo Request (Ping)',
  9: 'Router Advertisement',
  10: 'Router Solicitation',
  11: 'Time Exceeded',
  12: 'Parameter Problem (Bad IP Header)',
  13: 'Timestamp Request',
  14: 'Timestamp Reply',
  15: 'Information Request (Obsolete)',
  16: 'Information Reply (Obsolete)',
  17: 'Address Mask Request',
  18: 'Address Mask Reply',
  30: 'Traceroute',
};

export const ICMP_UNREACHABLE_CODES: Record<number, string> = {
  0: 'Net Unreachable',
  1: 'Host Unreachable',
  2: 'Protocol Unreachable',
  3: 'Port Unreachable',
  4: 'Fragmentation Needed and DF set',
  5: 'Source Route Failed',
  6: 'Destination Network Unknown',
  7: 'Destination Host Unknown',
  8: 'Source Host Isolated',
  9: 'Network Administratively Prohibited',
  10: 'Host Administratively Prohibited',
  11: 'Network Unreachable for TOS',
  12: 'Host Unreachable for TOS',
  13: 'Communication Administratively Prohibited',
  14: 'Host Precedence Violation',
  15: 'Precedence Cutoff in Effect',
};

export const ICMP_REDIRECT_CODES: Record<number, string> = {
  0: 'Redirect for Network',
  1: 'Redirect for Host',
  2: 'Redirect for TOS and Network',
  3: 'Redirect for TOS and Host',
};

export const ICMP_TIME_EXCEEDED_CODES: Record<number, string> = {
  0: 'Time to Live exceeded in Transit (TTL=0)',
  1: 'Fragment Reassembly Time Exceeded',
};

export const ICMP_PARAM_PROBLEM_CODES: Record<number, string> = {
  0: 'Pointer indicates the error',
  1: 'Missing a Required Option',
  2: 'Bad Length',
};

function icmpDocKey(type: number): string {
  if (type === 0 || type === 8) return 'cd_feature_icmp_message_echo';
  if (type === 3) return 'cd_feature_icmp_message_unreachable';
  if (type === 4) return 'cd_feature_icmp_message_Source_Quench';
  if (type === 5) return 'cd_feature_icmp_message_redirect';
  if (type === 11) return 'cd_feature_icmp_message_TTL';
  if (type === 12) return 'cd_feature_icmp_message_parameter';
  return 'cd_feature_icmp_message_general';
}

export function parseICMP(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 4) return null;

  const startOffset = reader.absoluteOffset;
  const rawBytes = reader.peekBytes(reader.remaining);

  // 1. Type
  const type = reader.fieldUint8('Type', {
    displayValue: val => `${ICMP_TYPES[val] || 'Unknown'} (${val})`,
    description: 'ICMP 报文类型',
  });

  // 2. Code
  let codeDesc = '';
  if (type === 3) codeDesc = ICMP_UNREACHABLE_CODES[reader.peekUint8()] || `Code ${reader.peekUint8()}`;
  else if (type === 5) codeDesc = ICMP_REDIRECT_CODES[reader.peekUint8()] || `Code ${reader.peekUint8()}`;
  else if (type === 11) codeDesc = ICMP_TIME_EXCEEDED_CODES[reader.peekUint8()] || `Code ${reader.peekUint8()}`;
  else if (type === 12) codeDesc = ICMP_PARAM_PROBLEM_CODES[reader.peekUint8()] || `Code ${reader.peekUint8()}`;
  else codeDesc = `${reader.peekUint8()}`;

  const code = reader.fieldUint8('Code', {
    displayValue: val => `${codeDesc} (${val})`,
    description: 'ICMP 代码，提供类型的进一步错误细节',
  });

  // 3. Checksum (calculateChecksum16 校验, 全报文覆盖)
  const checksumOffset = reader.absoluteOffset;
  const checksum = reader.readUint16();
  const calculatedChecksum = calculateChecksum16(rawBytes);
  const isValidChecksum = calculatedChecksum === 0;

  reader.customField(
    'Checksum',
    checksum,
    `${toHex(checksum, 4)} [${isValidChecksum ? 'Correct' : 'Validation: ' + toHex(calculatedChecksum, 4)}]`,
    checksumOffset,
    2,
    {
      description: 'ICMP 校验和 (覆盖整个 ICMP 报文)',
      tags: isValidChecksum ? ['Checksum OK'] : ['Checksum Error'],
      isError: !isValidChecksum,
    }
  );

  let summary = `${ICMP_TYPES[type] || 'Type ' + type}`;
  let headerLength = 4;
  const isErrorMessage = [3, 4, 5, 11, 12].includes(type);

  // 4. 根据类型解析特定主体
  if (type === 0 || type === 8) {
    // Echo Request (8) / Echo Reply (0)
    if (reader.remaining >= 4) {
      const idOffset = reader.absoluteOffset;
      const idBE = reader.readUint16();
      const idLE = ((idBE & 0xff) << 8) | (idBE >> 8);
      reader.customField(
        'Identifier',
        idBE,
        `${idBE} (${toHex(idBE, 4)}) [LE: ${idLE}]`,
        idOffset,
        2,
        { description: 'Ping 进程标识符' }
      );

      const seqOffset = reader.absoluteOffset;
      const seqBE = reader.readUint16();
      const seqLE = ((seqBE & 0xff) << 8) | (seqBE >> 8);
      reader.customField(
        'Sequence Number',
        seqBE,
        `${seqBE} (${toHex(seqBE, 4)}) [LE: ${seqLE}]`,
        seqOffset,
        2,
        { description: 'Ping 请求序号' }
      );

      summary = `${type === 8 ? 'Echo (ping) request' : 'Echo (ping) reply'} id=${idBE} seq=${seqBE}`;
      headerLength = 8;
    }
  } else if (type === 3) {
    // Destination Unreachable
    summary = `Destination unreachable (${ICMP_UNREACHABLE_CODES[code] || 'Code ' + code})`;
    if (reader.remaining >= 4) {
      if (code === 4) {
        // Next-Hop MTU
        reader.fieldUint16('Unused', { description: '保留字段 (全 0)' });
        reader.fieldUint16('Next-Hop MTU', {
          displayValue: val => `${val} bytes`,
          description: '下一跳链路的最大传输单元 MTU',
        });
      } else {
        reader.fieldUint32('Unused', {
          displayValue: val => toHex(val, 8),
          description: '保留字段 (全 0)',
        });
      }
      headerLength = 8;
    }
  } else if (type === 4) {
    // Source Quench: 必须跳过 4 字节 Unused 字段, 否则嵌入 IP 头解析错位!
    summary = 'Source Quench (Congestion Control)';
    if (reader.remaining >= 4) {
      reader.fieldUint32('Unused', {
        displayValue: val => toHex(val, 8),
        description: '保留字段 (全 0), 后续为嵌入的原始 IP 数据报',
      });
      headerLength = 8;
    }
  } else if (type === 5) {
    // Redirect
    summary = `Redirect for ${ICMP_REDIRECT_CODES[code] || 'Code ' + code}`;
    if (reader.remaining >= 4) {
      reader.fieldIPv4('Gateway IP Address', '推荐转发使用的网关 IPv4 地址');
      headerLength = 8;
    }
  } else if (type === 11) {
    // Time Exceeded
    summary = `Time-to-live exceeded (${ICMP_TIME_EXCEEDED_CODES[code] || 'Code ' + code})`;
    if (reader.remaining >= 4) {
      reader.fieldUint32('Unused', {
        displayValue: val => toHex(val, 8),
        description: '保留字段 (全 0)',
      });
      headerLength = 8;
    }
  } else if (type === 12) {
    // Parameter Problem: Pointer + 显示实际字节的 Unused
    summary = `Parameter problem: ${ICMP_PARAM_PROBLEM_CODES[code] || 'Code ' + code}`;
    if (reader.remaining >= 4) {
      reader.fieldUint8('Pointer', {
        displayValue: val => `Offset ${val} in IP Header`,
        description: '指明原 IP 头部中出错字节的偏移',
      });
      const unusedOff = reader.absoluteOffset;
      const unusedVal = reader.readUint24();
      reader.customField('Unused', unusedVal, toHex(unusedVal, 6), unusedOff, 3, {
        description: '保留字段 (显示实际字节值)',
      });
      headerLength = 8;
    }
  } else if (type === 13 || type === 14) {
    // Timestamp Request / Reply
    if (reader.remaining >= 16) {
      reader.fieldUint16('Identifier', { description: '时间戳标识符' });
      reader.fieldUint16('Sequence Number', { description: '时间戳序号' });
      reader.fieldUint32('Originate Timestamp', {
        displayValue: val => `${val} ms since midnight UTC`,
        description: '发送方发起时间戳 (自 UTC 午夜起毫秒数)',
      });
      reader.fieldUint32('Receive Timestamp', {
        displayValue: val => `${val} ms since midnight UTC`,
        description: '接收方接收时间戳 (自 UTC 午夜起毫秒数)',
      });
      reader.fieldUint32('Transmit Timestamp', {
        displayValue: val => `${val} ms since midnight UTC`,
        description: '响应方发送时间戳 (自 UTC 午夜起毫秒数)',
      });
      summary = `${type === 13 ? 'Timestamp Request' : 'Timestamp Reply'}`;
      headerLength = 20;
    }
  } else if (type === 17 || type === 18) {
    // Address Mask Request / Reply
    if (reader.remaining >= 8) {
      reader.fieldUint16('Identifier', { description: '掩码标识符' });
      reader.fieldUint16('Sequence Number', { description: '掩码序号' });
      reader.fieldIPv4('Address Mask', '子网掩码地址');
      summary = `${type === 17 ? 'Address Mask Request' : 'Address Mask Reply'}`;
      headerLength = 12;
    }
  }

  // 剩余数据作为嵌入的原始 IP 数据报或用户数据
  const remainingBytes = reader.readRemaining();
  if (remainingBytes.length > 0) {
    const dataOff = reader.absoluteOffset - remainingBytes.length;
    if (isErrorMessage) {
      const origFields = parseEmbeddedIPv4(remainingBytes, dataOff);
      reader.customField(
        'Original IP Data',
        remainingBytes,
        `${remainingBytes.length} bytes (Original IP Header + Data)`,
        dataOff,
        remainingBytes.length,
        {
          description: '引发 ICMP 差错的原始 IP 数据报首部与载荷',
          children: origFields.length > 0 ? origFields : undefined,
        }
      );
    } else {
      reader.customField(
        'Data',
        remainingBytes,
        `${remainingBytes.length} bytes (${bytesToHex(remainingBytes.subarray(0, Math.min(16, remainingBytes.length)))}${remainingBytes.length > 16 ? '...' : ''})`,
        dataOff,
        remainingBytes.length,
        {
          description: 'ICMP 携带的用户数据',
        }
      );
    }
  }

  return {
    id: `layer_icmp_${startOffset}`,
    protocol: 'ICMP',
    layerCategory: 'Network',
    summary: `Internet Control Message Protocol (${summary})`,
    headerLength: Math.min(headerLength, rawBytes.length),
    offset: startOffset,
    length: rawBytes.length,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    color: '#06b6d4',
    docKey: icmpDocKey(type),
  };
}

function parseEmbeddedIPv4(bytes: Uint8Array, baseOffset: number): ParsedField[] {
  if (bytes.length < 20) return [];
  const fields: ParsedField[] = [];
  const verIhl = bytes[0] ?? 0;
  const version = verIhl >> 4;
  const ihl = verIhl & 0x0f;
  if (version !== 4 || ihl < 5) return [];

  const headerLen = ihl * 4;
  const tos = bytes[1] ?? 0;
  const totalLen = ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0);
  const id = ((bytes[4] ?? 0) << 8) | (bytes[5] ?? 0);
  const flagsAndFrag = ((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0);
  const ttl = bytes[8] ?? 0;
  const protocol = bytes[9] ?? 0;
  const checksum = ((bytes[10] ?? 0) << 8) | (bytes[11] ?? 0);
  const srcIp = bytesToIPv4(bytes.subarray(12, 16));
  const dstIp = bytesToIPv4(bytes.subarray(16, 20));

  fields.push(
    { name: 'Version', value: version, displayValue: `IPv4 (${version})`, offset: baseOffset, length: 1, bitOffset: 0, bitLength: 4 },
    { name: 'Header Length', value: ihl, displayValue: `${headerLen} bytes (${ihl})`, offset: baseOffset, length: 1, bitOffset: 4, bitLength: 4 },
    { name: 'TOS / DSCP', value: tos, displayValue: toHex(tos, 2), offset: baseOffset + 1, length: 1 },
    { name: 'Total Length', value: totalLen, displayValue: `${totalLen} bytes`, offset: baseOffset + 2, length: 2 },
    { name: 'Identification', value: id, displayValue: `${toHex(id, 4)} (${id})`, offset: baseOffset + 4, length: 2 },
    { name: 'Flags & Frag Offset', value: flagsAndFrag, displayValue: toHex(flagsAndFrag, 4), offset: baseOffset + 6, length: 2 },
    { name: 'Time to Live (TTL)', value: ttl, displayValue: `${ttl}`, offset: baseOffset + 8, length: 1 },
    { name: 'Protocol', value: protocol, displayValue: `${IP_PROTOCOLS[protocol] || protocol} (${protocol})`, offset: baseOffset + 9, length: 1 },
    { name: 'Header Checksum', value: checksum, displayValue: toHex(checksum, 4), offset: baseOffset + 10, length: 2 },
    { name: 'Source Address', value: srcIp, displayValue: srcIp, offset: baseOffset + 12, length: 4 },
    { name: 'Destination Address', value: dstIp, displayValue: dstIp, offset: baseOffset + 16, length: 4 }
  );

  // 仅当嵌入协议为 TCP (6) / UDP (17) 时才解码传输层端口, 避免对其他协议误读
  if (bytes.length >= headerLen + 4 && (protocol === 6 || protocol === 17)) {
    const pOff = baseOffset + headerLen;
    const pBytes = bytes.subarray(headerLen);
    const srcPort = ((pBytes[0] ?? 0) << 8) | (pBytes[1] ?? 0);
    const dstPort = ((pBytes[2] ?? 0) << 8) | (pBytes[3] ?? 0);
    const protoName = protocol === 6 ? 'TCP' : 'UDP';
    fields.push(
      { name: `${protoName} Source Port`, value: srcPort, displayValue: `${srcPort}`, offset: pOff, length: 2 },
      { name: `${protoName} Destination Port`, value: dstPort, displayValue: `${dstPort}`, offset: pOff + 2, length: 2 }
    );
  }

  return fields;
}

// 注册 ICMP
registry.register('icmp', parseICMP, ['icmpv4']);
registry.registerIpProto(1, 'icmp');