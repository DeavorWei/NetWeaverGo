// frontend/src/features/packet-decoder/parsers/application/segmentRouting.ts
// SRv6 Segment Routing Header (SRH, RFC 8754) with a segment list bounded
// strictly to Last Entry + 1 and trailing TLVs bounded by createSubReader(srhEnd - cursor)
// (zero payload overrun). TLVs: Pad1 (0), PadN (4), HMAC (5), IFIT (130,
// cd_feature_ifit_message: 2B Rsv then the shared FIH + FIEH + metadata block).
// NOTE: SR-MPLS is intentionally NOT aliased here - the MPLS label stack is
// parsed by parsers/mpls/mpls.ts and SR-MPLS IS-IS TLV helpers live in
// parsers/link/isisSrExtensions.ts (parseIsisSrTlv).
import type { ParsedField, ParsedLayer, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, toHex } from '../../engine/utils';
import { IFIT_SRH_TLV_TYPE, parseIfitHeaderBlock } from './ifit';

/** SRH flag bits (MSB-0) per RFC 8754 Section 2.1. */
const SRH_FLAGS: { name: string; bit: number }[] = [
  { name: 'Unused / Protected (U)', bit: 0 },
  { name: 'Protected Flag (P)', bit: 1 },
  { name: 'OAM Flag (O)', bit: 2 },
  { name: 'Alert Flag (A)', bit: 3 },
];

/** Next-header dispatch per the frozen engine contract. */
function resolveNextHeader(nextHeader: number): ProtocolRef | string | null {
  if (nextHeader === 59) return null; // IPv6 No Next Header
  if (nextHeader === 143) return 'ethernet'; // SRv6 Ethernet (RFC 8986)
  if (nextHeader === 4) return 'ipv4';
  if (nextHeader === 41) return 'ipv6';
  return { ns: 'ipproto', value: nextHeader };
}

/** Decode one bounded SRH TLV value. */
function parseSrhTlvValue(val: PacketReader, tlvType: number): { display: string; children: ParsedField[] } {
  const children: ParsedField[] = [];
  let display = bytesToHex(val.readRemaining());
  val.seek(0);

  if (tlvType === 5 && val.remaining >= 2) {
    // HMAC TLV: Reserved (2B, D-bit at MSB) + Key ID (4B) + HMAC (32B).
    const off = val.absoluteOffset;
    const reservedWord = val.readUint16();
    const dBit = (reservedWord & 0x8000) !== 0;
    display = `HMAC TLV${dBit ? ' (D-bit set)' : ''}`;
    children.push({
      name: 'Flags (D-bit + Reserved)',
      value: reservedWord,
      displayValue: `D: ${dBit ? 1 : 0}, Reserved: ${toHex(reservedWord & 0x7fff, 4)}`,
      offset: off,
      length: 2,
    });
    if (val.remaining >= 4) {
      const keyOff = val.absoluteOffset;
      const keyId = val.readUint32();
      children.push({ name: 'HMAC Key ID', value: keyId, displayValue: `${keyId} (${toHex(keyId, 8)})`, offset: keyOff, length: 4 });
    }
    const hmac = val.readRemaining();
    if (hmac.length > 0) {
      children.push({
        name: 'HMAC',
        value: bytesToHex(hmac),
        displayValue: bytesToHex(hmac),
        offset: val.absoluteOffset - hmac.length,
        length: hmac.length,
      });
    }
  } else if (tlvType === IFIT_SRH_TLV_TYPE) {
    // Huawei IFIT TLV (cd_feature_ifit_message Section 2): the TLV value starts
    // with a 16-bit Rsv, then the shared FIH (+ optional FIEH + metadata) block
    // from ifit.ts. parseIfitHeaderBlock consumes exactly the IFIT header inside
    // this TLV's bounded sub-reader, so a truncated TLV can never overrun.
    const block = parseIfitHeaderBlock(val, { rsvBytes: 2 });
    if (block) {
      display = `IFIT TLV: ${block.summary}`;
      children.push(...block.fields);
      if (val.remaining > 0) {
        const extraOff = val.absoluteOffset;
        const extra = val.readRemaining();
        children.push({
          name: 'Trailing / Padding',
          value: bytesToHex(extra),
          displayValue: bytesToHex(extra),
          offset: extraOff,
          length: extra.length,
        });
      }
    }
  } else if (tlvType === 4) {
    display = `PadN (${val.remaining} bytes)`;
  }
  return { display, children };
}

