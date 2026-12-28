// frontend/src/features/packet-decoder/parsers/link/rrpp.ts
/**
 * Huawei RRPP (Rapid Ring Protection Protocol) parser - Phase 3C full
 * rewrite against cd_feature_rrpp_message_format.
 *
 * Message header: RRPP Length (2B), Version (1B), Type (1B: 0x05 HELLO,
 * 0x06 COMPLETE-FLUSH-FDB, 0x07 COMMON-FLUSH-FDB, 0x08 LINK-DOWN,
 * 0x0A EDGE-HELLO, 0x0B MAJOR-FAULT), Domain ID (2B), Ring ID (2B),
 * 0x0000 (2B), System MAC (6B), Hello Timer (2B), Fail Timer (2B),
 * 0x00 (1B), Level (1B: 0 = Major, 1 = Sub), HELLO_SEQ (2B),
 * 0x0000 (2B), trailing bytes.
 *
 * The message may be carried inside 802.1Q + SNAP (OUI 00:e0:2b, PID
 * 0x00bb); the SNAP carrier header is consumed transparently here.
 */
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from "../../engine/PacketReader";
import { registry } from "../../engine/registry";
import { bytesToHex, bytesToMac, toHex } from "../../engine/utils";

/** Huawei RRPP packet types. */
export const RRPP_PACKET_TYPES: Record<number, string> = {
  0x05: 'HEALTH / HELLO',
  0x06: 'COMPLETE-FLUSH-FDB',
  0x07: 'COMMON-FLUSH-FDB',
  0x08: 'LINK-DOWN',
  0x0a: 'EDGE-HELLO',
  0x0b: 'MAJOR-FAULT',
};

/** Bytes of the mandatory RRPP message header (length through final reserved 0x0000). */
export const RRPP_MIN_HEADER_LENGTH = 26;

/**
 * RRPP parser. Registered as `rrpp` (standalone Decode-As or after the
 * 802.1Q + SNAP carrier is stripped by the Ethernet parser).
 */
