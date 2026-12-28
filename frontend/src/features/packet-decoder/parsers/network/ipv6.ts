// frontend/src/features/packet-decoder/parsers/network/ipv6.ts
// IPv6 (RFC 8200) parser with full extension-header chain decoding:
// Hop-by-Hop / Destination Options (RFC 8200 + Huawei BIERv6 / IFIT options),
// Routing (incl. SRH Type 4 with TLVs, RFC 8754), Fragment (RFC 8200),
// AH (RFC 4302) and Mobility (RFC 6275). 6to4 detection, strict payload slicing.
import type { ParsedLayer, ParseContext, ParsedField, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv6, toHex } from '../../engine/utils';
import { IP_PROTOCOLS, DSCP_NAMES, ECN_NAMES } from './ipv4';
import {
  IFIT_DOH_OPTION_TYPE,
  IFIT_SRH_TLV_TYPE,
  parseIfitDohOption,
  parseIfitHeaderBlock,
} from '../application/ifit';

type NextRef = ProtocolRef | string | null;

/** Safe byte access (the project compiles with noUncheckedIndexedAccess). */
const at = (bs: Uint8Array, i: number): number => bs[i] ?? 0;

const IPV6_EXT_HEADERS = new Set<number>([0, 43, 44, 51, 60, 135]);
const MAX_EXT_CHAIN = 32;
const BIERV6_BSL_BITS: Record<number, number> = { 1: 64, 2: 128, 3: 256, 4: 512, 5: 1024 };
/** Huawei BIERv6 doc reserves BSL values 0/4/5 (only 1/2/3 are supported). */
function bierBslReservedHint(bsl: number): boolean {
  return bsl === 0 || bsl === 4 || bsl === 5;
}

const SRH_TLV_TYPES: Record<number, string> = {
  0: 'Pad1',
  4: 'PadN',
  5: 'HMAC TLV (RFC 8754)',
  130: 'IFIT TLV (Huawei)',
};

const MOBILITY_TYPES: Record<number, string> = {
  0: 'Binding Refresh Request (BRR)',
  1: 'Home Test Init (HoTI)',
  2: 'Care-of Test Init (CoTI)',
  3: 'Binding Update (BU)',
  4: 'Binding Acknowledgement (BA)',
  5: 'Binding Error (BE)',
  32: 'Mobile Prefix Solicitation',
  33: 'Mobile Prefix Advertisement',
};

function nextHeaderName(proto: number): string {
  const named = IP_PROTOCOLS[proto];
  return named ? `${named.split(' ')[0]} (${proto})` : `Unknown (${proto})`;
}

/** Next-header dispatch: 59/143/4/41 have special targets. */
function resolveNext(currentProto: number): NextRef {
  if (currentProto === 59) return null; // IPv6 No Next Header
  if (currentProto === 143) return 'ethernet'; // SRv6 Ethernet (RFC 8986)
  if (currentProto === 4) return 'ipv4';
  if (currentProto === 41) return 'ipv6';
  return { ns: 'ipproto', value: currentProto };
}

/**
 * Decode one HBH/Destination-Options TLV option (bounded by the options sub-reader).
 */
