/**
 * Core Packet Decoder Engine - L2-first scored & validated detector.
 *
 * Detection is scored (never first-match-wins): every hypothesis is
 * validated structurally and the best confidence wins. L2 frames always
 * outrank bare high-layer heuristics, so colliding MAC OUIs
 * (00:05 Cisco, 1c:00 Huawei, 80:02 CFM, ...) can never hijack a valid
 * Ethernet frame, and a valid 53-byte IPv4 packet is never mistaken for
 * an ATM cell. No sample-byte hardcoding and no unregistered targets.
 */

import type { DetectionCandidate, DetectionResult } from './types';

// Standard EtherTypes (validated L2 inner payload detection).
const KNOWN_ETHERTYPES: ReadonlySet<number> = new Set([
  0x0800, 0x0806, 0x8035, 0x86dd, 0x8847, 0x8848, 0x8863, 0x8864,
  0x8808, 0x8809, 0x88cc, 0x88f5, 0x88f6, 0x88f7, 0x8902, 0x88e3,
  0x88e5, 0x88e7, 0x888e, 0x22f3, 0x22f4, 0x6558, 0x8906, 0x8914,
  0x8915, 0x9000, 0xab37, 0x809b, 0x8137,
  0x88fa, // RRPP over Ethernet (Huawei/H3C Rapid Ring Protection Protocol)
]);

const VLAN_ETHERTYPES: ReadonlySet<number> = new Set([0x8100, 0x88a8, 0x9100, 0x9200, 0x9300]);

const KNOWN_PPP_PROTOS: ReadonlySet<number> = new Set([
  0x0021, 0x0057, 0xc021, 0x8021, 0x8057, 0xc023, 0xc025, 0xc223, 0x0281, 0x8035,
]);

const FR_NLPIDS: ReadonlySet<number> = new Set([0x08, 0x09, 0x80, 0x81, 0x82, 0x83, 0x8e, 0xcc, 0xcf]);

const GRE_PROTOS: ReadonlySet<number> = new Set([
  0x0800, 0x86dd, 0x8847, 0x8848, 0x6558, 0x880b, 0x88be, 0x22eb, 0x22f3, 0x8100,
]);

const KNOWN_SAPS: ReadonlySet<number> = new Set([
  0x04, 0x06, 0x08, 0x0c, 0x20, 0x42, 0x7e, 0x80, 0xbc, 0xe0, 0xf0, 0xfe,
]);

const DHCPV6_OPTION_CODES: ReadonlySet<number> = new Set([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
  21, 22, 23, 24, 25, 26, 27, 28, 31, 32, 37, 38, 39,
]);

const VALID_IP_PROTOS: ReadonlySet<number> = new Set([
  0, 1, 2, 4, 6, 17, 41, 46, 47, 50, 51, 58, 88, 89, 103, 112, 115, 132, 136,
]);

const VALID_IPV6_NEXT_HEADERS: ReadonlySet<number> = new Set([
  0, 4, 6, 17, 41, 43, 44, 46, 50, 51, 58, 59, 60, 89, 103, 112, 115, 132, 135,
]);

/**
 * Base TCP control-bit combinations accepted by the bare-TCP probe. ECE
 * (0x40) and CWR (0x80) are valid ECN add-ons on any of these combinations
 * and are masked off before the lookup.
 */
const VALID_TCP_FLAGS: ReadonlySet<number> = new Set([
  0x01, 0x02, 0x04, 0x10, 0x11, 0x12, 0x14, 0x18, 0x19, 0x20, 0x30,
]);

const RADIUS_CODES: ReadonlySet<number> = new Set([
  1, 2, 3, 4, 5, 11, 12, 13, 40, 41, 42, 43, 44, 45,
]);

const ISIS_PDU_TYPES: ReadonlySet<number> = new Set([
  15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
]);

/** CFM (802.1ag / Y.1731) opcodes accepted by the raw OAM probe. */
const CFM_OPCODES: ReadonlySet<number> = new Set([
  1, 2, 3, 4, 5, 33, 35, 37, 39, 40, 41, 42, 43, 45, 46, 47, 51, 52, 54, 55,
]);

/**
 * Fixed PDU body length (bytes after the 4-byte CFM common header) for the
 * opcodes whose layout is pinned by 802.1ag / Y.1731. The First TLV Offset
 * must equal this value. Other opcodes only require an in-bounds offset plus
 * a structurally valid TLV chain.
 */
const CFM_FIXED_BODY_LEN: Readonly<Record<number, number>> = {
  1: 70, // CCM: Seq(4) + MEP ID(2) + MAID(48) + Y.1731 counters(16)
  2: 4, // LBR: Transaction ID
  3: 4, // LBM: Transaction ID
  4: 6, // LTR: Transaction ID + TTL + Relay Action
  5: 17, // LTM: Transaction ID + TTL + Original MAC + Target MAC
  33: 0, // AIS: no fixed body
  35: 0, // LCK: no fixed body
  37: 4, // TST: Sequence Number
  45: 16, // 1DM: TxTimeStampf + reserved
  46: 32, // DMR: four timestamps + reserved
  47: 32, // DMM: TxTimeStampf + reserved
};

/** SCTP chunk types that may legitimately appear in a raw SCTP packet. */
const SCTP_CHUNK_TYPES: ReadonlySet<number> = new Set([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 64, 128, 192, 193,
]);

/**
 * IPv6 Next Header values a standalone SRH may carry (59 = No Next Header,
 * 143 = SRv6 Ethernet, 132 = SCTP, 47 = GRE, 50 = ESP, 51 = AH).
 */
const SRH_NEXT_HEADERS: ReadonlySet<number> = new Set([
  0x3b, 0x2b, 0x29, 0x3a, 0x04, 0x06, 0x11, 0x3c, 0x00, 0x8f, 0x84, 0x2f, 0x32, 0x33,
]);

function u8(b: Uint8Array, o: number): number {
  return b[o] ?? 0;
}

function u16(b: Uint8Array, o: number): number {
  return o >= 0 && o + 2 <= b.length ? (((b[o] ?? 0) & 0xff) << 8) | ((b[o + 1] ?? 0) & 0xff) : 0;
}

function u32(b: Uint8Array, o: number): number {
  return (
    o >= 0 && o + 4 <= b.length
      ? ((((b[o] ?? 0) & 0xff) << 24) | (((b[o + 1] ?? 0) & 0xff) << 16) | (((b[o + 2] ?? 0) & 0xff) << 8) | ((b[o + 3] ?? 0) & 0xff)) >>> 0
      : 0
  );
}

function toHexWord(v: number, digits = 4): string {
  return `0x${v.toString(16).padStart(digits, '0')}`;
}

function isValidRawIPv4At(b: Uint8Array, off: number): boolean {
  if (off < 0 || off + 20 > b.length) return false;
  const ver = u8(b, off) >> 4;
  const ihl = u8(b, off) & 0x0f;
  if (ver !== 4 || ihl < 5 || off + ihl * 4 > b.length) return false;
  const totalLen = u16(b, off + 2);
  return totalLen >= ihl * 4 && totalLen <= b.length - off + 4;
}

function isValidRawIPv6At(b: Uint8Array, off: number): boolean {
  if (off < 0 || off + 40 > b.length) return false;
  const ver = u8(b, off) >> 4;
  if (ver !== 6) return false;
  const payloadLen = u16(b, off + 4);
  return payloadLen + 40 <= b.length - off + 4;
}

