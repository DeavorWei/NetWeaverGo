/**
 * Audit regression tests for the network-layer and related parser fixes:
 * RSVP checksum, IKEv2 TSi/TSr + Notify/Delete, IKEv1 SA
 * Proposal/Transform, IPv6 AH inline + SRH HMAC TLV, DNS NSEC3/CAA and
 * BGP RFC 9072 extended OPEN.
 *
 * Every packet is decoded through the public decodePacket() entry point and
 * every prefix is fuzz-decoded to prove truncated input never reports a field
 * or layer range past the end of the raw buffer.
 */
import { describe, expect, it } from 'vitest';
import {
  bytesToHex,
  calculateChecksum16,
  decodePacket,
  hexToBytes,
  toHex,
} from '../engine';
import type { DecodedPacket, ParsedField } from '../engine';
import '../parsers';

// ---------------------------------------------------------------------------
// Wire builders & helpers
// ---------------------------------------------------------------------------

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function u16be(v: number): Uint8Array {
  return new Uint8Array([(v >> 8) & 0xff, v & 0xff]);
}

function u32be(v: number): Uint8Array {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

function ascii(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function buildIPv6(
  nextHeader: number,
  payload: Uint8Array,
  srcHex = 'fe800000000000000000000000000001',
  dstHex = 'ff020000000000000000000000000005',
): Uint8Array {
  const hdr = new Uint8Array(40);
  hdr[0] = 0x60;
  hdr[4] = (payload.length >> 8) & 0xff;
  hdr[5] = payload.length & 0xff;
  hdr[6] = nextHeader;
  hdr[7] = 64;
  hdr.set(hexToBytes(srcHex), 8);
  hdr.set(hexToBytes(dstHex), 24);
  return concatBytes(hdr, payload);
}

function buildIkeHeader(nextPayload: number, exchangeType: number, major: number, totalLength: number): Uint8Array {
  const hdr = new Uint8Array(28);
  hdr.fill(0x11, 0, 8);
  hdr.fill(0x22, 8, 16);
  hdr[16] = nextPayload;
  hdr[17] = major === 2 ? 0x20 : 0x10;
  hdr[18] = exchangeType;
  hdr[19] = major === 2 ? 0x08 : 0x00;
  hdr.set(u32be(0), 20);
  hdr.set(u32be(totalLength), 24);
  return hdr;
}

/** IKE generic payload header (Next Payload, Critical/Reserved, 2B Length) + body. */
function ikePayload(nextPayload: number, body: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([nextPayload, 0]), u16be(4 + body.length), body);
}

function decodeRaw(bytes: Uint8Array, startProtocol: string): DecodedPacket {
  return decodePacket(bytesToHex(bytes), { startProtocol });
}

function allFields(fields: ParsedField[], out: ParsedField[] = []): ParsedField[] {
  for (const f of fields) {
    out.push(f);
    if (f.children) allFields(f.children, out);
  }
  return out;
}

function findField(fields: ParsedField[], predicate: (f: ParsedField) => boolean): ParsedField | undefined {
  for (const f of fields) {
    if (predicate(f)) return f;
    if (f.children) {
      const hit = findField(f.children, predicate);
      if (hit) return hit;
    }
  }
  return undefined;
}

function firstLayer(decoded: DecodedPacket) {
  const layer = decoded.layers[0];
  if (!layer) throw new Error('no layers decoded');
  return layer;
}

function expectField(fields: ParsedField[], name: string, offset: number, length: number): ParsedField {
  const f = findField(fields, (x) => x.name === name);
  expect(f, `missing field: ${name}`).toBeDefined();
  if (!f) throw new Error(`missing field: ${name}`);
  expect(f.offset, `${name} offset`).toBe(offset);
  expect(f.length, `${name} length`).toBe(length);
  return f;
}

function expectFieldIn(fields: ParsedField[], name: string, offset: number, length: number): ParsedField {
  return expectField(fields, name, offset, length);
}

/** Assert every layer and field range stays inside the raw packet. */
function assertBounds(decoded: DecodedPacket, label: string): void {
  expect(decoded.error, `${label}: decode error`).toBeFalsy();
  const rawLen = decoded.rawBytes.length;
  expect(decoded.layers.length, `${label}: layer count`).toBeGreaterThan(0);
  for (const layer of decoded.layers) {
    expect(layer.offset, `${label}: ${layer.protocol} offset`).toBeGreaterThanOrEqual(0);
    expect(layer.length, `${label}: ${layer.protocol} length`).toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, `${label}: ${layer.protocol} end`).toBeLessThanOrEqual(rawLen);
    for (const f of allFields(layer.fields)) {
      expect(f.offset, `${label}: ${layer.protocol} > ${f.name} offset`).toBeGreaterThanOrEqual(0);
      expect(f.length, `${label}: ${layer.protocol} > ${f.name} length`).toBeGreaterThanOrEqual(0);
      expect(f.offset + f.length, `${label}: ${layer.protocol} > ${f.name} end`).toBeLessThanOrEqual(rawLen);
      if (f.displayValue !== undefined) {
        expect(f.displayValue, `${label}: ${f.name} display`).not.toContain('undefined');
        expect(f.displayValue, `${label}: ${f.name} display`).not.toContain('NaN');
        expect(f.displayValue, `${label}: ${f.name} display`).not.toContain('0x0x');
      }
    }
  }
}

