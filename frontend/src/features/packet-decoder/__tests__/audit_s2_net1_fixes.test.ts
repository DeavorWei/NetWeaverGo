import { describe, expect, it } from 'vitest';
import {
  bytesToHex,
  calculateChecksum16,
  decodePacket,
  hexToBytes,
} from '../engine';
import type { DecodedPacket, ParsedField } from '../engine';
import '../parsers';
import { buildIcmpv6Pseudo } from '../parsers/network/icmpv6';
import { SAMPLE_PACKETS } from '../data/samples';

// ---------------------------------------------------------------------------
// Shared helpers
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

function put32(b: Uint8Array, off: number, v: number): void {
  b[off] = (v >>> 24) & 0xff;
  b[off + 1] = (v >>> 16) & 0xff;
  b[off + 2] = (v >>> 8) & 0xff;
  b[off + 3] = v & 0xff;
}

function ascii(s: string): Uint8Array {
  return new TextEncoder().encode(s);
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

function named(fields: ParsedField[], name: string): ParsedField {
  const f = findField(fields, (x) => x.name === name);
  expect(f, 'missing field ' + name).toBeDefined();
  if (!f) throw new Error('missing field ' + name);
  return f;
}

function decodeRaw(bytes: Uint8Array, startProtocol?: string): DecodedPacket {
  return decodePacket(bytesToHex(bytes), startProtocol ? { startProtocol } : undefined);
}

function assertBounds(decoded: DecodedPacket, label: string): void {
  const rawLen = decoded.rawBytes.length;
  for (const layer of decoded.layers) {
    expect(layer.offset, label + ': ' + layer.protocol + ' offset').toBeGreaterThanOrEqual(0);
    expect(layer.length, label + ': ' + layer.protocol + ' length').toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, label + ': ' + layer.protocol + ' end').toBeLessThanOrEqual(rawLen);
    for (const f of allFields(layer.fields)) {
      expect(f.offset, label + ': ' + f.name + ' offset').toBeGreaterThanOrEqual(0);
      expect(f.length, label + ': ' + f.name + ' length').toBeGreaterThanOrEqual(0);
      expect(f.offset + f.length, label + ': ' + f.name + ' end').toBeLessThanOrEqual(rawLen);
    }
  }
}

function assertPrefixesBounded(name: string, bytes: Uint8Array, startProtocol?: string): void {
  for (let len = 1; len < bytes.length; len++) {
    const decoded = decodeRaw(bytes.subarray(0, len), startProtocol);
    assertBounds(decoded, name + ' prefix ' + len);
  }
}

// ---------------------------------------------------------------------------
// Wire builders
// ---------------------------------------------------------------------------

function buildIPv4(
  protocol: number,
  payload: Uint8Array,
  opts?: { options?: Uint8Array; totalLength?: number },
): Uint8Array {
  const options = opts?.options ?? new Uint8Array(0);
  const headerLen = 20 + options.length;
  const header = new Uint8Array(headerLen);
  header[0] = 0x40 | (headerLen / 4);
  const total = opts?.totalLength ?? headerLen + payload.length;
  header[2] = (total >> 8) & 0xff;
  header[3] = total & 0xff;
  header[4] = 0x12;
  header[5] = 0x34;
  header[6] = 0x40;
  header[7] = 0x00;
  header[8] = 64;
  header[9] = protocol;
  header[12] = 10;
  header[13] = 0;
  header[14] = 0;
  header[15] = 1;
  header[16] = 10;
  header[17] = 0;
  header[18] = 0;
  header[19] = 2;
  header.set(options, 20);
  const ck = calculateChecksum16(header);
  header[10] = (ck >> 8) & 0xff;
  header[11] = ck & 0xff;
  return concatBytes(header, payload);
}

function buildIPv6(
  nextHeader: number,
  payload: Uint8Array,
  srcHex = 'fe800000000000000000000000000001',
  dstHex = 'ff020000000000000000000000000005',
  payloadLenOverride?: number,
): Uint8Array {
  const hdr = new Uint8Array(40);
  hdr[0] = 0x60;
  const len = payloadLenOverride ?? payload.length;
  hdr[4] = (len >> 8) & 0xff;
  hdr[5] = len & 0xff;
  hdr[6] = nextHeader;
  hdr[7] = 64;
  hdr.set(hexToBytes(srcHex), 8);
  hdr.set(hexToBytes(dstHex), 24);
  return concatBytes(hdr, payload);
}

function buildIkeHeader(
  nextPayload: number,
  exchangeType: number,
  major: number,
  totalLength: number,
  flags = 0,
): Uint8Array {
  const hdr = new Uint8Array(28);
  hdr.fill(0x11, 0, 8);
  hdr.fill(0x22, 8, 16);
  hdr[16] = nextPayload;
  hdr[17] = major === 2 ? 0x20 : 0x10;
  hdr[18] = exchangeType;
  hdr[19] = flags;
  hdr.set(u32be(0), 20);
  hdr.set(u32be(totalLength), 24);
  return hdr;
}

function ikePayload(nextPayload: number, body: Uint8Array, reserved = 0): Uint8Array {
  return concatBytes(new Uint8Array([nextPayload, reserved]), u16be(4 + body.length), body);
}

function ikeV2Message(nextPayload: number, body: Uint8Array, reserved = 0, flags = 0x08): Uint8Array {
  const payload = ikePayload(0, body, reserved);
  const hdr = buildIkeHeader(nextPayload, 34, 2, 28 + payload.length, flags);
  return concatBytes(hdr, payload);
}

function ikeV1SaAttributesPacket(): Uint8Array {
  const attrs = [
    { type: 1, val: 1 },
    { type: 2, val: 2 },
    { type: 3, val: 1 },
    { type: 4, val: 1 },
    { type: 1, val: 5 },
  ];
  const transforms = attrs.map((a, i) => {
    const attr = concatBytes(u16be(0x8000 | a.type), u16be(a.val));
    return concatBytes(new Uint8Array([0, 0]), u16be(8 + attr.length), new Uint8Array([i + 1, 1, 0, 0]), attr);
  });
  const transformsLen = transforms.reduce((s, t) => s + t.length, 0);
  const propLen = 4 + 4 + transformsLen;
  const proposal = concatBytes(new Uint8Array([0, 0]), u16be(propLen), new Uint8Array([1, 1, 0, attrs.length]), ...transforms);
  const body = concatBytes(u32be(1), u32be(1), proposal);
  const payload = ikePayload(0, body);
  const hdr = buildIkeHeader(1, 2, 1, 28 + payload.length, 0);
  return concatBytes(hdr, payload);
}

function buildGreChecksumPacket(payload: Uint8Array): Uint8Array {
  // C=1 (0x8000), version 0, protocol 0x0800: checksum + offset then payload.
  const hdr = new Uint8Array(8);
  hdr[0] = 0x80;
  hdr[1] = 0x00;
  hdr[2] = 0x08;
  hdr[3] = 0x00;
  const full = concatBytes(hdr, payload);
  const ck = calculateChecksum16(full);
  full[4] = (ck >> 8) & 0xff;
  full[5] = ck & 0xff;
  return full;
}

function buildIgmpQuery(maxResp: number, group: number[] = [0, 0, 0, 0]): Uint8Array {
  const b = new Uint8Array(8);
  b[0] = 0x11;
  b[1] = maxResp;
  b[4] = group[0] ?? 0;
  b[5] = group[1] ?? 0;
  b[6] = group[2] ?? 0;
  b[7] = group[3] ?? 0;
  const ck = calculateChecksum16(b);
  b[2] = (ck >> 8) & 0xff;
  b[3] = ck & 0xff;
  return b;
}

