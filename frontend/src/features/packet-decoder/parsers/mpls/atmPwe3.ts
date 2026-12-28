// frontend/src/features/packet-decoder/parsers/mpls/atmPwe3.ts
/**
 * ATM PWE3 parser (RFC 4717 pseudowire emulation edge-to-edge) - Phase 4A
 * full rewrite.
 *
 * Two RFC 4717 control-word layouts are used (4 bytes each):
 *  - Preferred CW (N:1 cell / AAL5 SDU): 0000|Flags(T/E/C/U)|Res2|Length6|Seq16,
 *  - Generic CW   (1:1 cell / AAL5 PDU): 0000|Resvd4|Seq16|ATM Specific8,
 *    where the ATM-specific byte (M|V|Res|PTI or U|E|C) is the CW 4th byte
 *    (there is NO extra 5th header octet).
 * Payload layouts:
 *  - N:1 cell mode  : 52-byte cells (4B cell header + 48B payload),
 *  - 1:1 cell mode  : 48B cell payload after the CW; 2B VCI when V=1; cells
 *                     may be concatenated (RFC repeated ATM-specific byte per cell),
 *  - AAL5 SDU mode  : AAL5 CPCS-SDU directly after the Preferred CW,
 *  - AAL5 PDU mode  : AAL5 CPCS-PDU (48B multiples incl. the 8-byte trailer)
 *                     directly after the Generic CW.
 * The mode is selected from context.metadata.atmPwe3Mode or inferred
 * from the payload structure:
 *  - N:1 cell mode is a stream of 52-byte cells (4B header + 48B payload),
 *  - 1:1 cell mode is CW + 48B cell payload(s) (+2B VCI when V=1),
 *  - AAL5 PDU mode is CW + a 48-byte-multiple CPCS-PDU (PAD + 8B trailer);
 *    M=1 in the Generic CW announces a PDU, and legacy M=0 PDUs are
 *    recognised from the trailer + CPCS-SDU Length (LLC/SNAP or PPPoA with
 *    SDU length >= 8, or any other payload whose SDU length/pad fit).
 *  - AAL5 SDU mode is CW + CPCS-SDU (no trailer).
 * The 48-byte-multiple PDU structure and 1:1 cell shapes only overlap when
 * M=0 and the payload is not LLC/SNAP/PPPoA; the trailer consistency check in
 * inferAtmPwe3Mode() resolves that ambiguity while keeping 1:1 multi-cell
 * streams 1:1. OAM/management cells (PTI >= 4) are never treated as AAL5
 * payloads.
 */
