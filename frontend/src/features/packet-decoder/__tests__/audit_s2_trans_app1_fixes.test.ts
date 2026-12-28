// frontend/src/features/packet-decoder/__tests__/audit_s2_trans_app1_fixes.test.ts
// Regression coverage for the Phase-2 fix round 5/8 (transport + application
// tunnels/routing parsers):
//   - tcp.ts: SACK / TCP-AO / TFO option bounding + 4-bit Reserved
//   - ldp.ts: message types/docKeys, Hello flags, A-bit legend, PWid/Gen-PWid
//     FEC, multiple concatenated PDUs
//   - msdp.ts: SA-Request 5-byte value, Sprefix Len on source, type 5 label
//   - sctp.ts: heartbeat padding, I-flag label, T-bit scope, cause TLVs,
//     Host Name / ECN / Cookie
//   - l2tp.ts: v2 data headerLength, hidden AVP, Framing/Bearer capabilities
//   - rip.ts: RFC 2082 Keyed MD5 digest trailer
//   - vxlan.ts: layer length includes payload
//   - bfd.ts: auth section bounded by Length and Auth Len
import { describe, expect, it } from 'vitest';
import {
  bytesToHex,
  calculateCRC32c,
  decodePacket,
  hexToBytes,
} from '../engine';
import type { DecodedPacket, ParsedField } from '../engine';
import { SAMPLE_PACKETS } from '../data/samples';
import '../parsers';

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function u16be(value: number): Uint8Array {
  return new Uint8Array([(value >> 8) & 0xff, value & 0xff]);
}

function u32be(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function findField(fields: ParsedField[], predicate: (field: ParsedField) => boolean): ParsedField | undefined {
  for (const field of fields) {
    if (predicate(field)) return field;
    if (field.children) {
      const hit = findField(field.children, predicate);
      if (hit) return hit;
    }
  }
  return undefined;
}

function findAllFields(fields: ParsedField[], predicate: (field: ParsedField) => boolean): ParsedField[] {
  const out: ParsedField[] = [];
  for (const field of fields) {
    if (predicate(field)) out.push(field);
    if (field.children) out.push(...findAllFields(field.children, predicate));
  }
  return out;
}

function assertBounds(decoded: DecodedPacket): void {
  const checkFields = (fields: ParsedField[], label: string): void => {
    for (const field of fields) {
      expect(Number.isFinite(field.offset), label + ' > ' + field.name + ' offset').toBe(true);
      expect(Number.isFinite(field.length), label + ' > ' + field.name + ' length').toBe(true);
      expect(field.offset, label + ' > ' + field.name + ' offset >= 0').toBeGreaterThanOrEqual(0);
      expect(field.length, label + ' > ' + field.name + ' length >= 0').toBeGreaterThanOrEqual(0);
      expect(field.offset + field.length, label + ' > ' + field.name + ' end <= raw').toBeLessThanOrEqual(decoded.rawBytes.length);
      if (field.children) checkFields(field.children, label + ' > ' + field.name);
    }
  };
  for (const layer of decoded.layers) {
    expect(layer.offset, layer.protocol + ' offset >= 0').toBeGreaterThanOrEqual(0);
    expect(layer.length, layer.protocol + ' length >= 0').toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, layer.protocol + ' end <= raw').toBeLessThanOrEqual(decoded.rawBytes.length);
    checkFields(layer.fields, layer.protocol);
  }
}

function assertTruncationSafe(raw: Uint8Array, startProtocol: string): void {
  for (let len = 1; len <= raw.length; len++) {
    const decoded = decodePacket(bytesToHex(raw.subarray(0, len)), { startProtocol });
    assertBounds(decoded);
  }
}

function decodeLayer(raw: Uint8Array, startProtocol: string): ParsedField[] {
  const decoded = decodePacket(bytesToHex(raw), { startProtocol });
  assertBounds(decoded);
  return decoded.layers.length > 0 ? decoded.layers[0]!.fields : [];
}

// ---------------------------------------------------------------------------
// TCP
// ---------------------------------------------------------------------------

function tcpOption(kind: number, data: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([kind, data.length + 2]), data);
}

function buildTcpSegment(options: {
  options?: Uint8Array;
  payload?: Uint8Array;
  reserved4?: number;
  flags8?: number;
  srcPort?: number;
  dstPort?: number;
}): Uint8Array {
  const opts = options.options ?? new Uint8Array(0);
  const payload = options.payload ?? new Uint8Array(0);
  const headerLen = 20 + opts.length;
  const words = headerLen / 4;
  const seg = new Uint8Array(headerLen + payload.length);
  seg.set(u16be(options.srcPort ?? 12345), 0);
  seg.set(u16be(options.dstPort ?? 80), 2);
  seg.set(u32be(1), 4);
  seg.set(u32be(1), 8);
  seg[12] = ((words & 0x0f) << 4) | ((options.reserved4 ?? 0) & 0x0f);
  seg[13] = (options.flags8 ?? 0x18) & 0xff;
  seg.set(u16be(65535), 14);
  if (opts.length > 0) seg.set(opts, 20);
  if (payload.length > 0) seg.set(payload, headerLen);
  return seg;
}