function buildIgmpV3TruncatedReport(): Uint8Array {
  const b = new Uint8Array(28);
  b[0] = 0x22;
  b[6] = 0x00;
  b[7] = 0x02; // 2 records
  // Record #1: complete 8-byte record, no sources, no aux.
  b[8] = 1;
  b[12] = 224;
  b[13] = 0;
  b[14] = 0;
  b[15] = 1;
  // Record #2: 8-byte fixed header declares 3 sources + 1 aux word, only 4 bytes present.
  b[16] = 1;
  b[17] = 1;
  b[18] = 0;
  b[19] = 3;
  b[20] = 224;
  b[21] = 0;
  b[22] = 0;
  b[23] = 2;
  b[24] = 10;
  b[25] = 0;
  b[26] = 0;
  b[27] = 1;
  const ck = calculateChecksum16(b);
  b[2] = (ck >> 8) & 0xff;
  b[3] = ck & 0xff;
  return b;
}

function buildMldQuery(maxResp: number, v2: boolean): Uint8Array {
  const b = new Uint8Array(v2 ? 28 : 24);
  b[0] = 130;
  b[4] = (maxResp >> 8) & 0xff;
  b[5] = maxResp & 0xff;
  if (v2) b[25] = 10;
  return b;
}

function buildSpfc(slice: number, delaysum: number, flag = 0, priority = 0x80): Uint8Array {
  const b = new Uint8Array(32);
  b[0] = 170;
  b[1] = 0;
  b[4] = flag;
  b[5] = priority;
  put32(b, 8, 100);
  put32(b, 24, delaysum);
  put32(b, 28, slice);
  return b;
}

function withIcmpv6Checksum(payload: Uint8Array, srcHex: string, dstHex: string): Uint8Array {
  const copy = new Uint8Array(payload);
  copy[2] = 0;
  copy[3] = 0;
  const pseudo = buildIcmpv6Pseudo(hexToBytes(srcHex), hexToBytes(dstHex), copy);
  const ck = calculateChecksum16(pseudo);
  copy[2] = (ck >> 8) & 0xff;
  copy[3] = ck & 0xff;
  return copy;
}

function bierCore(bsl: number, bitStringLen: number, proto = 0, bfirId = 10): Uint8Array {
  const core = new Uint8Array(12 + bitStringLen);
  const biftId = (1 << 16) | (2 << 8) | 3; // BIFT-ID BSL=1, Sub-Domain=2, Set ID=3
  put32(core, 0, ((biftId << 12) | (5 << 9) | (1 << 8) | 64) >>> 0);
  put32(core, 4, ((0 << 24) | (bsl << 20) | 0x12345) >>> 0);
  put32(core, 8, (0x40000000 | (10 << 22) | (proto << 16) | bfirId) >>> 0);
  return core;
}

function buildDoh(nextHeader: number, optionData: Uint8Array): Uint8Array {
  const option = concatBytes(new Uint8Array([0x7a, optionData.length]), optionData);
  let options = option;
  while ((options.length + 2) % 8 !== 0) options = concatBytes(options, new Uint8Array([0x00]));
  const hdrExtLen = (2 + options.length) / 8 - 1;
  return concatBytes(new Uint8Array([nextHeader, hdrExtLen]), options);
}

function buildEthernet(etherType: number, payload: Uint8Array): Uint8Array {
  return concatBytes(hexToBytes('001122334455'), hexToBytes('aabbccddeeff'), u16be(etherType), payload);
}

function buildBierMode4(nextHeader: number, inner: Uint8Array, bsl = 1): Uint8Array {
  const doh = buildDoh(nextHeader, bierCore(bsl, bsl === 0 ? 0 : (1 << (bsl + 5)) / 8));
  const outer = buildIPv6(60, concatBytes(doh, inner), '20010db8000000000000000000000001', '20010db8000000000000000000000002');
  return buildEthernet(0xab37, outer);
}

// ---------------------------------------------------------------------------
// 1. IKE / IPsec attribute and header fixes
// ---------------------------------------------------------------------------

describe('IKE identity types and IKEv1 attribute tables', () => {
  it('maps RFC 7296 ID types 1..6 and decodes address+mask identities', () => {
    const cases: { type: number; data: Uint8Array; name: string; display: string }[] = [
      { type: 1, data: hexToBytes('0a000001'), name: 'ID_IPV4_ADDR', display: '10.0.0.1' },
      { type: 2, data: ascii('host.example'), name: 'ID_FQDN', display: 'host.example' },
      { type: 3, data: ascii('user@example'), name: 'ID_USER_FQDN', display: 'user@example' },
      { type: 4, data: concatBytes(hexToBytes('0a000000'), hexToBytes('ffffff00')), name: 'ID_IPV4_ADDR_SUBNET', display: '10.0.0.0 / 255.255.255.0' },
      { type: 5, data: hexToBytes('20010db8000000000000000000000001'), name: 'ID_IPV6_ADDR', display: '2001:db8::1' },
      { type: 6, data: concatBytes(hexToBytes('20010db8000000000000000000000001'), hexToBytes('ffffffffffffffff0000000000000000')), name: 'ID_IPV6_ADDR_SUBNET', display: '2001:db8::1 / ffff:ffff:ffff:ffff::' },
    ];
    for (const c of cases) {
      const body = concatBytes(new Uint8Array([c.type, 0, 0, 0]), c.data);
      const pkt = ikeV2Message(35, body);
      const decoded = decodeRaw(pkt, 'ike');
      assertBounds(decoded, 'ike-id-' + c.type);
      const layer = decoded.layers[0];
      expect(layer?.protocol).toBe('IKEv2');
      const idType = named(layer?.fields ?? [], 'ID Type');
      expect(idType.displayValue).toContain(c.name);
      const idData = named(layer?.fields ?? [], 'Identity Data');
      expect(idData.displayValue).toBe(c.display);
      if (c.type === 4 || c.type === 6) {
        expect(named(idData.children ?? [], 'Address').offset).toBeGreaterThanOrEqual(0);
        expect(named(idData.children ?? [], 'Subnet Mask').value).toBe(c.type === 4 ? '255.255.255.0' : 'ffff:ffff:ffff:ffff::');
      }
    }
  });

  it('looks up IKEv1 attributes by attrType table: encryption, hash, auth, group', () => {
    const decoded = decodeRaw(ikeV1SaAttributesPacket(), 'ike');
    assertBounds(decoded, 'ikev1-attrs');
    const layer = decoded.layers[0];
    expect(layer?.protocol).toBe('ISAKMP (IKEv1)');
    const t1 = named(layer?.fields ?? [], 'Transform #1');
    const t2 = named(layer?.fields ?? [], 'Transform #2');
    const t3 = named(layer?.fields ?? [], 'Transform #3');
    const t4 = named(layer?.fields ?? [], 'Transform #4');
    const t5 = named(layer?.fields ?? [], 'Transform #5');
    expect(t1.children?.[0]?.displayValue).toContain('DES-CBC');
    expect(t2.children?.[0]?.displayValue).toContain('HMAC-SHA1');
    expect(t2.children?.[0]?.displayValue).not.toContain('3DES-CBC');
    expect(t3.children?.[0]?.displayValue).toContain('Pre-Shared Key');
    expect(t3.children?.[0]?.displayValue).not.toContain('DES-CBC');
    expect(t4.children?.[0]?.displayValue).toContain('768-bit');
    expect(t4.children?.[0]?.displayValue).not.toContain('DES-CBC');
    expect(t5.children?.[0]?.displayValue).toContain('3DES-CBC');
  });

  it('decodes IKEv2 flags with MSB-0 bit offsets R=2, V=3, I=4', () => {
    const hdr = buildIkeHeader(0, 34, 2, 28, 0x38);
    const decoded = decodeRaw(hdr, 'ike');
    assertBounds(decoded, 'ike-flags');
    const layer = decoded.layers[0];
    const bits = named(layer?.fields ?? [], 'Flag Bits').children ?? [];
    const r = named(bits, 'Response (R)');
    const v = named(bits, 'Version (V)');
    const i = named(bits, 'Initiator (I)');
    expect(r.bitOffset).toBe(2);
    expect(v.bitOffset).toBe(3);
    expect(i.bitOffset).toBe(4);
    expect(r.value).toBe(1);
    expect(v.value).toBe(1);
    expect(i.value).toBe(1);
  });

  it('splits the generic IKE payload header C bit and 7-bit Reserved field', () => {
    const pkt = ikeV2Message(40, new Uint8Array([1, 2, 3, 4]), 0x85, 0x08);
    const decoded = decodeRaw(pkt, 'ike');
    assertBounds(decoded, 'ike-payload-header');
    const layer = decoded.layers[0];
    const c = named(layer?.fields ?? [], 'Critical (C)');
    const r = named(layer?.fields ?? [], 'Reserved');
    expect(c.value).toBe(1);
    expect(c.bitOffset).toBe(0);
    expect(c.bitLength).toBe(1);
    expect(r.value).toBe(5);
    expect(r.bitOffset).toBe(1);
    expect(r.bitLength).toBe(7);
  });
});