/** Sum of 16-bit BE words over a byte range (odd length padded). */
function checksumRange(b: Uint8Array, from: number, to: number): number {
  let sum = 0;
  for (let i = from; i < to; i += 2) {
    const hi = (u8(b, i) & 0xff) << 8;
    const lo = i + 1 < to ? u8(b, i + 1) & 0xff : 0;
    sum += hi | lo;
  }
  while ((sum >>> 16) !== 0) {
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  return sum & 0xffff;
}

function asciiHead(b: Uint8Array): string {
  let out = '';
  for (let i = 0; i < Math.min(b.length, 64); i++) {
    const ch = u8(b, i);
    out += ch >= 0x20 && ch <= 0x7e ? String.fromCharCode(ch) : '.';
  }
  return out;
}

/**
 * True when bytes 0.. are a structurally valid raw IPv4/IPv6 packet that
 * would produce a raw-L3 detection candidate. Used to stop bare L4 probes
 * (and the raw RPR probe) from overriding an already-validated L3 packet.
 */
function hasValidatedRawIp(b: Uint8Array): boolean {
  if (b.length >= 20 && isValidRawIPv4At(b, 0)) {
    const ihl = u8(b, 0) & 0x0f;
    if (checksumRange(b, 0, ihl * 4) === 0xffff || VALID_IP_PROTOS.has(u8(b, 9))) return true;
  }
  if (b.length >= 40 && u8(b, 0) >> 4 === 6) {
    const payloadLen = u16(b, 4);
    if (payloadLen + 40 === b.length) return true;
    if (VALID_IPV6_NEXT_HEADERS.has(u8(b, 6)) && payloadLen + 40 <= b.length + 4) return true;
  }
  return false;
}

/**
 * True when the buffer is a structurally validated Ethernet II / 802.3 frame
 * (known EtherType with a validated inner IPv4/IPv6/ARP header, a known
 * non-IP EtherType, or a matching 802.3 length field). Weak "suspicious
 * EtherType" frames (0.85) deliberately do NOT count: a bare SCTP/TCP/UDP
 * probe may still win there when its own structure is genuinely valid.
 */
function hasValidatedEthernet(b: Uint8Array): boolean {
  if (b.length < 14) return false;
  let offset = 12;
  let etherType = u16(b, 12);
  let vlanCount = 0;
  while (VLAN_ETHERTYPES.has(etherType) && offset + 4 <= b.length && vlanCount < 8) {
    vlanCount++;
    offset += 4;
    etherType = u16(b, offset);
  }
  const inner = offset + 2;
  if (KNOWN_ETHERTYPES.has(etherType)) {
    if (etherType === 0x0800) return isValidRawIPv4At(b, inner);
    if (etherType === 0x86dd) return inner + 40 <= b.length && u8(b, inner) >> 4 === 6;
    if (etherType === 0x0806 || etherType === 0x8035) return inner + 8 <= b.length && u16(b, inner) === 1;
    return true;
  }
  if (etherType <= 1500 && etherType >= 32) return inner + etherType <= b.length + 4;
  return false;
}

/**
 * True when a validated L2/L3 frame is present; bare L4 heuristics must never
 * outrank it. A weak Ethernet guess (0.85) or the 0.4 fallback is not enough.
 */
function hasValidatedLowerLayer(b: Uint8Array): boolean {
  if (hasValidatedEthernet(b) || hasValidatedRawIp(b)) return true;
  // Raw ARP (htype 1, ptype IPv4, hlen 6, plen 4, opcode 1..4).
  if (b.length >= 28 && u16(b, 0) === 1 && u16(b, 2) === 0x0800 && b[4] === 6 && b[5] === 4) {
    const opcode = u16(b, 6);
    if (opcode >= 1 && opcode <= 4) return true;
  }
  return false;
}

class CandidateList {
  private items: (DetectionCandidate & { priority: number })[] = [];

  add(priority: number, protocol: string, confidence: number, reason: string): void {
    if (confidence <= 0) return;
    this.items.push({ protocol, confidence, reason, priority });
  }

  best(): DetectionResult {
    this.items.sort((a, b) =>
      b.confidence - a.confidence || a.priority - b.priority || a.protocol.localeCompare(b.protocol),
    );
    if (this.items.length === 0) {
      return { initialProtocol: 'raw', confidence: 0.1, reason: 'Unrecognized raw binary data', candidates: [] };
    }
    const top = this.items[0];
    if (!top) {
      return { initialProtocol: 'raw', confidence: 0.1, reason: 'Unrecognized raw binary data', candidates: [] };
    }
    return {
      initialProtocol: top.protocol,
      confidence: top.confidence,
      reason: top.reason,
      candidates: this.items.map(({ protocol, confidence, reason }) => ({ protocol, confidence, reason })),
    };
  }
}

// =====================================================================
// Priority 1 - strong L2 frames (validated)
// =====================================================================

function checkEthernet(b: Uint8Array, c: CandidateList): void {
  if (b.length < 14) return;
  let offset = 12;
  let etherType = u16(b, 12);
  let vlanCount = 0;
  while (VLAN_ETHERTYPES.has(etherType) && offset + 4 <= b.length) {
    vlanCount++;
    offset += 4;
    if (offset + 2 <= b.length) etherType = u16(b, offset);
    else break;
  }

  if (KNOWN_ETHERTYPES.has(etherType)) {
    let validated: boolean | null = true;
    let detail = '';
    const inner = offset + 2;
    if (etherType === 0x0800) {
      validated = isValidRawIPv4At(b, inner);
      detail = validated ? ' (inner IPv4 validated)' : ' (inner IPv4 header suspicious)';
    } else if (etherType === 0x86dd) {
      validated = inner + 40 <= b.length && u8(b, inner) >> 4 === 6;
      detail = validated ? ' (inner IPv6 validated)' : ' (inner IPv6 header suspicious)';
    } else if (etherType === 0x0806 || etherType === 0x8035) {
      validated = inner + 8 <= b.length && u16(b, inner) === 1; // ARP htype
      detail = validated ? ' (inner ARP validated)' : ' (inner ARP header suspicious)';
    }
    if (validated === false) {
      c.add(1, 'ethernet', 0.85, `Ethernet II with ${toHexWord(etherType)} but suspicious inner payload${detail}`);
    } else {
      const validatedInner = detail.length > 0;
      const confidence = validatedInner ? 0.99 : 0.98;
      const vlanNote = vlanCount > 0 ? ` with ${vlanCount} VLAN tag(s)` : '';
      c.add(1, 'ethernet', confidence, `Detected Ethernet II frame${vlanNote} (EtherType ${toHexWord(etherType)})${detail}`);
    }
    return;
  }

  if (etherType > 1500) return;

  // IEEE 802.3 length field, must match the buffer size (with FCS slack).
  const headerEnd = offset + 2;
  const lengthValid = headerEnd + etherType <= b.length + 4 && etherType >= 32;
  if (!lengthValid) return;

  if (b.length >= headerEnd + 2 && b[headerEnd] === 0xff && b[headerEnd + 1] === 0xff) {
    c.add(1, 'ethernet', 0.93, 'Detected IEEE 802.3 Novell NetWare Raw frame (0xFFFF)');
    return;
  }
  if (b.length >= headerEnd + 3 && b[headerEnd] === 0xaa && b[headerEnd + 1] === 0xaa && b[headerEnd + 2] === 0x03) {
    c.add(1, 'ethernet', 0.95, 'Detected IEEE 802.3 SNAP frame (AA AA 03)');
    return;
  }
  if (b.length >= headerEnd + 3) {
    const dsap = u8(b, headerEnd);
    const ssap = u8(b, headerEnd + 1);
    const control = u8(b, headerEnd + 2);
    if ((dsap & 0xfe) === (ssap & 0xfe) && (control === 0x03 || control === 0x00)) {
      const known = KNOWN_SAPS.has(dsap & 0xfe);
      c.add(
        1,
        'ethernet',
        known ? 0.94 : 0.78,
        `Detected IEEE 802.3 LLC frame (DSAP/SSAP ${toHexWord(dsap, 2)})`,
      );
    }
  }
}

function checkCiscoHdlcAndPpp(b: Uint8Array, c: CandidateList): void {
  if (b.length >= 4 && (b[0] === 0x0f || b[0] === 0x8f) && b[1] === 0x00) {
    const proto = u16(b, 2);
    if (KNOWN_ETHERTYPES.has(proto) || proto === 0x2000 || proto === 0x8035) {
      c.add(1, 'hdlc', 0.96, `Detected Cisco HDLC frame (Protocol ${toHexWord(proto)})`);
    }
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0x03) {
    const proto = u16(b, 2);
    if (KNOWN_PPP_PROTOS.has(proto)) {
      c.add(1, 'hdlc-ppp', 0.96, `Detected PPP-in-HDLC frame (Protocol ${toHexWord(proto)})`);
    }
  }
  if (b.length >= 4) {
    const proto = u16(b, 0);
    // Bare PPP is a weak heuristic (only the first two octets are checked), so
    // never let it hijack an Ethernet frame whose EtherType at bytes 12-13 is
    // a known value (e.g. a RARP frame whose dst MAC happens to start 0x8057).
    const etherTypeAt12 = b.length >= 14 ? u16(b, 12) : 0;
    const ethernetHint = KNOWN_ETHERTYPES.has(etherTypeAt12) || VLAN_ETHERTYPES.has(etherTypeAt12);
    if (KNOWN_PPP_PROTOS.has(proto) && proto !== 0x0021 && proto !== 0x0057 && !ethernetHint) {
      c.add(1, 'ppp', 0.92, `Detected bare PPP control frame (Protocol ${toHexWord(proto)})`);
    }
  }
}

function checkFrameRelay(b: Uint8Array, c: CandidateList): void {
  if (b.length < 4) return;
  if ((u8(b, 0) & 0x01) !== 0 || (u8(b, 1) & 0x01) !== 1) return;
  if (u8(b, 2) === 0x03 && FR_NLPIDS.has(u8(b, 3))) {
    const nlpid = u8(b, 3);
    // A Q.922 address + UI(0x03) + NLPID header followed by a validated IP
    // packet is a strong L2 signature: score it above the loose raw MPLS
    // heuristic (0.94), which reads the same 4 octets (18 41 03 cc) as a
    // label stack with S=1 and TTL=0xcc followed by an inner IPv4 header.
    const innerIpValid =
      (nlpid === 0xcc && isValidRawIPv4At(b, 4)) || (nlpid === 0x8e && isValidRawIPv6At(b, 4));
    c.add(
      1,
      'fr',
      innerIpValid ? 0.95 : 0.92,
      `Detected Frame Relay Q.922 frame (NLPID ${toHexWord(nlpid, 2)}${innerIpValid ? ', inner IP validated' : ''})`,
    );
  } else if (u16(b, 2) === 0x0800 || u16(b, 2) === 0x86dd) {
    // Cisco encapsulation; ARP/GRE collisions are outranked by higher scores.
    c.add(1, 'fr', 0.88, 'Detected Frame Relay Cisco encapsulation');
  }
}

// =====================================================================
// Priority 2 - validated raw L3 (plus structural RPR data frames, scored
// here so a real raw IPv4/IPv6 packet always wins a confidence tie)
// =====================================================================

/**
 * Raw RPR (IEEE 802.17) data frame: TTL(1) + Base Control(1, FT=3) +
 * DMAC(6) + SMAC(6) + TTL Base(1) + Extended Control(1) + HEC(2) +
 * Protocol Type(2) + service data unit. Only data frames with a validated
 * inner payload are accepted. This keeps the probe clear of the weak
 * CFM/fallback heuristics that used to hijack raw RPR frames (e.g. the raw
 * sample 20 01 ... used to be read as a CFM CCM header with opcode 1).
 */
function checkRawRpr(b: Uint8Array, c: CandidateList): void {
  if (b.length < 22) return;
  if (hasValidatedRawIp(b)) return; // never steal a genuine raw IPv4/IPv6 packet
  const frameType = (u8(b, 1) >> 4) & 0x03;
  if (frameType !== 3) return; // data frames only (0=Idle, 1=Control, 2=Fairness)
  if (u8(b, 0) === 0) return; // TTL 0 means the frame is already expired
  const proto = u16(b, 18);
  const inner = 20;
  if (proto === 0x0800) {
    if (!isValidRawIPv4At(b, inner)) return;
    c.add(2, 'rpr', 0.94, 'Detected Raw RPR data frame (Base Control FT=3, Protocol Type 0x0800, inner IPv4 validated)');
  } else if (proto === 0x86dd) {
    if (!(inner + 40 <= b.length && u8(b, inner) >> 4 === 6)) return;
    c.add(2, 'rpr', 0.94, 'Detected Raw RPR data frame (Base Control FT=3, Protocol Type 0x86dd, inner IPv6 validated)');
  } else if (proto === 0x0806 || proto === 0x8035) {
    if (!(inner + 8 <= b.length && u16(b, inner) === 1)) return;
    c.add(2, 'rpr', 0.93, 'Detected Raw RPR data frame (Base Control FT=3, inner ARP validated)');
  }
}

function checkRawIPv4(b: Uint8Array, c: CandidateList): void {
  if (b.length < 20) return;
  const ihl = u8(b, 0) & 0x0f;
  if (u8(b, 0) >> 4 !== 4 || ihl < 5 || ihl > 15 || b.length < ihl * 4) return;
  const totalLen = u16(b, 2);
  if (totalLen < ihl * 4 || totalLen > b.length + 4) return;
  const proto = u8(b, 9);
  const checksumOk = checksumRange(b, 0, ihl * 4) === 0xffff;
  const protoOk = VALID_IP_PROTOS.has(proto);
  if (!checksumOk && !protoOk) return;
  const confidence = checksumOk ? 0.97 : 0.94;
  c.add(2, 'ipv4', confidence, `Detected Raw IPv4 packet (Protocol ${proto}${checksumOk ? ', header checksum valid' : ''})`);
}

function checkRawIPv6(b: Uint8Array, c: CandidateList): void {
  if (b.length < 40 || u8(b, 0) >> 4 !== 6) return;
  const payloadLen = u16(b, 4);
  const nextHeader = u8(b, 6);
  if (payloadLen + 40 === b.length) {
    c.add(2, 'ipv6', 0.97, `Detected Raw IPv6 packet (NextHeader ${nextHeader}, exact length match)`);
  } else if (VALID_IPV6_NEXT_HEADERS.has(nextHeader) && payloadLen + 40 <= b.length + 4) {
    c.add(2, 'ipv6', 0.93, `Detected Raw IPv6 packet (NextHeader ${nextHeader})`);
  }
}

function checkRawArp(b: Uint8Array, c: CandidateList): void {
  if (b.length < 28) return;
  const htype = u16(b, 0);
  const ptype = u16(b, 2);
  const opcode = u16(b, 6);
  if (htype !== 1 || ptype !== 0x0800 || b[4] !== 6 || b[5] !== 4) return;
  if (opcode < 1 || opcode > 4) return;
  c.add(2, 'arp', 0.95, `Detected Raw ARP packet (Opcode ${opcode})`);
}

function checkRawGre(b: Uint8Array, c: CandidateList): void {
  if (b.length < 4) return;
  const flagsAndVer = u16(b, 0);
  const version = flagsAndVer & 0x07;
  const proto = u16(b, 2);
  if (version !== 0 && version !== 1) return;
  if (version === 1 && proto !== 0x880b) return; // PPTP GRE v1 only carries PPP (0x880b)
  if ((flagsAndVer & 0x0ff8) !== 0) return; // reserved / recursion / s-bit must be 0
  if (!GRE_PROTOS.has(proto)) return;
  const flagBits = (flagsAndVer >> 12) & 0x0f; // C R K S
  const headerLen = 4 + (version === 1 ? 4 : 0) + ((flagBits & 0x0c) !== 0 ? 4 : 0) + ((flagBits & 0x02) !== 0 ? 4 : 0) + ((flagBits & 0x01) !== 0 ? 4 : 0);
  if (b.length < headerLen) return;
  c.add(2, 'gre', 0.93, `Detected Raw GRE packet (Proto ${toHexWord(proto)}, Flags ${toHexWord(flagsAndVer)})`);
}

function checkRawMpls(b: Uint8Array, c: CandidateList): void {
  if (b.length < 8) return;
  let offset = 0;
  let labelCount = 0;
  while (offset + 4 <= b.length && labelCount < 8) {
    const ttl = u8(b, offset + 3);
    if (ttl === 0) return;
    labelCount++;
    if ((u8(b, offset + 2) & 0x01) === 1) {
      const inner = offset + 4;
      const restLen = b.length - inner;
      // The inner header must account for the remaining bytes: either the
      // declared IP length is exact, or (when the header checksum closes) it
      // fits without swallowing a large unrelated tail. Without this, any
      // 4-octet prefix that happens to set S=1 + a non-zero TTL + a valid-
      // looking IP header was accepted (e.g. NetStream exports).
      if (isValidRawIPv4At(b, inner)) {
        const ihl = u8(b, inner) & 0x0f;
        const totalLen = u16(b, inner + 2);
        const lenExact = totalLen === restLen;
        const checksumOk = ihl >= 5 && checksumRange(b, inner, inner + ihl * 4) === 0xffff;
        if (lenExact || (checksumOk && totalLen <= restLen)) {
          c.add(2, 'mpls', 0.94, `Detected Raw MPLS label stack (${labelCount} label(s), inner IPv4 validated)`);
        }
      } else if (isValidRawIPv6At(b, inner)) {
        const ipv6Total = u16(b, inner + 4) + 40;
        if (ipv6Total === restLen || (ipv6Total < restLen && restLen - ipv6Total <= 4)) {
          c.add(2, 'mpls', 0.94, `Detected Raw MPLS label stack (${labelCount} label(s), inner IPv6 validated)`);
        }
      }
      return;
    }
    offset += 4;
  }
}

function checkRawIsis(b: Uint8Array, c: CandidateList): void {
  if (b.length < 8 || u8(b, 0) !== 0x83) return;
  const lengthIndicator = u8(b, 1);
  const pduType = u8(b, 4);
  if (lengthIndicator < 8 || lengthIndicator > 33) return;
  if (u8(b, 2) !== 1 || u8(b, 5) !== 1) return; // version / version2
  if (!ISIS_PDU_TYPES.has(pduType)) return;
  c.add(2, 'isis', 0.92, `Detected Raw IS-IS PDU (Type ${pduType})`);
}

/**
 * Standalone SRv6 Segment Routing Header (RFC 8754): Next Header at byte 0,
 * Hdr Ext Len at byte 1 (8-octet units, excluding the first 8 octets),
 * Routing Type = 4 at byte 2, Segments Left <= Last Entry, and Last Entry + 1
 * segments fitting in the declared SRH length. The raw sample starts with
 * 3B 04 04 (Next Header 59 / Hdr Ext Len 4 / Routing Type 4).
 */
function checkRawSrv6Srh(b: Uint8Array, c: CandidateList): void {
  if (b.length < 24) return;
  if (!SRH_NEXT_HEADERS.has(u8(b, 0))) return;
  const hdrExtLen = u8(b, 1);
  if (u8(b, 2) !== 4) return; // Routing Type 4 = Segment Routing Header
  const segmentsLeft = u8(b, 3);
  const lastEntry = u8(b, 4);
  if (hdrExtLen < 2) return;
  const totalLen = (hdrExtLen + 1) * 8;
  if (totalLen > b.length) return;
  if (segmentsLeft > lastEntry) return;
  if (lastEntry + 1 > (totalLen - 8) / 16) return;
  c.add(2, 'srv6', 0.95, `Detected Raw SRv6 SRH (Routing Type 4, ${lastEntry + 1} segment(s), ${totalLen} bytes)`);
}

/**
 * Bare RFC 8296 BIER header: Nibble 0101 at byte 4, Version 0, BSL 1..3
 * (64/128/256-bit BitString), a valid Next Protocol (1..6), zero reserved
 * bits and a BitString that fits. A non-empty payload must validate as the
 * announced IPv4/IPv6 payload; the raw 20-byte sample is the fixed header +
 * 64-bit BitString only.
 */
function checkRawBier(b: Uint8Array, c: CandidateList): void {
  if (b.length < 20) return;
  // Nibble 0101 (RFC 8296) or 0000 (Huawei BIERv6 documentation layout).
  const nibble = u8(b, 4) >> 4;
  if (nibble !== 5 && nibble !== 0) return;
  if ((u8(b, 4) & 0x0f) !== 0) return; // Version must be 0
  const bsl = (u8(b, 5) >> 4) & 0x0f;
  if (bsl < 1 || bsl > 3) return; // 64 / 128 / 256-bit BitString
  const bitStringLen = 4 << bsl;
  const headerLen = 12 + bitStringLen;
  if (b.length < headerLen) return;
  const word3 = u32(b, 8);
  if (((word3 >>> 28) & 0x03) !== 0) return; // reserved bits must be zero
  const proto = (word3 >>> 16) & 0x3f;
  if (proto < 1 || proto > 6) return;
  const payloadLen = b.length - headerLen;
  let payloadOk = payloadLen === 0;
  if (!payloadOk) {
    if (proto === 4) payloadOk = isValidRawIPv4At(b, headerLen);
    else if (proto === 6) payloadOk = headerLen + 40 <= b.length && u8(b, headerLen) >> 4 === 6;
  }
  if (!payloadOk) return;
  c.add(2, 'bierv6', 0.92, `Detected Raw BIER header (RFC 8296, BSL ${bitStringLen * 8}-bit, Next Protocol ${proto}, BFIR-ID ${word3 & 0xffff})`);
}

/**
 * Bare SPFC (Subscriber Priority-based Flow Control) message: ICMPv6-style
 * header with Type 170 (0xAA), Code 0 and the fixed 32-byte layout (Flag,
 * Priority, Reserved, 8 Pausetimes, Subscriber/Slice ID, Delaysum).
 */
function checkRawSpfc(b: Uint8Array, c: CandidateList): void {
  if (b.length < 32) return;
  if (u8(b, 0) !== 170 || u8(b, 1) !== 0) return;
  // Flag 0 = Slice ID format (the only defined value); Reserved must be zero.
  // These fixed fields keep short random buffers that merely start AA 00 ...
  // (e.g. an SCTP packet with source port 0xAA00) from being read as SPFC.
  if (u8(b, 4) !== 0 || u16(b, 6) !== 0) return;
  c.add(2, 'spfc', 0.94, `Detected Raw SPFC flow-control message (Type 170, Priority ${toHexWord(u8(b, 5), 2)})`);
}

/**
 * Raw IFIT telemetry packet per cd_feature_ifit_message:
 *  - MPLS mode: FII indication label 12 (S=1, TTL > 0), FIH at offset 4; when
 *    FIH.NextHeader is 0x09 (Data Plane Extension) a FIEH at offset 8 carries
 *    Len (4-bit, 4-byte units counted from the FIEH) and the inner IPv4/IPv6
 *    payload starts at 8 + Len*4; without the extension it starts at 8.
 *  - Direct mode: an FIH at offset 0 with NextHeader=0x09, SR=1, at least one
 *    of L/D set, FIEH Rsv=0 and Len 1..15, followed by inner IPv4/IPv6 at
 *    4 + Len*4.
 * Without this probe a raw IFIT header (00 00 c1 40 ...) is misread as an
 * ICMPv4 Echo Reply by the 00 00 ... heuristics.
 */
function checkRawIfit(b: Uint8Array, c: CandidateList): void {
  if (b.length < 12) return;
  const word0 = u32(b, 0);
  const isMplsFii = (word0 >>> 12) === 12 && (u8(b, 2) & 0x01) === 1 && u8(b, 3) !== 0;
  if (isMplsFii) {
    if (isValidRawIPv4At(b, 4) || isValidRawIPv6At(b, 4)) return; // plain MPLS label 12, not IFIT
    let innerOff = 8;
    let extNote = '';
    if (u8(b, 7) === 0x09) {
      // FIEH at offset 8: FlowIDExt(20) | E | P | F | R | Len(4) | Rsv(4).
      const lenField = (u32(b, 8) >>> 4) & 0x0f;
      const extWords = Math.max(1, lenField);
      innerOff = 8 + extWords * 4;
      extNote = ` + FIEH (Len ${lenField})`;
    }
    if (innerOff >= b.length) return;
    if (isValidRawIPv4At(b, innerOff)) {
      c.add(2, 'ifit', 0.94, `Detected Raw MPLS IFIT telemetry packet (FII label 12, FIH${extNote}, inner IPv4 validated)`);
    } else if (isValidRawIPv6At(b, innerOff)) {
      c.add(2, 'ifit', 0.94, `Detected Raw MPLS IFIT telemetry packet (FII label 12, FIH${extNote}, inner IPv6 validated)`);
    }
    return;
  }
  // Direct FIH (no MPLS FII): only a structurally strong FIH + FIEH match is
  // accepted, so ordinary buffers that merely start with 4 bytes are ignored.
  if ((word0 >>> 12) === 12) return;
  if (isValidRawIPv4At(b, 0) || isValidRawIPv6At(b, 0)) return;
  if ((word0 & 0xff) !== 0x09) return; // NextHeader = Data Plane Extension
  if (((word0 >>> 8) & 0x01) !== 1) return; // SR = 1
  if ((word0 & 0x0c00) === 0) return; // at least one of L / D set
  const fiehWord = u32(b, 4);
  if ((fiehWord & 0x0f) !== 0) return; // FIEH Rsv nibble must be zero
  const dirLen = (fiehWord >>> 4) & 0x0f;
  if (dirLen === 0) return;
  const dirInner = 4 + dirLen * 4;
  if (dirInner >= b.length) return;
  if (isValidRawIPv4At(b, dirInner)) {
    c.add(2, 'ifit', 0.92, `Detected Raw Direct IFIT header (FIH + FIEH, Len ${dirLen}, inner IPv4 validated)`);
  } else if (isValidRawIPv6At(b, dirInner)) {
    c.add(2, 'ifit', 0.92, `Detected Raw Direct IFIT header (FIH + FIEH, Len ${dirLen}, inner IPv6 validated)`);
  }
}

// =====================================================================
// Priority 3 - bare Application / Routing / Control protocols
// =====================================================================

/**
 * RFC 6242 1.1 chunked NETCONF framing: when the buffer starts with a chunk
 * header (`\n#<n>\n`), concatenate the chunk payloads by their declared byte
 * counts (so a literal `\n#<n>\n` inside XML data is never read as a header)
 * and return the leading bytes for signature matching. Returns null for
 * malformed framing or non-chunked buffers. A truncated final chunk (e.g. a
 * TCP segment cut the message) is accepted for detection purposes.
 */
function chunkedNetconfPayloadPrefix(b: Uint8Array, maxBytes = 256): Uint8Array | null {
  if (b.length < 4 || u8(b, 0) !== 0x0a || u8(b, 1) !== 0x23) return null;
  const out: number[] = [];
  let pos = 2; // right after the leading LF '#'
  let chunks = 0;
  let guard = 0;
  while (guard++ < 128) {
    if (pos >= b.length) break;
    if (u8(b, pos) === 0x23) {
      // End-of-chunks marker: the remaining '#' of LF '#' '#' LF.
      return chunks > 0 && out.length > 0 ? Uint8Array.from(out) : null;
    }
    // Chunk size digits followed by LF.
    const digitsStart = pos;
    let size = 0;
    while (pos < b.length && u8(b, pos) >= 0x30 && u8(b, pos) <= 0x39) {
      if (size <= b.length) size = size * 10 + (u8(b, pos) - 0x30);
      pos++;
    }
    if (pos === digitsStart) return null;
    if (pos >= b.length || u8(b, pos) !== 0x0a) return null;
    pos++; // skip the LF after the digits
    chunks++;
    const take = Math.max(0, Math.min(size, b.length - pos, maxBytes - out.length));
    for (let i = 0; i < take; i++) out.push(u8(b, pos + i));
    if (take < size) break; // truncated last chunk: accept what is present
    pos += size;
    if (pos >= b.length) break;
    // The next chunk header / end marker starts with LF '#' (optional CR).
    if (u8(b, pos) === 0x0d) pos++;
    if (pos + 1 >= b.length || u8(b, pos) !== 0x0a || u8(b, pos + 1) !== 0x23) return null;
    pos += 2; // skip LF '#'
  }
  return chunks > 0 && out.length > 0 ? Uint8Array.from(out) : null;
}

/**
 * True when the concatenated chunk payload starts with an XML / NETCONF
 * signature after optional leading whitespace. Plain prose containing '<rpc'
 * or '<hello' mid-sentence is never matched.
 */
function looksLikeNetconfChunkPayload(payload: Uint8Array): boolean {
  let i = 0;
  while (i < payload.length && (payload[i] === 0x20 || payload[i] === 0x09 || payload[i] === 0x0a || payload[i] === 0x0d)) i++;
  let head = '';
  for (let j = i; j < Math.min(payload.length, i + 48); j++) head += String.fromCharCode(u8(payload, j));
  return (
    head.startsWith('<?xml') ||
    head.startsWith('<rpc') ||
    head.startsWith('<hello') ||
    head.startsWith('<notification')
  );
}

/**
 * Bare IP FPM report PDU (cd_feature_ipfpm_message): Version 1 / Reserved 0
 * (0x10), PDU Type 0x06, PDU Length (including the 12-byte header) equal to
 * the buffer length, and a structurally valid body of 16-bit Type/Length TLVs:
 * >= 1 Instance TLV (0x10: 13-byte fixed header + Loss 0x01 / Delay 0x02 /
 * Error 0x03 sub-TLVs tiling the body) and an optional trailing Auth TLV.
 */
function checkRawIpfpm(b: Uint8Array, c: CandidateList): void {
  if (b.length < 12 + 4 + 13) return;
  if (u8(b, 0) !== 0x10 || u8(b, 1) !== 0x06) return;
  const pduLen = u16(b, 2);
  if (pduLen !== b.length) return;
  let pos = 12;
  let instances = 0;
  let auth = 0;
  while (pos < b.length) {
    if (pos + 4 > b.length) return;
    const tlvType = u16(b, pos);
    const tlvLen = u16(b, pos + 2);
    const end = pos + 4 + tlvLen;
    if (end > b.length) return;
    if (tlvType === 0x10) {
      if (tlvLen < 13) return;
      instances++;
      let q = pos + 4 + 13;
      let errorSeen = 0;
      while (q < end) {
        if (q + 4 > end) return;
        const subType = u16(b, q);
        const subLen = u16(b, q + 2);
        const subEnd = q + 4 + subLen;
        if (subEnd > end) return;
        if (subType === 0x01) {
          if (subLen !== 20) return;
        } else if (subType === 0x02) {
          if (subLen !== 20) return;
        } else if (subType === 0x03) {
          if (subLen !== 4 || ++errorSeen > 1) return;
        } else {
          return;
        }
        q = subEnd;
      }
      if (q !== end) return;
    } else {
      // Optional Auth TLV: at most one, trailing, at least the 16-bit Key Id.
      if (instances === 0 || auth > 0 || tlvLen < 2) return;
      auth++;
    }
    pos = end;
  }
  if (instances === 0 || pos !== b.length) return;
  c.add(3, 'ipfpm', 0.95, `Detected Raw IP FPM report PDU (Version 1, PDU Type 0x06, ${instances} Instance TLV(s), PDU Length ${pduLen})`);
}

function checkTextProtocols(b: Uint8Array, c: CandidateList): void {
  if (b.length < 8) return;
  const chunked = chunkedNetconfPayloadPrefix(b);
  if (chunked !== null && looksLikeNetconfChunkPayload(chunked)) {
    c.add(3, 'netconf', 0.95, 'Detected RFC 6242 chunked NETCONF / XML signature');
  }
  const head = asciiHead(b);
  const httpMethods = ['GET ', 'POST ', 'PUT ', 'DELETE ', 'HEAD ', 'OPTIONS ', 'PATCH ', 'TRACE ', 'CONNECT ', 'HTTP/1.', 'HTTP/2'];
  if (head.startsWith('PRI * HTTP/2.0')) {
    c.add(3, 'http', 0.97, 'Detected HTTP/2 connection preface (' + 'PRI * HTTP/2.0' + ')');
  }
  if (httpMethods.some((m) => head.startsWith(m))) {
    c.add(3, 'http', 0.96, 'Detected HTTP signature');
  }
  if (head.startsWith('<?xml') || head.startsWith('<rpc') || head.startsWith('<hello') || head.startsWith('<notification')) {
    c.add(3, 'netconf', 0.96, 'Detected NETCONF / XML signature');
  }
  if (/^<\d{1,3}>/.test(head)) {
    c.add(3, 'syslog', 0.92, 'Detected Syslog message signature (<PRI>)');
  }
}

function checkBgp(b: Uint8Array, c: CandidateList): void {
  if (b.length < 19) return;
  for (let i = 0; i < 16; i++) {
    if (b[i] !== 0xff) return;
  }
  const msgLen = u16(b, 16);
  const msgType = u8(b, 18);
  if (msgLen < 19 || msgLen > b.length || msgType < 1 || msgType > 6) return;
  c.add(3, 'bgp', 0.97, `Detected BGP-4 message (Type ${msgType}, Length ${msgLen})`);
}

function checkDhcpv4(b: Uint8Array, c: CandidateList): void {
  if (b.length < 240) return;
  if ((u8(b, 0) !== 1 && u8(b, 0) !== 2) || u8(b, 1) !== 1 || u8(b, 2) !== 6) return;
  if (u32(b, 236) === 0x63825363) {
    // magic cookie at the fixed offset
    c.add(3, 'dhcp', 0.97, `Detected DHCP/BOOTP packet (op ${u8(b, 0) === 1 ? 'REQUEST' : 'REPLY'}, magic cookie valid)`);
    return;
  }
  // Plain BOOTP (RFC 951) without the DHCP magic cookie: fixed 236-byte
  // header + 64-byte vendor area, which is empty in a classic BOOTP request.
  if (b.length >= 300 && u8(b, 3) <= 16) {
    let vendorEmpty = true;
    for (let i = 236; i < 300; i++) {
      if (u8(b, i) !== 0) {
        vendorEmpty = false;
        break;
      }
    }
    if (vendorEmpty) {
      c.add(3, 'dhcp', 0.93, `Detected BOOTP packet (op ${u8(b, 0) === 1 ? 'REQUEST' : 'REPLY'}, no magic cookie, empty vendor area)`);
    }
  }
}

function walkDhcpv6Options(b: Uint8Array, from: number): number {
  let off = from;
  let valid = false;
  while (off + 4 <= b.length) {
    const code = u16(b, off);
    const len = u16(b, off + 2);
    if (off + 4 + len > b.length) return -1;
    if (DHCPV6_OPTION_CODES.has(code)) valid = true;
    off += 4 + len;
  }
  return off === b.length && valid ? off : -1;
}

function checkDhcpv6(b: Uint8Array, c: CandidateList): void {
  if (b.length < 8) return;
  const msgType = u8(b, 0);
  if ((msgType >= 1 && msgType <= 11) || (msgType >= 14 && msgType <= 24)) {
    if (walkDhcpv6Options(b, 4) >= 0) {
      c.add(3, 'dhcpv6', 0.96, `Detected DHCPv6 message (Type ${msgType}, exact TLV alignment)`);
    }
  } else if ((msgType === 12 || msgType === 13) && b.length >= 34 && u8(b, 1) <= 32) {
    if (walkDhcpv6Options(b, 34) >= 0) {
      c.add(3, 'dhcpv6', 0.96, `Detected DHCPv6 relay message (Type ${msgType})`);
    }
  }
}

function checkSnmp(b: Uint8Array, c: CandidateList): void {
  if (b.length < 10 || u8(b, 0) !== 0x30) return;
  let off = 1;
  let seqLen = 0;
  const lenByte = u8(b, off++) & 0xff;
  if ((lenByte & 0x80) === 0) {
    seqLen = lenByte;
  } else {
    const numOctets = lenByte & 0x7f;
    if (numOctets === 0 || numOctets > 4 || off + numOctets > b.length) return;
    for (let i = 0; i < numOctets; i++) {
      seqLen = seqLen * 256 + (u8(b, off++) & 0xff);
    }
  }
  if (off + seqLen !== b.length) return; // strict SEQUENCE length match
  if (off + 3 > b.length) return;
  if (u8(b, off) !== 0x02 || u8(b, off + 1) !== 0x01) return;
  const version = u8(b, off + 2);
  if (version > 3) return;
  const nextTag = off + 3 < b.length ? u8(b, off + 3) : 0;
  if (nextTag !== 0x04 && nextTag !== 0x30) return;
  const versionName = version === 0 ? 'v1' : version === 1 ? 'v2c' : 'v3';
  c.add(3, 'snmp', 0.96, `Detected SNMP ${versionName} message (ASN.1 SEQUENCE length exact)`);
}

function checkOspf(b: Uint8Array, c: CandidateList): void {
  const ver = u8(b, 0);
  if (b.length >= 24 && ver === 2) {
    const type = u8(b, 1);
    const pktLen = u16(b, 2);
    const auType = u16(b, 14);
    if (type >= 1 && type <= 5 && auType <= 2) {
      if (pktLen === b.length) {
        c.add(3, 'ospf', 0.97, `Detected OSPFv2 packet (Type ${type}, exact length ${pktLen})`);
      } else if (pktLen >= 24 && pktLen < b.length) {
        c.add(3, 'ospf', 0.93, `Detected OSPFv2 packet (Type ${type}, length ${pktLen} padded to ${b.length})`);
      }
    }
  }
  if (b.length >= 16 && ver === 3) {
    const type = u8(b, 1);
    const pktLen = u16(b, 2);
    if (type >= 1 && type <= 5) {
      if (pktLen === b.length) {
        c.add(3, 'ospfv3', 0.97, `Detected OSPFv3 packet (Type ${type}, exact length ${pktLen})`);
      } else if (pktLen >= 16 && pktLen < b.length) {
        c.add(3, 'ospfv3', 0.93, `Detected OSPFv3 packet (Type ${type}, length ${pktLen} padded to ${b.length})`);
      }
    }
  }
}

function checkPtp(b: Uint8Array, c: CandidateList): void {
  if (b.length < 34) return;
  const msgType = u8(b, 0) & 0x0f;
  const version = u8(b, 1) & 0x0f;
  const ptpLen = u16(b, 2);
  if (version !== 2 || msgType > 13 || ptpLen !== b.length) return;
  c.add(3, 'ptp', 0.96, `Detected PTP 1588v2 message (MsgType ${msgType}, exact length ${ptpLen})`);
}

function checkDiameterAndRadius(b: Uint8Array, c: CandidateList): void {
  if (b.length >= 20 && u8(b, 0) === 0x01) {
    const diamLen = (((u8(b, 1) & 0xff) << 16) | ((u8(b, 2) & 0xff) << 8) | (u8(b, 3) & 0xff)) >>> 0;
    if (diamLen === b.length && (u8(b, 4) & 0x1f) === 0) {
      c.add(3, 'diameter', 0.97, `Detected Diameter packet (exact length ${diamLen})`);
    }
  }
  if (b.length >= 20 && RADIUS_CODES.has(u8(b, 0))) {
    const radLen = u16(b, 2);
    if (radLen === b.length) {
      c.add(3, 'radius', 0.96, `Detected RADIUS packet (Code ${u8(b, 0)}, exact length ${radLen})`);
    }
  }
}

function checkDns(b: Uint8Array, c: CandidateList): void {
  if (b.length < 12) return;
  const flags = u16(b, 2);
  const qr = flags >> 15;
  const opcode = (flags >> 11) & 0x0f;
  const rcode = flags & 0x0f;
  const qdCount = u16(b, 4);
  const anCount = u16(b, 6);
  const nsCount = u16(b, 8);
  if (opcode > 5 || rcode > 10) return;

  const qnameValid = (limit: number): boolean => {
    let off = 12;
    let labels = 0;
    while (off < b.length && u8(b, off) > 0 && u8(b, off) <= 63) {
      off += 1 + u8(b, off);
      labels++;
      if (labels > limit) return false;
    }
    return labels >= 1 && off < b.length && u8(b, off) === 0;
  };

  if (qr === 0 && qdCount >= 1 && qdCount <= 10 && anCount === 0 && b.length >= 17 && qnameValid(12)) {
    c.add(3, 'dns', 0.94, `Detected DNS query (QD ${qdCount}, QName valid)`);
  } else if (qr === 1 && (anCount >= 1 || nsCount >= 1) && anCount <= 50 && nsCount <= 50) {
    if (qdCount >= 1 && b.length >= 17 && qnameValid(12)) {
      c.add(3, 'dns', 0.94, `Detected DNS response (AN ${anCount}, QName valid)`);
    } else if (qdCount === 0 && b.length >= 16 && ((u8(b, 12) > 0 && u8(b, 12) <= 63) || (u8(b, 12) & 0xc0) === 0xc0)) {
      c.add(3, 'dns', 0.92, `Detected DNS response (AN ${anCount}, NS ${nsCount})`);
    }
  }
}

function checkBfd(b: Uint8Array, c: CandidateList): void {
  if (b.length < 24) return;
  if (u8(b, 0) >> 5 === 1 && u8(b, 3) === b.length && u8(b, 3) >= 24 && (u8(b, 1) >> 6) <= 3) {
    c.add(3, 'bfd', 0.95, `Detected BFD Control packet (Version 1, Length ${u8(b, 3)}, State ${u8(b, 1) >> 6})`);
  }
}

function checkStp(b: Uint8Array, c: CandidateList): void {
  if (b.length < 4) return;
  if (u16(b, 0) !== 0) return;
  if (u8(b, 2) !== 0 && u8(b, 2) !== 2 && u8(b, 2) !== 3) return;
  if (u8(b, 3) !== 0x00 && u8(b, 3) !== 0x02 && u8(b, 3) !== 0x80) return;
  if (b.length < 35 && u8(b, 3) !== 0x80) return;
  c.add(3, 'stp', 0.95, `Detected STP/RSTP/MSTP BPDU (Version ${u8(b, 2)}, Type ${toHexWord(u8(b, 3), 2)})`);
}

function checkVrrp(b: Uint8Array, c: CandidateList): void {
  if (b.length < 8) return;
  const verType = u8(b, 0);
  const vrid = u8(b, 1);
  const priority = u8(b, 2);
  if (vrid < 1) return;
  // Priority 0 is legal (a backup relinquishing master / stopping).
  if (verType === 0x21) {
    const countIp = u8(b, 3);
    // VRRPv2: 8-byte header + IPv4 address list + 8-byte authentication data.
    if (countIp >= 1 && b.length === 16 + countIp * 4) {
      c.add(3, 'vrrp', 0.96, `Detected VRRPv2 Advertisement (VRID ${vrid}, Priority ${priority}, ${countIp} VIP(s))`);
    }
  } else if (verType === 0x31) {
    const countIp = u8(b, 3);
    if (countIp < 1) return;
    // VRRPv3 has no per-version count byte at offset 4 (reserved); the
    // address list is countIp * 4 (IPv4) or countIp * 16 (IPv6).
    if (b.length === 8 + countIp * 4) {
      c.add(3, 'vrrp', 0.96, `Detected VRRPv3 Advertisement over IPv4 (VRID ${vrid}, Priority ${priority}, ${countIp} VIP(s))`);
    } else if (b.length === 8 + countIp * 16) {
      c.add(3, 'vrrp', 0.96, `Detected VRRPv3 Advertisement over IPv6 (VRID ${vrid}, Priority ${priority}, ${countIp} VIP(s))`);
    }
  }
}

function checkPim(b: Uint8Array, c: CandidateList): void {
  if (b.length < 4) return;
  if (u8(b, 0) >> 4 !== 2 || (u8(b, 0) & 0x0f) > 9 || u8(b, 1) !== 0) return;
  if (u16(b, 2) === 0) return; // checksum must be computed
  c.add(3, 'pim', 0.94, `Detected PIMv2 packet (Type ${u8(b, 0) & 0x0f})`);
}

function checkIgmp(b: Uint8Array, c: CandidateList): void {
  if (b.length < 8) return;
  const type = u8(b, 0);
  const groupMulticast = u8(b, 4) >= 224 && u8(b, 4) <= 239;
  if (type === 0x11 && (u8(b, 4) === 0 || groupMulticast)) {
    const isV1V2Len = b.length === 8;
    const isV3Len = b.length >= 12 && b.length === 12 + u16(b, 10) * 4;
    if (isV1V2Len || isV3Len) {
      c.add(3, 'igmp', 0.95, 'Detected IGMP Membership Query');
    }
  } else if (type === 0x12 && b.length === 8 && u8(b, 1) === 0 && groupMulticast) {
    c.add(3, 'igmp', 0.95, 'Detected IGMPv1 Membership Report');
  } else if ((type === 0x16 || type === 0x17) && b.length === 8 && groupMulticast) {
    c.add(3, 'igmp', 0.95, `Detected IGMPv2 message (${toHexWord(type, 2)})`);
  } else if (type === 0x22 && b.length >= 8 && u8(b, 1) === 0 && u8(b, 4) === 0 && u8(b, 5) === 0) {
    c.add(3, 'igmp', 0.96, 'Detected IGMPv3 Membership Report');
  }
}

function checkIcmp(b: Uint8Array, c: CandidateList): void {
  if (b.length >= 8) {
    const type = u8(b, 0);
    const code = u8(b, 1);
    const cksum = u16(b, 2);
    if (type === 8 && code === 0 && cksum !== 0) {
      c.add(3, 'icmp', 0.92, 'Detected ICMPv4 Echo Request');
    } else if (type === 0 && code === 0 && cksum !== 0 && (u8(b, 4) > 0 || u8(b, 5) > 0) && (u8(b, 6) > 0 || u8(b, 7) > 0)) {
      c.add(3, 'icmp', 0.92, 'Detected ICMPv4 Echo Reply');
    } else if ((type === 3 || type === 5 || type === 11) && code <= 15 && b.length >= 28 && (u8(b, 8) >> 4 === 4 || u8(b, 8) >> 4 === 6)) {
      c.add(3, 'icmp', 0.95, `Detected ICMPv4 error message (Type ${type}, Code ${code})`);
    }
  }
  if (b.length >= 8) {
    const type6 = u8(b, 0);
    if ((type6 === 128 || type6 === 129) && u8(b, 1) === 0 && u16(b, 2) !== 0) {
      c.add(3, 'icmpv6', 0.92, `Detected ICMPv6 Echo (Type ${type6})`);
    } else if (b.length >= 8 && ((type6 >= 130 && type6 <= 137) || type6 === 143) && u8(b, 1) === 0 && u16(b, 2) !== 0) {
      c.add(3, 'icmpv6', 0.95, `Detected ICMPv6 NDP/MLD message (Type ${type6})`);
    }
  }
}

function checkLacpAndLldp(b: Uint8Array, c: CandidateList): void {
  if (b.length >= 20 && (b[0] === 0x01 || b[0] === 0x02) && b[1] === 0x01 && (b.length === 20 || b.length === 124)) {
    c.add(3, 'lacp', 0.9, `Detected Slow Protocols PDU (Subtype ${b[0]}, Length ${b.length})`);
  }
  if (b.length >= 4) {
    // LLDP: first TLV must be Chassis (type 1); walk to the exact End TLV.
    const firstTlv = u16(b, 0);
    if (firstTlv >> 9 !== 1) return;
    let pos = 0;
    let tlvs = 0;
    while (pos + 2 <= b.length) {
      const tlv = u16(b, pos);
      const type = tlv >> 9;
      const len = tlv & 0x1ff;
      if (pos + 2 + len > b.length) return;
      if (type === 0) {
        if (len !== 0 || pos + 2 !== b.length || tlvs < 2) return;
        c.add(3, 'lldp', 0.94, `Detected LLDP frame (${tlvs} TLVs, exact End-of-LLDPDU)`);
        return;
      }
      pos += 2 + len;
      tlvs++;
    }
  }
}

/**
 * Walk a CFM TLV chain (Type 1B; End TLV = lone 0x00; otherwise Length 2B +
 * value). Every CFM PDU must terminate with an End TLV; trailing zero bytes
 * after it are Ethernet minimum-frame padding and are accepted.
 */
function validCfmTlvChain(b: Uint8Array, from: number): boolean {
  if (from > b.length) return false;
  let pos = from;
  while (pos < b.length) {
    const tlvType = u8(b, pos);
    if (tlvType === 0) {
      for (let i = pos + 1; i < b.length; i++) {
        if (u8(b, i) !== 0) return false;
      }
      return true;
    }
    if (pos + 3 > b.length) return false;
    const tlvLen = u16(b, pos + 1);
    if (pos + 3 + tlvLen > b.length) return false;
    pos += 3 + tlvLen;
  }
  return false;
}

function checkEthernetOam(b: Uint8Array, c: CandidateList): void {
  if (b.length >= 8) {
    const mdLevel = u8(b, 0) >> 5;
    const version = u8(b, 0) & 0x1f;
    const opcode = u8(b, 1);
    const firstTlvOffset = u8(b, 3);
    let cfmValid = false;
    if (version === 0 && CFM_OPCODES.has(opcode)) {
      const fixedBody = CFM_FIXED_BODY_LEN[opcode];
      if (fixedBody !== undefined) {
        cfmValid = firstTlvOffset === fixedBody && b.length >= 4 + fixedBody;
      } else {
        cfmValid = firstTlvOffset >= 4 && b.length >= 4 + firstTlvOffset;
      }
      if (cfmValid) cfmValid = validCfmTlvChain(b, 4 + firstTlvOffset);
    }
    if (cfmValid) {
      c.add(3, 'cfm', 0.93, `Detected CFM OAM PDU (MD Level ${mdLevel}, Opcode ${opcode})`);
    }
  }
  if (b.length >= 20 && u8(b, 0) === 0x03 && u8(b, 3) === 0x00) {
    c.add(3, 'efm', 0.88, 'Detected EFM 802.3ah OAM PDU (Info PDU)');
  }
  if (b.length >= 5) {
    const b0 = u8(b, 0);
    const mdLevel = b0 >> 5; // 0-7 are all legal MD levels
    const version = b0 & 0x1f;
    const opcode = u8(b, 1);
    const firstTlvOffset = u8(b, 3);
    if (mdLevel <= 7 && (version === 0 || version === 1) && opcode === 40) {
      // R-APS: 4-byte common header + fixed 32-byte R-APS information, then
      // a CFM TLV chain (optional TLVs followed by the 0x00 End TLV); trailing
      // zero padding after the End TLV is allowed.
      const bodyLen = firstTlvOffset === 0 ? 32 : firstTlvOffset;
      const endOffset = 4 + bodyLen;
      if (bodyLen >= 32 && b.length > endOffset && validCfmTlvChain(b, endOffset)) {
        c.add(3, 'erps', 0.95, `Detected ERPS R-APS PDU (G.8032, MD Level ${mdLevel}, Version ${version}, End TLV valid)`);
      }
    }
  }
}

function checkLdpAndMsdp(b: Uint8Array, c: CandidateList): void {
  if (b.length >= 10 && u16(b, 0) === 1) {
    const pduLen = u16(b, 2);
    if (pduLen >= 6 && pduLen + 4 === b.length) {
      c.add(3, 'ldp', 0.95, `Detected MPLS LDP PDU (exact length ${pduLen} + 4 header)`);
    }
  }
  if (b.length >= 20 && u8(b, 0) >= 1 && u8(b, 0) <= 4 && u8(b, 3) >= 1) {
    const msdpLen = u16(b, 1);
    if (msdpLen === b.length) {
      c.add(3, 'msdp', 0.94, `Detected MSDP packet (Type ${u8(b, 0)}, exact length ${msdpLen})`);
    }
  }
}

function checkNetflow(b: Uint8Array, c: CandidateList): void {
  if (b.length < 4) return;
  // NetStream / NetFlow v5/v8/v9 and IPFIX carry a one-byte NS_ID prefix
  // (0x00 or 0x80) followed by the one-byte Version field.
  const nsId = u8(b, 0);
  if (nsId !== 0x00 && nsId !== 0x80) return;
  const version = u8(b, 1);
  if (version === 5) {
    if (b.length < 24) return;
    const count = u16(b, 2);
    if (count >= 1 && b.length === 24 + count * 48) {
      c.add(3, 'netstream', 0.94, `Detected NetFlow/NetStream v5 export (header + ${count} record(s), exact length)`);
    }
  } else if (version === 8) {
    if (b.length < 28) return;
    const count = u16(b, 2);
    if (count >= 1 && count <= Math.max(1, Math.floor((b.length - 28) / 4))) {
      c.add(3, 'netstream', 0.88, `Detected NetStream v8 aggregation export (${count} record(s))`);
    }
  } else if (version === 9) {
    if (b.length < 20) return;
    const count = u16(b, 2);
    if (count >= 1 && (b.length === 20 || count <= (b.length - 20) / 4)) {
      c.add(3, 'netstream', 0.85, `Detected NetFlow/NetStream v9 export (${count} flow set(s))`);
    }
  } else if (version === 10) {
    if (b.length < 16) return;
    const msgLen = u16(b, 2);
    if (msgLen === b.length && b.length >= 16) {
      c.add(3, 'netstream', 0.94, `Detected IPFIX export (exact message length ${msgLen})`);
    }
  }
}

function checkSflowAndRsvp(b: Uint8Array, c: CandidateList): void {
  if (b.length >= 28 && u32(b, 0) === 5) {
    c.add(3, 'sflow', 0.96, 'Detected sFlow v5 datagram');
  }
  const rsvpMsgTypes: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 6, 7, 12, 13, 15, 20, 21, 25, 26, 66, 67]);
  if (b.length >= 8 && u8(b, 0) >> 4 === 1 && rsvpMsgTypes.has(u8(b, 1)) && u8(b, 5) === 0) {
    // RSVP common header: Vers/Flags(1) MsgType(1) Checksum(2) Send_TTL(1)
    // Reserved(1, must be 0) RSVP Length(2).
    const rsvpLen = u16(b, 6);
    if (rsvpLen === b.length) {
      c.add(3, 'rsvp', 0.95, `Detected RSVP-TE message (MsgType ${u8(b, 1)}, exact length ${rsvpLen})`);
    }
  }
}

