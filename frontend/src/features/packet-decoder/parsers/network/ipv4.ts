// frontend/src/features/packet-decoder/parsers/network/ipv4.ts
import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToIPv4, calculateChecksum16, toHex } from '../../engine/utils';

export const IP_PROTOCOLS: Record<number, string> = {
  0: 'HOPOPT (IPv6 Hop-by-Hop Option)',
  1: 'ICMP (Internet Control Message Protocol)',
  2: 'IGMP (Internet Group Management Protocol)',
  3: 'GGP (Gateway-to-Gateway Protocol)',
  4: 'IP-in-IP (IP in IP Encapsulation)',
  5: 'ST (Internet Stream Protocol)',
  6: 'TCP (Transmission Control Protocol)',
  7: 'CBT (Core-Based Trees)',
  8: 'EGP (Exterior Gateway Protocol)',
  9: 'IGP (Interior Gateway Protocol)',
  17: 'UDP (User Datagram Protocol)',
  41: 'IPv6 (IPv6 Encapsulation / 6to4)',
  43: 'IPv6-Route (Routing Header for IPv6)',
  44: 'IPv6-Frag (Fragment Header for IPv6)',
  46: 'RSVP (Resource Reservation Protocol)',
  47: 'GRE (Generic Routing Encapsulation)',
  50: 'ESP (Encapsulating Security Payload)',
  51: 'AH (Authentication Header)',
  58: 'ICMPv6 (ICMP for IPv6)',
  59: 'IPv6-NoNxt (No Next Header for IPv6)',
  60: 'IPv6-Opts (Destination Options for IPv6)',
  88: 'EIGRP (Enhanced Interior Gateway Routing Protocol)',
  89: 'OSPF (Open Shortest Path First)',
  103: 'PIM (Protocol Independent Multicast)',
  112: 'VRRP (Virtual Router Redundancy Protocol)',
  115: 'L2TP (Layer Two Tunneling Protocol)',
  132: 'SCTP (Stream Control Transmission Protocol)',
  135: 'Mobility (IPv6 Mobility)',
  137: 'MPLS-in-IP (MPLS in IP Encapsulation)',
};

export const DSCP_NAMES: Record<number, string> = {
  0: 'CS0 (Default)',
  8: 'CS1',
  10: 'AF11',
  12: 'AF12',
  14: 'AF13',
  16: 'CS2',
  18: 'AF21',
  20: 'AF22',
  22: 'AF23',
  24: 'CS3',
  26: 'AF31',
  28: 'AF32',
  30: 'AF33',
  32: 'CS4',
  34: 'AF41',
  36: 'AF42',
  38: 'AF43',
  40: 'CS5',
  46: 'EF (Expedited Forwarding)',
  48: 'CS6',
  56: 'CS7',
};

export const ECN_NAMES: Record<number, string> = {
  0: 'Not-ECT (Not ECN-Capable Transport)',
  1: 'ECT(1) (ECN-Capable Transport 1)',
  2: 'ECT(0) (ECN-Capable Transport 0)',
  3: 'CE (Congestion Experienced)',
};