function parseOption(reader: PacketReader, optStart: number, isHopByHop: boolean): ParsedField {
  const optType = reader.readUint8();
  if (optType === 0x00) {
    return {
      name: 'Pad1 Option',
      value: 0,
      displayValue: 'Pad1 (0x00)',
      description: '1-byte padding option (RFC 8200 Section 4.2)',
      offset: optStart,
      length: 1,
    };
  }
  if (reader.remaining < 1) {
    return {
      name: `IPv6 Option (${toHex(optType, 2)})`,
      value: optType,
      displayValue: `Option ${toHex(optType, 2)} (truncated: missing Length byte)`,
      description: 'IPv6 option is truncated before its Length byte',
      offset: optStart,
      length: 1,
      isError: true,
      tags: ['Truncated'],
    };
  }
  const optLen = reader.readUint8();
  const optData = reader.createSubReader(optLen).readRemaining();
  const common = { offset: optStart, length: 2 + optData.length, value: optType };

  if (optType === 0x01) {
    return {
      name: 'PadN Option',
      displayValue: `PadN (0x01), ${optData.length + 2} bytes`,
      description: 'Multi-byte padding option (RFC 8200 Section 4.2)',
      ...common,
    };
  }

  if (optType === 0x05 && optData.length >= 2) {
    const value = (at(optData, 0) << 8) | at(optData, 1);
    const alert = value === 0 ? 'MLD (0)' : value === 1 ? 'RSVP (1)' : value === 2 ? 'Active Networks (2)' : `Unknown (${value})`;
    return {
      name: 'Router Alert Option',
      displayValue: `Router Alert (0x05): ${alert}`,
      description: 'Router Alert (RFC 2711); routers must examine this packet',
      children: [
        { name: 'Router Alert Value', value, displayValue: alert, offset: optStart + 2, length: 2 },
      ],
      ...common,
    };
  }

  if (optType === 0xc2 && optData.length >= 4) {
    const jumbo = ((at(optData, 0) << 24) | (at(optData, 1) << 16) | (at(optData, 2) << 8) | at(optData, 3)) >>> 0;
    return {
      name: 'Jumbo Payload Option',
      displayValue: `Jumbo Payload (0xC2): ${jumbo} bytes`,
      description: 'Jumbograms (RFC 2675); real IP length > 65535',
      children: [
        { name: 'Jumbo Payload Length', value: jumbo, displayValue: `${jumbo} bytes`, offset: optStart + 2, length: 4 },
      ],
      ...common,
    };
  }

  if (optType === 0x7a || optType === 0x3e || optType === 0x70) {
    // Huawei BIERv6 HBH/DOH option: full BIERv6 header (cd_feature_bierv6_1_message_format).
    if (optData.length >= 12) {
      const w = (b: number): number => ((at(optData, b) << 24) | (at(optData, b + 1) << 16) | (at(optData, b + 2) << 8) | at(optData, b + 3)) >>> 0;
      const word1 = w(0);
      const word2 = w(4);
      const word3 = w(8);
      const biftId = word1 >>> 12;
      const biftBsl = (biftId >>> 16) & 0x0f;
      const subDomain = (biftId >>> 8) & 0xff;
      const setId = biftId & 0xff;
      const tc = (word1 >>> 9) & 0x07;
      const sBit = (word1 >>> 8) & 0x01;
      const ttl = word1 & 0xff;
      const nibble = (word2 >>> 28) & 0x0f;
      const ver = (word2 >>> 24) & 0x0f;
      const bsl = (word2 >>> 20) & 0x0f;
      const entropy = word2 & 0xfffff;
      const oam = (word3 >>> 30) & 0x03;
      const rsv = (word3 >>> 28) & 0x03;
      const dscp = (word3 >>> 22) & 0x3f;
      const proto = (word3 >>> 16) & 0x3f;
      const bfirId = word3 & 0xffff;
      const bslBits = BIERV6_BSL_BITS[bsl] ?? null;
      const expectedBsBytes = bslBits !== null ? bslBits / 8 : null;
      const bitString = expectedBsBytes !== null && expectedBsBytes <= optData.length - 12
        ? optData.subarray(12, 12 + expectedBsBytes)
        : optData.subarray(12);
      const protoName = proto === 4 ? 'IPv4' : proto === 6 ? 'IPv6' : proto === 3 ? 'Ethernet' : proto === 0 ? 'fixed 0 (reserved in BIERv6)' : `Proto ${proto}`;
      const children: ParsedField[] = [
        {
          name: 'BIFT-ID',
          value: biftId,
          displayValue: `${biftId} (${toHex(biftId, 5)}): BSL=${biftBsl}, Sub-Domain=${subDomain}, Set ID=${setId}`,
          offset: optStart + 2,
          length: 4,
          bitOffset: 0,
          bitLength: 20,
          children: [
            { name: 'BSL', value: biftBsl, displayValue: `${biftBsl}`, offset: optStart + 2, length: 4, bitOffset: 0, bitLength: 4 },
            { name: 'Sub-Domain', value: subDomain, displayValue: `${subDomain}`, offset: optStart + 2, length: 4, bitOffset: 4, bitLength: 8 },
            { name: 'Set ID', value: setId, displayValue: `${setId}`, offset: optStart + 2, length: 4, bitOffset: 12, bitLength: 8 },
          ],
        },
        { name: 'Traffic Class (TC)', value: tc, displayValue: `${tc}`, offset: optStart + 2, length: 4, bitOffset: 20, bitLength: 3 },
        { name: 'S bit', value: sBit, displayValue: `${sBit}`, offset: optStart + 2, length: 4, bitOffset: 23, bitLength: 1 },
        { name: 'TTL', value: ttl, displayValue: `${ttl}`, offset: optStart + 2, length: 4, bitOffset: 24, bitLength: 8 },
        { name: 'Nibble', value: nibble, displayValue: `${toHex(nibble, 1)} (Huawei BIERv6: fixed 0 / reserved; RFC 8296 BIER nibble = 5)`, offset: optStart + 6, length: 4, bitOffset: 0, bitLength: 4 },
        { name: 'Ver', value: ver, displayValue: `${ver}`, offset: optStart + 6, length: 4, bitOffset: 4, bitLength: 4 },
        { name: 'BitString Length (BSL)', value: bsl, displayValue: `${bslBits !== null ? bslBits : 'Reserved'} bits (BSL=${bsl})${bierBslReservedHint(bsl) ? ' [reserved by Huawei BIERv6 doc]' : ''}`, offset: optStart + 6, length: 4, bitOffset: 8, bitLength: 4 },
        { name: 'Entropy', value: entropy, displayValue: `${toHex(entropy, 5)}`, offset: optStart + 6, length: 4, bitOffset: 12, bitLength: 20 },
        { name: 'OAM', value: oam, displayValue: `${oam}`, offset: optStart + 10, length: 4, bitOffset: 0, bitLength: 2 },
        { name: 'Rsv', value: rsv, displayValue: `${rsv} (must be 0)`, offset: optStart + 10, length: 4, bitOffset: 2, bitLength: 2 },
        { name: 'DSCP', value: dscp, displayValue: `${dscp}`, offset: optStart + 10, length: 4, bitOffset: 4, bitLength: 6 },
        { name: 'Proto', value: proto, displayValue: `${protoName} (${proto})`, offset: optStart + 10, length: 4, bitOffset: 10, bitLength: 6 },
        { name: 'BFIR-ID', value: bfirId, displayValue: `${bfirId}`, offset: optStart + 10, length: 4, bitOffset: 16, bitLength: 16 },
        { name: 'BitString', value: bytesToHex(bitString), displayValue: bytesToHex(bitString), offset: optStart + 14, length: bitString.length },
      ];
      if (bierBslReservedHint(bsl)) {
        children.push({
          name: 'BSL Reserved Hint',
          value: bsl,
          displayValue: `BSL=${bsl} is reserved/unsupported by the Huawei BIERv6 document (supported: 1=64, 2=128, 3=256 bits)`,
          offset: optStart + 6,
          length: 4,
          bitOffset: 8,
          bitLength: 4,
          tags: ['Warning'],
        });
      }
      return {
        name: 'BIERv6 Option',
        displayValue: `BIERv6 Option (${toHex(optType, 2)}): BIFT-ID ${biftId} (BSL=${biftBsl}, Sub-Domain=${subDomain}, Set ID=${setId}), BSL ${bslBits ?? 'reserved'} bits, BFIR-ID ${bfirId}`,
        description: 'BIERv6 option (BIERv6 header inside IPv6 extension option, cd_feature_bierv6_1_message_format)',
        children,
        ...common,
      };
    }
    return {
      name: 'BIERv6 Option',
      displayValue: `BIERv6 Option (${toHex(optType, 2)}), ${optData.length} bytes`,
      ...common,
    };
  }

  if (optType === IFIT_DOH_OPTION_TYPE) {
    // Huawei IFIT DOH option (cd_feature_ifit_message Section 3): 12-byte
    // option data = FlowMonID/L/D/R/R/HTI, NodeMonID/F/P/T/Rsv, Ext FM Type, Reserved.
    const ifitDoh = parseIfitDohOption(optData, optStart + 2);
    return {
      name: 'IFIT DOH Option',
      displayValue: optLen === 12 ? ifitDoh.summary : `${ifitDoh.summary} (declared ${optLen} bytes)`,
      description: 'Huawei IFIT in-situ flow telemetry DOH option (0x12, cd_feature_ifit_message)',
      children: ifitDoh.fields.length > 0 ? ifitDoh.fields : undefined,
      ...common,
    };
  }

  if ((optType === 0x1e || optType === 0x11) && isHopByHop) {
    // Huawei HBH Network Slicing Option (cd_feature_segment_routing_ipv6_message):
    // Flags (1B, MSB F=Force Slice Forwarding) + Reserved (3B) + Slice ID (4B).
    if (optData.length >= 8) {
      const flags = at(optData, 0);
      const reserved = (at(optData, 1) << 16) | (at(optData, 2) << 8) | at(optData, 3);
      const sliceId = ((at(optData, 4) << 24) | (at(optData, 5) << 16) | (at(optData, 6) << 8) | at(optData, 7)) >>> 0;
      const forceSlice = (flags >>> 7) & 0x01;
      const sliceChildren: ParsedField[] = [
        {
          name: 'Flags',
          value: flags,
          displayValue: `${toHex(flags, 2)} (F:${forceSlice})`,
          description: '切片选项标志位: 最高位 F = Force Slice Forwarding',
          offset: optStart + 2,
          length: 1,
          children: [
            {
              name: 'Force Slice Forwarding (F)',
              value: forceSlice,
              displayValue: `${forceSlice}`,
              offset: optStart + 2,
              length: 1,
              bitOffset: 0,
              bitLength: 1,
            },
          ],
        },
        { name: 'Reserved', value: reserved, displayValue: `${toHex(reserved, 6)} (24-bit reserved)`, offset: optStart + 3, length: 3 },
        { name: 'Slice ID', value: sliceId, displayValue: `${sliceId} (${toHex(sliceId, 8)})`, offset: optStart + 6, length: 4 },
      ];
      if (optData.length > 8) {
        const extra = optData.subarray(8);
        sliceChildren.push({ name: 'Padding / Extra Option Data', value: bytesToHex(extra), displayValue: `${extra.length} byte(s): ${bytesToHex(extra)}`, offset: optStart + 10, length: extra.length });
      }
      return {
        name: 'Huawei Network Slicing Option',
        displayValue: `Huawei Network Slicing Option (${toHex(optType, 2)}): Flags ${toHex(flags, 2)} (F=${forceSlice}), Slice ID ${sliceId}`,
        description: 'Huawei HBH 网络切片选项 (cd_feature_segment_routing_ipv6_message): Flags + Reserved + Slice ID + Padding Options',
        children: sliceChildren,
        ...common,
      };
    }
  }

  if ((optType === 0x1e || optType === 0x11) && !isHopByHop) {
    // Huawei DOH APN6 Option (cd_feature_segment_routing_ipv6_message):
    // APN-ID-Type(1) + Flags(1) + APN-Para-Type(2) + APN ID(4) + optional Intent(4)
    // + optional APN-Para (4B per parameter).
    if (optData.length >= 8) {
      const apnIdType = at(optData, 0);
      const flags = at(optData, 1);
      const paraType = (at(optData, 2) << 8) | at(optData, 3);
      const apnId = ((at(optData, 4) << 24) | (at(optData, 5) << 16) | (at(optData, 6) << 8) | at(optData, 7)) >>> 0;
      const apnChildren: ParsedField[] = [
        { name: 'APN-ID-Type', value: apnIdType, displayValue: `${apnIdType}`, offset: optStart + 2, length: 1, description: 'APN-ID 的类型' },
        { name: 'Flags', value: flags, displayValue: `${toHex(flags, 2)}`, offset: optStart + 3, length: 1, description: '当前未定义' },
        { name: 'APN-Para-Type', value: paraType, displayValue: `${toHex(paraType, 4)}`, offset: optStart + 4, length: 2, description: 'APN-Para 的类型 (带宽/时延/抖动/丢包率), 暂未使用' },
        { name: 'APN ID', value: apnId, displayValue: `${apnId} (${toHex(apnId, 8)})`, offset: optStart + 6, length: 4, description: '应用唯一对应的 APN 标识信息编号' },
      ];
      if (optData.length >= 12) {
        const intent = ((at(optData, 8) << 24) | (at(optData, 9) << 16) | (at(optData, 10) << 8) | at(optData, 11)) >>> 0;
        apnChildren.push({ name: 'Intent', value: intent, displayValue: `${intent} (${toHex(intent, 8)})`, offset: optStart + 10, length: 4, description: '可选: 向网络提出的一组意图需求' });
      }
      if (optData.length > 12) {
        const para = optData.subarray(12);
        apnChildren.push({ name: 'APN-Para', value: bytesToHex(para), displayValue: optData.length >= 16 ? `${optData.length - 12} bytes (${bytesToHex(para)})` : `${para.length} byte(s): ${bytesToHex(para)}`, offset: optStart + 14, length: para.length, description: '可选: 网络性能需求参数, 每个参数 4 字节' });
      }
      return {
        name: 'APN6 Option',
        displayValue: `APN6 Option (${toHex(optType, 2)}): APN-ID-Type ${apnIdType}, Flags ${toHex(flags, 2)}, APN ID ${apnId}, APN-Para-Type ${toHex(paraType, 4)}`,
        description: 'Huawei DOH APN6 选项: APN-ID-Type + Flags + APN-Para-Type + APN ID + optional Intent + APN-Para',
        children: apnChildren,
        ...common,
      };
    }
  }

  return {
    name: `IPv6 Option (${toHex(optType, 2)})`,
    displayValue: `Option ${toHex(optType, 2)} (Length: ${optLen})`,
    ...common,
  };
}