function checkNtpAndRip(b: Uint8Array, c: CandidateList): void {
  if (b.length >= 48) {
    const vn = (u8(b, 0) >> 3) & 0x07;
    const mode = u8(b, 0) & 0x07;
    const stratum = u8(b, 1);
    if ((vn === 3 || vn === 4) && mode >= 1 && mode <= 5 && stratum <= 16) {
      const confidence = b.length === 48 ? 0.93 : 0.85;
      c.add(3, 'ntp', confidence, `Detected NTP packet (v${vn}, Mode ${mode})`);
    }
  }
  if (b.length >= 8) {
    const byte0 = u8(b, 0);
    const vn = (byte0 >> 3) & 0x07;
    const mode = byte0 & 0x07;
    if ((vn >= 1 && vn <= 4) && (mode === 6 || mode === 7)) {
      const minLen = mode === 6 ? 12 : 8;
      if (b.length >= minLen) {
        c.add(
          3,
          'ntp',
          mode === 6 ? 0.9 : 0.88,
          `Detected NTP ${mode === 6 ? 'control' : 'private'} message (v${vn}, Mode ${mode})`,
        );
      }
    }
  }
  if (b.length >= 24 && (u8(b, 0) === 1 || u8(b, 0) === 2) && u8(b, 2) === 0 && u8(b, 3) === 0) {
    if (u8(b, 1) === 1 && (b.length - 4) % 20 === 0 && !(u8(b, 4) === 0 && u8(b, 5) === 2)) {
      c.add(3, 'ripng', 0.9, `Detected RIPng packet (Command ${u8(b, 0)})`);
    } else if ((u8(b, 1) === 1 || u8(b, 1) === 2) && (b.length - 4) % 20 === 0) {
      c.add(3, 'rip', 0.93, `Detected RIPv${u8(b, 1)} packet (Command ${u8(b, 0)})`);
    }
  }
}

