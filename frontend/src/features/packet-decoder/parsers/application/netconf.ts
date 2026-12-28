// frontend/src/features/packet-decoder/parsers/application/netconf.ts
// NETCONF (RFC 6242) with a REAL UTF-8 byte-offset XML scanner: every field
// carries the exact byte offset / length of its element inside the raw packet
// (chunked framing markers and legacy ]]>]]> delimiters are skipped during
// the scan; offsets are never faked with fixed values).
//
// Offset model (RFC 6242 chunked framing):
// - All offsets / lengths are absolute byte positions in the original packet
//   (the layer itself starts at the TCP payload offset, startOffset).
// - RFC 6242 1.1 chunk headers (\n#<n>\n), the end-of-chunks marker (\n##\n)
//   and the RFC 6242 1.0 EOM delimiter (]]>]]>) are removed from the cleaned
//   character stream before XML matching, but every surviving character keeps
//   its raw byte span. A field whose clean text crosses a chunk boundary
//   therefore covers the raw bytes from its first character through its last
//   character (including the chunk header in between):
//   rawBytes.subarray(field.offset, field.offset + field.length) is always the
//   exact slice highlighted in the hex view.
// - Chunk data is concatenated and decoded as one UTF-8 byte stream, so a
//   multi-byte character split across chunks still decodes correctly.
// - JS regex indices are UTF-16 code units while the character table stores
//   one entry per Unicode code point; match/group indices are converted before
//   being mapped to byte offsets, so non-BMP characters (emoji) never shift
//   offsets.
import type { ParsedField, ParsedLayer } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';

/** One cleaned character with its exact byte span in the raw packet. */
interface CleanChar {
  char: string;
  start: number;
  end: number;
}

interface CleanText {
  /** Cleaned XML text (framing markers removed), used for regex matching. */
  text: string;
  chars: CleanChar[];
  /** UTF-16 code-unit index in text -> Unicode code-point index in chars. */
  u16ToCp: number[];
  framing: { kind: 'chunked' | 'eom' | null; offset: number; length: number };
}

/**
 * Scan raw UTF-8 bytes into a cleaned character stream.
 *
 * RFC 6242 1.1 chunked framing: a chunk header is LF '#' <decimal byte count>
 * LF; exactly that many bytes of chunk data follow, the next chunk header is
 * recognized only at that byte boundary, and LF '#' '#' LF terminates the
 * message. Because the scanner skips by the declared byte count, a literal
 * \n#08\n inside the XML payload is ordinary data and is never stripped.
 * Legacy 1.0 EOM framing (]]>]]>) is still stripped when the payload is not
 * chunked.
 */
