// frontend/src/features/packet-decoder/parsers/link/atm.ts
/**
 * ATM cell / AAL5 parser - Phase 3C.
 *
 * UNI (GFC/VPI8/VCI16/PTI/CLP/HEC) and NNI (VPI12) cell header awareness
 * with ITU I.361 Table 3 special VPI/VCI identification (idle vs unassigned
 * resolved from PTI/CLP, meta-signalling VCI 1, broadcast signalling VCI 2,
 * F4 OAM VCI 3/4, point-to-point signalling VCI 5, ILMI VCI 16) and PTI-based
 * F5 OAM handling. Only PTI 4/5 carry OAM payloads; PTI 6 (RM) and PTI 7
 * (reserved) are never decoded as OAM, and no management/RM cell (PTI >= 4)
 * is ever routed to AAL5 or dispatched as VC-mux IP.
 *
 * AAL5 CPCS-PDU frames (8-byte trailer: CPCS-UU / CPI / Length / CRC-32)
 * are decoded with RFC 2684 LLC/SNAP routed + bridged (00:80:c2) modes,
 * RFC 2364 LLC/NLPID PPPoA and VC-mux classification.
 *
 * The legacy `context.l2Protocol === 'atm'` recursive peel is gone: this
 * parser never re-enters itself.
 */