/**
 * End of a 1-byte bit-length-prefixed multicast address inside an EVPN
 * SMET / IGMP Synch NLRI body, or null when it is malformed/truncated.
 */
function evpnLenPrefixedAddressEnd(b: Uint8Array, pos: number, end: number): number | null {
  if (pos >= end) return null;
  const bitLen = u8(b, pos);
  if (bitLen > 128) return null;
  const byteLen = (bitLen + 7) >> 3;
  const next = pos + 1 + byteLen;
  return next <= end ? next : null;
}

/**
 * Structural length validation for EVPN Route Types 6 (SMET), 7 (IGMP Join
 * Synch) and 8 (IGMP Leave Synch), matching parsers/application/evpn.ts:
 * fixed RD(/ESI)/tag header, three length-prefixed addresses, then the
 * flags tail (plus Reserved + Max Response Time for Type 8).
 */
function validEvpnMcastRouteBody(b: Uint8Array, bodyStart: number, bodyLen: number, routeType: number): boolean {
  const end = bodyStart + bodyLen;
  if (end > b.length) return false;
  let pos = bodyStart;
  if (routeType === 6) {
    pos += 12; // RD (8) + Ethernet Tag ID (4)
  } else if (routeType === 7 || routeType === 8) {
    pos += 22; // RD (8) + ESI (10) + Ethernet Tag ID (4)
  } else {
    return false;
  }
  for (let i = 0; i < 3; i++) {
    const next = evpnLenPrefixedAddressEnd(b, pos, end);
    if (next === null) return false;
    pos = next;
  }
  // Types 6/7 end with Flags (1B); Type 8 adds Reserved (4B) + Max Resp (1B) before Flags.
  const tail = routeType === 8 ? 6 : 1;
  return pos + tail === end;
}