describe('audit s2: TCP options bounded and 4-bit Reserved', () => {
  it('SACK uses a dataLen-bounded sub-reader and keeps following NOP/Timestamp', () => {
    const sack = tcpOption(5, concatBytes(u32be(100), u32be(200)));
    const ts = tcpOption(8, concatBytes(u32be(0x11111111), u32be(0x22222222)));
    const opts = concatBytes(sack, new Uint8Array([1, 1]), ts, new Uint8Array([0, 0]));
    const seg = buildTcpSegment({ options: opts, payload: ascii('GET / HTTP/1.1') });
    const fields = decodeLayer(seg, 'tcp');
    const sackField = findField(fields, (f) => f.name.includes('SACK (Selective'));
    expect(sackField).toBeDefined();
    expect(sackField!.offset).toBe(20);
    expect(sackField!.length).toBe(10);
    const blocks = (sackField!.children ?? []).filter((c) => c.name.startsWith('SACK Block'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.value).toEqual([100, 200]);
    const tsField = findField(fields, (f) => f.name === 'Timestamps (TSopt)');
    expect(tsField).toBeDefined();
    expect(tsField!.offset).toBe(32);
    expect(tsField!.length).toBe(10);
    expect(tsField!.value).toBe(0x11111111);
    const nops = findAllFields(fields, (f) => f.name === 'No-Operation (NOP)');
    expect(nops).toHaveLength(2);
    // Truncation fuzz for the whole option-bearing segment.
    assertTruncationSafe(seg, 'tcp');
  });

  it('TCP-AO and TFO are dataLen-bounded and do not swallow later options', () => {
    const ao = tcpOption(29, new Uint8Array([1, 2]));
    const tfo = tcpOption(34, hexToBytes('deadbeef'));
    const opts = concatBytes(ao, tfo, new Uint8Array([1, 1]));
    const seg = buildTcpSegment({ options: opts });
    const fields = decodeLayer(seg, 'tcp');
    const aoField = findField(fields, (f) => f.name.includes('TCP Authentication Option'));
    expect(aoField).toBeDefined();
    expect(aoField!.offset).toBe(20);
    expect(aoField!.length).toBe(4);
    expect(aoField!.displayValue).toContain('KeyID: 1');
    expect(aoField!.displayValue).toContain('RNextKeyID: 2');
    const tfoField = findField(fields, (f) => f.name.includes('TCP Fast Open'));
    expect(tfoField).toBeDefined();
    expect(tfoField!.offset).toBe(24);
    expect(tfoField!.length).toBe(6);
    expect(tfoField!.displayValue).toContain('deadbeef');
    const nops = findAllFields(fields, (f) => f.name === 'No-Operation (NOP)');
    expect(nops).toHaveLength(2);
    assertTruncationSafe(seg, 'tcp');
  });

  it('shows a 4-bit Reserved field (mask 0x0f) with legacy NS compatibility note', () => {
    const seg = buildTcpSegment({ reserved4: 0x09, flags8: 0x18 });
    const decoded = decodePacket(bytesToHex(seg), { startProtocol: 'tcp' });
    assertBounds(decoded);
    const layer = decoded.layers[0]!;
    const flagsField = layer.fields.find((f) => f.name === 'Flags')!;
    expect(flagsField).toBeDefined();
    expect(flagsField.value).toBe(0x18);
    expect(flagsField.displayValue).toContain('PSH');
    expect(flagsField.displayValue).toContain('ACK');
    const reserved = (flagsField.children ?? []).find((c) => c.name === 'Reserved')!;
    expect(reserved).toBeDefined();
    expect(reserved.value).toBe(0x09);
    expect(reserved.bitLength).toBe(4);
    expect(reserved.displayValue).toContain('NS');
    expect(flagsField.children?.some((c) => c.name === 'Nonce Sum (NS)')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// LDP
// ---------------------------------------------------------------------------

function ldpTlv(type: number, value: Uint8Array): Uint8Array {
  return concatBytes(u16be(type), u16be(value.length), value);
}

function ldpMessage(type: number, msgId: number, tlvs: Uint8Array): Uint8Array {
  return concatBytes(u16be(type), u16be(4 + tlvs.length), u32be(msgId), tlvs);
}

function ldpPdu(messages: Uint8Array, lsrId: number[] = [10, 0, 0, 1]): Uint8Array {
  return concatBytes(u16be(1), u16be(6 + messages.length), new Uint8Array(lsrId), u16be(0), messages);
}

describe('audit s2: LDP message types, flags, FEC and multiple PDUs', () => {
  it('maps 0x0402/0x0403/0x0404 to Withdraw/Release/Abort Request with matching docKeys', () => {
    const cases: { type: number; name: string; doc: string }[] = [
      { type: 0x0402, name: 'Label Withdraw', doc: 'cd_feature_mpls_ldp_message_format_label_withdraw' },
      { type: 0x0403, name: 'Label Release', doc: 'cd_feature_mpls_ldp_message_format_label_release' },
      { type: 0x0404, name: 'Label Abort Request', doc: 'cd_feature_mpls_ldp_message_format_label_abort_request' },
    ];
    for (const c of cases) {
      const fecValue = new Uint8Array([0x02, 0x00, 0x01, 32, 10, 1, 1, 0]);
      const msg = ldpMessage(c.type, 1, ldpTlv(0x0100, fecValue));
      const decoded = decodePacket(bytesToHex(ldpPdu(msg)), { startProtocol: 'ldp' });
      assertBounds(decoded);
      const layer = decoded.layers[0]!;
      expect(layer.docKey).toBe(c.doc);
      const msgField = findField(layer.fields, (f) => f.name.startsWith('LDP Message:'));
      expect(msgField).toBeDefined();
      expect(msgField!.name).toBe('LDP Message: ' + c.name);
      expect(msgField!.displayValue).toContain(c.name);
    }
  });

  it('decodes Common Hello 16-bit flags (T/R/GTSM) and Common Session A-bit legend', () => {
    const helloFlags = 0xe000; // T=1, R=1, GTSM=1
    const helloValue = concatBytes(u16be(15), u16be(helloFlags));
    const helloMsg = ldpMessage(0x0100, 1, ldpTlv(0x0400, helloValue));
    const helloDecoded = decodePacket(bytesToHex(ldpPdu(helloMsg)), { startProtocol: 'ldp' });
    assertBounds(helloDecoded);
    const helloFields = helloDecoded.layers[0]!.fields;
    const helloFlagsField = findField(helloFields, (f) => f.name === 'Flags' && (f.value === helloFlags));
    expect(helloFlagsField).toBeDefined();
    expect(helloFlagsField!.length).toBe(2);
    expect(findField(helloFields, (f) => f.name === 'Hold Time' && f.value === 15)).toBeDefined();
    expect(findField(helloFields, (f) => f.name === 'Targeted Hello (T)' && f.value === 1)).toBeDefined();
    expect(findField(helloFields, (f) => f.name === 'Request Targeted (R)' && f.value === 1)).toBeDefined();
    expect(findField(helloFields, (f) => f.name === 'GTSM (G)' && f.value === 1)).toBeDefined();
    expect(findField(helloFields, (f) => f.name === 'TLV: Common Hello Parameters TLV')?.displayValue).toContain('GTSM: 1');

    for (const [aByte, legend] of [[0x00, '0 (Downstream Unsolicited)'], [0x80, '1 (Downstream on Demand)']] as const) {
      const sessValue = concatBytes(u16be(1), u16be(180), new Uint8Array([aByte, 0x00]), u16be(4096), new Uint8Array([2, 2, 2, 2]), u16be(0));
      const sessMsg = ldpMessage(0x0200, 2, ldpTlv(0x0500, sessValue));
      const decoded = decodePacket(bytesToHex(ldpPdu(sessMsg)), { startProtocol: 'ldp' });
      assertBounds(decoded);
      const aField = findField(decoded.layers[0]!.fields, (f) => f.name === 'A-bit (Label Advertisement)');
      expect(aField).toBeDefined();
      expect(aField!.displayValue).toBe(legend);
    }
  });

  it('PWid FEC 0x80 respects pwInfoLen and does not swallow a following FEC element', () => {
    const prefixFec = new Uint8Array([0x02, 0x00, 0x01, 32, 10, 1, 2, 3]);
    const pwidNoParams = concatBytes(
      new Uint8Array([0x80]), u16be(0x8005), new Uint8Array([4]),
      u32be(10), u32be(42),
    );
    const fecValue = concatBytes(pwidNoParams, prefixFec);
    const msg = ldpMessage(0x0400, 3, ldpTlv(0x0100, fecValue));
    const decoded = decodePacket(bytesToHex(ldpPdu(msg)), { startProtocol: 'ldp' });
    assertBounds(decoded);
    const fields = decoded.layers[0]!.fields;
    const pwid = findField(fields, (f) => f.name === 'PWid FEC Element');
    expect(pwid).toBeDefined();
    expect(pwid!.length).toBe(12);
    expect(pwid!.displayValue).toContain('C-bit: 1');
    expect(pwid!.displayValue).toContain('PW Type: 5');
    expect(pwid!.displayValue).toContain('PW ID: 42');
    expect(findField(fields, (f) => f.name === 'C-bit' && f.bitLength === 1)).toBeDefined();
    expect(findField(fields, (f) => f.name === 'PW Type' && f.bitLength === 15)).toBeDefined();
    const prefix = findField(fields, (f) => f.name === 'Prefix FEC Element');
    expect(prefix).toBeDefined();
    expect(prefix!.value).toBe('10.1.2.3/32');
    expect(prefix!.offset).toBe(pwid!.offset + 12);

    // With PW Info Length = 8 (PW ID + 4B interface params) the params are
    // bounded by pwInfoLen and the following FEC still parses.
    const pwidWithParams = concatBytes(
      new Uint8Array([0x80]), u16be(0x0005), new Uint8Array([8]),
      u32be(10), u32be(42), hexToBytes('deadbeef'),
    );
    const fecValue2 = concatBytes(pwidWithParams, prefixFec);
    const msg2 = ldpMessage(0x0400, 4, ldpTlv(0x0100, fecValue2));
    const decoded2 = decodePacket(bytesToHex(ldpPdu(msg2)), { startProtocol: 'ldp' });
    assertBounds(decoded2);
    const fields2 = decoded2.layers[0]!.fields;
    const pwid2 = findField(fields2, (f) => f.name === 'PWid FEC Element');
    expect(pwid2).toBeDefined();
    expect(pwid2!.length).toBe(16);
    expect(pwid2!.displayValue).toContain('Interface Params: deadbeef');
    expect(findField(fields2, (f) => f.name === 'Interface Parameters' && f.value === 'deadbeef')).toBeDefined();
    expect(findField(fields2, (f) => f.name === 'Prefix FEC Element')).toBeDefined();
    assertTruncationSafe(ldpPdu(msg2), 'ldp');
  });

  it('Generalized PWid FEC 0x81 consumes C/PW Type/PW Info Len before sub-TLVs', () => {
    const agi = new Uint8Array([0x00, 0x00]);
    const saii = concatBytes(new Uint8Array([0x01, 0x04]), hexToBytes('0a000001'));
    const taii = concatBytes(new Uint8Array([0x02, 0x04]), hexToBytes('0a000002'));
    const aiBlock = concatBytes(agi, saii, taii);
    const ifParam = ldpTlv(0x096b, hexToBytes('deadbeef'));
    const fecValue = concatBytes(new Uint8Array([0x81]), u16be(0x0005), new Uint8Array([aiBlock.length]), aiBlock, ifParam);
    const msg = ldpMessage(0x0400, 5, ldpTlv(0x0100, fecValue));
    const decoded = decodePacket(bytesToHex(ldpPdu(msg)), { startProtocol: 'ldp' });
    assertBounds(decoded);
    const fields = decoded.layers[0]!.fields;
    const gen = findField(fields, (f) => f.name === 'Generalized PWid FEC Element');
    expect(gen).toBeDefined();
    expect(gen!.length).toBe(1 + 3 + aiBlock.length + ifParam.length);
    expect(findField(gen!.children ?? [], (f) => f.name === 'C-bit' && f.value === 0)).toBeDefined();
    expect(findField(gen!.children ?? [], (f) => f.name === 'PW Type' && f.value === 5)).toBeDefined();
    expect(findField(gen!.children ?? [], (f) => f.name === 'PW Info Length' && f.value === aiBlock.length)).toBeDefined();
    const agiField = findField(gen!.children ?? [], (f) => f.name.startsWith('AGI (Type 0)'));
    expect(agiField).toBeDefined();
    expect(agiField!.length).toBe(2);
    const saiiField = findField(gen!.children ?? [], (f) => f.name.startsWith('SAII (Type 1)'));
    expect(saiiField).toBeDefined();
    expect(saiiField!.length).toBe(6);
    expect(saiiField!.value).toBe('0a000001');
    expect(findField(gen!.children ?? [], (f) => f.name.startsWith('TAII (Type 2)'))).toBeDefined();
    const ifField = findField(gen!.children ?? [], (f) => f.name.startsWith('Gen-PWid FEC Element TLV'));
    expect(ifField).toBeDefined();
    expect(ifField!.value).toBe('deadbeef');
    assertTruncationSafe(ldpPdu(msg), 'ldp');
  });

  it('parses all LDP PDUs concatenated in one TCP segment', () => {
    const msg1 = ldpMessage(0x0201, 1, new Uint8Array(0));
    const msg2 = ldpMessage(0x0100, 2, ldpTlv(0x0400, concatBytes(u16be(15), new Uint8Array([0, 0]))));
    const raw = concatBytes(ldpPdu(msg1), ldpPdu(msg2, [10, 0, 0, 2]));
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'ldp' });
    assertBounds(decoded);
    const layer = decoded.layers[0]!;
    expect(layer.length).toBe(raw.length);
    expect(layer.docKey).toBe('cd_feature_mpls_ldp_message_format_keepalive');
    expect(findField(layer.fields, (f) => f.name === 'LDP Message: KeepAlive')).toBeDefined();
    const pdu2 = findField(layer.fields, (f) => f.name === 'LDP PDU 2');
    expect(pdu2).toBeDefined();
    expect(findField(pdu2!.children ?? [], (f) => f.name === 'LDP Message: Hello')).toBeDefined();
    expect(layer.summary).toContain('KeepAlive');
    expect(layer.summary).toContain('Hello');
    assertTruncationSafe(raw, 'ldp');
  });
});

// ---------------------------------------------------------------------------
// MSDP
// ---------------------------------------------------------------------------

function msdpTlv(type: number, value: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([type]), u16be(3 + value.length), value);
}

describe('audit s2: MSDP SA-Request, Sprefix Len and type 5 label', () => {
  it('SA-Request value is Reserved(1) + Group Address(4) = 5 bytes', () => {
    const tlv = msdpTlv(2, concatBytes(new Uint8Array([0]), hexToBytes('0a000001')));
    expect(tlv.length).toBe(8);
    const fields = decodeLayer(tlv, 'msdp');
    const tlvField = findField(fields, (f) => f.name === 'MSDP TLV: Source-Active Request (SA-Request)');
    expect(tlvField).toBeDefined();
    const reserved = findField(tlvField!.children ?? [], (f) => f.name === 'Reserved');
    expect(reserved).toBeDefined();
    expect(reserved!.length).toBe(1);
    expect(reserved!.offset).toBe(3);
    const group = findField(tlvField!.children ?? [], (f) => f.name === 'Group Address');
    expect(group).toBeDefined();
    expect(group!.value).toBe('10.0.0.1');
    expect(group!.offset).toBe(4);
    expect(group!.length).toBe(4);
    expect(findField(tlvField!.children ?? [], (f) => f.name.includes('Mask'))).toBeUndefined();
    expect(tlvField!.displayValue).toContain('G 10.0.0.1');
    expect(tlvField!.displayValue).not.toContain('/');
    assertTruncationSafe(tlv, 'msdp');
  });

  it('associates Sprefix Len with the source address and labels type 5 Reserved', () => {
    const entry = concatBytes(
      new Uint8Array([0, 0, 0]), new Uint8Array([32]),
      hexToBytes('ef010101'), // 239.1.1.1
      hexToBytes('0a010101'), // 10.1.1.1
    );
    const saValue = concatBytes(new Uint8Array([1]), hexToBytes('0a000001'), entry);
    const saTlv = msdpTlv(1, saValue);
    const fields = decodeLayer(saTlv, 'msdp');
    const entryField = findField(fields, (f) => f.name === '(S, G) Entry 1');
    expect(entryField).toBeDefined();
    expect(entryField!.displayValue).toContain('(S: 10.1.1.1/32, G: 239.1.1.1)');
    expect(entryField!.displayValue).not.toContain('239.1.1.1/32');
    expect(findField(entryField!.children ?? [], (f) => f.name === 'Sprefix Len (Source Prefix Length)' && f.value === 32)).toBeDefined();

    const legacy = msdpTlv(5, new Uint8Array([0, 0, 0, 0]));
    const legacyFields = decodeLayer(legacy, 'msdp');
    expect(findField(legacyFields, (f) => f.name === 'MSDP TLV: Reserved (Legacy Notification)')).toBeDefined();
    assertTruncationSafe(concatBytes(saTlv, legacy), 'msdp');
  });
});

// ---------------------------------------------------------------------------
// SCTP
// ---------------------------------------------------------------------------

function sctpChunk(type: number, flags: number, body: Uint8Array): Uint8Array {
  const length = 4 + body.length;
  const pad = (4 - (length % 4)) % 4;
  return concatBytes(new Uint8Array([type & 0xff, flags & 0xff]), u16be(length), body, new Uint8Array(pad));
}

function sctpParam(type: number, value: Uint8Array): Uint8Array {
  const length = 4 + value.length;
  const pad = (4 - (length % 4)) % 4;
  return concatBytes(u16be(type), u16be(length), value, new Uint8Array(pad));
}

function sctpCause(code: number, info: Uint8Array): Uint8Array {
  const length = 4 + info.length;
  const pad = (4 - (length % 4)) % 4;
  return concatBytes(u16be(code), u16be(length), info, new Uint8Array(pad));
}

function hbTlv(type: number, value: Uint8Array): Uint8Array {
  const length = 4 + value.length;
  const pad = (4 - (length % 4)) % 4;
  return concatBytes(u16be(type), u16be(length), value, new Uint8Array(pad));
}

function buildSctpPacket(...chunks: Uint8Array[]): Uint8Array {
  const pkt = concatBytes(u16be(5000), u16be(5001), u32be(0x11223344), new Uint8Array(4), ...chunks);
  const crc = calculateCRC32c(pkt) >>> 0;
  pkt.set(u32be(crc), 8);
  return pkt;
}

describe('audit s2: SCTP chunks, causes and parameters', () => {
  it('skips 4-byte padding between Heartbeat Info TLVs', () => {
    const body = concatBytes(hbTlv(1, new Uint8Array([0xaa])), hbTlv(2, hexToBytes('01020304')));
    const pkt = buildSctpPacket(sctpChunk(4, 0, body));
    const decoded = decodePacket(bytesToHex(pkt), { startProtocol: 'sctp' });
    assertBounds(decoded);
    const fields = decoded.layers[0]!.fields;
    const info1 = findField(fields, (f) => f.name === 'Heartbeat Info (Type 1)');
    const info2 = findField(fields, (f) => f.name === 'Heartbeat Info (Type 2)');
    expect(info1).toBeDefined();
    expect(info2).toBeDefined();
    expect(info1!.length).toBe(5);
    expect(info2!.value).toBe('01020304');
    expect(info2!.offset - info1!.offset).toBe(8);
    assertTruncationSafe(pkt, 'sctp');
  });

  it('labels DATA I flag for RFC 7053 and scopes T-bit to SHUTDOWN_COMPLETE/ABORT', () => {
    const dataBody = concatBytes(u32be(100), u16be(0), u16be(1), u32be(0), hexToBytes('cafe'));
    const dataChunk = sctpChunk(0, 0x0b, dataBody);
    const ackChunk = sctpChunk(8, 0x01, new Uint8Array(0));
    const completeChunk = sctpChunk(14, 0x01, new Uint8Array(0));
    const errorChunk = sctpChunk(9, 0x01, sctpCause(4, new Uint8Array(0)));
    const pkt = buildSctpPacket(dataChunk, ackChunk, completeChunk, errorChunk);
    const decoded = decodePacket(bytesToHex(pkt), { startProtocol: 'sctp' });
    assertBounds(decoded);
    const fields = decoded.layers[0]!.fields;
    const iFlag = findField(fields, (f) => f.name === 'I Flag (SACK immediately, RFC 7053)');
    expect(iFlag).toBeDefined();
    expect(iFlag!.value).toBe(1);
    expect(findField(fields, (f) => f.name.includes('Instantiated'))).toBeUndefined();
    const tBits = findAllFields(fields, (f) => f.name === 'T Bit (Tag Reflected)');
    expect(tBits).toHaveLength(1);
    const completeChunkField = findField(fields, (f) => f.name === 'Chunk: SHUTDOWN_COMPLETE');
    expect(completeChunkField).toBeDefined();
    expect(findField(completeChunkField!.children ?? [], (f) => f.name === 'T Bit (Tag Reflected)')?.value).toBe(1);
    const ackField = findField(fields, (f) => f.name === 'Chunk: SHUTDOWN_ACK');
    expect(ackField).toBeDefined();
    expect(findField(ackField!.children ?? [], (f) => f.name.includes('T Bit'))).toBeUndefined();
    const errorField = findField(fields, (f) => f.name === 'Chunk: ERROR');
    expect(errorField).toBeDefined();
    expect(findField(errorField!.children ?? [], (f) => f.name.includes('T Bit'))).toBeUndefined();
    assertTruncationSafe(pkt, 'sctp');
  });

  it('decodes common cause-specific fields and always exposes Cause Specific Info hex', () => {
    const cause1 = sctpCause(1, concatBytes(u16be(3), new Uint8Array([0, 0])));
    const cause2 = sctpCause(2, concatBytes(u32be(2), u16be(5), u16be(11)));
    const cause3 = sctpCause(3, u32be(12345));
    const cause6 = sctpCause(6, new Uint8Array([7, 0, 0, 4]));
    const abortChunk = sctpChunk(6, 0x01, concatBytes(cause1, cause2, cause3, cause6));
    const pkt = buildSctpPacket(abortChunk);
    const decoded = decodePacket(bytesToHex(pkt), { startProtocol: 'sctp' });
    assertBounds(decoded);
    const fields = decoded.layers[0]!.fields;
    expect(findField(fields, (f) => f.name === 'Stream Identifier' && f.value === 3)).toBeDefined();
    expect(findField(fields, (f) => f.name === 'Number of Missing Parameters' && f.value === 2)).toBeDefined();
    expect(findField(fields, (f) => f.name === 'Missing Param Type 1' && f.value === 5)).toBeDefined();
    expect(findField(fields, (f) => f.name === 'Missing Param Type 2' && f.value === 11)).toBeDefined();
    expect(findField(fields, (f) => f.name === 'Measure of Staleness' && f.value === 12345)).toBeDefined();
    expect(findField(fields, (f) => f.name === 'Unrecognized Chunk Type' && f.value === 7)).toBeDefined();
    expect(findField(fields, (f) => f.name === 'Cause Specific Info' && f.value === '00030000')).toBeDefined();
    expect(findField(fields, (f) => f.name === 'Cause Specific Info' && f.value === '000000020005000b')).toBeDefined();
    const causeFields = findAllFields(fields, (f) => f.name.startsWith('Cause: '));
    expect(causeFields).toHaveLength(4);
    for (const cause of causeFields) {
      expect(findField(cause.children ?? [], (f) => f.name === 'Cause Specific Info')).toBeDefined();
    }
    assertTruncationSafe(pkt, 'sctp');
  });

  it('decodes INIT Host Name / ECN Capability and COOKIE_ECHO Cookie', () => {
    const initBody = concatBytes(
      u32be(0x12345678), u32be(65535), u16be(10), u16be(10), u32be(99),
      sctpParam(11, ascii('router1')),
      sctpParam(0x8000, new Uint8Array(0)),
    );
    const cookie = hexToBytes('cafebabe0102');
    const pkt = buildSctpPacket(sctpChunk(1, 0, initBody), sctpChunk(10, 0, cookie));
    const decoded = decodePacket(bytesToHex(pkt), { startProtocol: 'sctp' });
    assertBounds(decoded);
    const fields = decoded.layers[0]!.fields;
    const host = findField(fields, (f) => f.name === 'Optional Parameter: Host Name Address');
    expect(host).toBeDefined();
    expect(host!.displayValue).toBe('router1');
    const ecn = findField(fields, (f) => f.name === 'Optional Parameter: ECN Capability');
    expect(ecn).toBeDefined();
    expect(ecn!.displayValue).toContain('ECN Capability');
    const cookieField = findField(fields, (f) => f.name === 'Cookie');
    expect(cookieField).toBeDefined();
    expect(cookieField!.value).toBe('cafebabe0102');
    expect(cookieField!.length).toBe(6);
    assertTruncationSafe(pkt, 'sctp');
  });
});

// ---------------------------------------------------------------------------
// L2TP
// ---------------------------------------------------------------------------

function l2tpV2Control(avps: Uint8Array): Uint8Array {
  const flags = 0xc802; // T=1, L=1, S=1, Ver=2
  const body = concatBytes(u16be(flags), u16be(12 + avps.length), u16be(10), u16be(20), u16be(1), u16be(1), avps);
  return body;
}

function l2tpAvp(flags: number, type: number, value: Uint8Array): Uint8Array {
  const len = 6 + value.length;
  return concatBytes(u16be((flags & 0xfc00) | (len & 0x03ff)), u16be(0), u16be(type), value);
}

describe('audit s2: L2TPv2 data headerLength, hidden AVP and capabilities', () => {
  it('keeps headerLength to the L2TPv2 data header only', () => {
    const payload = concatBytes(u16be(0x0021), hexToBytes('4500001400000000400100000a0000010a000002'));
    const raw = concatBytes(
      u16be(0x4002), u16be(6 + payload.length), // L=1, Ver=2; length includes header+payload
      u16be(10), u16be(20), payload,
    );
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'l2tp' });
    assertBounds(decoded);
    const layer = decoded.layers[0]!;
    expect(layer.protocol).toBe('L2TP Data');
    expect(layer.headerLength).toBe(8);
    expect(layer.length).toBe(8 + payload.length);
    expect(layer.payloadOffset).toBe(8);
    expect(bytesToHex(layer.payload ?? new Uint8Array(0))).toBe(bytesToHex(payload));
    assertTruncationSafe(raw, 'l2tp');
  });

  it('shows hidden AVPs as encrypted hex and skips plaintext decoding', () => {
    const normal = l2tpAvp(0x8000, 0, u16be(1)); // Message Type SCCRQ
    const hiddenBody = hexToBytes('0006aabbccdd');
    const hidden = l2tpAvp(0xc000, 0, hiddenBody); // H bit set, type 0
    const raw = l2tpV2Control(concatBytes(normal, hidden));
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'l2tp' });
    assertBounds(decoded);
    const fields = decoded.layers[0]!.fields;
    const hiddenField = findAllFields(fields, (f) => f.name === 'AVP: Message Type' && (f.tags ?? []).includes('Hidden'))[0];
    expect(hiddenField).toBeDefined();
    expect(hiddenField!.displayValue).toContain(bytesToHex(hiddenBody));
    expect(hiddenField!.tags).toContain('Hidden');
    const hiddenChildren = hiddenField!.children ?? [];
    expect(hiddenChildren.some((c) => c.name === 'Message Type')).toBe(false);
    expect(hiddenChildren.some((c) => c.name === 'Hidden AVP Data (Encrypted)' && c.value === bytesToHex(hiddenBody))).toBe(true);
    assertTruncationSafe(raw, 'l2tp');
  });

  it('decodes Framing Capabilities (Async/Sync) and Bearer Capabilities (Digital/Analog)', () => {
    const normal = l2tpAvp(0x8000, 0, u16be(1));
    const framing = l2tpAvp(0x8000, 3, u32be(0x00000002)); // S=0, A=1 -> Async only
    const bearer = l2tpAvp(0x8000, 4, u32be(0x00000001)); // D=1, A=0 -> Digital only
    const raw = l2tpV2Control(concatBytes(normal, framing, bearer));
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'l2tp' });
    assertBounds(decoded);
    const fields = decoded.layers[0]!.fields;
    const framingField = findField(fields, (f) => f.name === 'Framing Capabilities');
    expect(framingField).toBeDefined();
    expect(framingField!.displayValue).toContain('Synchronous: 0');
    expect(framingField!.displayValue).toContain('Asynchronous: 1');
    expect(findField(framingField!.children ?? [], (f) => f.name.includes('Async') && f.value === 1)).toBeDefined();
    expect(findField(framingField!.children ?? [], (f) => f.name.includes('Sync') && f.value === 0)).toBeDefined();
    const bearerField = findField(fields, (f) => f.name === 'Bearer Capabilities');
    expect(bearerField).toBeDefined();
    expect(bearerField!.displayValue).toContain('Digital: 1');
    expect(bearerField!.displayValue).toContain('Analog: 0');
    expect(findField(bearerField!.children ?? [], (f) => f.name.includes('Digital') && f.value === 1)).toBeDefined();
    expect(findField(bearerField!.children ?? [], (f) => f.name.includes('Analog') && f.value === 0)).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Re-audit SCTP / L2TP fixes
// ---------------------------------------------------------------------------

describe('audit s2 re-audit: SCTP parameter/cause alignment and L2TP AVP headers', () => {
  it('decodes INIT_ACK type-8 Unrecognized Parameters and aligns embedded cause TLVs', () => {
    const innerHost = sctpParam(11, ascii('router1'));
    const innerIp = sctpParam(5, hexToBytes('0a000001'));
    const initBody = concatBytes(
      u32be(0x12345678), u32be(65535), u16be(10), u16be(10), u32be(99),
      sctpParam(8, concatBytes(innerHost, innerIp)),
    );
    const pkt = buildSctpPacket(sctpChunk(2, 0, initBody));
    const decoded = decodePacket(bytesToHex(pkt), { startProtocol: 'sctp' });
    assertBounds(decoded);
    const outer = findField(decoded.layers[0]!.fields, (f) => f.name === 'Optional Parameter: Unrecognized Parameters');
    expect(outer).toBeDefined();
    const children = outer!.children ?? [];
    const p1 = children.find((f) => f.name === 'Unrecognized Parameter 1');
    const p2 = children.find((f) => f.name === 'Unrecognized Parameter 2');
    expect(p1?.value).toBe('router1');
    expect(p2?.value).toBe('10.0.0.1');
    expect(p2!.offset - p1!.offset).toBe(12);

    const unaligned1 = concatBytes(u16be(5), u16be(6), hexToBytes('aabb'), new Uint8Array(2));
    const aligned2 = concatBytes(u16be(5), u16be(8), hexToBytes('0a000001'));
    const embedded = concatBytes(unaligned1, aligned2);
    const errorChunk = sctpChunk(9, 0, concatBytes(sctpCause(8, embedded), sctpCause(11, embedded)));
    const causePkt = buildSctpPacket(errorChunk);
    const causeDecoded = decodePacket(bytesToHex(causePkt), { startProtocol: 'sctp' });
    assertBounds(causeDecoded);
    const fields = causeDecoded.layers[0]!.fields;
    const cause8Second = findField(fields, (f) => f.name === 'Unrecognized Parameter 2');
    expect(cause8Second?.value).toBe('10.0.0.1');
    const cause11Second = findField(fields, (f) => f.name === 'New Address 2');
    expect(cause11Second?.value).toBe('10.0.0.1');
  });

  it('emits L2TP AVP header subfields before value children and fixes framing/bearer bit offsets', () => {
    const normal = l2tpAvp(0x8000, 0, u16be(1));
    const framing = l2tpAvp(0x8000, 3, u32be(0x00000002));
    const bearer = l2tpAvp(0x8000, 4, u32be(0x00000001));
    const raw = l2tpV2Control(concatBytes(normal, framing, bearer));
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'l2tp' });
    assertBounds(decoded);
    const fields = decoded.layers[0]!.fields;
    const framingAvp = findField(fields, (f) => f.name === 'AVP: Framing Capabilities');
    expect(framingAvp).toBeDefined();
    const headerNames = (framingAvp!.children ?? []).slice(0, 6).map((f) => f.name);
    expect(headerNames).toEqual(['Mandatory (M)', 'Hidden (H)', 'Reserved', 'Length', 'Vendor ID', 'Attribute Type']);
    const mBit = findField(framingAvp!.children ?? [], (f) => f.name === 'Mandatory (M)');
    expect(mBit).toMatchObject({ offset: framingAvp!.offset, length: 2, bitOffset: 0, bitLength: 1, value: 1 });
    const lenField = findField(framingAvp!.children ?? [], (f) => f.name === 'Length');
    expect(lenField).toMatchObject({ bitOffset: 6, bitLength: 10, value: 10 });
    const framingCaps = findField(fields, (f) => f.name === 'Framing Capabilities');
    expect(findField(framingCaps!.children ?? [], (f) => f.name.includes('Synchronous'))).toMatchObject({ bitOffset: 7, value: 0 });
    expect(findField(framingCaps!.children ?? [], (f) => f.name.includes('Asynchronous'))).toMatchObject({ bitOffset: 6, value: 1 });
    const bearerCaps = findField(fields, (f) => f.name === 'Bearer Capabilities');
    expect(findField(bearerCaps!.children ?? [], (f) => f.name.includes('Digital'))).toMatchObject({ bitOffset: 7, value: 1 });
    expect(findField(bearerCaps!.children ?? [], (f) => f.name.includes('Analog'))).toMatchObject({ bitOffset: 6, value: 0 });
  });
});

