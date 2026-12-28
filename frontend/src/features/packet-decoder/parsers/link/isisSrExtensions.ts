// frontend/src/features/packet-decoder/parsers/link/isisSrExtensions.ts
// Pure helper module for IS-IS SR-MPLS / SRv6 / BIERv6 TLVs:
//   cd_feature_segment_routing_message_ISIS   (TLV 242 Router Capability, TLV 149 SID/Label Binding)
//   cd_feature_segment_routing_ipv6_message_1 (TLV 27 SRv6 Locator, RFC 9352)
//   cd_feature_bierv6_2_message_format        (BIER Info Sub-TLV 32 + BIERv6 sub-sub-TLVs)
// PURE HELPERS ONLY: no registry side effects. isis.ts imports
// parseIsisSrTlv / parseIsisPrefixSubTlvs / parseIsisAdjSubTlvs on merge.
import type { ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { bytesToHex, bytesToIPv4, bytesToIPv6, toHex } from '../../engine/utils';

/** Result of parsing one IS-IS SR TLV value. */
export interface IsisSrTlvResult {
  name: string;
  fields: ParsedField[];
  /** Suggested Huawei docKey for the enclosing layer. */
  docKeyHint?: string;
}

/** Sub-TLV / sub-sub-TLV parse result (fields + optional docKey hint). */
export interface IsisSubTlvsResult {
  fields: ParsedField[];
  docKeyHint?: string;
}

const SR_ALGORITHMS: Record<number, string> = {
  0: 'SPF (0)',
  1: 'Strict-SPF (1)',
};

/** Common SRv6 endpoint behavior codes (RFC 8986 / IANA SRv6 Endpoint Behaviors; BIERv6 End.BIER). */
const SRV6_BEHAVIORS: Record<number, string> = {
  1: 'End',
  2: 'End (PSP)',
  3: 'End (USP)',
  4: 'End (PSP & USP)',
  5: 'End.X',
  6: 'End.X (PSP)',
  7: 'End.X (USP)',
  8: 'End.X (PSP & USP)',
  9: 'End.T',
  10: 'End.T (PSP)',
  11: 'End.T (USP)',
  12: 'End.T (PSP & USP)',
  13: 'End.B6.Insert',
  14: 'End.B6.Encaps',
  15: 'End.BM',
  16: 'End.DX6',
  17: 'End.DX4',
  18: 'End.DT6',
  19: 'End.DT4',
  20: 'End.DT46',
  21: 'End.DX2',
  22: 'End.DX2V',
  23: 'End.DT2U',
  24: 'End.DT2M',
  28: 'End (USD)',
  29: 'End (PSP & USD)',
  30: 'End (USP & USD)',
  31: 'End (PSP, USP & USD)',
  32: 'End.X (USD)',
  33: 'End.X (PSP & USD)',
  34: 'End.X (USP & USD)',
  35: 'End.X (PSP, USP & USD)',
  36: 'End.T (USD)',
  37: 'End.T (PSP & USD)',
  38: 'End.T (USP & USD)',
  39: 'End.T (PSP, USP & USD)',
  62: 'End.BIER (BIERv6)',
};

/** Prefix-SID flags (RFC 8667 Section 2.1): R / N / P / E / V / L. */
const PREFIX_SID_FLAGS: { name: string; mask: number }[] = [
  { name: 'R (Re-advertised)', mask: 0x80 },
  { name: 'N (Node SID)', mask: 0x40 },
  { name: 'P (No-PHP)', mask: 0x20 },
  { name: 'E (Explicit-NULL)', mask: 0x10 },
  { name: 'V (Value / label)', mask: 0x08 },
  { name: 'L (Local)', mask: 0x04 },
];

/** Adj-SID flags (RFC 8667 Section 2.2): F / B / V / L / S / P. */
const ADJ_SID_FLAGS: { name: string; mask: number }[] = [
  { name: 'F (Address-family)', mask: 0x80 },
  { name: 'B (Backup)', mask: 0x40 },
  { name: 'V (Value / label)', mask: 0x20 },
  { name: 'L (Local)', mask: 0x10 },
  { name: 'S (Set)', mask: 0x08 },
  { name: 'P (Persistent)', mask: 0x04 },
];

/** SID/Label Binding flags (RFC 8667 Section 2.4.1): F / M / S / D / A (there is no W flag). */
const BINDING_FLAGS: { name: string; mask: number }[] = [
  { name: 'F (Address family: 0 IPv4 / 1 IPv6)', mask: 0x80 },
  { name: 'M (Mirror context)', mask: 0x40 },
  { name: 'S (Flooded across domain)', mask: 0x20 },
  { name: 'D (Leaked L2->L1)', mask: 0x10 },
  { name: 'A (Attached)', mask: 0x08 },
];

/** Prefix Attribute Flags sub-TLV (RFC 7794 / RFC 9352 Section 6). */
const PREFIX_ATTR_FLAGS: { name: string; mask: number }[] = [
  { name: 'X (External Prefix)', mask: 0x80 },
  { name: 'R (Re-advertisement)', mask: 0x40 },
  { name: 'N (Node)', mask: 0x20 },
  { name: 'E (ELC)', mask: 0x10 },
  { name: 'A (Anycast)', mask: 0x08 },
];

/** Router Capability TLV flags (RFC 7981 Section 2): S = 0x01, D = 0x02. */
const ROUTER_CAP_FLAGS: { name: string; mask: number }[] = [
  { name: 'S (Flooded across domain)', mask: 0x01 },
  { name: 'D (Leaked L2->L1)', mask: 0x02 },
];

/** SRv6 End.X / LAN End.X SID flags (RFC 9352 Section 8.1): B / S / P (+ Huawei Compress C). */
const ENDX_SID_FLAGS: { name: string; mask: number }[] = [
  { name: 'B (Backup)', mask: 0x80 },
  { name: 'S (Set)', mask: 0x40 },
  { name: 'P (Persistent)', mask: 0x20 },
  { name: 'C (Compress)', mask: 0x10 },
];

/** MSB-0 bit offset of a single-bit mask within one octet. */
function bitOffsetOfMask(mask: number): number {
  for (let bit = 0; bit < 8; bit++) {
    if (mask === (0x80 >>> bit)) return bit;
  }
  return 7;
}

/** Flags byte rendered as a parent field with one child per flag bit. */
function flagField(flags: number, defs: { name: string; mask: number }[], offset: number, name: string): ParsedField {
  const setNames = defs.filter((d) => (flags & d.mask) !== 0).map((d) => d.name.split(' ')[0]);
  return {
    name,
    value: flags,
    displayValue: setNames.length > 0 ? setNames.join(',') : 'none',
    offset,
    length: 1,
    children: defs.map((d) => ({
      name: d.name,
      value: (flags & d.mask) !== 0,
      displayValue: (flags & d.mask) !== 0 ? '1' : '0',
      offset,
      length: 1,
      bitOffset: bitOffsetOfMask(d.mask),
      bitLength: 1,
    })),
  };
}

/** SID/Label sub-TLV (type 1): 3-byte MPLS label or 4-byte SID index. */
function parseSidLabelSubTlv(sub: PacketReader): ParsedField {
  const off = sub.absoluteOffset;
  const data = sub.readRemaining();
  if (data.length === 4) {
    const [d0 = 0, d1 = 0, d2 = 0, d3 = 0] = data;
    const sid = (((d0 & 0xff) << 24) | ((d1 & 0xff) << 16) | ((d2 & 0xff) << 8) | (d3 & 0xff)) >>> 0;
    return { name: 'SID/Index', value: sid, displayValue: `${sid} (${toHex(sid, 8)})`, offset: off, length: 4 };
  }
  if (data.length === 3) {
    const [d0 = 0, d1 = 0, d2 = 0] = data;
    // 3-octet SID/Label: only the rightmost 20 bits are the MPLS label / SID.
    const label = (((d0 & 0xff) << 16) | ((d1 & 0xff) << 8) | (d2 & 0xff)) & 0xfffff;
    return { name: 'SID/Label', value: label, displayValue: `Label ${label} (${toHex(label, 6)})`, offset: off, length: 3 };
  }
  return { name: 'SID/Label', value: bytesToHex(data), displayValue: bytesToHex(data), offset: off, length: data.length };
}

/** SR-Capabilities / SRLB body: flags + ranges, each with an SID/Label sub-TLV. */
function parseRangeBlocks(sub: PacketReader, label: string): ParsedField[] {
  const children: ParsedField[] = [];
  if (sub.remaining < 1) return children;
  const flagsOff = sub.absoluteOffset;
  const flags = sub.readUint8();
  children.push({
    name: `${label} Flags`,
    value: flags,
    displayValue: `I: ${(flags & 0x80) !== 0 ? 1 : 0}, V: ${(flags & 0x40) !== 0 ? 1 : 0}`,
    offset: flagsOff,
    length: 1,
  });
  let idx = 1;
  while (sub.remaining >= 3) {
    const rangeOff = sub.absoluteOffset;
    const rangeSize = sub.readUint24() & 0xffffff;
    const rangeChildren: ParsedField[] = [];
    let rangeLength = 3;
    if (sub.remaining >= 2) {
      const subTypeOff = sub.absoluteOffset;
      const subType = sub.readUint8();
      const subLen = sub.readUint8();
      if (subLen > sub.remaining) {
        // Truncated sub-TLV: consume every remaining byte so the outer range
        // loop never re-interprets the sub-TLV value as another range header,
        // and report the actual bytes present consistently in length/offset.
        const actualLen = sub.remaining;
        const data = sub.readBytes(actualLen);
        rangeChildren.push({
          name: `Sub-TLV ${subType}`,
          value: data,
          displayValue: `${subLen}B declared, ${actualLen}B present (truncated)`,
          offset: subTypeOff,
          length: 2 + actualLen,
          isError: true,
          tags: ['Truncated'],
        });
        rangeLength += 2 + actualLen;
      } else {
        const subValOff = sub.absoluteOffset;
        const subVal = sub.createSubReader(subLen);
        if (subType === 1) {
          rangeChildren.push(parseSidLabelSubTlv(subVal));
        } else {
          const data = subVal.readRemaining();
          rangeChildren.push({ name: `Sub-TLV ${subType}`, value: bytesToHex(data), displayValue: `${subLen}B`, offset: subValOff, length: subLen });
        }
        rangeLength += 2 + subLen;
      }
    } else if (sub.remaining > 0) {
      // 1-2 stray bytes after a range: consume them so the cursor advances.
      const strayOff = sub.absoluteOffset;
      const stray = sub.readRemaining();
      rangeChildren.push({ name: 'Trailing', value: stray, displayValue: bytesToHex(stray), offset: strayOff, length: stray.length });
      rangeLength += stray.length;
    }
    children.push({
      name: `${label} Range ${idx}`,
      value: rangeSize,
      displayValue: `Range Size: ${rangeSize} SID(s)`,
      offset: rangeOff,
      length: rangeLength,
      children: rangeChildren,
    });
    idx++;
  }
  if (sub.remaining > 0) {
    const restOff = sub.absoluteOffset;
    const rest = sub.readRemaining();
    children.push({ name: `${label} Trailing`, value: rest, displayValue: bytesToHex(rest), offset: restOff, length: rest.length });
  }
  return children;
}

/** Router Capability (TLV 242) sub-TLVs (RFC 4971 / RFC 8667 / RFC 9352 / RFC 9350). */
function parseRouterCapabilitySubTlvs(sub: PacketReader): { fields: ParsedField[]; hasSrv6SubTlv: boolean } {
  const fields: ParsedField[] = [];
  let hasSrv6SubTlv = false;
  while (sub.remaining >= 2) {
    const stType = sub.readUint8();
    const stLen = sub.readUint8();
    if (stLen > sub.remaining) break;
    const stOff = sub.absoluteOffset;
    const val = sub.createSubReader(stLen);
    // SRv6 Capabilities (25), Node/Link MSD (23) and FAD (26) make the
    // enclosing Router Capability advertisement SRv6-related; SR-MPLS uses
    // SR-Capabilities (2), SR-Algorithm (19), SRLB (22), etc.
    if (stType === 23 || stType === 25 || stType === 26) hasSrv6SubTlv = true;

    if (stType === 2) {
      fields.push({ name: 'SR-Capabilities Sub-TLV (2)', value: stType, displayValue: 'SR-Capabilities (SRGB)', offset: stOff, length: stLen, children: parseRangeBlocks(val, 'SR') });
    } else if (stType === 22) {
      fields.push({ name: 'SR Local Block (SRLB) Sub-TLV (22)', value: stType, displayValue: 'SRLB', offset: stOff, length: stLen, children: parseRangeBlocks(val, 'SRLB') });
    } else if (stType === 19 && val.remaining >= 1) {
      const algorithms: string[] = [];
      const children: ParsedField[] = [];
      let idx = 1;
      while (val.remaining >= 1) {
        const aOff = val.absoluteOffset;
        const algo = val.readUint8();
        const algoName = SR_ALGORITHMS[algo] || `${algo}`;
        algorithms.push(algoName);
        children.push({ name: `Algorithm ${idx}`, value: algo, displayValue: algoName, offset: aOff, length: 1 });
        idx++;
      }
      fields.push({ name: 'SR-Algorithm Sub-TLV (19)', value: stType, displayValue: algorithms.join(', '), offset: stOff, length: stLen, children });
    } else if (stType === 23) {
      const children: ParsedField[] = [];
      while (val.remaining >= 2) {
        const mOff = val.absoluteOffset;
        const msdType = val.readUint8();
        const msdValue = val.readUint8();
        children.push({ name: `MSD Type ${msdType}`, value: msdValue, displayValue: `Type ${msdType}: ${msdValue}`, offset: mOff, length: 2 });
      }
      fields.push({ name: 'Node/Link MSD Sub-TLV (23)', value: stType, displayValue: `${children.length} MSD entr(ies)`, offset: stOff, length: stLen, children });
    } else if (stType === 25 && val.remaining >= 2) {
      // SRv6 Capabilities (RFC 9352 Section 2): 2-octet Flags, O-flag = bit 0x4000.
      const off = val.absoluteOffset;
      const flags = val.readUint16();
      const oFlag = (flags & 0x4000) !== 0;
      const children: ParsedField[] = [
        {
          name: 'Flags (O-flag)',
          value: flags,
          displayValue: `O: ${oFlag ? 1 : 0}, Reserved: ${toHex(flags & 0xbfff, 4)}`,
          offset: off,
          length: 2,
          bitOffset: 1,
          bitLength: 1,
        },
      ];
      // Optional sub-sub-TLVs follow the 2-octet Flags field (RFC 9352 §2).
      if (val.remaining > 0) parseSidStructureSubSubTlvs(val, children);
      fields.push({
        name: 'SRv6 Capabilities Sub-TLV (25)',
        value: flags,
        displayValue: `O-flag: ${oFlag ? 1 : 0}, Flags: ${toHex(flags, 4)}`,
        offset: stOff,
        length: stLen,
        children,
      });
    } else if (stType === 26 && val.remaining >= 4) {
      // Flexible Algorithm Definition (FAD) sub-TLV (RFC 9350 Section 5.1):
      // Flex-Algorithm(1) | Metric-Type(1) | Calc-Type(1) | Priority(1) | sub-TLVs.
      const off = val.absoluteOffset;
      const flexAlgo = val.readUint8();
      const metricType = val.readUint8();
      const calcType = val.readUint8();
      const priority = val.readUint8();
      const fadChildren: ParsedField[] = [
        { name: 'Flex-Algorithm', value: flexAlgo, displayValue: `${flexAlgo}`, offset: off, length: 1 },
        { name: 'Metric-Type', value: metricType, displayValue: `${metricType}`, offset: off + 1, length: 1 },
        { name: 'Calc-Type', value: calcType, displayValue: `${calcType}`, offset: off + 2, length: 1 },
        { name: 'Priority', value: priority, displayValue: `${priority}`, offset: off + 3, length: 1 },
      ];
      while (val.remaining >= 2) {
        const sstOff = val.absoluteOffset;
        const sstType = val.readUint8();
        const sstLen = val.readUint8();
        const actualLen = Math.min(sstLen, val.remaining);
        const data = val.readBytes(actualLen);
        fadChildren.push({
          name: `FAD Sub-TLV ${sstType}`,
          value: bytesToHex(data),
          displayValue: `${sstLen}B` + (actualLen < sstLen ? ` (${actualLen}B present, truncated)` : ''),
          offset: sstOff,
          length: 2 + actualLen,
          isError: actualLen < sstLen ? true : undefined,
          tags: actualLen < sstLen ? ['Truncated'] : undefined,
        });
        if (actualLen < sstLen) break;
      }
      fields.push({
        name: 'Flexible Algorithm Definition (FAD) Sub-TLV (26)',
        value: flexAlgo,
        displayValue: `Flex-Algo: ${flexAlgo}, Metric-Type: ${metricType}, Calc-Type: ${calcType}, Priority: ${priority}`,
        offset: stOff,
        length: stLen,
        children: fadChildren,
      });
    } else if (stType === 12 && val.remaining >= 16) {
      // IPv6 TE Router ID sub-TLV (RFC 9346 Section 3.3): 16-octet IPv6 address.
      const off = val.absoluteOffset;
      const id = bytesToIPv6(val.readBytes(16));
      fields.push({ name: 'IPv6 TE Router ID Sub-TLV (12)', value: id, displayValue: id, offset: stOff, length: stLen, children: [{ name: 'IPv6 TE Router ID', value: id, displayValue: id, offset: off, length: 16 }] });
    } else if (stType === 11 && val.remaining >= 4) {
      // IPv4 TE Router ID sub-TLV (RFC 9346 Section 3.3): 4-octet IPv4 address.
      const off = val.absoluteOffset;
      const id = bytesToIPv4(val.readBytes(4));
      fields.push({ name: 'IPv4 TE Router ID Sub-TLV (11)', value: id, displayValue: id, offset: stOff, length: stLen, children: [{ name: 'IPv4 TE Router ID', value: id, displayValue: id, offset: off, length: 4 }] });
    } else {
      const data = val.readRemaining();
      fields.push({ name: `Router Capability Sub-TLV ${stType}`, value: bytesToHex(data), displayValue: `${stLen}B`, offset: stOff, length: stLen });
    }
  }
  return { fields, hasSrv6SubTlv };
}

/** Generic sub-sub-TLV skip helper (raw hex child field). */
function rawSubTlvField(stType: number, stLen: number, offset: number, data: Uint8Array): ParsedField {
  return { name: `Sub-TLV ${stType}`, value: bytesToHex(data), displayValue: `${stLen}B`, offset, length: stLen };
}

/** SID Structure sub-sub-TLV (type 1, RFC 9352 Section 9) + raw fallback. */
function parseSidStructureSubSubTlvs(sub: PacketReader, out: ParsedField[]): void {
  while (sub.remaining >= 2) {
    const sstType = sub.readUint8();
    const sstLen = sub.readUint8();
    if (sstLen > sub.remaining) break;
    const sstOff = sub.absoluteOffset;
    const sst = sub.createSubReader(sstLen);
    if (sstType === 1 && sst.remaining >= 4) {
      const sOff = sst.absoluteOffset;
      const blockLen = sst.readUint8();
      const nodeLen = sst.readUint8();
      const funcLen = sst.readUint8();
      const argLen = sst.readUint8();
      out.push({
        name: 'SID Structure Sub-sub-TLV (1)',
        value: sstLen,
        displayValue: `Block: ${blockLen}, Node: ${nodeLen}, Function: ${funcLen}, Argument: ${argLen}`,
        offset: sstOff,
        length: sstLen,
        children: [
          { name: 'Locator Block Length', value: blockLen, displayValue: `${blockLen} bits`, offset: sOff, length: 1 },
          { name: 'Locator Node Length', value: nodeLen, displayValue: `${nodeLen} bits`, offset: sOff + 1, length: 1 },
          { name: 'Function Length', value: funcLen, displayValue: `${funcLen} bits`, offset: sOff + 2, length: 1 },
          { name: 'Argument Length', value: argLen, displayValue: `${argLen} bits`, offset: sOff + 3, length: 1 },
        ],
      });
    } else {
      const data = sst.readRemaining();
      out.push(rawSubTlvField(sstType, sstLen, sstOff, data));
    }
  }
}

/**
 * Consume the 1-octet Sub-sub-TLV length that terminates SRv6 End SID /
 * End.X SID sub-TLV values and parse exactly that bounded span.
 */
function parseBoundedSubSubTlvs(parent: PacketReader, out: ParsedField[]): void {
  if (parent.remaining < 1) return;
  const lenOff = parent.absoluteOffset;
  const subSubLen = parent.readUint8();
  out.push({ name: 'Sub-sub-TLV Length', value: subSubLen, displayValue: `${subSubLen} bytes`, offset: lenOff, length: 1 });
  const actualLen = Math.min(subSubLen, parent.remaining);
  if (actualLen > 0) {
    const subSub = parent.createSubReader(actualLen);
    parseSidStructureSubSubTlvs(subSub, out);
  }
}

/** BIER Info Sub-TLV 32 (BAR / IPA / Sub-domain / BFR-ID + BIERv6 sub-sub-TLVs 6 / 7). */
function parseBierInfoSubTlv(val: PacketReader, stOff: number, stLen: number): { field: ParsedField; docKeyHint: string } {
  const children: ParsedField[] = [];
  let bfrId = 0;
  let subDomain = 0;
  const hasHeader = val.remaining >= 5;
  if (hasHeader) {
    const off = val.absoluteOffset;
    const bar = val.readUint8();
    const ipa = val.readUint8();
    subDomain = val.readUint8();
    bfrId = val.readUint16();
    children.push(
      { name: 'BAR (BIER Algorithm)', value: bar, displayValue: `${bar}`, offset: off, length: 1 },
      { name: 'IPA (IGP Algorithm)', value: ipa, displayValue: `${ipa}`, offset: off + 1, length: 1 },
      { name: 'Sub-domain ID', value: subDomain, displayValue: `${subDomain}`, offset: off + 2, length: 1 },
      { name: 'BFR-ID', value: bfrId, displayValue: `${bfrId}`, offset: off + 3, length: 2 },
    );
  } else {
    const data = val.readRemaining();
    children.push({ name: 'Data', value: bytesToHex(data), displayValue: bytesToHex(data), offset: stOff, length: data.length });
  }
  while (hasHeader && val.remaining >= 2) {
    const sstType = val.readUint8();
    const sstLen = val.readUint8();
    if (sstLen > val.remaining) break;
    const sstOff = val.absoluteOffset;
    const sst = val.createSubReader(sstLen);
    if (sstType === 1 && sst.remaining >= 4) {
      // BIER MPLS Encapsulation (RFC 8401 6.2): Max SI(1) | BS Len(4 bits) +
      // Label(20 bits). Length is 4; trailing bytes are ignored.
      const off = sst.absoluteOffset;
      const maxSi = sst.readUint8();
      const bslLabel = sst.readUint8();
      const label = (((bslLabel & 0x0f) << 16) | (sst.readUint8() << 8) | sst.readUint8()) >>> 0;
      const bsl = (bslLabel & 0xf0) >>> 4;
      const bslBits = bsl >= 1 && bsl <= 3 ? 1 << (bsl + 5) : 0;
      const bslDisplay = bslBits > 0 ? `${bslBits} bits (BSL ${bsl})` : `Reserved (BSL ${bsl})`;
      const sstChildren: ParsedField[] = [
        { name: 'Max-SI', value: maxSi, displayValue: `${maxSi}`, offset: off, length: 1 },
        { name: 'BitString Length (BSL)', value: bsl, displayValue: bslBits > 0 ? `${bslBits} bits` : `Reserved (${bsl})`, offset: off + 1, length: 1, bitOffset: 0, bitLength: 4 },
        { name: 'Label', value: label, displayValue: `Label ${label} (0x${label.toString(16).padStart(5, '0')})`, offset: off + 1, length: 3, bitOffset: 4, bitLength: 20 },
      ];
      if (sst.remaining > 0) {
        const extra = sst.readRemaining();
        sstChildren.push({ name: 'Extension (ignored)', value: bytesToHex(extra), displayValue: `${extra.length}B (ignored)`, offset: off + 4, length: extra.length });
      }
      children.push({
        name: 'BIER MPLS Encapsulation (Sub-sub-TLV 1)',
        value: label,
        displayValue: `Max-SI: ${maxSi}, BSL: ${bslDisplay}, Label: ${label}`,
        offset: sstOff,
        length: sstLen,
        children: sstChildren,
      });
    } else if (sstType === 6 && sst.remaining >= 4) {
      // BIERv6/G-BIER Encapsulation (cd_feature_bierv6_2_message_format):
      // MAX SI(1) | BSL(4b, high nibble of byte 1) + BIFT-ID(20b: low nibble of
      // byte 1, byte 2, byte 3). No BFR-Prefix; any trailing bytes are ignored.
      const off = sst.absoluteOffset;
      const maxSi = sst.readUint8();
      const bslBift = sst.readUint8();
      const biftId = ((bslBift & 0x0f) << 16) | (sst.readUint8() << 8) | sst.readUint8();
      const bsl = (bslBift & 0xf0) >>> 4;
      const bslBits = bsl >= 1 && bsl <= 3 ? 1 << (bsl + 5) : 0;
      const bslDisplay = bslBits > 0 ? `${bslBits} bits (BSL ${bsl})` : `Reserved (BSL ${bsl})`;
      const sstChildren: ParsedField[] = [
        { name: 'Max-SI', value: maxSi, displayValue: `${maxSi}`, offset: off, length: 1 },
        {
          name: 'BitString Length (BSL)',
          value: bsl,
          displayValue: bslBits > 0 ? `${bslBits} bits` : `Reserved (${bsl})`,
          offset: off + 1,
          length: 1,
          bitOffset: 0,
          bitLength: 4,
        },
        {
          name: 'BIFT-ID',
          value: biftId,
          displayValue: `0x${biftId.toString(16).padStart(5, '0')} (${biftId})`,
          offset: off + 1,
          length: 3,
          bitOffset: 4,
          bitLength: 20,
        },
      ];
      if (sst.remaining > 0) {
        const extra = sst.readRemaining();
        sstChildren.push({ name: 'Extension (ignored)', value: bytesToHex(extra), displayValue: `${extra.length}B (ignored)`, offset: off + 4, length: extra.length });
      }
      children.push({
        name: 'BIERv6 Encapsulation (Sub-sub-TLV 6)',
        value: biftId,
        displayValue: `Max-SI: ${maxSi}, BSL: ${bslDisplay}, BIFT-ID: ${biftId}`,
        offset: sstOff,
        length: sstLen,
        children: sstChildren,
      });
    } else if (sstType === 7 && sst.remaining >= 16) {
      // End.BIER SID (BIERv6): 16-octet IPv6 address + optional ignored extension.
      const off = sst.absoluteOffset;
      const sid = sst.readIPv6();
      const sstChildren: ParsedField[] = [
        { name: 'SID (IPv6)', value: sid, displayValue: sid, offset: off, length: 16 },
      ];
      if (sst.remaining > 0) {
        const extra = sst.readRemaining();
        sstChildren.push({ name: 'Extension (ignored)', value: bytesToHex(extra), displayValue: `${extra.length}B (ignored)`, offset: off + 16, length: extra.length });
      }
      children.push({
        name: 'End.BIER SID (Sub-sub-TLV 7)',
        value: sid,
        displayValue: `${sid} (End.BIER)`,
        offset: sstOff,
        length: sstLen,
        children: sstChildren,
      });
    } else {
      const data = sst.readRemaining();
      children.push(rawSubTlvField(sstType, sstLen, sstOff, data));
    }
  }
  return {
    field: {
      name: 'BIER Info Sub-TLV (32)',
      value: bfrId,
      displayValue: `BFR-ID: ${bfrId}, Sub-domain: ${subDomain}`,
      offset: stOff,
      length: stLen,
      children,
    },
    docKeyHint: 'cd_feature_bierv6_2_message_format',
  };
}

/**
 * Prefix-Attribute sub-TLVs (TLV 135 / 236 / 149 values): Sub-TLV 3
 * Prefix-SID (RFC 8667: R/N/P/E/V/L flags + algorithm + SID/index) and
 * Sub-TLV 32 BIER Info (cd_feature_bierv6_2_message_format).
 *
 * Sub-TLV 1 is only a SID/Label sub-TLV inside the SID/Label Binding TLV
 * (149); in prefix-attribute TLVs (135 / 236) type 1 is Administrative
 * Group, so callers set `sidLabelType1` only for the binding context.
 */
export function parseIsisPrefixSubTlvs(
  sub: PacketReader,
  options: { sidLabelType1?: boolean } = {},
): IsisSubTlvsResult {
  const fields: ParsedField[] = [];
  let docKeyHint: string | undefined;
  while (sub.remaining >= 2) {
    const stType = sub.readUint8();
    const stLen = sub.readUint8();
    if (stLen > sub.remaining) break;
    const stOff = sub.absoluteOffset;
    const val = sub.createSubReader(stLen);

    if (stType === 3 && val.remaining >= 2) {
      // Prefix-SID (RFC 8667 Section 2.1).
      const off = val.absoluteOffset;
      const flags = val.readUint8();
      const algorithm = val.readUint8();
      const algoName = SR_ALGORITHMS[algorithm] || `${algorithm}`;
      const sidChildren: ParsedField[] = [
        flagField(flags, PREFIX_SID_FLAGS, off, 'Prefix-SID Flags'),
        { name: 'Algorithm', value: algorithm, displayValue: algoName, offset: off + 1, length: 1 },
      ];
      if (((flags & 0x08) !== 0 || (flags & 0x04) !== 0) && val.remaining >= 3) {
        // V / L flag set: 3-octet MPLS label.
        const labelOff = val.absoluteOffset;
        const label = val.readUint24() & 0xfffff;
        sidChildren.push({ name: 'SID (Label)', value: label, displayValue: `Label ${label}`, offset: labelOff, length: 3 });
      } else if (val.remaining >= 4) {
        const indexOff = val.absoluteOffset;
        const index = val.readUint32();
        sidChildren.push({ name: 'SID (Index)', value: index, displayValue: `Index ${index}`, offset: indexOff, length: 4 });
      }
      fields.push({ name: 'Prefix-SID Sub-TLV (3)', value: algorithm, displayValue: algoName, offset: stOff, length: stLen, children: sidChildren });
    } else if (stType === 4 && val.remaining >= 1) {
      // Prefix Attribute Flags sub-TLV (RFC 7794): 1-octet flags
      // (X/R/N/E/A; later bits reserved).
      const off = val.absoluteOffset;
      const flags = val.readUint8();
      const flagsField = flagField(flags, PREFIX_ATTR_FLAGS, off, 'Prefix Attribute Flags');
      fields.push({
        name: 'Prefix Attribute Flags Sub-TLV (4)',
        value: flags,
        displayValue: flagsField.displayValue ?? `${flags}`,
        offset: stOff,
        length: stLen,
        children: [flagsField],
      });
    } else if (stType === 32) {
      const bier = parseBierInfoSubTlv(val, stOff, stLen);
      fields.push(bier.field);
      docKeyHint = bier.docKeyHint;
    } else if (stType === 1 && options.sidLabelType1) {
      fields.push(parseSidLabelSubTlv(val));
    } else {
      const data = val.readRemaining();
      fields.push(rawSubTlvField(stType, stLen, stOff, data));
    }
  }
  return { fields, docKeyHint };
}

/**
 * Extended IS Reachability (TLV 22) adjacency sub-TLVs: 31 Adj-SID,
 * 32 LAN Adj-SID, 43 SRv6 End.X SID, 44 SRv6 LAN End.X SID (RFC 8667 / RFC 9352).
 */
export function parseIsisAdjSubTlvs(sub: PacketReader): IsisSubTlvsResult {
  const fields: ParsedField[] = [];
  let docKeyHint: string | undefined;
  while (sub.remaining >= 2) {
    const stType = sub.readUint8();
    const stLen = sub.readUint8();
    if (stLen > sub.remaining) break;
    const stOff = sub.absoluteOffset;
    const val = sub.createSubReader(stLen);

    if ((stType === 31 || stType === 32) && val.remaining >= 2) {
      // Adj-SID / LAN Adj-SID: Flags + Weight (+ Neighbor for LAN) + SID.
      const off = val.absoluteOffset;
      const flags = val.readUint8();
      const weight = val.readUint8();
      const sidChildren: ParsedField[] = [
        flagField(flags, ADJ_SID_FLAGS, off, stType === 31 ? 'Adj-SID Flags' : 'LAN Adj-SID Flags'),
        { name: 'Weight', value: weight, displayValue: `${weight}`, offset: off + 1, length: 1 },
      ];
      if (stType === 32 && val.remaining >= 6) {
        const nbOff = val.absoluteOffset;
        const nb = val.readBytes(6);
        sidChildren.push({ name: 'Neighbor System-ID', value: bytesToHex(nb), displayValue: bytesToHex(nb), offset: nbOff, length: 6 });
      }
      const vOrL = (flags & 0x20) !== 0 || (flags & 0x10) !== 0;
      if (vOrL && val.remaining >= 3) {
        const labelOff = val.absoluteOffset;
        const label = val.readUint24() & 0xfffff;
        sidChildren.push({ name: 'SID (Label)', value: label, displayValue: `Label ${label}`, offset: labelOff, length: 3 });
      } else if (val.remaining >= 4) {
        const indexOff = val.absoluteOffset;
        const index = val.readUint32();
        sidChildren.push({ name: 'SID (Index)', value: index, displayValue: `Index ${index}`, offset: indexOff, length: 4 });
      }
      fields.push({
        name: stType === 31 ? 'Adj-SID Sub-TLV (31)' : 'LAN Adj-SID Sub-TLV (32)',
        value: weight,
        displayValue: `Weight: ${weight}`,
        offset: stOff,
        length: stLen,
        children: sidChildren,
      });
    } else if (stType === 43 || stType === 44) {
      // SRv6 End.X SID (43) / LAN End.X SID (44) (RFC 9352 Sections 8.1 / 8.2):
      // 44 carries Neighbor System-ID(6) first; then Flags(1) | Algorithm(1) |
      // Weight(1) | Endpoint Behavior(2) | SID(16) | Sub-sub-TLV-len(1) | Sub-sub-TLVs.
      const xChildren: ParsedField[] = [];
      if (stType === 44 && val.remaining >= 6) {
        const nbOff = val.absoluteOffset;
        const nb = val.readBytes(6);
        xChildren.push({ name: 'Neighbor System-ID', value: bytesToHex(nb), displayValue: bytesToHex(nb), offset: nbOff, length: 6 });
      }
      if (val.remaining >= 1) {
        const flagsOff = val.absoluteOffset;
        const flags = val.readUint8();
        const flagsField = flagField(flags, ENDX_SID_FLAGS, flagsOff, 'Flags');
        flagsField.displayValue = `${flagsField.displayValue} (${toHex(flags, 2)})`;
        xChildren.push(flagsField);
      }
      if (val.remaining >= 1) {
        const algoOff = val.absoluteOffset;
        const algorithm = val.readUint8();
        xChildren.push({ name: 'Algorithm', value: algorithm, displayValue: SR_ALGORITHMS[algorithm] || `${algorithm}`, offset: algoOff, length: 1 });
      }
      if (val.remaining >= 1) {
        const weightOff = val.absoluteOffset;
        const weight = val.readUint8();
        xChildren.push({ name: 'Weight', value: weight, displayValue: `${weight}`, offset: weightOff, length: 1 });
      }
      let behavior = 0;
      if (val.remaining >= 2) {
        const behaviorOff = val.absoluteOffset;
        behavior = val.readUint16();
        xChildren.push({
          name: 'Endpoint Behavior',
          value: behavior,
          displayValue: SRV6_BEHAVIORS[behavior] || `Behavior ${behavior}`,
          offset: behaviorOff,
          length: 2,
        });
      }
      const behaviorName = SRV6_BEHAVIORS[behavior] || `Behavior ${behavior}`;
      if (val.remaining >= 16) {
        const sidOff = val.absoluteOffset;
        const sid = val.readIPv6();
        xChildren.push({ name: 'SID (IPv6)', value: sid, displayValue: sid, offset: sidOff, length: 16 });
        parseBoundedSubSubTlvs(val, xChildren);
      }
      docKeyHint = 'cd_feature_segment_routing_ipv6_message_1';
      fields.push({
        name: stType === 43 ? 'SRv6 End.X SID Sub-TLV (43)' : 'SRv6 LAN End.X SID Sub-TLV (44)',
        value: behavior,
        displayValue: behaviorName,
        offset: stOff,
        length: stLen,
        children: xChildren,
      });
    } else {
      const data = val.readRemaining();
      fields.push(rawSubTlvField(stType, stLen, stOff, data));
    }
  }
  return { fields, docKeyHint };
}

/** SRv6 Locator (TLV 27) sub-TLVs: 5 = SRv6 End SID (RFC 9352 Section 7.2). */
function parseLocatorSubTlvs(sub: PacketReader, children: ParsedField[]): void {
  while (sub.remaining >= 2) {
    const stType = sub.readUint8();
    const stLen = sub.readUint8();
    if (stLen > sub.remaining) break;
    const stOff = sub.absoluteOffset;
    const val = sub.createSubReader(stLen);
    if (stType === 5 && val.remaining >= 3) {
      // SRv6 End SID: Flags(1) | Endpoint Behavior(2) | SID(16) |
      // Sub-sub-TLV-len(1) | Sub-sub-TLVs (1 = SID Structure).
      const off = val.absoluteOffset;
      const sidFlags = val.readUint8();
      const behavior = val.readUint16();
      const behaviorName = SRV6_BEHAVIORS[behavior] || `Behavior ${behavior}`;
      const endSidChildren: ParsedField[] = [
        { name: 'Flags', value: sidFlags, displayValue: toHex(sidFlags, 2), offset: off, length: 1 },
        { name: 'Endpoint Behavior', value: behavior, displayValue: behaviorName, offset: off + 1, length: 2 },
      ];
      if (val.remaining >= 16) {
        const sidOff = val.absoluteOffset;
        const sid = val.readIPv6();
        endSidChildren.push({ name: 'SID (IPv6)', value: sid, displayValue: sid, offset: sidOff, length: 16 });
        parseBoundedSubSubTlvs(val, endSidChildren);
      }
      children.push({
        name: 'SRv6 End SID Sub-TLV (5)',
        value: behavior,
        displayValue: behaviorName,
        offset: stOff,
        length: stLen,
        children: endSidChildren,
      });
    } else {
      const data = val.readRemaining();
      children.push(rawSubTlvField(stType, stLen, stOff, data));
    }
  }
}

/**
 * Parse one IS-IS SR-MPLS / SRv6 TLV VALUE inside a bounded sub-reader.
 * `baseOffset` is the absolute packet offset of the first octet of the TLV
 * value (i.e. the caller has already consumed the 2-octet Type + Length).
 * Returns null for TLVs this helper module does not handle (only 242 / 149 / 27).
 */
export function parseIsisSrTlv(tlvType: number, subReader: PacketReader, baseOffset: number): IsisSrTlvResult | null {
  if (tlvType === 242) {
    // Router Capability (RFC 7981 Section 2): Router ID(4) | Flags(1: S=0x01, D=0x02) | sub-TLVs.
    if (subReader.remaining < 5) return null;
    const routerId = bytesToIPv4(subReader.readBytes(4));
    const flags = subReader.readUint8();
    const flagOff = baseOffset + 4;
    const sFlag = (flags & 0x01) !== 0;
    const dFlag = (flags & 0x02) !== 0;
    const capSubs = parseRouterCapabilitySubTlvs(subReader);
    return {
      name: 'Router Capability (242)',
      // Router Capability becomes an SRv6 document when it carries SRv6
      // sub-TLVs (25/23/26); plain SR-MPLS capability stays with the SR-MPLS doc.
      docKeyHint: capSubs.hasSrv6SubTlv
        ? 'cd_feature_segment_routing_ipv6_message_1'
        : 'cd_feature_segment_routing_message_ISIS',
      fields: [
        { name: 'Router ID', value: routerId, displayValue: routerId, offset: baseOffset, length: 4 },
        {
          name: 'Flags (D / S)',
          value: flags,
          displayValue: `D: ${dFlag ? 1 : 0}, S: ${sFlag ? 1 : 0}`,
          offset: flagOff,
          length: 1,
          children: ROUTER_CAP_FLAGS.map((d) => ({
            name: d.name,
            value: (flags & d.mask) !== 0,
            displayValue: (flags & d.mask) !== 0 ? '1' : '0',
            offset: flagOff,
            length: 1,
            bitOffset: bitOffsetOfMask(d.mask),
            bitLength: 1,
          })),
        },
        ...capSubs.fields,
      ],
    };
  }

  if (tlvType === 149) {
    // SID/Label Binding (RFC 8667 Section 2.4):
    // Flags(1) | RESERVED(1) | Range(2) | Prefix Length(1) | Prefix(0-16) | Sub-TLVs.
    if (subReader.remaining < 5) return null;
    const flags = subReader.readUint8();
    const reserved = subReader.readUint8();
    const range = subReader.readUint16();
    const prefixLen = subReader.readUint8();
    const isIpv6 = (flags & 0x80) !== 0;
    const prefixBytes = Math.min(isIpv6 ? 16 : 4, Math.ceil(prefixLen / 8), subReader.remaining);
    const prefixOff = subReader.absoluteOffset;
    const prefixData = subReader.readBytes(prefixBytes);
    const padded = new Uint8Array(isIpv6 ? 16 : 4);
    padded.set(prefixData.subarray(0, Math.min(padded.length, prefixData.length)));
    const prefixAddr = isIpv6 ? bytesToIPv6(padded) : bytesToIPv4(padded);
    const prefix = `${prefixAddr}/${prefixLen}`;
    const subResult = parseIsisPrefixSubTlvs(subReader, { sidLabelType1: true });
    return {
      name: 'SID/Label Binding (149)',
      docKeyHint: subResult.docKeyHint || 'cd_feature_segment_routing_message_ISIS',
      fields: [
        flagField(flags, BINDING_FLAGS, baseOffset, 'Binding Flags (F/M/S/D/A)'),
        { name: 'Reserved', value: reserved, displayValue: toHex(reserved, 2), offset: baseOffset + 1, length: 1 },
        { name: 'Range', value: range, displayValue: `${range} prefix(es)`, offset: baseOffset + 2, length: 2 },
        { name: 'Prefix Length', value: prefixLen, displayValue: `${prefixLen} bits`, offset: baseOffset + 4, length: 1 },
        { name: 'Prefix', value: prefix, displayValue: `${prefix} (${bytesToHex(prefixData)})`, offset: prefixOff, length: prefixBytes },
        ...subResult.fields,
      ],
    };
  }

  if (tlvType === 27) {
    // SRv6 Locator TLV (RFC 9352 Section 7.1):
    // MT-ID(2: 4b R + 12b MTID) | Metric(4) | Flags(1) | Algorithm(1) | Loc Size(1)
    // | Locator(ceil(LocSize/8)) | Sub-TLV-len(1) | Sub-TLVs.
    if (subReader.remaining < 9) return null;
    const mtRaw = subReader.readUint16();
    const mtId = mtRaw & 0x0fff;
    const metric = subReader.readUint32();
    const flags = subReader.readUint8();
    const algorithm = subReader.readUint8();
    const locatorSize = subReader.readUint8();
    const locatorBytes = Math.min(16, Math.ceil(locatorSize / 8), subReader.remaining);
    const locOff = subReader.absoluteOffset;
    const locatorData = subReader.readBytes(locatorBytes);
    const padded = new Uint8Array(16);
    padded.set(locatorData.subarray(0, Math.min(16, locatorData.length)));
    const locator = `${bytesToIPv6(padded)}/${locatorSize}`;
    const algoName = SR_ALGORITHMS[algorithm] || `${algorithm}`;
    const children: ParsedField[] = [
      { name: 'MT-ID', value: mtId, displayValue: `${mtId}`, offset: baseOffset, length: 2 },
      { name: 'Metric', value: metric, displayValue: `${metric}`, offset: baseOffset + 2, length: 4 },
      { name: 'Flags (D-bit)', value: flags, displayValue: `D: ${(flags & 0x80) !== 0 ? 1 : 0}, Reserved: ${toHex(flags & 0x7f, 2)}`, offset: baseOffset + 6, length: 1, bitOffset: 0, bitLength: 1 },
      { name: 'Algorithm', value: algorithm, displayValue: algoName, offset: baseOffset + 7, length: 1 },
      { name: 'Locator Size', value: locatorSize, displayValue: `${locatorSize} bits`, offset: baseOffset + 8, length: 1 },
      { name: 'Locator Prefix', value: locator, displayValue: locator, offset: locOff, length: locatorBytes },
    ];

    // Sub-TLV-len bounds the sub-TLV span exactly; bytes beyond it are ignored.
    if (subReader.remaining >= 1) {
      const subLenOff = subReader.absoluteOffset;
      const subTlvLen = subReader.readUint8();
      children.push({ name: 'Sub-TLV Length', value: subTlvLen, displayValue: `${subTlvLen} bytes`, offset: subLenOff, length: 1 });
      const actualSubLen = Math.min(subTlvLen, subReader.remaining);
      if (actualSubLen > 0) {
        const subTlvs = subReader.createSubReader(actualSubLen);
        parseLocatorSubTlvs(subTlvs, children);
      }
    }

    return { name: 'SRv6 Locator (27)', fields: children, docKeyHint: 'cd_feature_segment_routing_ipv6_message_1' };
  }

  return null; // TLV not handled by this helper module
}
