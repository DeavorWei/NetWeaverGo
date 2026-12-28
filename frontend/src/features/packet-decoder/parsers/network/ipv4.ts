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
  10: 'BBN-RCC-MON (BBN RCC Monitoring)',
  11: 'NVP-II (Network Voice Protocol)',
  12: 'PUP (PARC Universal Packet)',
  13: 'ARGUS (ARGUS)',
  14: 'EMCON (EMCON)',
  15: 'XNET (Cross Net Debugger)',
  16: 'CHAOS (Chaos)',
  17: 'UDP (User Datagram Protocol)',
  18: 'MUX (Multiplexing)',
  19: 'DCN-MEAS (DCN Measurement Subsystems)',
  20: 'HMP (Host Monitoring Protocol)',
  21: 'PRM (Packet Radio Measurement)',
  22: 'XNS-IDP (XEROX NS IDP)',
  23: 'TRUNK-1 (Trunk-1)',
  24: 'TRUNK-2 (Trunk-2)',
  25: 'LEAF-1 (Leaf-1)',
  26: 'LEAF-2 (Leaf-2)',
  27: 'RDP (Reliable Data Protocol)',
  28: 'IRTP (Internet Reliable Transaction Protocol)',
  29: 'ISO-TP4 (ISO Transport Protocol Class 4)',
  30: 'NETBLT (Bulk Data Transfer Protocol)',
  31: 'MFE-NSP (MFE Network Services Protocol)',
  32: 'MERIT-INP (MERIT Internodal Protocol)',
  33: 'DCCP (Datagram Congestion Control Protocol)',
  34: '3PC (Third Party Connect Protocol)',
  35: 'IDPR (Inter-Domain Policy Routing Protocol)',
  36: 'XTP (XTP)',
  37: 'DDP (Datagram Delivery Protocol)',
  38: 'IDPR-CMTP (IDPR Control Message Transport Protocol)',
  39: 'TP++ (TP++ Transport Protocol)',
  40: 'IL (IL Transport Protocol)',
  41: 'IPv6 (IPv6 Encapsulation / 6to4)',
  42: 'SDRP (Source Demand Routing Protocol)',
  43: 'IPv6-Route (Routing Header for IPv6)',
  44: 'IPv6-Frag (Fragment Header for IPv6)',
  45: 'IDRP (Inter-Domain Routing Protocol)',
  46: 'RSVP (Resource Reservation Protocol)',
  47: 'GRE (Generic Routing Encapsulation)',
  48: 'DSR (Dynamic Source Routing Protocol)',
  49: 'BNA (Border Gateway Protocol)',
  50: 'ESP (Encapsulating Security Payload)',
  51: 'AH (Authentication Header)',
  52: 'I-NLSP (Integrated Net Layer Security Protocol)',
  53: 'SWIPE (IP with Encryption)',
  54: 'NARP (NBMA Address Resolution Protocol)',
  55: 'MOBILE (Min-IPv4 / IP Mobility)',
  56: 'TLSP (Transport Layer Security Protocol)',
  57: 'SKIP (Simple Key-Management for Internet Protocols)',
  58: 'ICMPv6 (ICMP for IPv6)',
  59: 'IPv6-NoNxt (No Next Header for IPv6)',
  60: 'IPv6-Opts (Destination Options for IPv6)',
  61: 'any host internal protocol',
  62: 'CFTP (CFTP)',
  63: 'any local network',
  64: 'SAT-EXPAK (SATNET and Backroom EXPAK)',
  65: 'KRYPTOLAN (Kryptolan)',
  66: 'RVD (MIT Remote Virtual Disk Protocol)',
  67: 'IPPC (Internet Pluribus Packet Core)',
  68: 'any distributed file system',
  69: 'SAT-MON (SATNET Monitoring)',
  70: 'VISA (VISA Protocol)',
  71: 'IPCV (Internet Packet Core Utility)',
  72: 'CPNX (Computer Protocol Network Executive)',
  73: 'CPHB (Computer Protocol Heart Beat)',
  74: 'WSN (Wang Span Network)',
  75: 'PVP (Packet Video Protocol)',
  76: 'BR-SAT-MON (Backroom SATNET Monitoring)',
  77: 'SUN-ND (SUN ND PROTOCOL-Temporary)',
  78: 'WB-MON (WIDEBAND Monitoring)',
  79: 'WB-EXPAK (WIDEBAND EXPAK)',
  80: 'ISO-IP (ISO Internet Protocol)',
  81: 'VMTP (VMTP)',
  82: 'SECURE-VMTP (SECURE-VMTP)',
  83: 'VINES (VINES)',
  84: 'TTP (Transaction Transport Protocol)',
  85: 'NSFNET-IGP (NSFNET-IGP)',
  86: 'DGP (Dissimilar Gateway Protocol)',
  87: 'TCF (TCF)',
  97: 'ETHERIP (Ethernet-within-IP Encapsulation)',
  88: 'EIGRP (Enhanced Interior Gateway Routing Protocol)',
  89: 'OSPF (Open Shortest Path First)',
  90: 'Sprite-RPC (Sprite RPC Protocol)',
  91: 'LARP (Locus Address Resolution Protocol)',
  92: 'MTP (Multicast Transport Protocol)',
  93: 'AX.25 (AX.25 Frames)',
  94: 'IPIP (IP-within-IP Encapsulation Protocol)',
  95: 'MICP (Mobile Internetworking Control Protocol)',
  96: 'SCC-SP (Semaphore Communications Sec. Protocol)',
  98: 'ENCAP (ENCAP)',
  99: 'any private encryption scheme',
  100: 'GMTP (GMTP)',
  101: 'IFMP (Ipsilon Flow Management Protocol)',
  102: 'PNNI (PNNI over IP)',
  103: 'PIM (Protocol Independent Multicast)',
  104: 'ARIS (ARIS)',
  105: 'SCPS (SCPS)',
  106: 'QNX (QNX)',
  107: 'A/N (Active Networks)',
  108: 'IPComp (IP Payload Compression Protocol)',
  109: 'SNP (Sitara Networks Protocol)',
  110: 'Compaq-Peer (Compaq Peer Protocol)',
  111: 'IPX-in-IP (IPX in IP)',
  112: 'VRRP (Virtual Router Redundancy Protocol)',
  113: 'PGM (PGM Reliable Transport Protocol)',
  114: 'any 0-hop protocol',
  115: 'L2TP (Layer Two Tunneling Protocol)',
  116: 'DDX (D-II Data Exchange)',
  117: 'IATP (Interactive Agent Transfer Protocol)',
  118: 'STP (Schedule Transfer Protocol)',
  119: 'SRP (SpectraLink Radio Protocol)',
  120: 'UTI (UTI)',
  121: 'SMP (Simple Message Protocol)',
  122: 'SM (Simple Multicast Protocol)',
  123: 'PTP (Performance Transparency Protocol)',
  124: 'ISIS over IPv4',
  125: 'FIRE (FIRE)',
  126: 'CRTP (Combat Radio Transport Protocol)',
  127: 'CRUDP (Combat Radio User Datagram)',
  128: 'SSCOPMCE (SSCOPMCE)',
  129: 'IPLT (IPLT)',
  130: 'SPS (Secure Packet Shield)',
  131: 'PIPE (Private IP Encapsulation within IP)',
  132: 'SCTP (Stream Control Transmission Protocol)',
  133: 'FC (Fibre Channel)',
  134: 'RSVP-E2E-IGNORE (RSVP-E2E-IGNORE)',
  135: 'Mobility (IPv6 Mobility)',
  136: 'UDPLite (User Datagram Protocol Lite)',
  137: 'MPLS-in-IP (MPLS in IP Encapsulation)',
  138: 'manet (MANET Protocols)',
  139: 'HIP (Host Identity Protocol)',
  140: 'Shim6 (Shim6 Protocol)',
  141: 'WESP (Wrapped Encapsulating Security Payload)',
  142: 'ROHC (Robust Header Compression)',
  143: 'Ethernet (SRv6 / BIERv6)',
  144: 'AGGFRAG (Aggregation and Fragmentation for ESP)',
  145: 'NSH (Network Service Header)',
  146: 'Homa (Homa)',
  147: 'BIT-EMU (BIT-EMU)',
  253: 'Use for experimentation and testing',
  254: 'Use for experimentation and testing',
  255: 'Reserved',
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
        } else if (optType === 130) {
          // Security option (RFC 1108 / Huawei IPv4 option table): SSS (2B),
          // CCC (2B), HHH (2B), TCC (3B); total option length is 11 bytes.
          optName = 'Security';
          optDesc = '安全和处理限制选项 (RFC 1108)';
          if (optData.length >= 9) {
            const sss = ((optData[0] ?? 0) << 8) | (optData[1] ?? 0);
            const ccc = ((optData[2] ?? 0) << 8) | (optData[3] ?? 0);
            const hhh = ((optData[4] ?? 0) << 8) | (optData[5] ?? 0);
            const tcc = ((optData[6] ?? 0) << 16) | ((optData[7] ?? 0) << 8) | (optData[8] ?? 0);
            customDetail = `: SSS=${toHex(sss, 4)}, CCC=${toHex(ccc, 4)}, HHH=${toHex(hhh, 4)}, TCC=${toHex(tcc, 6)}`;
            optDetailChildren.push(
              {
                name: 'Security (SSS)',
                value: sss,
                displayValue: `${toHex(sss, 4)}`,
                description: '安全域 (Security)',
                offset: optStart + 2,
                length: 2,
              },
              {
                name: 'Compartments (CCC)',
                value: ccc,
                displayValue: `${toHex(ccc, 4)}`,
                description: '分隔域 (Compartments), 未分隔时为 0',
                offset: optStart + 4,
                length: 2,
              },
              {
                name: 'Handling Restrictions (HHH)',
                value: hhh,
                displayValue: `${toHex(hhh, 4)}`,
                description: '操作限制域 (Handling Restrictions)',
                offset: optStart + 6,
                length: 2,
              },
              {
                name: 'Transmission Control Code (TCC)',
                value: tcc,
                displayValue: `${toHex(tcc, 6)}`,
                description: '传输控制码 (Transmission Control Code)',
                offset: optStart + 8,
                length: 3,
              },
            );
          }
        } else if (optType === 136) {
          // Stream ID option: fixed 2-byte Stream ID after Type + Length.
          optName = 'Stream ID Option';
          optDesc = '流标识选项 (RFC 791)';
          if (optData.length >= 2) {
            const streamId = ((optData[0] ?? 0) << 8) | (optData[1] ?? 0);
            customDetail = `: Stream ID ${streamId} (${toHex(streamId, 4)})`;
            optDetailChildren.push({
              name: 'Stream ID',
              value: streamId,
              displayValue: `${streamId} (${toHex(streamId, 4)})`,
              description: 'SATNET 流标识符',
              offset: optStart + 2,
              length: 2,
            });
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

  // 计算载荷: 严格按 Total Length 截取, 不越过捕获剩余字节;
  // 声明长度大于实际剩余字节时标记截断并给出 warning。
  const declaredPayloadLen = lengthError ? 0 : totalLength - headerLength;
  const availableForPayload = reader.remaining;
  const payloadTruncated = declaredPayloadLen > availableForPayload;
  const payloadLen = Math.max(0, Math.min(declaredPayloadLen, availableForPayload));
  const warnings: string[] = [];
  if (payloadTruncated) {
    const missing = declaredPayloadLen - availableForPayload;
    warnings.push(
      `IPv4 Total Length ${totalLength} declares ${declaredPayloadLen} payload byte(s), but only ${availableForPayload} byte(s) remain (${missing} byte(s) truncated)`,
    );
    reader.customField(
      'Truncation Warning',
      totalLength,
      `Total Length ${totalLength} exceeds the captured packet by ${missing} byte(s) (truncated)`,
      totalLengthOffset,
      2,
      {
        description: 'IP 总长度声明的载荷超过实际捕获字节数, 报文被截断',
        tags: ['Warning'],
        isError: true,
      },
    );
  }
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
    truncated: payloadTruncated || reader.truncated ? true : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

// 注册 IPv4 解析器
registry.register('ipv4', parseIPv4, ['ip']);
registry.registerEtherType(0x0800, 'ipv4');
