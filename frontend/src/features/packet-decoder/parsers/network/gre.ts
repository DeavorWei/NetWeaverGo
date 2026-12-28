// frontend/src/features/packet-decoder/parsers/network/gre.ts
import type { ParsedLayer, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, calculateChecksum16, toHex } from '../../engine/utils';

export const GRE_PROTOCOLS: Record<number, string> = {
  0x0800: 'IPv4 (0x0800)',
  0x86dd: 'IPv6 (0x86dd)',
  0x8847: 'MPLS Unicast (0x8847)',
  0x8848: 'MPLS Multicast (0x8848)',
  0x6558: 'Transparent Ethernet Bridging (0x6558)',
  0x880b: 'PPP (0x880b)',
  0x22eb: 'ERSPAN Type III (0x22eb)',
  0x88be: 'ERSPAN Type II (0x88be)',
};

export function parseGRE(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 4) return null;

  const startOffset = reader.absoluteOffset;
  let checksumField: ParsedField | undefined;
  const flagsAndVer = reader.readUint16();

  const cFlag = (flagsAndVer >> 15) & 0x01; // Checksum Present
  const rFlag = (flagsAndVer >> 14) & 0x01; // Routing Present (RFC 1701)
  const kFlag = (flagsAndVer >> 13) & 0x01; // Key Present
  const sFlag = (flagsAndVer >> 12) & 0x01; // Sequence Number Present
  const strictRoute = (flagsAndVer >> 11) & 0x01; // Strict source route
  const recursion = (flagsAndVer >> 8) & 0x07; // Recursion control
  const version = flagsAndVer & 0x07; // Version (0 = RFC 2784/1701, 1 = PPTP)
  // RFC 2637 PPTP GRE v1: A 标志位于字节 1 的最高位 (0x0080)
  const aFlag = version === 1 ? ((flagsAndVer & 0x0080) >> 7) & 0x01 : 0;

  const flagSummary = [
    cFlag ? 'C' : '',
    rFlag ? 'R' : '',
    kFlag ? 'K' : '',
    sFlag ? 'S' : '',
    aFlag ? 'A' : '',
  ].filter(Boolean).join('') || 'None';

  // 1. Flags & Version
  reader.customField(
    'Flags and Version',
    flagsAndVer,
    `${toHex(flagsAndVer, 4)} (Flags: ${flagSummary}, Version: ${version})`,
    startOffset,
    2,
    {
      description: 'GRE 标志与版本号',
      children: [
        {
          name: 'Checksum Present (C)',
          value: cFlag,
          displayValue: cFlag ? '1 (Checksum and Offset present)' : '0 (Not present)',
          offset: startOffset,
          length: 2,
          bitOffset: 0,
          bitLength: 1,
        },
        {
          name: 'Routing Present (R)',
          value: rFlag,
          displayValue: rFlag ? '1 (Routing present)' : '0 (Not present)',
          offset: startOffset,
          length: 2,
          bitOffset: 1,
          bitLength: 1,
        },
        {
          name: 'Key Present (K)',
          value: kFlag,
          displayValue: kFlag ? '1 (Key present)' : '0 (Not present)',
          offset: startOffset,
          length: 2,
          bitOffset: 2,
          bitLength: 1,
        },
        {
          name: 'Sequence Number Present (S)',
          value: sFlag,
          displayValue: sFlag ? '1 (Sequence Number present)' : '0 (Not present)',
          offset: startOffset,
          length: 2,
          bitOffset: 3,
          bitLength: 1,
        },
        {
          name: 'Strict Source Route (s)',
          value: strictRoute,
          displayValue: `${strictRoute}`,
          offset: startOffset,
          length: 2,
          bitOffset: 4,
          bitLength: 1,
        },
        {
          name: 'Recursion Control',
          value: recursion,
          displayValue: `${recursion}`,
          offset: startOffset,
          length: 2,
          bitOffset: 5,
          bitLength: 3,
        },
        ...(version === 0
          ? [
              {
                name: 'Reserved0 (RFC 2784)',
                value: (flagsAndVer >> 3) & 0x0fff,
                displayValue: `${(flagsAndVer >> 3) & 0x0fff} (bits 1-12; bits 1-5 must be 0, bits 6-12 reserved and ignored on receipt)`,
                description: 'RFC 2784 Reserved0 (12 bits): 发送时必须置 0, 非 0 的位 1-5 导致报文被丢弃',
                offset: startOffset,
                length: 2,
                bitOffset: 1,
                bitLength: 12,
              },
              {
                name: 'Flags (RFC 1701)',
                value: (flagsAndVer >>> 3) & 0x1f,
                displayValue: `${(flagsAndVer >>> 3) & 0x1f} (5-bit Flags, must be 0)`,
                description: 'RFC 1701 5-bit Flags 预留字段, 当前必须设为 0',
                offset: startOffset,
                length: 2,
                bitOffset: 8,
                bitLength: 5,
              },
            ]
          : []),
        {
          name: 'Acknowledgement Present (A)',
          value: aFlag,
          displayValue: aFlag ? '1 (Ack Number present, PPTP)' : '0 (Not present)',
          offset: startOffset,
          length: 2,
          bitOffset: 8,
          bitLength: 1,
        },
        ...(version === 1
          ? [
              {
                name: 'Flags (RFC 1701) / Reserved',
                value: (flagsAndVer >> 3) & 0x0f,
                displayValue: `${(flagsAndVer >> 3) & 0x0f} (4-bit Flags/Reserved in PPTP GRE v1, must be 0)`,
                description: 'RFC 1701 Flags 在 PPTP v1 中剩余 4 bit, 当前必须置 0',
                offset: startOffset,
                length: 2,
                bitOffset: 9,
                bitLength: 4,
              },
            ]
          : []),
        {
          name: 'Version',
          value: version,
          displayValue: version === 0 ? 'GRE (0)' : version === 1 ? 'Enhanced GRE / PPTP (1)' : `${version}`,
          offset: startOffset,
          length: 2,
          bitOffset: 13,
          bitLength: 3,
        },
      ],
    }
  );

  // 2. Protocol Type
  const protoOffset = reader.absoluteOffset;
  const protocolType = reader.readUint16();
  const protoName = GRE_PROTOCOLS[protocolType] || toHex(protocolType, 4);

  reader.customField('Protocol Type', protocolType, `${protoName}`, protoOffset, 2, {
    description: '封装的内部有效载荷协议 EtherType',
  });

  // 3. Optional Checksum and Offset (C 或 R 置位时存在)
  if (cFlag || rFlag) {
    if (reader.remaining >= 4) {
      reader.fieldUint16('Checksum', {
        displayValue: val => toHex(val, 4),
        description: 'GRE 校验和',
      });
      checksumField = reader.fields[reader.fields.length - 1];
      reader.fieldUint16('Offset / Reserved', {
        displayValue: val => `${val} (${toHex(val, 4)})`,
        description: '偏移量或保留字段',
      });
    }
  }

  // 4. Optional Key / PPTP Payload Length + Call ID
  if (kFlag) {
    if (reader.remaining >= 4) {
      if (version === 1) {
        reader.fieldUint16('Payload Length', { description: 'PPTP 载荷长度' });
        reader.fieldUint16('Call ID', { description: 'PPTP 会话 Call ID' });
      } else {
        reader.fieldUint32('Key', {
          displayValue: val => `${toHex(val, 8)} (${val})`,
          description: 'GRE 隧道密钥 (Key / NVGRE VSID)',
        });
      }
    }
  }

  // 5. Optional Sequence Number
  if (sFlag) {
    if (reader.remaining >= 4) {
      reader.fieldUint32('Sequence Number', {
        displayValue: val => `${val} (${toHex(val, 8)})`,
        description: 'GRE 数据包序列号',
      });
    }
  }

  // 6. Optional Ack Number (RFC 2637 PPTP GRE v1, A=1)
  if (aFlag) {
    if (reader.remaining >= 4) {
      reader.fieldUint32('Acknowledgement Number', {
        displayValue: val => `${val} (${toHex(val, 8)})`,
        description: 'PPTP GRE 确认号 (RFC 2637)',
      });
    }
  }

  // 7. RFC 1701 Source Route Entry (SRE) 列表 (R=1 且版本 0)
  if (rFlag && version === 0) {
    const sreListStart = reader.absoluteOffset;
    const sreChildren: ParsedField[] = [];
    let sreCount = 0;
    while (reader.remaining >= 4 && sreCount < 16) {
      const sreStart = reader.absoluteOffset;
      const addrFamily = reader.readUint16();
      const sreOffset = reader.readUint8();
      const sreLen = reader.readUint8();
      if (sreLen === 0) {
        sreChildren.push({
          name: 'SRE Termination',
          value: addrFamily,
          displayValue: `AF: ${addrFamily}, Length: 0 (SRE list terminated)`,
          offset: sreStart,
          length: 4,
        });
        sreCount++;
        break;
      }
      if (reader.remaining < sreLen) break;
      const routingInfo = reader.readBytes(sreLen);
      sreChildren.push({
        name: `SRE ${sreCount} (AF ${addrFamily})`,
        value: bytesToHex(routingInfo),
        displayValue: `AF: ${addrFamily}, Offset: ${sreOffset}, Length: ${sreLen}`,
        offset: sreStart,
        length: 4 + routingInfo.length,
        children: [
          { name: 'Address Family', value: addrFamily, displayValue: toHex(addrFamily, 4), offset: sreStart, length: 2 },
          { name: 'SRE Offset', value: sreOffset, displayValue: `${sreOffset}`, offset: sreStart + 2, length: 1 },
          { name: 'SRE Length', value: sreLen, displayValue: `${sreLen} bytes`, offset: sreStart + 3, length: 1 },
          { name: 'Routing Information', value: bytesToHex(routingInfo), displayValue: bytesToHex(routingInfo), offset: sreStart + 4, length: routingInfo.length },
        ],
      });
      sreCount++;
    }
    if (sreChildren.length > 0) {
      reader.customField('Source Route Entries (SRE)', sreCount, `${sreChildren.length} SRE(s)`, sreListStart, reader.absoluteOffset - sreListStart, {
        description: 'RFC 1701 Source Route Entry 列表',
        children: sreChildren,
      });
    }
  }

  // ERSPAN Type II (0x88be, S=1 时携带 8B ERSPAN 头) / Type III (0x22eb, 12B 固定头 + 可选 8B 平台子头)
  let erspanDispatchesEth = false;
  if (version === 0 && protocolType === 0x88be) {
    if (sFlag && reader.remaining >= 8) {
      const erspanOff = reader.absoluteOffset;
      const erspanHdr = reader.readBytes(8);
      reader.customField('ERSPAN Type II Header', bytesToHex(erspanHdr), `8 bytes (${bytesToHex(erspanHdr)})`, erspanOff, 8, {
        description: 'ERSPAN Type II encapsulation header',
      });
    }
    erspanDispatchesEth = true;
  } else if (version === 0 && protocolType === 0x22eb && reader.remaining >= 12) {
    const erspanOff = reader.absoluteOffset;
    const erspanHdr = reader.readBytes(12);
    const hasPlatformSub = ((erspanHdr[11] ?? 0) & 0x01) !== 0;
    if (hasPlatformSub && reader.remaining >= 8) {
      const subHdr = reader.readBytes(8);
      reader.customField('ERSPAN Type III Header + Platform Subheader', bytesToHex(erspanHdr), `20 bytes (B=1, Platform Subheader: ${bytesToHex(subHdr)})`, erspanOff, 20, {
        description: 'ERSPAN Type III header (12B) + optional platform-specific subheader (8B)',
      });
    } else {
      reader.customField('ERSPAN Type III Header', bytesToHex(erspanHdr), `12 bytes (${bytesToHex(erspanHdr)})`, erspanOff, 12, {
        description: 'ERSPAN Type III encapsulation header',
      });
    }
    erspanDispatchesEth = true;
  }

  const headerLength = reader.absoluteOffset - startOffset;
  const payload = reader.readRemaining();
  const payloadOffset = reader.absoluteOffset - payload.length;

  // RFC 1071: when C=1 the checksum covers the GRE header + payload (with the
  // Checksum field itself included for verification: a valid packet sums to 0).
  const warnings: string[] = [];
  if (cFlag) {
    if (checksumField) {
      const startRel = startOffset - reader.baseOffset;
      const endRel = reader.absoluteOffset - reader.baseOffset;
      const greBytes = reader.buffer.subarray(startRel, endRel);
      const calc = calculateChecksum16(greBytes);
      const valid = calc === 0;
      checksumField.checksumStatus = valid ? 'valid' : 'invalid';
      checksumField.isError = !valid;
      checksumField.tags = [...(checksumField.tags ?? []), valid ? 'Checksum OK' : 'Checksum Error'];
      checksumField.displayValue = `${checksumField.displayValue ?? ''} [${valid ? 'Correct' : 'Validation: ' + toHex(calc, 4)}]`;
      if (!valid) {
        warnings.push(`GRE checksum validation failed (RFC 1071 over GRE header + payload recomputed ${toHex(calc, 4)})`);
      }
    } else if (reader.truncated) {
      warnings.push('GRE Checksum Present (C=1) is set but the checksum field is truncated');
    }
  }

  // 下一层协议: 类型化 ProtocolRef, TEB / ERSPAN -> ethernet, PPTP -> ppp
  let nextProtocol: ProtocolRef | string | null = { ns: 'ethertype', value: protocolType };
  if (version === 1) {
    nextProtocol = 'ppp';
  } else if (protocolType === 0x6558 || erspanDispatchesEth) {
    nextProtocol = 'ethernet';
  } else if (protocolType === 0x880b) {
    nextProtocol = 'ppp';
  }

  return {
    id: `layer_gre_${startOffset}`,
    protocol: 'GRE',
    layerCategory: 'Network',
    summary: `Generic Routing Encapsulation, Protocol: ${protoName}`,
    headerLength,
    offset: startOffset,
    length: headerLength + payload.length,
    fields: reader.fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset: payload.length > 0 ? payloadOffset : undefined,
    nextProtocol,
    color: '#8b5cf6',
    docKey: 'cd_feature_gre_message_format',
    truncated: reader.truncated ? true : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

// 注册 GRE
registry.register('gre', parseGRE);
registry.registerIpProto(47, 'gre');