// ---------------------------------------------------------------------------
// RIP
// ---------------------------------------------------------------------------

describe('audit s2: RIPv2 Keyed MD5 digest trailer (RFC 2082)', () => {
  it('parses the trailing 0xFFFF + Auth Type 1 + 16B MD5 digest', () => {
    const digest = hexToBytes('0102030405060708090a0b0c0d0e0f10');
    const header = new Uint8Array([2, 2, 0, 0]);
    const authHeader = concatBytes(
      u16be(0xffff), u16be(3), u16be(2), new Uint8Array([7, 16]), u32be(1234), new Uint8Array(8),
    );
    const route = concatBytes(u16be(2), u16be(0), hexToBytes('0a000000'), hexToBytes('ffffff00'), hexToBytes('00000000'), u32be(1));
    const trailer = concatBytes(u16be(0xffff), u16be(1), digest);
    const raw = concatBytes(header, authHeader, route, trailer);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'rip' });
    assertBounds(decoded);
    const layer = decoded.layers[0]!;
    expect(layer.protocol).toBe('RIPv2');
    expect(layer.docKey).toBe('cd_feature_rip_format');
    const keyed = findField(layer.fields, (f) => f.name === 'Authentication Entry');
    expect(keyed).toBeDefined();
    expect(keyed!.displayValue).toContain('Keyed MD5');
    expect(findField(keyed!.children ?? [], (f) => f.name === 'Key ID' && f.value === 7)).toBeDefined();
    expect(findField(keyed!.children ?? [], (f) => f.name === 'Sequence Number' && f.value === 1234)).toBeDefined();
    const trailerField = findField(layer.fields, (f) => f.name === 'Authentication Trailer (MD5 Digest)');
    expect(trailerField).toBeDefined();
    expect(trailerField!.displayValue).toContain('MD5 Digest Trailer');
    const digestField = findField(trailerField!.children ?? [], (f) => f.name === 'MD5 Digest (Trailer)');
    expect(digestField).toBeDefined();
    expect(digestField!.value).toBe(bytesToHex(digest));
    expect(digestField!.length).toBe(16);
    expect(findField(layer.fields, (f) => f.name === 'Route: 10.0.0.0')).toBeDefined();
    assertTruncationSafe(raw, 'rip');
  });
});

