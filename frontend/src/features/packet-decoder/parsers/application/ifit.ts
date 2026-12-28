// frontend/src/features/packet-decoder/parsers/application/ifit.ts
// Huawei IFIT (In-situ Flow Information Telemetry, cd_feature_ifit_message):
//   a) MPLS IFIT: FII indication label 12 + FIH + optional FIEH + metadata
//      extension (FIEH Len is in 4-byte units counted from the FIEH itself:
//      Len=1 = FIEH only, the documented Len=6 example adds Trace Type,
//      Timestamp, control (DIP/SIP Mask, PO, V, DP, T, Period), Sequence and
//      Checksum), chaining the inner IPv4 / IPv6 / MPLS / Ethernet payload;
//   b) SRv6 SRH TLV 130: Type(130) | Length | Rsv(16b) | FIH + FIEH + metadata
//      (helpers shared with segmentRouting.ts and ipv6.ts);
//   c) SRv6 DOH option 0x12: 12-byte option data (helper shared with ipv6.ts).
// Huawei IP FPM (cd_feature_ipfpm_message):
//   12-byte report header (Ver | Resv, PDU Type 0x06, PDU Length, MCP Id,
//   DCP Id) + 16-bit Type/Length TLVs: Instance TLV (0x10, Period / Instance
//   Id / Sample Interval / Seq / E / MG) carrying Loss (0x01), Delay (0x02)
//   and Error (0x03) sub-TLVs, plus an optional Auth TLV.
import type { ParsedField, ParsedLayer, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, toHex } from '../../engine/utils';

/** IFIT FII (Flow Instruction Indication) MPLS label. */
export const IFIT_FII_LABEL = 12;
/** FIH NextHeader value announcing the Data Plane Extension (FIEH + metadata). */
export const IFIT_NEXT_HEADER_DATAPLANE = 0x09;
/** SRH TLV type carrying an IFIT header (cd_feature_ifit_message Section 2). */
export const IFIT_SRH_TLV_TYPE = 130;
/** DOH option type carrying an IFIT option (cd_feature_ifit_message Section 3). */
export const IFIT_DOH_OPTION_TYPE = 0x12;

// ---------------------------------------------------------------------
// IFIT shared helpers (MPLS / SRH TLV 130 / DOH 0x12)
// ---------------------------------------------------------------------

const DOH_PERIODS: Record<number, string> = {
  0: '1 s',
  1: '10 s',
  2: '30 s',
  3: '60 s',
  4: '300 s',
};

const DOH_DETECTION_TYPES: Record<number, string> = {
  1: 'End-to-End (01)',
  2: 'Hop-by-Hop (10)',
};

/** Decode the 3-bit PO field: bit2 Protocol, bit1 Source Port, bit0 Dest Port. */
function poText(po: number): string {
  const parts: string[] = [];
  if ((po & 0x04) !== 0) parts.push('Protocol');
  if ((po & 0x02) !== 0) parts.push('Source Port');
  if ((po & 0x01) !== 0) parts.push('Dest Port');
  return parts.length > 0 ? parts.join(', ') : 'None';
}

function innerPayloadName(nibble: number): string {
  if (nibble === 4) return 'IPv4';
  if (nibble === 6) return 'IPv6';
  if (nibble === 0) return 'MPLS';
  return 'Ethernet';
}

/** Dispatch the inner telemetry payload by IP-version nibble. */
function resolveInnerPayload(firstByte: number): ProtocolRef | string {
  const nibble = (firstByte >> 4) & 0x0f;
  if (nibble === 4) return 'ipv4';
  if (nibble === 6) return 'ipv6';
  if (nibble === 0) return 'mpls';
  return 'ethernet';
}

function pushTrailingBytes(reader: PacketReader, fields: ParsedField[], name: string): void {
  if (reader.remaining <= 0) return;
  const off = reader.absoluteOffset;
  const rest = reader.readRemaining();
  fields.push({
    name,
    value: bytesToHex(rest),
    displayValue: `${rest.length} byte(s): ${bytesToHex(rest)}`,
    offset: off,
    length: rest.length,
  });
}

/**
 * Parse the metadata extension that follows the FIEH: Trace Type bitmap (16b)
 * followed, in bit order, by Timestamp (Bit0, 6B = 2B seconds + 4B nanoseconds),
 * Control (Bit1, 4B), Sequence (Bit2, 4B) and Checksum (Bit3, 4B). The caller
 * bounds `meta` to the FIEH Len extension, so trailing/reserved bytes and
 * truncated fields can never overrun the TLV / option / packet.
 */
