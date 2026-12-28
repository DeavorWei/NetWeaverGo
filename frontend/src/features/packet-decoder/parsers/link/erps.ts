// frontend/src/features/packet-decoder/parsers/link/erps.ts
/**
 * ERPS R-APS parser (ITU-T G.8032 / Y.1344) - Phase 3C.
 *
 * Fixes the legacy RAPS_REQUEST_STATES table (0 = NR, 7 = MS, 11 = SF,
 * 13 = FS, 14 = Event), decodes the Status byte bit-exactly (RB bit 7,
 * DNF bit 6, BPR bit 5, reserved bits 0-4) and shows the real wire values
 * for Opcode / First TLV Offset / End TLV instead of hardcoded strings.
 */
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from "../../engine/PacketReader";
import { registry } from "../../engine/registry";
import { bytesToHex, bytesToMac, toHex } from "../../engine/utils";

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

/** G.8032 R-APS Request/State values (high nibble of the first body byte). */
export const RAPS_REQUEST_STATES: Record<number, string> = {
  0: 'NR (No Request)',
  7: 'MS (Manual Switch)',
  11: 'SF (Signal Fail)',
  13: 'FS (Forced Switch)',
  14: 'Event',
};

/**
 * ERPS parser. Registered as `erps`; reached directly from EtherType 0x8902
 * with CFM opcode 40 (delegation) or by manual Decode-As.
 */