export function parseIPv4(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 20) return null;

  const startOffset = reader.absoluteOffset;
  // Capture the full available span BEFORE reading the version/IHL octet: the
  // header-length check below must compare against the original length so a
  // legal zero-payload IPv4 packet (Total Length === Header Length) parses.
  const availableAtStart = reader.remaining;

  const verIhl = reader.readUint8();
  const version = verIhl >> 4;
  const ihl = verIhl & 0x0f;
  const headerLength = ihl * 4;

  if (version !== 4 || ihl < 5 || availableAtStart < headerLength) {
    return null;
  }

  // 1. Version & IHL
  reader.customField(
    'Version & Header Length',
    verIhl,
    `Version 4, Header Length: ${headerLength} bytes (${ihl})`,
    startOffset,
    1,
    {
      description: 'IPv4 版本号与头部长度 (以 4 字节为单位)',
      children: [
        {
          name: 'Version',
          value: version,
          displayValue: `IPv4 (${version})`,
          description: 'IP 协议版本号，固定为 4',
          offset: startOffset,
          length: 1,
          bitOffset: 0,
          bitLength: 4,
        },
        {
          name: 'Header Length (IHL)',
          value: ihl,
          displayValue: `${headerLength} bytes (${ihl} words)`,
          description: 'IP 头部长度 (32-bit 字数，最小为 5 即 20 字节)',
          offset: startOffset,
          length: 1,
          bitOffset: 4,
          bitLength: 4,
        },
      ],
    }
  );

  // 2. DSCP & ECN (TOS)
  const tosOffset = reader.absoluteOffset;
  const tos = reader.readUint8();
  const dscp = tos >> 2;
  const ecn = tos & 0x03;
  const dscpName = DSCP_NAMES[dscp] || `DSCP ${dscp}`;
  const ecnName = ECN_NAMES[ecn] || `ECN ${ecn}`;

  reader.customField(
    'Differentiated Services / TOS',
    tos,
    `${toHex(tos, 2)} (DSCP: ${dscpName}, ECN: ${ecnName})`,
    tosOffset,
    1,
    {
      description: '区分服务代码点 (DSCP) 及显式拥塞通知 (ECN)',
      children: [
        {
          name: 'DSCP (Differentiated Services Codepoint)',
          value: dscp,
          displayValue: `${dscpName} (${toHex(dscp, 2)})`,
          description: '服务质量 QoS 优先级分类',
          offset: tosOffset,
          length: 1,
          bitOffset: 0,
          bitLength: 6,
        },
        {
          name: 'ECN (Explicit Congestion Notification)',
          value: ecn,
          displayValue: ecnName,
          description: '网络拥塞显式通知标志',
          offset: tosOffset,
          length: 1,
          bitOffset: 6,
          bitLength: 2,
        },
      ],
    }
  );

  // 3. Total Length
  const totalLengthOffset = reader.absoluteOffset;
  const totalLength = reader.fieldUint16('Total Length', {
    displayValue: val => `${val} bytes (${toHex(val, 4)})`,
    description: 'IP 报文总长度 (包含头部和数据负载)',
  });

  // Total Length < Header Length 视为格式错误
  const lengthError = totalLength < headerLength;
  if (lengthError) {
    reader.customField(
      'Total Length Error',
      totalLength,
      `Total Length ${totalLength} < Header Length ${headerLength} bytes (malformed packet)`,
      totalLengthOffset,
      2,
      {
        description: 'IP 总长度小于头部长度, 报文格式非法',
        tags: ['Error'],
        isError: true,
      }
    );
  }

  // 4. Identification
  reader.fieldUint16('Identification', {
    displayValue: val => `${toHex(val, 4)} (${val})`,
    description: '分片标识符，用于重组同一分片的数据包',
  });

  // 5. Flags & Fragment Offset
  const flagsOffset = reader.absoluteOffset;
  const flagsAndFrag = reader.readUint16();
  const reservedFlag = (flagsAndFrag >> 15) & 0x01;
  const dfFlag = (flagsAndFrag >> 14) & 0x01;
  const mfFlag = (flagsAndFrag >> 13) & 0x01;
  const fragOffset = (flagsAndFrag & 0x1fff) * 8;

  const flagSummary = [
    dfFlag ? "Don't fragment (DF)" : '',
    mfFlag ? 'More fragments (MF)' : '',
  ]
    .filter(Boolean)
    .join(', ') || 'None';

  reader.customField(
    'Flags & Fragment Offset',
    flagsAndFrag,
    `Flags: ${toHex(flagsAndFrag >> 13, 2)} (${flagSummary}), Offset: ${fragOffset}`,
    flagsOffset,
    2,
    {
      description: '分片控制标志与分片偏移量',
      children: [
        {
          name: 'Reserved bit',
          value: reservedFlag,
          displayValue: `${reservedFlag} (${reservedFlag ? 'Set (Anomaly)' : 'Not set'})`,
          description: '保留位，必须为 0',
          offset: flagsOffset,
          length: 2,
          bitOffset: 0,
          bitLength: 1,
        },
        {
          name: "Don't Fragment (DF)",
          value: dfFlag,
          displayValue: dfFlag ? '1 (Set, Do not fragment)' : '0 (Not set, May fragment)',
          description: '不分片标志位',
          offset: flagsOffset,
          length: 2,
          bitOffset: 1,
          bitLength: 1,
        },
        {
          name: 'More Fragments (MF)',
          value: mfFlag,
          displayValue: mfFlag ? '1 (Set, More fragments follow)' : '0 (Not set, Last fragment)',
          description: '更多分片标志位',
          offset: flagsOffset,
          length: 2,
          bitOffset: 2,
          bitLength: 1,
        },
        {
          name: 'Fragment Offset',
          value: fragOffset,
          displayValue: `${fragOffset} bytes (${flagsAndFrag & 0x1fff} units of 8 bytes)`,
          description: '当前分片在原 IP 数据报中的字节偏移',
          offset: flagsOffset,
          length: 2,
          bitOffset: 3,
          bitLength: 13,
        },
      ],
    }
  );

  // 6. TTL
  reader.fieldUint8('Time to Live', {
    displayValue: val => `${val} hops`,
    description: '生存时间 (TTL)，经过每个路由器减 1，减至 0 则丢弃',
  });

  // 7. Protocol
  const protoOffset = reader.absoluteOffset;
  const protocol = reader.readUint8();
  const protoName = IP_PROTOCOLS[protocol] || `Unknown Protocol (${protocol})`;
  reader.customField(
    'Protocol',
    protocol,
    `${protoName} (${protocol})`,
    protoOffset,
    1,
    {
      description: '上层承载协议标识符 (RFC 790 / IANA Assigned Internet Protocol Numbers)',
    }
  );

  // 8. Header Checksum (覆盖整个头部)
  const checksumOffset = reader.absoluteOffset;
  const checksum = reader.readUint16();
  const headerRelStart = startOffset - reader.baseOffset;
  const headerBytes = reader.buffer.subarray(headerRelStart, headerRelStart + headerLength);
  const calculatedChecksum = calculateChecksum16(headerBytes);
  const isValidChecksum = calculatedChecksum === 0;

  reader.customField(
    'Header Checksum',
    checksum,
    `${toHex(checksum, 4)} [${isValidChecksum ? 'Correct' : 'Validation: ' + toHex(calculatedChecksum, 4)}]`,
    checksumOffset,
    2,
    {
      description: 'IPv4 头部校验和 (16-bit 补码求和反码)',
      tags: isValidChecksum ? ['Checksum OK'] : ['Checksum Error'],
      isError: !isValidChecksum,
    }
  );

  // 9. Source IP
  const srcIpOffset = reader.absoluteOffset;
  const srcIpBytes = reader.readBytes(4);
  const srcIp = bytesToIPv4(srcIpBytes);
  reader.customField('Source Address', srcIp, srcIp, srcIpOffset, 4, { description: '源 IPv4 地址' });

  // 10. Destination IP
  const dstIpOffset = reader.absoluteOffset;
  const dstIpBytes = reader.readBytes(4);
  const dstIp = bytesToIPv4(dstIpBytes);
  reader.customField('Destination Address', dstIp, dstIp, dstIpOffset, 4, { description: '目的 IPv4 地址' });

  // 11. IP Options (if IHL > 5), 逐项解码选项体
  if (ihl > 5) {
    const optionsLen = headerLength - 20;
    const optionsOffset = reader.absoluteOffset;
    const optionsEnd = optionsOffset + optionsLen;
    const optionFields: ParsedField[] = [];

    while (reader.absoluteOffset < optionsEnd && !reader.isEOF) {
      const optStart = reader.absoluteOffset;
      const optType = reader.readUint8();

      if (optType === 0) {
        optionFields.push({
          name: 'End of Option List (EOOL)',
          value: optType,
          displayValue: 'EOOL (0x00)',
          description: 'IP 选项列表结束',
          offset: optStart,
          length: 1,
        });
        const remainingPad = optionsEnd - reader.absoluteOffset;
        if (remainingPad > 0) {
          const padBytes = reader.readBytes(remainingPad);
          optionFields.push({
            name: 'Padding',
            value: toHex(padBytes.length, 2),
            displayValue: `${remainingPad} bytes of padding`,
            description: '填充对齐字节',
            offset: reader.absoluteOffset - remainingPad,
            length: remainingPad,
          });
        }
        break;
      } else if (optType === 1) {
        optionFields.push({
          name: 'No Operation (NOP)',
          value: optType,
          displayValue: 'NOP (0x01)',
          description: '空操作填充',
          offset: optStart,
          length: 1,
        });
      } else {
        if (reader.isEOF) break;
        const optLen = reader.readUint8();
        const safeOptLen = Math.max(2, optLen);
        const maxDataLen = Math.max(0, optionsEnd - reader.absoluteOffset);
        const dataLen = Math.min(reader.remaining, maxDataLen, safeOptLen - 2);
        const optData = reader.readBytes(dataLen);

        let optName = `Option ${optType}`;
        let optDesc = 'IP Option';
        let customDetail = '';
        const optDetailChildren: ParsedField[] = [
          {
            name: 'Option Type',
            value: optType,
            displayValue: `${toHex(optType, 2)}`,
            offset: optStart,
            length: 1,
          },
          {
            name: 'Option Length',
            value: optLen,
            displayValue: `${optLen} bytes`,
            offset: optStart + 1,
            length: 1,
          },
        ];

        if (optType === 148) {
          optName = 'Router Alert';
          optDesc = '路由器告警选项 (RFC 2113)';
          if (optData.length >= 2) {
            const alertVal = ((optData[0] ?? 0) << 8) | (optData[1] ?? 0);
            customDetail = alertVal === 0 ? ': Router shall examine packet (0)' : `: ${toHex(alertVal, 4)}`;
            optDetailChildren.push({
              name: 'Router Alert Value',
              value: alertVal,
              displayValue: alertVal === 0 ? '0 (Router shall examine packet)' : toHex(alertVal, 4),
              offset: optStart + 2,
              length: 2,
            });
          }
        } else if (optType === 7 || optType === 131 || optType === 137) {
          // Record Route (7) / Loose Source Route (131) / Strict Source Route (137): Pointer + IP 列表
          if (optType === 7) {
            optName = 'Record Route';
            optDesc = '记录路由选项';
          } else if (optType === 131) {
            optName = 'Loose Source Route (LSR)';
            optDesc = '宽松源路由';
          } else {
            optName = 'Strict Source Route (SSR)';
            optDesc = '严格源路由';
          }
          if (optData.length >= 1) {
            const routePointer = optData[0];
            optDetailChildren.push({
              name: 'Pointer',
              value: routePointer,
              displayValue: `Offset ${routePointer} (1-based, relative to option start)`,
              description: '指向下一个待写入路由槽位',
              offset: optStart + 2,
              length: 1,
            });
            const ipCount = Math.floor((optData.length - 1) / 4);
            for (let i = 0; i < ipCount; i++) {
              const ipStart = optStart + 3 + i * 4;
              const routeIp = bytesToIPv4(optData.subarray(1 + i * 4, 5 + i * 4));
              optDetailChildren.push({
                name: `Route Entry ${i + 1}`,
                value: routeIp,
                displayValue: routeIp,
                offset: ipStart,
                length: 4,
              });
            }
          }
        } else if (optType === 68) {
          // Timestamp (68, RFC 791 §3.1): Pointer (byte 2) + OFLW/FLG (byte 3) + 时间戳列表
          optName = 'Timestamp';
          optDesc = '时间戳选项';
          if (optData.length >= 2) {
            const tsPointer = optData[0] ?? 0;
            const oflwFlg = optData[1] ?? 0;
            const oflw = (oflwFlg >> 4) & 0x0f;
            const tsFlag = oflwFlg & 0x0f;
            optDetailChildren.push(
              {
                name: 'Pointer',
                value: tsPointer,
                displayValue: `Offset ${tsPointer} (1-based, relative to option start)`,
                offset: optStart + 2,
                length: 1,
              },
              {
                name: 'OFLW / FLG',
                value: oflwFlg,
                displayValue: `Overflow: ${oflw}, Flag: ${tsFlag}${tsFlag === 0 ? ' (timestamps only)' : tsFlag === 1 ? ' (IP + timestamp)' : tsFlag === 3 ? ' (prespecified IPs)' : ''}`,
                offset: optStart + 3,
                length: 1,
              }
            );
            const entryLen = tsFlag === 0 ? 4 : 8;
            const entryCount = Math.floor((optData.length - 2) / entryLen);
            for (let i = 0; i < entryCount; i++) {
              const entryStart = optStart + 4 + i * entryLen;
              const base = 2 + i * entryLen;
              if (tsFlag === 0) {
                const ts = (((optData[base] ?? 0) << 24) | ((optData[base + 1] ?? 0) << 16) | ((optData[base + 2] ?? 0) << 8) | (optData[base + 3] ?? 0)) >>> 0;
                optDetailChildren.push({
                  name: `Timestamp ${i + 1}`,
                  value: ts,
                  displayValue: `${ts} ms since midnight UTC`,
                  offset: entryStart,
                  length: 4,
                });
              } else {
                const ip = bytesToIPv4(optData.subarray(base, base + 4));
                const ts = (((optData[base + 4] ?? 0) << 24) | ((optData[base + 5] ?? 0) << 16) | ((optData[base + 6] ?? 0) << 8) | (optData[base + 7] ?? 0)) >>> 0;
                optDetailChildren.push({
                  name: `Timestamp Entry ${i + 1}`,
                  value: ts,
                  displayValue: `${ip}: ${ts} ms since midnight UTC`,
                  offset: entryStart,
                  length: 8,
                });
              }
            }
          }
        }

        const totalOptLen = 2 + dataLen;
        optionFields.push({
          name: optName,
          value: optType,
          displayValue: `${optName}${customDetail} (Length: ${optLen} bytes)`,
          description: optDesc,
          offset: optStart,
          length: totalOptLen,
          children: optDetailChildren,
        });
      }
    }

    reader.customField(
      'IP Options',
      optionsLen,
      `${optionsLen} bytes of options`,
      optionsOffset,
      optionsLen,
      {
        description: 'IPv4 可选字段与填充',
        children: optionFields,
      }
    );
  }

  // 更新上下文供上层解析器使用
  context.ipVersion = 4;
  context.srcIpBytes = srcIpBytes;
  context.dstIpBytes = dstIpBytes;
  context.ipProto = protocol;
  context.isFragment = fragOffset > 0;
  if (protocol === 6) context.transportProto = 'tcp';
  else if (protocol === 17) context.transportProto = 'udp';
  else if (protocol === 132) context.transportProto = 'sctp';

  // 非 MTU 探测错误等场景可保留字符串地址供 UI 使用
  context.metadata.ipSrc = srcIp;
  context.metadata.ipDst = dstIp;

  // 计算载荷: 严格按 Total Length 截取, 不越过捕获剩余字节
  const payloadLen = lengthError
    ? 0
    : Math.max(0, Math.min(totalLength - headerLength, reader.remaining));
  const payloadOffset = reader.absoluteOffset;
  const payload = reader.readBytes(payloadLen);

  // 关键: 非首片 (Fragment Offset > 0) 不携带上层协议头, 不再链上层解析
  const isNonFirstFragment = fragOffset > 0;
  if (isNonFirstFragment) {
    reader.customField(
      'Fragment Warning',
      fragOffset,
      `Non-first IPv4 fragment (offset ${fragOffset} bytes): upper-layer parsing suppressed, shown as Data / Payload (Fragment)`,
      flagsOffset,
      2,
      {
        description: '非首片分片不含上层协议头, 后续按分片数据处理',
        tags: ['Warning'],
      }
    );
  }

  // IP protocol 50 is shared by IPsec ESP and Huawei Xsec: an Xsec payload
  // starts with the 32-bit Extern Flag 255 (0x000000FF, see
  // parsers/network/xsec.ts), while ESP starts with a 4-byte SPI. When the
  // first four payload octets are 00 00 00 FF (and enough bytes exist for
  // the 12-byte Xsec header) hand the payload to the Xsec parser; every
  // other proto-50 payload stays ESP.
  const looksLikeXsec =
    protocol === 50 && payload.length >= 12 && payload[0] === 0x00 && payload[1] === 0x00 && payload[2] === 0x00 && payload[3] === 0xff;
  let nextProtocol: ProtocolRef | string | null = isNonFirstFragment
    ? null
    : { ns: 'ipproto', value: protocol };
  if (!isNonFirstFragment && looksLikeXsec) {
    nextProtocol = 'xsec';
  }

  return {
    id: `layer_ipv4_${startOffset}`,
    protocol: 'IPv4',
    layerCategory: 'Network',
    summary: `Internet Protocol Version 4, Src: ${srcIp}, Dst: ${dstIp}, Protocol: ${protoName}`,
    headerLength,
    offset: startOffset,
    length: headerLength + payload.length,
    fields: reader.fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset: payload.length > 0 ? payloadOffset : undefined,
    nextProtocol,
    color: '#0284c7',
    docKey: 'cd_feature_ip_message_format',
  };
}

// 注册 IPv4 解析器
registry.register('ipv4', parseIPv4, ['ip']);
registry.registerEtherType(0x0800, 'ipv4');
