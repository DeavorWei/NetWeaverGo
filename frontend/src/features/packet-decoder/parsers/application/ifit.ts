// frontend/src/features/packet-decoder/parsers/application/ifit.ts
// Huawei IFIT (In-situ Flow Information Telemetry):
//   a) MPLS IFIT: FII indication label (12) + FIH (+ optional FIEH) chaining
//      the inner IPv4 / IPv6 / MPLS / Ethernet payload;
//   b) SRv6 IFIT (SRH TLV 130 value / DOH option value): FIH + extension word;
//   c) standalone telemetry header fallback.
// A dedicated IP FPM parser (cd_feature_ipfpm_message) is also provided.
import type { ParsedField, ParsedLayer, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, toHex } from '../../engine/utils';

const IFIT_PERIODS: Record<number, string> = {
  0: '1 s (0)',
  1: '10 s (1)',
  2: '30 s (2)',
  3: '60 s (3)',
  4: '300 s (4)',
};

const IPFPM_PDU_TYPES: Record<number, string> = {
  0x01: 'Control / Target Packet',
  0x02: 'Control / Flow Table',
  0x03: 'Control / Statistics Report',
  0x04: 'Control / Alarm',
  0x05: 'Control / Status Query',
  0x06: 'Data Report',
};

const IPFPM_TLV_NAMES: Record<number, string> = {
  0x10: 'Instance TLV',
  0x01: 'Loss Measurement TLV',
  0x02: 'Delay Measurement TLV',
  0x03: 'Error / Status TLV',
  0x04: 'Authentication TLV (HMAC-SHA256)',
};

interface IfitHeaderResult {
  flowId: number;
  loss: number;
  delay: number;
  headerWords: number;
}

/** Parse FIH word (+ optional FIEH) and push its fields. */
function parseFih(reader: PacketReader, fields: ParsedField[], withExtension: boolean): IfitHeaderResult | null {
  if (reader.remaining < 4) return null;
  const fihOff = reader.absoluteOffset;
  const word0 = reader.readUint32();
  const flowId = word0 >>> 12;
  const lBit = (word0 >>> 11) & 0x01;
  const dBit = (word0 >>> 10) & 0x01;
  const rBits = (word0 >>> 8) & 0x03;
  const headerTypeInd = (word0 >>> 4) & 0x0f;
  const period = word0 & 0x0f;
  const periodName = IFIT_PERIODS[period] || `${period}`;
  fields.push({
    name: 'Flow Instruction Header (FIH)',
    value: word0,
    displayValue: `FlowID: ${flowId} (${toHex(flowId, 5)}), L: ${lBit}, D: ${dBit}, Period: ${periodName}`,
    offset: fihOff,
    length: 4,
    children: [
      { name: 'Flow ID', value: flowId, displayValue: `${flowId} (${toHex(flowId, 5)})`, offset: fihOff, length: 4, bitOffset: 0, bitLength: 20 },
      { name: 'Loss Measurement Flag (L)', value: lBit, displayValue: lBit ? 'Enabled (1)' : 'Disabled (0)', offset: fihOff, length: 4, bitOffset: 20, bitLength: 1 },
      { name: 'Delay Measurement Flag (D)', value: dBit, displayValue: dBit ? 'Enabled (1)' : 'Disabled (0)', offset: fihOff, length: 4, bitOffset: 21, bitLength: 1 },
      { name: 'Reserved (R)', value: rBits, displayValue: `${rBits}`, offset: fihOff, length: 4, bitOffset: 22, bitLength: 2 },
      { name: 'Header Type Indication', value: headerTypeInd, displayValue: `${headerTypeInd} word(s)`, offset: fihOff, length: 4, bitOffset: 24, bitLength: 4 },
      { name: 'Measurement Period', value: period, displayValue: periodName, offset: fihOff, length: 4, bitOffset: 28, bitLength: 4 },
    ],
  });

  if ((withExtension || headerTypeInd > 1) && reader.remaining >= 4) {
    // Flow Instruction Extension Header (FIEH): FlowIDExt(20b) + Flags(4b) + Period/Color(8b).
    const fiehOff = reader.absoluteOffset;
    const word1 = reader.readUint32();
    const flowIdExt = word1 >>> 12;
    const flags = (word1 >>> 8) & 0x0f;
    const color = word1 & 0xff;
    fields.push({
      name: 'Flow Instruction Extension Header (FIEH)',
      value: word1,
      displayValue: `FlowIDExt: ${flowIdExt}, Flags: ${toHex(flags, 2)}, Period/Color: ${color}`,
      offset: fiehOff,
      length: 4,
      children: [
        { name: 'Flow ID Extension', value: flowIdExt, displayValue: `${flowIdExt}`, offset: fiehOff, length: 4, bitOffset: 0, bitLength: 20 },
        { name: 'Flags', value: flags, displayValue: toHex(flags, 2), offset: fiehOff, length: 4, bitOffset: 20, bitLength: 4 },
        { name: 'Period / Color', value: color, displayValue: `${color}`, offset: fiehOff, length: 4, bitOffset: 24, bitLength: 8 },
      ],
    });
  }

  return { flowId, loss: lBit, delay: dBit, headerWords: headerTypeInd };
}