function parseIfitMetadata(meta: PacketReader, fields: ParsedField[]): void {
  if (meta.remaining < 2) {
    pushTrailingBytes(meta, fields, 'Reserved Metadata / Padding');
    return;
  }
  const traceOff = meta.absoluteOffset;
  const traceType = meta.readUint16();
  const bit0 = (traceType & 0x0001) !== 0;
  const bit1 = (traceType & 0x0002) !== 0;
  const bit2 = (traceType & 0x0004) !== 0;
  const bit3 = (traceType & 0x0008) !== 0;
  const reservedBits = (traceType >>> 4) & 0x0fff;
  const setBits: string[] = [];
  if (bit0) setBits.push('Bit0 Timestamp');
  if (bit1) setBits.push('Bit1 Control');
  if (bit2) setBits.push('Bit2 Sequence');
  if (bit3) setBits.push('Bit3 Checksum');
  if (reservedBits !== 0) setBits.push('Reserved bits 4-15');
  fields.push({
    name: 'Trace Type (Bitmap)',
    value: traceType,
    displayValue: `${toHex(traceType, 4)} (${setBits.length > 0 ? setBits.join(', ') : 'No metadata'})`,
    offset: traceOff,
    length: 2,
    description: '16-bit metadata bitmap: Bit0 Timestamp (6B), Bit1 Control (4B), Bit2 Sequence (4B), Bit3 Checksum (4B)',
    children: [
      { name: 'Flag Bit0 - Timestamp', value: bit0, displayValue: bit0 ? '1 (enabled)' : '0', offset: traceOff, length: 2, bitOffset: 15, bitLength: 1 },
      { name: 'Flag Bit1 - Control (DIP/SIP Mask, PO, V, DP, T, Period)', value: bit1, displayValue: bit1 ? '1 (enabled)' : '0', offset: traceOff, length: 2, bitOffset: 14, bitLength: 1 },
      { name: 'Flag Bit2 - Sequence', value: bit2, displayValue: bit2 ? '1 (enabled)' : '0', offset: traceOff, length: 2, bitOffset: 13, bitLength: 1 },
      { name: 'Flag Bit3 - Checksum', value: bit3, displayValue: bit3 ? '1 (enabled)' : '0', offset: traceOff, length: 2, bitOffset: 12, bitLength: 1 },
      { name: 'Reserved Flag Bits (4-15)', value: reservedBits, displayValue: toHex(reservedBits, 3), offset: traceOff, length: 2, bitOffset: 0, bitLength: 12 },
    ],
  });

  let complete = true;
  if (bit0) {
    if (meta.remaining >= 6) {
      const off = meta.absoluteOffset;
      const seconds = meta.readUint16();
      const nanoseconds = meta.readUint32();
      fields.push({
        name: 'Bit0 - Timestamp',
        value: `${seconds}.${String(nanoseconds).padStart(9, '0')}`,
        displayValue: `${seconds} s + ${nanoseconds} ns`,
        offset: off,
        length: 6,
        children: [
          { name: 'Timestamp Seconds', value: seconds, displayValue: `${seconds} s`, offset: off, length: 2 },
          { name: 'Timestamp Nanoseconds', value: nanoseconds, displayValue: `${nanoseconds} ns`, offset: off + 2, length: 4 },
        ],
      });
    } else {
      complete = false;
    }
  }
  if (complete && bit1) {
    if (meta.remaining >= 4) {
      const off = meta.absoluteOffset;
      const word = meta.readUint32();
      const dipMask = (word >>> 24) & 0xff;
      const sipMask = (word >>> 16) & 0xff;
      const po = (word >>> 13) & 0x07;
      const vBit = (word >>> 12) & 0x01;
      const dpBit = (word >>> 11) & 0x01;
      const tBit = (word >>> 10) & 0x01;
      const period = word & 0x03ff;
      fields.push({
        name: 'Bit1 - Control (DIP/SIP Mask, PO, V, DP, T, Period)',
        value: word,
        displayValue: `DIP Mask: ${dipMask}, SIP Mask: ${sipMask}, PO: 0b${po.toString(2).padStart(3, '0')} (${poText(po)}), V: ${vBit}, DP: ${dpBit}, T: ${tBit}, Period: ${period} s`,
        offset: off,
        length: 4,
        children: [
          { name: 'DIP Mask', value: dipMask, displayValue: `${dipMask}`, offset: off, length: 4, bitOffset: 0, bitLength: 8 },
          { name: 'SIP Mask', value: sipMask, displayValue: `${sipMask}`, offset: off, length: 4, bitOffset: 8, bitLength: 8 },
          { name: 'PO (Protocol / Source Port / Dest Port)', value: po, displayValue: `0b${po.toString(2).padStart(3, '0')} (${poText(po)})`, offset: off, length: 4, bitOffset: 16, bitLength: 3 },
          { name: 'V (Reverse Flow)', value: vBit, displayValue: vBit ? '1 (build reverse flow)' : '0', offset: off, length: 4, bitOffset: 19, bitLength: 1 },
          { name: 'DP (DSCP-based Flow)', value: dpBit, displayValue: dpBit ? '1' : '0', offset: off, length: 4, bitOffset: 20, bitLength: 1 },
          { name: 'T (Tunnel-level Detection)', value: tBit, displayValue: tBit ? '1' : '0', offset: off, length: 4, bitOffset: 21, bitLength: 1 },
          { name: 'Period', value: period, displayValue: `${period} s`, offset: off, length: 4, bitOffset: 22, bitLength: 10 },
        ],
      });
    } else {
      complete = false;
    }
  }
  if (complete && bit2) {
    if (meta.remaining >= 4) {
      const off = meta.absoluteOffset;
      const seq = meta.readUint32();
      fields.push({ name: 'Bit2 - Sequence', value: seq, displayValue: `${seq} (${toHex(seq, 8)})`, offset: off, length: 4 });
    } else {
      complete = false;
    }
  }
  if (complete && bit3) {
    if (meta.remaining >= 4) {
      const off = meta.absoluteOffset;
      const checksum = meta.readUint32();
      fields.push({ name: 'Bit3 - Checksum', value: checksum, displayValue: toHex(checksum, 8), offset: off, length: 4 });
    } else {
      complete = false;
    }
  }
  if (meta.remaining > 0) {
    const off = meta.absoluteOffset;
    const rest = meta.readRemaining();
    fields.push({
      name: 'Reserved Metadata / Padding',
      value: bytesToHex(rest),
      displayValue: `${rest.length} byte(s): ${bytesToHex(rest)}`,
      offset: off,
      length: rest.length,
      description: 'Bytes left in the FIEH Len extension after the traced metadata (reserved bits 4-15 or 4-byte padding)',
      tags: complete ? undefined : ['Truncated'],
    });
  }
}

/** Result of decoding an FIH (+ optional FIEH + metadata) block. */
export interface IfitHeaderBlock {
  fields: ParsedField[];
  flowId: number;
  loss: number;
  delay: number;
  nextHeader: number;
  hasExtension: boolean;
  extensionWords: number;
  /** Bytes consumed from the starting reader position (incl. optional leading Rsv). */
  headerLength: number;
  summary: string;
  /** True when FIEH.Len declares more extension bytes than are captured. */
  truncated: boolean;
}

/**
 * Decode an IFIT header block: optional leading reserved bytes (SRH TLV 130
 * carries a 16-bit Rsv before the FIH), then:
 *   FIH  (4B): FlowID(20) | L | D | R | SR | NextHeader(8)
 *   FIEH (4B): FlowIDExt(20) | E | P | F | R | Len(4) | Rsv(4)
 *   metadata: Trace Type(16) + per-bit fields (see parseIfitMetadata)
 * The FIEH is present only when FIH.NextHeader is 0x09 (Data Plane Extension).
 * The extension length is FIEH.Len * 4 bytes counted from the FIEH start, so
 * Len=1 means FIEH only and Len=6 means FIEH + 20 bytes of metadata.
 */
