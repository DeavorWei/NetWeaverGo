// frontend/src/features/packet-decoder/parsers/link/rpr.ts
/**
 * RPR (Resilient Packet Ring, IEEE 802.17 Clause 9.2) parser - Phase 3C
 * full rewrite against cd_feature_rpr_message_format.
 *
 * Byte 0 = TTL, byte 1 = Base Control (RI ringlet, FE fairness eligible,
 * FT frame type 0=Idle / 1=Control / 2=Fairness / 3=Data, SC service
 * class, WE wrap eligible, P parity). Fairness/Idle frames carry the
 * 16-byte fairness structure; Data/Control frames carry destination and
 * source MAC, TTL base, extended control, HEC and the protocol type
 * (Data) or control type/version (Control).
 */
import type { ParsedField, ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from "../../engine/PacketReader";
import { registry } from "../../engine/registry";
import { bytesToHex, bytesToMac, toHex } from "../../engine/utils";

/** IEEE 802.17 frame types (Base Control FT bits). */
export const RPR_FRAME_TYPES: Record<number, string> = {
  0: 'Idle',
  1: 'Control',
  2: 'Fairness',
  3: 'Data',
};

/** IEEE 802.17 service classes. */
export const RPR_SERVICE_CLASSES: Record<number, string> = {
  0: 'Class C (best effort)',
  1: 'Class B (committed / excess information rate)',
  2: 'Class A1 (reserved)',
  3: 'Class A0 (allocated bandwidth)',
};

/** IEEE 802.17 Control Type names (0x01..0x0C), per cd_feature_rpr_message_format. */
export const RPR_CONTROL_TYPES: Record<number, string> = {
  0x01: 'ATD (Attribute Discovery)',
  0x02: 'TP (Topology and Protection Protocol)',
  0x03: 'TC (Topology and Protection Checksum)',
  0x04: 'LRTT Request (Link Round-Trip Time measurement request)',
  0x05: 'LRTT Response (Link Round-Trip Time measurement response)',
  0x06: 'FDD (Fairness Differential Delay)',
  0x07: 'OAM Echo Request',
  0x08: 'OAM Echo Response',
  0x09: 'OAM Flush',
  0x0a: 'OAM Organization Specific',
  0x0b: 'OAM SAS Notify',
  0x0c: 'PIRC Mate Status Notify',
};

const ETHER_TYPE_NAMES: Record<number, string> = {
  0x0800: 'IPv4',
  0x0806: 'ARP',
  0x8035: 'RARP',
  0x809b: 'AppleTalk (EtherTalk)',
  0x8100: '802.1Q VLAN',
  0x86dd: 'IPv6',
  0x8808: 'MAC Control (PAUSE/LACP)',
  0x8809: 'Slow Protocols',
  0x88cc: 'LLDP',
};

function etherTypeName(etype: number): string {
  const name = ETHER_TYPE_NAMES[etype];
  return name ? name + " (" + toHex(etype, 4) + ")" : toHex(etype, 4);
}

/** Declared SDU length for payloads whose protocol carries a length field. */
function declaredSduLength(protoType: number, payload: Uint8Array): number | null {
  if (protoType === 0x0800) {
    if (payload.length < 20 || ((payload[0] ?? 0) >> 4) !== 4) return null;
    const ihl = ((payload[0] ?? 0) & 0x0f) * 4;
    if (ihl < 20 || payload.length < ihl) return null;
    const totalLen = ((payload[2] ?? 0) << 8) | (payload[3] ?? 0);
    if (totalLen < ihl || totalLen > payload.length) return null;
    return totalLen;
  }
  if (protoType === 0x86dd) {
    if (payload.length < 40 || ((payload[0] ?? 0) >> 4) !== 6) return null;
    const payloadLen = ((payload[4] ?? 0) << 8) | (payload[5] ?? 0);
    const totalLen = 40 + payloadLen;
    if (totalLen > payload.length) return null;
    return totalLen;
  }
  if (protoType === 0x0806) {
    if (payload.length < 8) return null;
    const hlen = payload[4] ?? 0;
    const plen = payload[5] ?? 0;
    const totalLen = 8 + 2 * hlen + 2 * plen;
    if (totalLen > payload.length) return null;
    return totalLen;
  }
  if (protoType < 1536) {
    if (protoType > payload.length) return null;
    return protoType;
  }
  return null;
}

/**
 * RPR parser. Registered as `rpr` (raw / Decode-As only: EtherType 0x22f3
 * is TRILL, not RPR, and is deliberately not registered to this parser).
 */
export function parseRPR(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 2) return null;
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  // Byte 0: TTL; Byte 1: Base Control.
  const ttlOffset = reader.absoluteOffset;
  const ttl = reader.readUint8();
  const baseCtrlOffset = reader.absoluteOffset;
  const baseCtrl = reader.readUint8();
  const ri = (baseCtrl >> 7) & 0x01;
  const fe = (baseCtrl >> 6) & 0x01;
  const frameType = (baseCtrl >> 4) & 0x03;
  const sc = (baseCtrl >> 2) & 0x03;
  const we = (baseCtrl >> 1) & 0x01;
  const parity = baseCtrl & 0x01;
  const ftName = RPR_FRAME_TYPES[frameType] ?? "Type " + frameType;
  fields.push({
    name: 'TTL',
    value: ttl,
    displayValue: String(ttl),
    offset: ttlOffset,
    length: 1,
  });
  fields.push({
    name: 'Base Control',
    value: baseCtrl,
    displayValue: ftName + " frame, Ringlet " + ri + ", SC " + sc,
    offset: baseCtrlOffset,
    length: 1,
    children: [
      { name: 'RI (Ringlet ID)', value: ri, displayValue: ri === 0 ? '0 (Ringlet 0)' : '1 (Ringlet 1)', offset: baseCtrlOffset, length: 1, bitOffset: 0, bitLength: 1 },
      { name: 'FE (Fairness Eligible)', value: fe, displayValue: fe === 1 ? '1 (fairness eligible)' : '0 (not fair)', offset: baseCtrlOffset, length: 1, bitOffset: 1, bitLength: 1 },
      { name: 'FT (Frame Type)', value: frameType, displayValue: frameType + ' (' + ftName + ')', offset: baseCtrlOffset, length: 1, bitOffset: 2, bitLength: 2 },
      { name: 'SC (Service Class)', value: sc, displayValue: sc + ' (' + (RPR_SERVICE_CLASSES[sc] ?? 'Class ' + sc) + ')', offset: baseCtrlOffset, length: 1, bitOffset: 4, bitLength: 2 },
      { name: 'WE (Wrap Eligible)', value: we, displayValue: we === 1 ? '1 (wrap eligible)' : '0 (no wrap)', offset: baseCtrlOffset, length: 1, bitOffset: 6, bitLength: 1 },
      { name: 'P (Parity)', value: parity, displayValue: String(parity), offset: baseCtrlOffset, length: 1, bitOffset: 7, bitLength: 1 },
    ],
  });

  let next: ProtocolRef | string | null = null;
  let dataProtoType: number | null = null;
  const warnings: string[] = [];
  let frameTruncated = false;
  const idleOrFairness = frameType === 0 || frameType === 2;
  const pushRemainingAsTruncated = (): void => {
    frameTruncated = true;
    if (!warnings.includes('RPR Idle/Fairness frame truncated')) {
      warnings.push('RPR Idle/Fairness frame truncated');
    }
    if (reader.remaining <= 0) return;
    const off = reader.absoluteOffset;
    const rest = reader.readRemaining();
    fields.push({ name: "Truncated / Trailing", value: rest, displayValue: bytesToHex(rest), offset: off, length: rest.length, isError: true, tags: ["Truncated"] });
  };

  if (idleOrFairness) {
    // Fairness (FT=2): TTL/BC(2) + SMAC(6) + fairnessHeader(2) + fairRate(2) + FCS(4).
    // Idle (FT=0):     TTL/BC(2) + SMAC(6) + idlePayload(4) + FCS(4).
    // Both are 16-byte frames on the wire per cd_feature_rpr_message_format.
    if (reader.remaining < 6) {
      frameTruncated = true;
      warnings.push('RPR Idle/Fairness frame truncated: fewer than 6 SMAC bytes present');
      const rest = reader.readRemaining();
      fields.push({ name: "Truncated", value: rest, displayValue: bytesToHex(rest), offset: reader.absoluteOffset - rest.length, length: rest.length, isError: true, tags: ["Truncated"] });
    } else {
      const srcOffset = reader.absoluteOffset;
      const srcMac = reader.readBytes(6);
      fields.push({ name: "Source MAC", value: srcMac, displayValue: bytesToMac(srcMac), offset: srcOffset, length: 6 });
      if (frameType === 2) {
        // Fairness frame: fairnessHeader (Version: 0 = Single Choke, 1 = Multi Choke).
        // The doc (cd_feature_rpr_message_format) describes the 2-byte
        // fairnessHeader by Version semantics only; the 2-bit Version is read
        // from the most significant bits of the 16-bit field and the low 14
        // bits are reserved.
        if (reader.remaining >= 2) {
          const fhOffset = reader.absoluteOffset;
          const fh = reader.readUint16();
          const version = (fh >>> 14) & 0x03;
          const versionLabel = version === 0 ? 'Single Choke Fairness' : version === 1 ? 'Multi Choke Fairness' : 'Reserved';
          const versionName = 'Version ' + version + ' (' + versionLabel + ')';
          fields.push({
            name: "Fairness Header",
            value: fh,
            displayValue: toHex(fh, 4) + " (" + versionName + ")",
            description: "fairnessHeader: Version=0 Single Choke fairness (point-to-point, every fairness cycle), Version=1 Multi Choke fairness (broadcast, every 10 cycles)",
            offset: fhOffset,
            length: 2,
            children: [
              { name: 'Version', value: version, displayValue: version + ' (' + versionLabel + ')', offset: fhOffset, length: 2, bitOffset: 0, bitLength: 2 },
              { name: 'Reserved', value: fh & 0x3fff, displayValue: toHex(fh & 0x3fff, 4), offset: fhOffset, length: 2, bitOffset: 2, bitLength: 14 },
            ],
          });
        } else {
          pushRemainingAsTruncated();
        }
        // fairRate (2B): quantised rate.
        if (reader.remaining >= 2) {
          const frOffset = reader.absoluteOffset;
          const fr = reader.readUint16();
          fields.push({ name: "Fair Rate", value: fr, displayValue: String(fr) + " (" + toHex(fr, 4) + ")", offset: frOffset, length: 2 });
        } else {
          pushRemainingAsTruncated();
        }
      } else {
        // Idle frame: idlePayload (4B, default all zero, ignored by the receiver).
        if (reader.remaining >= 4) {
          const idleOffset = reader.absoluteOffset;
          const idle = reader.readBytes(4);
          fields.push({
            name: "Idle Payload",
            value: bytesToHex(idle),
            displayValue: "0x" + bytesToHex(idle) + " (idle payload, ignored by receiver)",
            description: "idlePayload (4 bytes), default all zero",
            offset: idleOffset,
            length: 4,
          });
        } else {
          pushRemainingAsTruncated();
        }
      }
      // FCS (4B): Frame Check Sequence over everything except TTL/Base Control.
      if (reader.remaining >= 4) {
        const fcsOffset = reader.absoluteOffset;
        const fcs = reader.readBytes(4);
        fields.push({
          name: "FCS (Frame Check Sequence)",
          value: fcs,
          displayValue: bytesToHex(fcs, true),
          description: "32-bit CRC over the frame (TTL and Base Control excluded); not verified against the original ring stream",
          offset: fcsOffset,
          length: 4,
        });
      } else {
        pushRemainingAsTruncated();
      }
    }
  } else {
    // Data / Control frame: Dst MAC, Src MAC, TTL Base, Extended Control,
    // HEC, then Protocol Type (Data) or Control Type/Version (Control).
    // Full Data/Control header after TTL+Base Control is 18 bytes (16-byte
    // descriptor + 2-byte type/version).
    const descriptorBytesAvailable = reader.remaining;
    if (reader.remaining < 16) {
      frameTruncated = true;
      warnings.push('RPR Data/Control frame truncated: fewer than 16 descriptor bytes present');
      const rest = reader.readRemaining();
      fields.push({ name: "Truncated", value: rest, displayValue: bytesToHex(rest), offset: reader.absoluteOffset - rest.length, length: rest.length, isError: true, tags: ["Truncated"] });
    } else {
      if (descriptorBytesAvailable < 18) {
        frameTruncated = true;
        warnings.push('RPR Data/Control descriptor truncated: missing 2-byte protocol/control type field');
      }
      const dstOffset = reader.absoluteOffset;
      const dstMac = reader.readBytes(6);
      fields.push({ name: "Destination MAC", value: dstMac, displayValue: bytesToMac(dstMac), offset: dstOffset, length: 6 });
      const srcOffset = reader.absoluteOffset;
      const srcMac = reader.readBytes(6);
      fields.push({ name: "Source MAC", value: srcMac, displayValue: bytesToMac(srcMac), offset: srcOffset, length: 6 });

      const ttlBaseOffset = reader.absoluteOffset;
      const ttlBase = reader.readUint8();
      fields.push({ name: "TTL Base", value: ttlBase, displayValue: String(ttlBase), offset: ttlBaseOffset, length: 1 });

      const extOffset = reader.absoluteOffset;
      const extCtrl = reader.readUint8();
      const ef = (extCtrl >> 7) & 0x01;
      const floodForm = (extCtrl >> 6) & 0x01;
      const passedSrc = (extCtrl >> 5) & 0x01;
      const strictOrder = (extCtrl >> 4) & 0x01;
      const extReserved = extCtrl & 0x0f;
      fields.push({
        name: "Extended Control",
        value: extCtrl,
        displayValue: toHex(extCtrl, 2),
        offset: extOffset,
        length: 1,
        children: [
          { name: 'EF (Egress Filter)', value: ef, displayValue: String(ef), offset: extOffset, length: 1, bitOffset: 0, bitLength: 1 },
          { name: 'FloodForm (Flood Form)', value: floodForm, displayValue: String(floodForm), offset: extOffset, length: 1, bitOffset: 1, bitLength: 1 },
          { name: 'PassedSrc (Passed Source)', value: passedSrc, displayValue: String(passedSrc), offset: extOffset, length: 1, bitOffset: 2, bitLength: 1 },
          { name: 'StrictOrder (Strict Order)', value: strictOrder, displayValue: String(strictOrder), offset: extOffset, length: 1, bitOffset: 3, bitLength: 1 },
          { name: 'Reserved', value: extReserved, displayValue: String(extReserved), offset: extOffset, length: 1, bitOffset: 4, bitLength: 4 },
        ],
      });

      const hecOffset = reader.absoluteOffset;
      const hec = reader.readUint16();
      fields.push({ name: "HEC (Header Error Check)", value: hec, displayValue: toHex(hec, 4), offset: hecOffset, length: 2 });

      if (frameType === 3) {
        // Data frame: Protocol Type dispatches the inner payload. Only a
        // complete 2-byte EtherType is a trustworthy dispatch target; on a
        // truncated frame record the bytes that are actually present.
        const protoOffset = reader.absoluteOffset;
        const protoBytes = reader.readBytes(2);
        if (protoBytes.length === 2) {
          const protoType = ((protoBytes[0] ?? 0) << 8) | (protoBytes[1] ?? 0);
          const is8023Length = protoType < 1536;
          dataProtoType = protoType;
          fields.push({
            name: "Protocol Type",
            value: protoType,
            displayValue: is8023Length ? `Length: ${protoType} bytes (802.3/LLC)` : etherTypeName(protoType),
            offset: protoOffset,
            length: 2,
          });
          if (is8023Length) {
            // RPR Data frames with Length/Type <= 1500 carry an 802.3 MSDU
            // whose payload begins with LLC/SNAP, not an EtherType.
            context.metadata['frameLength'] = protoType;
            context.metadata['l2Protocol'] = 'ieee-802.3';
            next = 'llc';
          } else {
            next = { ns: "ethertype", value: protoType };
          }
        } else if (protoBytes.length === 1) {
          const partial = protoBytes[0] ?? 0;
          fields.push({
            name: "Protocol Type (truncated)",
            value: partial,
            displayValue: "truncated: " + toHex(partial, 2),
            offset: protoOffset,
            length: 1,
            isError: true,
            tags: ["Truncated"],
          });
        }
      } else {
        // Control frame: Control Type (1B) + Control Version (1B).
        if (reader.remaining >= 1) {
          const ctrlTypeOffset = reader.absoluteOffset;
          const ctrlType = reader.readUint8();
          const ctrlName = RPR_CONTROL_TYPES[ctrlType] ?? 'Reserved';
          fields.push({
            name: "Control Type",
            value: ctrlType,
            displayValue: `${toHex(ctrlType, 2)} (${ctrlName})`,
            description: 'RPR control frame type (0x01..0x0C defined by IEEE 802.17)',
            offset: ctrlTypeOffset,
            length: 1,
          });
        }
        if (reader.remaining >= 1) {
          const ctrlVerOffset = reader.absoluteOffset;
          const ctrlVersion = reader.readUint8();
          fields.push({ name: "Control Version", value: ctrlVersion, displayValue: String(ctrlVersion), offset: ctrlVerOffset, length: 1 });
        }
      }
    }
  }

  const headerLength = reader.absoluteOffset - startOffset;
  const payloadOffset = reader.absoluteOffset;
  const rawPayload = reader.readRemaining();
  let payload: Uint8Array = rawPayload;

  if (frameType === 3 && dataProtoType !== null && rawPayload.length > 0) {
    // Data frame: FCS is the trailing 4 bytes after the declared SDU length
    // (plus any 802.3/interface padding). Only strip it when a length field
    // proves the trailing bytes exist, so a captured frame without FCS (the
    // curated link-rpr-frame sample) keeps its complete inner packet.
    const declaredLen = declaredSduLength(dataProtoType, rawPayload);
    if (declaredLen !== null && rawPayload.length - declaredLen >= 4) {
      const sduEnd = declaredLen;
      const fcsOffset = payloadOffset + rawPayload.length - 4;
      const fcsBytes = rawPayload.subarray(rawPayload.length - 4);
      const padLen = rawPayload.length - 4 - sduEnd;
      if (padLen > 0) {
        const padBytes = rawPayload.subarray(sduEnd, rawPayload.length - 4);
        fields.push({ name: 'Padding', value: padBytes, displayValue: bytesToHex(padBytes), offset: payloadOffset + sduEnd, length: padLen });
      }
      fields.push({
        name: 'FCS (Frame Check Sequence)',
        value: fcsBytes,
        displayValue: bytesToHex(fcsBytes, true),
        description: '32-bit CRC over the protocol type and data; not verified against the original ring stream',
        offset: fcsOffset,
        length: 4,
      });
      payload = rawPayload.subarray(0, sduEnd);
    }
  } else if (frameType === 1 && rawPayload.length > 4) {
    // Control frame: trailing 4 bytes are the FCS. A 4-byte payload is kept
    // as control data because it is indistinguishable from a data-only frame.
    const fcsOffset = payloadOffset + rawPayload.length - 4;
    const fcsBytes = rawPayload.subarray(rawPayload.length - 4);
    fields.push({
      name: 'FCS (Frame Check Sequence)',
      value: fcsBytes,
      displayValue: bytesToHex(fcsBytes, true),
      description: '32-bit CRC over the control type and data; not verified against the original ring stream',
      offset: fcsOffset,
      length: 4,
    });
    payload = rawPayload.subarray(0, rawPayload.length - 4);
  }
  context.l2Protocol = "rpr";

  const summary = "RPR: " + ftName + " frame, Ringlet: " + ri + ", TTL: " + ttl;
  return {
    id: "layer_rpr_" + startOffset,
    protocol: 'RPR (IEEE 802.17)',
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength + rawPayload.length,
    fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset,
    nextProtocol: next,
    docKey: "cd_feature_rpr_message_format",
    color: '#0ea5e9',
    truncated: frameTruncated || reader.truncated ? true : undefined,
    warnings: warnings.length > 0
      ? warnings
      : reader.truncated
        ? ["RPR frame truncated"]
        : undefined,
  };
}

// Register the RPR parser ('rpr') for raw / Decode-As use only.
// EtherType 0x22f3 is TRILL (IEEE 802.1Qbb-era TRILL EtherType) and is NOT RPR;
// it must not be registered here.
registry.register('rpr', parseRPR, ['802.17', 'resilient-packet-ring']);