/** Dispatch the inner telemetry payload by IP-version nibble. */
function resolveInnerPayload(firstByte: number): ProtocolRef | string {
  const nibble = (firstByte >> 4) & 0x0f;
  if (nibble === 4) return 'ipv4';
  if (nibble === 6) return 'ipv6';
  if (nibble === 0) return 'mpls';
  return 'ethernet';
}

/**
 * IFIT parser. MPLS mode is detected by the FII indication label (12);
 * everything else (SRv6 TLV 130 value / DOH option value / standalone
 * telemetry header) is parsed as a direct FIH header.
 */
export function parseIFIT(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 4) return null;
  const startOffset = reader.absoluteOffset;
  const fields = reader.fields;
  let summary: string;
  let payload: Uint8Array | null = null;
  let payloadOffset: number | undefined;
  let nextRef: ProtocolRef | string | null = null;
  let headerLength: number;

  const word0Peek = reader.peekUint32(0);
  const isMplsMode = word0Peek >>> 12 === 12 && reader.remaining >= 8;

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
        { name: 'Label', value: label, displayValue: `${label} (12 = IFIT indication)`, offset: labelOff, length: 4, bitOffset: 0, bitLength: 20 },
        { name: 'Experimental (Exp)', value: exp, displayValue: `${exp}`, offset: labelOff, length: 4, bitOffset: 20, bitLength: 3 },
        { name: 'S bit (Bottom of Stack)', value: sBit, displayValue: `${sBit}`, offset: labelOff, length: 4, bitOffset: 23, bitLength: 1 },
        { name: 'TTL', value: ttl, displayValue: `${ttl}`, offset: labelOff, length: 4, bitOffset: 24, bitLength: 8 },
      ],
    });
    const fih = parseFih(reader, fields, false); // FIEH follows HeaderTypeInd inside parseFih
    const flowId = fih ? fih.flowId : 0;
    const innerNibble = reader.remaining > 0 ? (reader.peekUint8(0) >> 4) & 0x0f : -1;
    nextRef = innerNibble >= 0 ? resolveInnerPayload(reader.peekUint8(0)) : null;
    payloadOffset = reader.absoluteOffset;
    payload = reader.readRemaining();
    headerLength = payload.length > 0 ? payloadOffset - startOffset : reader.absoluteOffset - startOffset;
    summary = `MPLS IFIT (FII label 12), FlowID: ${flowId}, inner: ${innerNibble >= 0 ? (innerNibble === 4 ? 'IPv4' : innerNibble === 6 ? 'IPv6' : innerNibble === 0 ? 'MPLS' : 'Ethernet') : 'none'}`;
  } else {
    // Direct FIH (SRv6 IFIT TLV value / DOH option value / standalone header).
    const fih = parseFih(reader, fields, reader.remaining >= 4);
    if (!fih) return null;
    if (reader.remaining > 0) {
      nextRef = resolveInnerPayload(reader.peekUint8(0));
      payloadOffset = reader.absoluteOffset;
      payload = reader.readRemaining();
    }
    headerLength = payload && payloadOffset !== undefined ? payloadOffset - startOffset : reader.absoluteOffset - startOffset;
    summary = `IFIT (SRv6 / standalone), FlowID: ${fih.flowId}, L: ${fih.loss}, D: ${fih.delay}`;
  }

  const length = payload ? headerLength + payload.length : headerLength;

  return {
    id: `ifit_${startOffset}`,
    protocol: 'IFIT',
    layerCategory: 'Application',
    summary,
    headerLength,
    offset: startOffset,
    length,
    fields: reader.fields,
    payload: payload && payload.length > 0 ? payload : null,
    payloadOffset: payload && payload.length > 0 ? payloadOffset : undefined,
    nextProtocol: payload && payload.length > 0 ? nextRef : null,
    docKey: 'cd_feature_ifit_message',
    color: '#0d9488',
  };
}

/**
 * Dedicated Huawei IP FPM (IP Flow Performance Measurement) parser
 * (cd_feature_ipfpm_message): control/report header + bounded TLV loop.
 */