/** Hop-by-Hop (0) / Destination Options (60) header. */
function parseOptionsHeader(reader: PacketReader, ext: PacketReader, extOffset: number, isHopByHop: boolean, context: ParseContext): { next: number; length: number; jumboPayloadLength: number | null } {
  const next = ext.readUint8();
  const extLenUnits = ext.readUint8();
  const title = isHopByHop ? 'Hop-by-Hop Options Header' : 'Destination Options Header';
  const totalLen = Math.min((extLenUnits + 1) * 8, ext.length);
  const options = ext.createSubReader(Math.max(0, totalLen - 2));
  const optionFields: ParsedField[] = [];
  let guard = 0;
  // Options are Type/Length/Value except Pad1 (single byte), so a trailing
  // single-byte Pad1 is valid: loop while at least one byte remains.
  while (options.remaining >= 1 && guard++ < 64) {
    const optStart = extOffset + 2 + ((totalLen - 2) - options.remaining);
    optionFields.push(parseOption(options, optStart, isHopByHop));
  }
  if (options.remaining > 0) options.skip(options.remaining);

  const hasBier = optionFields.some((f) => f.name.startsWith('BIERv6'));
  if (hasBier) {
    context.metadata.hasBierv6 = true;
  }
  let jumboPayloadLength: number | null = null;
  for (const optField of optionFields) {
    if (optField.name === 'Jumbo Payload Option') {
      const jumboChild = optField.children?.find((c) => c.name === 'Jumbo Payload Length');
      if (jumboChild && typeof jumboChild.value === 'number') {
        jumboPayloadLength = jumboChild.value;
        context.metadata.jumboPayloadLength = jumboChild.value;
      }
    }
  }
  reader.customField(
    title,
    totalLen,
    `${title} (${totalLen} bytes, Next: ${nextHeaderName(next)})${hasBier ? ' [BIERv6]' : ''}`,
    extOffset,
    totalLen,
    {
      description: isHopByHop ? '逐跳选项扩展头 (RFC 8200 Section 4.3), 每个转发节点都要处理' : '目的选项扩展头 (RFC 8200 Section 4.6), 仅目的节点处理',
      children: [
        { name: 'Next Header', value: next, displayValue: nextHeaderName(next), offset: extOffset, length: 1 },
        { name: 'Header Ext Length', value: extLenUnits, displayValue: `${extLenUnits} (${totalLen} bytes total)`, offset: extOffset + 1, length: 1 },
        ...optionFields,
      ],
    },
  );
  return { next, length: totalLen, jumboPayloadLength };
}

