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

  // CFM-compatible header: MD level (3b) + version (5b), opcode, flags,
  // first TLV offset.
  const b0Offset = reader.absoluteOffset;
  const b0 = reader.readUint8();
  const mdLevel = (b0 >> 5) & 0x07;
  const version = b0 & 0x1f;
  fields.push({
    name: 'MD Level & Version',
    value: b0,
    displayValue: "MD Level: " + mdLevel + ", Version: " + version + (version === 0 ? " (G.8032 v1)" : version === 2 ? " (G.8032 v2)" : ""),
    offset: b0Offset,
    length: 1,
    children: [
      { name: 'MD Level', value: mdLevel, displayValue: String(mdLevel), offset: b0Offset, length: 1, bitOffset: 0, bitLength: 3 },
      { name: 'Version', value: version, displayValue: String(version), offset: b0Offset, length: 1, bitOffset: 3, bitLength: 5 },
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
    description: 'R-APS flags (reserved in G.8032 v1, used by v2 extensions)',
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

  // R-APS specific information (32 bytes): Request/State + Sub-code, Status,
  // Node ID, 24 reserved bytes. Honour First TLV Offset as the body bound.
  // First TLV Offset counts bytes after the 4-byte CFM common header; the
  // fixed R-APS information is 32 bytes (Request/State, Status, Node ID, 24B pad).
  const bodyLength = Math.max(0, firstTlvOffset === 0 ? 32 : firstTlvOffset);
  const body = reader.createSubReader(Math.min(bodyLength, reader.remaining));

  if (body.remaining >= 1) {
    const reqOffset = body.absoluteOffset;
    const reqByte = body.readUint8();
    const reqState = (reqByte >> 4) & 0x0f;
    const subCode = reqByte & 0x0f;
    const reqName = RAPS_REQUEST_STATES[reqState] ?? "Request/State " + reqState;
    fields.push({
      name: 'Request / State & Sub-code',
      value: reqByte,
      displayValue: reqName + ", Sub-code: " + subCode,
      offset: reqOffset,
      length: 1,
      children: [
        { name: 'Request / State', value: reqState, displayValue: reqState + ' (' + reqName + ')', offset: reqOffset, length: 1, bitOffset: 0, bitLength: 4 },
        { name: 'Sub-code', value: subCode, displayValue: String(subCode), offset: reqOffset, length: 1, bitOffset: 4, bitLength: 4 },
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
    const bpr = (statusByte >> 5) & 0x01;
    const reserved = statusByte & 0x1f;
    fields.push({
      name: 'Status',
      value: statusByte,
      displayValue: "RB: " + rb + ", DNF: " + dnf + ", BPR: " + bpr + " (" + toHex(statusByte, 2) + ")",
      offset: statusOffset,
      length: 1,
      children: [
        { name: 'RB (RPL Blocked)', value: rb, displayValue: rb === 1 ? '1 (RPL port blocked)' : '0 (RPL port not blocked)', offset: statusOffset, length: 1, bitOffset: 0, bitLength: 1 },
        { name: 'DNF (Do Not Flush)', value: dnf, displayValue: dnf === 1 ? '1 (do not flush FDB)' : '0 (flush FDB)', offset: statusOffset, length: 1, bitOffset: 1, bitLength: 1 },
        { name: 'BPR (Blocked Port Reference)', value: bpr, displayValue: bpr === 1 ? '1 (port reference)' : '0', offset: statusOffset, length: 1, bitOffset: 2, bitLength: 1 },
        { name: 'Reserved (bits 0-4)', value: reserved, displayValue: String(reserved), offset: statusOffset, length: 1, bitOffset: 3, bitLength: 5 },
      ],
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
      description: 'Padding up to First TLV Offset (' + reservedBytes.length + ' bytes; 24 bytes for the standard 32-byte R-APS information)',
      offset: resOffset,
      length: reservedBytes.length,
    });
  }
  if (body.remaining > 0) {
    const restOffset = body.absoluteOffset;
    const rest = body.readRemaining();
    fields.push({ name: "R-APS Body (remaining)", value: rest, displayValue: bytesToHex(rest), offset: restOffset, length: rest.length });
  }

  // End TLV: show the actual wire byte.
  if (reader.remaining >= 1) {
    const endOffset = reader.absoluteOffset;
    const endByte = reader.readUint8();
    fields.push({
      name: 'End TLV',
      value: endByte,
      displayValue: endByte === 0 ? "0x00 (End of R-APS PDU)" : toHex(endByte, 2) + " (unexpected, expected 0x00)",
      offset: endOffset,
      length: 1,
      isError: endByte !== 0,
    });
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
    truncated: reader.truncated ? true : undefined,
    warnings: reader.truncated ? ["R-APS PDU truncated"] : undefined,
  };
}

// Register the ERPS parser (detector probes 'erps'; CFM opcode 40 delegates).
registry.register('erps', parseERPS, ['raps', 'g8032', 'g.8032', 'erps-raps']);