function checkEvpn(b: Uint8Array, c: CandidateList): void {
  if (b.length < 2) return;
  // Every EVPN Route Type uses a 1-byte NLRI length field (2 + routeLen).
  const validLengths: Record<number, readonly number[]> = {
    1: [25],
    2: [33, 36, 37, 40, 49, 52],
    3: [17, 29],
    4: [23, 35],
    5: [34, 58],
  };
  let pos = 0;
  let routes = 0;
  while (pos < b.length) {
    if (pos + 2 > b.length) return;
    const routeType = u8(b, pos);
    const nlriLen = u8(b, pos + 1);
    if (pos + 2 + nlriLen > b.length) return;
    if (routeType >= 6 && routeType <= 8) {
      // RFC 9251 SMET / IGMP Join Synch / Leave Synch: variable-length
      // length-prefixed multicast addresses, validated structurally below.
      if (!validEvpnMcastRouteBody(b, pos + 2, nlriLen, routeType)) return;
    } else {
      const expected = validLengths[routeType];
      if (!expected || !expected.includes(nlriLen)) return;
    }
    pos += 2 + nlriLen;
    routes++;
    if (routes > 64) return;
  }
  if (pos === b.length && routes > 0) {
    // Exact tiling + structural body validation; slightly outranks the loose
    // DNS heuristic that can collide with EVPN RD/ESI bytes.
    c.add(3, 'evpn', 0.95, `Detected EVPN NLRI (${routes} route(s), exact length)`);
  }
}

