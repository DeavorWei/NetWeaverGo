// frontend/src/features/packet-decoder/parsers/network/icmpv6.ts
import type { ParsedLayer, ParseContext, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv6, bytesToMac, bytesToString, calculateChecksum16, toHex } from '../../engine/utils';
import { IP_PROTOCOLS } from './ipv4';

export const ICMPV6_TYPES: Record<number, string> = {
  1: 'Destination Unreachable',
  2: 'Packet Too Big',
  3: 'Time Exceeded',
  4: 'Parameter Problem',
  100: 'Private experimentation',
  101: 'Private experimentation',
  127: 'Reserved for expansion of ICMPv6 error messages',
  128: 'Echo Request (Ping6)',
  129: 'Echo Reply (Ping6 Response)',
  130: 'MLD Query (Multicast Listener Query)',
  131: 'MLDv1 Report (Multicast Listener Report)',
  132: 'MLDv1 Done (Multicast Listener Done)',
  133: 'Router Solicitation (RS)',
  134: 'Router Advertisement (RA)',
  135: 'Neighbor Solicitation (NS)',
  136: 'Neighbor Advertisement (NA)',
  137: 'Redirect Message',
  138: 'Router Renumbering',
  139: 'ICMP Node Information Query',
  140: 'ICMP Node Information Response',
  141: 'Inverse Neighbor Discovery Solicitation',
  142: 'Inverse Neighbor Discovery Advertisement',
  143: 'MLDv2 Report (Multicast Listener Report v2)',
  170: 'SPFC (Subscriber Priority Flow Control)',
  200: 'Private experimentation',
  201: 'Private experimentation',
  255: 'Reserved for expansion of ICMPv6 informational messages',
};

export const ICMPV6_UNREACHABLE_CODES: Record<number, string> = {
  0: 'No route to destination',
  1: 'Communication with destination administratively prohibited',
  2: 'Beyond scope of source address',
  3: 'Address unreachable',
  4: 'Port unreachable',
  5: 'Source address failed ingress/egress policy',
  6: 'Reject route to destination',
  7: 'Error in Source Routing Header',
};

export const ICMPV6_TIME_EXCEEDED_CODES: Record<number, string> = {
  0: 'Hop limit exceeded in transit (Hop Limit = 0)',
  1: 'Fragment reassembly time exceeded',
};

export const ICMPV6_PARAM_PROBLEM_CODES: Record<number, string> = {
  0: 'Erroneous header field encountered',
  1: 'Unrecognized Next Header type encountered',
  2: 'Unrecognized IPv6 option encountered',
};

function icmpv6DocKey(type: number): string {
  if (type === 128 || type === 129) return 'cd_feature_icmpv6_message_echo';
  if (type === 1) return 'cd_feature_icmpv6_message_unreachable';
  if (type === 2) return 'cd_feature_icmpv6_message_TooBig';
  if (type === 3) return 'cd_feature_icmpv6_message_Timeout';
  if (type === 4) return 'cd_feature_icmpv6_message_Parameter';
  if (type === 133) return 'cd_feature_icmpv6_message_Router_Solicitation';
  if (type === 134) return 'cd_feature_icmpv6_message_Router_Advertise';
  if (type === 135) return 'cd_feature_icmpv6_message_Neighbor_Solicitation';
  if (type === 136) return 'cd_feature_icmpv6_message_Neighbor_Advertise';
  if (type === 137) return 'cd_feature_icmpv6_message_Redirect';
  return 'cd_feature_icmpv6_message_general';
}