export function parseIfitHeaderBlock(reader: PacketReader, options: { rsvBytes?: number } = {}): IfitHeaderBlock | null {
  const rsvBytes = options.rsvBytes ?? 0;
  if (reader.remaining < rsvBytes + 4) return null;
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  if (rsvBytes > 0) {
    const rsvOff = reader.absoluteOffset;
    const rsvBytesArr = reader.readBytes(rsvBytes);
    fields.push({
      name: 'Reserved (Rsv)',
      value: bytesToHex(rsvBytesArr),
      displayValue: `${rsvBytes} byte(s): ${bytesToHex(rsvBytesArr)}`,
      offset: rsvOff,
      length: rsvBytes,
      description: 'Reserved for future extension (cd_feature_ifit_message)',
    });
  }

  // Flow Instruction Header (4 bytes).
  const fihOff = reader.absoluteOffset;
  const word0 = reader.readUint32();
  const flowId = word0 >>> 12;
  const lBit = (word0 >>> 11) & 0x01;
  const dBit = (word0 >>> 10) & 0x01;
  const rBit = (word0 >>> 9) & 0x01;
  const srBit = (word0 >>> 8) & 0x01;
  const nextHeader = word0 & 0xff;
  const nextHeaderText = `${toHex(nextHeader, 2)}${nextHeader === IFIT_NEXT_HEADER_DATAPLANE ? ' (Data Plane Extension)' : ''}`;
  fields.push({
    name: 'Flow Instruction Header (FIH)',
    value: word0,
    displayValue: `FlowID: ${flowId} (${toHex(flowId, 5)}), L: ${lBit}, D: ${dBit}, R: ${rBit}, SR: ${srBit}, NextHeader: ${nextHeaderText}`,
    offset: fihOff,
    length: 4,
    children: [
      { name: 'Flow ID', value: flowId, displayValue: `${flowId} (${toHex(flowId, 5)})`, offset: fihOff, length: 4, bitOffset: 0, bitLength: 20 },
      { name: 'Loss Measurement Flag (L)', value: lBit, displayValue: lBit ? '1 (enabled)' : '0 (disabled)', offset: fihOff, length: 4, bitOffset: 20, bitLength: 1 },
      { name: 'Delay Measurement Flag (D)', value: dBit, displayValue: dBit ? '1 (enabled)' : '0 (disabled)', offset: fihOff, length: 4, bitOffset: 21, bitLength: 1 },
      { name: 'Reserved (R)', value: rBit, displayValue: `${rBit}`, offset: fihOff, length: 4, bitOffset: 22, bitLength: 1 },
      { name: 'SR (Guiding Label / Bottom of Stack)', value: srBit, displayValue: srBit ? '1 (R: bottom of stack)' : '0 (S: not bottom of stack)', offset: fihOff, length: 4, bitOffset: 23, bitLength: 1 },
      { name: 'Next Header', value: nextHeader, displayValue: nextHeaderText, offset: fihOff, length: 4, bitOffset: 24, bitLength: 8 },
    ],
  });

  let hasExtension = false;
  let extensionWords = 0;
  let flowIdExt = 0;
  let eBit = 0;
  let fBit = 0;
  let fiehLen = 0;
  let extensionTruncatedFlag = false;
  if (nextHeader === IFIT_NEXT_HEADER_DATAPLANE && reader.remaining >= 4) {
    hasExtension = true;
    const fiehOff = reader.absoluteOffset;
    const word1 = reader.readUint32();
    flowIdExt = word1 >>> 12;
    eBit = (word1 >>> 11) & 0x01;
    const pBit = (word1 >>> 10) & 0x01;
    fBit = (word1 >>> 9) & 0x01;
    const fiehR = (word1 >>> 8) & 0x01;
    fiehLen = (word1 >>> 4) & 0x0f;
    const rsv = word1 & 0x0f;
    // Len is counted in 4-byte units from the FIEH start and must be >= 1.
    // Len=0 is malformed: never silently consume 4 extra bytes.
    const malformedFiehLen = fiehLen === 0;
    const declaredExtBytes = fiehLen * 4;
    const availableExtBytes = 4 + reader.remaining;
    const extensionTruncated = declaredExtBytes > availableExtBytes;
    extensionTruncatedFlag = extensionTruncated;
    const fiehTags = [
      ...(malformedFiehLen ? ['Malformed'] : []),
      ...(extensionTruncated ? ['Truncated'] : []),
    ];
    extensionWords = fiehLen;
    fields.push({
      name: 'Flow Instruction Extension Header (FIEH)',
      value: word1,
      displayValue: `FlowIDExt: ${flowIdExt} (${toHex(flowIdExt, 5)}), E: ${eBit}, P: ${pBit}, F: ${fBit}, R: ${fiehR}, Len: ${fiehLen} (${fiehLen * 4} bytes)${malformedFiehLen ? ' - MALFORMED: Len=0' : ''}, Rsv: ${toHex(rsv, 2)}`,
      offset: fiehOff,
      length: 4,
      isError: malformedFiehLen || extensionTruncated || undefined,
      tags: fiehTags.length > 0 ? fiehTags : undefined,
      children: [
        { name: 'Flow ID Extension', value: flowIdExt, displayValue: `${flowIdExt} (${toHex(flowIdExt, 5)})`, offset: fiehOff, length: 4, bitOffset: 0, bitLength: 20 },
        { name: 'E (Statistics Mode)', value: eBit, displayValue: eBit ? '1 (E2E mode)' : '0 (hop-by-hop mode)', offset: fiehOff, length: 4, bitOffset: 20, bitLength: 1 },
        { name: 'P (Probe Marker Mismatch)', value: pBit, displayValue: pBit ? '1 (mismatch, no statistics)' : '0', offset: fiehOff, length: 4, bitOffset: 21, bitLength: 1 },
        { name: 'F (Forward Flow)', value: fBit, displayValue: fBit ? '1 (forward)' : '0 (reverse)', offset: fiehOff, length: 4, bitOffset: 22, bitLength: 1 },
        { name: 'Reserved (R)', value: fiehR, displayValue: `${fiehR}`, offset: fiehOff, length: 4, bitOffset: 23, bitLength: 1 },
        { name: 'Len (Extension Length)', value: fiehLen, displayValue: `${fiehLen} (${fiehLen * 4} bytes, 4-byte units)${malformedFiehLen ? ' - malformed (must be >= 1)' : ''}`, offset: fiehOff, length: 4, bitOffset: 24, bitLength: 4 },
        { name: 'Reserved (Rsv)', value: rsv, displayValue: toHex(rsv, 2), offset: fiehOff, length: 4, bitOffset: 28, bitLength: 4 },
      ],
    });
    // Extension length is counted from the FIEH start; clamp to what is present
    // so a truncated frame never invents metadata beyond the available bytes.
    const actualExtBytes = Math.min(declaredExtBytes, availableExtBytes);
    const metadataBytes = Math.max(0, actualExtBytes - 4);
    if (metadataBytes > 0) {
      const meta = reader.createSubReader(metadataBytes);
      parseIfitMetadata(meta, fields);
    }
  } else if (nextHeader === IFIT_NEXT_HEADER_DATAPLANE) {
    hasExtension = true;
    extensionTruncatedFlag = true;
    const remOff = reader.absoluteOffset;
    const rem = reader.readRemaining();
    fields.push({
      name: 'Flow Instruction Extension Header (FIEH)',
      value: bytesToHex(rem),
      displayValue: `Truncated FIEH (${rem.length}/4 bytes present)`,
      offset: remOff,
      length: rem.length,
      isError: true,
      tags: ['Truncated'],
    });
  }

  const headerLength = reader.absoluteOffset - startOffset;
  const summaryParts = [`FlowID: ${flowId} (${toHex(flowId, 5)})`, `L: ${lBit}`, `D: ${dBit}`];
  if (hasExtension) {
    summaryParts.push(`FIEH: FlowIDExt ${flowIdExt}, E: ${eBit}, F: ${fBit}, Len: ${fiehLen} (${fiehLen * 4}B)${fiehLen === 0 ? ' MALFORMED' : ''}`);
  }
  return {
    fields,
    flowId,
    loss: lBit,
    delay: dBit,
    nextHeader,
    hasExtension,
    extensionWords,
    headerLength,
    summary: summaryParts.join(', '),
    truncated: extensionTruncatedFlag,
  };
}