import type { ParsedField, ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from "../../engine/PacketReader";
import { registry } from "../../engine/registry";
import { bytesToHex, toHex } from "../../engine/utils";

const ETHER_TYPE_NAMES: Record<number, string> = {
  0x0800: 'IPv4',
  0x0806: 'ARP',
  0x8035: 'RARP',
  0x86dd: 'IPv6',
  0x880b: 'PPP (EtherType)',
};

function etherTypeName(etype: number): string {
  const name = ETHER_TYPE_NAMES[etype];
  return name ? name + " (" + toHex(etype, 4) + ")" : toHex(etype, 4);
}

/** Payload Type Indicator (PTI) meaning per ITU I.361. */
function ptiDescription(pti: number): string {
  if (pti < 4) {
    const sduEnd = (pti & 0x01) !== 0;
    const congestion = (pti & 0x02) !== 0;
    return "User data cell (SDU " + (sduEnd ? "end" : "continue") + ", " + (congestion ? "congestion experienced" : "no congestion") + ")";
  }
  const managementTypes: Record<number, string> = {
    4: 'F5 segment OAM cell',
    5: 'F5 end-to-end OAM cell',
    6: 'Resource management (RM) cell',
    7: 'Reserved',
  };
  return managementTypes[pti] ?? "Management cell";
}

/**
 * ITU I.361 Table 3: well-known VPI/VCI assignments (cd_feature_ATM_cell_header).
 *  - Idle cell       : VPI=0, VCI=0, PTI=0, CLP=1
 *  - Unassigned cell : VPI=0, VCI=0, PTI=any, CLP=1
 *  - Signalling      : meta-signalling VCI=1 (any VPI), general broadcast
 *                      signalling VCI=2 (any VPI), point-to-point VCI=5
 *  - F4 OAM          : VCI=3 (VP link), VCI=4 (VP connection)
 */
function specialVciName(vpi: number, vci: number, pti: number, clp: number): string | null {
  if (vpi === 0 && vci === 0) {
    // Idle cell: VPI=0, VCI=0, PTI=0, CLP=1. Every other VPI=0/VCI=0 cell
    // (PTI!=0 or CLP=0) is an Unassigned cell: the PTI/CLP pair is what
    // separates Idle from Unassigned (cd_feature_ATM_cell_header Table 3).
    if (pti === 0 && clp === 1) return "Idle cell (VPI=0, VCI=0, PTI=0, CLP=1)";
    return "Unassigned cell (VPI=0, VCI=0, PTI=" + pti + ", CLP=" + clp + ")";
  }
  if (vci === 1) return "Meta-signalling (Q.2130)";
  if (vci === 2) return "General broadcast signalling (Q.2931)";
  if (vci === 3) return "F4 segment OAM (VP link level)";
  if (vci === 4) return "F4 end-to-end OAM (VP connection level)";
  if (vci === 5) return "Point-to-point signalling (Q.2931)";
  if (vci === 16) return "ILMI (Integrated Local Management Interface)";
  if (vci === 18) return "PNNI routing";
  return null;
}

/** ATM OAM type / function type names (F4 and F5 OAM payloads). */
function oamTypeName(oamType: number, funcType: number): string {
  const typeNames: Record<number, string> = {
    0: 'Fault management',
    1: 'Performance management',
    2: 'Activation / deactivation',
  };
  const funcNames: Record<number, string> = {
    0: 'Loopback (VCC/VPC)',
    1: 'AIS (Alarm Indication Signal)',
    2: 'RDI (Remote Defect Indication)',
    4: 'Performance monitoring',
  };
  const tn = typeNames[oamType] ?? "Type " + oamType;
  const fn = funcNames[funcType] ?? "Function " + funcType;
  return tn + ", " + fn;
}

/**
 * Validate an AAL5 CPCS-PDU trailer at the end of `frame`:
 * CPCS-UU (1B), CPI (1B), Length (2B), CRC-32 (4B).
 */
interface Aal5Trailer {
  ok: boolean;
  uu: number;
  cpi: number;
  length: number;
}

function readAal5Trailer(frame: Uint8Array): Aal5Trailer {
  const n = frame.length;
  const uu = n >= 8 ? (frame[n - 8] ?? 0) : 0;
  const cpi = n >= 7 ? (frame[n - 7] ?? 0) : 0;
  const length = n >= 6 ? (((frame[n - 6] ?? 0) << 8) | (frame[n - 5] ?? 0)) >>> 0 : 0;
  return { ok: n >= 48 && length <= n - 8, uu, cpi, length };
}

/** RFC 2684 LLC (AA AA 03) signature. */
function isLlc(frame: Uint8Array): boolean {
  return frame.length >= 3 && frame[0] === 0xaa && frame[1] === 0xaa && frame[2] === 0x03;
}

/** RFC 2364 LLC/NLPID PPPoA signature (FE FE 03 CF). */
function isPppoaLlc(frame: Uint8Array): boolean {
  return frame.length >= 4 && frame[0] === 0xfe && frame[1] === 0xfe && frame[2] === 0x03 && frame[3] === 0xcf;
}

/** VC-mux PPPoA signature (FF 03 + PPP protocol). */
function isPppoaVcMux(frame: Uint8Array): boolean {
  return frame.length >= 4 && frame[0] === 0xff && frame[1] === 0x03 && (frame[2] === 0x00 || frame[2] === 0xc0 || frame[2] === 0x80);
}

/** EtherTypes commonly seen inside bridged AAL5 frames (used for pad inference). */
const KNOWN_BRIDGED_ETHERTYPES = new Set<number>([
  0x0800, 0x0806, 0x8035, 0x809b, 0x80f3, 0x8100, 0x8137, 0x86dd,
  0x8808, 0x8809, 0x8847, 0x8848, 0x8863, 0x8864, 0x88a8, 0x88cc,
  0x88e5, 0x88f7, 0x88fa, 0x22f3, 0x8902, 0x8906, 0x8914,
]);

/** RFC 2684 Appendix B bridged PID values (OUI 00:80:C2). */
export const BRIDGED_PID_NAMES: Record<number, string> = {
  0x0001: '802.3/Ethernet (LAN FCS retained)',
  0x0002: '802.4',
  0x0003: '802.5',
  0x0004: 'FDDI',
  0x0005: '802.6',
  0x0007: '802.3/Ethernet (no LAN FCS)',
  0x0008: '802.4 (no FCS)',
  0x0009: '802.5 (no FCS)',
  0x000a: 'FDDI (no FCS)',
  0x000b: '802.6 (no FCS)',
  0x000d: 'Fragments',
  0x000e: 'BPDUs',
};

export function bridgedPidName(pid: number): string {
  return BRIDGED_PID_NAMES[pid] ?? 'Unknown bridged PID';
}

/** Only PID 0x0001 / 0x0007 carry an Ethernet/802.3 MAC frame. */
export function isBridgedEthernetPid(pid: number): boolean {
  return pid === 0x0001 || pid === 0x0007;
}

/**
 * Infer whether a bridged AAL5 SDU carries the RFC 2684 PAD (0x0000) between
 * the 8-byte LLC/SNAP header and the Ethernet frame. `view` starts at the
 * LLC/SNAP header, so offsets 8..9 are either the pad or the first two bytes
 * of a destination MAC that begins 00:00. The pad is accepted only when the
 * following bytes are structurally more plausible as an Ethernet header; on a
 * tie the MAC is left intact (never swallow 00:00 MAC octets on a guess).
 */
export function inferBridgedPadLength(view: Uint8Array): number {
  if (view.length < 10 || view[8] !== 0x00 || view[9] !== 0x00) return 0;
  const u16At = (off: number): number => (((view[off] ?? 0) << 8) | (view[off + 1] ?? 0)) >>> 0;
  const score = (ethStart: number): number => {
    if (view.length < ethStart + 14) return 0;
    const type = u16At(ethStart + 12);
    const frameLen = view.length - ethStart;
    if (type >= 0x0600) return KNOWN_BRIDGED_ETHERTYPES.has(type) ? 3 : 1;
    // IEEE 802.3 length field: the announced payload must fit in the frame.
    return 14 + type <= frameLen ? 2 : 0;
  };
  return score(10) > score(8) ? 2 : 0;
}

/** AAL5 frame parser (CPCS-PDU with optional trailer + inner encapsulation). */
function parseAal5Frame(reader: PacketReader, context: ParseContext, withTrailer: boolean): ParsedLayer {
  const startOffset = reader.absoluteOffset;
  const frame = reader.peekBytes(reader.remaining);
  const fields: ParsedField[] = [];
  let next: ProtocolRef | string | null = null;
  let docKey = "cd_feature_ATM_AAL5_PDU_Format";
  let encapName = "AAL5 CPCS-PDU";
  let innerSkip = 0;
  // Encapsulation-header octets only: the bridged pad, the AAL5 PAD (0..47
  // bytes) and the 8-byte CPCS-PDU trailer are never counted in headerLength.
  let encapHeaderLen = 0;
  // LAN FCS retained by bridged PID 0x0001 is excluded from the payload span.
  let sduEndTrim = 0;

  // Trailer occupies the last 8 bytes; the CPCS-SDU is what precedes it.
  let sduLength = frame.length;
  if (withTrailer) {
    const t = readAal5Trailer(frame);
    const trailerOffset = startOffset + frame.length - 8;
    fields.push({
      name: 'CPCS-UU (User-to-User Indication)',
      value: t.uu,
      displayValue: toHex(t.uu, 2),
      offset: trailerOffset,
      length: 1,
    });
    fields.push({
      name: 'CPI (Common Part Indicator)',
      value: t.cpi,
      displayValue: toHex(t.cpi, 2),
      offset: trailerOffset + 1,
      length: 1,
    });
    fields.push({
      name: 'CPCS-SDU Length',
      value: t.length,
      displayValue: t.length + " bytes",
      description:
        "Length of the CPCS-SDU; zero padding precedes the trailer when the SDU is shorter than the cell block",
      offset: trailerOffset + 2,
      length: 2,
    });
    const crcBytes = frame.subarray(frame.length - 4, frame.length);
    fields.push({
      name: 'CRC-32',
      value: crcBytes,
      displayValue: bytesToHex(crcBytes, true),
      description: "AAL5 CRC-32 over the complete CPCS-PDU (not verified against the original cell stream)",
      offset: trailerOffset + 4,
      length: 4,
    });
    sduLength = Math.min(t.length, frame.length - 8);
  }

  // Inner encapsulation classification, strictly bounded by the CPCS-SDU
  // region so the AAL5 PAD after the SDU can never be mistaken for content.
  const sduLimit = withTrailer ? sduLength : frame.length;
  const inner = reader.createSubReader(Math.max(0, Math.min(sduLimit, frame.length)));
  const view = inner.peekBytes(inner.remaining);
  // Minimum-length guards: an LLC/SNAP header is 8 bytes and a PPPoA
  // header (LLC/NLPID or VC-mux) must carry the 2-byte PPP protocol field
  // (4 + 2 = 6 bytes). Shorter truncated prefixes fall through to the
  // unrecognised path instead of emitting fields past the packet end.
  if (isLlc(view) && view.length >= 8) {
    const dsapOffset = inner.absoluteOffset;
    inner.skip(3);
    const ouiBytes = inner.readBytes(3);
    const oui = bytesToHex(ouiBytes);
    const pid = inner.remaining >= 2 ? inner.readUint16() : 0;
    innerSkip = 8;
    encapHeaderLen = 8;
    if (oui === "000000") {
      // RFC 2684 routed protocol: PID is the EtherType.
      fields.push({
        name: 'LLC/SNAP (Routed, RFC 2684)',
        value: pid,
        displayValue: "DSAP/SSAP 0xAA/0xAA, UI, OUI 00:00:00, EtherType " + etherTypeName(pid),
        offset: dsapOffset,
        length: 8,
      });
      next = { ns: "ethertype", value: pid };
      encapName = "RFC 2684 LLC/SNAP routed (" + etherTypeName(pid) + ")";
    } else if (oui === "0080c2") {
      // RFC 2684 bridged protocol (IPoEoA / PPPoEoA): only PID 0x0001
      // (LAN FCS retained) and 0x0007 (no LAN FCS) carry an Ethernet frame;
      // other PIDs (802.4/802.5/FDDI/BPDU/fragments) are reported, not
      // dispatched to the Ethernet parser.
      const pidName = bridgedPidName(pid);
      fields.push({
        name: 'LLC/SNAP (Bridged, RFC 2684)',
        value: pid,
        displayValue: "DSAP/SSAP 0xAA/0xAA, UI, OUI 00:80:C2, PID " + toHex(pid, 4) + " (" + pidName + ")",
        description: "RFC 2684 bridged LLC/SNAP; PIDs 0x0001/0x0007 carry 802.3/Ethernet",
        offset: dsapOffset,
        length: 8,
      });
      if (isBridgedEthernetPid(pid)) {
        // Pad inference must not swallow the first two bytes of a destination
        // MAC that begins 00:00; see inferBridgedPadLength().
        if (inferBridgedPadLength(view) === 2) {
          const padOffset = inner.absoluteOffset;
          inner.skip(2);
          fields.push({ name: 'Pad', value: 0, displayValue: '0x0000 (bridged frame pad)', offset: padOffset, length: 2 });
          innerSkip = 10;
        }
        if (pid === 0x0001) {
          // PID 0x0001 retains the 4-byte LAN FCS at the end of the frame.
          sduEndTrim = 4;
          if (sduLength >= 4) {
            const fcsOffset = startOffset + sduLength - 4;
            const fcsBytes = frame.subarray(sduLength - 4, sduLength);
            fields.push({
              name: 'LAN FCS (retained, PID 0x0001)',
              value: fcsBytes,
              displayValue: bytesToHex(fcsBytes, true),
              offset: fcsOffset,
              length: 4,
            });
          }
        }
        next = 'ethernet';
        docKey = 'cd_feature_ATM_AAL5_Bridged';
        encapName = "RFC 2684 bridged Ethernet (IPoEoA)";
      } else {
        encapName = "RFC 2684 bridged (PID " + toHex(pid, 4) + ": " + pidName + ", not Ethernet)";
      }
    } else {
      fields.push({
        name: 'LLC/SNAP',
        value: oui,
        displayValue: "OUI " + oui + ", PID " + toHex(pid, 4),
        offset: dsapOffset,
        length: 8,
      });
      encapHeaderLen = 0;
    }
  } else if (isPppoaLlc(view) && view.length >= 6) {
    // RFC 2364: FE FE 03 CF + PPP protocol field; payload starts at the
    // PPP protocol field so the PPP parser decodes it cleanly.
    fields.push({
      name: 'LLC/NLPID (PPPoA, RFC 2364)',
      value: 0xcf,
      displayValue: "0xFE 0xFE 0x03 + NLPID 0xCF (PPP over AAL5)",
      offset: inner.absoluteOffset,
      length: 4,
    });
    if (inner.remaining >= 2) {
      const protoOffset = inner.absoluteOffset + 4;
      const proto = (((view[4] ?? 0) << 8) | (view[5] ?? 0)) >>> 0;
      fields.push({ name: 'PPP Protocol', value: proto, displayValue: toHex(proto, 4), offset: protoOffset, length: 2 });
    }
    next = 'ppp';
    docKey = 'cd_feature_ATM_AAL5_PPP';
    encapName = "RFC 2364 LLC encapsulated PPPoA";
    innerSkip = 4;
    encapHeaderLen = 4;
  } else if (isPppoaVcMux(view) && view.length >= 6) {
    fields.push({
      name: 'VC-mux PPPoA',
      value: view[0],
      displayValue: "0xFF 0x03 (PPP HDLC-like framing, VC-multiplexed)",
      offset: inner.absoluteOffset,
      length: 2,
    });
    next = 'ppp';
    docKey = 'cd_feature_ATM_AAL5_PPP';
    encapName = "VC-mux PPPoA";
    innerSkip = 2;
    encapHeaderLen = 2;
  } else if (view.length >= 1) {
    // VC-mux direct encapsulation: IP version nibble, or 0x0000 for
    // Cisco-style bridged Ethernet.
    const nibble = ((view[0] ?? 0) >> 4) & 0x0f;
    if (nibble === 4) {
      next = { ns: "ethertype", value: 0x0800 };
      encapName = "RFC 2684 VC-mux IPv4";
    } else if (nibble === 6) {
      next = { ns: "ethertype", value: 0x86dd };
      encapName = "RFC 2684 VC-mux IPv6";
    } else if (view.length >= 2 && view[0] === 0x00 && view[1] === 0x00) {
      next = "ethernet";
      docKey = 'cd_feature_ATM_AAL5_Bridged';
      encapName = "VC-mux bridged Ethernet";
    } else {
      encapName = "AAL5 CPCS-SDU (unrecognised)";
    }
  }

  // Consume the frame; the dispatched payload is the CPCS-SDU without the
  // encapsulation header (padding + trailer stay part of this layer).
  reader.skip(reader.remaining);
  // Clamp the inner header skip to the CPCS-SDU / frame so a short or
  // truncated frame can never yield an out-of-bounds payload span.
  const effectiveInnerSkip = Math.max(0, Math.min(innerSkip, sduLength, frame.length));
  // The retained LAN FCS (PID 0x0001) is not part of the inner payload.
  const payloadEnd = Math.max(effectiveInnerSkip, sduLength - sduEndTrim);
  const sduBytes = frame.subarray(effectiveInnerSkip, Math.min(payloadEnd, frame.length));
  const payloadOffset = startOffset + effectiveInnerSkip;

  context.l2Protocol = 'aal5';
  context.metadata["atmAal5SduLength"] = sduLength;

  const warnings: string[] = [];
  if (reader.truncated) warnings.push("AAL5 frame truncated");

  return {
    id: "layer_aal5_" + startOffset,
    protocol: 'ATM AAL5',
    layerCategory: 'Link',
    summary: "ATM AAL5: " + encapName + (withTrailer ? ", CPCS-PDU " + frame.length + " bytes (SDU " + sduLength + ")" : ""),
    // Header = encapsulation octets before the payload (LLC/SNAP, LLC/NLPID
    // or VC-mux prefix). AAL5 PAD + trailer stay in length but not in header.
    headerLength: encapHeaderLen,
    offset: startOffset,
    length: frame.length,
    fields,
    payload: sduBytes.length > 0 ? sduBytes : null,
    payloadOffset,
    nextProtocol: next,
    docKey,
    color: '#059669',
    truncated: warnings.length > 0 ? true : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

/** ATM OAM cell (F4/F5) payload decode. */
function pushOamPayload(fields: ParsedField[], payloadOffset: number, payload: Uint8Array): void {
  if (payload.length < 1) return;
  const b0 = payload[0];
  if (b0 === undefined) return;
  const oamType = (b0 >> 4) & 0x0f;
  const funcType = (b0 >> 1) & 0x07;
  fields.push({
    name: 'OAM Payload',
    value: oamType,
    displayValue: oamTypeName(oamType, funcType) + ", " + payload.length + " bytes",
    offset: payloadOffset,
    length: payload.length,
    children: [
      { name: 'OAM Type', value: oamType, displayValue: String(oamType), offset: payloadOffset, length: 1, bitOffset: 0, bitLength: 4 },
      { name: 'OAM Function Type', value: funcType, displayValue: String(funcType), offset: payloadOffset, length: 1, bitOffset: 4, bitLength: 3 },
      { name: 'Payload', value: payload, displayValue: bytesToHex(payload.subarray(1, Math.min(payload.length, 25))), offset: payloadOffset + 1, length: Math.max(0, payload.length - 1) },
    ],
  });
}

/** Parse `count` ATM cells (53 bytes each, last one may be partial). */
function parseCells(reader: PacketReader, context: ParseContext, nni: boolean): ParsedLayer {
  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];
  let next: ProtocolRef | string | null = null;
  let lastPti = -1;
  let lastVpi = -1;
  let lastVci = -1;
  let lastPayload: Uint8Array | null = null;
  let lastNullCell = false;
  let cellCount = 0;
  const warnings: string[] = [];

  while (reader.remaining > 0) {
    const cellStart = reader.absoluteOffset;
    const b0 = reader.readUint8();
    const b1 = reader.readUint8();
    const b2 = reader.readUint8();
    const b3 = reader.readUint8();
    const hec = reader.readUint8();
    if (reader.truncated) {
      warnings.push("ATM cell header truncated at offset " + cellStart);
      break;
    }

    const gfc = (b0 >> 4) & 0x0f;
    // NNI: VPI is the 12 bits at offsets 0..11 (byte 0 + high nibble of byte 1).
    // UNI: GFC occupies bits 0..3 and VPI is the 8 bits at offsets 4..11.
    const vpi = nni ? (((b0 << 4) | ((b1 >> 4) & 0x0f)) >>> 0) : (((b0 & 0x0f) << 4) | ((b1 >> 4) & 0x0f)) >>> 0;
    const vci = (((b1 & 0x0f) << 12) | (b2 << 4) | ((b3 >> 4) & 0x0f)) >>> 0;
    const pti = (b3 >> 1) & 0x07;
    const clp = b3 & 0x01;
    const special = specialVciName(vpi, vci, pti, clp);
    const ptiName = ptiDescription(pti);
    // Only PTI 4/5 are F5 OAM cells; PTI 6 (RM) and 7 (reserved) are
    // management cells but must not be decoded as OAM payloads.
    const isOamPti = pti === 4 || pti === 5;
    const payloadOffset = reader.absoluteOffset;
    const payloadLen = Math.min(48, reader.remaining);
    const payload = reader.readBytes(payloadLen);
    cellCount++;

    const children: ParsedField[] = [];
    if (!nni) {
      children.push({ name: "GFC (Generic Flow Control)", value: gfc, displayValue: String(gfc), offset: cellStart, length: 1, bitOffset: 0, bitLength: 4, description: "4-bit flow control present on the UNI only" });
      children.push({ name: "VPI (Virtual Path Identifier)", value: vpi, displayValue: String(vpi) + " (" + toHex(vpi, 2) + ")", offset: cellStart, length: 2, bitOffset: 4, bitLength: 8 });
      children.push({ name: "VCI (Virtual Channel Identifier)", value: vci, displayValue: String(vci) + " (" + toHex(vci, 4) + ")", offset: cellStart + 1, length: 3, bitOffset: 4, bitLength: 16 });
      children.push({ name: "PTI (Payload Type Indicator)", value: pti, displayValue: pti + " - " + ptiName, offset: cellStart + 3, length: 1, bitOffset: 4, bitLength: 3 });
      children.push({ name: "CLP (Cell Loss Priority)", value: clp, displayValue: clp === 0 ? "0 (high priority)" : "1 (may be discarded)", offset: cellStart + 3, length: 1, bitOffset: 7, bitLength: 1 });
    } else {
      children.push({ name: "VPI (Virtual Path Identifier, 12-bit NNI)", value: vpi, displayValue: String(vpi) + " (" + toHex(vpi, 3) + ")", offset: cellStart, length: 2, bitOffset: 0, bitLength: 12 });
      children.push({ name: "VCI (Virtual Channel Identifier)", value: vci, displayValue: String(vci) + " (" + toHex(vci, 4) + ")", offset: cellStart + 1, length: 3, bitOffset: 4, bitLength: 16 });
      children.push({ name: "PTI (Payload Type Indicator)", value: pti, displayValue: pti + " - " + ptiName, offset: cellStart + 3, length: 1, bitOffset: 4, bitLength: 3 });
      children.push({ name: "CLP (Cell Loss Priority)", value: clp, displayValue: clp === 0 ? "0 (high priority)" : "1 (may be discarded)", offset: cellStart + 3, length: 1, bitOffset: 7, bitLength: 1 });
    }
    children.push({ name: "HEC (Header Error Control)", value: hec, displayValue: toHex(hec, 2), offset: cellStart + 4, length: 1 });

    const tags: string[] | undefined = special ? ["Table 3"] : undefined;
    fields.push({
      name: "ATM Cell #" + cellCount + (special ? " (" + special + ")" : ""),
      value: (vpi << 16 | vci) >>> 0,
      displayValue: "VPI " + vpi + " / VCI " + vci + ", " + ptiName + (special ? ", " + special : ""),
      offset: cellStart,
      length: 5 + payload.length,
      tags,
      children,
    });

    if (isOamPti) {
      // F5 OAM cells (PTI 4/5) are never dispatched to AAL5; PTI 6/7 are
      // management cells too but carry no OAM payload structure.
      pushOamPayload(fields, payloadOffset, payload);
    }

    lastPti = pti;
    lastVpi = vpi;
    lastVci = vci;
    lastPayload = payload;
    // VPI=0/VCI=0 cells are Idle or Unassigned (Table 3): never user payload.
    lastNullCell = vpi === 0 && vci === 0;
  }

  // Single-cell VC-mux convenience: one user cell with a recognisable payload.
  if (cellCount === 1 && lastPayload !== null && lastPayload.length > 0 && lastPti >= 0 && lastPti < 4 && !lastNullCell) {
    const nibble = ((lastPayload[0] ?? 0) >> 4) & 0x0f;
    if (nibble === 4) {
      next = { ns: "ethertype", value: 0x0800 };
    } else if (nibble === 6) {
      next = { ns: "ethertype", value: 0x86dd };
    }
  }

  const headerLength = reader.absoluteOffset - startOffset;
  const single = cellCount === 1;

  context.l2Protocol = 'atm';
  context.metadata["atmVpi"] = lastVpi;
  context.metadata["atmVci"] = lastVci;

  const summary = single
    ? "ATM Cell (" + (nni ? "NNI" : "UNI") + "), VPI: " + lastVpi + ", VCI: " + lastVci + ", PTI: " + lastPti
    : "ATM Cells (" + (nni ? "NNI" : "UNI") + "): " + cellCount + " cells";

  return {
    id: "layer_atm_" + startOffset,
    protocol: single ? 'ATM Cell' : 'ATM Cells',
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength,
    fields,
    payload: null,
    payloadOffset: reader.absoluteOffset,
    nextProtocol: next,
    docKey: "cd_feature_ATM_cell_header",
    color: '#10b981',
    truncated: warnings.length > 0 ? true : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

/**
 * ATM parser. Registered as `atm`; also serves AAL5 entry (alias `aal5`).
 * The Decode-As option 'atm-nni' selects the 12-bit NNI cell header either
 * through context.metadata.atmNni (written by the decoder) or because it is
 * the initial protocol; the default `atm` behaviour (UNI unless flagged) is
 * unchanged.
 */
export function parseATM(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 5) return null;
  const frame = reader.peekBytes(reader.remaining);
  const nni = context.metadata["atmNni"] === true || context.metadata["initialProtocol"] === "atm-nni";

  // 1. AAL5 CPCS-PDU: 48-byte multiple with a structurally valid trailer.
  if (frame.length >= 48 && frame.length % 48 === 0 && readAal5Trailer(frame).ok) {
    return parseAal5Frame(reader, context, true);
  }
  // 2. Whole cells (multiples of 53).
  if (frame.length >= 53 && frame.length % 53 === 0) {
    return parseCells(reader, context, nni);
  }
  // 3. Recognisable AAL5 encapsulation without (yet) a reassembled trailer.
  //    Minimum lengths: LLC/SNAP needs >= 8 bytes, PPPoA needs >= 6 bytes
  //    (header + 2-byte PPP protocol); a 48-byte multiple is an AAL5
  //    CPCS-PDU even when its trailer is missing/invalid. Shorter truncated
  //    prefixes (e.g. 5..7 bytes starting AA AA 03 or FE FE 03 CF) are NOT
  //    routed here so no LLC/SNAP or PPP Protocol field can overrun the raw
  //    packet; they fall through to the bounded cell-header parser.
  const isAal5WithoutTrailer =
    (isLlc(frame) && frame.length >= 8) ||
    (isPppoaLlc(frame) && frame.length >= 6) ||
    (isPppoaVcMux(frame) && frame.length >= 6) ||
    frame.length % 48 === 0;
  if (isAal5WithoutTrailer) {
    return parseAal5Frame(reader, context, false);
  }
  // 4. Partial cell stream: parse cell headers while at least 5 bytes remain.
  if (frame.length >= 5) {
    return parseCells(reader, context, nni);
  }
  return null;
}

// Register the ATM / AAL5 parser (detector probes 'atm' for 53-byte cells).
registry.register('atm', parseATM, ['atm-cell', 'aal5', 'aal5-snap', 'pppoa', 'vc-mux']);
// Manual Decode-As alias 'atm-nni' (START_PROTOCOL_OPTIONS label 'ATM (NNI)'):
// force the 12-bit NNI header for this call, also when invoked directly through
// the registry without the decoder's metadata pre-fill.
registry.register('atm-nni', (reader, context) => {
  context.metadata["atmNni"] = true;
  return parseATM(reader, context);
});