/** Routing header (43) incl. SRH Type 4. */
function parseRoutingHeader(reader: PacketReader, ext: PacketReader, extOffset: number): { next: number; length: number; isSrh: boolean } {
  const next = ext.readUint8();
  const extLenUnits = ext.readUint8();
  const routingType = ext.readUint8();
  const segmentsLeft = ext.readUint8();
  const totalLen = Math.min((extLenUnits + 1) * 8, ext.length);
  const children: ParsedField[] = [
    { name: 'Next Header', value: next, displayValue: nextHeaderName(next), offset: extOffset, length: 1 },
    { name: 'Header Ext Length', value: extLenUnits, displayValue: `${extLenUnits} (${totalLen} bytes total)`, offset: extOffset + 1, length: 1 },
    { name: 'Routing Type', value: routingType, displayValue: routingType === 4 ? 'Segment Routing Header (SRH, Type 4)' : `Type ${routingType}`, offset: extOffset + 2, length: 1 },
    { name: 'Segments Left', value: segmentsLeft, displayValue: `${segmentsLeft}`, offset: extOffset + 3, length: 1 },
  ];

  if (routingType === 4 && ext.remaining >= 4) {
    // SRv6 Segment Routing Header (RFC 8754).
    const lastEntry = ext.readUint8();
    const flags = ext.readUint8();
    const tag = ext.readUint16();
    // FIX: number of segments = lastEntry + 1 (never derived from the total length).
    const segCount = Math.min(lastEntry + 1, Math.floor(ext.remaining / 16));
    const segOffsetBase = extOffset + 8;
    children.push(
      { name: 'Last Entry', value: lastEntry, displayValue: `${lastEntry} (Segment List size: ${lastEntry + 1})`, offset: extOffset + 4, length: 1 },
      { name: 'Flags', value: flags, displayValue: toHex(flags, 2), offset: extOffset + 5, length: 1 },
      { name: 'Tag', value: tag, displayValue: toHex(tag, 4), offset: extOffset + 6, length: 2 },
    );
    const segments: ParsedField[] = [];
    for (let i = 0; i < segCount; i++) {
      const segOffset = segOffsetBase + i * 16;
      const seg = bytesToIPv6(ext.readBytes(16));
      segments.push({
        name: `Segment[${i}]`,
        value: seg,
        displayValue: i === segmentsLeft ? `${seg}  <-- Active Segment` : seg,
        description: i === segmentsLeft ? '当前活动 Segment (Segments Left 指向)' : 'SRv6 Segment List 条目 (逆序排列)',
        offset: segOffset,
        length: 16,
      });
    }
    if (segments.length > 0) {
      children.push({
        name: 'Segment List',
        value: segments.length,
        displayValue: `${segments.length} segment(s)`,
        offset: segOffsetBase,
        length: segments.length * 16,
        children: segments,
      });
    }
    // SRH TLVs in the remaining bytes of the routing header. Pad1 is a
    // single byte with no Length field, so the loop must accept 1 remaining
    // byte and consume Pad1 without reading a Length octet.
    let guard = 0;
    while (ext.remaining >= 1 && guard++ < 32) {
      const tlvOffset = extOffset + (totalLen - ext.remaining);
      const tlvType = ext.readUint8();
      if (tlvType === 0) {
        children.push({
          name: 'SRH TLV: Pad1',
          value: 0,
          displayValue: 'Pad1 (Type 0, 1 byte)',
          description: 'SRH Pad1 TLV (RFC 8754 Section 2.4): one-byte padding, no Length field',
          offset: tlvOffset,
          length: 1,
        });
        continue;
      }
      if (ext.remaining < 1) {
        children.push({
          name: `SRH TLV: ${SRH_TLV_TYPES[tlvType] ?? `SRH TLV ${tlvType}`}`,
          value: tlvType,
          displayValue: `${SRH_TLV_TYPES[tlvType] ?? `SRH TLV ${tlvType}`} (Type ${tlvType}, truncated: missing Length byte)`,
          offset: tlvOffset,
          length: 1,
          isError: true,
          tags: ['Truncated'],
        });
        break;
      }
      const tlvLen = ext.readUint8();
      const tlvData = ext.createSubReader(tlvLen).readRemaining();
      const tlvName = SRH_TLV_TYPES[tlvType] ?? `SRH TLV ${tlvType}`;
      const tlvChildren: ParsedField[] = [];
      if (tlvType === 5 && tlvData.length >= 6) {
        // HMAC TLV (RFC 8754 section 2.1.2): 2B D-bit/Reserved + 4B HMAC Key ID + HMAC Value.
        const dByte = at(tlvData, 0);
        const hmacKeyId = ((at(tlvData, 2) << 24) | (at(tlvData, 3) << 16) | (at(tlvData, 4) << 8) | at(tlvData, 5)) >>> 0;
        tlvChildren.push(
          { name: 'D-bit / Reserved', value: dByte, displayValue: `D-bit: ${(dByte >>> 7) & 1}, Reserved: ${toHex(dByte & 0x7f, 2)}`, offset: tlvOffset + 2, length: 2 },
          { name: 'HMAC Key ID', value: hmacKeyId, displayValue: `${hmacKeyId} (${toHex(hmacKeyId, 8)})`, offset: tlvOffset + 4, length: 4 },
          { name: 'HMAC Value', value: bytesToHex(tlvData.subarray(6)), displayValue: bytesToHex(tlvData.subarray(6)), offset: tlvOffset + 8, length: tlvData.length - 6 },
        );
      } else if (tlvType === IFIT_SRH_TLV_TYPE) {
        // Huawei IFIT SRH TLV (cd_feature_ifit_message Section 2): 2B Rsv then
        // the shared FIH (+ optional FIEH + metadata) block from ifit.ts.
        const ifit = parseIfitHeaderBlock(new PacketReader(tlvData, tlvOffset + 2), { rsvBytes: 2 });
        if (ifit) {
          tlvChildren.push(...ifit.fields);
        } else if (tlvData.length > 0) {
          tlvChildren.push({
            name: 'IFIT Data',
            value: bytesToHex(tlvData),
            displayValue: bytesToHex(tlvData),
            offset: tlvOffset + 2,
            length: tlvData.length,
          });
        }
      }
      children.push({
        name: `SRH TLV: ${tlvName}`,
        value: tlvType,
        displayValue: `${tlvName} (Type ${tlvType}, Length ${tlvLen})`,
        description: 'SRH TLV (RFC 8754 Section 2.4 / Huawei IFIT OAM TLV)',
        offset: tlvOffset,
        length: 2 + tlvData.length,
        children: tlvChildren.length > 0 ? tlvChildren : undefined,
      });
    }
  } else if (ext.remaining > 0) {
    const rest = ext.readRemaining();
    children.push({ name: 'Routing Type Specific Data', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: extOffset + 4, length: rest.length });
  }

  reader.customField(
    'IPv6 Routing Header',
    routingType,
    `Routing Header (Type: ${routingType}${routingType === 4 ? ', SRv6 SRH' : ''}, Segments Left: ${segmentsLeft})`,
    extOffset,
    totalLen,
    {
      description: 'IPv6 路由扩展头 / SRv6 Segment Routing Header (RFC 8754)',
      children,
    },
  );
  return { next, length: totalLen, isSrh: routingType === 4 };
}

