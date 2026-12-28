/**
 * Core Packet Decoder Engine - protocol-agnostic ASN.1 BER / DER decoder.
 *
 * Used by SNMP, RADIUS, LDAP, ... decoders. Deliberately knows nothing
 * about SNMP PDU semantics: context/application tags are reported as
 * generic names, and SNMP-specific naming is provided as an optional
 * overlay helper (decodeSNMPVarBindException).
 */

import type { ParsedField } from './types';
import { bytesToHex, bytesToString, toHex } from './utils';

export interface ASN1Element {
  /** First (identifier) byte of the element. */
  tag: number;
  /** 0 = Universal, 1 = Application, 2 = Context-specific, 3 = Private. */
  tagClass: number;
  isConstructed: boolean;
  /** Low tag number form (or the multi-byte decoded value). */
  tagNumber: number;
  /** True when the tag number used the multi-byte (0x1F) encoding. */
  multiByteTag?: boolean;
  /** True when the length used the indefinite form (0x80) + EOC. */
  indefiniteLength?: boolean;
  offset: number;
  /** Identifier + length octets count (multi-byte tags included). */
  headerLength: number;
  /** Total encoded length of this element (header + content + EOC). */
  length: number;
  /** Content octets (EOC excluded for indefinite form). */
  data: Uint8Array;
  children?: ASN1Element[];
  value?: unknown;
  typeName: string;
}

const MAX_ASN1_DEPTH = 32;

function printableRatio(bytes: Uint8Array): number {
  if (bytes.length === 0) return 1;
  let printable = 0;
  for (const b of bytes) {
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) printable++;
  }
  return printable / bytes.length;
}

/**
 * Decode the content octets of one ASN.1 element by Universal type.
 * Binary OCTET STRING content is kept raw with a printable preview
 * heuristic instead of being blindly decoded as a garbled string.
 */
function decodeUniversalValue(tagNumber: number, data: Uint8Array): unknown {
  if (data.length === 0) return null;
  switch (tagNumber) {
    case 0x01: // BOOLEAN
      return data[0] !== 0;
    case 0x02: // INTEGER - arbitrary width signed via BigInt
    case 0x0a: { // ENUMERATED
      return decodeSignedInteger(data);
    }
    case 0x03: { // BIT STRING (first octet = number of unused bits)
      const unused = (data[0] ?? 0) & 0xff;
      const bits = data.subarray(1);
      return unused === 0 && printableRatio(bits) >= 0.9 ? bytesToString(bits) : bytesToHex(bits);
    }
    case 0x04: { // OCTET STRING - raw bytes + printable preview heuristic
      if (printableRatio(data) >= 0.9) return bytesToString(data);
      const preview = bytesToString(data.subarray(0, 16)).replace(/[^\x20-\x7e]/g, '.');
      return `${bytesToHex(data)} (preview: "${preview}")`;
    }
    case 0x06: // OBJECT IDENTIFIER
      return decodeOID(data);
    case 0x0c: // UTF8String
    case 0x13: // PrintableString
    case 0x16: // IA5String
    case 0x17: // UTCTime
    case 0x18: // GeneralizedTime
    case 0x1a: // VisibleString
      return bytesToString(data);
    default:
      return bytesToHex(data);
  }
}

/** Arbitrary-width two's-complement signed INTEGER via BigInt. */
export function decodeSignedInteger(data: Uint8Array): bigint | number | string {
  if (data.length === 0) return 0;
  // Bound BigInt work: a multi-megabyte INTEGER must not be accumulated
  // quadratically. Return a short hex preview for oversized values instead.
  if (data.length > 64) {
    return `0x${bytesToHex(data.subarray(0, 16))}... (${data.length} bytes)`;
  }
  let val = 0n;
  for (const b of data) {
    val = (val << 8n) | BigInt(b & 0xff);
  }
  if (((data[0] ?? 0) & 0x80) !== 0) {
    val -= 1n << BigInt(data.length * 8);
  }
  // Small integers stay plain numbers for comfortable UI rendering.
  if (val >= -0x80000000n && val <= 0x7fffffffn) return Number(val);
  return val;
}

/**
 * Decode an OBJECT IDENTIFIER with arbitrary subidentifiers (BigInt VLQ).
 * Handles the multi-byte first subidentifier (2.48 and beyond, e.g.
 * 2.25.* UUID arcs and 2.999.*) that plain byte arithmetic gets wrong.
 */
