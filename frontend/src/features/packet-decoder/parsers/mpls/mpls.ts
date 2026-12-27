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
  const nibble = (raw >>> 28) & 0x0f;
  const version = (raw >>> 25) & 0x07;
  const reserved = (raw >>> 16) & 0x01ff;
  const channelType = raw & 0xffff;

  reader.customField('Associated Channel Header (ACH)', channelType, `Nibble: ${nibble}, Ver: ${version}, Channel Type: ${hx(channelType, 4)} (${GACH_CHANNEL_TYPES[channelType] || 'Unknown'})`, achOffset, 4, {
    description: `RFC 5586 ACH header (via ${triggeredBy})`,
    children: [
      { name: 'ACH Nibble', value: nibble, displayValue: `${nibble} (fixed 0001)`, offset: achOffset, length: 4, bitOffset: 0, bitLength: 4 },
      { name: 'ACH Version', value: version, displayValue: `${version}`, offset: achOffset, length: 4, bitOffset: 4, bitLength: 3 },
      { name: 'Reserved', value: reserved, displayValue: `${reserved}`, offset: achOffset, length: 4, bitOffset: 7, bitLength: 9 },
      { name: 'Channel Type', value: channelType, displayValue: `${hx(channelType, 4)} (${GACH_CHANNEL_TYPES[channelType] || 'Unknown'})`, offset: achOffset + 2, length: 2 },
    ],
  });

  if (channelType === 0x0007 || channelType === 0x0022) return 'bfd';
  if (channelType === 0x0021) return 'ipv4';
  if (channelType === 0x0057) return 'ipv6';
  return null;
}

/** Parse the 4-byte Ethernet PW Control Word (RFC 4448). */
function parsePwControlWord(reader: PacketReader): void {
  const cwOffset = reader.absoluteOffset;
  const raw = reader.readUint32();
  const nibble = (raw >>> 28) & 0x0f;
  const bBit = (raw >>> 27) & 0x01;
  const fBit = (raw >>> 26) & 0x01;
  const reserved = (raw >>> 16) & 0x03ff;
  const sequence = raw & 0xffff;

  reader.customField('PW Ethernet Control Word', sequence, `Nibble: ${nibble}, B: ${bBit}, F: ${fBit}, Seq: ${sequence}`, cwOffset, 4, {
    description: 'RFC 4448 PW Ethernet control word',
    children: [
      { name: 'CW Nibble', value: nibble, displayValue: `${nibble} (fixed 0000)`, offset: cwOffset, length: 4, bitOffset: 0, bitLength: 4 },
      { name: 'B (Bump-in-the-wind) Bit', value: bBit, displayValue: `${bBit}`, offset: cwOffset, length: 4, bitOffset: 4, bitLength: 1 },
      { name: 'F (Fragmentation) Bit', value: fBit, displayValue: `${fBit}`, offset: cwOffset, length: 4, bitOffset: 5, bitLength: 1 },
      { name: 'Reserved', value: reserved, displayValue: `${reserved}`, offset: cwOffset, length: 4, bitOffset: 6, bitLength: 10 },
      { name: 'Sequence Number', value: sequence, displayValue: `${sequence}`, offset: cwOffset + 2, length: 2 },
    ],
  });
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

    if (hasRouterAlert && (lastLabel === 1 || lastLabel === 13 || payloadNibble === 1)) {
      // Router Alert Label 1 (checked before the nibble fallback): G-ACh follows.
      nextProtocol = parseAch(reader, 'Router Alert label 1');
    } else if (payloadNibble === 4) {
      nextProtocol = 'ipv4';
    } else if (payloadNibble === 6) {
      nextProtocol = 'ipv6';
    } else if (payloadNibble === 1) {
      // RFC 5586: nibble 0001 indicates an ACH in the payload.
      nextProtocol = parseAch(reader, 'payload nibble 0001');
    } else if (payloadNibble === 0) {
      // Pseudo Wire: RFC 4448 Control Word (4B) vs Raw-mode PW Ethernet whose Dst MAC starts with 0x0_.
      const hintValue = context.metadata['pwe3Type'] ?? context.metadata['pwe3'];
      const hint = typeof hintValue === 'string' ? hintValue.toLowerCase() : '';
      const isAtmPwe3 = hint.includes('atm');
      const commonEthTypes = new Set([0x0800, 0x0806, 0x8100, 0x86dd, 0x88a8, 0x8847]);
      const ethTypeAt0 = reader.remaining >= 14 ? (reader.peekUint8(12) << 8) | reader.peekUint8(13) : -1;
      const ethTypeAt4 = reader.remaining >= 18 ? (reader.peekUint8(16) << 8) | reader.peekUint8(17) : -1;
      const looksRawEthWithoutCw =
        !isAtmPwe3 &&
        commonEthTypes.has(ethTypeAt0) &&
        !commonEthTypes.has(ethTypeAt4);
      if (!looksRawEthWithoutCw) {
        parsePwControlWord(reader);
      }
      nextProtocol = isAtmPwe3 ? 'atm-pwe3' : 'ethernet';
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