export function parseSRv6(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 8) return null;

  // Reject non-SRH routing headers (registered on IPv6 ext 43).
  if (reader.peekUint8(2) !== 4) return null;

  const startOffset = reader.absoluteOffset;

  // Bound the WHOLE SRH (Hdr Ext Len counts 8-octet units, excluding the
  // first 8 octets). All segment / TLV parsing happens inside this bound.
  const hdrExtLen = reader.peekUint8(1);
  const totalByteLength = (hdrExtLen + 1) * 8;
  const srh = reader.createSubReader(totalByteLength);
  const fields = reader.fields;

  // Byte 0: Next Header.
  const nhOff = srh.absoluteOffset;
  const nextHeader = srh.readUint8();
  fields.push({ name: 'Next Header', value: nextHeader, displayValue: `${nextHeader} (${toHex(nextHeader, 2)})`, offset: nhOff, length: 1 });

  // Byte 1: Hdr Ext Len (value peeked above; advance the sub-reader past it).
  const hdrExtLenOff = srh.absoluteOffset;
  fields.push({ name: 'Hdr Ext Len', value: hdrExtLen, displayValue: `${hdrExtLen} (${totalByteLength} bytes total)`, offset: hdrExtLenOff, length: 1 });
  srh.skip(1);

  // Byte 2: Routing Type (4 = SRH).
  const rTypeOff = srh.absoluteOffset;
  srh.skip(1);
  fields.push({ name: 'Routing Type', value: 4, displayValue: 'Segment Routing Header (SRH: 4)', offset: rTypeOff, length: 1 });

  // Byte 3: Segments Left.
  const segLeftOff = srh.absoluteOffset;
  const segmentsLeft = srh.readUint8();
  fields.push({ name: 'Segments Left', value: segmentsLeft, displayValue: `${segmentsLeft}`, offset: segLeftOff, length: 1 });

  // Byte 4: Last Entry - the segment list is bounded STRICTLY to lastEntry + 1.
  const lastEntryOff = srh.absoluteOffset;
  const lastEntry = srh.readUint8();
  const numSegments = lastEntry + 1;
  fields.push({ name: 'Last Entry', value: lastEntry, displayValue: `${lastEntry} (${numSegments} segment(s) in list)`, offset: lastEntryOff, length: 1 });

  // Byte 5: Flags.
  const flagsOff = srh.absoluteOffset;
  const flags = srh.readUint8();
  const flagChildren: ParsedField[] = SRH_FLAGS.map((f) => {
    const set = (flags & (1 << (7 - f.bit))) !== 0;
    return {
      name: f.name,
      value: set,
      displayValue: set ? '1' : '0',
      offset: flagsOff,
      length: 1,
      bitOffset: f.bit,
      bitLength: 1,
    };
  });
  fields.push({ name: 'Flags', value: flags, displayValue: toHex(flags, 2), offset: flagsOff, length: 1, children: flagChildren });

  // Bytes 6-7: Tag.
  const tagOff = srh.absoluteOffset;
  const tag = srh.readUint16();
  fields.push({ name: 'Tag', value: tag, displayValue: toHex(tag, 4), offset: tagOff, length: 2 });

  // Segment List [0 .. Last Entry] (16 bytes each), bounded by lastEntry + 1.
  const segChildren: ParsedField[] = [];
  const segSummaries: string[] = [];
  for (let i = 0; i < numSegments && srh.remaining >= 16; i++) {
    const sOff = srh.absoluteOffset;
    const segSid = srh.readIPv6();
    const active = i === segmentsLeft;
    segSummaries.push(segSid);
    segChildren.push({
      name: `Segment List [${i}]${active ? ' (Active SID)' : ''}`,
      value: segSid,
      displayValue: `${segSid}${active ? ' (Active Segment)' : ''}`,
      offset: sOff,
      length: 16,
    });
  }
  if (segChildren.length > 0) {
    const firstSeg = segChildren[0];
    if (firstSeg) {
      fields.push({
        name: 'Segment List',
        value: segSummaries.join(' -> '),
        displayValue: `${segChildren.length} segment(s): [${segSummaries.join(', ')}]`,
        offset: firstSeg.offset,
        length: segChildren.length * 16,
        children: segChildren,
      });
    }
  }

  // Optional TLVs, bounded by the remaining SRH sub-reader bytes (this IS
  // createSubReader(srhEnd - cursor): zero payload overrun by construction).
  while (srh.remaining >= 1) {
    const tlvStart = srh.absoluteOffset;
    const tlvType = srh.readUint8();
    if (tlvType === 0) {
      // Pad1 is a single octet (type only, no Length field).
      fields.push({ name: 'Pad1 TLV', value: 0, displayValue: 'Pad1', offset: tlvStart, length: 1 });
      continue;
    }
    if (srh.remaining < 1) {
      // Truncated TLV header: the Length octet is missing.
      fields.push({
        name: `SRH TLV: Type ${tlvType} (truncated)`,
        value: tlvType,
        displayValue: `Truncated TLV (Type ${tlvType}, missing Length)`,
        offset: tlvStart,
        length: 1,
        tags: ['Truncated'],
        isError: true,
      });
      break;
    }
    const tlvLen = srh.readUint8();
    const val = srh.createSubReader(tlvLen);
    const result = parseSrhTlvValue(val, tlvType);
    const tlvName = tlvType === 4 ? 'PadN' : tlvType === 5 ? 'HMAC' : tlvType === IFIT_SRH_TLV_TYPE ? 'IFIT' : `Type ${tlvType}`;
    // The value may have been clamped to the remaining SRH bytes when the
    // declared TLV length overruns a truncated frame: use the actual value
    // length so the field never extends past the buffer.
    const actualTlvLen = val.length;
    fields.push({
      name: `SRH TLV: ${tlvName}`,
      value: tlvType,
      displayValue: result.display,
      offset: tlvStart,
      length: 2 + actualTlvLen,
      description: `SRH TLV (Type: ${tlvType}, Length: ${tlvLen})`,
      children: result.children,
    });
  }

  const srhHeaderLength = srh.buffer.length; // bounded SRH size actually available
  const payload = reader.readRemaining();
  const payloadOffset = payload.length > 0 ? reader.absoluteOffset - payload.length : undefined;

  return {
    id: `srv6_${startOffset}`,
    protocol: 'SRv6',
    layerCategory: 'Routing',
    summary: `Segment Routing IPv6 (SRH), Segments Left: ${segmentsLeft}/${numSegments}, Next Header: ${nextHeader}`,
    headerLength: srhHeaderLength,
    offset: startOffset,
    length: srhHeaderLength + payload.length,
    fields: reader.fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset,
    nextProtocol: resolveNextHeader(nextHeader),
    docKey: 'cd_feature_segment_routing_ipv6_message',
    color: '#8b5cf6',
  };
}

// Registration. No 'sr-mpls' alias on purpose: SR-MPLS is handled by the
// MPLS label-stack parser plus the IS-IS SR extensions helper module.
registry.register('srv6', parseSRv6, ['srh']);
registry.registerIpv6Ext(43, 'srv6'); // IPv6 Routing Header -> SRH