/**
 * Decode an IFIT DOH option value (12 bytes, cd_feature_ifit_message Section 3):
 *   FlowMonID(20) | L | D | R | R | HTI(8) = 16
 *   NodeMonID(20) | F | P(3) | T(2) | Rsv(6)
 *   Ext FM Type bitmap(16) | Reserved(16)
 * Field offsets are absolute (dataOffset is the option-data start in the packet).
 */
export function parseIfitDohOption(optData: Uint8Array, dataOffset: number): { fields: ParsedField[]; summary: string } {
  const reader = new PacketReader(optData, dataOffset);
  const fields: ParsedField[] = [];
  let flowMonId: number | null = null;
  let lBit = 0;
  let dBit = 0;
  let hti = 0;
  let nodeMonId: number | null = null;
  let fBit = 0;
  let pVal = 0;
  let tVal = 0;

  if (reader.remaining >= 4) {
    const off = reader.absoluteOffset;
    const word = reader.readUint32();
    flowMonId = word >>> 12;
    lBit = (word >>> 11) & 0x01;
    dBit = (word >>> 10) & 0x01;
    const r1 = (word >>> 9) & 0x01;
    const r2 = (word >>> 8) & 0x01;
    hti = word & 0xff;
    const htiText = hti === 0 ? '0 (reserved)' : hti >= 16 ? `${hti} (standard extension)` : `${hti} (private extension)`;
    fields.push(
      { name: 'FlowMonID', value: flowMonId, displayValue: `${flowMonId} (${toHex(flowMonId, 5)})`, offset: off, length: 4, bitOffset: 0, bitLength: 20 },
      { name: 'Loss Measurement Flag (L)', value: lBit, displayValue: lBit ? '1 (enabled)' : '0 (disabled)', offset: off, length: 4, bitOffset: 20, bitLength: 1 },
      { name: 'Delay Measurement Flag (D)', value: dBit, displayValue: dBit ? '1 (enabled)' : '0 (disabled)', offset: off, length: 4, bitOffset: 21, bitLength: 1 },
      { name: 'Reserved (R)', value: r1, displayValue: `${r1}`, offset: off, length: 4, bitOffset: 22, bitLength: 1 },
      { name: 'Reserved (R)', value: r2, displayValue: `${r2}`, offset: off, length: 4, bitOffset: 23, bitLength: 1 },
      { name: 'HTI (Header Type Indication)', value: hti, displayValue: htiText, offset: off, length: 4, bitOffset: 24, bitLength: 8 },
    );
  }
  if (reader.remaining >= 4) {
    const off = reader.absoluteOffset;
    const word = reader.readUint32();
    nodeMonId = word >>> 12;
    fBit = (word >>> 11) & 0x01;
    pVal = (word >>> 8) & 0x07;
    tVal = (word >>> 6) & 0x03;
    const rsv = word & 0x3f;
    const pText = DOH_PERIODS[pVal] ?? `Reserved (0b${pVal.toString(2).padStart(3, '0')})`;
    const tText = DOH_DETECTION_TYPES[tVal] ?? `Reserved (0b${tVal.toString(2).padStart(2, '0')})`;
    fields.push(
      { name: 'NodeMonID', value: nodeMonId, displayValue: `${nodeMonId} (${toHex(nodeMonId, 5)})`, offset: off, length: 4, bitOffset: 0, bitLength: 20 },
      { name: 'F (Reverse Flow Learning)', value: fBit, displayValue: fBit ? '1 (learn reverse flow)' : '0', offset: off, length: 4, bitOffset: 20, bitLength: 1 },
      { name: 'P (Measurement Period)', value: pVal, displayValue: `${pText} (0b${pVal.toString(2).padStart(3, '0')})`, offset: off, length: 4, bitOffset: 21, bitLength: 3 },
      { name: 'T (Detection Type)', value: tVal, displayValue: tText, offset: off, length: 4, bitOffset: 24, bitLength: 2 },
      { name: 'Reserved (Rsv)', value: rsv, displayValue: toHex(rsv, 2), offset: off, length: 4, bitOffset: 26, bitLength: 6 },
    );
  }
  if (reader.remaining >= 2) {
    const off = reader.absoluteOffset;
    const extFmType = reader.readUint16();
    fields.push({ name: 'Ext FM Type (Bitmap)', value: extFmType, displayValue: `${toHex(extFmType, 4)} (0b${extFmType.toString(2).padStart(16, '0')})`, offset: off, length: 2 });
  }
  if (reader.remaining >= 2) {
    const off = reader.absoluteOffset;
    const reserved = reader.readUint16();
    fields.push({ name: 'Reserved', value: reserved, displayValue: toHex(reserved, 4), offset: off, length: 2 });
  }
  if (reader.remaining > 0) {
    pushTrailingBytes(reader, fields, 'Trailing Data');
  }

  const parts: string[] = [];
  if (flowMonId !== null) parts.push(`FlowMonID ${flowMonId}`, `L ${lBit}`, `D ${dBit}`, `HTI ${hti}`);
  if (nodeMonId !== null) parts.push(`NodeMonID ${nodeMonId}`, `F ${fBit}`, `P ${pVal}`, `T ${tVal}`);
  if (parts.length === 0) parts.push(`${optData.length} byte(s)`);
  return { fields, summary: `IFIT DOH Option (0x12): ${parts.join(', ')}` };
}

/**
 * IFIT parser. MPLS mode is detected by the FII indication label (12, S=1,
 * TTL > 0); everything else is parsed as a direct FIH header (e.g. the
 * extracted value of an SRv6 TLV 130 or a standalone telemetry header).
 * The FIEH is parsed only when FIH.NextHeader is 0x09, so a bare FIH followed
 * by IPv4 is never misread as FIH + FIEH.
 */