export function parseRRPP(readerParam: PacketReader, context: ParseContext): ParsedLayer | null {
  let reader = readerParam;
  if (reader.remaining < 2) return null;
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];
  const warnings: string[] = [];

  // Optional SNAP carrier: AA AA 03 + OUI 00:e0:2b + PID 0x00bb.
  if (reader.remaining >= 8 && reader.peekUint8(0) === 0xaa && reader.peekUint8(1) === 0xaa && reader.peekUint8(2) === 0x03) {
    const oui = reader.peekUint24(3);
    if (oui === 0x00e02b) {
      const snapOffset = reader.absoluteOffset;
      reader.skip(6);
      const pid = reader.remaining >= 2 ? reader.readUint16() : 0;
      fields.push({
        name: 'SNAP Carrier (OUI 00:E0:2B Huawei)',
        value: pid,
        displayValue: "AA AA 03 + OUI 00:E0:2B + PID " + toHex(pid, 4) + (pid === 0x00bb ? " (RRPP)" : " (unexpected)"),
        offset: snapOffset,
        length: 8,
      });
    }
  }

  // RRPP Length (2B).
  if (reader.remaining < 2) return null;
  const rrppStartOffset = reader.absoluteOffset;
  const rrppFieldsAvailable = reader.remaining;
  const lenOffset = reader.absoluteOffset;
  const rrppLength = reader.readUint16();
  fields.push({
    name: 'RRPP Length',
    value: rrppLength,
    displayValue: String(rrppLength) + " bytes",
    description: 'Total RRPP message length including this header',
    offset: lenOffset,
    length: 2,
  });

  // The declared RRPP Length bounds the RRPP message: bytes beyond it are
  // trailing Ethernet padding and must never be parsed as RRPP fields or
  // counted against the message length.
  const declaredMessageLen = rrppLength > 0 ? rrppLength : 2 + reader.remaining;
  const availableMessageBytes = rrppLength > 0 ? Math.min(rrppFieldsAvailable, rrppLength) : rrppFieldsAvailable;
  const messageBodyLen = Math.max(0, Math.min(reader.remaining, declaredMessageLen - 2));
  const rrppParentReader = reader;
  reader = reader.createSubReader(messageBodyLen);

  // RRPP Version (1B).
  if (reader.remaining >= 1) {
    const verOffset = reader.absoluteOffset;
    const version = reader.readUint8();
    fields.push({
      name: 'RRPP Version',
      value: version,
      displayValue: String(version) + (version === 1 ? " (RRPP v1)" : version === 2 ? " (RRPP v2)" : ""),
      offset: verOffset,
      length: 1,
    });
  }

  // RRPP Type (1B).
  let typeName = "Unknown Type";
  if (reader.remaining >= 1) {
    const typeOffset = reader.absoluteOffset;
    const type = reader.readUint8();
    typeName = RRPP_PACKET_TYPES[type] ?? "Unknown Type";
    fields.push({
      name: 'RRPP Type',
      value: type,
      displayValue: toHex(type, 2) + " (" + typeName + ")",
      offset: typeOffset,
      length: 1,
    });
  }

  // Domain ID (2B) / Ring ID (2B) / Reserved (2B).
  let domainId = 0;
  if (reader.remaining >= 2) {
    const domainOffset = reader.absoluteOffset;
    domainId = reader.readUint16();
    fields.push({ name: "Domain ID", value: domainId, displayValue: String(domainId), offset: domainOffset, length: 2 });
  }
  let ringId = 0;
  if (reader.remaining >= 2) {
    const ringOffset = reader.absoluteOffset;
    ringId = reader.readUint16();
    fields.push({ name: "Ring ID", value: ringId, displayValue: String(ringId), offset: ringOffset, length: 2 });
  }
  if (reader.remaining >= 2) {
    const res1Offset = reader.absoluteOffset;
    const res1 = reader.readUint16();
    fields.push({ name: "Reserved (0x0000)", value: res1, displayValue: toHex(res1, 4), offset: res1Offset, length: 2 });
  }

  // System MAC (6B): only emitted when the complete address is present
  // (truncated frames keep the partial bytes in the trailing field below).
  let sysMac: Uint8Array | null = null;
  if (reader.remaining >= 6) {
    const macOffset = reader.absoluteOffset;
    sysMac = reader.readBytes(6);
    fields.push({
      name: 'System MAC (Bridge MAC)',
      value: sysMac,
      displayValue: bytesToMac(sysMac),
      description: 'MAC of the node that originated the RRPP frame',
      offset: macOffset,
      length: 6,
    });
  }

  // Hello Timer (2B) / Fail Timer (2B) / Reserved (2B).
  if (reader.remaining >= 2) {
    const helloOffset = reader.absoluteOffset;
    const helloTimer = reader.readUint16();
    fields.push({ name: "Hello Timer", value: helloTimer, displayValue: helloTimer + " s", offset: helloOffset, length: 2 });
  }
  if (reader.remaining >= 2) {
    const failOffset = reader.absoluteOffset;
    const failTimer = reader.readUint16();
    fields.push({ name: "Fail Timer", value: failTimer, displayValue: failTimer + " s", offset: failOffset, length: 2 });
  }
  // Tail per cd_feature_rrpp_message_format:
  //   0x00 (1B) | LEVEL (1B) | HELLO_SEQ (2B) | 0x0000 (2B)
  if (reader.remaining >= 1) {
    const zeroOffset = reader.absoluteOffset;
    const zeroByte = reader.readUint8();
    fields.push({ name: "Reserved (0x00)", value: zeroByte, displayValue: toHex(zeroByte, 2), offset: zeroOffset, length: 1 });
  }

  // Level (1B): 0 = Major ring, 1 = Sub ring.
  let level = -1;
  if (reader.remaining >= 1) {
    const levelOffset = reader.absoluteOffset;
    level = reader.readUint8();
    fields.push({
      name: "Level",
      value: level,
      displayValue: level === 0 ? "0 (Major Ring)" : level === 1 ? "1 (Sub Ring)" : String(level),
      offset: levelOffset,
      length: 1,
    });
  }

  // HELLO_SEQ (2B): Hello frame sequence number.
  let helloSeq = -1;
  if (reader.remaining >= 2) {
    const seqOffset = reader.absoluteOffset;
    helloSeq = reader.readUint16();
    fields.push({
      name: "HELLO_SEQ (Hello Sequence)",
      value: helloSeq,
      displayValue: String(helloSeq),
      offset: seqOffset,
      length: 2,
    });
  }

  // Trailing 0x0000 (2B).
  if (reader.remaining >= 2) {
    const res2Offset = reader.absoluteOffset;
    const res2 = reader.readUint16();
    fields.push({ name: "Reserved (0x0000)", value: res2, displayValue: toHex(res2, 4), offset: res2Offset, length: 2 });
  }

  // Trailing / reserved bytes and length sanity check.
  const headerEnd = reader.absoluteOffset;
  const consumed = headerEnd - rrppStartOffset;
  if (rrppLength > 0 && rrppLength < consumed) {
    fields.push({
      name: "Length Mismatch",
      value: rrppLength,
      displayValue: "RRPP Length " + rrppLength + " is shorter than the decoded " + consumed + " bytes",
      offset: lenOffset,
      length: 2,
      isError: true,
      tags: ["Malformed"],
    });
  }
  if (reader.remaining > 0) {
    const trailOffset = reader.absoluteOffset;
    const trail = reader.readRemaining();
    fields.push({
      name: "Reserved / Trailing",
      value: trail,
      displayValue: bytesToHex(trail),
      offset: trailOffset,
      length: trail.length,
    });
  }

  // Bytes beyond the declared RRPP message are Ethernet padding.
  if (rrppParentReader.remaining > 0) {
    const padOffset = rrppParentReader.absoluteOffset;
    const pad = rrppParentReader.readRemaining();
    fields.push({
      name: "Ethernet Padding / Trailing",
      value: pad,
      displayValue: bytesToHex(pad),
      description: "Ethernet padding beyond the declared RRPP message length",
      offset: padOffset,
      length: pad.length,
    });
  }

  const headerLength = rrppParentReader.absoluteOffset - startOffset;
  context.l2Protocol = "rrpp";

  const missingRequiredFields = availableMessageBytes < RRPP_MIN_HEADER_LENGTH;
  if (missingRequiredFields) {
    warnings.push(
      `RRPP message truncated: ${availableMessageBytes} of ${RRPP_MIN_HEADER_LENGTH} required header bytes present`,
    );
  }

  const summary = "RRPP " + typeName + ", Domain: " + domainId + ", Ring: " + ringId + (level === 0 ? " (Major)" : level === 1 ? " (Sub)" : "") + (helloSeq >= 0 ? ", HelloSeq: " + helloSeq : "") + (sysMac ? ", Sys: " + bytesToMac(sysMac) : "");
  return {
    id: "layer_rrpp_" + startOffset,
    protocol: 'RRPP',
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength,
    fields,
    payload: null,
    docKey: "cd_feature_rrpp_message_format",
    color: '#0ea5e9',
    truncated: missingRequiredFields || reader.truncated || rrppParentReader.truncated ? true : undefined,
    warnings: warnings.length > 0
      ? warnings
      : reader.truncated || rrppParentReader.truncated
        ? ["RRPP message truncated"]
        : undefined,
  };
}

// Register the RRPP parser ('rrpp').
registry.register('rrpp', parseRRPP, ['rapid-ring', 'rapid-ring-protection', 'huawei-rrpp']);
registry.registerEtherType(0x88fa, 'rrpp'); // RRPP Ethernet (Huawei/H3C)