/** Fragment header (44): 8 fixed bytes. */
function parseFragmentHeader(reader: PacketReader, ext: PacketReader, extOffset: number): { next: number; length: number; offset: number; more: boolean } {
  const next = ext.readUint8();
  const reservedByte = ext.readUint8(); // Reserved: shown with its real byte value
  const fragOffsetFlags = ext.readUint16();
  const fragOffset = (fragOffsetFlags >> 3) * 8;
  const more = (fragOffsetFlags & 0x01) === 1;
  const id = ext.readUint32();
  reader.customField(
    'IPv6 Fragment Header',
    id,
    `Fragment Header (Offset: ${fragOffset} bytes, More: ${more ? 'Yes' : 'No'}, Id: ${toHex(id, 8)})`,
    extOffset,
    8,
    {
      description: 'IPv6 分片扩展头 (RFC 8200 Section 4.5), 固定 8 字节',
      children: [
        { name: 'Next Header', value: next, displayValue: nextHeaderName(next), offset: extOffset, length: 1 },
        { name: 'Reserved', value: reservedByte, displayValue: toHex(reservedByte, 2), description: '保留字段 (8 bit), 发送方必须置 0, 接收方忽略', offset: extOffset + 1, length: 1 },
        { name: 'Fragment Offset', value: fragOffset, displayValue: `${fragOffset} bytes (unit ${fragOffsetFlags >> 3})`, offset: extOffset + 2, length: 2, bitOffset: 0, bitLength: 13 },
        { name: 'Res', value: (fragOffsetFlags >> 1) & 0x03, displayValue: `${(fragOffsetFlags >> 1) & 0x03}`, offset: extOffset + 2, length: 2, bitOffset: 13, bitLength: 2 },
        { name: 'M (More Fragments)', value: more ? 1 : 0, displayValue: more ? '1 (More fragments follow)' : '0 (Last fragment)', offset: extOffset + 2, length: 2, bitOffset: 15, bitLength: 1 },
        { name: 'Identification', value: id, displayValue: `${toHex(id, 8)} (${id})`, offset: extOffset + 4, length: 4 },
      ],
    },
  );
  return { next, length: 8, offset: fragOffset, more };
}