// ---------------------------------------------------------------------------
// VXLAN
// ---------------------------------------------------------------------------

describe('audit s2: VXLAN layer length contract', () => {
  it('sets length = 8 + payload length while headerLength stays 8', () => {
    const payload = hexToBytes('00112233445566778899');
    const raw = concatBytes(new Uint8Array([0x08]), new Uint8Array([0, 0, 0]), hexToBytes('000064'), new Uint8Array([0]), payload);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'vxlan' });
    assertBounds(decoded);
    const layer = decoded.layers[0]!;
    expect(layer.protocol).toBe('VXLAN');
    expect(layer.headerLength).toBe(8);
    expect(layer.length).toBe(8 + payload.length);
    expect(layer.payloadOffset).toBe(8);
    expect(bytesToHex(layer.payload ?? new Uint8Array(0))).toBe(bytesToHex(payload));
    assertTruncationSafe(raw, 'vxlan');
  });
});

// ---------------------------------------------------------------------------
// BFD
// ---------------------------------------------------------------------------

function buildBfdControl(msgLength: number, authBytes?: Uint8Array): Uint8Array {
  const hdr = new Uint8Array(24);
  hdr[0] = 0x20; // Version 1, Diag 0
  hdr[1] = authBytes ? 0xc4 : 0xc0; // State Up (3), A bit if auth present
  hdr[2] = 3;
  hdr[3] = msgLength & 0xff;
  hdr.set(u32be(1), 4);
  hdr.set(u32be(2), 8);
  hdr.set(u32be(100000), 12);
  hdr.set(u32be(100000), 16);
  hdr.set(u32be(0), 20);
  return concatBytes(hdr, authBytes ?? new Uint8Array(0));
}