export function parseIFIT(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 4) return null;
  const startOffset = reader.absoluteOffset;
  const fields = reader.fields;
  const word0Peek = reader.peekUint32(0);
  const isMplsMode =
    reader.remaining >= 8 &&
    word0Peek >>> 12 === IFIT_FII_LABEL &&
    ((word0Peek >>> 8) & 0x01) === 0x01 &&
    (word0Peek & 0xff) > 0;

  let block: IfitHeaderBlock | null;
  let summaryPrefix: string;
  if (isMplsMode) {
    // MPLS IFIT: 4B label stack entry (Label 12 = IFIT Indication Label / FII).
    const labelOff = reader.absoluteOffset;
    const labelWord = reader.readUint32();
    const label = labelWord >>> 12;
    const exp = (labelWord >>> 9) & 0x07;
    const sBit = (labelWord >>> 8) & 0x01;
    const ttl = labelWord & 0xff;
    fields.push({
      name: 'IFIT Indication Label (FII)',
      value: labelWord,
      displayValue: `Label: ${label} (IFIT FII), Exp: ${exp}, S: ${sBit}, TTL: ${ttl}`,
      offset: labelOff,
      length: 4,
      children: [
        { name: 'Label', value: label, displayValue: `${label} (${IFIT_FII_LABEL} = IFIT indication)`, offset: labelOff, length: 4, bitOffset: 0, bitLength: 20 },
        { name: 'Experimental (Exp)', value: exp, displayValue: `${exp}`, offset: labelOff, length: 4, bitOffset: 20, bitLength: 3 },
        { name: 'S bit (Bottom of Stack)', value: sBit, displayValue: `${sBit}`, offset: labelOff, length: 4, bitOffset: 23, bitLength: 1 },
        { name: 'TTL', value: ttl, displayValue: `${ttl}`, offset: labelOff, length: 4, bitOffset: 24, bitLength: 8 },
      ],
    });
    block = parseIfitHeaderBlock(reader);
    if (!block) return null;
    fields.push(...block.fields);
    summaryPrefix = 'MPLS IFIT (FII label 12)';
  } else {
    // Direct FIH (extracted SRv6 TLV 130 value / standalone telemetry header).
    block = parseIfitHeaderBlock(reader);
    if (!block) return null;
    fields.push(...block.fields);
    summaryPrefix = 'IFIT (direct FIH)';
  }

  const headerLength = reader.absoluteOffset - startOffset;
  let payload: Uint8Array | null = null;
  let payloadOffset: number | undefined;
  let nextRef: ProtocolRef | string | null = null;
  let innerDesc = 'none';
  if (reader.remaining > 0) {
    payloadOffset = reader.absoluteOffset;
    const firstByte = reader.peekUint8(0);
    const nibble = (firstByte >> 4) & 0x0f;
    payload = reader.readRemaining();
    nextRef = resolveInnerPayload(firstByte);
    innerDesc = innerPayloadName(nibble);
  }

  const summary = `${summaryPrefix}, ${block.summary}, inner: ${innerDesc}`;
  return {
    id: `ifit_${startOffset}`,
    protocol: 'IFIT',
    layerCategory: 'Application',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength + (payload?.length ?? 0),
    fields,
    payload: payload && payload.length > 0 ? payload : null,
    payloadOffset: payload && payload.length > 0 ? payloadOffset : undefined,
    nextProtocol: payload && payload.length > 0 ? nextRef : null,
    docKey: 'cd_feature_ifit_message',
    color: '#0d9488',
    truncated: block.truncated || reader.truncated ? true : undefined,
  };
}

// ---------------------------------------------------------------------
// IP FPM (cd_feature_ipfpm_message)
// ---------------------------------------------------------------------

const IPFPM_PDU_TYPES: Record<number, string> = {
  0x01: 'Control / Target Packet',
  0x02: 'Control / Flow Table',
  0x03: 'Control / Statistics Report',
  0x04: 'Control / Alarm',
  0x05: 'Control / Status Query',
  0x06: 'Data Report',
};

const IPFPM_INSTANCE_TLV = 0x10;
const IPFPM_SUB_LOSS = 0x01;
const IPFPM_SUB_DELAY = 0x02;
const IPFPM_SUB_ERROR = 0x03;
/** Auth TLV type: the doc's Auth section misprints the TLV type as 0x10;
 * existing IP FPM captures/code use 0x04. Any non-Instance top-level TLV is
 * still decoded as an Auth TLV (Key Id + Key) since the PDU body only allows
 * Instance TLVs plus 0/1 Auth TLV. */
const IPFPM_AUTH_TLV = 0x04;

interface TlvBodyResult {
  fields: ParsedField[];
  display: string;
}

/** Loss TLV body = flags(4B) | Pkts(64b) | Bytes(64b) = 20 bytes. */
function parseIpfpmLossBody(body: PacketReader): TlvBodyResult {
  const fields: ParsedField[] = [];
  let pkts: bigint | null = null;
  let bytes: bigint | null = null;
  if (body.remaining >= 4) {
    const off = body.absoluteOffset;
    const word = body.readUint32();
    const tBit = (word >>> 31) & 0x01;
    const iBit = (word >>> 30) & 0x01;
    const fBit = (word >>> 29) & 0x01;
    const rBit = (word >>> 28) & 0x01;
    const sBit = (word >>> 27) & 0x01;
    const resv = word & 0x07ffffff;
    fields.push({
      name: 'Loss Flags (T / I / F / R / S / Resv)',
      value: word,
      displayValue: `T: ${tBit} (${tBit ? 'per-hop TLP' : 'end-to-end TLP'}), I: ${iBit} (${iBit ? 'egress' : 'ingress'}), F: ${fBit} (${fBit ? 'backward' : 'forward'}), R: ${rBit} (${rBit ? 'backup source' : 'main source'}), S: ${sBit} (${sBit ? 'source switched' : 'no source switch'}), Resv: ${toHex(resv, 7)}`,
      offset: off,
      length: 4,
      children: [
        { name: 'T (TLP Type)', value: tBit, displayValue: tBit ? '1 (per-hop TLP)' : '0 (end-to-end TLP)', offset: off, length: 4, bitOffset: 0, bitLength: 1 },
        { name: 'I (Observation Point)', value: iBit, displayValue: iBit ? '1 (egress)' : '0 (ingress)', offset: off, length: 4, bitOffset: 1, bitLength: 1 },
        { name: 'F (Direction)', value: fBit, displayValue: fBit ? '1 (backward)' : '0 (forward)', offset: off, length: 4, bitOffset: 2, bitLength: 1 },
        { name: 'R (Multicast Source)', value: rBit, displayValue: rBit ? '1 (backup)' : '0 (main)', offset: off, length: 4, bitOffset: 3, bitLength: 1 },
        { name: 'S (Source Switch)', value: sBit, displayValue: sBit ? '1 (switched)' : '0 (not switched)', offset: off, length: 4, bitOffset: 4, bitLength: 1 },
        { name: 'Reserved', value: resv, displayValue: toHex(resv, 7), offset: off, length: 4, bitOffset: 5, bitLength: 27 },
      ],
    });
  } else if (body.remaining > 0) {
    pushTrailingBytes(body, fields, 'Loss TLV Trailing Bytes');
  }
  if (body.remaining >= 8) {
    const off = body.absoluteOffset;
    pkts = body.readUint64();
    fields.push({ name: 'Pkts (Packet Count)', value: pkts.toString(), displayValue: `${pkts} packets (${toHex(pkts, 16)})`, offset: off, length: 8 });
  }
  if (body.remaining >= 8) {
    const off = body.absoluteOffset;
    bytes = body.readUint64();
    fields.push({ name: 'Bytes (Byte Count)', value: bytes.toString(), displayValue: `${bytes} bytes (${toHex(bytes, 16)})`, offset: off, length: 8 });
  }
  if (body.remaining > 0) pushTrailingBytes(body, fields, 'Loss TLV Trailing Bytes');
  const parts: string[] = [];
  if (pkts !== null) parts.push(`${pkts} pkts`);
  if (bytes !== null) parts.push(`${bytes} bytes`);
  return { fields, display: `Loss TLV${parts.length > 0 ? `: ${parts.join(', ')}` : ''}` };
}

