// Regression tests for the NETCONF audit fixes (audit-phase4 findings section 5):
// prefixed operation tags, full <data> spans, non-BMP (emoji) UTF-8 byte
// offsets, RFC 6242 chunked framing by declared chunk length (including a fake
// \n#08\n marker inside data), self-closing operation spans, and exact
// capture-group spans for message-id/xmlns/capability/session-id.
import { describe, expect, it } from 'vitest';
import { bytesToHex, decodePacket, type ParsedField, type ParsedLayer } from '../engine';
import { SAMPLE_PACKETS } from '../data/samples';
import '../parsers';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text);
}

function byteLen(text: string): number {
  return bytesOf(text).length;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Build an RFC 6242 1.1 chunked message: \n#<n>\n + bytes per chunk + \n##\n. */
function chunked(...chunks: (string | Uint8Array)[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const chunk of chunks) {
    const data = typeof chunk === 'string' ? bytesOf(chunk) : chunk;
    parts.push(bytesOf('\n#' + data.length + '\n'), data);
  }
  parts.push(bytesOf('\n##\n'));
  return concat(...parts);
}

function decodeNetconf(bytes: Uint8Array) {
  return decodePacket(bytesToHex(bytes), { startProtocol: 'netconf' });
}

function allFields(fields: ParsedField[]): ParsedField[] {
  const out: ParsedField[] = [];
  for (const f of fields) {
    out.push(f);
    if (f.children) out.push(...allFields(f.children));
  }
  return out;
}

function fieldsNamed(layer: ParsedLayer, name: string): ParsedField[] {
  return allFields(layer.fields).filter((f) => f.name === name);
}

function fieldNamed(layer: ParsedLayer, name: string): ParsedField {
  const hit = fieldsNamed(layer, name)[0];
  if (!hit) throw new Error('missing NETCONF field: ' + name);
  return hit;
}

/** Raw bytes covered by a field (absolute offsets into the decoded packet). */
function rawSlice(bytes: Uint8Array, field: ParsedField): string {
  return decoder.decode(bytes.subarray(field.offset, field.offset + field.length));
}

function netconfLayer(bytes: Uint8Array): { decoded: ReturnType<typeof decodePacket>; layer: ParsedLayer } {
  const decoded = decodeNetconf(bytes);
  expect(decoded.error).toBeFalsy();
  const layer = decoded.layers[0];
  expect(layer?.protocol).toBe('NETCONF');
  expect(layer?.docKey).toBe('cd_feature_netconf_message');
  if (!layer) throw new Error('missing NETCONF layer');
  return { decoded, layer };
}

function assertBounds(bytes: Uint8Array, layer: ParsedLayer): void {
  for (const f of allFields(layer.fields)) {
    expect(f.offset, f.name + ' offset').toBeGreaterThanOrEqual(0);
    expect(f.length, f.name + ' length').toBeGreaterThanOrEqual(0);
    expect(f.offset + f.length, f.name + ' end').toBeLessThanOrEqual(bytes.length);
    if (f.displayValue !== undefined) {
      expect(f.displayValue, f.name + ' displayValue').not.toContain('undefined');
      expect(f.displayValue, f.name + ' displayValue').not.toContain('NaN');
    }
  }
}

describe('NETCONF audit fixes', () => {
  it('matches namespace-prefixed operation tags (<nc:get-config>) and spans the full tag', () => {
    const xml = '<nc:rpc xmlns:nc="urn:ietf:params:xml:ns:netconf:base:1.0" message-id="7"><nc:get-config><nc:source><nc:running/></nc:source></nc:get-config></nc:rpc>';
    const bytes = concat(bytesOf(xml), bytesOf(']]>]]>'));
    const { layer } = netconfLayer(bytes);
    assertBounds(bytes, layer);

    const root = fieldNamed(layer, 'Root Element');
    expect(root.value).toBe('nc:rpc');
    expect(root.offset).toBe(0);

    const ops = fieldsNamed(layer, 'Operation');
    expect(ops.map((o) => o.value)).toEqual(['get-config']);
    const op = ops[0]!;
    expect(op.displayValue).toBe('<get-config>');
    expect(op.offset).toBe(byteLen('<nc:rpc xmlns:nc="urn:ietf:params:xml:ns:netconf:base:1.0" message-id="7">'));
    expect(op.length).toBe(byteLen('<nc:get-config>'));
    expect(rawSlice(bytes, op)).toBe('<nc:get-config>');

    const msgId = fieldNamed(layer, 'Message ID');
    expect(msgId.value).toBe('7');
    expect(msgId.offset).toBe(byteLen('<nc:rpc xmlns:nc="urn:ietf:params:xml:ns:netconf:base:1.0" message-id="'));
    expect(rawSlice(bytes, msgId)).toBe('7');

    expect(layer.summary).toContain('NETCONF <nc:rpc>');
    expect(layer.summary).toContain('Operation: <get-config>');
    expect(layer.summary).toContain('MsgID: 7');
  });

  it('covers the complete <data> element span and exact content span (plain and prefixed)', () => {
    const inner = '<interfaces><interface><name>eth0</name></interface></interfaces>';
    const xml = '<rpc-reply message-id="2" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><data>' + inner + '</data></rpc-reply>';
    const bytes = concat(bytesOf(xml), bytesOf(']]>]]>'));
    const { layer } = netconfLayer(bytes);
    assertBounds(bytes, layer);

    const dataStart = byteLen('<rpc-reply message-id="2" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">');
    const data = fieldNamed(layer, 'Data');
    expect(data.offset).toBe(dataStart);
    expect(data.length).toBe(byteLen('<data>' + inner + '</data>'));
    expect(rawSlice(bytes, data)).toBe('<data>' + inner + '</data>');
    expect(data.value).toBe(inner);

    const content = fieldNamed(layer, 'Data Content');
    expect(content.offset).toBe(dataStart + byteLen('<data>'));
    expect(content.length).toBe(byteLen(inner));
    expect(rawSlice(bytes, content)).toBe(inner);
    expect(content.value).toBe(inner);

    // Prefixed <nc:data>...</nc:data>.
    const pxml = '<nc:rpc-reply xmlns:nc="urn:ietf:params:xml:ns:netconf:base:1.0"><nc:data><x/></nc:data></nc:rpc-reply>';
    const pbytes = concat(bytesOf(pxml), bytesOf(']]>]]>'));
    const p = netconfLayer(pbytes);
    assertBounds(pbytes, p.layer);
    const pDataStart = byteLen('<nc:rpc-reply xmlns:nc="urn:ietf:params:xml:ns:netconf:base:1.0">');
    const pData = fieldNamed(p.layer, 'Data');
    expect(pData.offset).toBe(pDataStart);
    expect(rawSlice(pbytes, pData)).toBe('<nc:data><x/></nc:data>');
    expect(pData.value).toBe('<x/>');
    const pContent = fieldNamed(p.layer, 'Data Content');
    expect(pContent.offset).toBe(pDataStart + byteLen('<nc:data>'));
    expect(rawSlice(pbytes, pContent)).toBe('<x/>');
  });

  it('maps non-BMP characters (emoji) before converting regex indices to UTF-8 byte offsets', () => {
    const emoji = '\u{1F600}';
    const xml = '<rpc-reply message-id="1"><data>' + emoji + '</data><error-tag>bad</error-tag><error-message>' + emoji + ' boom</error-message></rpc-reply>';
    const bytes = concat(bytesOf(xml), bytesOf(']]>]]>'));
    const { layer } = netconfLayer(bytes);
    assertBounds(bytes, layer);

    const dataStart = byteLen('<rpc-reply message-id="1">');
    const data = fieldNamed(layer, 'Data');
    expect(data.offset).toBe(dataStart);
    expect(data.length).toBe(byteLen('<data>') + 4 + byteLen('</data>'));
    expect(rawSlice(bytes, data)).toBe('<data>' + emoji + '</data>');
    expect(data.value).toBe(emoji);

    const content = fieldNamed(layer, 'Data Content');
    expect(content.offset).toBe(dataStart + byteLen('<data>'));
    expect(content.length).toBe(4);
    expect(rawSlice(bytes, content)).toBe(emoji);
    expect(content.value).toBe(emoji);

    // Fields after the emoji must not shift by one per non-BMP character.
    const errTag = fieldNamed(layer, 'RPC Error error-tag');
    expect(errTag.value).toBe('bad');
    expect(errTag.offset).toBe(dataStart + byteLen('<data>' + emoji + '</data><error-tag>'));
    expect(errTag.length).toBe(3);
    expect(rawSlice(bytes, errTag)).toBe('bad');

    const errMsg = fieldNamed(layer, 'RPC Error error-message');
    expect(errMsg.value).toBe(emoji + ' boom');
    expect(errMsg.offset).toBe(dataStart + byteLen('<data>' + emoji + '</data><error-tag>bad</error-tag><error-message>'));
    expect(errMsg.length).toBe(byteLen(emoji + ' boom'));
    expect(rawSlice(bytes, errMsg)).toBe(emoji + ' boom');

    const msgId = fieldNamed(layer, 'Message ID');
    expect(msgId.value).toBe('1');
    expect(rawSlice(bytes, msgId)).toBe('1');

    // A match that starts after a non-BMP attribute value: message-id and the
    // operation tag must not drift by one code unit per emoji.
    const attrXml = '<rpc note="' + emoji + '" message-id="11"><get/></rpc>';
    const attrBytes = concat(bytesOf(attrXml), bytesOf(']]>]]>'));
    const attr = netconfLayer(attrBytes);
    assertBounds(attrBytes, attr.layer);
    const attrMsgId = fieldNamed(attr.layer, 'Message ID');
    expect(attrMsgId.value).toBe('11');
    expect(attrMsgId.offset).toBe(byteLen('<rpc note="' + emoji + '" message-id="'));
    expect(attrMsgId.length).toBe(2);
    expect(rawSlice(attrBytes, attrMsgId)).toBe('11');
    const attrOp = fieldNamed(attr.layer, 'Operation');
    expect(attrOp.offset).toBe(byteLen('<rpc note="' + emoji + '" message-id="11">'));
    expect(rawSlice(attrBytes, attrOp)).toBe('<get/>');

    // Exact audit scenario: <data>emoji<get/></data> in raw bytes.
    const mini = bytesOf('<data>' + emoji + '<get/></data>');
    const miniDecoded = netconfLayer(mini);
    assertBounds(mini, miniDecoded.layer);
    const miniData = fieldNamed(miniDecoded.layer, 'Data');
    expect(miniData.offset).toBe(0);
    expect(miniData.length).toBe(23);
    expect(rawSlice(mini, miniData)).toBe('<data>' + emoji + '<get/></data>');
    const miniContent = fieldNamed(miniDecoded.layer, 'Data Content');
    expect(miniContent.offset).toBe(6);
    expect(miniContent.length).toBe(10);
    expect(rawSlice(mini, miniContent)).toBe(emoji + '<get/>');
    const miniOp = fieldNamed(miniDecoded.layer, 'Operation');
    expect(miniOp.offset).toBe(10);
    expect(miniOp.length).toBe(6);
    expect(rawSlice(mini, miniOp)).toBe('<get/>');
  });

  it('includes /> and the complete opening tag (attributes, quoted >) in operation spans', () => {
    const xml = '<rpc message-id="9"><get/><lock/><get-config/></rpc>';
    const bytes = concat(bytesOf(xml), bytesOf(']]>]]>'));
    const { layer } = netconfLayer(bytes);
    assertBounds(bytes, layer);

    const ops = fieldsNamed(layer, 'Operation');
    expect(ops.map((o) => o.value)).toEqual(['get', 'lock', 'get-config']);
    const tags = ['<get/>', '<lock/>', '<get-config/>'];
    let at = byteLen('<rpc message-id="9">');
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      const tag = tags[i]!;
      expect(op.offset, tag).toBe(at);
      expect(op.length, tag).toBe(byteLen(tag));
      expect(rawSlice(bytes, op), tag).toBe(tag);
      at += byteLen(tag);
    }

    // Non-self-closing operation with attributes: full opening tag, including a
    // '>' inside a quoted attribute value.
    const attrXml = '<rpc message-id="10"><get-config xmlns="urn:x" filter="a>b"><source><running/></source></get-config></rpc>';
    const attrBytes = concat(bytesOf(attrXml), bytesOf(']]>]]>'));
    const attr = netconfLayer(attrBytes);
    assertBounds(attrBytes, attr.layer);
    const attrOp = fieldNamed(attr.layer, 'Operation');
    const attrTag = '<get-config xmlns="urn:x" filter="a>b">';
    expect(attrOp.value).toBe('get-config');
    expect(attrOp.offset).toBe(byteLen('<rpc message-id="10">'));
    expect(attrOp.length).toBe(byteLen(attrTag));
    expect(rawSlice(attrBytes, attrOp)).toBe(attrTag);
  });

  it('locates capture groups by match indices even when the value repeats earlier in the match', () => {
    // message-id="id": the old m[0].indexOf("id") matched the "id" at the end of
    // the attribute name "message-id" instead of the quoted value.
    const rpcXml = '<rpc message-id="id" xmlns="urn:message-id"><get/></rpc>';
    const rpcBytes = concat(bytesOf(rpcXml), bytesOf(']]>]]>'));
    const rpc = netconfLayer(rpcBytes);
    assertBounds(rpcBytes, rpc.layer);
    const msgId = fieldNamed(rpc.layer, 'Message ID');
    expect(msgId.value).toBe('id');
    expect(msgId.offset).toBe(byteLen('<rpc message-id="'));
    expect(msgId.length).toBe(2);
    expect(rawSlice(rpcBytes, msgId)).toBe('id');
    const xmlnsChild = allFields(rpc.layer.fields).find((f) => f.name === 'xmlns');
    expect(xmlnsChild).toBeDefined();
    expect(xmlnsChild!.value).toBe('urn:message-id');
    expect(xmlnsChild!.offset).toBe(byteLen('<rpc message-id="id" xmlns="'));
    expect(rawSlice(rpcBytes, xmlnsChild!)).toBe('urn:message-id');
    expect(fieldNamed(rpc.layer, 'XML Namespaces').offset).toBe(xmlnsChild!.offset);
    expect(fieldNamed(rpc.layer, 'XML Namespaces').length).toBe(byteLen('urn:message-id'));

    // capability value repeats the tag name; session-id value repeats its name.
    const helloXml = '<hello xmlns="urn:message-id"><capabilities><capability>capability</capability></capabilities><session-id>session-id</session-id></hello>';
    const helloBytes = concat(bytesOf(helloXml), bytesOf(']]>]]>'));
    const hello = netconfLayer(helloBytes);
    assertBounds(helloBytes, hello.layer);
    const cap = fieldNamed(hello.layer, 'Capability');
    expect(cap.value).toBe('capability');
    expect(cap.offset).toBe(byteLen('<hello xmlns="urn:message-id"><capabilities><capability>'));
    expect(cap.length).toBe(byteLen('capability'));
    expect(rawSlice(helloBytes, cap)).toBe('capability');
    const sess = fieldNamed(hello.layer, 'Session ID');
    expect(sess.value).toBe('session-id');
    expect(sess.offset).toBe(byteLen('<hello xmlns="urn:message-id"><capabilities><capability>capability</capability></capabilities><session-id>'));
    expect(sess.length).toBe(byteLen('session-id'));
    expect(rawSlice(helloBytes, sess)).toBe('session-id');
  });

  it('parses RFC 6242 chunked framing and keeps absolute raw-byte offsets', () => {
    const xml = '<rpc-reply message-id="5" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><data><ok/></data></rpc-reply>';
    const bytes = chunked(xml);
    const { layer } = netconfLayer(bytes);
    assertBounds(bytes, layer);

    const header = '\n#' + byteLen(xml) + '\n';
    const framing = fieldNamed(layer, 'Framing Mode');
    expect(framing.displayValue).toContain('Chunked');
    expect(framing.offset).toBe(0);
    expect(framing.length).toBe(byteLen(header));
    expect(rawSlice(bytes, framing)).toBe(header);

    const msgId = fieldNamed(layer, 'Message ID');
    expect(msgId.offset).toBe(byteLen(header) + byteLen('<rpc-reply message-id="'));
    expect(msgId.length).toBe(1);
    expect(rawSlice(bytes, msgId)).toBe('5');

    const data = fieldNamed(layer, 'Data');
    expect(data.offset).toBe(byteLen(header) + byteLen('<rpc-reply message-id="5" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">'));
    expect(rawSlice(bytes, data)).toBe('<data><ok/></data>');
    expect(data.value).toBe('<ok/>');

    const reply = fieldNamed(layer, 'Reply');
    expect(reply.value).toBe('ok');
    expect(rawSlice(bytes, reply)).toBe('<ok/>');
    expect(layer.summary).toContain('NETCONF <rpc-reply>');
  });

  it('skips exactly the declared chunk length so a literal \\n#08\\n inside data is preserved', () => {
    const prefix = '<rpc-reply message-id="6"><data>alpha';
    const fakeMarker = '\n#08\n';
    const xml = prefix + fakeMarker + 'beta</data></rpc-reply>';
    const all = bytesOf(xml);
    // Split the XML into two chunks with the fake marker wholly inside chunk 2.
    const splitAt = 20;
    const chunk1 = all.subarray(0, splitAt);
    const chunk2 = all.subarray(splitAt);
    const bytes = chunked(chunk1, chunk2);
    const { layer } = netconfLayer(bytes);
    assertBounds(bytes, layer);

    const header1 = '\n#' + chunk1.length + '\n';
    const header2 = '\n#' + chunk2.length + '\n';
    const expectedContent = 'alpha' + fakeMarker + 'beta';
    const content = fieldNamed(layer, 'Data Content');
    expect(content.value).toBe(expectedContent);
    expect(content.offset).toBe(byteLen(header1) + splitAt + byteLen(header2) + (byteLen(prefix) - byteLen('alpha') - splitAt));
    expect(content.length).toBe(byteLen(expectedContent));
    expect(rawSlice(bytes, content)).toBe(expectedContent);

    const data = fieldNamed(layer, 'Data');
    expect(data.offset).toBe(byteLen(header1) + splitAt + byteLen(header2) + (byteLen('<rpc-reply message-id="6">') - splitAt));
    expect(rawSlice(bytes, data)).toBe('<data>' + expectedContent + '</data>');

    // The real first header is at byte 0; the fake marker never becomes framing.
    const framing = fieldNamed(layer, 'Framing Mode');
    expect(framing.offset).toBe(0);
    expect(framing.length).toBe(byteLen(header1));
    const msgId = fieldNamed(layer, 'Message ID');
    expect(msgId.value).toBe('6');
    expect(rawSlice(bytes, msgId)).toBe('6');

    // Also split exactly at the fake marker so chunk 2's data begins with
    // \n#08\n (which would be mistaken for a chunk header by a naive scanner).
    const chunk1b = all.subarray(0, byteLen(prefix));
    const chunk2b = all.subarray(byteLen(prefix));
    const bytesB = chunked(chunk1b, chunk2b);
    const b = netconfLayer(bytesB);
    assertBounds(bytesB, b.layer);
    const header1b = '\n#' + chunk1b.length + '\n';
    const header2b = '\n#' + chunk2b.length + '\n';
    const contentB = fieldNamed(b.layer, 'Data Content');
    expect(contentB.value).toBe(expectedContent);
    expect(contentB.offset).toBe(byteLen(header1b) + byteLen(prefix) - byteLen('alpha'));
    // The raw span starts in chunk 1 and ends in chunk 2, so it includes the
    // real second chunk header between "alpha" and "\n#08\nbeta".
    expect(contentB.length).toBe(byteLen('alpha') + byteLen(header2b) + byteLen(fakeMarker + 'beta'));
    expect(rawSlice(bytesB, contentB)).toBe('alpha' + header2b + fakeMarker + 'beta');
  });

  it('does not strip \\n#08\\n inside plain (non-chunked) EOM-framed XML data', () => {
    const xml = '<rpc-reply message-id="1"><data>a\n#08\nb</data></rpc-reply>';
    const bytes = concat(bytesOf(xml), bytesOf(']]>]]>'));
    const { layer } = netconfLayer(bytes);
    assertBounds(bytes, layer);
    const framing = fieldNamed(layer, 'Framing Mode');
    expect(framing.displayValue).toContain('End-of-Message');
    expect(rawSlice(bytes, framing)).toBe(']]>]]>');
    const content = fieldNamed(layer, 'Data Content');
    expect(content.value).toBe('a\n#08\nb');
    expect(content.length).toBe(byteLen('a\n#08\nb'));
    expect(rawSlice(bytes, content)).toBe('a\n#08\nb');
    const data = fieldNamed(layer, 'Data');
    expect(rawSlice(bytes, data)).toBe('<data>a\n#08\nb</data>');
  });

  it('keeps correct offsets when a multi-byte emoji is split across chunks', () => {
    const emoji = '\u{1F600}';
    const prefix = '<rpc-reply message-id="4"><data>';
    const xml = prefix + emoji + '</data></rpc-reply>';
    const all = bytesOf(xml);
    // Split inside the 4-byte UTF-8 sequence: 2 bytes in chunk 1, 2 in chunk 2.
    const splitAt = byteLen(prefix) + 2;
    const chunk1 = all.subarray(0, splitAt);
    const chunk2 = all.subarray(splitAt);
    const bytes = chunked(chunk1, chunk2);
    const { layer } = netconfLayer(bytes);
    assertBounds(bytes, layer);

    const header1 = '\n#' + chunk1.length + '\n';
    const header2 = '\n#' + chunk2.length + '\n';
    const content = fieldNamed(layer, 'Data Content');
    expect(content.value).toBe(emoji);
    expect(content.offset).toBe(byteLen(header1) + byteLen(prefix));
    // Raw span: 2 bytes in chunk 1 + the real chunk-2 header + 2 bytes in chunk 2.
    expect(content.length).toBe(2 + byteLen(header2) + 2);
    const raw = bytes.subarray(content.offset, content.offset + content.length);
    expect(Array.from(raw.subarray(0, 2))).toEqual([0xf0, 0x9f]);
    expect(Array.from(raw.subarray(raw.length - 2))).toEqual([0x98, 0x80]);

    const data = fieldNamed(layer, 'Data');
    expect(data.value).toBe(emoji);
    expect(data.offset).toBe(byteLen(header1) + byteLen(prefix) - byteLen('<data>'));
    expect(data.length).toBe(byteLen('<data>') + 2 + byteLen(header2) + 2 + byteLen('</data>'));
  });

  it('preserves ASCII sample behavior and docKey (get-config RPC and hello)', () => {
    const sample = SAMPLE_PACKETS.find((s) => s.id === 'app-netconf-rpc-get-config');
    expect(sample).toBeDefined();
    const decoded = decodePacket(sample!.hex);
    expect(decoded.error).toBeFalsy();
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'IPv4', 'TCP', 'NETCONF']);
    const layer = decoded.layers[3]!;
    expect(layer.docKey).toBe('cd_feature_netconf_message');
    expect(layer.summary).toContain('NETCONF <rpc>');
    expect(layer.summary).toContain('Operation: <get-config>');
    expect(layer.summary).toContain('MsgID: 101');

    const raw = decoded.rawBytes;
    const op = fieldNamed(layer, 'Operation');
    expect(op.value).toBe('get-config');
    expect(op.displayValue).toBe('<get-config>');
    expect(op.length).toBe(byteLen('<get-config>'));
    expect(rawSlice(raw, op)).toBe('<get-config>');
    expect(op.offset).toBe(layer.offset + byteLen('<rpc message-id="101" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0">'));

    const msgId = fieldNamed(layer, 'Message ID');
    expect(msgId.value).toBe('101');
    expect(msgId.length).toBe(3);
    expect(rawSlice(raw, msgId)).toBe('101');
    expect(msgId.offset).toBe(layer.offset + byteLen('<rpc message-id="'));

    const framing = fieldNamed(layer, 'Framing Mode');
    expect(framing.displayValue).toContain('End-of-Message');
    expect(rawSlice(raw, framing)).toBe(']]>]]>');

    const xmlnsChild = allFields(layer.fields).find((f) => f.name === 'xmlns');
    expect(xmlnsChild).toBeDefined();
    expect(xmlnsChild!.value).toBe('urn:ietf:params:xml:ns:netconf:base:1.0');
    expect(rawSlice(raw, xmlnsChild!)).toBe('urn:ietf:params:xml:ns:netconf:base:1.0');

    const hello = SAMPLE_PACKETS.find((s) => s.id === 'app-netconf-rpc-hello');
    expect(hello).toBeDefined();
    const helloDecoded = decodePacket(hello!.hex);
    const helloLayer = helloDecoded.layers[3]!;
    expect(helloLayer.protocol).toBe('NETCONF');
    expect(helloLayer.docKey).toBe('cd_feature_netconf_message');
    expect(fieldNamed(helloLayer, 'Root Element').displayValue).toBe('<hello>');
    const cap = fieldNamed(helloLayer, 'Capability');
    expect(cap.value).toBe('urn:ietf:params:netconf:base:1.0');
    expect(rawSlice(helloDecoded.rawBytes, cap)).toBe('urn:ietf:params:netconf:base:1.0');
  });

  it('never throws or produces out-of-bounds fields for truncated chunked prefixes', () => {
    const xml = '<rpc-reply message-id="3"><data>\u{1F600}<get/></data></rpc-reply>';
    const full = chunked(xml);
    for (let len = 1; len <= full.length; len++) {
      const prefix = full.subarray(0, len);
      const decoded = decodeNetconf(prefix);
      for (const layer of decoded.layers) {
        expect(layer.offset, 'prefix ' + len).toBeGreaterThanOrEqual(0);
        expect(layer.offset + layer.length, 'prefix ' + len).toBeLessThanOrEqual(decoded.rawBytes.length);
        for (const f of allFields(layer.fields)) {
          expect(f.offset, 'prefix ' + len + ' ' + f.name).toBeGreaterThanOrEqual(0);
          expect(f.length, 'prefix ' + len + ' ' + f.name).toBeGreaterThanOrEqual(0);
          expect(f.offset + f.length, 'prefix ' + len + ' ' + f.name).toBeLessThanOrEqual(decoded.rawBytes.length);
          expect(f.displayValue ?? '', 'prefix ' + len + ' ' + f.name).not.toContain('undefined');
          expect(f.displayValue ?? '', 'prefix ' + len + ' ' + f.name).not.toContain('NaN');
        }
      }
    }
    const { layer } = netconfLayer(full);
    expect(fieldNamed(layer, 'Data Content').value).toBe('\u{1F600}<get/>');
  });
});