/** Authentication Header (51) inline in the IPv6 chain. */
function parseAhInline(reader: PacketReader, ext: PacketReader, extOffset: number): { next: number; length: number; warnings: string[]; truncated: boolean; malformed: boolean } {
  const next = ext.readUint8();
  const payloadLenField = ext.readUint8();
  // AH length is (Payload Len + 2) * 4 octets. For IPv6 it must also be a
  // multiple of 8 octets (RFC 4302 Section 2.2). Keep both the declared value
  // (for validation) and the clamped value (for bounded field ranges).
  const declaredLen = (payloadLenField + 2) * 4;
  const totalLen = Math.min(declaredLen, ext.length);
  const malformedLength = declaredLen < 12 || declaredLen % 8 !== 0;
  const truncated = declaredLen > ext.length;
  const end = extOffset + ext.length;
  // Callers guarantee ext.length >= 8, so Reserved + SPI always fit.
  const reserved = ext.readUint16();
  const spi = ext.readUint32();
  // Sequence Number: only bytes that belong to AH and are actually present.
  const seqOffset = Math.min(extOffset + 8, end);
  const seqLen = Math.max(0, Math.min(4, totalLen - 8, ext.remaining));
  const seqBytes = ext.createSubReader(seqLen).readRemaining();
  let seq = 0;
  for (let i = 0; i < seqBytes.length; i++) {
    seq = (seq | ((seqBytes[i] ?? 0) << (24 - i * 8))) >>> 0;
  }
  // ICV starts after the 12-byte fixed header and is limited by both the
  // declared AH length and the remaining bytes.
  const icvOffset = Math.min(extOffset + 12, end);
  const icvLen = totalLen >= 12 ? Math.max(0, Math.min(totalLen - 12, ext.remaining)) : 0;
  const icv = ext.createSubReader(icvLen).readRemaining();
  // Report at least the 12-byte fixed header when present, never past ext.length.
  const ahLen = Math.min(Math.max(totalLen, 12), ext.length);
  const warnings: string[] = [];
  if (malformedLength) {
    warnings.push(`IPv6 AH Payload Length implies ${declaredLen} bytes (must be >= 12 and a multiple of 8 for IPv6)`);
  }
  if (truncated) {
    warnings.push(`IPv6 AH declares ${declaredLen} bytes but only ${ext.length} byte(s) are present (truncated)`);
  }
  reader.customField(
    'Authentication Header (AH)',
    spi,
    `AH (SPI: ${toHex(spi, 8)}, Seq: ${seq}, Next: ${nextHeaderName(next)})${malformedLength ? ' [invalid length]' : ''}`,
    extOffset,
    ahLen,
    {
      description: 'IPSec 认证头 (RFC 4302)',
      isError: malformedLength || undefined,
      tags: malformedLength ? ['Error'] : undefined,
      children: [
        { name: 'Next Header', value: next, displayValue: nextHeaderName(next), offset: extOffset, length: 1 },
        { name: 'Payload Length', value: payloadLenField, displayValue: `${payloadLenField} (${totalLen} bytes total)`, offset: extOffset + 1, length: 1 },
        { name: 'Reserved', value: reserved, displayValue: toHex(reserved, 4), offset: extOffset + 2, length: 2 },
        { name: 'Security Parameters Index (SPI)', value: spi, displayValue: `${toHex(spi, 8)} (${spi})`, offset: extOffset + 4, length: 4 },
        { name: 'Sequence Number', value: seq, displayValue: `${seq}`, offset: seqOffset, length: seqLen },
        { name: 'Integrity Check Value (ICV)', value: bytesToHex(icv), displayValue: icv.length > 0 ? `${bytesToHex(icv)} (${icv.length} bytes)` : '(absent)', offset: icvOffset, length: icv.length },
      ],
    },
  );
  return { next, length: ahLen, warnings, truncated, malformed: malformedLength };
}

/** Mobility header (135). */
function parseMobilityHeader(reader: PacketReader, ext: PacketReader, extOffset: number): { next: number; length: number } {
  const next = ext.readUint8();
  const hdrLen = ext.readUint8();
  const mhType = ext.readUint8();
  ext.readUint8(); // Reserved
  const checksum = ext.readUint16();
  const totalLen = Math.min((hdrLen + 1) * 8, ext.length);
  const dataLen = Math.max(0, totalLen - 6);
  const data = ext.createSubReader(Math.min(dataLen, ext.remaining)).readRemaining();
  reader.customField(
    'IPv6 Mobility Header',
    mhType,
    `Mobility Header (Type: ${mhType} ${MOBILITY_TYPES[mhType] ?? ''}, Checksum: ${toHex(checksum, 4)})`,
    extOffset,
    totalLen,
    {
      description: 'IPv6 移动性扩展头 (RFC 6275)',
      children: [
        { name: 'Payload Proto', value: next, displayValue: nextHeaderName(next), offset: extOffset, length: 1 },
        { name: 'Header Len', value: hdrLen, displayValue: `${hdrLen} (${totalLen} bytes)`, offset: extOffset + 1, length: 1 },
        { name: 'MH Type', value: mhType, displayValue: `${MOBILITY_TYPES[mhType] ?? `Type ${mhType}`} (${mhType})`, offset: extOffset + 2, length: 1 },
        { name: 'Reserved', value: 0, displayValue: toHex(0, 2), offset: extOffset + 3, length: 1 },
        { name: 'Checksum', value: checksum, displayValue: toHex(checksum, 4), offset: extOffset + 4, length: 2 },
        { name: 'Message Data', value: bytesToHex(data), displayValue: `${data.length} bytes`, offset: extOffset + 6, length: data.length },
      ],
    },
  );
  return { next, length: totalLen };
}