/** Delay TLV body = Tlp Id(32b) | flags(4B) | Timestamp(64b) | Pkt Length(32b) = 20 bytes. */
function parseIpfpmDelayBody(body: PacketReader): TlvBodyResult {
  const fields: ParsedField[] = [];
  let tlpId: number | null = null;
  let ts: bigint | null = null;
  let pktLen: number | null = null;
  if (body.remaining >= 4) {
    const off = body.absoluteOffset;
    tlpId = body.readUint32();
    fields.push({ name: 'Tlp ID', value: tlpId, displayValue: `${tlpId} (${toHex(tlpId, 8)})`, offset: off, length: 4 });
  }
  if (body.remaining >= 4) {
    const off = body.absoluteOffset;
    const word = body.readUint32();
    const tBit = (word >>> 31) & 0x01;
    const iBit = (word >>> 30) & 0x01;
    const fBit = (word >>> 29) & 0x01;
    const wBit = (word >>> 28) & 0x01;
    const rBit = (word >>> 27) & 0x01;
    const sBit = (word >>> 26) & 0x01;
    const resv = word & 0x03ffffff;
    fields.push({
      name: 'Delay Flags (T / I / F / W / R / S / Resv)',
      value: word,
      displayValue: `T: ${tBit} (${tBit ? 'per-hop TLP' : 'end-to-end TLP'}), I: ${iBit} (${iBit ? 'egress' : 'ingress'}), F: ${fBit} (${fBit ? 'backward' : 'forward'}), W: ${wBit} (${wBit ? 'two-way' : 'one-way'}), R: ${rBit} (${rBit ? 'backup source' : 'main source'}), S: ${sBit} (${sBit ? 'source switched' : 'no source switch'}), Resv: ${toHex(resv, 7)}`,
      offset: off,
      length: 4,
      children: [
        { name: 'T (TLP Type)', value: tBit, displayValue: tBit ? '1 (per-hop TLP)' : '0 (end-to-end TLP)', offset: off, length: 4, bitOffset: 0, bitLength: 1 },
        { name: 'I (Node Marker)', value: iBit, displayValue: iBit ? '1 (egress)' : '0 (ingress)', offset: off, length: 4, bitOffset: 1, bitLength: 1 },
        { name: 'F (Direction)', value: fBit, displayValue: fBit ? '1 (backward)' : '0 (forward)', offset: off, length: 4, bitOffset: 2, bitLength: 1 },
        { name: 'W (One-way / Two-way)', value: wBit, displayValue: wBit ? '1 (two-way)' : '0 (one-way)', offset: off, length: 4, bitOffset: 3, bitLength: 1 },
        { name: 'R (Multicast Source)', value: rBit, displayValue: rBit ? '1 (backup)' : '0 (main)', offset: off, length: 4, bitOffset: 4, bitLength: 1 },
        { name: 'S (Source Switch)', value: sBit, displayValue: sBit ? '1 (switched)' : '0 (not switched)', offset: off, length: 4, bitOffset: 5, bitLength: 1 },
        { name: 'Reserved', value: resv, displayValue: toHex(resv, 7), offset: off, length: 4, bitOffset: 6, bitLength: 26 },
      ],
    });
  }
  if (body.remaining >= 8) {
    const off = body.absoluteOffset;
    ts = body.readUint64();
    fields.push({ name: 'Timestamp', value: ts.toString(), displayValue: `${toHex(ts, 16)} (${ts})`, offset: off, length: 8 });
  }
  if (body.remaining >= 4) {
    const off = body.absoluteOffset;
    pktLen = body.readUint32();
    fields.push({ name: 'Pkt Length', value: pktLen, displayValue: `${pktLen} bytes`, offset: off, length: 4 });
  }
  if (body.remaining > 0) pushTrailingBytes(body, fields, 'Delay TLV Trailing Bytes');
  const parts: string[] = [];
  if (tlpId !== null) parts.push(`Tlp ID ${tlpId}`);
  if (ts !== null) parts.push(`Timestamp ${toHex(ts, 16)}`);
  if (pktLen !== null) parts.push(`${pktLen} bytes`);
  return { fields, display: `Delay TLV${parts.length > 0 ? `: ${parts.join(', ')}` : ''}` };
}

/** Error TLV body = F(1b) | ErrNo(7b) | Resv(24b) = 4 bytes. */
function parseIpfpmErrorBody(body: PacketReader): TlvBodyResult {
  const fields: ParsedField[] = [];
  if (body.remaining >= 4) {
    const off = body.absoluteOffset;
    const word = body.readUint32();
    const fBit = (word >>> 31) & 0x01;
    const errNo = (word >>> 24) & 0x7f;
    const resv = word & 0xffffff;
    fields.push({
      name: 'Error Flags (F / ErrNo / Resv)',
      value: word,
      displayValue: `F: ${fBit} (${fBit ? 'backward' : 'forward'}), ErrNo: ${errNo}, Resv: ${toHex(resv, 6)}`,
      offset: off,
      length: 4,
      children: [
        { name: 'F (Direction)', value: fBit, displayValue: fBit ? '1 (backward)' : '0 (forward)', offset: off, length: 4, bitOffset: 0, bitLength: 1 },
        { name: 'ErrNo (Error Code)', value: errNo, displayValue: `${errNo}`, offset: off, length: 4, bitOffset: 1, bitLength: 7 },
        { name: 'Reserved', value: resv, displayValue: toHex(resv, 6), offset: off, length: 4, bitOffset: 8, bitLength: 24 },
      ],
    });
    if (body.remaining > 0) pushTrailingBytes(body, fields, 'Error TLV Trailing Bytes');
    return { fields, display: `Error TLV: F ${fBit}, ErrNo ${errNo}` };
  }
  if (body.remaining > 0) pushTrailingBytes(body, fields, 'Error TLV Trailing Bytes');
  return { fields, display: 'Error TLV (truncated)' };
}