function checkPppoeAndL2tp(b: Uint8Array, c: CandidateList): void {
  if (b.length >= 6 && u8(b, 0) === 0x11 && (u8(b, 1) === 0x07 || u8(b, 1) === 0x09 || u8(b, 1) === 0x19 || u8(b, 1) === 0x65 || u8(b, 1) === 0xa7)) {
    const pppoeLen = u16(b, 4);
    if (pppoeLen + 6 <= b.length) {
      c.add(3, 'pppoe', 0.96, `Detected PPPoE Discovery frame (Code ${toHexWord(u8(b, 1), 2)})`);
    }
  } else if (b.length >= 6 && u8(b, 0) === 0x11 && u8(b, 1) === 0x00) {
    const pppoeLen = u16(b, 4);
    if (pppoeLen + 6 === b.length) {
      c.add(3, 'pppoe', 0.94, `Detected PPPoE Session frame (exact length ${b.length})`);
    }
  }
  if (b.length >= 8 && (u8(b, 0) & 0x80) !== 0 && (u8(b, 1) & 0xf0) === 0 && (u8(b, 1) & 0x0f) >= 2 && (u8(b, 1) & 0x0f) <= 3) {
    const l2tpLen = u16(b, 2);
    if (l2tpLen === b.length) {
      // Exact length + control/flags validation outranks the loose PTP
      // 1588v2 length heuristic that shares the Flags/Length byte layout.
      c.add(3, 'l2tp', 0.97, `Detected L2TP control message (Ver ${u8(b, 1) & 0x0f}, exact length ${l2tpLen})`);
    }
  }
}