import type { ParsedField, ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from "../../engine/PacketReader";
import { registry } from "../../engine/registry";
import { bytesToHex, toHex } from "../../engine/utils";
import { bridgedPidName, inferBridgedPadLength, isBridgedEthernetPid } from "../link/atm";

function requestedMode(context: ParseContext): string | null {
  const raw = context.metadata["atmPwe3Mode"];
  if (typeof raw !== "string") return null;
  const key = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (key === "n1" || key === "ncell") return "n1";
  if (key === "1to1" || key === "singlecell") return "1to1";
  if (key === "sdu" || key === "aal5sdu") return "sdu";
  if (key === "pdu" || key === "aal5pdu") return "pdu";
  if (key === "general") return "general";
  return null;
}

/** AAL5 encapsulation classification helpers (RFC 2684 / RFC 2364). */
function isLlc(frame: Uint8Array): boolean {
  return frame.length >= 3 && frame[0] === 0xaa && frame[1] === 0xaa && frame[2] === 0x03;
}

function isPppoaLlc(frame: Uint8Array): boolean {
  return frame.length >= 4 && frame[0] === 0xfe && frame[1] === 0xfe && frame[2] === 0x03 && frame[3] === 0xcf;
}

function isPppoaVcMux(frame: Uint8Array): boolean {
  return frame.length >= 4 && frame[0] === 0xff && frame[1] === 0x03 && (frame[2] === 0x00 || frame[2] === 0xc0 || frame[2] === 0x80);
}

/** AAL5 CPCS-PDU trailer validation (CPCS-UU 1B, CPI 1B, Length 2B, CRC-32 4B). */
function trailerOk(frame: Uint8Array): boolean {
  if (frame.length < 8) return false;
  const len = (((frame[frame.length - 6] ?? 0) << 8) | (frame[frame.length - 5] ?? 0)) >>> 0;
  return len <= frame.length - 8;
}

/** Read the 4-byte PWE3 control word without committing to a layout yet. */
interface CwInfo {
  raw: number;
  offset: number;
  zero4: number;
  // Preferred Control Word (N:1 cell mode / AAL5 SDU mode)
  flags: number;
  t: number;
  e: number;
  c: number;
  u: number;
  res2: number;
  len: number;
  seq: number;
  // Generic Control Word (1:1 cell mode / AAL5 PDU mode)
  resvd4: number;
  seq16: number;
  atm: number;
  m: number;
  v: number;
  pti: number;
  cc: number;
}

function readControlWord(reader: PacketReader): CwInfo {
  const offset = reader.absoluteOffset;
  const raw = reader.readUint32();
  const atm = raw & 0xff;
  return {
    raw,
    offset,
    zero4: (raw >>> 28) & 0x0f,
    flags: (raw >>> 24) & 0x0f,
    t: (raw >>> 27) & 0x01,
    e: (raw >>> 26) & 0x01,
    c: (raw >>> 25) & 0x01,
    u: (raw >>> 24) & 0x01,
    res2: (raw >>> 22) & 0x03,
    len: (raw >>> 16) & 0x3f,
    seq: raw & 0xffff,
    resvd4: (raw >>> 24) & 0x0f,
    seq16: (raw >>> 8) & 0xffff,
    atm,
    m: (atm >> 7) & 0x01,
    v: (atm >> 6) & 0x01,
    pti: (atm >> 1) & 0x07,
    cc: atm & 0x01,
  };
}

/** Field children for an ATM-specific byte (1:1 cell: M|V|Res2|PTI|C; PDU: M|V|Res3|U|E|C). */
function atmSpecificChildren(atm: number, offset: number, kind: "1to1" | "pdu"): ParsedField[] {
  const children: ParsedField[] = [
    { name: "M (Transport Mode)", value: (atm >> 7) & 1, displayValue: ((atm >> 7) & 1) === 0 ? "0 (ATM cell)" : "1 (AAL5 payload / PDU)", offset, length: 1, bitOffset: 0, bitLength: 1 },
    { name: "V (VCI present)", value: (atm >> 6) & 1, displayValue: ((atm >> 6) & 1) === 1 ? "1 (VCI field follows)" : "0 (no VCI)", offset, length: 1, bitOffset: 1, bitLength: 1 },
  ];
  if (kind === "pdu") {
    children.push(
      { name: "Reserved", value: (atm >> 3) & 0x07, displayValue: String((atm >> 3) & 0x07), offset, length: 1, bitOffset: 2, bitLength: 3 },
      { name: "U (CPCS-UU LSB)", value: (atm >> 2) & 1, displayValue: String((atm >> 2) & 1), offset, length: 1, bitOffset: 5, bitLength: 1 },
      { name: "E (EFCI)", value: (atm >> 1) & 1, displayValue: String((atm >> 1) & 1), offset, length: 1, bitOffset: 6, bitLength: 1 },
      { name: "C (CLP)", value: atm & 1, displayValue: String(atm & 1), offset, length: 1, bitOffset: 7, bitLength: 1 },
    );
  } else {
    children.push(
      { name: "Reserved", value: (atm >> 4) & 0x03, displayValue: String((atm >> 4) & 0x03), offset, length: 1, bitOffset: 2, bitLength: 2 },
      { name: "PTI (Payload Type)", value: (atm >> 1) & 0x07, displayValue: String((atm >> 1) & 0x07), offset, length: 1, bitOffset: 4, bitLength: 3 },
      { name: "C (CLP)", value: atm & 1, displayValue: String(atm & 1), offset, length: 1, bitOffset: 7, bitLength: 1 },
    );
  }
  return children;
}

/** Push the Preferred Control Word fields (N:1 cell mode / AAL5 SDU mode). */
function pushPreferredControlWord(cw: CwInfo, fields: ParsedField[]): void {
  fields.push({
    name: "PWE3 Control Word",
    value: cw.raw,
    displayValue: "Sequence: " + cw.seq + ", Length: " + cw.len + ", Flags: " + toHex((cw.raw >>> 24) & 0xff, 2) + ", FRG: " + cw.res2,
    offset: cw.offset,
    length: 4,
    children: [
      { name: "Leading 0000", value: cw.zero4, displayValue: String(cw.zero4), offset: cw.offset, length: 1, bitOffset: 0, bitLength: 4, description: "Control word must start with 0000 (RFC 4385)" },
      { name: "T (Transport Type)", value: cw.t, displayValue: cw.t === 0 ? "0 (AAL5 SDU / VCC transport)" : "1 (ATM admin cell / VP transport)", offset: cw.offset, length: 1, bitOffset: 4, bitLength: 1 },
      { name: "E (EFCI)", value: cw.e, displayValue: String(cw.e), offset: cw.offset, length: 1, bitOffset: 5, bitLength: 1 },
      { name: "C (CLP)", value: cw.c, displayValue: String(cw.c), offset: cw.offset, length: 1, bitOffset: 6, bitLength: 1 },
      { name: "U (Command/Response)", value: cw.u, displayValue: String(cw.u), offset: cw.offset, length: 1, bitOffset: 7, bitLength: 1 },
      { name: "FRG (Fragmentation)", value: cw.res2, displayValue: String(cw.res2), offset: cw.offset + 1, length: 1, bitOffset: 0, bitLength: 2 },
      { name: "Length", value: cw.len, displayValue: cw.len === 0 ? "0 (full frame / not signalled)" : cw.len + " bytes", offset: cw.offset + 1, length: 1, bitOffset: 2, bitLength: 6 },
      { name: "Sequence Number", value: cw.seq, displayValue: String(cw.seq), offset: cw.offset + 2, length: 2 },
    ],
  });
}

/**
 * Push the Preferred Control Word fields with the N:1 cell-mode naming from
 * cd_feature_ATM_PWE3-N-1: the 4-bit field is Flags (unused), the 6-bit
 * field is Length (unused / must be 0 in N:1) and only Sequence Number is
 * meaningful. The T/E/C/U names apply to AAL5 SDU mode, not N:1.
 */
function pushN1ControlWord(cw: CwInfo, fields: ParsedField[]): void {
  const flags = (cw.raw >>> 24) & 0x0f;
  fields.push({
    name: "PWE3 Control Word",
    value: cw.raw,
    displayValue: "Sequence: " + cw.seq + ", Flags: " + cw.flags + ", Length: " + cw.len,
    description: "RFC 4717 Preferred Control Word in N:1 cell mode (Flags and Length are unused and must be 0)",
    offset: cw.offset,
    length: 4,
    children: [
      { name: "Leading 0000", value: cw.zero4, displayValue: String(cw.zero4), offset: cw.offset, length: 1, bitOffset: 0, bitLength: 4, description: "Control word must start with 0000 (RFC 4385)" },
      { name: "Flags (unused in N:1)", value: flags, displayValue: flags === 0 ? "0 (unused in N:1)" : flags + " (unexpected in N:1)", offset: cw.offset, length: 1, bitOffset: 4, bitLength: 4 },
      { name: "Reserved", value: cw.res2, displayValue: String(cw.res2), offset: cw.offset + 1, length: 1, bitOffset: 0, bitLength: 2 },
      { name: "Length (unused in N:1)", value: cw.len, displayValue: cw.len === 0 ? "0 (unused in N:1)" : cw.len + " (unexpected in N:1)", offset: cw.offset + 1, length: 1, bitOffset: 2, bitLength: 6 },
      { name: "Sequence Number", value: cw.seq, displayValue: String(cw.seq), offset: cw.offset + 2, length: 2 },
    ],
  });
}

/** Push the Generic Control Word fields + ATM Specific Header byte (1:1 cell / AAL5 PDU). */
function pushGenericControlWord(cw: CwInfo, fields: ParsedField[], kind: "1to1" | "pdu"): void {
  const isPdu = kind === "pdu";
  fields.push({
    name: "PWE3 Control Word",
    value: cw.raw,
    displayValue: "Sequence: " + cw.seq16 + ", ATM Specific: " + toHex(cw.atm, 2) + " (M: " + cw.m + ", V: " + cw.v + ")",
    description: isPdu
      ? "RFC 4717 Generic Control Word: 0000 | Resvd | Sequence Number | ATM Specific (M|V|Res|U|E|C)"
      : "RFC 4717 Generic Control Word: 0000 | Resvd | Sequence Number | ATM Specific (M|V|Res|PTI|C)",
    offset: cw.offset,
    length: 4,
    children: [
      { name: "Leading 0000", value: cw.zero4, displayValue: String(cw.zero4), offset: cw.offset, length: 4, bitOffset: 0, bitLength: 4, description: "Control word must start with 0000 (RFC 4385)" },
      { name: "Reserved", value: cw.resvd4, displayValue: String(cw.resvd4), offset: cw.offset, length: 4, bitOffset: 4, bitLength: 4 },
      { name: "Sequence Number", value: cw.seq16, displayValue: String(cw.seq16), offset: cw.offset + 1, length: 2 },
    ],
  });
  // The ATM-specific byte is the 4th byte of the generic control word; it is
  // shown as its own field for readability and never consumed as a 5th octet.
  fields.push({
    name: "ATM Specific Header",
    value: cw.atm,
    displayValue: "M: " + cw.m + ", V: " + cw.v + ", " + (isPdu ? "U: " + ((cw.atm >> 2) & 1) + ", E: " + ((cw.atm >> 1) & 1) : "PTI: " + cw.pti) + ", C: " + cw.cc,
    description: "ATM-specific bits carried in the 4th byte of the generic control word (RFC 4717)",
    offset: cw.offset + 3,
    length: 1,
    children: atmSpecificChildren(cw.atm, cw.offset + 3, kind),
  });
}

/** 1:1 cell-mode structural match: V=0 -> 48B payloads (RFC: +49B per extra cell); V=1 -> VCI + 48B. */
function isOneToOneShape(n: number, v: number): boolean {
  if (v === 0) {
    if (n < 48) return false;
    if (n === 48 || n % 48 === 0) return true;
    return n >= 97 && (n - 48) % 49 === 0;
  }
  if (n < 50) return false;
  if (n === 50 || (n - 2) % 48 === 0) return true;
  return n >= 101 && (n - 50) % 51 === 0;
}

function aal5TrailerSduLength(frame: Uint8Array): number {
  if (frame.length < 8) return 0;
  return (((frame[frame.length - 6] ?? 0) << 8) | (frame[frame.length - 5] ?? 0)) >>> 0;
}

/**
 * Infer the ATM PWE3 encapsulation mode from the control word + after-CW bytes.
 *  - M=1 in the Generic CW explicitly announces an AAL5 PDU payload. A single
 *    52-byte N:1 cell can show M=1 because its 4th CW byte is the sequence low
 *    byte, so M=1 is only honoured as PDU when the size is PDU-compatible
 *    (48-byte multiple) or N:1 is impossible.
 *  - A CPCS-PDU is a 48-byte multiple ending in a valid AAL5 trailer
 *    (CPCS-UU/CPI/Length/CRC). LLC/SNAP or PPPoA payloads with CPCS-SDU
 *    Length >= 8 are always PDUs; any other payload is a PDU when the trailer
 *    carries a consistent SDU length (1..n-8 with a PAD of 0..47 bytes).
 *    A 1:1 cell payload whose trailing zero padding merely parses as SDU
 *    length 0 therefore stays 1:1.
 *  - N:1 is a stream of 52-byte cells; 1:1 is one or more 48-byte cell
 *    payloads (V=1 adds the 2-byte VCI). The Preferred-CW T bit is NOT used
 *    to select PDU mode (in SDU mode T=1 means an ATM management cell).
 */
function inferAtmPwe3Mode(cw: CwInfo, afterCw: Uint8Array): string {
  const n = afterCw.length;
  const trailer = trailerOk(afterCw);
  const trailerSduLen = aal5TrailerSduLength(afterCw);
  const aal5Like = isLlc(afterCw) || isPppoaLlc(afterCw) || isPppoaVcMux(afterCw);
  const n1Shape = n >= 52 && n % 52 === 0;
  const pduShape = n >= 48 && n % 48 === 0;

  // M=1 explicitly announces an AAL5 payload (unless it is a 52-byte N:1
  // single cell whose sequence low byte has bit 7 set).
  if (cw.m === 1 && (pduShape || !n1Shape)) return "pdu";

  // AAL5 CPCS-PDU structure: 48-byte multiple + valid trailer.
  if (pduShape && trailer) {
    const padLen = n - 8 - trailerSduLen;
    // Legacy M=0 senders: LLC/SNAP or PPPoA with a plausible CPCS-SDU.
    if (aal5Like && trailerSduLen >= 8) return "pdu";
    // Any other SDU (e.g. VC-mux IP inside a CPCS-PDU): the trailer must
    // describe a non-empty SDU that fits with a 0..47-byte PAD.
    if (trailerSduLen > 0 && trailerSduLen <= n - 8 && padLen >= 0 && padLen < 48) return "pdu";
  }

  // N:1 cell mode: whole 52-byte cells after the (Preferred) control word.
  if (n1Shape) return "n1";

  // 1:1 cell mode (CW + 48B cells; V=1 adds the 2-byte VCI).
  if (isOneToOneShape(n, cw.v)) return "1to1";

  // Default: try AAL5 SDU classification (falls back to General if unknown).
  return "sdu";
}

/**
 * Detect an N:1 cell stream that omits the optional PW control word.
 *
 * With a CW the total is 4 + 52*k; without a CW it is 52*k. A total that is
 * an exact multiple of 52 can therefore never be a CW + N:1 stream. For a
 * single 52-byte frame the layout is inherently ambiguous with a CW + 48-byte
 * (1:1 / PDU / SDU) payload, so a CW is preferred unless the leading nibble
 * rules a PW control word out (or N:1 was explicitly requested). Multi-cell
 * streams (>= 104 bytes) are unambiguous and always treated as no-CW N:1.
 */
function detectNoCwN1(total: number, bytes: Uint8Array, requested: string | null): boolean {
  if (requested !== null && requested !== 'n1') return false;
  if (total < 52 || total % 52 !== 0) return false;
  if ((total - 4) % 52 === 0) return false;
  if (requested === 'n1') return true;
  if (total >= 104) return true;
  // Single 52-byte frame: only a non-zero leading nibble definitively rules
  // out a PW control word.
  const first = bytes[0] ?? 0;
  if (((first >> 4) & 0x0f) !== 0) return true;
  if ((first & 0x0f) !== 0) {
    // A non-zero low nibble could be Preferred-CW flags (SDU mode). Keep the
    // CW when the following bytes look like a known AAL5 SDU payload.
    const after = bytes.subarray(4);
    if (isLlc(after) || isPppoaLlc(after) || isPppoaVcMux(after)) return false;
    const nibble = after.length > 0 ? ((after[0] ?? 0) >> 4) & 0x0f : 0;
    if (nibble === 4 || nibble === 6) return false;
    return true;
  }
  return false;
}

/**
 * Classify an AAL5 inner payload (RFC 2684 LLC/SNAP routed + bridged,
 * RFC 2364 PPPoA LLC and VC-mux, direct VC-mux IP) consuming the
 * encapsulation header from `reader` and returning the dispatch target plus
 * the actual encapsulation-header length (bridged pad and trailer excluded).
 */
interface Aal5Classification {
  next: ProtocolRef | string | null;
  encap: string;
  /** Encapsulation-header octets before the payload (pad/trailer excluded). */
  headerLen: number;
}

function classifyAal5Payload(
  reader: PacketReader,
  fields: ParsedField[],
): Aal5Classification {
  const view = reader.peekBytes(reader.remaining);
  if (isLlc(view) && view.length >= 8) {
    const dsapOffset = reader.absoluteOffset;
    reader.skip(3);
    const ouiBytes = reader.readBytes(3);
    const oui = bytesToHex(ouiBytes);
    const pid = reader.remaining >= 2 ? reader.readUint16() : 0;
    if (oui === "000000") {
      fields.push({
        name: 'LLC/SNAP (Routed, RFC 2684)',
        value: pid,
        displayValue: "OUI 00:00:00, EtherType " + toHex(pid, 4),
        offset: dsapOffset,
        length: 8,
      });
      return { next: { ns: "ethertype", value: pid }, encap: "LLC/SNAP routed", headerLen: 8 };
    }
    if (oui === "0080c2") {
      const pidName = bridgedPidName(pid);
      fields.push({
        name: 'LLC/SNAP (Bridged, RFC 2684)',
        value: pid,
        displayValue: "OUI 00:80:C2, PID " + toHex(pid, 4) + " (" + pidName + ")",
        description: "RFC 2684 bridged LLC/SNAP; PIDs 0x0001/0x0007 carry 802.3/Ethernet",
        offset: dsapOffset,
        length: 8,
      });
      if (isBridgedEthernetPid(pid)) {
        // Pad inference: never swallow the first two MAC octets when the
        // destination MAC begins 00:00 (see inferBridgedPadLength).
        if (inferBridgedPadLength(view) === 2) {
          const padOffset = reader.absoluteOffset;
          reader.skip(2);
          fields.push({ name: 'Pad', value: 0, displayValue: '0x0000 (bridged frame pad)', offset: padOffset, length: 2 });
        }
        return { next: "ethernet", encap: "LLC/SNAP bridged Ethernet", headerLen: 8 };
      }
      return {
        next: null,
        encap: "LLC/SNAP bridged (PID " + toHex(pid, 4) + ": " + pidName + ", not Ethernet)",
        headerLen: 8,
      };
    }
    fields.push({
      name: 'LLC/SNAP',
      value: oui,
      displayValue: "OUI " + oui + ", PID " + toHex(pid, 4),
      offset: dsapOffset,
      length: 8,
    });
    return { next: null, encap: "LLC/SNAP", headerLen: 8 };
  }
  if (isPppoaLlc(view)) {
    reader.skip(4);
    fields.push({
      name: 'LLC/NLPID (PPPoA, RFC 2364)',
      value: 0xcf,
      displayValue: "0xFE 0xFE 0x03 + NLPID 0xCF (PPP over AAL5)",
      offset: reader.absoluteOffset - 4,
      length: 4,
    });
    return { next: "ppp", encap: "PPPoA (LLC)", headerLen: 4 };
  }
  if (isPppoaVcMux(view)) {
    reader.skip(2);
    fields.push({
      name: 'VC-mux PPPoA',
      value: view[0],
      displayValue: "0xFF 0x03 (PPP HDLC-like framing, VC-multiplexed)",
      offset: reader.absoluteOffset - 2,
      length: 2,
    });
    return { next: "ppp", encap: "PPPoA (VC-mux)", headerLen: 2 };
  }
  if (view.length >= 1) {
    const nibble = ((view[0] ?? 0) >> 4) & 0x0f;
    if (nibble === 4) {
      return { next: { ns: "ethertype", value: 0x0800 }, encap: "VC-mux IPv4", headerLen: 0 };
    }
    if (nibble === 6) {
      return { next: { ns: "ethertype", value: 0x86dd }, encap: "VC-mux IPv6", headerLen: 0 };
    }
    if (view.length >= 2 && view[0] === 0x00 && view[1] === 0x00) {
      return { next: "ethernet", encap: "VC-mux bridged Ethernet", headerLen: 0 };
    }
  }
  return { next: null, encap: "unrecognised", headerLen: 0 };
}

/** Read the 8-byte AAL5 trailer at the current reader position. */
function pushAal5TrailerTail(reader: PacketReader, fields: ParsedField[]): void {
  const trailerOffset = reader.absoluteOffset;
  const uu = reader.readUint8();
  const cpi = reader.readUint8();
  const length = reader.readUint16();
  const crcBytes = reader.readBytes(4);
  fields.push(
    { name: "CPCS-UU (User-to-User Indication)", value: uu, displayValue: toHex(uu, 2), offset: trailerOffset, length: 1 },
    { name: "CPI (Common Part Indicator)", value: cpi, displayValue: toHex(cpi, 2), offset: trailerOffset + 1, length: 1 },
    { name: "CPCS-SDU Length", value: length, displayValue: length + " bytes", description: "Length of the CPCS-SDU; padding precedes the trailer", offset: trailerOffset + 2, length: 2 },
    { name: "CRC-32", value: crcBytes, displayValue: bytesToHex(crcBytes, true), description: "AAL5 CRC-32 (not verified against the original cell stream)", offset: trailerOffset + 4, length: 4 },
  );
}

/** Parse N:1 cell mode: a stream of 52-byte ATM cells after the control word. */
function parseN1Cells(
  reader: PacketReader,
  context: ParseContext,
  fields: ParsedField[],
): {
  next: ProtocolRef | string | null;
  encap: string;
  cells: number;
  payload: Uint8Array | null;
  payloadOffset: number | null;
} {
  let cells = 0;
  let lastPti = -1;
  let lastPayload: Uint8Array | null = null;
  let lastPayloadOffset: number | null = null;
  while (reader.remaining >= 52) {
    const cellStart = reader.absoluteOffset;
    const b0 = reader.readUint8();
    const b1 = reader.readUint8();
    const b2 = reader.readUint8();
    const b3 = reader.readUint8();
    // RFC 4717 N:1 cell header (cd_feature_ATM_PWE3-N-1): VPI is the 12 bits at
    // offsets 0..11 (byte 0 + high nibble of byte 1), VCI the next 16 bits.
    const vpi = ((b0 << 4) | ((b1 >> 4) & 0x0f)) >>> 0;
    const vci = (((b1 & 0x0f) << 12) | (b2 << 4) | ((b3 >> 4) & 0x0f)) >>> 0;
    const pti = (b3 >> 1) & 0x07;
    const clp = b3 & 0x01;
    const payloadOffset = reader.absoluteOffset;
    const payload = reader.readBytes(48);
    cells++;
    lastPti = pti;
    lastPayload = payload;
    lastPayloadOffset = payloadOffset;
    fields.push({
      name: "ATM Cell #" + cells,
      value: ((vpi << 16) | vci) >>> 0,
      displayValue: "VPI: " + vpi + ", VCI: " + vci + ", PTI: " + pti + ", CLP: " + clp + ", Payload: 48 bytes",
      offset: cellStart,
      length: 52,
      children: [
        { name: 'VPI (Virtual Path Identifier, 12-bit)', value: vpi, displayValue: String(vpi), offset: cellStart, length: 2, bitOffset: 0, bitLength: 12 },
        { name: 'VCI (Virtual Channel Identifier)', value: vci, displayValue: String(vci), offset: cellStart + 1, length: 3, bitOffset: 4, bitLength: 16 },
        { name: 'PTI (Payload Type Indicator)', value: pti, displayValue: String(pti), offset: cellStart + 3, length: 1, bitOffset: 4, bitLength: 3 },
        { name: 'CLP (Cell Loss Priority)', value: clp, displayValue: String(clp), offset: cellStart + 3, length: 1, bitOffset: 7, bitLength: 1 },
        { name: 'Cell Payload', value: payload, displayValue: bytesToHex(payload.subarray(0, 8)) + '...', offset: cellStart + 4, length: 48 },
      ],
    });
  }
  if (reader.remaining > 0) {
    const restOffset = reader.absoluteOffset;
    const rest = reader.readRemaining();
    fields.push({ name: "Trailing (unparsed)", value: rest, displayValue: bytesToHex(rest), offset: restOffset, length: rest.length });
  }
  context.metadata["atmPwe3Cells"] = cells;
  // OAM / RM cells (PTI 4-7) are never dispatched to AAL5 or IP.
  if (lastPti >= 4) {
    return { next: null, encap: cells + " cell(s) incl. OAM/RM", cells, payload: null, payloadOffset: null };
  }
  if (cells === 1 && lastPayload !== null && lastPayload.length > 0) {
    const nibble = ((lastPayload[0] ?? 0) >> 4) & 0x0f;
    if (nibble === 4) {
      return { next: { ns: "ethertype", value: 0x0800 }, encap: "1 cell, VC-mux IPv4", cells, payload: lastPayload, payloadOffset: lastPayloadOffset };
    }
    if (nibble === 6) {
      return { next: { ns: "ethertype", value: 0x86dd }, encap: "1 cell, VC-mux IPv6", cells, payload: lastPayload, payloadOffset: lastPayloadOffset };
    }
  }
  return { next: null, encap: cells + " ATM cell(s)", cells, payload: null, payloadOffset: null };
}

interface OneToOneResult {
  next: ProtocolRef | string | null;
  encap: string;
  cells: number;
  payload: Uint8Array | null;
  payloadOffset: number | null;
}

/**
 * Parse 1:1 cell mode after the generic control word: the first cell payload
 * directly follows the CW (+2B VCI when V=1); concatenated cells repeat the
 * ATM-specific byte per cell (RFC 4717 section 9.3/9.4) and, for V=1, the VCI
 * too. The compact 48-byte-payloads-only concatenation is also accepted so
 * both the RFC repeated-header form and the 48B-multiple form decode cleanly.
 */
function parseOneToOneCells(reader: PacketReader, cw: CwInfo, fields: ParsedField[]): OneToOneResult {
  let cells = 0;
  let firstPayload: Uint8Array | null = null;
  let firstPayloadOffset: number | null = null;
  let vci: number | null = null;

  const pushAtmByte = (label: string): void => {
    const off = reader.absoluteOffset;
    const b = reader.readUint8();
    fields.push({
      name: label,
      value: b,
      displayValue: "M: " + ((b >> 7) & 1) + ", V: " + ((b >> 6) & 1) + ", PTI: " + ((b >> 1) & 7) + ", C: " + (b & 1),
      offset: off,
      length: 1,
      children: atmSpecificChildren(b, off, "1to1"),
    });
  };
  const pushVci = (label: string): number | null => {
    if (reader.remaining < 2) return null;
    const off = reader.absoluteOffset;
    const val = reader.readUint16();
    fields.push({ name: label, value: val, displayValue: String(val) + " (" + toHex(val, 4) + ")", offset: off, length: 2 });
    return val;
  };
  const pushPayload = (cellIndex: number): boolean => {
    if (reader.remaining < 48) return false;
    const off = reader.absoluteOffset;
    const data = reader.readBytes(48);
    fields.push({
      name: cellIndex === 1 ? "Cell Payload" : "Cell #" + cellIndex + " Payload",
      value: data,
      displayValue: bytesToHex(data.subarray(0, 8)) + "...",
      offset: off,
      length: 48,
    });
    if (firstPayload === null) {
      firstPayload = data;
      firstPayloadOffset = off;
    }
    return true;
  };
  const pushTrailing = (): void => {
    if (reader.remaining <= 0) return;
    const off = reader.absoluteOffset;
    const rest = reader.readRemaining();
    fields.push({
      name: cells > 0 ? "Trailing (unparsed)" : "Cell Payload (partial)",
      value: rest,
      displayValue: bytesToHex(rest),
      offset: off,
      length: rest.length,
      isError: cells === 0 ? true : undefined,
      tags: cells === 0 ? ["Truncated"] : undefined,
    });
  };

  // First cell: ATM-specific byte is the CW's 4th byte; VCI (+2B) only if V=1.
  if (cw.v === 1) vci = pushVci("VCI (Virtual Channel Identifier)");
  if (pushPayload(1)) cells = 1;

  if (cells === 1) {
    const rest = reader.remaining;
    if (rest > 0) {
      if (cw.v === 0) {
        if (rest % 49 === 0) {
          // RFC 4717: each following cell repeats the ATM-specific byte + 48B payload.
          while (reader.remaining >= 49) {
            cells++;
            pushAtmByte("ATM Specific Header (Cell #" + cells + ")");
            pushPayload(cells);
          }
        } else if (rest % 48 === 0) {
          // Compact concatenation: 48B payloads only.
          while (reader.remaining >= 48) {
            cells++;
            pushPayload(cells);
          }
        }
      } else {
        if (rest % 51 === 0) {
          while (reader.remaining >= 51) {
            cells++;
            pushAtmByte("ATM Specific Header (Cell #" + cells + ")");
            pushVci("VCI (Cell #" + cells + ")");
            pushPayload(cells);
          }
        } else if (rest % 50 === 0) {
          while (reader.remaining >= 50) {
            cells++;
            pushVci("VCI (Cell #" + cells + ")");
            pushPayload(cells);
          }
        } else if (rest % 48 === 0) {
          while (reader.remaining >= 48) {
            cells++;
            pushPayload(cells);
          }
        }
      }
    }
  }
  pushTrailing();

  let next: ProtocolRef | string | null = null;
  // Single-cell convenience: only a complete single cell can be dispatched as
  // a VC-mux IP payload; multi-cell streams stay opaque to this layer.
  if (cells === 1 && firstPayload !== null) {
    const nibble = ((firstPayload[0] ?? 0) >> 4) & 0x0f;
    if (nibble === 4) next = { ns: "ethertype", value: 0x0800 };
    else if (nibble === 6) next = { ns: "ethertype", value: 0x86dd };
  }
  const encap = "1:1 cell mode (PTI: " + cw.pti + ")" + (cells > 1 ? ", " + cells + " cells" : "") + (vci !== null ? ", VCI " + vci : "");
  return { next, encap, cells, payload: firstPayload, payloadOffset: firstPayloadOffset };
}

/**
 * ATM PWE3 parser. Registered as `atm-pwe3`.
 */
export function parseAtmPwe3(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) return null;
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  const requested = requestedMode(context);
  const totalPayload = reader.remaining;
  const rawPayload = reader.peekBytes(totalPayload);
  const noCwN1 = detectNoCwN1(totalPayload, rawPayload, requested);
  let cw: CwInfo | null = null;
  let modeKey: string;
  if (noCwN1) {
    // N:1 cell stream without the optional control word: all 52*k bytes are
    // cells (4B cell header + 48B payload); no CW was consumed.
    modeKey = "n1";
  } else {
    cw = readControlWord(reader);
    // Bytes remaining after the 4-byte control word, inspected BEFORE any
    // branch consumes anything (this is where mode inference happens).
    const afterCw = reader.peekBytes(reader.remaining);
    modeKey = requested !== null ? requested : inferAtmPwe3Mode(cw, afterCw);
  }
  let docKey: string;
  let next: ProtocolRef | string | null;
  let encap: string;
  let payloadBytes: Uint8Array | null = null;
  let embeddedPayloadOffset: number | undefined;
  let cellCount = 0;
  // Header length excluding AAL5 PAD/trailer (set by the PDU/SDU/general
  // branches); N:1 and 1:1 keep the consumed-bytes-before-payload rule.
  let explicitHeaderLength: number | null = null;
  const warnings: string[] = [];

  if (modeKey === "n1") {
    // N:1 uses the Preferred CW layout when the optional CW is present.
    if (!noCwN1) pushN1ControlWord(cw as CwInfo, fields);
    const r = parseN1Cells(reader, context, fields);
    next = r.next;
    encap = r.encap;
    cellCount = r.cells;
    if (r.payload !== null && r.payloadOffset !== null) {
      payloadBytes = r.payload;
      embeddedPayloadOffset = r.payloadOffset;
    }
    modeKey = "N:1";
    docKey = "cd_feature_ATM_PWE3-N-1";
    context.metadata["atmPwe3ResolvedMode"] = "n1";
  } else if (modeKey === "1to1") {
    // 1:1 uses the 4-byte Generic Control Word (the ATM-specific byte is its
    // 4th byte; no extra 5th header octet is consumed).
    pushGenericControlWord(cw as CwInfo, fields, "1to1");
    const r = parseOneToOneCells(reader, cw as CwInfo, fields);
    next = r.next;
    encap = r.encap;
    cellCount = r.cells;
    if (r.payload !== null && r.payloadOffset !== null) {
      payloadBytes = r.payload;
      embeddedPayloadOffset = r.payloadOffset;
    }
    modeKey = "1:1";
    docKey = "cd_feature_ATM_PWE3-1-1";
    context.metadata["atmPwe3ResolvedMode"] = "1-1";
  } else if (modeKey === "pdu") {
    pushGenericControlWord(cw as CwInfo, fields, "pdu");
    // AAL5 CPCS-PDU frame mode: Generic CW (ATM-specific byte inside the CW)
    // followed directly by the CPCS-PDU (multiple of 48 bytes, 8-byte trailer).
    const pdu = reader.peekBytes(reader.remaining);
    const pduMultiple48 = pdu.length % 48 === 0;
    if (pdu.length >= 8 && pduMultiple48 && trailerOk(pdu)) {
      const pduRegion = reader.createSubReader(pdu.length);
      const pduLength = pdu.length - 8;
      // CPCS-SDU Length trims the AAL5 padding before the trailer; the PDU
      // body is bounded by the SDU so PAD bytes are never classified as
      // payload or mistaken for an encapsulation header.
      const trailerSduLen = aal5TrailerSduLength(pdu);
      const sduLen = Math.min(trailerSduLen, pduLength);
      const body = pduRegion.fork(sduLen);
      pduRegion.seek(pduLength);
      const cls = classifyAal5Payload(body, fields);
      next = cls.next;
      const innerSkip = body.cursor;
      const payloadLen = Math.max(0, sduLen - innerSkip);
      const payloadStart = body.absoluteOffset;
      payloadBytes = body.readBytes(payloadLen);
      embeddedPayloadOffset = payloadStart;
      // Header = Generic CW (4B) + encapsulation header only; the AAL5 PAD
      // and the 8-byte trailer stay inside layer.length but not headerLength.
      explicitHeaderLength = 4 + cls.headerLen;
      pushAal5TrailerTail(pduRegion, fields);
      encap = "AAL5 CPCS-PDU frame mode (" + cls.encap + "), PDU: " + pdu.length + " bytes";
    } else {
      // No valid trailer or not a 48-byte multiple: classify in place and keep
      // the remainder as payload. Flag the structural mismatch as a warning.
      if (!pduMultiple48) warnings.push("ATM PWE3 AAL5 PDU length is not a multiple of 48 bytes (" + pdu.length + "B)");
      const cls = classifyAal5Payload(reader, fields);
      next = cls.next;
      explicitHeaderLength = 4 + cls.headerLen;
      encap = "AAL5 CPCS-PDU frame mode (" + cls.encap + (pduMultiple48 ? ", no valid trailer" : ", length not a multiple of 48 bytes") + ")";
    }
    modeKey = "AAL5 PDU";
    docKey = "cd_feature_ATM_PWE3-pdu";
    context.metadata["atmPwe3ResolvedMode"] = "pdu";
  } else if (modeKey === "sdu") {
    // AAL5 SDU mode uses the Preferred CW (Flags: T/E/C/U).
    pushPreferredControlWord(cw as CwInfo, fields);
    if ((cw as CwInfo).t === 1) {
      // T=1: the payload is an ATM cell (admin cell) encapsulated according
      // to N-to-one cell relay (RFC 4717 10.1): 52-byte cells after the CW.
      const r = parseN1Cells(reader, context, fields);
      next = r.next;
      cellCount = r.cells;
      if (r.payload !== null && r.payloadOffset !== null) {
        payloadBytes = r.payload;
        embeddedPayloadOffset = r.payloadOffset;
      }
      encap = "AAL5 CPCS-SDU frame mode (ATM cell: " + r.encap + ")";
      modeKey = "AAL5 SDU";
      docKey = "cd_feature_ATM_PWE3-sdu";
      context.metadata["atmPwe3ResolvedMode"] = "sdu";
    } else {
      // T=0: the SDU directly follows the Preferred CW.
      const cls = classifyAal5Payload(reader, fields);
      next = cls.next;
      explicitHeaderLength = 4 + cls.headerLen;
      if (cls.encap === "unrecognised") {
        // Unrecognised SDU: report the general ATM PWE3 fallback.
        encap = "general (unrecognised SDU)";
        modeKey = "General";
        docKey = "cd_feature_ATM_PWE3-general";
        context.metadata["atmPwe3ResolvedMode"] = "general";
      } else {
        encap = "AAL5 CPCS-SDU frame mode (" + cls.encap + ")";
        modeKey = "AAL5 SDU";
        docKey = "cd_feature_ATM_PWE3-sdu";
        context.metadata["atmPwe3ResolvedMode"] = "sdu";
      }
    }
  } else {
    // General / fallback uses the Preferred CW.
    pushPreferredControlWord(cw as CwInfo, fields);
    const cls = classifyAal5Payload(reader, fields);
    next = cls.next;
    explicitHeaderLength = 4 + cls.headerLen;
    encap = "general (" + cls.encap + ")";
    modeKey = "General";
    docKey = "cd_feature_ATM_PWE3-general";
    context.metadata["atmPwe3ResolvedMode"] = "general";
  }

  // Bytes of this layer already consumed by the reader before the tail read.
  const readerConsumed = reader.absoluteOffset - startOffset;
  const hasEmbedded = payloadBytes !== null && payloadBytes.length > 0;
  const payload: Uint8Array = hasEmbedded ? (payloadBytes as Uint8Array) : reader.readRemaining();
  // headerLength never counts AAL5 PAD or trailer:
  //  - PDU / SDU / general: CW + actual encapsulation header (explicit),
  //  - N:1 / 1:1 with an embedded payload: consumed bytes before the embedded
  //    payload,
  //  - tail-payload modes: everything consumed before the unread payload tail.
  // layer.length always covers every consumed byte: for embedded payloads it
  // is the consumed span (trailing cells / AAL5 PAD + trailer included), for
  // tail-payload modes it is consumed header + payload.
  const headerLength = explicitHeaderLength !== null
    ? explicitHeaderLength
    : hasEmbedded
      ? Math.max(0, readerConsumed - payload.length)
      : readerConsumed;
  const totalLength = hasEmbedded ? readerConsumed : readerConsumed + payload.length;
  const resolvedPayloadOffset = payload.length > 0
    ? (embeddedPayloadOffset ?? reader.absoluteOffset - payload.length)
    : reader.absoluteOffset;

  context.metadata["atmPwe3Cells"] = cellCount;
  const cwInfo = cw as CwInfo | null;
  const summarySeq = cwInfo === null ? 0 : (modeKey === "1:1" || modeKey === "AAL5 PDU" ? cwInfo.seq16 : cwInfo.seq);
  const summary = "ATM PWE3 (" + modeKey + ")" + (noCwN1 ? ", no Control Word" : "") + ", Seq: " + summarySeq + ", " + encap;
  const allWarnings = [...warnings, ...(reader.truncated ? ["ATM PWE3 payload truncated"] : [])];
  return {
    id: "layer_atm_pwe3_" + startOffset,
    protocol: "ATM PWE3",
    layerCategory: "MPLS",
    summary,
    headerLength,
    offset: startOffset,
    length: totalLength,
    fields,
    payload: payload.length > 0 ? payload : null,
    payloadOffset: resolvedPayloadOffset,
    nextProtocol: next,
    docKey,
    color: "#6366f1",
    truncated: reader.truncated ? true : undefined,
    warnings: allWarnings.length > 0 ? allWarnings : undefined,
  };
}

// Register the ATM PWE3 parser ('atm-pwe3').
registry.register('atm-pwe3', parseAtmPwe3, ['pwe3-atm', 'martini-atm', 'rfc4717']);