function buildCleanText(bytes: Uint8Array, startOffset: number): CleanText {
  const logical: number[] = [];
  const rawPos: number[] = [];
  let framingKind: 'chunked' | 'eom' | null = null;
  let framingOffset = 0;
  let framingLength = 0;
  let framingSeen = false;

  const appendRaw = (from: number, to: number): void => {
    for (let i = from; i < to; i++) {
      logical.push(bytes[i] ?? 0);
      rawPos.push(i);
    }
  };

  // Plain (unframed / legacy EOM) scan: strip ]]>]]> delimiters.
  const scanPlain = (from: number, to: number): void => {
    for (let i = from; i < to; i++) {
      if (bytes[i] === 0x5d && i + 5 < to && bytes[i + 1] === 0x5d && bytes[i + 2] === 0x3e &&
          bytes[i + 3] === 0x5d && bytes[i + 4] === 0x5d && bytes[i + 5] === 0x3e) {
        if (!framingSeen) {
          framingSeen = true;
          framingKind = 'eom';
          framingOffset = startOffset + i;
          framingLength = 6;
        }
        i += 5; // loop increment adds 1 => skip 6 bytes
        continue;
      }
      logical.push(bytes[i] ?? 0);
      rawPos.push(i);
    }
  };

  // Chunked framing is only in effect when the payload starts with LF '#'.
  const chunked = bytes.length >= 2 && bytes[0] === 0x0a && bytes[1] === 0x23;
  if (chunked) {
    let i = 0;
    while (i < bytes.length) {
      if (bytes[i] === 0x0a && bytes[i + 1] === 0x23) {
        // End-of-chunks marker: LF '#' '#' LF.
        if (bytes[i + 2] === 0x23 && bytes[i + 3] === 0x0a) {
          if (!framingSeen) {
            framingSeen = true;
            framingKind = 'chunked';
            framingOffset = startOffset + i;
            framingLength = 4;
          }
          i += 4;
          continue;
        }
        // Chunk header: LF '#' <decimal chunk-size> LF.
        let j = i + 2;
        while (j < bytes.length) {
          const digit = bytes[j];
          if (digit === undefined || digit < 0x30 || digit > 0x39) break;
          j++;
        }
        if (j > i + 2 && bytes[j] === 0x0a) {
          if (!framingSeen) {
            framingSeen = true;
            framingKind = 'chunked';
            framingOffset = startOffset + i;
            framingLength = j + 1 - i;
          }
          const dataStart = j + 1;
          const available = bytes.length - dataStart;
          let size = 0;
          for (let k = i + 2; k < j; k++) {
            size = size * 10 + ((bytes[k] ?? 0) - 0x30);
            if (size > available) { size = available + 1; break; }
          }
          const take = Math.min(size, available);
          const dataEnd = dataStart + take;
          appendRaw(dataStart, dataEnd);
          i = dataEnd;
          if (take < size) break; // truncated chunk: consume what is present and stop
          continue; // the next chunk header must start exactly at dataEnd
        }
      }
      // Not at a valid chunk header (e.g. trailing data after the end marker):
      // scan the rest as plain text, never as chunk headers.
      scanPlain(i, bytes.length);
      break;
    }
  } else {
    scanPlain(0, bytes.length);
  }

  // Decode the concatenated logical byte stream as UTF-8, preserving each
  // character's first/last raw byte position.
  const chars: CleanChar[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const logicalBytes = Uint8Array.from(logical);
  let p = 0;
  while (p < logicalBytes.length) {
    const b = logicalBytes[p] ?? 0;
    const seqLen = b < 0x80 ? 1 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    const end = Math.min(logicalBytes.length, p + seqLen);
    let char: string;
    try {
      char = decoder.decode(logicalBytes.subarray(p, end));
    } catch {
      char = '\uFFFD';
    }
    const rawStart = rawPos[p] ?? 0;
    const rawEnd = (rawPos[end - 1] ?? rawStart) + 1;
    chars.push({ char, start: startOffset + rawStart, end: startOffset + rawEnd });
    p = end;
  }

  const text = chars.map((c) => c.char).join('');
  // Map every UTF-16 code-unit boundary in text to a code-point index in chars.
  const u16ToCp: number[] = [];
  for (let cp = 0; cp < chars.length; cp++) {
    const units = chars[cp]?.char.length ?? 1;
    for (let k = 0; k < units; k++) u16ToCp.push(cp);
  }
  u16ToCp.push(chars.length);

  return {
    text,
    chars,
    u16ToCp,
    framing: { kind: framingKind, offset: framingOffset, length: framingLength },
  };
}

/** Byte span covering clean characters [startIdx, endIdx). */
function span(chars: CleanChar[], startIdx: number, endIdx: number): { offset: number; length: number } {
  if (startIdx < 0 || endIdx <= startIdx || startIdx >= chars.length) {
    const first = chars[0];
    if (!first) return { offset: 0, length: 0 };
    if (startIdx >= chars.length) {
      const last = chars[chars.length - 1];
      return { offset: last ? last.end : first.start, length: 0 };
    }
    const at = startIdx >= 0 ? chars[startIdx] : first;
    return { offset: (at ?? first).start, length: 0 };
  }
  const end = Math.min(endIdx, chars.length);
  const first = chars[startIdx];
  const last = chars[end - 1];
  if (first === undefined || last === undefined) {
    return { offset: first ? first.start : 0, length: 0 };
  }
  return { offset: first.start, length: last.end - first.start };
}

/** Convert a UTF-16 code-unit index into a code-point index in chars. */
function cpIndex(clean: CleanText, u16Index: number): number {
  const clamped = Math.max(0, Math.min(u16Index, clean.text.length));
  return clean.u16ToCp[clamped] ?? clean.chars.length;
}

/** Byte span of a [startU16, endU16) range in the cleaned text. */
function spanU16(clean: CleanText, startU16: number, endU16: number): { offset: number; length: number } {
  return span(clean.chars, cpIndex(clean, startU16), cpIndex(clean, endU16));
}

/** Byte span of a whole regex match on the cleaned stream. */
function spanMatch(clean: CleanText, m: RegExpExecArray): { offset: number; length: number } {
  return spanU16(clean, m.index, m.index + m[0].length);
}

type IndexedMatch = RegExpExecArray & {
  /** Present because every regex used here carries the d flag. */
  indices?: Array<[number, number] | undefined>;
};

/**
 * Byte span of a capture group inside a regex match. Uses the exact match
 * indices recorded by the d flag (never m[0].indexOf(value), which points at
 * the wrong place when the value also occurs earlier in the match, e.g.
 * message-id="id" or capability=capability).
 */
function spanGroup(clean: CleanText, m: RegExpExecArray, groupIdx: number): { offset: number; length: number } {
  const indexed: IndexedMatch = m;
  const range = indexed.indices?.[groupIdx];
  if (range) return spanU16(clean, range[0], range[1]);
  // Fallback for patterns without the d flag: locate the group text in the match.
  const value = m[groupIdx];
  if (value === undefined || value === '') return spanMatch(clean, m);
  const rel = m[0].indexOf(value);
  if (rel < 0) return spanMatch(clean, m);
  return spanU16(clean, m.index + rel, m.index + rel + value.length);
}

/**
 * UTF-16 index (exclusive) of the '>' closing the tag that starts at
 * tagStartU16, honoring quoted attribute values; -1 when unterminated.
 */
function findTagEndU16(text: string, tagStartU16: number): number {
  let quote = '';
  for (let i = tagStartU16 + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote !== '') {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>') return i + 1;
  }
  return -1;
}

/** One parsed XML element with UTF-16 indices into the cleaned text. */
interface XmlNode {
  name: string;
  local: string;
  start: number;
  openEnd: number;
  contentStart: number;
  contentEnd: number;
  end: number;
  selfClosing: boolean;
  text: string;
  children: XmlNode[];
}

function xmlLocalName(name: string): string {
  const i = name.indexOf(':');
  return i >= 0 ? name.slice(i + 1) : name;
}

/** Lightweight recursive XML element scanner over the cleaned RFC 6242 stream. */
function parseXmlNodes(clean: CleanText, from: number, to: number, depth = 0): XmlNode[] {
  const text = clean.text;
  const nodes: XmlNode[] = [];
  if (depth > 12 || from >= to) return nodes;
  let pos = from;
  let guard = 0;
  while (pos < to && guard++ < 1024) {
    const lt = text.indexOf('<', pos);
    if (lt < 0 || lt >= to) break;
    if (text.startsWith('<!--', lt)) {
      const e = text.indexOf('-->', lt + 4);
      pos = e < 0 || e + 3 > to ? to : e + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const e = text.indexOf(']]>', lt + 9);
      pos = e < 0 || e + 3 > to ? to : e + 3;
      continue;
    }
    if (text.startsWith('<?', lt)) {
      const e = text.indexOf('?>', lt + 2);
      pos = e < 0 || e + 2 > to ? to : e + 2;
      continue;
    }
    if (text.startsWith('<!', lt)) {
      const e = text.indexOf('>', lt + 2);
      pos = e < 0 || e + 1 > to ? to : e + 1;
      continue;
    }
    if (text[lt + 1] === '/') {
      const e = text.indexOf('>', lt + 2);
      pos = e < 0 || e + 1 > to ? to : e + 1;
      continue;
    }
    const tagEnd = findTagEndU16(text, lt);
    if (tagEnd < 0 || tagEnd > to) break;
    const open = text.slice(lt, tagEnd);
    const m = /^<([A-Za-z_][\w.:-]*)/.exec(open);
    if (!m || !m[1]) { pos = tagEnd; continue; }
    const name = m[1];
    const selfClosing = /\/\s*>$/.test(open);
    if (selfClosing) {
      nodes.push({ name, local: xmlLocalName(name), start: lt, openEnd: tagEnd, contentStart: tagEnd, contentEnd: tagEnd, end: tagEnd, selfClosing: true, text: '', children: [] });
      pos = tagEnd;
      continue;
    }
    let scan = tagEnd;
    let nest = 1;
    let contentEnd = -1;
    let closeEnd = -1;
    while (scan < to) {
      const nextLt = text.indexOf('<', scan);
      if (nextLt < 0 || nextLt >= to) break;
      if (text.startsWith('<!--', nextLt)) {
        const e = text.indexOf('-->', nextLt + 4);
        scan = e < 0 || e + 3 > to ? to : e + 3;
        continue;
      }
      if (text.startsWith('<![CDATA[', nextLt)) {
        const e = text.indexOf(']]>', nextLt + 9);
        scan = e < 0 || e + 3 > to ? to : e + 3;
        continue;
      }
      if (text.startsWith('<?', nextLt)) {
        const e = text.indexOf('?>', nextLt + 2);
        scan = e < 0 || e + 2 > to ? to : e + 2;
        continue;
      }
      if (text.startsWith('<!', nextLt)) {
        const e = text.indexOf('>', nextLt + 2);
        scan = e < 0 || e + 1 > to ? to : e + 1;
        continue;
      }
      const te = findTagEndU16(text, nextLt);
      if (te < 0 || te > to) break;
      const tag = text.slice(nextLt, te);
      if (tag[1] === '/') {
        const cm = /^<\/([A-Za-z_][\w.:-]*)/.exec(tag);
        if (cm && cm[1] === name) {
          nest--;
          if (nest === 0) { contentEnd = nextLt; closeEnd = te; break; }
        }
      } else {
        const om = /^<([A-Za-z_][\w.:-]*)/.exec(tag);
        if (om && om[1] === name && !/\/\s*>$/.test(tag)) nest++;
      }
      scan = te;
    }
    if (contentEnd < 0) {
      const children = parseXmlNodes(clean, tagEnd, to, depth + 1);
      nodes.push({ name, local: xmlLocalName(name), start: lt, openEnd: tagEnd, contentStart: tagEnd, contentEnd: to, end: to, selfClosing: false, text: text.slice(tagEnd, to), children });
      break;
    }
    const children = parseXmlNodes(clean, tagEnd, contentEnd, depth + 1);
    nodes.push({ name, local: xmlLocalName(name), start: lt, openEnd: tagEnd, contentStart: tagEnd, contentEnd, end: closeEnd, selfClosing: false, text: text.slice(tagEnd, contentEnd), children });
    pos = closeEnd;
  }
  return nodes;
}

function walkXmlNodes(nodes: XmlNode[], visit: (node: XmlNode) => void): void {
  for (const node of nodes) {
    visit(node);
    if (node.children.length > 0) walkXmlNodes(node.children, visit);
  }
}

/** Convert an XML node into a structured ParsedField with exact byte spans. */
function xmlNodeToField(clean: CleanText, node: XmlNode, nameOverride?: string, depth = 0): ParsedField {
  const hasChildren = node.children.length > 0 && depth < 10;
  const s = !hasChildren && !node.selfClosing
    ? spanU16(clean, node.contentStart, node.contentEnd)
    : spanU16(clean, node.start, node.end);
  const text = node.text.trim();
  const children = hasChildren
    ? node.children.slice(0, 128).map((child) => xmlNodeToField(clean, child, undefined, depth + 1))
    : undefined;
  const shown = text.length > 120 ? text.slice(0, 120) + '...' : text;
  return {
    name: nameOverride ?? node.local,
    value: text,
    displayValue: hasChildren ? `<${node.local}>` : node.selfClosing ? `<${node.local}/>` : (shown || `<${node.local}/>`),
    offset: s.offset,
    length: s.length,
    children,
  };
}

function xmlLeafField(clean: CleanText, node: XmlNode, name: string): ParsedField {
  const s = spanU16(clean, node.contentStart, node.contentEnd);
  const text = node.text.trim();
  return { name, value: text, displayValue: text, offset: s.offset, length: s.length };
}

/** NETCONF operation tags (RFC 6242 Section 7). */
const NETCONF_OPERATIONS = [
  'get', 'get-config', 'edit-config', 'copy-config', 'delete-config',
  'commit', 'lock', 'unlock', 'close-session', 'kill-session',
  'discard-changes', 'validate', 'create-subscription',
];

/**
 * NETCONF parser (TCP 830). Returns null unless the cleaned stream looks
 * like an XML document (first visible character '<').
 */
export function parseNETCONF(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 4) return null;
  const startOffset = reader.absoluteOffset;
  const bytes = reader.readRemaining();
  const clean = buildCleanText(bytes, startOffset);
  const text = clean.text.trimStart();
  if (!text.startsWith('<')) return null;

  const fields: ParsedField[] = [];
  let summary: string;

  // 1. Framing mode (RFC 6242 1.0 EOM vs 1.1 chunked).
  if (clean.framing.kind !== null) {
    const kind = clean.framing.kind === 'chunked'
      ? 'Chunked Framing (RFC 6242 1.1)'
      : 'End-of-Message Framing (RFC 6242 1.0, ]]>]]>)';
    fields.push({
      name: 'Framing Mode',
      value: kind,
      displayValue: kind,
      offset: clean.framing.offset,
      length: clean.framing.length,
    });
  }

  // 2. XML declaration (<?xml ... ?>).
  const decl = /<\?xml[\s\S]*?\?>/gd.exec(clean.text);
  if (decl) {
    const s = spanMatch(clean, decl);
    fields.push({ name: 'XML Declaration', value: decl[0], displayValue: decl[0], offset: s.offset, length: s.length });
  }

  // 3. Root element (<hello> / <rpc> / <rpc-reply> / <rpc-error> /
  //    <notification>), with optional namespace prefixes like <nc:rpc>.
  const rootRe = /<([A-Za-z][\w.-]*(?::[\w.-]+)?)[\s/>]/gd;
  let rootMatch: RegExpExecArray | null = null;
  let rootScan: RegExpExecArray | null = rootRe.exec(clean.text);
  while (rootScan !== null) {
    const tag = rootScan[1];
    if (tag !== undefined && !tag.startsWith('?') && tag !== 'xml') { rootMatch = rootScan; break; }
    rootScan = rootRe.exec(clean.text);
  }
  let rootName = 'XML';
  if (rootMatch) {
    const tag = rootMatch[1];
    if (tag !== undefined) {
      rootName = tag;
      const s = spanMatch(clean, rootMatch);
      fields.push({ name: 'Root Element', value: rootName, displayValue: '<' + rootName + '>', offset: s.offset, length: s.length });
    }
  }

  // 4. message-id attribute (exact byte offsets of the value).
  const msgId = /message-id\s*=\s*"([^"]*)"/gd.exec(clean.text);
  let messageId: string | undefined;
  if (msgId) {
    messageId = msgId[1] ?? '';
    const s = spanGroup(clean, msgId, 1);
    fields.push({ name: 'Message ID', value: messageId, displayValue: messageId, offset: s.offset, length: s.length });
  }

  // 5. xmlns declarations (exact offsets, first 8).
  const xmlnsRe = /xmlns(?::([\w.-]+))?\s*=\s*"([^"]*)"/gd;
  const xmlnsMatches: RegExpExecArray[] = [];
  let xm: RegExpExecArray | null = xmlnsRe.exec(clean.text);
  while (xm !== null) {
    xmlnsMatches.push(xm);
    if (xmlnsMatches.length >= 8) break;
    xm = xmlnsRe.exec(clean.text);
  }
  if (xmlnsMatches.length > 0) {
    const firstXmlns = xmlnsMatches[0];
    if (firstXmlns) {
      const firstSpan = spanGroup(clean, firstXmlns, 2);
      fields.push({
        name: 'XML Namespaces',
        value: xmlnsMatches.length,
        displayValue: xmlnsMatches.length + ' xmlns declaration(s), first: ' + (firstXmlns[2] ?? ''),
        offset: firstSpan.offset,
        length: firstSpan.length,
        children: xmlnsMatches.map((x) => {
          const uri = x[2] ?? '';
          const uriSpan = spanGroup(clean, x, 2);
          const prefix = x[1];
          return {
            name: prefix ? 'xmlns:' + prefix : 'xmlns',
            value: uri,
            displayValue: uri,
            offset: uriSpan.offset,
            length: uriSpan.length,
          };
        }),
      });
    }
  }

  // 6. Session ID (<hello>).
  const sess = /<(?:[A-Za-z][\w.-]*:)?session-id(?:\s[^>]*)?>([^<]*)<\//gd.exec(clean.text);
  if (sess) {
    const sessionId = sess[1] ?? '';
    const s = spanGroup(clean, sess, 1);
    fields.push({ name: 'Session ID', value: sessionId, displayValue: sessionId, offset: s.offset, length: s.length });
  }

  // 7. Capabilities (<hello> / <capabilities>).
  const capRe = /<(?:[A-Za-z][\w.-]*:)?capability(?:\s[^>]*)?>([^<]*)<\//gd;
  const caps: RegExpExecArray[] = [];
  let cm: RegExpExecArray | null = capRe.exec(clean.text);
  while (cm !== null) {
    caps.push(cm);
    cm = capRe.exec(clean.text);
  }
  if (caps.length > 0) {
    const firstCap = caps[0];
    if (firstCap) {
      const firstSpan = spanMatch(clean, firstCap);
      fields.push({
        name: 'Capabilities',
        value: caps.length,
        displayValue: caps.length + ' capability(ies) advertised',
        offset: firstSpan.offset,
        length: firstSpan.length,
        children: caps.map((c) => {
          const uri = c[1] ?? '';
          const uriSpan = spanGroup(clean, c, 1);
          return {
            name: 'Capability',
            value: uri,
            displayValue: uri,
            offset: uriSpan.offset,
            length: uriSpan.length,
          };
        }),
      });
    }
  }

  // 8. Operations (<get>, <get-config>, <edit-config>, ...), including
  //    namespace-prefixed tags (<nc:get-config>) and self-closing tags
  //    (<get/>). The span covers the complete opening tag, / > included.
  const opRe = new RegExp('<((?:[A-Za-z][\\w.-]*:)?)(' + NETCONF_OPERATIONS.join('|') + ')(?=[\\s/>])', 'gd');
  let firstOp = '';
  let opMatch: RegExpExecArray | null = opRe.exec(clean.text);
  while (opMatch !== null && fields.length < 32) {
    const op = opMatch[2];
    if (op !== undefined) {
      if (!firstOp) firstOp = op;
      const tagEnd = findTagEndU16(clean.text, opMatch.index);
      const s = tagEnd > opMatch.index
        ? spanU16(clean, opMatch.index, tagEnd)
        : spanMatch(clean, opMatch);
      fields.push({ name: 'Operation', value: op, displayValue: '<' + op + '>', offset: s.offset, length: s.length });
    }
    opMatch = opRe.exec(clean.text);
  }

  // 9. <ok/> reply.
  const ok = /<(?:[A-Za-z][\w.-]*:)?ok\s*\/>/gd.exec(clean.text);
  if (ok) {
    const s = spanMatch(clean, ok);
    fields.push({ name: 'Reply', value: 'ok', displayValue: '<ok/>', offset: s.offset, length: s.length });
  }

  // 10. <data> content (rpc-reply). The span covers the whole element from
  //     the opening <data...> through the closing </data> (or prefixed
  //     </nc:data>), and the child gives the exact content byte span.
  const data = /<((?:[A-Za-z][\w.-]*:)?)data(?:\s[^>]*)?>([\s\S]*?)<\/((?:[A-Za-z][\w.-]*:)?)data\s*>/gd.exec(clean.text);
  if (data) {
    const dataContent = data[2] ?? '';
    const s = spanMatch(clean, data);
    const contentSpan = spanGroup(clean, data, 2);
    fields.push({
      name: 'Data',
      value: dataContent,
      displayValue: dataContent.length > 120 ? dataContent.slice(0, 120) + '...' : dataContent,
      offset: s.offset,
      length: s.length,
      children: [
        { name: 'Data Content', value: dataContent, displayValue: contentSpan.length + ' bytes', offset: contentSpan.offset, length: contentSpan.length },
      ],
    });
  }

  // 11. rpc-error fields (error-type / error-tag / error-message / error-app-tag /
  //     error-path / bad-element / ...).
  const errorRe = /<(?:[A-Za-z][\w.-]*:)?(error-type|error-tag|error-severity|error-message|error-app-tag|error-path|bad-element)(?:\s[^>]*)?>([^<]*)<\//gd;
  let em: RegExpExecArray | null = errorRe.exec(clean.text);
  while (em !== null && fields.length < 64) {
    const errorName = em[1] ?? '';
    const errorValue = em[2] ?? '';
    const s = spanGroup(clean, em, 2);
    fields.push({ name: 'RPC Error ' + errorName, value: errorValue, displayValue: errorValue, offset: s.offset, length: s.length });
    em = errorRe.exec(clean.text);
  }

  // 12. Structured XML content: <error-info> children, <edit-config> children
  //     (<target>/<default-operation>/<error-option>/<config>) and
  //     <notification> (<eventTime> + event content node tree).
  const xmlTree = parseXmlNodes(clean, 0, clean.text.length);
  const errorInfos: XmlNode[] = [];
  const editConfigs: XmlNode[] = [];
  const notifications: XmlNode[] = [];
  walkXmlNodes(xmlTree, (node) => {
    if (node.local === 'error-info') errorInfos.push(node);
    else if (node.local === 'edit-config') editConfigs.push(node);
    else if (node.local === 'notification') notifications.push(node);
  });
  for (const node of errorInfos.slice(0, 8)) {
    const s = spanU16(clean, node.start, node.end);
    const childFields = node.children.slice(0, 32).map((child) => xmlNodeToField(clean, child));
    const value = node.text.trim();
    fields.push({
      name: 'RPC Error error-info',
      value,
      displayValue: childFields.length > 0 ? childFields.length + ' child element(s)' : value,
      offset: s.offset,
      length: s.length,
      children: childFields.length > 0 ? childFields : undefined,
    });
    for (const child of node.children.slice(0, 32)) {
      const cs = spanU16(clean, child.contentStart, child.contentEnd);
      const text = child.text.trim();
      fields.push({ name: 'RPC Error ' + child.local, value: text, displayValue: text, offset: cs.offset, length: cs.length });
    }
  }
  for (const ec of editConfigs.slice(0, 4)) {
    for (const child of ec.children.slice(0, 64)) {
      if (child.local === 'target') {
        fields.push(xmlNodeToField(clean, child, 'Edit-Config Target'));
      } else if (child.local === 'default-operation') {
        fields.push(xmlLeafField(clean, child, 'Edit-Config Default Operation'));
      } else if (child.local === 'error-option') {
        fields.push(xmlLeafField(clean, child, 'Edit-Config Error Option'));
      } else if (child.local === 'config') {
        fields.push(xmlNodeToField(clean, child, 'Edit-Config Config'));
      }
    }
  }
  for (const notif of notifications.slice(0, 4)) {
    for (const child of notif.children.slice(0, 64)) {
      if (child.local === 'eventTime') {
        fields.push(xmlLeafField(clean, child, 'Notification Event Time'));
      } else {
        const nodeField = xmlNodeToField(clean, child);
        // Keep the event node itself (exact tag name) as a child so both
        // generic `Notification Event: <tag>` lookups and direct tag lookups work.
        fields.push({
          ...nodeField,
          name: 'Notification Event: ' + child.local,
          value: child.local,
          displayValue: '<' + child.local + '>',
          children: [nodeField],
        });
      }
    }
  }

  summary = 'NETCONF <' + rootName + '>';
  if (firstOp) summary += ', Operation: <' + firstOp + '>';
  if (messageId !== undefined) summary += ', MsgID: ' + messageId;
  if (ok) summary += ', <ok/>';

  const totalLength = bytes.length;

  return {
    id: 'netconf_' + startOffset,
    protocol: 'NETCONF',
    layerCategory: 'Application',
    summary,
    headerLength: totalLength,
    offset: startOffset,
    length: totalLength,
    fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_netconf_message',
    color: '#0d9488',
  };
}

// Registration.
registry.register('netconf', parseNETCONF, ['netconf-xml', 'network configuration protocol']);
registry.registerTcpPort(830, 'netconf'); // NETCONF over SSH