export function decodeOID(bytes: Uint8Array): string {
  if (!bytes || bytes.length === 0) return '';
  const MAX_OID_SUBID_BYTES = 16;
  const readSubidentifier = (
    start: number,
  ): { value: bigint | null; next: number; preview: string } => {
    let i = start;
    let value = 0n;
    let count = 0;
    let overflow = false;
    let terminated = false;
    while (i < bytes.length) {
      const b = (bytes[i++] ?? 0) & 0xff;
      count++;
      if (count <= MAX_OID_SUBID_BYTES) {
        value = (value << 7n) | BigInt(b & 0x7f);
      } else {
        overflow = true;
      }
      if ((b & 0x80) === 0) {
        terminated = true;
        break;
      }
    }
    if (!terminated || overflow) {
      const raw = bytes.subarray(start, Math.min(i, start + MAX_OID_SUBID_BYTES));
      return { value: null, next: i, preview: `0x${bytesToHex(raw)}...` };
    }
    return { value, next: i, preview: '' };
  };

  const firstSeg = readSubidentifier(0);
  if (firstSeg.value === null) return firstSeg.preview;
  const first = firstSeg.value;
  let i = firstSeg.next;
  const parts: string[] = first < 80n
    ? [String(first / 40n), String(first % 40n)]
    : ['2', String(first - 80n)];

  while (i < bytes.length) {
    const seg = readSubidentifier(i);
    i = seg.next;
    if (seg.value === null) {
      parts.push(seg.preview);
      continue;
    }
    const sub = seg.value;
    parts.push(sub <= 0x1fffffffffffffn ? String(sub) : sub.toString());
  }
  return parts.join('.');
}

/** Parse ONE BER element from buffer (which must start at the element). */
export function parseASN1(
  buffer: Uint8Array,
  baseOffset = 0,
  depth = 0,
): ASN1Element | null {
  if (!buffer || buffer.length < 2 || depth > MAX_ASN1_DEPTH) return null;

  let cursor = 0;
  const tagByte = (buffer[cursor++] ?? 0) & 0xff;
  const tagClass = (tagByte >> 6) & 0x03;
  const isConstructed = (tagByte & 0x20) !== 0;
  let tagNumber = tagByte & 0x1f;
  let multiByteTag = false;

  if (tagNumber === 0x1f) {
    // Multi-byte (high tag number) form - the tag continues across bytes.
    multiByteTag = true;
    tagNumber = 0;
    let terminated = false;
    while (cursor < buffer.length && cursor <= 8) {
      const b = (buffer[cursor++] ?? 0) & 0xff;
      tagNumber = tagNumber * 128 + (b & 0x7f);
      if ((b & 0x80) === 0) {
        terminated = true;
        break;
      }
    }
    if (!terminated) return null;
  }

  if (cursor >= buffer.length) return null;

  const firstLengthByte = (buffer[cursor++] ?? 0) & 0xff;
  let indefinite = false;
  let contentLength = 0;
  if ((firstLengthByte & 0x80) === 0) {
    contentLength = firstLengthByte;
  } else if (firstLengthByte === 0x80) {
    indefinite = true;
  } else {
    const numOctets = firstLengthByte & 0x7f;
    // More than 6 length octets cannot be a valid in-bounds packet length;
    // reject before accumulating unsafe integers.
    if (numOctets > 6 || cursor + numOctets > buffer.length) return null;
    for (let i = 0; i < numOctets; i++) {
      contentLength = contentLength * 256 + ((buffer[cursor++] ?? 0) & 0xff);
    }
  }

  const headerLength = cursor;
  let contentEnd: number;
  let totalLength: number;

  if (indefinite) {
    // Scan children until the end-of-contents marker (0x00 0x00).
    const scan = parseChildren(buffer, cursor, buffer.length, depth, true);
    if (!scan) return null;
    contentEnd = scan.endOffset;
    totalLength = scan.endOffset + 2; // + EOC
    if (totalLength > buffer.length) {
      contentEnd = buffer.length;
      totalLength = buffer.length;
    }
    const elem: ASN1Element = {
      tag: tagByte,
      tagClass,
      isConstructed: true,
      tagNumber,
      multiByteTag,
      indefiniteLength: true,
      offset: baseOffset,
      headerLength,
      length: totalLength,
      data: buffer.subarray(cursor, contentEnd),
      children: scan.children,
      typeName: getASN1TypeName(tagClass, tagNumber),
    };
    return elem;
  }

  if (contentLength < 0 || cursor + contentLength > buffer.length) {
    // Truncated content: decode what is available.
    contentLength = Math.max(0, buffer.length - cursor);
  }
  contentEnd = cursor + contentLength;
  totalLength = contentEnd;

  const elem: ASN1Element = {
    tag: tagByte,
    tagClass,
    isConstructed,
    tagNumber,
    multiByteTag,
    offset: baseOffset,
    headerLength,
    length: totalLength,
    data: buffer.subarray(cursor, contentEnd),
    typeName: getASN1TypeName(tagClass, tagNumber),
  };

  if (isConstructed) {
    const scan = parseChildren(buffer, cursor, contentEnd, depth, false);
    elem.children = scan ? scan.children : [];
  } else {
    elem.value = decodeUniversalValue(tagClass === 0 ? tagNumber : -1, elem.data);
    if (tagClass === 1 && tagNumber === 0 && elem.data.length === 4) {
      elem.value = `${elem.data[0]}.${elem.data[1]}.${elem.data[2]}.${elem.data[3]}`;
    }
  }
  return elem;
}