export function parseICMPv6(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) return null;

  const peekType = reader.peekUint8();
  if ([130, 131, 132, 143].includes(peekType)) {
    const mldFork = reader.fork();
    const delegated = registry.parseLayer('mld', mldFork, context);
    if (delegated) {
      reader.adopt(mldFork);
      return delegated;
    }
  }
  if (peekType === 170) {
    const spfcFork = reader.fork();
    const delegated = registry.parseLayer('spfc', spfcFork, context);
    if (delegated) {
      reader.adopt(spfcFork);
      return delegated;
    }
  }

  const startOffset = reader.absoluteOffset;
  const rawBytes = reader.peekBytes(reader.remaining);

  // 1. Type
  const type = reader.fieldUint8('Type', {
    displayValue: val => `${ICMPV6_TYPES[val] || 'Unknown'} (${val})`,
    description: 'ICMPv6 报文类型 (0-127 差错报文, 128-255 信息报文)',
  });

  // 2. Code
  let codeDesc = '';
  if (type === 1) codeDesc = ICMPV6_UNREACHABLE_CODES[reader.peekUint8()] || `Code ${reader.peekUint8()}`;
  else if (type === 3) codeDesc = ICMPV6_TIME_EXCEEDED_CODES[reader.peekUint8()] || `Code ${reader.peekUint8()}`;
  else if (type === 4) codeDesc = ICMPV6_PARAM_PROBLEM_CODES[reader.peekUint8()] || `Code ${reader.peekUint8()}`;
  else codeDesc = `${reader.peekUint8()}`;

  const code = reader.fieldUint8('Code', {
    displayValue: val => `${codeDesc} (${val})`,
    description: 'ICMPv6 代码',
  });

  // 3. Checksum (上下文提供源/目的 IPv6 时按伪首部校验)
  const checksumOffset = reader.absoluteOffset;
  const checksum = reader.readUint16();
  let validationText = '';
  let checksumError = false;
  if (context.srcIpBytes && context.dstIpBytes) {
    const pseudo = buildIcmpv6Pseudo(context.srcIpBytes, context.dstIpBytes, rawBytes);
    const calc = calculateChecksum16(pseudo);
    const isValid = calc === 0;
    validationText = isValid ? ' [Correct]' : ` [Validation: ${toHex(calc, 4)}]`;
    checksumError = !isValid;
  }

  reader.customField(
    'Checksum',
    checksum,
    `${toHex(checksum, 4)}${validationText}`,
    checksumOffset,
    2,
    {
      description: 'ICMPv6 校验和 (覆盖 IPv6 伪首部及整个 ICMPv6 报文)',
      tags: context.srcIpBytes && context.dstIpBytes ? (checksumError ? ['Checksum Error'] : ['Checksum OK']) : undefined,
      isError: context.srcIpBytes && context.dstIpBytes ? checksumError : undefined,
    }
  );

  let summary = `${ICMPV6_TYPES[type] || 'Type ' + type}`;
  let headerLength = 4;

  // 4. Subtype Details
  if (type === 128 || type === 129) {
    // Echo Request / Reply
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
        { description: 'Ping6 进程标识符' }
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
        { description: 'Ping6 序号' }
      );

      summary = `${type === 128 ? 'Echo (ping6) request' : 'Echo (ping6) reply'} id=${idBE} seq=${seqBE}`;
      headerLength = 8;
    }
  } else if (type === 1) {
    summary = `Destination unreachable (${ICMPV6_UNREACHABLE_CODES[code] || 'Code ' + code})`;
    if (reader.remaining >= 4) {
      reader.fieldUint32('Unused', { displayValue: val => toHex(val, 8), description: '保留字段 (全 0)' });
      headerLength = 8;
    }
  } else if (type === 2) {
    summary = `Packet too big (MTU: ${reader.remaining >= 4 ? reader.peekUint32(0) : 0})`;
    if (reader.remaining >= 4) {
      reader.fieldUint32('MTU', {
        displayValue: val => `${val} bytes`,
        description: '下一跳链路的最大传输单元 MTU',
      });
      headerLength = 8;
    }
  } else if (type === 3) {
    summary = `Time exceeded (${ICMPV6_TIME_EXCEEDED_CODES[code] || 'Code ' + code})`;
    if (reader.remaining >= 4) {
      reader.fieldUint32('Unused', { displayValue: val => toHex(val, 8), description: '保留字段 (全 0)' });
      headerLength = 8;
    }
  } else if (type === 4) {
    summary = `Parameter problem (${ICMPV6_PARAM_PROBLEM_CODES[code] || 'Code ' + code})`;
    if (reader.remaining >= 4) {
      reader.fieldUint32('Pointer', {
        displayValue: val => `Byte offset ${val}`,
        description: '出错字节在原 IPv6 数据包中的偏移',
      });
      headerLength = 8;
    }
  } else if (type === 133) {
    summary = 'Router Solicitation';
    if (reader.remaining >= 4) {
      reader.fieldUint32('Reserved', { displayValue: val => toHex(val, 8), description: '保留字段 (全 0)' });
      headerLength = 8;
      parseNDOptions(reader);
    }
  } else if (type === 134) {
    // Router Advertisement (RA)
    if (reader.remaining >= 12) {
      reader.fieldUint8('Cur Hop Limit', {
        displayValue: val => `${val} hops`,
        description: '推荐的默认跳数限制',
      });

      const flagsOffset = reader.absoluteOffset;
      const flagsVal = reader.readUint8();
      const mFlag = (flagsVal >> 7) & 0x01;
      const oFlag = (flagsVal >> 6) & 0x01;
      const hFlag = (flagsVal >> 5) & 0x01;
      const prf = (flagsVal >> 3) & 0x03;
      const pFlag = (flagsVal >> 2) & 0x01;
      const rsvBits = flagsVal & 0x03;
      const prfNames = ['Medium', 'High', 'Reserved', 'Low'];

      reader.customField(
        'Flags',
        flagsVal,
        `${toHex(flagsVal, 2)} (M=${mFlag}, O=${oFlag}, H=${hFlag}, Prf=${prfNames[prf]}, P=${pFlag}, Rsv=${rsvBits})`,
        flagsOffset,
        1,
        {
          description: '路由器通告标志位',
          children: [
            {
              name: 'Managed Address Configuration (M)',
              value: mFlag,
              displayValue: mFlag ? '1 (Use DHCPv6 for address)' : '0 (No DHCPv6 address)',
              offset: flagsOffset,
              length: 1,
              bitOffset: 0,
              bitLength: 1,
            },
            {
              name: 'Other Configuration (O)',
              value: oFlag,
              displayValue: oFlag ? '1 (Use DHCPv6 for other info)' : '0 (No DHCPv6 other info)',
              offset: flagsOffset,
              length: 1,
              bitOffset: 1,
              bitLength: 1,
            },
            {
              name: 'Home Agent (H)',
              value: hFlag,
              displayValue: `${hFlag}`,
              offset: flagsOffset,
              length: 1,
              bitOffset: 2,
              bitLength: 1,
            },
            {
              name: 'Router Selection Preference (Prf)',
              value: prf,
              displayValue: `${prfNames[prf]} (${prf})`,
              offset: flagsOffset,
              length: 1,
              bitOffset: 3,
              bitLength: 2,
            },
            {
              name: 'Proxy (P)',
              value: pFlag,
              displayValue: pFlag ? '1 (Proxy: router acts as proxy)' : '0 (Not a proxy)',
              description: '代理标识位 (Proxy flag)',
              offset: flagsOffset,
              length: 1,
              bitOffset: 5,
              bitLength: 1,
            },
            {
              name: 'Reserved (Rsv)',
              value: rsvBits,
              displayValue: `${rsvBits} (must be 0)`,
              description: '2 比特未使用字段, 发送方置 0, 接收方忽略',
              offset: flagsOffset,
              length: 1,
              bitOffset: 6,
              bitLength: 2,
            },
          ],
        }
      );

      reader.fieldUint16('Router Lifetime', {
        displayValue: val => `${val} seconds`,
        description: '路由器作为默认网关的生存时间',
      });

      reader.fieldUint32('Reachable Time', {
        displayValue: val => `${val} ms`,
        description: '邻居可达性确认有效时间',
      });

      reader.fieldUint32('Retrans Timer', {
        displayValue: val => `${val} ms`,
        description: '重传 NS 报文时间间隔',
      });

      summary = 'Router Advertisement';
      headerLength = 16;
      parseNDOptions(reader);
    }
  } else if (type === 135) {
    // Neighbor Solicitation (NS)
    if (reader.remaining >= 20) {
      reader.fieldUint32('Reserved', { displayValue: val => toHex(val, 8), description: '保留字段 (全 0)' });
      const targetIp = reader.fieldIPv6('Target Address', '目标 IPv6 地址');
      summary = `Neighbor Solicitation for ${targetIp}`;
      headerLength = 24;
      parseNDOptions(reader);
    }
  } else if (type === 136) {
    // Neighbor Advertisement (NA)
    if (reader.remaining >= 20) {
      const flagsOffset = reader.absoluteOffset;
      const flagsWord = reader.readUint32();
      const rFlag = (flagsWord >>> 31) & 0x01;
      const sFlag = (flagsWord >>> 30) & 0x01;
      const oFlag = (flagsWord >>> 29) & 0x01;

      reader.customField(
        'Flags',
        flagsWord,
        `R=${rFlag}, S=${sFlag}, O=${oFlag}`,
        flagsOffset,
        4,
        {
          description: '邻居通告标志 (Router, Solicited, Override)',
          children: [
            {
              name: 'Router Flag (R)',
              value: rFlag,
              displayValue: rFlag ? '1 (Is a Router)' : '0 (Not a router)',
              offset: flagsOffset,
              length: 4,
              bitOffset: 0,
              bitLength: 1,
            },
            {
              name: 'Solicited Flag (S)',
              value: sFlag,
              displayValue: sFlag ? '1 (In response to NS)' : '0 (Unsolicited)',
              offset: flagsOffset,
              length: 4,
              bitOffset: 1,
              bitLength: 1,
            },
            {
              name: 'Override Flag (O)',
              value: oFlag,
              displayValue: oFlag ? '1 (Override existing cache)' : '0 (Do not override)',
              offset: flagsOffset,
              length: 4,
              bitOffset: 2,
              bitLength: 1,
            },
          ],
        }
      );

      const targetIp = reader.fieldIPv6('Target Address', '目标 IPv6 地址');
      summary = `Neighbor Advertisement ${targetIp} (r=${rFlag} s=${sFlag} o=${oFlag})`;
      headerLength = 24;
      parseNDOptions(reader);
    }
  } else if (type === 137) {
    // Redirect Message
    if (reader.remaining >= 36) {
      reader.fieldUint32('Reserved', { displayValue: val => toHex(val, 8), description: '保留字段 (全 0)' });
      const targetIp = reader.fieldIPv6('Target Address', '更优下一跳 IPv6 地址');
      const destIp = reader.fieldIPv6('Destination Address', '目标 IPv6 地址');
      summary = `Redirect to ${targetIp} for ${destIp}`;
      headerLength = 40;
      parseNDOptions(reader);
    }
  }

  // 剩余数据
  const remainingBytes = reader.readRemaining();
  if (remainingBytes.length > 0) {
    const dataOff = reader.absoluteOffset - remainingBytes.length;
    if ([1, 2, 3, 4].includes(type)) {
      const origFields = parseEmbeddedIPv6(remainingBytes, dataOff);
      reader.customField(
        'Original IPv6 Packet',
        remainingBytes,
        `${remainingBytes.length} bytes (Original IPv6 Header + Data)`,
        dataOff,
        remainingBytes.length,
        {
          description: '引发 ICMPv6 差错的原始 IPv6 报文首部与载荷',
          children: origFields.length > 0 ? origFields : undefined,
        }
      );
    } else {
      reader.customField(
        'Payload / Data',
        remainingBytes,
        `${remainingBytes.length} bytes`,
        dataOff,
        remainingBytes.length
      );
    }
  }

  return {
    id: `layer_icmpv6_${startOffset}`,
    protocol: 'ICMPv6',
    layerCategory: 'Network',
    summary: `Internet Control Message Protocol v6 (${summary})`,
    headerLength: Math.min(headerLength, rawBytes.length),
    offset: startOffset,
    length: rawBytes.length,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    color: '#06b6d4',
    docKey: icmpv6DocKey(type),
  };
}