/** Auth TLV body = Key Id(16b) | Key(variable, 32B for hmac-sha256). */
function parseIpfpmAuthBody(body: PacketReader, tlvType: number): TlvBodyResult {
  const total = body.length;
  const fields: ParsedField[] = [];
  let keyId: number | null = null;
  let keyLen = 0;
  if (body.remaining >= 2) {
    const off = body.absoluteOffset;
    keyId = body.readUint16();
    fields.push({ name: 'Key ID', value: keyId, displayValue: `${keyId} (${toHex(keyId, 4)})`, offset: off, length: 2 });
  }
  if (body.remaining > 0) {
    const off = body.absoluteOffset;
    const key = body.readRemaining();
    keyLen = key.length;
    fields.push({ name: 'Key (HMAC-SHA256)', value: bytesToHex(key), displayValue: `${key.length} bytes: ${bytesToHex(key)}`, offset: off, length: key.length });
  }
  let display: string;
  if (keyId === null) {
    display = `Auth TLV: ${total} bytes (truncated Key ID)`;
  } else {
    display = `Auth TLV: Key ID ${keyId}, Key ${keyLen} bytes`;
  }
  if (tlvType !== IPFPM_AUTH_TLV) display += ` (Type ${toHex(tlvType, 4)})`;
  return { fields, display };
}

/**
 * Instance TLV body = Period(8b) | Instance Id(16b) | Sample Interval(32b, s) |
 * Seq(32b) | E(1b) | MG(1b) | Resv(14b) = 13 bytes, followed by 0..n Loss
 * (0x01), 0..n Delay (0x02) and 0..1 Error (0x03) sub-TLVs (16-bit T/L).
 */
function parseIpfpmInstanceBody(body: PacketReader): TlvBodyResult {
  const total = body.length;
  const fields: ParsedField[] = [];
  if (body.remaining < 13) {
    pushTrailingBytes(body, fields, 'Truncated Instance Data');
    return { fields, display: `Instance TLV: ${total} bytes (truncated fixed header)` };
  }
  const off = body.absoluteOffset;
  const period = body.readUint8();
  const instanceId = body.readUint16();
  const sampleInterval = body.readUint32();
  const seq = body.readUint32();
  const flagsOff = body.absoluteOffset;
  const flags = body.readUint16();
  const eBit = (flags >>> 15) & 0x01;
  const mgBit = (flags >>> 14) & 0x01;
  const resv = flags & 0x3fff;
  fields.push(
    { name: 'Period', value: period, displayValue: `${period}`, offset: off, length: 1 },
    { name: 'Instance ID', value: instanceId, displayValue: `${instanceId} (${toHex(instanceId, 4)})`, offset: off + 1, length: 2 },
    { name: 'Sample Interval', value: sampleInterval, displayValue: `${sampleInterval} s`, offset: off + 3, length: 4 },
    { name: 'Seq', value: seq, displayValue: `${seq} (${toHex(seq, 8)})`, offset: off + 7, length: 4 },
    {
      name: 'Flags (E / MG / Resv)',
      value: flags,
      displayValue: `E: ${eBit} (${eBit ? 'last fragment' : 'more fragments follow'}), MG: ${mgBit} (${mgBit ? 'multicast' : 'unicast'}), Resv: ${toHex(resv, 4)}`,
      offset: flagsOff,
      length: 2,
      children: [
        { name: 'E (Last Fragment)', value: eBit, displayValue: eBit ? '1 (last fragment)' : '0 (more fragments)', offset: flagsOff, length: 2, bitOffset: 0, bitLength: 1 },
        { name: 'MG (Multicast)', value: mgBit, displayValue: mgBit ? '1 (multicast)' : '0 (unicast)', offset: flagsOff, length: 2, bitOffset: 1, bitLength: 1 },
        { name: 'Reserved', value: resv, displayValue: toHex(resv, 4), offset: flagsOff, length: 2, bitOffset: 2, bitLength: 14 },
      ],
    },
  );
  const subSummaries: string[] = [];
  let guard = 0;
  while (body.remaining > 0 && guard++ < 128) {
    if (body.remaining < 4) {
      pushTrailingBytes(body, fields, 'IP FPM Sub-TLV Trailing Bytes');
      break;
    }
    const subOff = body.absoluteOffset;
    const subType = body.readUint16();
    const subLen = body.readUint16();
    const actual = Math.min(subLen, body.remaining);
    const subBody = body.createSubReader(actual);
    let subName: string;
    let res: TlvBodyResult;
    if (subType === IPFPM_SUB_LOSS) {
      subName = 'Loss TLV';
      res = parseIpfpmLossBody(subBody);
    } else if (subType === IPFPM_SUB_DELAY) {
      subName = 'Delay TLV';
      res = parseIpfpmDelayBody(subBody);
    } else if (subType === IPFPM_SUB_ERROR) {
      subName = 'Error TLV';
      res = parseIpfpmErrorBody(subBody);
    } else {
      subName = `Unknown Sub-TLV (${toHex(subType, 4)})`;
      const f: ParsedField[] = [];
      pushTrailingBytes(subBody, f, 'Data');
      res = { fields: f, display: `${subName}: ${actual} bytes` };
    }
    subSummaries.push(res.display);
    fields.push({
      name: `IP FPM Sub-TLV: ${subName}`,
      value: subType,
      displayValue: res.display,
      offset: subOff,
      length: 4 + actual,
      description: `IP FPM ${subName} (Type ${toHex(subType, 4)}, Length ${subLen} bytes)`,
      children: res.fields.length > 0 ? res.fields : undefined,
      tags: actual < subLen ? ['Truncated'] : undefined,
    });
  }
  if (body.remaining > 0) pushTrailingBytes(body, fields, 'IP FPM Sub-TLV Trailing Bytes');
  const display = `Instance TLV: Period ${period}, Instance ID ${instanceId}, Sample Interval ${sampleInterval} s, Seq ${seq}, ${subSummaries.length > 0 ? subSummaries.join('; ') : 'no sub-TLVs'}`;
  return { fields, display };
}

/**
 * Huawei IP FPM (IP Flow Performance Measurement) parser
 * (cd_feature_ipfpm_message): 12-byte header + bounded 16-bit Type/Length TLV
 * loop (Instance TLV 0x10 with nested Loss/Delay/Error sub-TLVs, optional
 * Auth TLV). PDU Length bounds the TLV area; any bytes after the PDU are
 * handed to the next layer as payload.
 */