// ---------------------------------------------------------------------------
// 2. IPv6 extension-header and payload-length fixes
// ---------------------------------------------------------------------------

describe('IPv6 fragment / SRH / DOH / payload / AH fixes', () => {
  it('treats a Fragment header as fixed 8 bytes and shows the real Reserved byte', () => {
    const frag = new Uint8Array([17, 0x07, 0x00, 0x00, 0x12, 0x34, 0x56, 0x78]);
    const udp = new Uint8Array([0x04, 0xd2, 0x16, 0x2e, 0x00, 0x08, 0x00, 0x00]);
    const pkt = buildIPv6(44, concatBytes(frag, udp));
    const decoded = decodeRaw(pkt, 'ipv6');
    assertBounds(decoded, 'ipv6-fragment');
    const layer = decoded.layers[0];
    expect(layer?.protocol).toBe('IPv6');
    const reserved = named(layer?.fields ?? [], 'Reserved');
    expect(reserved.value).toBe(7);
    expect(reserved.displayValue).toBe('0x07');
    expect(decoded.layers[1]?.protocol).toBe('UDP');
    expect(decoded.layers[1]?.offset).toBe(48);
  });

  it('handles SRH trailing single-byte Pad1 TLVs and links docKey to SRv6', () => {
    const srh = concatBytes(
      new Uint8Array([59, 3, 4, 0, 0, 0, 0, 0]),
      hexToBytes('20010db8000000000000000000000001'),
      new Uint8Array(8), // eight Pad1 TLVs, including the final single byte
    );
    const pkt = buildIPv6(43, srh);
    const decoded = decodeRaw(pkt, 'ipv6');
    assertBounds(decoded, 'ipv6-srh-pad1');
    const layer = decoded.layers[0];
    expect(layer?.docKey).toBe('cd_feature_segment_routing_ipv6_message');
    const pads = allFields(layer?.fields ?? []).filter((f) => f.name === 'SRH TLV: Pad1');
    expect(pads.length).toBe(8);
    expect(pads[7]?.offset).toBe(71);
    expect(pads[7]?.length).toBe(1);
  });

  it('parses the complete BIERv6 DOH option (0x7A) including BIFT-ID decomposition and reserved BSL hints', () => {
    const pkt = buildIPv6(60, buildDoh(17, bierCore(1, 8)));
    const decoded = decodeRaw(pkt, 'ipv6');
    assertBounds(decoded, 'ipv6-bier-doh');
    const layer = decoded.layers[0];
    const opt = named(layer?.fields ?? [], 'BIERv6 Option');
    const children = opt.children ?? [];
    const bift = named(children, 'BIFT-ID');
    expect(bift.value).toBe(0x010203);
    expect(bift.displayValue).toContain('BSL=1, Sub-Domain=2, Set ID=3');
    expect(named(bift.children ?? [], 'BSL').value).toBe(1);
    expect(named(bift.children ?? [], 'Sub-Domain').value).toBe(2);
    expect(named(bift.children ?? [], 'Set ID').value).toBe(3);
    expect(named(children, 'Traffic Class (TC)').value).toBe(5);
    expect(named(children, 'S bit').value).toBe(1);
    expect(named(children, 'TTL').value).toBe(64);
    expect(named(children, 'Nibble').value).toBe(0);
    expect(named(children, 'Ver').value).toBe(0);
    expect(named(children, 'BitString Length (BSL)').displayValue).toContain('64 bits');
    expect(named(children, 'Entropy').value).toBe(0x12345);
    expect(named(children, 'OAM').value).toBe(1);
    expect(named(children, 'Rsv').value).toBe(0);
    expect(named(children, 'DSCP').value).toBe(10);
    expect(named(children, 'Proto').value).toBe(0);
    expect(named(children, 'BFIR-ID').value).toBe(10);
    expect(named(children, 'BitString').length).toBe(8);
    expect(named(children, 'Nibble').displayValue).toContain('RFC 8296');
    expect(findField(children, (f) => f.name === 'BSL Reserved Hint')).toBeUndefined();

    for (const bsl of [0, 4, 5]) {
      const bitStringLen = bsl === 0 ? 0 : bsl === 4 ? 64 : 128;
      const packet = buildIPv6(60, buildDoh(17, bierCore(bsl, bitStringLen)));
      const d = decodeRaw(packet, 'ipv6');
      assertBounds(d, 'ipv6-bier-bsl-' + bsl);
      const option = named(d.layers[0]?.fields ?? [], 'BIERv6 Option');
      const hint = findField(option.children ?? [], (f) => f.name === 'BSL Reserved Hint');
      expect(hint, 'missing BSL hint for ' + bsl).toBeDefined();
      expect(hint?.displayValue).toContain('reserved');
    }
  });

  it('keeps Payload Length 0 payload empty and supports the HBH Jumbo Payload option (0xC2)', () => {
    const empty = decodeRaw(buildIPv6(59, ascii('pad!'), undefined, undefined, 0), 'ipv6');
    assertBounds(empty, 'ipv6-zero-payload');
    expect(empty.layers[0]?.payload).toBeNull();
    expect(empty.layers[0]?.length).toBe(40);

    const jumboLen = 24;
    const hbh = new Uint8Array([59, 0, 0xc2, 4, 0, 0, 0, jumboLen]);
    const data = new Uint8Array(16).fill(0x5a);
    const jumbo = decodeRaw(buildIPv6(0, concatBytes(hbh, data), undefined, undefined, 0), 'ipv6');
    assertBounds(jumbo, 'ipv6-jumbo');
    const jumboField = named(jumbo.layers[0]?.fields ?? [], 'Jumbo Payload Length');
    expect(jumboField.value).toBe(jumboLen);
    expect(jumbo.layers[0]?.payload?.length).toBe(16);
    expect(jumbo.layers[0]?.truncated).toBeUndefined();
  });

  it('marks IPv6 truncated payload length with warning/truncated', () => {
    const pkt = buildIPv6(59, new Uint8Array(8), undefined, undefined, 100);
    const decoded = decodeRaw(pkt, 'ipv6');
    assertBounds(decoded, 'ipv6-truncated');
    const layer = decoded.layers[0];
    expect(layer?.truncated).toBe(true);
    expect(layer?.warnings?.length ?? 0).toBeGreaterThan(0);
    expect(named(layer?.fields ?? [], 'Payload Length Truncation Warning').tags ?? []).toContain('Warning');
  });

  it('accepts a trailing single-byte Pad1 in an Options header', () => {
    const hbh = new Uint8Array([59, 0, 1, 3, 0, 0, 0, 0]); // PadN(5B) + Pad1(1B)
    const decoded = decodeRaw(buildIPv6(0, hbh), 'ipv6');
    assertBounds(decoded, 'ipv6-hbh-pad1');
    const layer = decoded.layers[0];
    expect(findField(layer?.fields ?? [], (f) => f.name === 'Pad1 Option' && f.offset === 47)).toBeDefined();
  });

  it('flags malformed inline AH lengths (less than 12 bytes or not a multiple of 8)', () => {
    const notMultiple = new Uint8Array([59, 1, 0, 0, 0x11, 0x22, 0x33, 0x44, 0, 0, 0, 1]);
    const d1 = decodeRaw(buildIPv6(51, notMultiple), 'ipv6');
    assertBounds(d1, 'ipv6-ah-not-multiple');
    const ah1 = named(d1.layers[0]?.fields ?? [], 'Authentication Header (AH)');
    expect(ah1.isError).toBe(true);
    expect(ah1.tags ?? []).toContain('Error');

    const lessThan12 = new Uint8Array([59, 0, 0, 0, 0x11, 0x22, 0x33, 0x44]);
    const d2 = decodeRaw(buildIPv6(51, lessThan12), 'ipv6');
    assertBounds(d2, 'ipv6-ah-less-12');
    const ah2 = named(d2.layers[0]?.fields ?? [], 'Authentication Header (AH)');
    expect(ah2.isError).toBe(true);
  });

  it('expands nextHeaderName for common documented protocol values', () => {
    const cases: { proto: number; name: string }[] = [
      { proto: 20, name: 'HMP' },
      { proto: 27, name: 'RDP' },
      { proto: 54, name: 'NARP' },
      { proto: 124, name: 'ISIS' },
      { proto: 126, name: 'CRTP' },
      { proto: 127, name: 'CRUDP' },
      { proto: 136, name: 'UDPLite' },
      { proto: 143, name: 'Ethernet' },
    ];
    for (const c of cases) {
      const d = decodeRaw(buildIPv6(c.proto, new Uint8Array(0)), 'ipv6');
      assertBounds(d, 'ipv6-next-' + c.proto);
      const nh = named(d.layers[0]?.fields ?? [], 'Next Header');
      expect(nh.displayValue).toContain(c.name);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. IPv4 options, protocol table, truncation
// ---------------------------------------------------------------------------

describe('IPv4 option and truncation fixes', () => {
  it('decodes Security (130) and Stream ID (136) options', () => {
    const security = new Uint8Array([130, 11, 0x12, 0x34, 0x00, 0x01, 0x00, 0xff, 0xaa, 0xbb, 0xcc, 0x00]);
    const pkt = buildIPv4(59, new Uint8Array(0), { options: security });
    const decoded = decodeRaw(pkt, 'ipv4');
    assertBounds(decoded, 'ipv4-security');
    const layer = decoded.layers[0];
    expect(named(layer?.fields ?? [], 'Security (SSS)').value).toBe(0x1234);
    expect(named(layer?.fields ?? [], 'Compartments (CCC)').value).toBe(0x0001);
    expect(named(layer?.fields ?? [], 'Handling Restrictions (HHH)').value).toBe(0x00ff);
    expect(named(layer?.fields ?? [], 'Transmission Control Code (TCC)').value).toBe(0xaabbcc);

    const stream = new Uint8Array([136, 4, 0x12, 0x34]);
    const pkt2 = buildIPv4(59, new Uint8Array(0), { options: stream });
    const d2 = decodeRaw(pkt2, 'ipv4');
    assertBounds(d2, 'ipv4-stream-id');
    const sid = named(d2.layers[0]?.fields ?? [], 'Stream ID');
    expect(sid.value).toBe(0x1234);
    expect(sid.offset).toBe(22);
    expect(sid.length).toBe(2);
  });

  it('marks Total Length larger than available bytes as truncated with a warning', () => {
    const pkt = buildIPv4(59, new Uint8Array(8), { totalLength: 60 });
    const decoded = decodeRaw(pkt, 'ipv4');
    assertBounds(decoded, 'ipv4-truncated');
    const layer = decoded.layers[0];
    expect(layer?.truncated).toBe(true);
    expect(layer?.warnings?.length ?? 0).toBeGreaterThan(0);
    expect(named(layer?.fields ?? [], 'Truncation Warning').value).toBe(60);
    expect(layer?.length).toBe(28);
  });

  it('includes HMP/RDP/NARP/ISIS/CRTP/CRUDP/UDPLite protocol names', () => {
    const cases: { proto: number; name: string }[] = [
      { proto: 20, name: 'HMP' },
      { proto: 27, name: 'RDP' },
      { proto: 54, name: 'NARP' },
      { proto: 124, name: 'ISIS' },
      { proto: 126, name: 'CRTP' },
      { proto: 127, name: 'CRUDP' },
      { proto: 136, name: 'UDPLite' },
    ];
    for (const c of cases) {
      const d = decodeRaw(buildIPv4(c.proto, new Uint8Array(0)), 'ipv4');
      assertBounds(d, 'ipv4-proto-' + c.proto);
      expect(named(d.layers[0]?.fields ?? [], 'Protocol').displayValue).toContain(c.name);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. ICMPv6 ND options, RA flags, type names
// ---------------------------------------------------------------------------

describe('ICMPv6 ND option and type fixes', () => {
  it('bounds DNSSL domain parsing to both the option end and valid domains', () => {
    const domain = new Uint8Array([7, 101, 120, 97, 109, 112, 108, 101, 3, 99, 111, 109, 0, 0, 0, 0]);
    const dnssl = concatBytes(new Uint8Array([31, 3, 0, 0]), u32be(600), domain);
    const mtu = new Uint8Array([5, 1, 0, 0, 0, 0, 0x05, 0xdc]);
    const ra = concatBytes(new Uint8Array([134, 0, 0, 0, 64, 0, 0, 0]), u32be(0), u32be(0), dnssl, mtu);
    const d = decodeRaw(ra, 'icmpv6');
    assertBounds(d, 'icmpv6-dnssl-valid');
    expect(named(d.layers[0]?.fields ?? [], 'Search Domain').value).toBe('example.com');
    expect(findField(d.layers[0]?.fields ?? [], (f) => f.name === 'MTU' && f.value === 1500)).toBeDefined();

    const brokenDnssl = concatBytes(new Uint8Array([31, 2, 0, 0]), u32be(600), new Uint8Array([12, 97, 97, 97, 97, 97, 97, 97]));
    const ra2 = concatBytes(new Uint8Array([134, 0, 0, 0, 64, 0, 0, 0]), u32be(0), u32be(0), brokenDnssl, mtu);
    const d2 = decodeRaw(ra2, 'icmpv6');
    assertBounds(d2, 'icmpv6-dnssl-boundary');
    expect(findField(d2.layers[0]?.fields ?? [], (f) => f.name === 'Search Domain')).toBeUndefined();
    expect(findField(d2.layers[0]?.fields ?? [], (f) => f.name === 'MTU' && f.value === 1500)).toBeDefined();
  });

  it('decodes RA Proxy (P) and Reserved (Rsv) flag bits', () => {
    const flags = 0x80 | 0x40 | 0x20 | 0x08 | 0x04 | 0x02;
    const ra = concatBytes(new Uint8Array([134, 0, 0, 0, 64, flags, 0, 0]), u32be(0), u32be(0));
    const d = decodeRaw(ra, 'icmpv6');
    assertBounds(d, 'icmpv6-ra-flags');
    const p = named(d.layers[0]?.fields ?? [], 'Proxy (P)');
    const rsv = named(d.layers[0]?.fields ?? [], 'Reserved (Rsv)');
    expect(p.value).toBe(1);
    expect(p.bitOffset).toBe(5);
    expect(rsv.value).toBe(2);
    expect(rsv.bitOffset).toBe(6);
  });

  it('reads ND Link-Layer Address options of variable length (hex, not only fixed MAC)', () => {
    const opt1 = concatBytes(new Uint8Array([1, 2]), hexToBytes('00112233445566778899aabbccdd'));
    const opt2 = concatBytes(new Uint8Array([2, 1]), hexToBytes('001122334455'));
    const ns = concatBytes(new Uint8Array([135, 0, 0, 0]), u32be(0), hexToBytes('20010db8000000000000000000000001'), opt1, opt2);
    const d = decodeRaw(ns, 'icmpv6');
    assertBounds(d, 'icmpv6-nd-lla');
    const opt1Layer = named(d.layers[0]?.fields ?? [], 'Source Link-Layer Address');
    const lla1 = named(opt1Layer.children ?? [], 'Link-Layer Address');
    expect(lla1.length).toBe(14);
    expect(lla1.value).toBe('00112233445566778899aabbccdd');
    const opt2Layer = named(d.layers[0]?.fields ?? [], 'Target Link-Layer Address');
    const lla2 = named(opt2Layer.children ?? [], 'Link-Layer Address');
    expect(lla2.length).toBe(6);
    expect(lla2.value).toBe('00:11:22:33:44:55');
  });

  it('names reserved/private ICMPv6 types 127, 200, 201 and 255', () => {
    const cases: { type: number; name: string }[] = [
      { type: 127, name: 'Reserved for expansion of ICMPv6 error messages' },
      { type: 200, name: 'Private experimentation' },
      { type: 201, name: 'Private experimentation' },
      { type: 255, name: 'Reserved for expansion of ICMPv6 informational messages' },
    ];
    for (const c of cases) {
      const d = decodeRaw(new Uint8Array([c.type, 0, 0, 0]), 'icmpv6');
      assertBounds(d, 'icmpv6-type-' + c.type);
      expect(named(d.layers[0]?.fields ?? [], 'Type').displayValue).toContain(c.name);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. SPFC
// ---------------------------------------------------------------------------

describe('SPFC validation, checksum and documented field order', () => {
  it('decodes Delaysum at 24 and Subscriber at 28, validates the ICMPv6 pseudo checksum', () => {
    const src = '20010db8000000000000000000000001';
    const dst = '20010db8000000000000000000000002';
    const spfc = withIcmpv6Checksum(buildSpfc(100, 250), src, dst);
    const decoded = decodeRaw(buildIPv6(58, spfc, src, dst), 'ipv6');
    assertBounds(decoded, 'spfc-ipv6');
    const layer = decoded.layers[1];
    expect(layer?.protocol).toBe('SPFC');
    expect(layer?.docKey).toBe('cd_feature_spfc_message');
    expect(layer?.offset).toBe(40);
    expect(named(layer?.fields ?? [], 'Delaysum').offset).toBe(64);
    expect(named(layer?.fields ?? [], 'Delaysum').value).toBe(250);
    const sub = named(layer?.fields ?? [], 'Subscriber / Slice ID');
    expect(sub.offset).toBe(68);
    expect(sub.value).toBe(100);
    const checksum = named(layer?.fields ?? [], 'Checksum');
    expect(checksum.checksumStatus).toBe('valid');
    expect(checksum.isError).toBeFalsy();
    expect(layer?.isError).toBeFalsy();
  });

  it('round-trips direct SPFC without context as unchecked and rejects wrong Type/Code', () => {
    const direct = decodeRaw(buildSpfc(100, 250), 'spfc');
    assertBounds(direct, 'spfc-direct');
    const layer = direct.layers[0];
    expect(layer?.protocol).toBe('SPFC');
    expect(named(layer?.fields ?? [], 'Checksum').checksumStatus).toBe('unchecked');
    expect(named(layer?.fields ?? [], 'Subscriber / Slice ID').offset).toBe(28);

    const wrongType = buildSpfc(100, 250);
    wrongType[0] = 0;
    expect(decodeRaw(wrongType, 'spfc').layers[0]?.protocol).not.toBe('SPFC');
    const wrongCode = buildSpfc(100, 250);
    wrongCode[1] = 1;
    expect(decodeRaw(wrongCode, 'spfc').layers[0]?.protocol).not.toBe('SPFC');
  });

  it('flags an invalid SPFC pseudo checksum with checksumStatus/isError', () => {
    const src = '20010db8000000000000000000000001';
    const dst = '20010db8000000000000000000000002';
    const spfc = withIcmpv6Checksum(buildSpfc(100, 250), src, dst);
    spfc[2] = (spfc[2] ?? 0) ^ 0xff;
    const decoded = decodeRaw(buildIPv6(58, spfc, src, dst), 'ipv6');
    assertBounds(decoded, 'spfc-bad-checksum');
    const layer = decoded.layers[1];
    expect(layer?.protocol).toBe('SPFC');
    const checksum = named(layer?.fields ?? [], 'Checksum');
    expect(checksum.checksumStatus).toBe('invalid');
    expect(checksum.isError).toBe(true);
    expect(layer?.isError).toBe(true);
    expect(layer?.warnings?.length ?? 0).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 6. GRE
// ---------------------------------------------------------------------------

describe('GRE checksum and RFC flags fixes', () => {
  it('validates the C=1 RFC 1071 checksum and reports RFC 2784 Reserved0 / RFC 1701 Flags', () => {
    const pkt = buildGreChecksumPacket(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const decoded = decodeRaw(pkt, 'gre');
    assertBounds(decoded, 'gre-checksum-valid');
    const layer = decoded.layers[0];
    const ck = named(layer?.fields ?? [], 'Checksum');
    expect(ck.checksumStatus).toBe('valid');
    expect(ck.tags ?? []).toContain('Checksum OK');
    expect(ck.isError).toBeFalsy();
    const reserved0 = named(layer?.fields ?? [], 'Reserved0 (RFC 2784)');
    expect(reserved0.value).toBe(0);
    expect(reserved0.description).toContain('置 0');
    const flags = named(layer?.fields ?? [], 'Flags (RFC 1701)');
    expect(flags.value).toBe(0);
    expect(flags.displayValue).toContain('must be 0');

    const bad = new Uint8Array(pkt);
    bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 0xff;
    const d2 = decodeRaw(bad, 'gre');
    assertBounds(d2, 'gre-checksum-invalid');
    const ck2 = named(d2.layers[0]?.fields ?? [], 'Checksum');
    expect(ck2.checksumStatus).toBe('invalid');
    expect(ck2.isError).toBe(true);
    expect(d2.layers[0]?.warnings?.length ?? 0).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 7. IGMP / MLD
// ---------------------------------------------------------------------------

describe('IGMPv1/v2/v3 and MLDv1/v2 fixes', () => {
  it('decodes IGMPv2 Query Max Resp Time >= 128 as plain 1/10 s', () => {
    const d = decodeRaw(buildIgmpQuery(128), 'igmp');
    assertBounds(d, 'igmpv2-query-128');
    expect(d.layers[0]?.protocol).toBe('IGMPv2');
    expect(named(d.layers[0]?.fields ?? [], 'Max Response Time').displayValue).toBe('12.8 sec (128)');
  });

  it('splits IGMPv1 Version/Type nibbles and labels byte 1 Unused', () => {
    const report = new Uint8Array([0x12, 0, 0, 0, 224, 0, 0, 1]);
    const ck = calculateChecksum16(report);
    report[2] = (ck >> 8) & 0xff;
    report[3] = ck & 0xff;
    const d = decodeRaw(report, 'igmp');
    assertBounds(d, 'igmpv1-report');
    expect(d.layers[0]?.protocol).toBe('IGMPv1');
    const type = named(d.layers[0]?.fields ?? [], 'Type');
    const version = named(type.children ?? [], 'Version');
    expect(version.value).toBe(1);
    expect(version.bitOffset).toBe(0);
    expect(named(type.children ?? [], 'Type').value).toBe(2);
    const unused = named(d.layers[0]?.fields ?? [], 'Unused');
    expect(unused.offset).toBe(1);

    const query = buildIgmpQuery(0);
    query[0] = 0x11;
    query[1] = 0;
    const ck2 = calculateChecksum16(query);
    query[2] = (ck2 >> 8) & 0xff;
    query[3] = ck2 & 0xff;
    const dq = decodeRaw(query, 'igmp');
    assertBounds(dq, 'igmpv1-query');
    expect(dq.layers[0]?.protocol).toBe('IGMPv1');
    expect(named(named(dq.layers[0]?.fields ?? [], 'Type').children ?? [], 'Version').value).toBe(1);
    expect(named(dq.layers[0]?.fields ?? [], 'Unused').offset).toBe(1);
  });

  it('checks IGMPv3 Group Record boundaries and flags truncated records', () => {
    const d = decodeRaw(buildIgmpV3TruncatedReport(), 'igmp');
    assertBounds(d, 'igmpv3-truncated');
    const layer = d.layers[0];
    expect(layer?.protocol).toBe('IGMPv3');
    expect(layer?.truncated).toBe(true);
    expect(layer?.warnings?.length ?? 0).toBeGreaterThan(0);
    expect(named(layer?.fields ?? [], 'IGMPv3 Report Warning').tags ?? []).toContain('Warning');
    const records = allFields(layer?.fields ?? []).filter((f) => f.name.startsWith('Group Record['));
    expect(records.length).toBe(2);
    const second = records[1];
    expect(second?.isError).toBe(true);
    expect(second?.tags ?? []).toContain('Truncated');
    const sources = (second?.children ?? []).filter((f) => f.name.startsWith('Source['));
    expect(sources.length).toBe(1);
    expect(findField(second?.children ?? [], (f) => f.name === 'Auxiliary Data')).toBeUndefined();
  });

  it('decodes MLDv1 Query Max Response Delay >= 0x8000 as plain milliseconds and MLDv2 as float', () => {
    const v1 = decodeRaw(buildMldQuery(0x9000, false), 'mld');
    assertBounds(v1, 'mldv1-query-9000');
    expect(v1.layers[0]?.protocol).toBe('MLDv1');
    const f1 = named(v1.layers[0]?.fields ?? [], 'Maximum Response Code/Delay');
    expect(f1.displayValue).toContain('36864 ms');
    expect(f1.displayValue).toContain('plain milliseconds');
    expect(f1.displayValue).not.toContain('float encoded');

    const v2 = decodeRaw(buildMldQuery(0x9000, true), 'mld');
    assertBounds(v2, 'mldv2-query-9000');
    expect(v2.layers[0]?.protocol).toBe('MLDv2');
    const f2 = named(v2.layers[0]?.fields ?? [], 'Maximum Response Code/Delay');
    expect(f2.displayValue).toContain('65536 ms');
    expect(f2.displayValue).toContain('float encoded');
  });
});

// ---------------------------------------------------------------------------
// 8. BIERv6 and IP-in-IP
// ---------------------------------------------------------------------------

describe('BIERv6 dispatch and IP-in-IP doc fixes', () => {
  it('Mode 1 prefers DOH Next Header over the documented-fixed Word3.Proto', () => {
    const doh = buildDoh(59, bierCore(1, 8, 4));
    const d = decodeRaw(doh, 'bierv6');
    assertBounds(d, 'bierv6-mode1-nh59');
    const layer = d.layers[0];
    expect(layer?.protocol).toBe('BIERv6');
    expect(layer?.nextProtocol).toBeNull();
  });

  it('Mode 4 dispatches inner payload via DOH Next Header 4/41/143', () => {
    const v6 = decodeRaw(buildBierMode4(41, buildIPv6(59, new Uint8Array(0))), undefined);
    assertBounds(v6, 'bierv6-mode4-ipv6');
    expect(v6.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'BIERv6', 'IPv6']);
    expect(v6.layers[1]?.nextProtocol).toBe('ipv6');

    const v4 = decodeRaw(buildBierMode4(4, buildIPv4(59, new Uint8Array(0))), undefined);
    assertBounds(v4, 'bierv6-mode4-ipv4');
    expect(v4.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'BIERv6', 'IPv4']);
    expect(v4.layers[1]?.nextProtocol).toBe('ipv4');

    const eth = decodeRaw(buildBierMode4(143, new Uint8Array(0)), undefined);
    assertBounds(eth, 'bierv6-mode4-ethernet');
    expect(eth.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'BIERv6']);
    expect(eth.layers[1]?.nextProtocol).toBe('ethernet');
  });

  it('documents Huawei Nibble=0 and RFC 8296 Nibble=5 in BIERv6 field descriptions', () => {
    const sample = SAMPLE_PACKETS.find((s) => s.id === 'net-bierv6-multicast');
    expect(sample).toBeDefined();
    const d = decodeRaw(hexToBytes(sample?.hex ?? ''), 'bierv6');
    assertBounds(d, 'bierv6-nibble');
    const nibble = named(d.layers[0]?.fields ?? [], 'Nibble');
    expect(nibble.displayValue).toContain('Huawei BIERv6');
    expect(nibble.displayValue).toContain('RFC 8296');
    expect(nibble.displayValue).toContain('5');
    expect(nibble.description).toContain('固定填 0');
  });

  it('keeps IP-in-IP protocol 4 on cd_feature_ipinip_message_format even with 2002::/16 inner addresses', () => {
    const inner = buildIPv6(59, new Uint8Array(0), '200200c0000201000000000000000001', '20010db8000000000000000000000001');
    const outer = buildIPv4(4, inner);
    const d = decodeRaw(outer, 'ipv4');
    assertBounds(d, 'ipinip-2002');
    const ipip = d.layers.find((l) => l.protocol === 'IP-in-IP');
    expect(ipip?.docKey).toBe('cd_feature_ipinip_message_format');
    expect(d.layers.some((l) => l.docKey === 'cd_feature_6to4_message_format')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 8b. Re-audit fixes: MLD/IGMP, GRE, IKEv1, IPv6 slicing/APN6, BIERv6, ICMPv6
// ---------------------------------------------------------------------------

describe('re-audit network fixes', () => {
  it('emits MLDv2/IGMPv3 Resv fields, group-and-source summaries and bounded MLD records', () => {
    const mld = new Uint8Array(44);
    mld[0] = 130;
    mld.set(hexToBytes('ff020000000000000000000000000001'), 8);
    mld[24] = 0xa8; // Resv=0xA, S=1, QRV=0
    mld[27] = 1; // one source
    mld.set(hexToBytes('20010db8000000000000000000000001'), 28);
    const mldDecoded = decodeRaw(mld, 'mld');
    assertBounds(mldDecoded, 'mldv2-gss-query');
    const mldLayer = mldDecoded.layers[0];
    expect(mldLayer?.summary).toContain('MLDv2 Group-and-Source-Specific Query for ff02::1');
    const mldResv = named(mldLayer?.fields ?? [], 'Resv');
    expect(mldResv.value).toBe(0x0a);
    expect(mldResv.offset).toBe(24);
    expect(mldResv.bitOffset).toBe(0);
    expect(mldResv.bitLength).toBe(4);

    const igmp = new Uint8Array(16);
    igmp[0] = 0x11;
    igmp.set([239, 1, 1, 1], 4);
    igmp[8] = 0xa8;
    igmp[9] = 10;
    igmp[11] = 1;
    igmp.set([10, 0, 0, 1], 12);
    const igmpDecoded = decodeRaw(igmp, 'igmp');
    assertBounds(igmpDecoded, 'igmpv3-gss-query');
    const igmpLayer = igmpDecoded.layers[0];
    expect(igmpLayer?.summary).toContain('IGMPv3 Group-and-Source-Specific Query for 239.1.1.1');
    const igmpResv = named(igmpLayer?.fields ?? [], 'Resv');
    expect(igmpResv.value).toBe(0x0a);
    expect(igmpResv.offset).toBe(8);
    expect(igmpResv.bitOffset).toBe(0);
    expect(igmpResv.bitLength).toBe(4);

    const report = new Uint8Array(44);
    report[0] = 143;
    report[6] = 0;
    report[7] = 1; // one record
    report[8] = 1; // MODE_IS_INCLUDE
    report[11] = 2; // two sources declared, only one present
    report.set(hexToBytes('ff020000000000000000000000000002'), 12);
    report.set(hexToBytes('20010db8000000000000000000000002'), 28);
    const reportDecoded = decodeRaw(report, 'mld');
    assertBounds(reportDecoded, 'mldv2-truncated-record');
    const reportLayer = reportDecoded.layers[0];
    expect(reportLayer?.protocol).toBe('MLDv2');
    expect(reportLayer?.truncated).toBe(true);
    expect(reportLayer?.warnings?.length ?? 0).toBeGreaterThan(0);
    const rec = findField(reportLayer?.fields ?? [], (f) => f.name.startsWith('Multicast Address Record['));
    expect(rec?.isError).toBe(true);
    expect(rec?.tags ?? []).toContain('Truncated');
    expect(findField(rec?.children ?? [], (f) => f.name === 'Aux Data')).toBeUndefined();
  });

  it('decodes GRE RFC 1701 flags at >>> 3, IKEv1 8-bit Reserved and ICMPv6 RA/MTU reserved fields', () => {
    const gre = decodeRaw(new Uint8Array([0x00, 0xf8, 0x08, 0x00]), 'gre');
    assertBounds(gre, 'gre-rfc1701-flags');
    const greFlags = named(gre.layers[0]?.fields ?? [], 'Flags (RFC 1701)');
    expect(greFlags.value).toBe(0x1f);
    expect(greFlags.displayValue).toContain('31');

    const ikev1 = concatBytes(
      buildIkeHeader(10, 2, 1, 36, 0),
      ikePayload(0, new Uint8Array([1, 2, 3, 4]), 0x85),
    );
    const ikeDecoded = decodeRaw(ikev1, 'ike');
    assertBounds(ikeDecoded, 'ikev1-payload-reserved');
    const ikeLayer = ikeDecoded.layers[0];
    const reserved = named(ikeLayer?.fields ?? [], 'Reserved');
    expect(reserved.value).toBe(0x85);
    expect(reserved.offset).toBe(29);
    expect(reserved.bitOffset).toBe(0);
    expect(reserved.bitLength).toBe(8);
    expect(findField(ikeLayer?.fields ?? [], (f) => f.name === 'Critical (C)')).toBeUndefined();

    const raHeader = new Uint8Array(16);
    raHeader[0] = 134;
    raHeader[4] = 64;
    const prefixOpt = concatBytes(
      new Uint8Array([3, 4, 64, 0x05]),
      u32be(100),
      u32be(200),
      u32be(0x11223344),
      hexToBytes('20010db8000000000000000000000001'),
    );
    const mtuOpt = concatBytes(new Uint8Array([5, 1, 0x12, 0x34]), u32be(1500));
    const raDecoded = decodeRaw(concatBytes(raHeader, prefixOpt, mtuOpt), 'icmpv6');
    assertBounds(raDecoded, 'icmpv6-ra-reserved');
    const raFields = raDecoded.layers[0]?.fields ?? [];
    const reserved1 = named(raFields, 'Reserved1');
    expect(reserved1.value).toBe(5);
    expect(reserved1.offset).toBe(19);
    expect(reserved1.bitOffset).toBe(2);
    expect(reserved1.bitLength).toBe(6);
    const reserved2 = named(raFields, 'Reserved2');
    expect(reserved2.value).toBe(0x11223344);
    expect(reserved2.offset).toBe(28);
    expect(reserved2.length).toBe(4);
    const mtuReserved = named(raFields, 'Reserved');
    expect(mtuReserved.value).toBe(0x1234);
    expect(mtuReserved.offset).toBe(50);
    expect(mtuReserved.length).toBe(2);
    expect(findField(raFields, (f) => f.name === 'MTU' && f.value === 1500)).toBeDefined();
  });

  it('decodes HBH network slicing / DOH APN6 options and bare BIERv6 nibble 0', () => {
    const sliceOptData = new Uint8Array([0x80, 0, 0, 0, 0, 0, 0, 100]);
    const hbh = concatBytes(new Uint8Array([59, 1, 0x1e, 8]), sliceOptData, new Uint8Array([1, 2, 0, 0]));
    const sliceDecoded = decodeRaw(buildIPv6(0, hbh), 'ipv6');
    assertBounds(sliceDecoded, 'ipv6-slicing-option');
    const sliceField = named(sliceDecoded.layers[0]?.fields ?? [], 'Huawei Network Slicing Option');
    expect(named(sliceField.children ?? [], 'Slice ID').value).toBe(100);
    expect(named(sliceField.children ?? [], 'Flags').children?.[0]?.value).toBe(1);
    expect(named(sliceField.children ?? [], 'Reserved').value).toBe(0);

    const apnData = concatBytes(new Uint8Array([1, 0, 0, 0]), u32be(0x01020304), u32be(5));
    const doh = concatBytes(new Uint8Array([59, 2, 0x1e, 12]), apnData, new Uint8Array([1, 6, 0, 0, 0, 0, 0, 0]));
    const apnDecoded = decodeRaw(buildIPv6(60, doh), 'ipv6');
    assertBounds(apnDecoded, 'ipv6-apn6-option');
    const apnField = named(apnDecoded.layers[0]?.fields ?? [], 'APN6 Option');
    expect(named(apnField.children ?? [], 'APN-ID-Type').value).toBe(1);
    expect(named(apnField.children ?? [], 'APN ID').value).toBe(0x01020304);
    expect(named(apnField.children ?? [], 'Intent').value).toBe(5);

    const bare = decodeRaw(bierCore(1, 8, 4, 10), 'bierv6');
    assertBounds(bare, 'bierv6-bare-nibble0');
    const bareLayer = bare.layers[0];
    expect(bareLayer?.protocol).toBe('BIERv6');
    expect(bareLayer?.summary).toContain('nibble 0');
    expect(named(bareLayer?.fields ?? [], 'Nibble').value).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 9. Full SAMPLE_PACKETS compatibility and truncation fuzz
// ---------------------------------------------------------------------------

describe('audit s2-net1 samples and truncation fuzz', () => {
  it('decodes all SAMPLE_PACKETS with valid bounds and docs', () => {
    for (const sample of SAMPLE_PACKETS) {
      const decoded = decodePacket(sample.hex, sample.startProtocol ? { startProtocol: sample.startProtocol } : undefined);
      expect(decoded.error, sample.id + ' decode error').toBeFalsy();
      assertBounds(decoded, sample.id);
      if (sample.docKey) {
        expect(decoded.layers.some((l) => l.docKey === sample.docKey), sample.id + ' missing docKey ' + sample.docKey).toBe(true);
      }
    }
  });

  it('never reports fields/layers past the raw buffer on any truncated prefix', () => {
    const corpus: { name: string; bytes: Uint8Array; start?: string }[] = [
      { name: 'ike-id-subnet', bytes: ikeV2Message(35, concatBytes(new Uint8Array([6, 0, 0, 0]), hexToBytes('20010db8000000000000000000000001ffffffffffffffff0000000000000000'))), start: 'ike' },
      { name: 'ike-flags', bytes: buildIkeHeader(0, 34, 2, 28, 0x38), start: 'ike' },
      { name: 'ike-payload-c', bytes: ikeV2Message(40, new Uint8Array([1, 2, 3, 4]), 0x85), start: 'ike' },
      { name: 'ikev1-attrs', bytes: ikeV1SaAttributesPacket(), start: 'ike' },
      { name: 'ipv6-fragment', bytes: buildIPv6(44, concatBytes(new Uint8Array([17, 7, 0, 0, 0x12, 0x34, 0x56, 0x78]), new Uint8Array(8))), start: 'ipv6' },
      { name: 'ipv6-srh-pad1', bytes: buildIPv6(43, concatBytes(new Uint8Array([59, 3, 4, 0, 0, 0, 0, 0]), hexToBytes('20010db8000000000000000000000001'), new Uint8Array(8))), start: 'ipv6' },
      { name: 'ipv6-bier-doh', bytes: buildIPv6(60, buildDoh(17, bierCore(1, 8))), start: 'ipv6' },
      { name: 'ipv6-bier-bsl5', bytes: buildIPv6(60, buildDoh(17, bierCore(5, 128))), start: 'ipv6' },
      { name: 'ipv6-jumbo', bytes: buildIPv6(0, concatBytes(new Uint8Array([59, 0, 0xc2, 4, 0, 0, 0, 24]), new Uint8Array(16).fill(0x5a)), undefined, undefined, 0), start: 'ipv6' },
      { name: 'ipv6-hbh-pad1', bytes: buildIPv6(0, new Uint8Array([59, 0, 1, 3, 0, 0, 0, 0])), start: 'ipv6' },
      { name: 'ipv6-ah-bad', bytes: buildIPv6(51, new Uint8Array([59, 1, 0, 0, 0x11, 0x22, 0x33, 0x44, 0, 0, 0, 1])), start: 'ipv6' },
      { name: 'ipv4-security', bytes: buildIPv4(59, new Uint8Array(0), { options: new Uint8Array([130, 11, 0x12, 0x34, 0, 1, 0, 0xff, 0xaa, 0xbb, 0xcc, 0]) }), start: 'ipv4' },
      { name: 'ipv4-stream-id', bytes: buildIPv4(59, new Uint8Array(0), { options: new Uint8Array([136, 4, 0x12, 0x34]) }), start: 'ipv4' },
      { name: 'ipv4-truncated', bytes: buildIPv4(59, new Uint8Array(8), { totalLength: 60 }), start: 'ipv4' },
      { name: 'icmpv6-dnssl', bytes: concatBytes(new Uint8Array([134, 0, 0, 0, 64, 0, 0, 0]), u32be(0), u32be(0), new Uint8Array([31, 3, 0, 0]), u32be(600), new Uint8Array([7, 101, 120, 97, 109, 112, 108, 101, 3, 99, 111, 109, 0, 0, 0, 0]), new Uint8Array([5, 1, 0, 0, 0, 0, 0x05, 0xdc])), start: 'icmpv6' },
      { name: 'icmpv6-lla', bytes: concatBytes(new Uint8Array([135, 0, 0, 0]), u32be(0), hexToBytes('20010db8000000000000000000000001'), new Uint8Array([1, 2]), hexToBytes('00112233445566778899aabbccdd'), new Uint8Array([2, 1]), hexToBytes('001122334455')), start: 'icmpv6' },
      { name: 'igmp-v3-trunc', bytes: buildIgmpV3TruncatedReport(), start: 'igmp' },
      { name: 'igmp-v2-query', bytes: buildIgmpQuery(128), start: 'igmp' },
      { name: 'mld-v1-query', bytes: buildMldQuery(0x9000, false), start: 'mld' },
      { name: 'mld-v2-query', bytes: buildMldQuery(0x9000, true), start: 'mld' },
      { name: 'spfc-ipv6', bytes: buildIPv6(58, withIcmpv6Checksum(buildSpfc(100, 250), '20010db8000000000000000000000001', '20010db8000000000000000000000002'), '20010db8000000000000000000000001', '20010db8000000000000000000000002'), start: 'ipv6' },
      { name: 'gre-checksum', bytes: buildGreChecksumPacket(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), start: 'gre' },
      { name: 'bierv6-mode1', bytes: buildDoh(59, bierCore(1, 8, 4)), start: 'bierv6' },
      { name: 'bierv6-mode4-ipv6', bytes: buildBierMode4(41, buildIPv6(59, new Uint8Array(0))), start: undefined },
      { name: 'ipinip-2002', bytes: buildIPv4(4, buildIPv6(59, new Uint8Array(0), '200200c0000201000000000000000001', '20010db8000000000000000000000001')), start: 'ipv4' },
    ];
    for (const item of corpus) {
      assertPrefixesBounded(item.name, item.bytes, item.start);
    }
  });
});