/**
 * 组装 ICMPv6 伪首部 + 报文, 供 calculateChecksum16 校验
 */
export function buildIcmpv6Pseudo(srcIp: Uint8Array, dstIp: Uint8Array, icmpBytes: Uint8Array): Uint8Array {
  const pseudo = new Uint8Array(40 + icmpBytes.length);
  pseudo.set(srcIp.subarray(0, 16), 0);
  pseudo.set(dstIp.subarray(0, 16), 16);
  const len = icmpBytes.length;
  pseudo[32] = (len >>> 24) & 0xff;
  pseudo[33] = (len >>> 16) & 0xff;
  pseudo[34] = (len >>> 8) & 0xff;
  pseudo[35] = len & 0xff;
  pseudo[39] = 58; // Next Header: ICMPv6
  pseudo.set(icmpBytes, 40);
  return pseudo;
}

/**
 * 解析 IPv6 Neighbor Discovery (ND) Options
 */
function parseNDOptions(reader: PacketReader) {
  while (reader.remaining >= 2) {
    const optStart = reader.absoluteOffset;
    const optType = reader.readUint8();
    const optLenUnits = reader.readUint8();
    const optTotalLen = optLenUnits * 8;

    if (optLenUnits === 0 || reader.remaining < optTotalLen - 2) {
      reader.seek(optStart - reader.baseOffset);
      break;
    }

    const optEnd = optStart + optTotalLen;
    const optChildren: ParsedField[] = [
      {
        name: 'Type',
        value: optType,
        displayValue: `${getNDOptionName(optType)} (${optType})`,
        offset: optStart,
        length: 1,
      },
      {
        name: 'Length',
        value: optLenUnits,
        displayValue: `${optLenUnits} (${optTotalLen} bytes)`,
        offset: optStart + 1,
        length: 1,
      },
    ];

    if (optType === 1 || optType === 2) {
      // Source / Target Link-Layer Address: variable length = optTotalLen - 2;
      // 6 bytes are shown as MAC, every other length as hex.
      const llAddrLen = Math.max(0, optTotalLen - 2);
      if (llAddrLen > 0 && reader.remaining >= llAddrLen) {
        const llBytes = reader.readBytes(llAddrLen);
        const llValue = llAddrLen === 6 ? bytesToMac(llBytes) : bytesToHex(llBytes);
        optChildren.push({
          name: 'Link-Layer Address',
          value: llValue,
          displayValue: llValue,
          description: llAddrLen === 6 ? '6 字节链路层 MAC 地址' : `变长链路层地址 (${llAddrLen} 字节, 十六进制)`,
          offset: optStart + 2,
          length: llAddrLen,
        });
      }
    } else if (optType === 3) {
      // Prefix Information
      if (optTotalLen >= 32) {
        const prefixLen = reader.readUint8();
        const flagsVal = reader.readUint8();
        const validLifetime = reader.readUint32();
        const prefLifetime = reader.readUint32();
        const reserved2Off = reader.absoluteOffset;
        const reserved2 = reader.readUint32();
        const prefix = reader.readIPv6();
        const reserved1 = flagsVal & 0x3f;

        optChildren.push(
          {
            name: 'Prefix Length',
            value: prefixLen,
            displayValue: `${prefixLen}`,
            offset: optStart + 2,
            length: 1,
          },
          {
            name: 'Flags',
            value: flagsVal,
            displayValue: `L=${(flagsVal >> 7) & 1}, A=${(flagsVal >> 6) & 1}`,
            offset: optStart + 3,
            length: 1,
          },
          {
            name: 'Reserved1',
            value: reserved1,
            displayValue: `${reserved1} (${toHex(reserved1, 2)})`,
            offset: optStart + 3,
            length: 1,
            bitOffset: 2,
            bitLength: 6,
          },
          {
            name: 'Valid Lifetime',
            value: validLifetime,
            displayValue: `${validLifetime} seconds`,
            offset: optStart + 4,
            length: 4,
          },
          {
            name: 'Preferred Lifetime',
            value: prefLifetime,
            displayValue: `${prefLifetime} seconds`,
            offset: optStart + 8,
            length: 4,
          },
          {
            name: 'Reserved2',
            value: reserved2,
            displayValue: toHex(reserved2, 8),
            offset: reserved2Off,
            length: 4,
          },
          {
            name: 'Prefix',
            value: prefix,
            displayValue: `${prefix}/${prefixLen}`,
            offset: optStart + 16,
            length: 16,
          }
        );
      }
    } else if (optType === 4) {
      // Redirected Header (RFC 4861 §4.6.3): Reserved 6B + 被重定向的原始 IPv6 报文
      if (optTotalLen >= 16) {
        reader.skip(6); // reserved
        const redirectedLen = Math.min(optTotalLen - 8, reader.remaining);
        const redirectedBytes = reader.readBytes(redirectedLen);
        const redirectedFields = parseEmbeddedIPv6(redirectedBytes, optStart + 8);
        optChildren.push(
          {
            name: 'Reserved',
            value: '0x000000000000',
            displayValue: '6 bytes reserved (0)',
            offset: optStart + 2,
            length: 6,
          },
          {
            name: 'Redirected Packet',
            value: bytesToHex(redirectedBytes),
            displayValue: `${redirectedBytes.length} bytes of redirected IPv6 packet`,
            offset: optStart + 8,
            length: redirectedBytes.length,
            children: redirectedFields.length > 0 ? redirectedFields : undefined,
          }
        );
      }
    } else if (optType === 5) {
      // MTU Option
      if (optTotalLen >= 8) {
        const mtuReservedOff = reader.absoluteOffset;
        const mtuReserved = reader.readUint16();
        const mtu = reader.readUint32();
        optChildren.push(
          {
            name: 'Reserved',
            value: mtuReserved,
            displayValue: toHex(mtuReserved, 4),
            offset: mtuReservedOff,
            length: 2,
          },
          {
            name: 'MTU',
            value: mtu,
            displayValue: `${mtu} bytes`,
            offset: optStart + 4,
            length: 4,
          }
        );
      }
    } else if (optType === 24) {
      // Route Information Option (RFC 4191): 修复越界读, 按 optTotalLen - 8 限长读取并补零
      if (optTotalLen >= 8) {
        const prefixLen = reader.readUint8();
        const flagsOffset = reader.absoluteOffset;
        const flagsByte = reader.readUint8();
        const routeLifetime = reader.readUint32();
        const prefixAvail = Math.min(16, Math.max(0, optTotalLen - 8));
        const prefixRaw = reader.readBytes(prefixAvail);
        const prefixBytes = new Uint8Array(16);
        prefixBytes.set(prefixRaw.subarray(0, 16));
        const prefix = bytesToIPv6(prefixBytes);
        const prf = (flagsByte >> 3) & 0x03;
        const prfName = prf === 0 ? 'Medium' : prf === 1 ? 'High' : prf === 3 ? 'Low' : 'Reserved';
        optChildren.push(
          {
            name: 'Prefix Length',
            value: prefixLen,
            displayValue: `${prefixLen}`,
            offset: optStart + 2,
            length: 1,
          },
          {
            name: 'Flags',
            value: flagsByte,
            displayValue: toHex(flagsByte, 2),
            offset: flagsOffset,
            length: 1,
          },
          {
            name: 'Route Preference (Prf)',
            value: prf,
            displayValue: `${prfName} (${prf})`,
            offset: flagsOffset,
            length: 1,
            bitOffset: 3,
            bitLength: 2,
          },
          {
            name: 'Route Lifetime',
            value: routeLifetime,
            displayValue: `${routeLifetime} seconds`,
            offset: optStart + 4,
            length: 4,
          },
          {
            name: 'Prefix',
            value: prefix,
            displayValue: `${prefix}/${prefixLen}`,
            offset: optStart + 8,
            length: prefixAvail,
          }
        );
      }
    } else if (optType === 25) {
      // Recursive DNS Server (RDNSS, RFC 8106): Reserved 2B + Lifetime 4B + N x IPv6
      if (optTotalLen >= 16) {
        const reservedOff = reader.absoluteOffset;
        reader.skip(2);
        const lifetime = reader.readUint32();
        optChildren.push(
          { name: 'Reserved', value: 0, displayValue: '2 bytes reserved', offset: reservedOff, length: 2 },
          { name: 'Lifetime', value: lifetime, displayValue: `${lifetime} seconds`, offset: reservedOff + 2, length: 4 }
        );
        const addrCount = Math.floor((optTotalLen - 8) / 16);
        for (let i = 0; i < addrCount && reader.remaining >= 16; i++) {
          const addrOff = reader.absoluteOffset;
          const dns = reader.readIPv6();
          optChildren.push({
            name: `DNS Server[${i}]`,
            value: dns,
            displayValue: dns,
            offset: addrOff,
            length: 16,
          });
        }
      }
    } else if (optType === 31) {
      // DNS Search List (DNSSL, RFC 8106): Reserved 2B + Lifetime 4B + 编码域名列表
      if (optTotalLen >= 10) {
        // Parse strictly inside this option's own byte range (optTotalLen - 2
        // bytes after Type/Length); a malformed domain must never walk into
        // the following ND option.
        const dnssl = reader.createSubReader(optTotalLen - 2);
        const reservedOff = dnssl.absoluteOffset;
        dnssl.skip(2);
        const lifetime = dnssl.readUint32();
        optChildren.push(
          { name: 'Reserved', value: 0, displayValue: '2 bytes reserved', offset: reservedOff, length: 2 },
          { name: 'Lifetime', value: lifetime, displayValue: `${lifetime} seconds`, offset: reservedOff + 2, length: 4 }
        );
        let guard = 0;
        while (dnssl.remaining >= 1 && guard < 16) {
          const nameStart = dnssl.absoluteOffset;
          const labels: string[] = [];
          let truncated = false;
          while (dnssl.remaining > 0) {
            const lenByte = dnssl.readUint8();
            if (lenByte === 0) break; // 域名终止符
            if (dnssl.remaining < lenByte) { truncated = true; break; }
            labels.push(bytesToString(dnssl.readBytes(lenByte)));
          }
          if (truncated || labels.length === 0) break;
          const domain = labels.join('.');
          optChildren.push({
            name: 'Search Domain',
            value: domain,
            displayValue: domain,
            offset: nameStart,
            length: dnssl.absoluteOffset - nameStart,
          });
          guard++;
          // 对齐到 8 字节边界
          const consumed = dnssl.absoluteOffset - nameStart;
          const pad = (8 - (consumed % 8)) % 8;
          if (pad > 0) {
            if (dnssl.remaining < pad) break;
            dnssl.skip(pad);
          }
        }
      }
    }

    reader.seek(optEnd - reader.baseOffset);

    reader.customField(
      getNDOptionName(optType),
      optType,
      `${getNDOptionName(optType)} (${optTotalLen} bytes)`,
      optStart,
      optTotalLen,
      {
        description: 'IPv6 邻居发现选项 (ND Option RFC 4861)',
        children: optChildren,
      }
    );
  }
}