/**
 * IPv6 parser.
 */
export function parseIPv6(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 40) return null;

  const startOffset = reader.absoluteOffset;
  const vtcFlow = reader.readUint32();
  if (vtcFlow >>> 28 !== 6) return null;

  const trafficClass = (vtcFlow >>> 20) & 0xff;
  const dscp = trafficClass >> 2;
  const ecn = trafficClass & 0x03;
  const flowLabel = vtcFlow & 0xfffff;
  const dscpName = DSCP_NAMES[dscp] ?? `DSCP ${dscp}`;
  const ecnName = ECN_NAMES[ecn] ?? `ECN ${ecn}`;

  reader.customField(
    'Version, Traffic Class, Flow Label',
    vtcFlow,
    `Version: 6, TC: ${toHex(trafficClass, 2)} (${dscpName}, ${ecnName}), Flow: ${toHex(flowLabel, 5)}`,
    startOffset,
    4,
    {
      description: 'IPv6 报文头第 1 个 32-bit 字: 版本号 (4b)、通信类别 (8b)、流标签 (20b)',
      children: [
        { name: 'Version', value: 6, displayValue: 'IPv6 (6)', description: 'IP 协议版本号, 固定为 6', offset: startOffset, length: 4, bitOffset: 0, bitLength: 4 },
        {
          name: 'Traffic Class',
          value: trafficClass,
          displayValue: `${toHex(trafficClass, 2)} (DSCP: ${dscpName}, ECN: ${ecnName})`,
          description: '通信类别 (对应 IPv4 TOS/DSCP/ECN)',
          offset: startOffset,
          length: 4,
          bitOffset: 4,
          bitLength: 8,
          children: [
            { name: 'DSCP', value: dscp, displayValue: dscpName, offset: startOffset, length: 4, bitOffset: 4, bitLength: 6 },
            { name: 'ECN', value: ecn, displayValue: ecnName, offset: startOffset, length: 4, bitOffset: 10, bitLength: 2 },
          ],
        },
        { name: 'Flow Label', value: flowLabel, displayValue: `${toHex(flowLabel, 5)} (${flowLabel})`, description: '流标签, 用于标识属于特定流的数据包以进行 QoS 加速转发', offset: startOffset, length: 4, bitOffset: 12, bitLength: 20 },
      ],
    },
  );

  const payloadLength = reader.fieldUint16('Payload Length', {
    displayValue: (v) => `${v} bytes (${toHex(v, 4)})`,
    description: '有效载荷长度 (紧跟 40 字节基本头部之后的数据长度, 包含扩展头和上层协议)',
  });

  const initialNextHeader = reader.fieldUint8('Next Header', {
    displayValue: (v) => nextHeaderName(v),
    description: '下一个头部类型 (指明紧接在基本头后的扩展头或传输层协议)',
  });

  reader.fieldUint8('Hop Limit', {
    displayValue: (v) => `${v} hops`,
    description: '跳数限制 (对应 IPv4 TTL, 每转发一次减 1, 为 0 则丢弃)',
  });

  const srcIpBytes = reader.readBytes(16);
  const dstIpBytes = reader.readBytes(16);
  const srcIp = bytesToIPv6(srcIpBytes);
  const dstIp = bytesToIPv6(dstIpBytes);
  reader.customField('Source Address', srcIp, srcIp, startOffset + 8, 16, { description: '源 IPv6 地址 (128 bits)' });
  reader.customField('Destination Address', dstIp, dstIp, startOffset + 24, 16, { description: '目的 IPv6 地址 (128 bits)' });

  // Extension header chain. Every header is bounded by its own sub-reader.
  let currentProto = initialNextHeader;
  let headerLength = 40;
  let isNonFirstFragment = false;
  let fragmentCount = 0;
  let chainCount = 0;
  const warnings: string[] = [];
  let jumboPayloadLength: number | null = null;
  let hasSrh = false;
  let extTruncated = false;
  let inlineAhError = false;

  while (IPV6_EXT_HEADERS.has(currentProto) && reader.remaining >= 8 && chainCount++ < MAX_EXT_CHAIN) {
    const extOffset = reader.absoluteOffset;
    const probe = reader.fork(8);
    const extLenUnits = probe.peekUint8(1);
    // AH (51) encodes its length in 32-bit words minus 2 ((len + 2) * 4);
    // the Fragment header (44) is always exactly 8 bytes (byte 1 is Reserved,
    // never a length); every other extension header uses 8-octet units.
    const declared = currentProto === 51
      ? (extLenUnits + 2) * 4
      : currentProto === 44
        ? 8
        : (extLenUnits + 1) * 8;
    if (declared < 8) break;
    const totalLen = Math.min(declared, reader.remaining);
    if (declared > reader.remaining) {
      extTruncated = true;
      warnings.push(`${nextHeaderName(currentProto)} extension header declares ${declared} bytes but only ${reader.remaining} byte(s) are present (truncated)`);
    }
    const ext = reader.createSubReader(totalLen);

    if (currentProto === 0 || currentProto === 60) {
      const r = parseOptionsHeader(reader, ext, extOffset, currentProto === 0, context);
      currentProto = r.next;
      headerLength += r.length;
      if (r.jumboPayloadLength !== null) jumboPayloadLength = r.jumboPayloadLength;
    } else if (currentProto === 43) {
      const r = parseRoutingHeader(reader, ext, extOffset);
      currentProto = r.next;
      headerLength += r.length;
      if (r.isSrh) hasSrh = true;
    } else if (currentProto === 44) {
      fragmentCount++;
      const r = parseFragmentHeader(reader, ext, extOffset);
      if (r.offset > 0) isNonFirstFragment = true;
      currentProto = r.next;
      headerLength += r.length;
    } else if (currentProto === 51) {
      const r = parseAhInline(reader, ext, extOffset);
      currentProto = r.next;
      headerLength += r.length;
      if (r.truncated) extTruncated = true;
      if (r.malformed) inlineAhError = true;
      warnings.push(...r.warnings);
    } else {
      const r = parseMobilityHeader(reader, ext, extOffset);
      currentProto = r.next;
      headerLength += r.length;
    }
  }

  // Update the shared context.
  if (isNonFirstFragment) {
    context.isFragment = true; // mid-fragment bytes are never a valid upper-layer header
  }
  const encapsulatedInIPv4 = context.ipVersion === 4;
  const outerIpProto = context.ipProto;
  context.ipVersion = 6;
  context.srcIpBytes = new Uint8Array(srcIpBytes);
  context.dstIpBytes = new Uint8Array(dstIpBytes);
  context.srcIp = srcIp;
  context.dstIp = dstIp;
  context.ipProto = currentProto;
  context.metadata.ipSrc = srcIp;
  context.metadata.ipDst = dstIp;

  // Payload strictly bounded by the declared payload length. Payload Length 0
  // is only meaningful together with the HBH Jumbo Payload option; without it
  // the payload is empty (never swallow trailing bytes).
  const effectivePayloadLength = payloadLength > 0 ? payloadLength : (jumboPayloadLength ?? 0);
  const expectedPayload = Math.max(0, effectivePayloadLength - (headerLength - 40));
  const availablePayload = reader.remaining;
  const payloadTruncated = expectedPayload > availablePayload;
  if (payloadTruncated) {
    warnings.push(
      `IPv6 payload length ${effectivePayloadLength} declares ${expectedPayload} payload byte(s) after extension headers, but only ${availablePayload} byte(s) are present (truncated)`,
    );
    reader.customField(
      'Payload Length Truncation Warning',
      payloadLength,
      `Declared payload requires ${expectedPayload} byte(s) after extension headers, only ${availablePayload} captured`,
      startOffset + 4,
      2,
      {
        description: 'IPv6 Payload Length 声明的载荷超过实际捕获字节数, 报文被截断',
        tags: ['Warning'],
        isError: true,
      },
    );
  }
  const payloadLen = Math.min(expectedPayload, availablePayload);
  const payloadOffset = reader.absoluteOffset;
  const payload = reader.readBytes(payloadLen);

  // 6to4: IPv6-in-IPv4 carried with IP protocol 41 whose src or dst starts
  // with 2002::/16. Generic IP-in-IP (protocol 4) is NOT 6to4 even if the
  // inner IPv6 address happens to use the 2002::/16 prefix.
  const is6to4 =
    encapsulatedInIPv4 &&
    outerIpProto === 41 &&
    ((srcIpBytes[0] === 0x20 && srcIpBytes[1] === 0x02) || (dstIpBytes[0] === 0x20 && dstIpBytes[1] === 0x02));

  if (isNonFirstFragment) {
    warnings.push('Non-first IPv6 fragment: upper-layer parsing suppressed (mid-fragment bytes are not a valid protocol header)');
    reader.customField(
      'Fragment Warning',
      isNonFirstFragment,
      'Non-first IPv6 fragment: upper-layer parsing suppressed, shown as Data / Payload (Fragment)',
      startOffset,
      1,
      {
        description: '非首片分片不含上层协议头, 后续按分片数据处理',
        tags: ['Warning'],
      },
    );
  }
  if (fragmentCount > 1) {
    warnings.push(`${fragmentCount} Fragment headers chained in one packet (malformed)`);
  }

  let nextProtocol: NextRef = isNonFirstFragment ? null : resolveNext(currentProto);
  // IP protocol 50 is shared by ESP and Huawei Xsec; Xsec over IPv6 (e.g.
  // EVPN L3VPNv6 over SRv6, cd_feature_xsec_format) starts with the 32-bit
  // Extern Flag 255 (0x000000FF) followed by SPI and Sequence Number.
  if (
    !isNonFirstFragment &&
    currentProto === 50 &&
    payload.length >= 12 &&
    payload[0] === 0x00 && payload[1] === 0x00 && payload[2] === 0x00 && payload[3] === 0xff
  ) {
    nextProtocol = 'xsec';
  }

  return {
    id: `layer_ipv6_${startOffset}`,
    protocol: 'IPv6',
    layerCategory: 'Network',
    summary: `Internet Protocol Version 6, Src: ${srcIp}, Dst: ${dstIp}, Next Header: ${IP_PROTOCOLS[currentProto] ?? `Protocol ${currentProto}`}${is6to4 ? ', 6to4 tunnel' : ''}`,
    headerLength,
    offset: startOffset,
    length: headerLength + payload.length,
    fields: reader.fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset: payload.length > 0 ? payloadOffset : undefined,
    nextProtocol,
    docKey: hasSrh
      ? 'cd_feature_segment_routing_ipv6_message'
      : is6to4
        ? 'cd_feature_6to4_message_format'
        : 'cd_feature_ipv6_message_format',
    color: '#38bdf8',
    truncated: extTruncated || payloadTruncated || reader.truncated ? true : undefined,
    isError: inlineAhError || undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

// Registration.
registry.register('ipv6', parseIPv6, ['ip6']);
registry.registerEtherType(0x86dd, 'ipv6');
registry.registerIpProto(41, 'ipv6'); // IPv6 in IPv4 / 6to4 encapsulation
registry.registerPppProto(0x0057, 'ipv6');