/** Parse consecutive sibling elements between from and end. */
export function parseNestedBER(data: Uint8Array, baseOffset = 0): ASN1Element[] {
  const out: ASN1Element[] = [];
  let pos = 0;
  while (pos < data.length) {
    const elem = parseASN1(data.subarray(pos), baseOffset + pos, 0);
    if (!elem || elem.length <= 0) break;
    out.push(elem);
    pos += elem.length;
  }
  return out;
}

interface ChildrenScan {
  children: ASN1Element[];
  /** Offset just AFTER the last child (EOC position for indefinite). */
  endOffset: number;
}

function parseChildren(
  buffer: Uint8Array,
  from: number,
  to: number,
  depth: number,
  withEoc: boolean,
): ChildrenScan | null {
  const children: ASN1Element[] = [];
  let pos = from;
  while (pos < to) {
    if (withEoc && buffer[pos] === 0 && pos + 1 < buffer.length && buffer[pos + 1] === 0) {
      // EOC reached; do not swallow it or any sibling after it.
      return { children, endOffset: pos };
    }
    const child = parseASN1(buffer.subarray(pos, to), pos, depth + 1);
    if (!child || child.length <= 0) return { children, endOffset: to };
    children.push(child);
    pos += child.length;
  }
  return { children, endOffset: Math.min(pos, to) };
}

/**
 * Protocol-agnostic type names. SNMP PDU names are intentionally NOT
 * attached to generic Context-Specific/Application tags.
 */
export function getASN1TypeName(tagClass: number, tagNumber: number): string {
  if (tagClass === 0) {
    switch (tagNumber) {
      case 0x01: return 'BOOLEAN';
      case 0x02: return 'INTEGER';
      case 0x03: return 'BIT STRING';
      case 0x04: return 'OCTET STRING';
      case 0x05: return 'NULL';
      case 0x06: return 'OBJECT IDENTIFIER';
      case 0x07: return 'ObjectDescriptor';
      case 0x09: return 'REAL';
      case 0x0a: return 'ENUMERATED';
      case 0x0b: return 'EMBEDDED PDV';
      case 0x0c: return 'UTF8String';
      case 0x10: return 'SEQUENCE';
      case 0x11: return 'SET';
      case 0x12: return 'NumericString';
      case 0x13: return 'PrintableString';
      case 0x14: return 'TeletexString';
      case 0x15: return 'VideotexString';
      case 0x16: return 'IA5String';
      case 0x17: return 'UTCTime';
      case 0x18: return 'GeneralizedTime';
      case 0x19: return 'GraphicString';
      case 0x1a: return 'VisibleString';
      case 0x1b: return 'GeneralString';
      case 0x1c: return 'UniversalString';
      case 0x1e: return 'BMPString';
      default: return `UNIVERSAL [${tagNumber}]`;
    }
  }
  if (tagClass === 1) return `APPLICATION [${tagNumber}]`;
  if (tagClass === 2) return `CONTEXT-SPECIFIC [${tagNumber}]`;
  return `PRIVATE [${tagNumber}]`;
}

/**
 * Optional SNMP overlay: name the varbind value exception tags
 * (context-specific primitive values inside a varbind).
 */
export function decodeSNMPVarBindException(tagNumber: number): string | null {
  switch (tagNumber) {
    case 0x80: return 'noSuchObject';
    case 0x81: return 'noSuchInstance';
    case 0x82: return 'endOfMibView';
    case 0xa0: return 'GetRequest-PDU';
    case 0xa1: return 'GetNextRequest-PDU';
    case 0xa2: return 'GetResponse-PDU';
    case 0xa3: return 'SetRequest-PDU';
    case 0xa4: return 'Trap-PDU';
    case 0xa5: return 'GetBulkRequest-PDU';
    case 0xa6: return 'InformRequest-PDU';
    case 0xa7: return 'SNMPv2-Trap-PDU';
    case 0xa8: return 'Report-PDU';
    default: return null;
  }
}

/** Convert a parsed ASN.1 tree into UI field structures. */
export function convertASN1ToFields(elem: ASN1Element, namePrefix = '', depth = 0): ParsedField {
  const name = namePrefix ? `${namePrefix} (${elem.typeName})` : elem.typeName;
  let displayValue: string;
  if (elem.children && elem.children.length > 0) {
    displayValue = `[${elem.children.length} elements]`;
  } else if (elem.value !== undefined && elem.value !== null) {
    displayValue = String(elem.value);
  } else if (elem.data.length > 0) {
    displayValue = bytesToHex(elem.data);
  } else {
    displayValue = '0 bytes';
  }

  const field: ParsedField = {
    name,
    value: elem.value !== undefined ? elem.value : bytesToHex(elem.data),
    displayValue,
    offset: elem.offset,
    length: elem.length,
    children:
      elem.children && elem.children.length > 0 && depth < MAX_ASN1_DEPTH
        ? elem.children.map((c) => convertASN1ToFields(c, '', depth + 1))
        : undefined,
  };

  if (elem.indefiniteLength) {
    field.tags = [`indefinite length, content ends at +${toHex(elem.length)} bytes`];
  }
  return field;
}
