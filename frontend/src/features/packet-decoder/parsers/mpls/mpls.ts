// frontend/src/features/packet-decoder/parsers/mpls/mpls.ts
// MPLS label stack (RFC 3031/3032), G-ACh (RFC 5586), and Ethernet PW (RFC 4448).
import type { ParsedField, ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { toHex } from '../../engine/utils';

type NextProto = ProtocolRef | string | null;

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

export const MPLS_SPECIAL_LABELS: Record<number, string> = {
  0: 'IPv4 Explicit NULL',
  1: 'Router Alert Label',
  2: 'IPv6 Explicit NULL',
  3: 'Implicit NULL',
  7: 'Entropy Label Indicator (ELI, RFC 6790)',
  13: 'Generic Associated Channel (G-ACh, RFC 5586)',
  14: 'OAM Alert Label (RFC 3429)',
  15: 'Extension Label',
};

const GACH_CHANNEL_TYPES: Record<number, string> = {
  0x0007: 'BFD Control (MPLS-TP)',
  0x0021: 'IPv4 (G-ACh)',
  0x0022: 'BFD (RFC 5884 / MPLS-TP)',
  0x0057: 'IPv6 (G-ACh)',
  0x0001: 'LSP Ping',
  0x000c: 'TWAMP Light',
  0x0024: 'BFD Echo (MPLS-TP)',
};

export interface MplsLabelEntry {
  label: number;
  exp: number;
  bottomOfStack: number;
  ttl: number;
  offset: number;
}

/** Parse the 4-byte Associated Channel Header (ACH) and route by channel type. */
function parseAch(reader: PacketReader, triggeredBy: string): NextProto {
  const achOffset = reader.absoluteOffset;
  const raw = reader.readUint32();
  // Actual captured bytes (1..4): a truncated ACH must never emit fields
  // whose offset+length reaches past the packet.
  const actual = reader.absoluteOffset - achOffset;
  const nibble = (raw >>> 28) & 0x0f;
  const version = (raw >>> 25) & 0x07;
  const reserved = (raw >>> 16) & 0x01ff;
  const channelType = raw & 0xffff;

  const achChildren: ParsedField[] = [
    { name: 'ACH Nibble', value: nibble, displayValue: `${nibble} (fixed 0001)`, offset: achOffset, length: actual, bitOffset: 0, bitLength: 4 },
    { name: 'ACH Version', value: version, displayValue: `${version}`, offset: achOffset, length: actual, bitOffset: 4, bitLength: 3 },
    { name: 'Reserved', value: reserved, displayValue: `${reserved}`, offset: achOffset, length: actual, bitOffset: 7, bitLength: 9 },
  ];
  if (actual >= 4) {
    achChildren.push({ name: 'Channel Type', value: channelType, displayValue: `${hx(channelType, 4)} (${GACH_CHANNEL_TYPES[channelType] || 'Unknown'})`, offset: achOffset + 2, length: 2 });
  }
  reader.customField('Associated Channel Header (ACH)', channelType, `Nibble: ${nibble}, Ver: ${version}, Channel Type: ${hx(channelType, 4)} (${GACH_CHANNEL_TYPES[channelType] || 'Unknown'})`, achOffset, actual, {
    description: `RFC 5586 ACH header (via ${triggeredBy})`,
    children: achChildren,
  });

  if (channelType === 0x0007 || channelType === 0x0022) return 'bfd';
  if (channelType === 0x0001) return 'mpls-ping';
  if (channelType === 0x0021) return 'ipv4';
  if (channelType === 0x0057) return 'ipv6';
  return null;
}

/** EtherTypes that may carry the payload of an Ethernet PW (raw mode). */
const RAW_ETH_PW_PAYLOAD_TYPES = new Set([
  0x0800, // IPv4
  0x0806, // ARP
  0x86dd, // IPv6
  0x8847, // MPLS unicast
  0x8848, // MPLS multicast
  0x88cc, // LLDP
  0x88e7, // PBB-TE / 802.1ah
  0x8902, // CFM
  0x88a2, // AoE
  0x8863, // PPPoE Discovery
  0x8864, // PPPoE Session
]);

/**
 * Decide whether a PW payload is a raw (no control word) Ethernet frame.
 * Handles both untagged Ethernet II and 802.1Q / 802.1ad tag chains
 * (0x8100 / 0x88A8): the inner EtherType is at +4 per tag, i.e. +4/+8 for
 * single/double tagged frames. The bytes at offset 4 are only treated as a
 * control word when the EtherType at offset 0/after-tags does not prove a raw
 * Ethernet frame, so a VLAN-tagged raw frame is never mistaken for CW+Ethernet
 * (which would swallow the destination MAC prefix as the PW CW).
 */
function looksLikeRawEthernetPw(bytes: Uint8Array): boolean {
  if (bytes.length < 14) return false;
  const typeAt = (pos: number): number =>
    pos + 2 <= bytes.length ? (((bytes[pos] ?? 0) << 8) | (bytes[pos + 1] ?? 0)) : -1;
  const typeAt12 = typeAt(12);
  if (typeAt12 === 0x8100 || typeAt12 === 0x88a8) {
    // Walk up to three stacked VLAN tags; the final EtherType must be a
    // recognised payload type.
    let pos = 12;
    let type = typeAt12;
    let tags = 0;
    while ((type === 0x8100 || type === 0x88a8) && tags < 3) {
      pos += 4;
      type = typeAt(pos);
      if (type < 0) return false;
      tags++;
    }
    if (tags === 0 || type === 0x8100 || type === 0x88a8) return false;
    return RAW_ETH_PW_PAYLOAD_TYPES.has(type);
  }
  if (!RAW_ETH_PW_PAYLOAD_TYPES.has(typeAt12)) return false;
  // Guard against a CW+Ethernet frame whose source-MAC bytes 2..3 happen to
  // look like an EtherType: in that case the real EtherType sits at offset 4.
  const typeAt16 = typeAt(16);
  return !(typeAt16 >= 0 && RAW_ETH_PW_PAYLOAD_TYPES.has(typeAt16));
}

/** Basic IPv4 header plausibility (version, IHL, total length, header checksum). */
function ipv4HeaderPlausible(bytes: Uint8Array): boolean {
  if (bytes.length < 20) return false;
  if (((bytes[0] ?? 0) >> 4) !== 4) return false;
  const ihl = ((bytes[0] ?? 0) & 0x0f) * 4;
  if (ihl < 20 || bytes.length < ihl) return false;
  const totalLen = ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0);
  if (totalLen < ihl || totalLen > bytes.length) return false;
  let sum = 0;
  for (let i = 0; i < ihl; i += 2) {
    sum += ((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0);
  }
  while ((sum >>> 16) !== 0) sum = (sum & 0xffff) + (sum >>> 16);
  return (sum & 0xffff) === 0xffff;
}

/** True when the IPv6 Payload Length field exactly covers the remaining bytes. */
function ipv6LengthMatches(bytes: Uint8Array): boolean {
  if (bytes.length < 40) return false;
  if (((bytes[0] ?? 0) >> 4) !== 6) return false;
  const payloadLen = ((bytes[4] ?? 0) << 8) | (bytes[5] ?? 0);
  return payloadLen + 40 === bytes.length;
}

/** Parse the 4-byte Ethernet PW Control Word (RFC 4448). */
function parsePwControlWord(reader: PacketReader): void {
  const cwOffset = reader.absoluteOffset;
  const raw = reader.readUint32();
  // Actual captured bytes (1..4): every field range below stays inside them
  // so a truncated PW payload never yields out-of-bounds offsets.
  const actual = reader.absoluteOffset - cwOffset;
  const nibble = (raw >>> 28) & 0x0f;
  const bBit = (raw >>> 27) & 0x01;
  const fBit = (raw >>> 26) & 0x01;
  const reserved = (raw >>> 16) & 0x03ff;
  const sequence = raw & 0xffff;

  const cwChildren: ParsedField[] = [
    { name: 'CW Nibble', value: nibble, displayValue: `${nibble} (fixed 0000)`, offset: cwOffset, length: actual, bitOffset: 0, bitLength: 4 },
    { name: 'B (Bump-in-the-wind) Bit', value: bBit, displayValue: `${bBit}`, offset: cwOffset, length: actual, bitOffset: 4, bitLength: 1 },
    { name: 'F (Fragmentation) Bit', value: fBit, displayValue: `${fBit}`, offset: cwOffset, length: actual, bitOffset: 5, bitLength: 1 },
    { name: 'Reserved', value: reserved, displayValue: `${reserved}`, offset: cwOffset, length: actual, bitOffset: 6, bitLength: 10 },
  ];
  if (actual >= 4) {
    cwChildren.push({ name: 'Sequence Number', value: sequence, displayValue: `${sequence}`, offset: cwOffset + 2, length: 2 });
  }
  reader.customField('PW Ethernet Control Word', sequence, `Nibble: ${nibble}, B: ${bBit}, F: ${fBit}, Seq: ${sequence}`, cwOffset, actual, {
    description: 'RFC 4448 PW Ethernet control word',
    children: cwChildren,
  });
}

/** AAL5 CPCS-PDU trailer sanity check (CPCS-SDU length fits in the PDU). */
function aal5TrailerLooksValid(frame: Uint8Array): boolean {
  if (frame.length < 8) return false;
  const len = ((frame[frame.length - 6] ?? 0) << 8) | (frame[frame.length - 5] ?? 0);
  return len <= frame.length - 8;
}

/**
 * Structural heuristic for an ATM PWE3 payload (RFC 4717) that starts with a
 * 4-byte PW control word (nibble 0000). `bytes` is the complete PW payload,
 * control word included. The control word is NOT consumed here: the atm-pwe3
 * parser owns it and reads CW + cell / AAL5 data itself.
 */
function looksLikeAtmPwPayload(bytes: Uint8Array): boolean {
  if (bytes.length < 5) return false;
  // N:1 cell mode without the optional control word: a whole number of
  // 52-byte ATM cells directly after the MPLS label stack (VPI/VCI/PTI/C
  // header + 48-byte payload). With a CW the total would be 4 + 52*k.
  if (bytes.length >= 52 && bytes.length % 52 === 0 && (bytes.length - 4) % 52 !== 0) return true;
  const afterCw = bytes.subarray(4);
  const n = afterCw.length;
  // RFC 4717 generic control word (1:1 cell / AAL5 PDU): the M/V/... ATM
  // specific bits are the 4th control-word byte (bytes[3]); there is NO extra
  // 5th header octet. afterCw starts right after the 4-byte control word.
  const atm = bytes[3] ?? 0;
  const m = (atm >> 7) & 0x01;
  const v = (atm >> 6) & 0x01;
  const n1Shape = n >= 52 && n % 52 === 0;
  const pduShape = n >= 48 && n % 48 === 0;
  const trailer = aal5TrailerLooksValid(afterCw);
  const aal5Like =
    (n >= 3 && afterCw[0] === 0xaa && afterCw[1] === 0xaa && afterCw[2] === 0x03) ||
    (n >= 4 && afterCw[0] === 0xfe && afterCw[1] === 0xfe && afterCw[2] === 0x03 && afterCw[3] === 0xcf) ||
    (n >= 4 && afterCw[0] === 0xff && afterCw[1] === 0x03 && (afterCw[2] === 0x00 || afterCw[2] === 0xc0 || afterCw[2] === 0x80));
  // AAL5 PDU mode: M=1 announces an AAL5 payload; only a 52-byte N:1 single
  // cell whose 4th CW byte (the sequence low byte) has bit 7 set may look
  // like M=1, so M=1 is honoured when the size is PDU-shaped or N:1 is
  // impossible.
  if (m === 1 && (pduShape || !n1Shape)) return true;
  // N:1 cell mode: one or more 52-byte ATM cells (4B cell header + 48B payload).
  if (n1Shape) return true;
  // AAL5 CPCS-PDU: 48-byte multiple ending in a valid trailer whose CPCS-SDU
  // length fits with a 0..47-byte PAD (covers legacy M=0 PDUs that carry
  // VC-mux IP or another non-LLC/PPPoA payload).
  if (pduShape && trailer) {
    const sduLen = ((afterCw[n - 6] ?? 0) << 8) | (afterCw[n - 5] ?? 0);
    const padLen = n - 8 - sduLen;
    if (sduLen > 0 && sduLen <= n - 8 && padLen >= 0 && padLen < 48) return true;
  }
  // 1:1 cell mode: V=0 -> 48B cell payloads; V=1 -> 2B VCI + 48B cell payload.
  // Concatenated cells either repeat the ATM-specific byte (RFC 4717: +49B /
  // +51B per extra cell) or use compact 48B payload concatenation.
  if (v === 0) {
    if (n >= 48 && (n === 48 || n % 48 === 0)) return true;
    if (n >= 97 && (n - 48) % 49 === 0) return true;
  } else {
    if (n >= 50 && (n === 50 || (n - 2) % 48 === 0)) return true;
    if (n >= 101 && (n - 50) % 51 === 0) return true;
  }
  // AAL5 SDU mode: LLC/SNAP (AA AA 03) or PPPoA LLC (FE FE 03 CF) header.
  if (aal5Like) return true;
  // Plain 48-byte zero-filled cell payload with no 4-byte ATM cell header.
  if (n === 48 && afterCw.every((b) => b === 0)) return true;
  return false;
}

/**
 * MPLS parser.
 */
export function parseMPLS(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;

  const labelStack: MplsLabelEntry[] = [];
  let depth = 0;
  const maxStackDepth = 16;
  let hasRouterAlert = false;
  let foundBoS = false;

  while (reader.remaining >= 4 && depth < maxStackDepth) {
    depth++;
    const entryOffset = reader.absoluteOffset;
    const rawVal = reader.readUint32();
    const label = (rawVal >>> 12) & 0x0fffff;
    const exp = (rawVal >>> 9) & 0x07;
    const bos = (rawVal >>> 8) & 0x01;
    const ttl = rawVal & 0x0000ff;

    if (label === 1) hasRouterAlert = true;
    labelStack.push({ label, exp, bottomOfStack: bos, ttl, offset: entryOffset });

    const specialName = MPLS_SPECIAL_LABELS[label];
    const labelTitle = specialName ? `${label} (${specialName})` : `${label}`;
    const entryName = `MPLS Label Entry ${depth}${bos ? ' [Bottom of Stack]' : ''}`;
    const children: ParsedField[] = [
      {
        name: 'MPLS Label',
        value: label,
        displayValue: labelTitle,
        description: 'MPLS 20-bit label value (0-1048575)',
        offset: entryOffset,
        length: 4,
        bitOffset: 0,
        bitLength: 20,
      },
      {
        name: 'Traffic Class (EXP / TC)',
        value: exp,
        displayValue: `${exp} (CoS ${exp})`,
        description: 'QoS experimental / traffic class bits (3 bits)',
        offset: entryOffset,
        length: 4,
        bitOffset: 20,
        bitLength: 3,
      },
      {
        name: 'Bottom of Stack (S)',
        value: bos,
        displayValue: bos === 1 ? '1 (Bottom of Stack - Last Label)' : '0 (More Labels Follow)',
        description: 'Bottom of stack bit (1 bit)',
        offset: entryOffset,
        length: 4,
        bitOffset: 23,
        bitLength: 1,
      },
      {
        name: 'Time to Live (TTL)',
        value: ttl,
        displayValue: `${ttl}`,
        description: 'Time to live (8 bits)',
        offset: entryOffset,
        length: 4,
        bitOffset: 24,
        bitLength: 8,
      },
    ];

    reader.customField(entryName, label, `Label: ${label}, Exp: ${exp}, S: ${bos}, TTL: ${ttl}`, entryOffset, 4, {
      description: `MPLS label stack entry (level ${depth})`,
      children,
    });

    if (bos === 1) {
      foundBoS = true;
      break;
    }
  }

  let nextProtocol: NextProto = null;
  let isError = false;

  if (!foundBoS) {
    // Unterminated label stack: never dispatch the bogus payload.
    isError = true;
  } else if (reader.remaining > 0) {
    const lastLabel = labelStack[labelStack.length - 1]?.label ?? -1;
    const payloadNibble = (reader.peekUint8(0) >> 4) & 0x0f;
    const hintValue = context.metadata['pwe3Type'] ?? context.metadata['pwe3'];
    const hint = typeof hintValue === 'string' ? hintValue.toLowerCase() : '';
    const ethHint = hint !== '' && !hint.includes('atm');
    const pwBytes = reader.peekBytes(reader.remaining);
    const looksRawEthWithoutCw = looksLikeRawEthernetPw(pwBytes);

    if (hasRouterAlert && (lastLabel === 1 || lastLabel === 13 || payloadNibble === 1)) {
      // Router Alert Label 1 (checked before the nibble fallback): G-ACh follows.
      nextProtocol = parseAch(reader, 'Router Alert label 1');
    } else if (payloadNibble === 4) {
      // A raw Ethernet PW (no CW) can have a destination MAC starting 0x4_.
      // Prefer it only with an explicit Ethernet PW hint or when the bytes do
      // not form a plausible IPv4 header; real MPLS IPv4 stays IPv4.
      const preferRawEthernet = looksRawEthWithoutCw && (ethHint || !ipv4HeaderPlausible(pwBytes));
      nextProtocol = preferRawEthernet ? 'ethernet' : 'ipv4';
    } else if (payloadNibble === 6) {
      // Likewise for a destination MAC starting 0x6_: only prefer raw Ethernet
      // when hinted or when IPv6 Payload Length does not cover the frame.
      const preferRawEthernet = looksRawEthWithoutCw && (ethHint || !ipv6LengthMatches(pwBytes));
      nextProtocol = preferRawEthernet ? 'ethernet' : 'ipv6';
    } else if (payloadNibble === 1) {
      // RFC 5586: nibble 0001 indicates an ACH in the payload.
      nextProtocol = parseAch(reader, 'payload nibble 0001');
    } else if (payloadNibble === 0) {
      // Pseudo Wire: ATM PWE3 (RFC 4717) vs Ethernet PW (RFC 4448). Both start
      // with a 4-byte control word whose leading nibble is 0000, except
      // raw-mode Ethernet PW whose Dst MAC starts with 0x0_.
      // Explicit hint wins; otherwise infer ATM structure only when there is
      // no hint at all and the payload is not a raw Ethernet PW frame.
      const isAtmPwe3 =
        hint.includes('atm') ||
        (hint === '' && !looksRawEthWithoutCw && looksLikeAtmPwPayload(pwBytes));
      if (isAtmPwe3) {
        // Hand the WHOLE PW payload (control word first) to atm-pwe3: that
        // parser decodes the PW control word itself, so do not consume it here.
        nextProtocol = 'atm-pwe3';
      } else {
        if (!looksRawEthWithoutCw) {
          parsePwControlWord(reader);
        }
        nextProtocol = 'ethernet';
      }
    } else if (looksRawEthWithoutCw) {
      // Raw Ethernet PW without a control word may have a destination MAC
      // starting with any other nibble (2, 3, 5, 8, A, F, ...).
      nextProtocol = 'ethernet';
    }
  }

  const headerLength = reader.cursor - initialCursor;
  const payloadOffset = reader.absoluteOffset;
  const payload = reader.readRemaining();

  context.metadata['mplsLabels'] = labelStack;
  context.metadata['l2Protocol'] = 'mpls';

  const stackLabelsStr = labelStack.map((e) => `${e.label}(Exp:${e.exp},TTL:${e.ttl})`).join(' -> ');
  let summary = `MPLS Stack [${labelStack.length}]: ${stackLabelsStr}`;
  if (!foundBoS) {
    summary += ' (unterminated stack: no Bottom-of-Stack bit)';
  }

  return {
    id: `layer_mpls_${startOffset}`,
    protocol: 'MPLS',
    layerCategory: 'MPLS',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength + payload.length,
    fields: reader.fields,
    payload,
    payloadOffset,
    nextProtocol: isError ? null : nextProtocol,
    isError: isError ? true : undefined,
    docKey: 'cd_feature_mpls-packet',
    color: '#6366f1',
  };
}

// Registration.
registry.register('mpls', parseMPLS, ['mpls-unicast', 'mpls-multicast']);
registry.registerEtherType(0x8847, 'mpls');
registry.registerEtherType(0x8848, 'mpls');