export function parseIPFPM(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 12) return null;
  const startOffset = reader.absoluteOffset;
  const fields = reader.fields;

  // Byte 0: Version (4b) + Reserved (4b); Byte 1: PDU Type.
  const b0Off = reader.absoluteOffset;
  const byte0 = reader.readUint8();
  const version = (byte0 >>> 4) & 0x0f;
  const reserved = byte0 & 0x0f;
  fields.push({
    name: 'Version / Reserved',
    value: byte0,
    displayValue: `Version: ${version}, Reserved: ${toHex(reserved, 2)}`,
    offset: b0Off,
    length: 1,
    children: [
      { name: 'Version', value: version, displayValue: `${version}`, offset: b0Off, length: 1, bitOffset: 0, bitLength: 4 },
      { name: 'Reserved', value: reserved, displayValue: toHex(reserved, 2), offset: b0Off, length: 1, bitOffset: 4, bitLength: 4 },
    ],
  });

  const pduTypeOff = reader.absoluteOffset;
  const pduType = reader.readUint8();
  const pduName = IPFPM_PDU_TYPES[pduType] || `Unknown PDU Type (${toHex(pduType, 2)})`;
  fields.push({ name: 'PDU Type', value: pduType, displayValue: `${pduName} (${toHex(pduType, 2)})`, offset: pduTypeOff, length: 1 });

  const pduLengthOff = reader.absoluteOffset;
  const pduLength = reader.readUint16();
  fields.push({ name: 'PDU Length', value: pduLength, displayValue: `${pduLength} bytes (12-byte header + ${Math.max(0, pduLength - 12)} body bytes)`, offset: pduLengthOff, length: 2 });

  const mcpOff = reader.absoluteOffset;
  const mcpBytes = reader.readBytes(4);
  const mcpIp = bytesToIPv4(mcpBytes);
  const mcpId = (((mcpBytes[0] ?? 0) << 24) | ((mcpBytes[1] ?? 0) << 16) | ((mcpBytes[2] ?? 0) << 8) | (mcpBytes[3] ?? 0)) >>> 0;
  fields.push({ name: 'MCP ID (Measurement Control Point)', value: mcpIp, displayValue: `${mcpIp} (${toHex(mcpId, 8)})`, offset: mcpOff, length: 4 });

  const dcpOff = reader.absoluteOffset;
  const dcpBytes = reader.readBytes(4);
  const dcpIp = bytesToIPv4(dcpBytes);
  const dcpId = (((dcpBytes[0] ?? 0) << 24) | ((dcpBytes[1] ?? 0) << 16) | ((dcpBytes[2] ?? 0) << 8) | (dcpBytes[3] ?? 0)) >>> 0;
  fields.push({ name: 'DCP ID (Data Collecting Point)', value: dcpIp, displayValue: `${dcpIp} (${toHex(dcpId, 8)})`, offset: dcpOff, length: 4 });

  // PDU Body: bounded by PDU Length (which includes the 12-byte header) and
  // by the remaining bytes. Only PDU Type 0x06 (Data Report) is documented to
  // carry Instance/Auth TLVs; PDU types 0x01-0x05 have no defined body layout
  // in cd_feature_ipfpm_message and are surfaced as raw payload instead of
  // being forced through the Instance TLV grammar.
  const bodyLen = Math.max(0, Math.min(pduLength - 12, reader.remaining));
  const area = reader.createSubReader(bodyLen);
  let instanceCount = 0;
  let authCount = 0;
  if (pduType !== 0x06) {
    if (area.remaining > 0) {
      const bodyOff = area.absoluteOffset;
      const raw = area.readRemaining();
      fields.push({
        name: `PDU Body (Undefined Layout for ${pduName})`,
        value: bytesToHex(raw),
        displayValue: `${raw.length} bytes: ${bytesToHex(raw)}`,
        offset: bodyOff,
        length: raw.length,
        description: `cd_feature_ipfpm_message only defines PDU Type 0x06 (Data Report); body layout for PDU Type ${toHex(pduType, 2)} (${pduName}) is unspecified`,
      });
    }
  } else {
    let guard = 0;
    while (area.remaining > 0 && guard++ < 64) {
      if (area.remaining < 4) {
        pushTrailingBytes(area, fields, 'PDU Body Trailing Bytes');
        break;
      }
      const tlvStart = area.absoluteOffset;
      const tlvType = area.readUint16();
      const tlvLen = area.readUint16();
      const actual = Math.min(tlvLen, area.remaining);
      const body = area.createSubReader(actual);
      const isInstance = tlvType === IPFPM_INSTANCE_TLV;
      // Only the documented Auth TLV type is labelled Auth TLV, and at most one
      // Auth TLV is allowed per PDU; unknown/extra entries stay Unknown TLV.
      const isAuth = tlvType === IPFPM_AUTH_TLV && authCount === 0;
      let tlvName: string;
      let res: TlvBodyResult;
      if (isInstance) {
        tlvName = 'Instance TLV';
        res = parseIpfpmInstanceBody(body);
        instanceCount++;
      } else if (isAuth) {
        tlvName = 'Auth TLV';
        res = parseIpfpmAuthBody(body, tlvType);
        authCount++;
      } else {
        tlvName = `Unknown TLV (${toHex(tlvType, 4)})`;
        const rawFields: ParsedField[] = [];
        pushTrailingBytes(body, rawFields, 'Unknown TLV Data');
        res = {
          fields: rawFields,
          display: `${tlvName}: ${actual} bytes${tlvType === IPFPM_AUTH_TLV ? ' (extra Auth TLV ignored: at most 1 allowed)' : ' (undefined top-level TLV)'}`,
        };
      }
      fields.push({
        name: `IP FPM TLV: ${tlvName}`,
        value: tlvType,
        displayValue: res.display,
        offset: tlvStart,
        length: 4 + actual,
        description: `IP FPM ${tlvName} (Type ${toHex(tlvType, 4)}, Length ${tlvLen} bytes)`,
        children: res.fields.length > 0 ? res.fields : undefined,
        tags: actual < tlvLen ? ['Truncated'] : undefined,
      });
    }
    if (area.remaining > 0) pushTrailingBytes(area, fields, 'PDU Body Trailing Bytes');
  }

  const headerLength = reader.absoluteOffset - startOffset;
  const payload = reader.readRemaining();
  const payloadOffset = payload.length > 0 ? reader.absoluteOffset - payload.length : undefined;
  const summary = pduType === 0x06
    ? `IP FPM ${pduName}, MCP: ${mcpIp}, DCP: ${dcpIp}, ${instanceCount} Instance TLV(s)${authCount > 0 ? `, ${authCount} Auth TLV` : ''}`
    : `IP FPM ${pduName}, MCP: ${mcpIp}, DCP: ${dcpIp}, ${bodyLen} byte(s) raw body (undefined PDU type layout)`;

  return {
    id: `ipfpm_${startOffset}`,
    protocol: 'IP FPM',
    layerCategory: 'Application',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength + payload.length,
    fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset,
    nextProtocol: null,
    docKey: 'cd_feature_ipfpm_message',
    color: '#14b8a6',
  };
}

// Registration.
registry.register('ifit', parseIFIT, ['ifit-telemetry', 'in-situ-telemetry']);
registry.register('ipfpm', parseIPFPM, ['ip flow performance measurement']);
registry.registerUdpPort(50000, 'ipfpm'); // Huawei IP FPM statistics/report port
registry.registerUdpPort(880, 'ipfpm'); // IP FPM over UDP 880 (telemetry-ipfpm-dc sample)