describe('audit s2: BFD auth section bounded by Length and Auth Len', () => {
  it('keeps Simple Password valid and rejects auth lengths below 4', () => {
    const valid = buildBfdControl(31, concatBytes(new Uint8Array([1, 7, 1]), ascii('pass')));
    const decoded = decodePacket(bytesToHex(valid), { startProtocol: 'bfd' });
    assertBounds(decoded);
    const layer = decoded.layers[0]!;
    const auth = findField(layer.fields, (f) => f.name === 'Authentication Section');
    expect(auth).toBeDefined();
    expect(auth!.length).toBe(7);
    expect(findField(auth!.children ?? [], (f) => f.name === 'Password' && f.value === 'pass')).toBeDefined();
    expect(auth!.isError).not.toBe(true);

    const invalid = buildBfdControl(27, new Uint8Array([1, 3, 1]));
    const decodedInvalid = decodePacket(bytesToHex(invalid), { startProtocol: 'bfd' });
    assertBounds(decodedInvalid);
    const invalidAuth = findField(decodedInvalid.layers[0]!.fields, (f) => f.name === 'Authentication Section');
    expect(invalidAuth).toBeDefined();
    expect(invalidAuth!.isError).toBe(true);
    expect(findField(invalidAuth!.children ?? [], (f) => f.name === 'Auth Length Validation')?.displayValue).toContain('minimum 4');
    assertTruncationSafe(valid, 'bfd');
  });

  it('bounds MD5/SHA1 by Message Length and Auth Len and rejects short lengths', () => {
    const md5Digest = hexToBytes('000102030405060708090a0b0c0d0e0f');
    const md5Auth = concatBytes(new Uint8Array([2, 24, 1, 0]), u32be(42), md5Digest);
    const md5 = buildBfdControl(48, md5Auth);
    const decodedMd5 = decodePacket(bytesToHex(md5), { startProtocol: 'bfd' });
    assertBounds(decodedMd5);
    const md5Section = findField(decodedMd5.layers[0]!.fields, (f) => f.name === 'Authentication Section');
    expect(md5Section).toBeDefined();
    expect(md5Section!.length).toBe(24);
    expect(md5Section!.isError).not.toBe(true);
    expect(findField(md5Section!.children ?? [], (f) => f.name === 'Sequence Number' && f.value === 42)).toBeDefined();
    const md5Hash = findField(md5Section!.children ?? [], (f) => f.name === 'Auth Key / MD5 Digest');
    expect(md5Hash).toBeDefined();
    expect(md5Hash!.length).toBe(16);
    expect(md5Hash!.value).toBe(bytesToHex(md5Digest));

    const sha1Hash = new Uint8Array(20).fill(0xab);
    const sha1Auth = concatBytes(new Uint8Array([4, 28, 2, 0]), u32be(7), sha1Hash);
    const sha1 = buildBfdControl(52, sha1Auth);
    const decodedSha1 = decodePacket(bytesToHex(sha1), { startProtocol: 'bfd' });
    assertBounds(decodedSha1);
    const sha1Section = findField(decodedSha1.layers[0]!.fields, (f) => f.name === 'Authentication Section');
    expect(sha1Section).toBeDefined();
    expect(sha1Section!.length).toBe(28);
    const sha1Field = findField(sha1Section!.children ?? [], (f) => f.name === 'Auth Key / SHA1 Hash');
    expect(sha1Field).toBeDefined();
    expect(sha1Field!.length).toBe(20);

    const shortMd5 = buildBfdControl(36, concatBytes(new Uint8Array([2, 12, 1, 0]), u32be(1), hexToBytes('aabbccdd')));
    const decodedShort = decodePacket(bytesToHex(shortMd5), { startProtocol: 'bfd' });
    assertBounds(decodedShort);
    const shortSection = findField(decodedShort.layers[0]!.fields, (f) => f.name === 'Authentication Section');
    expect(shortSection).toBeDefined();
    expect(shortSection!.isError).toBe(true);
    expect(findField(shortSection!.children ?? [], (f) => f.name === 'Auth Length Validation')?.displayValue).toContain('minimum 24');
    const shortHash = findField(shortSection!.children ?? [], (f) => f.name === 'Auth Key / MD5 Digest');
    expect(shortHash).toBeDefined();
    expect(shortHash!.length).toBe(4);

    // Bytes appended after the Message Length must not be absorbed by the
    // authentication section (Length strictness).
    const withTrailing = concatBytes(md5, hexToBytes('deadbeefcafebabe'));
    const decodedTrailing = decodePacket(bytesToHex(withTrailing), { startProtocol: 'bfd' });
    assertBounds(decodedTrailing);
    const trailingSection = findField(decodedTrailing.layers[0]!.fields, (f) => f.name === 'Authentication Section');
    expect(trailingSection).toBeDefined();
    expect(trailingSection!.length).toBe(24);
    expect(findField(trailingSection!.children ?? [], (f) => f.name === 'Trailing Bytes after Auth Section')).toBeUndefined();
    assertTruncationSafe(md5, 'bfd');
    assertTruncationSafe(shortMd5, 'bfd');
  });
});

// ---------------------------------------------------------------------------
// Full sample library compatibility
// ---------------------------------------------------------------------------

describe('audit s2: SAMPLE_PACKETS compatibility', () => {
  it('decodes every curated sample without throwing or leaving field bounds', () => {
    for (const sample of SAMPLE_PACKETS) {
      const decoded = decodePacket(sample.hex, { startProtocol: sample.startProtocol });
      assertBounds(decoded);
    }
  });
});
