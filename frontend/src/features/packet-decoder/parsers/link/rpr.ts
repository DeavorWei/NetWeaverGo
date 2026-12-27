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
  const idleOrFairness = frameType === 0 || frameType === 2;
  const pushRemainingAsTruncated = (): void => {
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
    if (reader.remaining < 16) {
      const rest = reader.readRemaining();
      fields.push({ name: "Truncated", value: rest, displayValue: bytesToHex(rest), offset: reader.absoluteOffset - rest.length, length: rest.length, isError: true, tags: ["Truncated"] });
    } else {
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
          fields.push({
            name: "Protocol Type",
            value: protoType,
            displayValue: etherTypeName(protoType),
            offset: protoOffset,
            length: 2,
          });
          next = { ns: "ethertype", value: protoType };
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
          fields.push({ name: "Control Type", value: ctrlType, displayValue: toHex(ctrlType, 2), offset: ctrlTypeOffset, length: 1 });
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
  const payload = reader.readRemaining();
  context.l2Protocol = "rpr";

  const summary = "RPR: " + ftName + " frame, Ringlet: " + ri + ", TTL: " + ttl;
  return {
    id: "layer_rpr_" + startOffset,
    protocol: 'RPR (IEEE 802.17)',
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength + payload.length,
    fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset,
    nextProtocol: next,
    docKey: "cd_feature_rpr_message_format",
    color: '#0ea5e9',
    truncated: reader.truncated ? true : undefined,
    warnings: reader.truncated ? ["RPR frame truncated"] : undefined,
  };
}

// Register the RPR parser ('rpr') for raw / Decode-As use only.
// EtherType 0x22f3 is TRILL (IEEE 802.1Qbb-era TRILL EtherType) and is NOT RPR;
// it must not be registered here.
registry.register('rpr', parseRPR, ['802.17', 'resilient-packet-ring']);