function checkAtm(b: Uint8Array, c: CandidateList): void {
  // A valid raw IPv4/IPv6/Ethernet/TCP/UDP frame is never an ATM cell:
  // all of those checks outrank this low-confidence last resort.
  if (b.length !== 53) return;
  if (isValidRawIPv4At(b, 0) || isValidRawIPv6At(b, 0)) return;
  if (b.length >= 14 && KNOWN_ETHERTYPES.has(u16(b, 12))) return;
  c.add(3, 'atm', 0.8, 'Detected 53-byte ATM UNI cell (no other protocol matched)');
}

// =====================================================================
// Priority 4 - bare L4
// =====================================================================

function checkRawTcp(b: Uint8Array, c: CandidateList): void {
  if (b.length < 20) return;
  const dataOffset = u8(b, 12) >> 4;
  // Byte 12: Data Offset (4 bits), Reserved (3 bits) and NS (1 bit, RFC 3540).
  const reserved = u8(b, 12) & 0x0e;
  const flags = u8(b, 13);
  const srcPort = u16(b, 0);
  const dstPort = u16(b, 2);
  if (dataOffset < 5 || dataOffset > 15 || dataOffset * 4 > b.length) return;
  if (reserved !== 0) return;
  // ECE (0x40) / CWR (0x80) are valid ECN flag combinations on any base control set.
  if (!VALID_TCP_FLAGS.has(flags & 0x3f)) return;
  if (srcPort === 0 && dstPort === 0) return;
  // Bytes 12-13 of a bare TCP segment are Data Offset/Reserved/Flags. When
  // they read as a known EtherType (e.g. 0x8035 = dataOffset 8 + flags
  // 0x35, 0x0806 = dataOffset 8 + flags 0x06) the buffer is an Ethernet
  // frame whose inner payload failed validation, not a TCP segment.
  if (KNOWN_ETHERTYPES.has(u16(b, 12)) || VLAN_ETHERTYPES.has(u16(b, 12))) return;
  // A bare UDP datagram with a self-consistent length field is stronger
  // evidence than this loose bare-TCP heuristic and must never be preempted.
  if (u16(b, 4) >= 8 && u16(b, 4) === b.length) return;
  c.add(4, 'tcp', 0.94, `Detected Raw TCP segment (${srcPort} -> ${dstPort}, Flags ${toHexWord(flags, 2)})`);
}