export function parseIPFPM(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 12) return null;
  const startOffset = reader.absoluteOffset;
  const fields = reader.fields;

  // Byte 0: Version (4b) + Reserved (4b); Byte 1: PDU Type.
  const b0Off = reader.absoluteOffset;
  const byte0 = reader.readUint8();
  const version = (byte0 >> 4) & 0x0f;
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
  fields.push({ name: 'PDU Type', value: pduType, displayValue: `${pduName} (${pduType})`, offset: pduTypeOff, length: 1 });

  const pduLengthOff = reader.absoluteOffset;
  const pduLength = reader.readUint16();
  fields.push({ name: 'PDU Length', value: pduLength, displayValue: `${pduLength} bytes`, offset: pduLengthOff, length: 2 });

  const mcpOff = reader.absoluteOffset;
  const mcpId = reader.readUint32();
  fields.push({ name: 'MCP ID (Measurement Control Point)', value: mcpId, displayValue: `${mcpId} (${toHex(mcpId, 8)})`, offset: mcpOff, length: 4 });

  const dcpOff = reader.absoluteOffset;
  const dcpId = reader.readUint32();
  fields.push({ name: 'DCP ID (Data Collecting Point)', value: dcpId, displayValue: `${dcpId} (${toHex(dcpId, 8)})`, offset: dcpOff, length: 4 });

  // Bounded TLV area (PDU Length includes the 12-byte header).
  const tlvAreaLen = Math.max(0, Math.min(pduLength - 12, reader.remaining));
  const area = reader.createSubReader(tlvAreaLen);

  while (area.remaining >= 2) {
    const tlvStart = area.absoluteOffset;
    const tlvType = area.readUint8();
    const tlvLen = area.readUint8();
    if (tlvLen > area.remaining) break;
    const val = area.createSubReader(tlvLen);
    const children: ParsedField[] = [];
    let display = bytesToHex(val.readRemaining());
    val.seek(0);

    if (tlvType === 0x10 && val.remaining >= 6) {
      // Instance TLV: Instance ID + Flow Type + Direction + Interval.
      const off = val.absoluteOffset;
      const instanceId = val.readUint16();
      const flowType = val.readUint8();
      const direction = val.readUint8();
      const interval = val.readUint16();
      display = `Instance ${instanceId}, FlowType ${flowType}, Direction ${direction === 1 ? 'ingress (1)' : direction === 2 ? 'egress (2)' : `${direction}`}, Interval ${interval} ms`;
      children.push(
        { name: 'Instance ID', value: instanceId, displayValue: `${instanceId}`, offset: off, length: 2 },
        { name: 'Flow Type', value: flowType, displayValue: `${flowType}`, offset: off + 2, length: 1 },
        { name: 'Direction', value: direction, displayValue: `${direction}`, offset: off + 3, length: 1 },
        { name: 'Interval', value: interval, displayValue: `${interval}`, offset: off + 4, length: 2 },
      );
    } else if (tlvType === 0x01 && val.remaining >= 16) {
      // Loss Measurement TLV: Timestamp + Counter Pkts + Counter Bytes.
      const off = val.absoluteOffset;
      const timestamp = val.readUint32();
      const counterPkts = val.readUint32();
      const counterBytes = val.readUint64();
      display = `Loss: TS ${timestamp}, ${counterPkts} pkts, ${counterBytes} bytes`;
      children.push(
        { name: 'Timestamp', value: timestamp, displayValue: `${timestamp}`, offset: off, length: 4 },
        { name: 'Counter Pkts', value: counterPkts, displayValue: `${counterPkts}`, offset: off + 4, length: 4 },
        { name: 'Counter Bytes', value: counterBytes.toString(), displayValue: `${counterBytes}`, offset: off + 8, length: 8 },
      );
    } else if (tlvType === 0x02 && val.remaining >= 12) {
      // Delay Measurement TLV: Timestamp + Delay (ns).
      const off = val.absoluteOffset;
      const timestamp = val.readUint32();
      const delayNs = val.readUint64();
      display = `Delay: TS ${timestamp}, ${delayNs} ns`;
      children.push(
        { name: 'Timestamp', value: timestamp, displayValue: `${timestamp}`, offset: off, length: 4 },
        { name: 'Delay (ns)', value: delayNs.toString(), displayValue: `${delayNs} ns`, offset: off + 4, length: 8 },
      );
    } else if (tlvType === 0x03 && val.remaining >= 1) {
      const off = val.absoluteOffset;
      const statusCode = val.readUint8();
      display = `Error / Status: ${statusCode}`;
      children.push({ name: 'Status Code', value: statusCode, displayValue: `${statusCode}`, offset: off, length: 1 });
    } else if (tlvType === 0x04) {
      const off = val.absoluteOffset;
      const hmac = val.readRemaining();
      display = `Authentication (HMAC-SHA256), ${hmac.length}B`;
      children.push({ name: 'HMAC-SHA256 Digest', value: bytesToHex(hmac), displayValue: bytesToHex(hmac), offset: off, length: hmac.length });
    }
    const extra = val.readRemaining();
    if (extra.length > 0) {
      children.push({ name: 'Remaining Data', value: bytesToHex(extra), displayValue: bytesToHex(extra), offset: val.absoluteOffset - extra.length, length: extra.length });
    }

    reader.customField(`IP FPM TLV: ${IPFPM_TLV_NAMES[tlvType] || toHex(tlvType, 2)}`, tlvType, display, tlvStart, 2 + tlvLen, {
      description: `IP FPM TLV (Type: ${toHex(tlvType, 2)}, Length: ${tlvLen})`,
      children,
    });
  }

  const headerLength = reader.absoluteOffset - startOffset;
  const payload = reader.readRemaining();

  return {
    id: `ipfpm_${startOffset}`,
    protocol: 'IP FPM',
    layerCategory: 'Application',
    summary: `IP FPM ${pduName}, MCP: ${mcpId}, DCP: ${dcpId}`,
    headerLength,
    offset: startOffset,
    length: headerLength + payload.length,
    fields: reader.fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset: payload.length > 0 ? reader.absoluteOffset - payload.length : undefined,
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