/** Decode every 1..N-1 prefix and assert all layer/field ranges stay bounded. */
function assertPrefixesBounded(name: string, bytes: Uint8Array, startProtocol: string): void {
  for (let len = 1; len < bytes.length; len++) {
    const decoded = decodeRaw(bytes.subarray(0, len), startProtocol);
    expect(decoded.layers.length, `${name}[0..${len}] layer count`).toBeGreaterThan(0);
    for (const layer of decoded.layers) {
      expect(layer.offset, `${name}[0..${len}] layer offset`).toBeGreaterThanOrEqual(0);
      expect(layer.length, `${name}[0..${len}] layer length`).toBeGreaterThanOrEqual(0);
      expect(layer.offset + layer.length, `${name}[0..${len}] layer end`).toBeLessThanOrEqual(decoded.rawBytes.length);
      for (const f of allFields(layer.fields)) {
        expect(f.offset, `${name}[0..${len}] ${f.name} offset`).toBeGreaterThanOrEqual(0);
        expect(f.length, `${name}[0..${len}] ${f.name} length`).toBeGreaterThanOrEqual(0);
        expect(f.offset + f.length, `${name}[0..${len}] ${f.name} end`).toBeLessThanOrEqual(decoded.rawBytes.length);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Packet builders (shared by exact assertions and prefix fuzzing)
// ---------------------------------------------------------------------------

function rsvpValidPacket(): Uint8Array {
  const sessionObj = concatBytes(u16be(16), new Uint8Array([1, 7, 10, 0, 0, 2, 0, 0, 0, 100, 10, 0, 0, 1]));
  const eroSub = new Uint8Array([0x01, 8, 10, 0, 1, 1, 32, 0]);
  const eroObj = concatBytes(u16be(4 + eroSub.length), new Uint8Array([20, 1]), eroSub);
  const rsvp = concatBytes(new Uint8Array([0x10, 1, 0, 0, 64, 0]), u16be(8 + sessionObj.length + eroObj.length), sessionObj, eroObj);
  const ck = calculateChecksum16(rsvp);
  rsvp[2] = (ck >> 8) & 0xff;
  rsvp[3] = ck & 0xff;
  return rsvp;
}

function ikeTsiIpv4Packet(): Uint8Array {
  const ts = concatBytes(
    new Uint8Array([1, 0, 0, 0]),
    new Uint8Array([7, 6, 0, 16, 0, 0, 0x01, 0xbb, 10, 0, 0, 1, 10, 0, 0, 2]),
  );
  const hdr = buildIkeHeader(44, 34, 2, 28 + 4 + ts.length);
  return concatBytes(hdr, ikePayload(0, ts));
}

function ikeTsiOversizedSelectorPacket(): Uint8Array {
  // Selector Length 24 for an IPv4 selector: only 8 bytes of addresses are
  // valid; End Address must stop after addrLen (4) bytes, not swallow the rest.
  const ts = concatBytes(
    new Uint8Array([1, 0, 0, 0]),
    new Uint8Array([
      7, 6, 0, 24,
      0, 0, 0xff, 0xff,
      10, 0, 0, 1,
      10, 0, 0, 2,
      0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe, 0xba, 0xbe,
    ]),
  );
  const hdr = buildIkeHeader(44, 34, 2, 28 + 4 + ts.length);
  return concatBytes(hdr, ikePayload(0, ts));
}

function ikeTsrIpv6Packet(): Uint8Array {
  const ts = concatBytes(
    new Uint8Array([1, 0, 0, 0]),
    new Uint8Array([8, 17, 0, 40, 0, 0, 0xff, 0xff]),
    hexToBytes('20010db8000000000000000000000001'),
    hexToBytes('20010db8000000000000000000000002'),
  );
  const hdr = buildIkeHeader(45, 34, 2, 28 + 4 + ts.length);
  return concatBytes(hdr, ikePayload(0, ts));
}

function ikeNotifyV2MinimalPacket(): Uint8Array {
  const hdr = buildIkeHeader(41, 36, 2, 36);
  return concatBytes(hdr, ikePayload(0, new Uint8Array([1, 0, 0x20, 0x01])));
}

function ikeNotifyV2SpiPacket(): Uint8Array {
  const body = concatBytes(new Uint8Array([3, 4, 0x40, 0x02]), u32be(0x11223344), u32be(0xdeadbeef));
  const hdr = buildIkeHeader(41, 36, 2, 28 + 4 + body.length);
  return concatBytes(hdr, ikePayload(0, body));
}

function ikeNotifyV1Packet(): Uint8Array {
  const body = concatBytes(u32be(1), new Uint8Array([1, 4]), u16be(24576), u32be(0x11223344), u32be(0xdeadbeef));
  const hdr = buildIkeHeader(11, 2, 1, 28 + 4 + body.length);
  return concatBytes(hdr, ikePayload(0, body));
}

function ikeDeleteV2Packet(): Uint8Array {
  const body = concatBytes(new Uint8Array([3, 4]), u16be(2), u32be(0x11223344), u32be(0x55667788));
  const hdr = buildIkeHeader(42, 36, 2, 28 + 4 + body.length);
  return concatBytes(hdr, ikePayload(0, body));
}

function ikeDeleteV1Packet(): Uint8Array {
  const body = concatBytes(u32be(1), new Uint8Array([3, 4]), u16be(2), u32be(0x11223344), u32be(0x55667788));
  const hdr = buildIkeHeader(12, 2, 1, 28 + 4 + body.length);
  return concatBytes(hdr, ikePayload(0, body));
}

function ikeV1SaSingleTransformPacket(): Uint8Array {
  // Audit packet: Proposal len 20, Transform len 12, one fixed attribute.
  const body = concatBytes(
    u32be(1), u32be(1), // DOI, Situation
    new Uint8Array([0, 0, 0, 20, 1, 1, 0, 1]),
    new Uint8Array([0, 0, 0, 12, 1, 1, 0, 0, 0x80, 0x01, 0x00, 0x02]),
  );
  const hdr = buildIkeHeader(1, 2, 1, 28 + 4 + body.length);
  return concatBytes(hdr, ikePayload(0, body));
}

function ikeV1SaEspTwoTransformsPacket(): Uint8Array {
  const t1 = new Uint8Array([0, 0, 0, 12, 1, 1, 0, 0, 0x80, 0x01, 0x00, 0x02]);
  const t2 = concatBytes(new Uint8Array([0, 0, 0, 16, 2, 2, 0, 0]), new Uint8Array([0x00, 0x02, 0x00, 0x04]), u32be(3600));
  const proposal = concatBytes(
    new Uint8Array([0, 0]), u16be(40),
    new Uint8Array([1, 3, 4, 2]),
    u32be(0x11223344),
    t1, t2,
  );
  const body = concatBytes(u32be(1), u32be(1), proposal);
  const hdr = buildIkeHeader(1, 2, 1, 28 + 4 + body.length);
  return concatBytes(hdr, ikePayload(0, body));
}

function ipv6AhFullPacket(): Uint8Array {
  const ah = concatBytes(
    new Uint8Array([58, 4, 0, 0]),
    u32be(0x11223344),
    u32be(1),
    new Uint8Array(12).fill(0xa5),
  );
  const icmp6 = new Uint8Array([128, 0, 0, 0, 0, 1, 0, 1]);
  return buildIPv6(51, concatBytes(ah, icmp6));
}

function ipv6AhTruncatedPacket(): Uint8Array {
  // Declares payloadLen=10 => (10+2)*4 = 48B AH, but only 8B are present.
  const ext = new Uint8Array([59, 10, 0, 0, 0x11, 0x22, 0x33, 0x44]);
  return buildIPv6(51, ext);
}

function ipv6SrhHmacPacket(): Uint8Array {
  const hmac = hexToBytes('00112233445566778899aabbccddeeff');
  const tlv = concatBytes(new Uint8Array([5, 22, 0, 0]), u32be(0x2a), hmac);
  const srh = concatBytes(
    new Uint8Array([59, 5, 4, 0, 0, 0, 0, 0]),
    hexToBytes('20010db8000000000000000000000001'),
    tlv,
  );
  return buildIPv6(43, srh);
}

function dnsMessage(answers: Uint8Array[]): Uint8Array {
  return concatBytes(
    u16be(0x1234), u16be(0x8180), u16be(0), u16be(answers.length), u16be(0), u16be(0),
    ...answers,
  );
}

function dnsAnswerRr(type: number, rdata: Uint8Array, ttl = 300): Uint8Array {
  return concatBytes(new Uint8Array([0]), u16be(type), u16be(1), u32be(ttl), u16be(rdata.length), rdata);
}

function dnsNsec3Packet(): Uint8Array {
  const rdata = new Uint8Array([1, 0, 0, 0, 2, 0xab, 0xcd, 4, 0x11, 0x22, 0x33, 0x44, 0, 1, 0x40]);
  return dnsMessage([dnsAnswerRr(50, rdata)]);
}

function dnsCaaPacket(): Uint8Array {
  const rdata = concatBytes(new Uint8Array([0x80, 5]), ascii('issue'), ascii('letsencrypt.org'));
  return dnsMessage([dnsAnswerRr(257, rdata)]);
}

function dnsCaaTruncatedTagPacket(): Uint8Array {
  // Tag Length declares 50 bytes while RDATA only carries 2 bytes (flags + len).
  return dnsMessage([dnsAnswerRr(257, new Uint8Array([0, 50]))]);
}

function bgpMessage(type: number, body: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array(16).fill(0xff), u16be(19 + body.length), new Uint8Array([type]), body);
}

function bgpOpenBody(optLenField: number, optArea: Uint8Array): Uint8Array {
  return concatBytes(
    new Uint8Array([4]),
    u16be(65001),
    u16be(180),
    new Uint8Array([10, 0, 0, 1]),
    new Uint8Array([optLenField]),
    optArea,
  );
}

function bgpStandardOpenPacket(): Uint8Array {
  const cap = new Uint8Array([1, 4, 0, 25, 0, 70]);
  const param = concatBytes(new Uint8Array([2, cap.length]), cap);
  return bgpMessage(1, bgpOpenBody(param.length, param));
}

function bgpExtendedOpenPacket(): Uint8Array {
  // Compliant RFC 9072 encoding: Non-Ext OP Len = 255, 0xFF marker, extLen = 9,
  // then one extended parameter (2B length) carrying Capability 65.
  const cap = concatBytes(new Uint8Array([65, 4]), u32be(65536));
  const param = concatBytes(new Uint8Array([2]), u16be(cap.length), cap);
  const optArea = concatBytes(new Uint8Array([0xff]), u16be(param.length), param);
  return bgpMessage(1, bgpOpenBody(255, optArea));
}

function bgpExtendedOpenLongPacket(): Uint8Array {
  // Extended parameter area > 255B: extLen = 300. A parser that slices the
  // parameter area by the 1-byte optLen sentinel (255) would lose the tail.
  const cap1 = new Uint8Array([1, 4, 0, 25, 0, 70]);
  const cap2 = concatBytes(new Uint8Array([65, 255]), new Uint8Array(255).fill(0));
  const cap3 = concatBytes(new Uint8Array([64, 32]), new Uint8Array(32).fill(0));
  const caps = concatBytes(cap1, cap2, cap3); // 297 bytes -> param = 300 bytes
  const param = concatBytes(new Uint8Array([2]), u16be(caps.length), caps);
  const optArea = concatBytes(new Uint8Array([0xff]), u16be(param.length), param);
  return bgpMessage(1, bgpOpenBody(255, optArea));
}

// ---------------------------------------------------------------------------
// 1. RSVP checksum
// ---------------------------------------------------------------------------

describe('RSVP checksum verification', () => {
  it('accepts a valid packet and reports (correct), not incorrect', () => {
    const pkt = rsvpValidPacket();
    const stored = ((pkt[2] ?? 0) << 8) | (pkt[3] ?? 0);
    const decoded = decodeRaw(pkt, 'rsvp');
    assertBounds(decoded, 'rsvp-valid');
    const layer = firstLayer(decoded);
    expect(layer.protocol).toBe('RSVP');
    expect(layer.docKey).toBe('cd_feature_rsvp_message_format');
    const ck = expectField(layer.fields, 'Checksum', 2, 2);
    expect(ck.value).toBe(stored);
    expect(ck.displayValue).toBe(`${toHex(stored, 4)} (correct)`);
    expect(ck.displayValue).toContain('(correct)');
    expect(ck.displayValue).not.toContain('incorrect');
  });

  it('still flags a corrupted checksum as incorrect with the recomputed value', () => {
    const pkt = rsvpValidPacket();
    const goodStored = ((pkt[2] ?? 0) << 8) | (pkt[3] ?? 0);
    pkt[3] = (pkt[3] ?? 0) ^ 0x01; // corrupt the stored checksum only
    const badStored = ((pkt[2] ?? 0) << 8) | (pkt[3] ?? 0);
    const decoded = decodeRaw(pkt, 'rsvp');
    assertBounds(decoded, 'rsvp-bad');
    const ck = expectField(firstLayer(decoded).fields, 'Checksum', 2, 2);
    expect(ck.value).toBe(badStored);
    expect(ck.displayValue).toContain('incorrect');
    expect(ck.displayValue).toContain(`computed ${toHex(goodStored, 4)}`);
    expect(ck.displayValue).not.toContain('(correct)');
  });
});

// ---------------------------------------------------------------------------
// 2. IKEv2 TSi / TSr
// ---------------------------------------------------------------------------

describe('IKEv2 Traffic Selector (TSi/TSr) offsets', () => {
  it('anchors TSi fields right after the 4B TS header, not +4', () => {
    const pkt = ikeTsiIpv4Packet();
    const decoded = decodeRaw(pkt, 'ike');
    assertBounds(decoded, 'ikev2-tsi');
    const layer = firstLayer(decoded);
    expect(layer.protocol).toBe('IKEv2');
    expect(layer.docKey).toBe('cd_feature_ipsec_ike');

    const parent = expectField(layer.fields, 'Traffic Selectors', 36, 16);
    expect(parent.offset + parent.length).toBe(pkt.length);
    expectField(layer.fields, 'Number of Traffic Selectors', 32, 1);
    const sel = expectField(layer.fields, 'Traffic Selector 1', 36, 16);
    expect(sel.offset + sel.length).toBe(pkt.length);

    const children = sel.children ?? [];
    expectFieldIn(children, 'TS Type', 36, 1);
    expectFieldIn(children, 'IP Protocol ID', 37, 1);
    expectFieldIn(children, 'Selector Length', 38, 2);
    expectFieldIn(children, 'Start Port', 40, 2);
    expectFieldIn(children, 'End Port', 42, 2);
    expect(expectFieldIn(children, 'Start Address', 44, 4).value).toBe('10.0.0.1');
    expect(expectFieldIn(children, 'End Address', 48, 4).value).toBe('10.0.0.2');
    expect(expectFieldIn(children, 'End Address', 48, 4).offset + 4).toBe(52);
  });

  it('parses the End Address by addrLen instead of consuming the rest of the selector', () => {
    const pkt = ikeTsiOversizedSelectorPacket();
    const decoded = decodeRaw(pkt, 'ike');
    assertBounds(decoded, 'ikev2-tsi-oversized');
    const layer = firstLayer(decoded);
    const parent = expectField(layer.fields, 'Traffic Selectors', 36, 24);
    expect(parent.offset + parent.length).toBe(pkt.length);
    const sel = expectField(layer.fields, 'Traffic Selector 1', 36, 16);
    const children = sel.children ?? [];
    const start = expectFieldIn(children, 'Start Address', 44, 4);
    const end = expectFieldIn(children, 'End Address', 48, 4);
    expect(start.value).toBe('10.0.0.1');
    expect(end.value).toBe('10.0.0.2');
    expect(end.displayValue).toBe('10.0.0.2');
    expect(end.offset + end.length).toBe(52);
    expect(pkt.length).toBe(60);
  });

  it('parses IPv6 TSr fields and parent length with the same base offsets', () => {
    const pkt = ikeTsrIpv6Packet();
    const decoded = decodeRaw(pkt, 'ike');
    assertBounds(decoded, 'ikev2-tsr');
    const layer = firstLayer(decoded);
    const parent = expectField(layer.fields, 'Traffic Selectors', 36, 40);
    expect(parent.offset + parent.length).toBe(pkt.length);
    const sel = expectField(layer.fields, 'Traffic Selector 1', 36, 40);
    expect(sel.offset + sel.length).toBe(pkt.length);
    const children = sel.children ?? [];
    expectFieldIn(children, 'TS Type', 36, 1);
    const start = expectFieldIn(children, 'Start Address', 44, 16);
    const end = expectFieldIn(children, 'End Address', 60, 16);
    expect(start.value).toBe('2001:db8::1');
    expect(end.value).toBe('2001:db8::2');
    expect(end.offset + end.length).toBe(pkt.length);
  });
});

// ---------------------------------------------------------------------------
// 3. IKEv2 Notify (41) / Delete (42)
// ---------------------------------------------------------------------------

describe('IKEv2 Notify/Delete use the no-DOI base', () => {
  it('anchors a minimal IKEv2 Notify at body offset 0 (no out-of-range fields)', () => {
    const pkt = ikeNotifyV2MinimalPacket();
    expect(pkt.length).toBe(36);
    const decoded = decodeRaw(pkt, 'ike');
    assertBounds(decoded, 'ikev2-notify-min');
    const layer = firstLayer(decoded);
    const proto = expectField(layer.fields, 'Protocol ID', 32, 1);
    expect(proto.value).toBe(1);
    expect(proto.displayValue).toBe('IKE (1)');
    const spiSize = expectField(layer.fields, 'SPI Size', 33, 1);
    expect(spiSize.value).toBe(0);
    const notifyType = expectField(layer.fields, 'Notify Message Type', 34, 2);
    expect(notifyType.value).toBe(0x2001);
    expect(notifyType.displayValue).toContain('NAT_DETECTION_DESTINATION_IP');
    const spi = expectField(layer.fields, 'SPI', 36, 0);
    expect(spi.offset + spi.length).toBe(36);
    const data = expectField(layer.fields, 'Notification Data', 36, 0);
    expect(data.offset + data.length).toBe(36);
  });

  it('anchors IKEv2 Notify SPI at 4 and Notification Data at 4 + SPI size', () => {
    const pkt = ikeNotifyV2SpiPacket();
    const decoded = decodeRaw(pkt, 'ike');
    assertBounds(decoded, 'ikev2-notify-spi');
    const layer = firstLayer(decoded);
    expect(expectField(layer.fields, 'Protocol ID', 32, 1).value).toBe(3);
    expect(expectField(layer.fields, 'SPI Size', 33, 1).value).toBe(4);
    const notifyType = expectField(layer.fields, 'Notify Message Type', 34, 2);
    expect(notifyType.value).toBe(0x4002);
    expect(notifyType.displayValue).toContain('REKEY_SA');
    const spi = expectField(layer.fields, 'SPI', 36, 4);
    expect(spi.value).toBe('11223344');
    expectField(layer.fields, 'Notification Data', 40, 4);
  });

  it('keeps IKEv1 Notify offsets (DOI +4 base) intact', () => {
    const pkt = ikeNotifyV1Packet();
    const decoded = decodeRaw(pkt, 'ike');
    assertBounds(decoded, 'ikev1-notify');
    const layer = firstLayer(decoded);
    expect(layer.protocol).toBe('ISAKMP (IKEv1)');
    const doi = expectField(layer.fields, 'DOI', 32, 4);
    expect(doi.value).toBe(1);
    expect(expectField(layer.fields, 'Protocol ID', 36, 1).value).toBe(1);
    expect(expectField(layer.fields, 'SPI Size', 37, 1).value).toBe(4);
    const notifyType = expectField(layer.fields, 'Notify Message Type', 38, 2);
    expect(notifyType.value).toBe(24576);
    const spi = expectField(layer.fields, 'SPI', 40, 4);
    expect(spi.value).toBe('11223344');
    expect(expectField(layer.fields, 'Notification Data', 44, 4).value).toBe('deadbeef');
  });

  it('anchors IKEv2 Delete fields at 0/1/2/4 and IKEv1 Delete at +4', () => {
    const v2 = ikeDeleteV2Packet();
    const dec2 = decodeRaw(v2, 'ike');
    assertBounds(dec2, 'ikev2-delete');
    const l2 = firstLayer(dec2);
    expect(expectField(l2.fields, 'Protocol ID', 32, 1).value).toBe(3);
    expect(expectField(l2.fields, 'SPI Size', 33, 1).value).toBe(4);
    expect(expectField(l2.fields, 'Number of SPIs', 34, 2).value).toBe(2);
    const spiList2 = expectField(l2.fields, 'SPI List', 36, 8);
    expect(spiList2.value).toBe('1122334455667788');
    expect(spiList2.displayValue).toBe('2 x 4B: 1122334455667788');

    const v1 = ikeDeleteV1Packet();
    const dec1 = decodeRaw(v1, 'ike');
    assertBounds(dec1, 'ikev1-delete');
    const l1 = firstLayer(dec1);
    expect(expectField(l1.fields, 'DOI', 32, 4).value).toBe(1);
    expect(expectField(l1.fields, 'Protocol ID', 36, 1).value).toBe(3);
    expect(expectField(l1.fields, 'SPI Size', 37, 1).value).toBe(4);
    expect(expectField(l1.fields, 'Number of SPIs', 38, 2).value).toBe(2);
    expect(expectField(l1.fields, 'SPI List', 40, 8).value).toBe('1122334455667788');
  });
});

// ---------------------------------------------------------------------------
// 4. IKEv1 SA Proposal / Transform
// ---------------------------------------------------------------------------

describe('IKEv1 SA Proposal/Transform offsets and lengths', () => {
  it('covers 4B header + body in Proposal and reads the full 8B Transform fixed header', () => {
    const pkt = ikeV1SaSingleTransformPacket();
    expect(pkt.length).toBe(60);
    const decoded = decodeRaw(pkt, 'ike');
    assertBounds(decoded, 'ikev1-sa-single');
    const layer = firstLayer(decoded);
    expect(layer.protocol).toBe('ISAKMP (IKEv1)');

    const proposal = expectField(layer.fields, 'Proposal #1 (Protocol ISAKMP)', 40, 20);
    expect(proposal.offset + proposal.length).toBe(pkt.length);
    const transform = expectField(layer.fields, 'Transform #1', 48, 12);
    expect(transform.offset + transform.length).toBe(pkt.length);
    const attr = expectField(layer.fields, 'Attribute 1', 56, 4);
    expect(attr.offset + attr.length).toBe(pkt.length);
    expect(attr.value).toBe(2);
    expect(attr.displayValue).toContain('fixed value 2');
    // Attribute is a child of the Transform, at offset 56 (not 54 = reserved2).
    expect(transform.children?.map((c) => c.name)).toEqual(['Attribute 1']);
    expect(transform.children?.[0]?.offset).toBe(56);
  });

  it('walks multiple transforms with 2B parameter lengths inside an ESP proposal', () => {
    const pkt = ikeV1SaEspTwoTransformsPacket();
    expect(pkt.length).toBe(80);
    const decoded = decodeRaw(pkt, 'ike');
    assertBounds(decoded, 'ikev1-sa-esp');
    const layer = firstLayer(decoded);
    const proposal = expectField(layer.fields, 'Proposal #1 (Protocol ESP)', 40, 40);
    expect(proposal.offset + proposal.length).toBe(pkt.length);

    const t1 = expectField(layer.fields, 'Transform #1', 52, 12);
    const t2 = expectField(layer.fields, 'Transform #2', 64, 16);
    expect(t1.offset + t1.length).toBe(64);
    expect(t2.offset + t2.length).toBe(pkt.length);

    const attr1 = expectField(t1.children ?? [], 'Attribute 1', 60, 4);
    expect(attr1.value).toBe(2);
    const attr2 = expectField(t2.children ?? [], 'Attribute 2', 72, 8);
    expect(attr2.value).toBe('00000e10');
    expect(attr2.displayValue).toBe('type 2, 4 bytes');
  });
});

// ---------------------------------------------------------------------------
// 5. IPv6 AH inline + SRH HMAC TLV
// ---------------------------------------------------------------------------

describe('IPv6 AH inline and SRH HMAC TLV', () => {
  it('decodes a full inline AH and hands the remaining bytes to the next header', () => {
    const pkt = ipv6AhFullPacket();
    expect(pkt.length).toBe(72);
    const decoded = decodeRaw(pkt, 'ipv6');
    assertBounds(decoded, 'ipv6-ah-full');
    const layer = firstLayer(decoded);
    expect(layer.protocol).toBe('IPv6');
    expect(layer.offset).toBe(0);
    expect(layer.length).toBe(pkt.length);

    const ah = expectField(layer.fields, 'Authentication Header (AH)', 40, 24);
    expect(ah.offset + ah.length).toBe(64);
    const children = ah.children ?? [];
    expect(expectFieldIn(children, 'Next Header', 40, 1).value).toBe(58);
    expect(expectFieldIn(children, 'Payload Length', 41, 1).displayValue).toBe('4 (24 bytes total)');
    expectFieldIn(children, 'Reserved', 42, 2);
    const spi = expectFieldIn(children, 'Security Parameters Index (SPI)', 44, 4);
    expect(spi.value).toBe(0x11223344);
    const seq = expectFieldIn(children, 'Sequence Number', 48, 4);
    expect(seq.value).toBe(1);
    const icv = expectFieldIn(children, 'Integrity Check Value (ICV)', 52, 12);
    expect(icv.value).toBe('a5'.repeat(12));
    expect(icv.offset + icv.length).toBe(64);

    // The inline AH consumes exactly 24B, so ICMPv6 starts at offset 64.
    expect(decoded.layers.length).toBeGreaterThanOrEqual(2);
    expect(decoded.layers[1]?.protocol).toBe('ICMPv6');
    expect(decoded.layers[1]?.offset).toBe(64);
  });

  it('clamps a truncated inline AH: declared 48B but only 8B present', () => {
    const pkt = ipv6AhTruncatedPacket();
    expect(pkt.length).toBe(48);
    const decoded = decodeRaw(pkt, 'ipv6');
    assertBounds(decoded, 'ipv6-ah-truncated');
    const layer = firstLayer(decoded);
    expect(layer.protocol).toBe('IPv6');
    expect(layer.offset).toBe(0);
    expect(layer.length).toBe(48);
    expect(layer.headerLength).toBe(48);
    expect(layer.nextProtocol).toBeNull();

    const ah = expectField(layer.fields, 'Authentication Header (AH)', 40, 8);
    expect(ah.offset + ah.length).toBe(pkt.length);
    const children = ah.children ?? [];
    expect(expectFieldIn(children, 'Payload Length', 41, 1).displayValue).toBe('10 (8 bytes total)');
    expectFieldIn(children, 'Security Parameters Index (SPI)', 44, 4);
    const seq = expectFieldIn(children, 'Sequence Number', 48, 0);
    expect(seq.offset + seq.length).toBe(pkt.length);
    const icv = expectFieldIn(children, 'Integrity Check Value (ICV)', 48, 0);
    expect(icv.offset + icv.length).toBe(pkt.length);
  });

  it('places the SRH HMAC Value at tlvOffset + 8 (after D-bit/Reserved + Key ID)', () => {
    const pkt = ipv6SrhHmacPacket();
    expect(pkt.length).toBe(88);
    const decoded = decodeRaw(pkt, 'ipv6');
    assertBounds(decoded, 'ipv6-srh-hmac');
    const layer = firstLayer(decoded);
    const tlv = expectField(layer.fields, 'SRH TLV: HMAC TLV (RFC 8754)', 64, 24);
    expect(tlv.offset + tlv.length).toBe(pkt.length);
    const children = tlv.children ?? [];
    expectFieldIn(children, 'D-bit / Reserved', 66, 2);
    const keyId = expectFieldIn(children, 'HMAC Key ID', 68, 4);
    expect(keyId.value).toBe(42);
    expect(keyId.displayValue).toBe('42 (0x0000002a)');
    const hmac = expectFieldIn(children, 'HMAC Value', 72, 16);
    expect(hmac.value).toBe('00112233445566778899aabbccddeeff');
    expect(hmac.displayValue).toBe('00112233445566778899aabbccddeeff');
    expect(hmac.offset + hmac.length).toBe(pkt.length);
  });
});

// ---------------------------------------------------------------------------
// 6. DNS NSEC3 / CAA
// ---------------------------------------------------------------------------

function answerChildren(decoded: DecodedPacket, label: string): ParsedField[] {
  const layer = firstLayer(decoded);
  expect(layer.protocol, `${label} protocol`).toBe('DNS');
  const rr = findField(layer.fields, (f) => f.name.startsWith('Answer #1:'));
  expect(rr, `${label} answer RR`).toBeDefined();
  if (!rr) throw new Error(`${label}: missing answer RR`);
  return rr.children ?? [];
}

describe('DNS NSEC3 and CAA field offsets/lengths', () => {
  it('places NSEC3 Salt at base+5 and Next Hashed Owner Name at base+6+salt.length', () => {
    const pkt = dnsNsec3Packet();
    const decoded = decodeRaw(pkt, 'dns');
    assertBounds(decoded, 'dns-nsec3');
    const base = 23; // 12B DNS header + 1B root name + 10B RR fixed fields
    const children = answerChildren(decoded, 'dns-nsec3');
    expectFieldIn(children, 'Hash Algorithm', base, 1);
    expectFieldIn(children, 'Iterations', base + 2, 2);
    const salt = expectFieldIn(children, 'Salt', base + 5, 2);
    expect(salt.value).toBe('abcd');
    const hash = expectFieldIn(children, 'Next Hashed Owner Name', base + 6 + 2, 4);
    expect(hash.value).toBe('11223344');
    const bitmap = expectFieldIn(children, 'Type Bitmap', base + 12, 3);
    expect(bitmap.value).toBe('000140');
    expect(bitmap.offset + bitmap.length).toBe(pkt.length);
  });

  it('records the actual consumed CAA tag length and clamps a truncated tag', () => {
    const full = dnsCaaPacket();
    const decodedFull = decodeRaw(full, 'dns');
    assertBounds(decodedFull, 'dns-caa');
    const fullChildren = answerChildren(decodedFull, 'dns-caa');
    expect(expectFieldIn(fullChildren, 'Issuer Critical Flag', 23, 1).value).toBe(0x80);
    const tag = expectFieldIn(fullChildren, 'Property Tag', 24, 6);
    expect(tag.value).toBe('issue');
    const value = expectFieldIn(fullChildren, 'Property Value', 30, 15);
    expect(value.value).toBe('letsencrypt.org');
    expect(value.offset + value.length).toBe(full.length);

    const trunc = dnsCaaTruncatedTagPacket();
    expect(trunc.length).toBe(25);
    const decodedTrunc = decodeRaw(trunc, 'dns');
    assertBounds(decodedTrunc, 'dns-caa-truncated');
    const truncChildren = answerChildren(decodedTrunc, 'dns-caa-truncated');
    expectFieldIn(truncChildren, 'Issuer Critical Flag', 23, 1);
    // Declared Tag Length is 50, but only 0 tag bytes are present: 1 (length
    // octet) + 0 (actual tag bytes) = 1, so 24 + 1 <= 25 (old code reported 51).
    const truncTag = expectFieldIn(truncChildren, 'Property Tag', 24, 1);
    expect(truncTag.value).toBe('');
    expect(truncTag.offset + truncTag.length).toBe(trunc.length);
    const truncValue = expectFieldIn(truncChildren, 'Property Value', 25, 0);
    expect(truncValue.offset + truncValue.length).toBe(trunc.length);
  });
});

// ---------------------------------------------------------------------------
// 7. BGP RFC 9072 extended OPEN
// ---------------------------------------------------------------------------

function bgpOpenFields(decoded: DecodedPacket, label: string): ParsedField[] {
  const layer = firstLayer(decoded);
  expect(layer.protocol, `${label} protocol`).toBe('BGP');
  return layer.fields;
}

describe('BGP RFC 9072 extended OPEN', () => {
  it('detects a compliant extended OPEN (optLen=255, 0xFF, extLen=9, 2B param length)', () => {
    const pkt = bgpExtendedOpenPacket();
    expect(pkt.length).toBe(41);
    const decoded = decodeRaw(pkt, 'bgp');
    assertBounds(decoded, 'bgp-ext-open-9');
    const layer = firstLayer(decoded);
    expect(layer.protocol).toBe('BGP');
    expect(layer.docKey).toBe('cd_feature_bgp_message_OPEN');
    expect(layer.summary).toContain('Extended Parameters (RFC 9072)');

    const fields = layer.fields;
    expect(expectField(fields, 'Optional Parameters Length', 28, 1).value).toBe(255);
    const extLen = expectField(fields, 'Extended Optional Parameters Length (RFC 9072)', 29, 3);
    expect(extLen.value).toBe(9);
    expect(extLen.displayValue).toBe('ExtMarker 0xFF, 9 bytes');

    const params = allFields(fields).filter((f) => f.name === 'Optional Parameter');
    expect(params.length).toBe(1);
    const param = expectField(fields, 'Optional Parameter', 32, 9);
    expect(param.value).toBe(2);
    expect(param.displayValue).toBe('Capabilities');
    const paramChildren = param.children ?? [];
    expectFieldIn(paramChildren, 'Parameter Type', 32, 1);
    expect(expectFieldIn(paramChildren, 'Parameter Length', 33, 2).value).toBe(6);
    const cap = expectFieldIn(paramChildren, 'Support for 4-Octet AS Number (65)', 35, 6);
    expect(cap.displayValue).toContain('AS 65536');
    expect(cap.offset + cap.length).toBe(pkt.length);
  });

  it('allows the extended parameter area to exceed 255B (extLen=300)', () => {
    const pkt = bgpExtendedOpenLongPacket();
    expect(pkt.length).toBe(332);
    const decoded = decodeRaw(pkt, 'bgp');
    assertBounds(decoded, 'bgp-ext-open-300');
    const layer = firstLayer(decoded);
    expect(layer.summary).toContain('Extended Parameters (RFC 9072)');

    const fields = layer.fields;
    const extLen = expectField(fields, 'Extended Optional Parameters Length (RFC 9072)', 29, 3);
    expect(extLen.value).toBe(300);
    expect(extLen.displayValue).toBe('ExtMarker 0xFF, 300 bytes');

    const params = allFields(fields).filter((f) => f.name === 'Optional Parameter');
    expect(params.length).toBe(1);
    const param = expectField(fields, 'Optional Parameter', 32, 300);
    expect(param.offset + param.length).toBe(pkt.length);
    const paramChildren = param.children ?? [];
    expect(expectFieldIn(paramChildren, 'Parameter Length', 33, 2).value).toBe(297);
    const mp = expectFieldIn(paramChildren, 'Multiprotocol Extensions (1)', 35, 6);
    expect(mp.displayValue).toBe('Multiprotocol Extensions (1): AFI: L2VPN (25), SAFI: EVPN (70)');
    expectFieldIn(paramChildren, 'Support for 4-Octet AS Number (65)', 41, 257);
    const gr = expectFieldIn(paramChildren, 'Graceful Restart (64)', 298, 34);
    expect(gr.offset + gr.length).toBe(pkt.length);
  });

  it('treats extLen as a truncation reference when the extended area is cut short', () => {
    const full = bgpExtendedOpenLongPacket();
    const cut = full.subarray(0, 312); // 20 bytes short of the declared 332
    const decoded = decodeRaw(cut, 'bgp');
    assertBounds(decoded, 'bgp-ext-open-300-truncated');
    const fields = bgpOpenFields(decoded, 'bgp-ext-open-300-truncated');
    const extLen = expectField(fields, 'Extended Optional Parameters Length (RFC 9072)', 29, 3);
    expect(extLen.value).toBe(300);
    expect(extLen.displayValue).toBe('ExtMarker 0xFF, 300 bytes (truncated: only 280 bytes present)');
    const param = expectField(fields, 'Optional Parameter', 32, 280);
    expect(param.offset + param.length).toBe(cut.length);
  });

  it('keeps standard (non-extended) OPEN parsing unchanged', () => {
    const pkt = bgpStandardOpenPacket();
    expect(pkt.length).toBe(37);
    const decoded = decodeRaw(pkt, 'bgp');
    assertBounds(decoded, 'bgp-standard-open');
    const layer = firstLayer(decoded);
    expect(layer.docKey).toBe('cd_feature_bgp_message_OPEN');
    expect(layer.summary).not.toContain('Extended Parameters');
    const fields = layer.fields;
    expect(expectField(fields, 'Optional Parameters Length', 28, 1).value).toBe(8);
    expect(findField(fields, (f) => f.name === 'Extended Optional Parameters Length (RFC 9072)')).toBeUndefined();
    const param = expectField(fields, 'Optional Parameter', 29, 8);
    const children = param.children ?? [];
    expectFieldIn(children, 'Parameter Type', 29, 1);
    expect(expectFieldIn(children, 'Parameter Length', 30, 1).value).toBe(6);
    const cap = expectFieldIn(children, 'Multiprotocol Extensions (1)', 31, 6);
    expect(cap.displayValue).toBe('Multiprotocol Extensions (1): AFI: L2VPN (25), SAFI: EVPN (70)');
  });
});

// ---------------------------------------------------------------------------
// 8. Byte-by-byte truncation fuzz across every fixed packet
// ---------------------------------------------------------------------------

describe('Audit network fixes truncation fuzz safety', () => {
  it('never reports a layer or field past the raw buffer on any truncated prefix', () => {
    const corpus: { name: string; bytes: Uint8Array; startProtocol: string }[] = [
      { name: 'rsvp-valid', bytes: rsvpValidPacket(), startProtocol: 'rsvp' },
      { name: 'ikev2-tsi', bytes: ikeTsiIpv4Packet(), startProtocol: 'ike' },
      { name: 'ikev2-tsi-oversized', bytes: ikeTsiOversizedSelectorPacket(), startProtocol: 'ike' },
      { name: 'ikev2-tsr', bytes: ikeTsrIpv6Packet(), startProtocol: 'ike' },
      { name: 'ikev2-notify-min', bytes: ikeNotifyV2MinimalPacket(), startProtocol: 'ike' },
      { name: 'ikev2-notify-spi', bytes: ikeNotifyV2SpiPacket(), startProtocol: 'ike' },
      { name: 'ikev2-delete', bytes: ikeDeleteV2Packet(), startProtocol: 'ike' },
      { name: 'ikev1-notify', bytes: ikeNotifyV1Packet(), startProtocol: 'ike' },
      { name: 'ikev1-delete', bytes: ikeDeleteV1Packet(), startProtocol: 'ike' },
      { name: 'ikev1-sa-single', bytes: ikeV1SaSingleTransformPacket(), startProtocol: 'ike' },
      { name: 'ikev1-sa-esp', bytes: ikeV1SaEspTwoTransformsPacket(), startProtocol: 'ike' },
      { name: 'ipv6-ah-full', bytes: ipv6AhFullPacket(), startProtocol: 'ipv6' },
      { name: 'ipv6-ah-truncated', bytes: ipv6AhTruncatedPacket(), startProtocol: 'ipv6' },
      { name: 'ipv6-srh-hmac', bytes: ipv6SrhHmacPacket(), startProtocol: 'ipv6' },
      { name: 'dns-nsec3', bytes: dnsNsec3Packet(), startProtocol: 'dns' },
      { name: 'dns-caa', bytes: dnsCaaPacket(), startProtocol: 'dns' },
      { name: 'dns-caa-truncated-tag', bytes: dnsCaaTruncatedTagPacket(), startProtocol: 'dns' },
      { name: 'bgp-standard-open', bytes: bgpStandardOpenPacket(), startProtocol: 'bgp' },
      { name: 'bgp-ext-open-9', bytes: bgpExtendedOpenPacket(), startProtocol: 'bgp' },
      { name: 'bgp-ext-open-300', bytes: bgpExtendedOpenLongPacket(), startProtocol: 'bgp' },
    ];
    for (const item of corpus) {
      assertPrefixesBounded(item.name, item.bytes, item.startProtocol);
    }
  });
});