function getNDOptionName(type: number): string {
  switch (type) {
    case 1: return 'Source Link-Layer Address';
    case 2: return 'Target Link-Layer Address';
    case 3: return 'Prefix Information';
    case 4: return 'Redirected Header';
    case 5: return 'MTU';
    case 24: return 'Route Information';
    case 25: return 'Recursive DNS Server (RDNSS)';
    case 31: return 'DNS Search List (DNSSL)';
    default: return `ICMPv6 ND Option ${type}`;
  }
}

function parseEmbeddedIPv6(bytes: Uint8Array, baseOffset: number): ParsedField[] {
  if (bytes.length < 40) return [];
  const ver = (bytes[0] ?? 0) >> 4;
  if (ver !== 6) return [];

  const fields: ParsedField[] = [];
  const vtcFlow = ((((bytes[0] ?? 0) << 24) >>> 0) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)) >>> 0;
  const tc = (vtcFlow >>> 20) & 0xff;
  const flow = vtcFlow & 0xfffff;
  const payloadLen = ((bytes[4] ?? 0) << 8) | (bytes[5] ?? 0);
  const nextHeader = bytes[6] ?? 0;
  const hopLimit = bytes[7] ?? 0;
  const srcIp = bytesToIPv6(bytes.subarray(8, 24));
  const dstIp = bytesToIPv6(bytes.subarray(24, 40));

  fields.push(
    { name: 'Version', value: 6, displayValue: 'IPv6 (6)', offset: baseOffset, length: 4, bitOffset: 0, bitLength: 4 },
    { name: 'Traffic Class', value: tc, displayValue: toHex(tc, 2), offset: baseOffset, length: 4, bitOffset: 4, bitLength: 8 },
    { name: 'Flow Label', value: flow, displayValue: toHex(flow, 5), offset: baseOffset, length: 4, bitOffset: 12, bitLength: 20 },
    { name: 'Payload Length', value: payloadLen, displayValue: `${payloadLen} bytes`, offset: baseOffset + 4, length: 2 },
    { name: 'Next Header', value: nextHeader, displayValue: `${IP_PROTOCOLS[nextHeader] || nextHeader} (${nextHeader})`, offset: baseOffset + 6, length: 1 },
    { name: 'Hop Limit', value: hopLimit, displayValue: `${hopLimit} hops`, offset: baseOffset + 7, length: 1 },
    { name: 'Source Address', value: srcIp, displayValue: srcIp, offset: baseOffset + 8, length: 16 },
    { name: 'Destination Address', value: dstIp, displayValue: dstIp, offset: baseOffset + 24, length: 16 }
  );

  // 仅当嵌入协议为 TCP (6) / UDP (17) 时才解码传输层端口
  if (bytes.length >= 44 && (nextHeader === 6 || nextHeader === 17)) {
    const pOff = baseOffset + 40;
    const pBytes = bytes.subarray(40);
    const srcPort = ((pBytes[0] ?? 0) << 8) | (pBytes[1] ?? 0);
    const dstPort = ((pBytes[2] ?? 0) << 8) | (pBytes[3] ?? 0);
    const protoName = nextHeader === 6 ? 'TCP' : 'UDP';
    fields.push(
      { name: `${protoName} Source Port`, value: srcPort, displayValue: `${srcPort}`, offset: pOff, length: 2 },
      { name: `${protoName} Destination Port`, value: dstPort, displayValue: `${dstPort}`, offset: pOff + 2, length: 2 }
    );
  }

  return fields;
}

// 注册 ICMPv6
registry.register('icmpv6', parseICMPv6, ['icmp6']);
registry.registerIpProto(58, 'icmpv6');