/** Per-chunk-type length rules for SCTP (RFC 4960 / RFC 8260). */
function sctpChunkLengthOk(b: Uint8Array, off: number, type: number, len: number): boolean {
  switch (type) {
    case 0: // DATA: 12-byte fixed body
      return len >= 16;
    case 1: // INIT
    case 2: // INIT_ACK: 16-byte fixed body
      return len >= 20;
    case 3: { // SACK: 12-byte fixed body + 4 bytes per gap block / duplicate TSN
      if (len < 16 || off + 16 > b.length) return false;
      const gapBlocks = u16(b, off + 12);
      const dupTsns = u16(b, off + 14);
      return len === 16 + 4 * (gapBlocks + dupTsns);
    }
    case 4: // HEARTBEAT
    case 5: // HEARTBEAT_ACK: at least one heartbeat-info TLV (4-byte header)
      return len >= 8;
    case 6: // ABORT
    case 9: // ERROR
      return len >= 4;
    case 7: // SHUTDOWN: cumulative TSN ack
      return len === 8;
    case 8: // SHUTDOWN_ACK
    case 11: // COOKIE_ACK
    case 14: // SHUTDOWN_COMPLETE
      return len === 4;
    case 12: // ECNE: Lowest TSN (4-byte fixed body)
    case 13: // CWR: Lowest TSN (4-byte fixed body)
      return len === 8;
    case 10: // COOKIE_ECHO
      return len >= 4;
    case 15: // AUTH: shared key id + HMAC id + HMAC
      return len >= 8;
    case 64: // IDATA (RFC 8260)
      return len >= 16;
    case 128: // ASCONF_ACK
    case 192: // FORWARD_TSN
    case 193: // ASCONF
      return len >= 8;
    default:
      return false;
  }
}

/**
 * Bare SCTP packet: 12-byte common header followed by a chain of chunks that
 * tiles the buffer exactly. Every chunk must have a known type, a type-valid
 * length and 4-byte padding; the chain must end exactly on the buffer end.
 * This rejects Ethernet frames whose EtherType at offset 12 merely looks like
 * a chunk header (e.g. 08 00 00 44 ... for 0x0800 + an IPv4 header).
 */
function checkRawSctp(b: Uint8Array, c: CandidateList): void {
  if (b.length < 16) return;
  const srcPort = u16(b, 0);
  const dstPort = u16(b, 2);
  if (srcPort === 0 || dstPort === 0) return;
  let off = 12;
  let chunks = 0;
  let firstChunkType = -1;
  while (off < b.length) {
    if (off + 4 > b.length) return;
    const chunkType = u8(b, off);
    const chunkLen = u16(b, off + 2);
    if (!SCTP_CHUNK_TYPES.has(chunkType)) return;
    if (chunkLen < 4 || off + chunkLen > b.length) return;
    if (!sctpChunkLengthOk(b, off, chunkType, chunkLen)) return;
    if (firstChunkType < 0) firstChunkType = chunkType;
    chunks++;
    if (chunks > 64) return;
    // The last chunk may omit trailing padding; otherwise advance to the next
    // 4-byte aligned chunk boundary.
    if (off + chunkLen === b.length) {
      off = b.length;
      break;
    }
    const next = off + ((chunkLen + 3) & ~3);
    if (next > b.length) return;
    off = next;
  }
  if (chunks === 0 || off !== b.length) return;
  c.add(4, 'sctp', 0.93, `Detected Raw SCTP packet (${srcPort} -> ${dstPort}, ${chunks} chunk(s), first ChunkType ${firstChunkType})`);
}

function checkRawUdp(b: Uint8Array, c: CandidateList): void {
  if (b.length < 8) return;
  const udpLen = u16(b, 4);
  if (udpLen < 8 || udpLen !== b.length) return;
  if (u16(b, 0) === 0 && u16(b, 2) === 0) return;
  // Payload bytes 12-13 matching a known EtherType mark an Ethernet frame
  // with an unvalidated inner payload rather than a bare UDP datagram.
  if (b.length >= 14 && (KNOWN_ETHERTYPES.has(u16(b, 12)) || VLAN_ETHERTYPES.has(u16(b, 12)))) return;
  c.add(4, 'udp', 0.9, `Detected Raw UDP datagram (exact length ${udpLen})`);
}

// =====================================================================
// Scoring entry point
// =====================================================================

/**
 * Detect the start protocol of a packet with structural validation and
 * confidence scoring. L2 frames are checked first and scored highest, so
 * MAC OUI collisions with high-layer signatures can never hijack them.
 */
export function detectInitialProtocol(bytes: Uint8Array): DetectionResult {
  if (!bytes || bytes.length === 0) {
    return { initialProtocol: 'raw', confidence: 0, reason: 'Empty data', candidates: [] };
  }
  const candidates = new CandidateList();

  // Priority 1: strong L2 frames
  checkEthernet(bytes, candidates);
  checkCiscoHdlcAndPpp(bytes, candidates);
  checkFrameRelay(bytes, candidates);

  // Priority 2: validated raw L3
  checkRawRpr(bytes, candidates);
  checkRawIPv4(bytes, candidates);
  checkRawIPv6(bytes, candidates);
  checkRawArp(bytes, candidates);
  checkRawGre(bytes, candidates);
  checkRawMpls(bytes, candidates);
  checkRawIsis(bytes, candidates);
  checkRawSrv6Srh(bytes, candidates);
  checkRawBier(bytes, candidates);
  checkRawSpfc(bytes, candidates);
  checkRawIfit(bytes, candidates);

  // Priority 3: bare application / routing / control protocols
  checkTextProtocols(bytes, candidates);
  checkRawIpfpm(bytes, candidates);
  checkBgp(bytes, candidates);
  checkDhcpv4(bytes, candidates);
  checkDhcpv6(bytes, candidates);
  checkSnmp(bytes, candidates);
  checkOspf(bytes, candidates);
  checkPtp(bytes, candidates);
  checkDiameterAndRadius(bytes, candidates);
  checkDns(bytes, candidates);
  checkBfd(bytes, candidates);
  checkStp(bytes, candidates);
  checkVrrp(bytes, candidates);
  checkPim(bytes, candidates);
  checkIgmp(bytes, candidates);
  checkIcmp(bytes, candidates);
  checkLacpAndLldp(bytes, candidates);
  checkEthernetOam(bytes, candidates);
  checkLdpAndMsdp(bytes, candidates);
  checkNetflow(bytes, candidates);
  checkSflowAndRsvp(bytes, candidates);
  checkNtpAndRip(bytes, candidates);
  checkEvpn(bytes, candidates);
  checkPppoeAndL2tp(bytes, candidates);
  checkAtm(bytes, candidates);

  // Priority 4: bare L4
  // Never let heuristic bare-L4 probes outrank an already validated
  // Ethernet / raw IP / ARP frame.
  if (!hasValidatedLowerLayer(bytes)) {
    checkRawTcp(bytes, candidates);
    checkRawSctp(bytes, candidates);
    checkRawUdp(bytes, candidates);
  }

  // Priority 5: fallback (low confidence so any validated hypothesis wins)
  if (bytes.length >= 14) {
    candidates.add(9, 'ethernet', 0.4, 'Fallback to Ethernet II (weak, no validated signature)');
  }

  return candidates.best();
}