export function parseERPS(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 8) return null;
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];
  const warnings: string[] = [];
  let truncated = false;
  const markTruncated = (message: string): void => {
    truncated = true;
    if (!warnings.includes(message)) warnings.push(message);
  };

  // CFM-compatible header: MD level (3b) + version (5b), opcode, flags,
  // first TLV offset.
  const b0Offset = reader.absoluteOffset;
  const b0 = reader.readUint8();
  const mdLevel = (b0 >> 5) & 0x07;
  const version = b0 & 0x1f;
  const versionLabel = version === 0 ? 'G.8032 v1' : version === 1 ? 'G.8032 v2' : '';
  fields.push({
    name: 'MD Level & Version',
    value: b0,
    displayValue: "MD Level: " + mdLevel + ", Version: " + version + (versionLabel !== '' ? " (" + versionLabel + ")" : ""),
    offset: b0Offset,
    length: 1,
    children: [
      { name: 'MD Level', value: mdLevel, displayValue: String(mdLevel), offset: b0Offset, length: 1, bitOffset: 0, bitLength: 3 },
      { name: 'Version', value: version, displayValue: version + (versionLabel !== '' ? ' (' + versionLabel + ')' : ''), offset: b0Offset, length: 1, bitOffset: 3, bitLength: 5 },
    ],
  });

  const opcodeOffset = reader.absoluteOffset;
  const opcode = reader.readUint8();
  fields.push({
    name: 'Opcode',
    value: opcode,
    displayValue: opcode === 40 ? "40 (R-APS)" : String(opcode) + " (unexpected, R-APS uses 40)",
    offset: opcodeOffset,
    length: 1,
  });

  const flagsOffset = reader.absoluteOffset;
  const flags = reader.readUint8();
  fields.push({
    name: 'Flags',
    value: flags,
    displayValue: toHex(flags, 2),
    description: version === 0
      ? 'R-APS flags (fixed 0x00 / reserved in G.8032 v1)'
      : 'R-APS flags (reserved 0x00 in the base PDU, used by G.8032 v2 extensions)',
    offset: flagsOffset,
    length: 1,
  });

  const firstTlvOffsetOffset = reader.absoluteOffset;
  const firstTlvOffset = reader.readUint8();
  fields.push({
    name: 'First TLV Offset',
    value: firstTlvOffset,
    displayValue: String(firstTlvOffset) + " bytes",
    description: 'Offset from the start of the R-APS PDU to the first TLV (32 for the fixed R-APS information)',
    offset: firstTlvOffsetOffset,
    length: 1,
  });

  // R-APS specific information is always the fixed 32 bytes: Request/State +
  // Reserved1 (v1) or Sub-code (v2), Status, Node ID (6B), Reserved 2 (24B).
  // First TLV Offset counts bytes after the 4-byte CFM common header and tells
  // where the optional TLV chain starts (32 in the standard format).
  const FIXED_RAPS_LENGTH = 32;
  const declaredTlvOffset = firstTlvOffset === 0 ? FIXED_RAPS_LENGTH : firstTlvOffset;
  if (firstTlvOffset !== 0 && firstTlvOffset < FIXED_RAPS_LENGTH) {
    markTruncated(`First TLV Offset ${firstTlvOffset} is smaller than the 32-byte fixed R-APS information`);
  }
  const tlvOffset = Math.max(FIXED_RAPS_LENGTH, declaredTlvOffset);
  const fixedLength = Math.min(FIXED_RAPS_LENGTH, reader.remaining);
  if (fixedLength < FIXED_RAPS_LENGTH) {
    markTruncated(`R-APS specific information truncated: ${fixedLength} of 32 bytes present`);
  }
  const body = reader.createSubReader(fixedLength);
  const isV1 = version === 0;
  const isV2 = version === 1;

  if (body.remaining >= 1) {
    const reqOffset = body.absoluteOffset;
    const reqByte = body.readUint8();
    const reqState = (reqByte >> 4) & 0x0f;
    const subCode = reqByte & 0x0f;
    const reqName = RAPS_REQUEST_STATES[reqState] ?? "Request/State " + reqState;
    const lowLabel = isV1 ? 'Reserved1' : isV2 ? 'Sub-code' : 'Reserved1/Sub-code';
    const isV2FlushRequest = isV2 && reqState === 14 && subCode === 0;
    const lowDescription = isV1
      ? 'Reserved1 (G.8032 v1: reserved for future use / protection type)'
      : isV2
        ? (isV2FlushRequest
          ? 'Sub-code 0 with Request/State Event = FDB flush request (G.8032 v2)'
          : 'Sub-code (G.8032 v2: 0 unless Request/State is Event)')
        : 'Sub-code / Reserved1 (unknown G.8032 version)';
    const lowDisplay = isV2FlushRequest ? subCode + ' (FDB flush request)' : String(subCode);
    fields.push({
      name: 'Request / State & ' + lowLabel,
      value: reqByte,
      displayValue: reqName + ', ' + lowLabel + ': ' + lowDisplay,
      offset: reqOffset,
      length: 1,
      children: [
        { name: 'Request / State', value: reqState, displayValue: reqState + ' (' + reqName + ')', offset: reqOffset, length: 1, bitOffset: 0, bitLength: 4 },
        { name: lowLabel, value: subCode, displayValue: lowDisplay, description: lowDescription, offset: reqOffset, length: 1, bitOffset: 4, bitLength: 4 },
      ],
    });
  }

  let rb = 0;
  let dnf = 0;
  if (body.remaining >= 1) {
    const statusOffset = body.absoluteOffset;
    const statusByte = body.readUint8();
    rb = (statusByte >> 7) & 0x01;
    dnf = (statusByte >> 6) & 0x01;
    // G.8032 v1 has no BPR bit: bits 2..7 are Reserved. G.8032 v2 adds the
    // BPR bit at bit 2 and only bits 3..7 remain Reserved.
    const hasBpr = version === 1;
    const bpr = hasBpr ? (statusByte >> 5) & 0x01 : 0;
    const reserved = hasBpr ? statusByte & 0x1f : statusByte & 0x3f;
    const reservedLabel = hasBpr ? 'Reserved (bits 3-7)' : 'Reserved (bits 2-7)';
    const display = hasBpr
      ? "RB: " + rb + ", DNF: " + dnf + ", BPR: " + bpr + " (" + toHex(statusByte, 2) + ")"
      : "RB: " + rb + ", DNF: " + dnf + " (" + toHex(statusByte, 2) + ")";
    const children: ParsedField[] = [
      { name: 'RB (RPL Blocked)', value: rb, displayValue: rb === 1 ? '1 (RPL port blocked)' : '0 (RPL port not blocked)', offset: statusOffset, length: 1, bitOffset: 0, bitLength: 1 },
      { name: 'DNF (Do Not Flush)', value: dnf, displayValue: dnf === 1 ? '1 (do not flush FDB)' : '0 (flush FDB)', offset: statusOffset, length: 1, bitOffset: 1, bitLength: 1 },
    ];
    if (hasBpr) {
      children.push({ name: 'BPR (Blocked Port Reference)', value: bpr, displayValue: bpr === 1 ? '1 (port reference)' : '0', offset: statusOffset, length: 1, bitOffset: 2, bitLength: 1 });
    }
    children.push({ name: reservedLabel, value: reserved, displayValue: String(reserved), offset: statusOffset, length: 1, bitOffset: hasBpr ? 3 : 2, bitLength: hasBpr ? 5 : 6 });
    fields.push({
      name: 'Status',
      value: statusByte,
      displayValue: display,
      offset: statusOffset,
      length: 1,
      children,
    });
  }

  if (body.remaining >= 6) {
    const nodeOffset = body.absoluteOffset;
    const nodeMac = body.readBytes(6);
    fields.push({
      name: 'Node ID',
      value: nodeMac,
      displayValue: bytesToMac(nodeMac),
      description: 'MAC address of the originating ring node',
      offset: nodeOffset,
      length: 6,
    });
  }

  if (body.remaining > 0) {
    const resOffset = body.absoluteOffset;
    const reservedBytes = body.readRemaining();
    fields.push({
      name: 'Reserved (padding)',
      value: reservedBytes,
      displayValue: bytesToHex(reservedBytes),
      description: 'Reserved 2 padding of the 32-byte R-APS specific information (' + reservedBytes.length + ' bytes; 24 bytes in the standard format)',
      offset: resOffset,
      length: reservedBytes.length,
    });
  }

  // Padding between the fixed 32-byte R-APS information and the declared
  // First TLV Offset (only present when the offset is larger than 32).
  if (tlvOffset > FIXED_RAPS_LENGTH) {
    const paddingExpected = tlvOffset - FIXED_RAPS_LENGTH;
    const paddingLength = Math.min(paddingExpected, reader.remaining);
    if (paddingLength < paddingExpected) {
      markTruncated(`R-APS offset padding truncated: ${paddingLength} of ${paddingExpected} bytes present`);
    }
    if (paddingLength > 0) {
      const padOffset = reader.absoluteOffset;
      const padBytes = reader.readBytes(paddingLength);
      fields.push({
        name: 'Reserved (TLV Offset Padding)',
        value: padBytes,
        displayValue: bytesToHex(padBytes),
        description: 'Reserved bytes between the fixed 32-byte R-APS information and the First TLV Offset',
        offset: padOffset,
        length: paddingLength,
      });
    }
  }

  // Optional TLV chain: Type (1B) + Length (2B) + Value until End TLV (0x00).
  // Every iteration consumes at least the End TLV byte or 3 TLV header bytes,
  // and the hard guard below protects against pathological/truncated input.
  let sawEndTlv = false;
  let tlvGuard = 0;
  while (reader.remaining > 0) {
    tlvGuard++;
    if (tlvGuard > 4096) {
      const restOffset = reader.absoluteOffset;
      const rest = reader.readRemaining();
      fields.push({ name: 'Malformed TLV Chain (guard)', value: rest, displayValue: bytesToHex(rest), offset: restOffset, length: rest.length, isError: true, tags: ['Malformed'] });
      markTruncated('R-APS TLV chain exceeded the parser guard limit');
      break;
    }
    const tlvStart = reader.absoluteOffset;
    const tlvType = reader.peekUint8(0);
    if (tlvType === 0x00) {
      reader.skip(1);
      fields.push({
        name: 'End TLV',
        value: 0,
        displayValue: '0x00 (End of R-APS PDU)',
        offset: tlvStart,
        length: 1,
      });
      sawEndTlv = true;
      break;
    }
    if (reader.remaining < 3) {
      const restOffset = reader.absoluteOffset;
      const rest = reader.readRemaining();
      fields.push({
        name: 'Malformed TLV (truncated header)',
        value: rest,
        displayValue: bytesToHex(rest),
        description: 'R-APS TLV requires a 1-byte Type and 2-byte Length',
        offset: restOffset,
        length: rest.length,
        isError: true,
        tags: ['Truncated'],
      });
      markTruncated('R-APS TLV header truncated (needs at least 3 bytes: Type + Length)');
      break;
    }
    const type = reader.readUint8();
    const length = reader.readUint16();
    if (length > reader.remaining) {
      const remaining = reader.remaining;
      const rest = reader.readRemaining();
      fields.push({
        name: `TLV 0x${hx(type, 2).slice(2)} (malformed)`,
        value: type,
        displayValue: `Type ${hx(type, 2)}, declared length ${length} exceeds remaining ${remaining} bytes`,
        description: 'R-APS optional TLV value truncated at the end of the PDU',
        offset: tlvStart,
        length: 3 + rest.length,
        isError: true,
        tags: ['Malformed'],
        children: [
          { name: 'TLV Type', value: type, displayValue: hx(type, 2), offset: tlvStart, length: 1 },
          { name: 'TLV Length', value: length, displayValue: `${length} bytes`, offset: tlvStart + 1, length: 2 },
          { name: 'TLV Value (truncated)', value: rest, displayValue: bytesToHex(rest), offset: tlvStart + 3, length: rest.length },
        ],
      });
      markTruncated(`R-APS TLV type ${hx(type, 2)} declares ${length} bytes but only ${remaining} remain`);
      break;
    }
    const valueOffset = reader.absoluteOffset;
    const value = reader.readBytes(length);
    const valueDisplay = length > 0 ? bytesToHex(value) : '(empty)';
    fields.push({
      name: `TLV 0x${hx(type, 2).slice(2)}`,
      value: type,
      displayValue: `Type ${hx(type, 2)}, Length ${length}` + (length > 0 ? `, Value ${valueDisplay}` : ''),
      description: 'R-APS optional TLV (Type 1 byte + Length 2 bytes + Value)',
      offset: tlvStart,
      length: 3 + length,
      children: [
        { name: 'TLV Type', value: type, displayValue: hx(type, 2), offset: tlvStart, length: 1 },
        { name: 'TLV Length', value: length, displayValue: `${length} bytes`, offset: tlvStart + 1, length: 2 },
        ...(length > 0 ? [{ name: 'TLV Value', value, displayValue: valueDisplay, offset: valueOffset, length }] : []),
      ],
    });
  }
  if (!sawEndTlv) {
    markTruncated('R-APS PDU is missing the terminating 0x00 End TLV');
  }

  if (reader.remaining > 0) {
    const restOffset = reader.absoluteOffset;
    const rest = reader.readRemaining();
    fields.push({ name: "Trailing Data", value: rest, displayValue: bytesToHex(rest), offset: restOffset, length: rest.length });
  }

  const headerLength = reader.absoluteOffset - startOffset;
  context.l2Protocol = "erps";

  const summary = "ERPS (G.8032) R-APS, Opcode: " + opcode + ", MD Level: " + mdLevel + ", RB: " + rb + ", DNF: " + dnf;
  return {
    id: "layer_erps_" + startOffset,
    protocol: 'ERPS (G.8032)',
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength,
    fields,
    payload: null,
    docKey: 'cd_feature_erps_format',
    color: '#0ea5e9',
    truncated: truncated || reader.truncated ? true : undefined,
    warnings: warnings.length > 0 ? warnings : (reader.truncated ? ["R-APS PDU truncated"] : undefined),
  };
}

// Register the ERPS parser (detector probes 'erps'; CFM opcode 40 delegates).
registry.register('erps', parseERPS, ['raps', 'g8032', 'g.8032', 'erps-raps']);
