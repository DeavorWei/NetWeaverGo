/**
 * Audit S2 phase-2 fixes for the network routing/reliability parsers:
 * OSPFv2 (RFC 7684/8665 SR TLVs, Options, TOS records), OSPFv3
 * (RFC 5340/7166/8362), PIM (RFC 4601/5059), RSVP (RFC 2205/3209/4090),
 * and VRRP (RFC 5798).
 *
 * The tests are built from document/RFC wire vectors and every crafted
 * packet is also truncated at every prefix to prove the parsers stay
 * bounded and never throw on partial input.
 */
import { describe, expect, it } from 'vitest';
import { bytesToHex, decodePacket, hexToBytes } from '../engine';
import type { DecodedPacket, ParsedField, ParsedLayer } from '../engine';
import '../parsers';
import { SAMPLE_PACKETS } from '../data/samples';

// ---------------------------------------------------------------------------
// Generic wire builders & assertion helpers
// ---------------------------------------------------------------------------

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

function u24be(value: number): Uint8Array {
  return new Uint8Array([(value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function u32be(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function ascii(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function f32be(value: number): Uint8Array {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, value);
  return new Uint8Array(buf);
}

function f32bits(value: number): number {
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  view.setFloat32(0, value);
  return view.getUint32(0);
}

function pad4(bytes: Uint8Array): Uint8Array {
  const pad = (4 - (bytes.length % 4)) % 4;
  return pad === 0 ? bytes : concatBytes(bytes, new Uint8Array(pad));
}

/** OSPF TLV / Sub-TLV: 2-byte type + 2-byte length + value + 4-byte padding. */
function tlv(type: number, value: Uint8Array): Uint8Array {
  return concatBytes(u16be(type), u16be(value.length), pad4(value));
}

function allFields(fields: ParsedField[], out: ParsedField[] = []): ParsedField[] {
  for (const field of fields) {
    out.push(field);
    if (field.children) allFields(field.children, out);
  }
  return out;
}

function findFieldWhere(
  fields: ParsedField[],
  predicate: (field: ParsedField) => boolean,
): ParsedField | undefined {
  for (const field of fields) {
    if (predicate(field)) return field;
    if (field.children) {
      const hit = findFieldWhere(field.children, predicate);
      if (hit) return hit;
    }
  }
  return undefined;
}

function findField(fields: ParsedField[], name: string): ParsedField | undefined {
  return findFieldWhere(fields, (field) => field.name === name);
}

function requireField(fields: ParsedField[], name: string, message = ''): ParsedField {
  const field = findField(fields, name);
  expect(field, message || ('missing field: ' + name)).toBeDefined();
  return field as ParsedField;
}

function requireFieldWhere(
  fields: ParsedField[],
  predicate: (field: ParsedField) => boolean,
  message: string,
): ParsedField {
  const field = findFieldWhere(fields, predicate);
  expect(field, message).toBeDefined();
  return field as ParsedField;
}

function childField(field: ParsedField, name: string): ParsedField {
  return requireField(field.children ?? [], name, 'missing child ' + name + ' in ' + field.name);
}

function childNames(field: ParsedField): string[] {
  return (field.children ?? []).map((child) => child.name);
}

function decodeStart(bytes: Uint8Array, startProtocol: string): DecodedPacket {
  return decodePacket(bytesToHex(bytes), { startProtocol });
}

function firstLayer(decoded: DecodedPacket): ParsedLayer {
  const layer = decoded.layers[0];
  expect(layer, 'no layer decoded').toBeDefined();
  return layer as ParsedLayer;
}

function firstObjectField(layer: ParsedLayer): ParsedField {
  return requireFieldWhere(layer.fields, (field) => field.name.startsWith('Object: '), 'missing RSVP object');
}

function assertBounded(decoded: DecodedPacket, rawLength: number, label: string): void {
  for (const layer of decoded.layers) {
    expect(layer.offset, label + ' layer offset').toBeGreaterThanOrEqual(0);
    expect(layer.length, label + ' layer length').toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, label + ' layer end').toBeLessThanOrEqual(rawLength);
    for (const field of allFields(layer.fields)) {
      expect(field.offset, label + ' field "' + field.name + '" offset').toBeGreaterThanOrEqual(0);
      expect(field.length, label + ' field "' + field.name + '" length').toBeGreaterThanOrEqual(0);
      expect(field.offset + field.length, label + ' field "' + field.name + '" end').toBeLessThanOrEqual(rawLength);
    }
  }
}

// ---------------------------------------------------------------------------
// OSPFv2 wire builders
// ---------------------------------------------------------------------------

function ospfLsa(lsType: number, lsId: Uint8Array, body: Uint8Array, options = 0x02): Uint8Array {
  return concatBytes(
    u16be(10),
    new Uint8Array([options, lsType]),
    lsId,
    new Uint8Array([1, 1, 1, 1]),
    u32be(0x80000001),
    u16be(0x1234),
    u16be(20 + body.length),
    body,
  );
}

function opaqueOspfLsa(opaqueType: number, body: Uint8Array, options = 0x02): Uint8Array {
  return ospfLsa(10, new Uint8Array([opaqueType, 0, 0, 3]), body, options);
}

function ospfLsuPacket(...lsas: Uint8Array[]): Uint8Array {
  const body = concatBytes(u32be(lsas.length), ...lsas);
  return concatBytes(
    new Uint8Array([2, 4]),
    u16be(24 + body.length),
    new Uint8Array([1, 1, 1, 1]),
    new Uint8Array(4),
    u16be(0),
    u16be(0),
    new Uint8Array(8),
    body,
  );
}

function ospfHelloPacket(options: number): Uint8Array {
  const body = concatBytes(
    new Uint8Array([255, 255, 255, 0]),
    u16be(10),
    new Uint8Array([options, 1]),
    u32be(40),
    new Uint8Array([10, 0, 0, 1, 10, 0, 0, 2]),
  );
  return concatBytes(
    new Uint8Array([2, 1]),
    u16be(24 + body.length),
    new Uint8Array([1, 1, 1, 1]),
    new Uint8Array(4),
    u16be(0),
    u16be(0),
    new Uint8Array(8),
    body,
  );
}

function ospfDdPacket(options: number): Uint8Array {
  const body = concatBytes(u16be(1500), new Uint8Array([options, 0x07]), u32be(1));
  return concatBytes(
    new Uint8Array([2, 2]),
    u16be(24 + body.length),
    new Uint8Array([1, 1, 1, 1]),
    new Uint8Array(4),
    u16be(0),
    u16be(0),
    new Uint8Array(8),
    body,
  );
}

function ospfSrPrefixSidLabel(): Uint8Array {
  return tlv(2, concatBytes(new Uint8Array([0x7c, 0, 0, 0]), u24be(16001)));
}

function ospfSrPacket(): Uint8Array {
  const prefixSid = ospfSrPrefixSidLabel();
  const extPrefix = tlv(1, concatBytes(new Uint8Array([1, 32, 0, 0x40]), new Uint8Array([10, 1, 1, 0]), prefixSid));
  const prefixSidIndex = tlv(2, concatBytes(new Uint8Array([0, 0, 0, 0]), u32be(12345)));
  const range = tlv(2, concatBytes(new Uint8Array([24, 0, 0, 8, 0x80, 0, 0, 0]), new Uint8Array([10, 0, 0, 0]), prefixSidIndex));
  return ospfLsuPacket(opaqueOspfLsa(7, concatBytes(extPrefix, range)));
}

function ospfExtendedLinkPacket(): Uint8Array {
  const adj = pad4(tlv(2, concatBytes(new Uint8Array([0xf8, 0, 0, 10]), u24be(100))));
  const lanLabel = pad4(tlv(3, concatBytes(new Uint8Array([0x60, 0, 0, 20, 2, 2, 2, 2]), u24be(200))));
  const lanIndex = tlv(3, concatBytes(new Uint8Array([0x00, 0, 0, 30, 3, 3, 3, 3]), u32be(4567)));
  const linkValue = concatBytes(
    new Uint8Array([1, 0, 0, 0]),
    u32be(0x01010101),
    u32be(0x02020202),
    adj,
    lanLabel,
    lanIndex,
  );
  return ospfLsuPacket(opaqueOspfLsa(8, tlv(1, linkValue)));
}

function ospfRiPacket(): Uint8Array {
  const sidSub9 = tlv(1, u24be(16000));
  const range9 = concatBytes(u24be(100), new Uint8Array([0]), sidSub9);
  const sidSub14 = tlv(1, u24be(20000));
  const range14 = concatBytes(u24be(50), new Uint8Array([0]), sidSub14);
  const body = concatBytes(
    tlv(8, new Uint8Array([0, 1])),
    tlv(9, range9),
    tlv(14, range14),
    tlv(15, new Uint8Array([200, 0, 0, 0])),
  );
  return ospfLsuPacket(opaqueOspfLsa(4, body));
}

function ospfRiIndividualPackets(): { name: string; bytes: Uint8Array }[] {
  const sidSub = tlv(1, u24be(16000));
  const range = concatBytes(u24be(100), new Uint8Array([0]), sidSub);
  return [
    { name: 'SR-Algorithm', bytes: ospfLsuPacket(opaqueOspfLsa(4, tlv(8, new Uint8Array([0, 1])))) },
    { name: 'SID/Label Range', bytes: ospfLsuPacket(opaqueOspfLsa(4, tlv(9, range))) },
    { name: 'SRLB', bytes: ospfLsuPacket(opaqueOspfLsa(4, tlv(14, range))) },
    { name: 'SRMS Preference', bytes: ospfLsuPacket(opaqueOspfLsa(4, tlv(15, new Uint8Array([200, 0, 0, 0])))) },
  ];
}

function ospfTosPacket(): Uint8Array {
  const routerBody = concatBytes(
    new Uint8Array([1, 0]),
    u16be(1),
    new Uint8Array([2, 2, 2, 2]),
    new Uint8Array([10, 0, 0, 1]),
    new Uint8Array([1, 1]),
    u16be(10),
    new Uint8Array([8, 0]),
    u16be(5),
  );
  const summaryBody = concatBytes(new Uint8Array([255, 255, 255, 0]), u32be(10), new Uint8Array([4]), u24be(7));
  const externalBody = concatBytes(
    new Uint8Array([255, 255, 255, 0]),
    u32be(0x80000014),
    new Uint8Array([10, 0, 0, 254]),
    u32be(100),
    new Uint8Array([0x83]),
    u24be(30),
    new Uint8Array([10, 0, 0, 99]),
    u32be(200),
  );
  return ospfLsuPacket(
    ospfLsa(1, new Uint8Array([1, 1, 1, 1]), routerBody, 0xff),
    ospfLsa(3, new Uint8Array([10, 0, 0, 0]), summaryBody, 0xff),
    ospfLsa(5, new Uint8Array([10, 9, 9, 0]), externalBody, 0xff),
  );
}

// ---------------------------------------------------------------------------
// OSPFv3 wire builders
// ---------------------------------------------------------------------------

function ospfV3Packet(msgType: number, body: Uint8Array, trailer: Uint8Array = new Uint8Array(0)): Uint8Array {
  return concatBytes(
    new Uint8Array([3, msgType]),
    u16be(16 + body.length),
    new Uint8Array([1, 1, 1, 1]),
    new Uint8Array(4),
    u16be(0),
    new Uint8Array([0, 0]),
    body,
    trailer,
  );
}

function ospfV3Lsa(lsType: number, lsId: Uint8Array, body: Uint8Array): Uint8Array {
  return concatBytes(
    u16be(10),
    u16be(lsType),
    lsId,
    new Uint8Array([1, 1, 1, 1]),
    u32be(0x80000001),
    u16be(0x1234),
    u16be(20 + body.length),
    body,
  );
}

function ospfV3LsuPacket(...lsas: Uint8Array[]): Uint8Array {
  return ospfV3Packet(4, concatBytes(u32be(lsas.length), ...lsas));
}

function ospfV3HelloBody(options: number): Uint8Array {
  return concatBytes(
    u32be(5),
    new Uint8Array([1, (options >>> 16) & 0xff, (options >>> 8) & 0xff, options & 0xff]),
    u16be(10),
    u16be(40),
    new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2]),
  );
}

function ospfV3HelloPacket(options: number, trailer: Uint8Array = new Uint8Array(0)): Uint8Array {
  return ospfV3Packet(1, ospfV3HelloBody(options), trailer);
}

function ospfV3AuthTrailer(): Uint8Array {
  return concatBytes(u16be(1), u16be(32), u16be(0), u16be(7), u32be(0), u32be(1), new Uint8Array(16).fill(0xaa));
}

function ospfV3ELsaPackets(): Uint8Array {
  const pfx64 = concatBytes(new Uint8Array([64, 0, 0, 0]), hexToBytes('20010db800010000'));
  const extPrefixValue = concatBytes(
    new Uint8Array([0x04]),
    u24be(300),
    pfx64,
    tlv(3, u32be(4242)),
    tlv(1, hexToBytes('20010db8000000000000000000000001')),
    tlv(2, new Uint8Array([192, 0, 2, 9])),
  );
  const eAsExternal = ospfV3Lsa(0xc025, new Uint8Array([0, 0, 0, 1]), tlv(5, extPrefixValue));
  const pfx64Opts = concatBytes(new Uint8Array([64, 0x1f, 0, 0]), hexToBytes('20010db800010000'));
  const eLink = ospfV3Lsa(
    0x8028,
    new Uint8Array([0, 0, 0, 2]),
    concatBytes(
      new Uint8Array([1, 0, 0, 0]),
      tlv(6, concatBytes(new Uint8Array([0]), u24be(10), pfx64Opts)),
      tlv(7, hexToBytes('fe800000000000000000000000000001')),
      tlv(8, new Uint8Array([192, 0, 2, 1])),
    ),
  );
  const eNetwork = ospfV3Lsa(
    0xa022,
    new Uint8Array([0, 0, 0, 3]),
    concatBytes(new Uint8Array([0, 0, 0, 0]), tlv(2, new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2]))),
  );
  const routerLinkValue = concatBytes(
    new Uint8Array([1, 0]),
    u16be(10),
    u32be(1),
    u32be(2),
    new Uint8Array([2, 2, 2, 2]),
  );
  const eRouter = ospfV3Lsa(
    0xa021,
    new Uint8Array([0, 0, 0, 4]),
    concatBytes(new Uint8Array([0x01, 0, 0, 0]), tlv(1, routerLinkValue)),
  );
  const eInterAreaPrefix = ospfV3Lsa(
    0xa023,
    new Uint8Array([0, 0, 0, 5]),
    tlv(3, concatBytes(new Uint8Array([0]), u24be(20), pfx64)),
  );
  const eInterAreaRouter = ospfV3Lsa(
    0xa024,
    new Uint8Array([0, 0, 0, 6]),
    tlv(
      4,
      concatBytes(new Uint8Array([0, 0, 0, 0]), new Uint8Array([0]), u24be(30), new Uint8Array([4, 4, 4, 4])),
    ),
  );
  const eIntraAreaPrefix = ospfV3Lsa(
    0xa029,
    new Uint8Array([0, 0, 0, 7]),
    concatBytes(
      u16be(0),
      u16be(0xa021),
      u32be(1),
      new Uint8Array([1, 1, 1, 1]),
      tlv(6, concatBytes(new Uint8Array([0]), u24be(10), pfx64)),
    ),
  );
  const eNssa = ospfV3Lsa(
    0xa027,
    new Uint8Array([0, 0, 0, 8]),
    tlv(5, concatBytes(new Uint8Array([0]), u24be(40), pfx64)),
  );
  return ospfV3LsuPacket(eAsExternal, eLink, eNetwork, eRouter, eInterAreaPrefix, eInterAreaRouter, eIntraAreaPrefix, eNssa);
}

function ospfV3LinkLsaPacket(): Uint8Array {
  const prefix = concatBytes(new Uint8Array([64, 0x1f, 0, 0]), hexToBytes('20010db800010000'));
  const body = concatBytes(
    new Uint8Array([1, 0, 0, 0]),
    hexToBytes('fe800000000000000000000000000001'),
    u32be(1),
    prefix,
  );
  return ospfV3LsuPacket(ospfV3Lsa(0x0008, new Uint8Array([0, 0, 0, 1]), body));
}

// ---------------------------------------------------------------------------
// PIM wire builders
// ---------------------------------------------------------------------------

function pimPacket(type: number, body: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([0x20 | type, 0, 0, 0]), body);
}

function encUnicast4(addr: number[]): Uint8Array {
  return concatBytes(new Uint8Array([1, 0]), new Uint8Array(addr));
}

function encGroup4(maskLen: number, addr: number[]): Uint8Array {
  return concatBytes(new Uint8Array([1, 0, 0, maskLen]), new Uint8Array(addr));
}

function encGroup6(maskLen: number, addr: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([2, 0, 0, maskLen]), addr);
}

function encSource6(flags: number, maskLen: number, addr: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([2, 0, flags, maskLen]), addr);
}

function pimAssertPacket(): Uint8Array {
  return pimPacket(
    5,
    concatBytes(
      encGroup4(32, [239, 1, 1, 1]),
      encUnicast4([10, 1, 1, 1]),
      u32be(0x92345678),
      u32be(42),
    ),
  );
}

function pimCrpPacket(): Uint8Array {
  return pimPacket(
    8,
    concatBytes(
      new Uint8Array([2, 100]),
      u16be(150),
      encUnicast4([10, 0, 0, 1]),
      encGroup4(4, [224, 0, 0, 0]),
      encGroup6(64, hexToBytes('ff050000000000000000000000000001')),
    ),
  );
}

function pimBootstrapPacket(): Uint8Array {
  return pimPacket(
    4,
    concatBytes(
      u16be(0x1234),
      new Uint8Array([30, 10]),
      encUnicast4([10, 0, 0, 2]),
      encGroup4(32, [239, 1, 1, 1]),
      new Uint8Array([1, 1]),
      u16be(0),
      encUnicast4([10, 0, 0, 1]),
      u16be(150),
      new Uint8Array([7, 0]),
    ),
  );
}

function pimHelloOpt21Packet(): Uint8Array {
  return pimPacket(0, concatBytes(u16be(21), u16be(4), new Uint8Array([2, 30, 0xab, 0xcd])));
}

function pimRegisterPacket(): Uint8Array {
  return pimPacket(1, u32be(0x80000005));
}

function pimJoinPruneV6Packet(): Uint8Array {
  return pimPacket(
    3,
    concatBytes(
      encUnicast4([10, 0, 0, 1]),
      new Uint8Array([0, 1]),
      u16be(210),
      encGroup6(128, hexToBytes('ff3e0000000000000000000000000001')),
      u16be(1),
      u16be(0),
      encSource6(0x07, 128, hexToBytes('20010db8000000000000000000000001')),
    ),
  );
}

// ---------------------------------------------------------------------------
// RSVP wire builders
// ---------------------------------------------------------------------------

function rsvpObject(classNum: number, cType: number, content: Uint8Array): Uint8Array {
  return concatBytes(u16be(4 + content.length), new Uint8Array([classNum, cType]), content);
}

function rsvpMessage(messageType: number, ...objects: Uint8Array[]): Uint8Array {
  const body = concatBytes(...objects);
  return concatBytes(new Uint8Array([0x10, messageType, 0, 0, 64, 0]), u16be(8 + body.length), body);
}

function rsvpSessionAttr1Packet(): Uint8Array {
  const content = concatBytes(
    u32be(0x11111111),
    u32be(0x22222222),
    u32be(0x33333333),
    new Uint8Array([3, 4, 0x1d, 4]),
    ascii('test'),
  );
  return rsvpMessage(1, rsvpObject(207, 1, content));
}

function rsvpSessionAttr7Packet(): Uint8Array {
  const content = concatBytes(new Uint8Array([2, 5, 0x04, 3]), ascii('abc'), new Uint8Array([0]));
  return rsvpMessage(1, rsvpObject(207, 7, content));
}

function rsvpFrr1Packet(): Uint8Array {
  const content = concatBytes(
    new Uint8Array([2, 3, 10, 3]),
    f32be(1e6),
    u32be(0x0f),
    u32be(0xf0),
    u32be(0xf00),
  );
  return rsvpMessage(1, rsvpObject(205, 1, content));
}

function rsvpFrr7Packet(): Uint8Array {
  const content = concatBytes(new Uint8Array([2, 3, 10, 0]), f32be(1e6), u32be(0x0f), u32be(0xf0));
  return rsvpMessage(1, rsvpObject(205, 7, content));
}

function rsvpTokenBucketContent(serviceNum: number): Uint8Array {
  return concatBytes(
    new Uint8Array([0, 0, 0, 7, serviceNum, 0, 0, 6, 127, 0, 0, 5]),
    f32be(1e6),
    f32be(2e6),
    f32be(3e6),
    u32be(100),
    u32be(1500),
  );
}

function rsvpSenderTspecPacket(): Uint8Array {
  return rsvpMessage(1, rsvpObject(12, 2, rsvpTokenBucketContent(1)));
}

function rsvpFlowspecPacket(): Uint8Array {
  return rsvpMessage(2, rsvpObject(9, 2, rsvpTokenBucketContent(5)));
}

function rsvpFilterContentV4(): Uint8Array {
  return concatBytes(new Uint8Array([10, 1, 1, 1]), u16be(0x1234), u16be(5000));
}

function rsvpFilterContentV6(): Uint8Array {
  return concatBytes(hexToBytes('20010db8000000000000000000000001'), u16be(0xabcd), u16be(6000));
}

function rsvpFilterContentFlow(): Uint8Array {
  return concatBytes(
    hexToBytes('20010db8000000000000000000000001'),
    new Uint8Array([0]),
    u24be(0x12345),
  );
}

function rsvpFilterContentTunnelV6(): Uint8Array {
  return concatBytes(
    hexToBytes('20010db8000000000000000000000001'),
    u16be(0),
    u16be(100),
  );
}

function rsvpFilterPacket(classNum: number, cType: number, content: Uint8Array): Uint8Array {
  return rsvpMessage(1, rsvpObject(classNum, cType, content));
}

function rsvpRroPacket(): Uint8Array {
  const ipv4Sub = new Uint8Array([1, 8, 10, 0, 0, 1, 32, 5]);
  const ipv6Sub = concatBytes(
    new Uint8Array([2, 20]),
    hexToBytes('20010db8000000000000000000000001'),
    new Uint8Array([128, 0x0a]),
  );
  const labelSub = concatBytes(new Uint8Array([3, 8, 1, 1]), u32be(0x00012345));
  return rsvpMessage(1, rsvpObject(21, 1, concatBytes(ipv4Sub, ipv6Sub, labelSub)));
}

function rsvpExtraObjectsPacket(): Uint8Array {
  const ip6 = hexToBytes('20010db8000000000000000000000001');
  return rsvpMessage(
    1,
    rsvpObject(0, 0, new Uint8Array([1, 2, 3, 4])),
    rsvpObject(4, 1, new Uint8Array(16).fill(0xaa)),
    rsvpObject(7, 1, concatBytes(new Uint8Array([10, 0, 0, 1, 10, 0, 0, 2]))),
    rsvpObject(7, 2, concatBytes(ip6, ip6)),
    rsvpObject(13, 2, concatBytes(new Uint8Array([0, 0, 0, 2]), new Uint8Array(4))),
    rsvpObject(14, 1, new Uint8Array([1, 2, 3, 4])),
    rsvpObject(15, 1, new Uint8Array([10, 0, 0, 9])),
    rsvpObject(15, 2, ip6),
    rsvpObject(1, 2, concatBytes(ip6, new Uint8Array([17, 0]), u16be(5000))),
    rsvpObject(63, 7, concatBytes(new Uint8Array([10, 0, 0, 1, 10, 0, 0, 2]))),
    rsvpObject(63, 8, concatBytes(ip6, ip6)),
    rsvpObject(65, 1, new Uint8Array([1, 2, 3, 4])),
  );
}

// ---------------------------------------------------------------------------
// VRRP wire builder
// ---------------------------------------------------------------------------

function vrrpPacket(version: number, type: number, authType: number, authData: Uint8Array): Uint8Array {
  return concatBytes(
    new Uint8Array([(version << 4) | type, 10, 100, 1, authType, 1, 0, 0]),
    new Uint8Array([192, 168, 1, 1]),
    authData,
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('S2 network parser fixes', () => {
  describe('OSPFv2 Segment Routing / Router Information', () => {
    it('decodes Extended Prefix TLV with RouteType/PrefixLength/AF/Flags order and aligned prefix', () => {
      const layer = firstLayer(decodeStart(ospfSrPacket(), 'ospf'));
      expect(layer.protocol).toBe('OSPFv2');
      expect(layer.docKey).toBe('cd_feature_segment_routing_message_OSPF');

      const ext = requireField(layer.fields, 'Extended Prefix TLV');
      expect(ext.offset).toBe(48);
      expect(ext.length).toBe(24);
      expect(childNames(ext)).toEqual([
        'Route Type',
        'Prefix Length',
        'Address Family',
        'Flags',
        'Prefix',
        'Prefix-SID Sub-TLV',
      ]);
      const routeType = childField(ext, 'Route Type');
      expect(routeType.value).toBe(1);
      expect(routeType.offset).toBe(52);
      const prefixLen = childField(ext, 'Prefix Length');
      expect(prefixLen.value).toBe(32);
      expect(prefixLen.offset).toBe(53);
      const af = childField(ext, 'Address Family');
      expect(af.value).toBe(0);
      expect(af.displayValue).toBe('IPv4 Unicast (0)');
      expect(af.offset).toBe(54);
      const flags = childField(ext, 'Flags');
      expect(flags.value).toBe(0x40);
      expect(flags.offset).toBe(55);
      const prefix = childField(ext, 'Prefix');
      expect(prefix.value).toBe('10.1.1.0/32');
      expect(prefix.offset).toBe(56);
      expect(prefix.length).toBe(4);

      const prefixSid = childField(ext, 'Prefix-SID Sub-TLV');
      expect(prefixSid.offset).toBe(60);
      expect(prefixSid.length).toBe(11);
      expect(childNames(prefixSid)).toEqual(['Flags', 'Reserved', 'MT ID', 'Algorithm', 'SID (Label)']);
      expect(childField(prefixSid, 'Flags').value).toBe(0x7c);
      expect(childField(prefixSid, 'Flags').displayValue).toContain('NP:1');
      expect(childField(prefixSid, 'Flags').displayValue).toContain('M:1');
      expect(childField(prefixSid, 'Flags').displayValue).toContain('E:1');
      expect(childField(prefixSid, 'Reserved').value).toBe(0);
      expect(childField(prefixSid, 'MT ID').value).toBe(0);
      expect(childField(prefixSid, 'Algorithm').value).toBe(0);
      const label = childField(prefixSid, 'SID (Label)');
      expect(label.value).toBe(16001);
      expect(label.offset).toBe(68);
      expect(label.length).toBe(3);
    });

    it('decodes Extended Prefix Range TLV (RFC 8665) and its Prefix-SID index', () => {
      const layer = firstLayer(decodeStart(ospfSrPacket(), 'ospf'));
      const range = requireField(layer.fields, 'Extended Prefix Range TLV');
      expect(range.offset).toBe(72);
      expect(range.length).toBe(28);
      expect(childNames(range)).toEqual([
        'Prefix Length',
        'Address Family',
        'Range Size',
        'Flags',
        'Reserved',
        'Address Prefix',
        'Prefix-SID Sub-TLV',
      ]);
      expect(childField(range, 'Prefix Length').value).toBe(24);
      expect(childField(range, 'Address Family').displayValue).toBe('IPv4 Unicast (0)');
      expect(childField(range, 'Range Size').value).toBe(8);
      expect(childField(range, 'Range Size').offset).toBe(78);
      expect(childField(range, 'Range Size').length).toBe(2);
      expect(childField(range, 'Flags').value).toBe(0x80);
      expect(childField(range, 'Reserved').length).toBe(3);
      expect(childField(range, 'Address Prefix').value).toBe('10.0.0.0/24');
      const prefixSid = childField(range, 'Prefix-SID Sub-TLV');
      expect(prefixSid.offset).toBe(88);
      expect(prefixSid.length).toBe(12);
      expect(childNames(prefixSid)).toEqual(['Flags', 'Reserved', 'MT ID', 'Algorithm', 'SID Index']);
      const index = childField(prefixSid, 'SID Index');
      expect(index.value).toBe(12345);
      expect(index.offset).toBe(96);
      expect(index.length).toBe(4);
    });

    it('decodes Extended Link / Adj-SID / LAN Adj-SID with RFC 8665 field order and flags', () => {
      const layer = firstLayer(decodeStart(ospfExtendedLinkPacket(), 'ospf'));
      expect(layer.docKey).toBe('cd_feature_segment_routing_message_OSPF');
      const link = requireField(layer.fields, 'Extended Link TLV');
      expect(link.offset).toBe(48);
      expect(link.length).toBe(60);
      expect(childNames(link)).toEqual([
        'Link Type',
        'Reserved',
        'Link ID',
        'Link Data',
        'Adj-SID Sub-TLV',
        'LAN Adj-SID Sub-TLV',
        'LAN Adj-SID Sub-TLV',
      ]);
      expect(childField(link, 'Link Type').value).toBe(1);
      expect(childField(link, 'Reserved').length).toBe(3);
      expect(childField(link, 'Link ID').value).toBe('1.1.1.1');
      expect(childField(link, 'Link Data').value).toBe('2.2.2.2');

      const linkChildren = link.children ?? [];
      const adj = linkChildren[4] as ParsedField;
      expect(adj.offset).toBe(64);
      expect(adj.length).toBe(11);
      expect(childNames(adj)).toEqual(['Flags', 'Reserved', 'MT ID', 'Weight', 'SID (Label)']);
      expect(childField(adj, 'Flags').value).toBe(0xf8);
      expect(childField(adj, 'Flags').displayValue).toContain('B:1');
      expect(childField(adj, 'Flags').displayValue).toContain('V:1');
      expect(childField(adj, 'Flags').displayValue).toContain('L:1');
      expect(childField(adj, 'Flags').displayValue).toContain('G:1');
      expect(childField(adj, 'Flags').displayValue).toContain('P:1');
      expect(childField(adj, 'Reserved').value).toBe(0);
      expect(childField(adj, 'MT ID').value).toBe(0);
      expect(childField(adj, 'Weight').value).toBe(10);
      const adjLabel = childField(adj, 'SID (Label)');
      expect(adjLabel.value).toBe(100);
      expect(adjLabel.offset).toBe(72);
      expect(adjLabel.length).toBe(3);

      const lanLabel = linkChildren[5] as ParsedField;
      expect(lanLabel.offset).toBe(76);
      expect(lanLabel.length).toBe(15);
      expect(childNames(lanLabel)).toEqual([
        'Flags',
        'Reserved',
        'MT ID',
        'Weight',
        'Neighbor Router ID',
        'SID (Label)',
      ]);
      expect(childField(lanLabel, 'Weight').value).toBe(20);
      expect(childField(lanLabel, 'Neighbor Router ID').value).toBe('2.2.2.2');
      expect(childField(lanLabel, 'Neighbor Router ID').offset).toBe(84);
      expect(childField(lanLabel, 'Neighbor Router ID').length).toBe(4);
      const lanLabelSid = childField(lanLabel, 'SID (Label)');
      expect(lanLabelSid.value).toBe(200);
      expect(lanLabelSid.offset).toBe(88);
      expect(lanLabelSid.length).toBe(3);

      const lanIndex = linkChildren[6] as ParsedField;
      expect(lanIndex.offset).toBe(92);
      expect(lanIndex.length).toBe(16);
      expect(childNames(lanIndex)).toEqual([
        'Flags',
        'Reserved',
        'MT ID',
        'Weight',
        'Neighbor Router ID',
        'SID Index',
      ]);
      expect(childField(lanIndex, 'Weight').value).toBe(30);
      expect(childField(lanIndex, 'Neighbor Router ID').value).toBe('3.3.3.3');
      const lanIndexSid = childField(lanIndex, 'SID Index');
      expect(lanIndexSid.value).toBe(4567);
      expect(lanIndexSid.offset).toBe(104);
      expect(lanIndexSid.length).toBe(4);
    });

    it('maps Router Information TLVs 9/14/15 correctly and marks SR state for 8/9/14/15', () => {
      const layer = firstLayer(decodeStart(ospfRiPacket(), 'ospf'));
      expect(layer.docKey).toBe('cd_feature_segment_routing_message_OSPF');

      const algorithm = requireField(layer.fields, 'SR-Algorithm');
      expect(algorithm.displayValue).toBe('SR-Algorithm: 0, 1');
      expect(childNames(algorithm)).toEqual(['Algorithm[0]', 'Algorithm[1]']);

      const range = requireField(layer.fields, 'SID/Label Range');
      expect(childField(range, 'Range Size').value).toBe(100);
      const rangeSid = childField(range, 'SID/Label Sub-TLV');
      expect(childNames(rangeSid)).toEqual(['SID (Label)']);
      const rangeLabel = childField(rangeSid, 'SID (Label)');
      expect(rangeLabel.value).toBe(16000);
      expect(rangeLabel.length).toBe(3);

      const srlb = requireField(layer.fields, 'SRLB (Segment Routing Local Block)');
      expect(childNames(srlb)).toEqual(['Range Size', 'Reserved', 'SID/Label Sub-TLV']);
      expect(childField(srlb, 'Range Size').value).toBe(50);
      expect(childField(childField(srlb, 'SID/Label Sub-TLV'), 'SID (Label)').value).toBe(20000);

      const srms = requireField(layer.fields, 'SRMS Preference');
      expect(childNames(srms)).toEqual(['Preference', 'Reserved']);
      expect(childField(srms, 'Preference').value).toBe(200);
      expect(childField(srms, 'Reserved').length).toBe(3);
      expect(childField(srms, 'Reserved').value).toBe(0);
      expect(findField(layer.fields, 'SRGB Label Ranges')).toBeUndefined();

      for (const item of ospfRiIndividualPackets()) {
        const individual = firstLayer(decodeStart(item.bytes, 'ospf'));
        expect(individual.docKey, item.name + ' must set SR state').toBe(
          'cd_feature_segment_routing_message_OSPF',
        );
      }
    });
  });

  describe('OSPFv2 Options and TOS records', () => {
    it('decomposes Options as DN/O/DC/L/NP/MC/E/MT in Hello, DD and every LSA header', () => {
      const helloLayer = firstLayer(decodeStart(ospfHelloPacket(0xff), 'ospf'));
      const helloOptions = requireField(helloLayer.fields, 'Options');
      expect(helloOptions.value).toBe(0xff);
      expect(childNames(helloOptions)).toEqual(['DN', 'O', 'DC', 'L', 'NP', 'MC', 'E', 'MT']);
      for (const name of ['DN', 'O', 'DC', 'L', 'NP', 'MC', 'E', 'MT']) {
        expect(childField(helloOptions, name).value, 'Hello option ' + name).toBe(1);
      }

      const ddLayer = firstLayer(decodeStart(ospfDdPacket(0x41), 'ospf'));
      const ddOptions = requireField(ddLayer.fields, 'Options');
      expect(ddOptions.value).toBe(0x41);
      expect(childField(ddOptions, 'O').value).toBe(1);
      expect(childField(ddOptions, 'MT').value).toBe(1);
      expect(childField(ddOptions, 'E').value).toBe(0);
      expect(childField(ddOptions, 'MC').value).toBe(0);

      const lsuLayer = firstLayer(decodeStart(ospfTosPacket(), 'ospf'));
      const lsa0 = requireFieldWhere(
        lsuLayer.fields,
        (field) => field.name.startsWith('LSA[0]:'),
        'missing Router-LSA',
      );
      const lsaOptions = childField(lsa0, 'Options');
      expect(lsaOptions.value).toBe(0xff);
      expect(childNames(lsaOptions)).toEqual(['DN', 'O', 'DC', 'L', 'NP', 'MC', 'E', 'MT']);
      expect(childField(lsaOptions, 'O').value).toBe(1);
      expect(childField(lsaOptions, 'MT').value).toBe(1);
    });

    it('parses Router-LSA, Summary-LSA and AS-External TOS/TOS-metric records', () => {
      const layer = firstLayer(decodeStart(ospfTosPacket(), 'ospf'));

      const rtrLsa = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[0]:'), 'missing Router-LSA');
      const link = requireField(rtrLsa.children ?? [], 'Link[0]');
      expect(link.offset).toBe(52);
      expect(link.length).toBe(16);
      expect(childNames(link)).toEqual(['Link ID', 'Link Data', 'Link Type', 'Number of TOS', 'Metric', 'TOS[0]']);
      const rtrTos = childField(link, 'TOS[0]');
      expect(rtrTos.value).toBe(5);
      expect(rtrTos.offset).toBe(64);
      expect(rtrTos.length).toBe(4);
      expect(childNames(rtrTos)).toEqual(['TOS', 'Reserved', 'TOS Metric']);
      expect(childField(rtrTos, 'TOS').value).toBe(8);
      expect(childField(rtrTos, 'Reserved').value).toBe(0);
      const rtrTosMetric = childField(rtrTos, 'TOS Metric');
      expect(rtrTosMetric.value).toBe(5);
      expect(rtrTosMetric.offset).toBe(66);
      expect(rtrTosMetric.length).toBe(2);

      const summaryLsa = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[1]:'), 'missing Summary-LSA');
      const summaryTos = requireField(summaryLsa.children ?? [], 'TOS[0]');
      expect(summaryTos.value).toBe(7);
      expect(summaryTos.offset).toBe(96);
      expect(summaryTos.length).toBe(4);
      expect(childNames(summaryTos)).toEqual(['TOS', 'TOS Metric']);
      expect(childField(summaryTos, 'TOS').value).toBe(4);
      const summaryTosMetric = childField(summaryTos, 'TOS Metric');
      expect(summaryTosMetric.value).toBe(7);
      expect(summaryTosMetric.length).toBe(3);

      const externalLsa = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[2]:'), 'missing AS-External-LSA');
      const externalTos = requireField(externalLsa.children ?? [], 'TOS[0]');
      expect(externalTos.value).toBe(30);
      expect(externalTos.offset).toBe(136);
      expect(externalTos.length).toBe(12);
      expect(childNames(externalTos)).toEqual([
        'E-bit',
        'TOS',
        'TOS Metric',
        'Forwarding Address',
        'External Route Tag',
      ]);
      expect(childField(externalTos, 'E-bit').value).toBe(1);
      expect(childField(externalTos, 'TOS').value).toBe(3);
      expect(childField(externalTos, 'TOS Metric').value).toBe(30);
      expect(childField(externalTos, 'Forwarding Address').value).toBe('10.0.0.99');
      expect(childField(externalTos, 'External Route Tag').value).toBe(200);
    });
  });

  describe('OSPFv3 Options, PrefixOptions and extended LSAs', () => {
    it('maps each OSPFv3 option bit (V6/E/MC/N/R/DC/AF/L/AT) to the RFC 5340/7166 masks', () => {
      const pairs: [number, string][] = [
        [0x01, 'V6'],
        [0x02, 'E'],
        [0x04, 'MC'],
        [0x08, 'N'],
        [0x10, 'R'],
        [0x20, 'DC'],
        [0x100, 'AF'],
        [0x200, 'L'],
        [0x400, 'AT'],
      ];
      for (const [mask, name] of pairs) {
        const layer = firstLayer(decodeStart(ospfV3HelloPacket(mask), 'ospfv3'));
        const options = requireField(layer.fields, 'Options');
        const expected = '0x' + mask.toString(16).padStart(6, '0') + ' (|' + name + '|)';
        expect(options.displayValue, name + ' mask').toBe(expected);
        expect(options.value).toBe(mask);
      }
    });

    it('decodes PrefixOptions with MC (0x04) in P/MC/LA/NU order', () => {
      const layer = firstLayer(decodeStart(ospfV3LinkLsaPacket(), 'ospfv3'));
      const prefixOptions = requireField(layer.fields, 'Prefix Options');
      expect(prefixOptions.value).toBe(0x1f);
      expect(prefixOptions.displayValue).toBe('0x1f (P:1, MC:1, LA:1, NU:1, DN:1, N:0)');
      const prefix = requireField(layer.fields, 'Prefix[0]');
      expect(prefix.value).toBe('2001:db8:1::/64');
    });

    it('recognizes RFC 8362 E-LSA LS types and decodes top-level TLVs 1..8', () => {
      const layer = firstLayer(decodeStart(ospfV3ELsaPackets(), 'ospfv3'));
      const lsaNames = (layer.fields.find((field) => field.name === 'OSPFv3 LSAs')?.children ?? []).map(
        (field) => field.name,
      );
      expect(lsaNames[0]).toContain('E-AS-External-LSA (0xC025');
      expect(lsaNames[1]).toContain('E-Link-LSA (0x8028');
      expect(lsaNames[2]).toContain('E-Network-LSA (0xA022');
      expect(lsaNames[3]).toContain('E-Router-LSA (0xA021');
      expect(lsaNames[4]).toContain('E-Inter-Area-Prefix-LSA (0xA023');
      expect(lsaNames[5]).toContain('E-Inter-Area-Router-LSA (0xA024');
      expect(lsaNames[6]).toContain('E-Intra-Area-Prefix-LSA (0xA029');
      expect(lsaNames[7]).toContain('E-NSSA-LSA (E-Type-7, 0xA027');

      const lsa0 = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[0]:'), 'missing E-AS-External-LSA');
      const externalPrefix = childField(lsa0, 'External-Prefix TLV');
      expect(childNames(externalPrefix)).toEqual([
        'Flags',
        'E-bit',
        'Metric',
        'Prefix',
        'Route Tag Sub-TLV',
        'IPv6 Forwarding Address Sub-TLV',
        'IPv4 Forwarding Address Sub-TLV',
      ]);
      expect(childField(externalPrefix, 'Flags').value).toBe(0x04);
      expect(childField(externalPrefix, 'E-bit').value).toBe(1);
      expect(childField(externalPrefix, 'Metric').value).toBe(300);
      const externalInnerPrefix = childField(externalPrefix, 'Prefix');
      expect(externalInnerPrefix.value).toBe('2001:db8:1::/64');
      expect(childField(externalInnerPrefix, 'Prefix Options').displayValue).toBe('0x00 (P:0, MC:0, LA:0, NU:0, DN:0, N:0)');
      expect(childField(childField(externalPrefix, 'Route Tag Sub-TLV'), 'Route Tag').value).toBe(4242);
      expect(
        childField(childField(externalPrefix, 'IPv6 Forwarding Address Sub-TLV'), 'IPv6 Forwarding Address').value,
      ).toBe('2001:db8::1');
      expect(
        childField(childField(externalPrefix, 'IPv4 Forwarding Address Sub-TLV'), 'IPv4 Forwarding Address').value,
      ).toBe('192.0.2.9');

      const lsa1 = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[1]:'), 'missing E-Link-LSA');
      expect(childNames(lsa1)).toEqual([
        'LS Age',
        'LS Type',
        'Link State ID',
        'Advertising Router',
        'LS Sequence Number',
        'LS Checksum',
        'Length',
        'Rtr Priority',
        'Options',
        'Intra-Area-Prefix TLV',
        'IPv6 Link-Local Address TLV',
        'IPv4 Link-Local Address TLV',
      ]);
      expect(
        childField(childField(lsa1, 'Intra-Area-Prefix TLV'), 'Prefix').value,
      ).toBe('2001:db8:1::/64');
      expect(childField(lsa1, 'IPv6 Link-Local Address TLV').displayValue).toBe('IPv6 Link-Local: fe80::1');
      expect(childField(lsa1, 'IPv4 Link-Local Address TLV').displayValue).toBe('IPv4 Link-Local: 192.0.2.1');

      const lsa2 = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[2]:'), 'missing E-Network-LSA');
      const attached = childField(lsa2, 'Attached-Routers TLV');
      expect(childNames(attached)).toEqual(['Attached Router[0]', 'Attached Router[1]']);
      expect(childField(attached, 'Attached Router[0]').value).toBe('1.1.1.1');
      expect(childField(attached, 'Attached Router[1]').value).toBe('2.2.2.2');

      const lsa3 = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[3]:'), 'missing E-Router-LSA');
      const routerLink = childField(lsa3, 'Router-Link TLV');
      expect(childNames(routerLink)).toEqual([
        'Link Type',
        'Reserved',
        'Metric',
        'Interface ID',
        'Neighbor Interface ID',
        'Neighbor Router ID',
      ]);
      expect(childField(routerLink, 'Metric').value).toBe(10);
      expect(childField(routerLink, 'Neighbor Router ID').value).toBe('2.2.2.2');

      const lsa4 = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[4]:'), 'missing E-Inter-Area-Prefix-LSA');
      const iaPrefix = childField(lsa4, 'Inter-Area-Prefix TLV');
      expect(childNames(iaPrefix)).toEqual(['Reserved', 'Metric', 'Prefix']);
      expect(childField(iaPrefix, 'Metric').value).toBe(20);
      expect(childField(iaPrefix, 'Prefix').value).toBe('2001:db8:1::/64');

      const lsa5 = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[5]:'), 'missing E-Inter-Area-Router-LSA');
      const iaRouter = childField(lsa5, 'Inter-Area-Router TLV');
      expect(childNames(iaRouter)).toEqual(['Reserved', 'Options', 'Reserved (2)', 'Metric', 'Destination Router ID']);
      expect(childField(iaRouter, 'Metric').value).toBe(30);
      expect(childField(iaRouter, 'Destination Router ID').value).toBe('4.4.4.4');

      const lsa6 = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[6]:'), 'missing E-Intra-Area-Prefix-LSA');
      expect(childField(lsa6, 'Referenced LS Type').value).toBe(0xa021);
      expect(childField(lsa6, 'Intra-Area-Prefix TLV').displayValue).toBe('Intra-Area-Prefix: Metric 10');

      const lsa7 = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[7]:'), 'missing E-NSSA-LSA');
      expect(childField(lsa7, 'External-Prefix TLV').displayValue).toBe('External-Prefix: E=0, Metric 40');
    });

    it('parses the RFC 7166 trailer only when the AT-bit is set, otherwise LLS/raw', () => {
      const trailer = ospfV3AuthTrailer();

      const atLayer = firstLayer(decodeStart(ospfV3HelloPacket(0x400, trailer), 'ospfv3'));
      const at = requireField(atLayer.fields, 'Authentication Trailer (RFC 7166)');
      expect(at.offset).toBe(36);
      expect(at.length).toBe(32);
      expect(childNames(at)).toEqual([
        'Authentication Type',
        'Auth Data Len',
        'Reserved',
        'SA ID',
        'Authentication Sequence Number',
        'Authentication Data (HMAC)',
      ]);
      expect(childField(at, 'Authentication Type').value).toBe(1);
      expect(childField(at, 'Auth Data Len').value).toBe(32);
      expect(childField(at, 'Reserved').value).toBe(0);
      expect(childField(at, 'SA ID').value).toBe(7);
      expect(childField(at, 'Authentication Sequence Number').value).toBe(1n);
      expect(childField(at, 'Authentication Data (HMAC)').length).toBe(16);

      const noAtLayer = firstLayer(decodeStart(ospfV3HelloPacket(0x000, trailer), 'ospfv3'));
      expect(findField(noAtLayer.fields, 'Authentication Trailer (RFC 7166)')).toBeUndefined();
      const trailing = requireField(noAtLayer.fields, 'Optional Trailing Data (LLS/raw)');
      expect(trailing.offset).toBe(36);
      expect(trailing.length).toBe(32);
      expect(trailing.displayValue).toContain('AT-bit not set');

      const lls = concatBytes(u16be(8), u16be(0x1111), u32be(0xdeadbeef));
      const bothLayer = firstLayer(decodeStart(ospfV3HelloPacket(0x600, concatBytes(lls, trailer)), 'ospfv3'));
      const llsField = requireField(bothLayer.fields, 'LLS Data Block');
      expect(llsField.offset).toBe(36);
      expect(llsField.length).toBe(8);
      expect(childField(llsField, 'LLS Data Block Length').value).toBe(8);
      expect(childField(llsField, 'LLS Checksum').value).toBe(0x1111);
      expect(childField(llsField, 'LLS Data').value).toBe('deadbeef');
      const shiftedAt = requireField(bothLayer.fields, 'Authentication Trailer (RFC 7166)');
      expect(shiftedAt.offset).toBe(44);
      expect(shiftedAt.length).toBe(32);
    });
  });

  describe('PIM fixes', () => {
    it('Assert uses Encoded-Unicast source and splits R-bit / Metric Preference', () => {
      const layer = firstLayer(decodeStart(pimAssertPacket(), 'pim'));
      expect(layer.protocol).toBe('PIM');
      const group = requireField(layer.fields, 'Multicast Group Address');
      expect(group.value).toBe('239.1.1.1');
      expect(group.displayValue).toBe('239.1.1.1/32');
      expect(group.offset).toBe(4);
      expect(group.length).toBe(8);

      const source = requireField(layer.fields, 'Source Address');
      expect(source.value).toBe('10.1.1.1');
      expect(source.offset).toBe(12);
      expect(source.length).toBe(6);
      expect(childNames(source)).toEqual(['Address Family', 'Encoding Type', 'Address']);

      const rBit = requireField(layer.fields, 'R-bit');
      expect(rBit.value).toBe(1);
      expect(rBit.offset).toBe(18);
      expect(rBit.length).toBe(4);
      const pref = requireField(layer.fields, 'Metric Preference');
      expect(pref.value).toBe(0x12345678);
      expect(pref.offset).toBe(18);
      expect(pref.length).toBe(4);
      const metric = requireField(layer.fields, 'Metric');
      expect(metric.value).toBe(42);
      expect(metric.offset).toBe(22);
      expect(metric.length).toBe(4);
    });

    it('C-RP Advertisement decodes Encoded-Group 224.0.0.0/4 and AF-driven IPv6 group prefix', () => {
      const layer = firstLayer(decodeStart(pimCrpPacket(), 'pim'));
      expect(requireField(layer.fields, 'Prefix-Count').value).toBe(2);
      expect(requireField(layer.fields, 'Priority').value).toBe(100);
      expect(requireField(layer.fields, 'Holdtime').value).toBe(150);
      expect(requireField(layer.fields, 'RP Address').value).toBe('10.0.0.1');

      const group0 = requireField(layer.fields, 'Group Prefix[0]');
      expect(group0.value).toBe('224.0.0.0');
      expect(group0.displayValue).toBe('224.0.0.0/4');
      expect(group0.length).toBe(8);
      expect(group0.value).not.toBe('0.0.0.0');

      const group1 = requireField(layer.fields, 'Group Prefix[1]');
      expect(group1.length).toBe(20);
      expect(group1.displayValue).toContain('ff05');
      expect(group1.displayValue).toContain('/64');
    });

    it('Join/Prune uses the inner AF field to size IPv6 Encoded-Group/Source', () => {
      const layer = firstLayer(decodeStart(pimJoinPruneV6Packet(), 'pim'));
      const group = requireField(layer.fields, 'Multicast Group Address');
      expect(group.length).toBe(20);
      expect(group.displayValue).toContain('ff3e');
      expect(group.displayValue).toContain('/128');
      const joined = requireField(layer.fields, 'Joined Source[0]');
      expect(joined.length).toBe(20);
      expect(joined.value).toBe('2001:db8::1');
      expect(childField(joined, 'Address Family').value).toBe(2);
    });

    it('Bootstrap splits Frag RP-Cnt (1B) + Reserved (2B) and reads RP Priority/Reserved', () => {
      const layer = firstLayer(decodeStart(pimBootstrapPacket(), 'pim'));
      const frag = requireField(layer.fields, 'Fragment RP Count');
      expect(frag.value).toBe(1);
      expect(frag.offset).toBe(23);
      expect(frag.length).toBe(1);
      const groupEntry = requireField(layer.fields, 'BSM Group Entry[0]');
      const reserved = childField(groupEntry, 'Reserved');
      expect(reserved.offset).toBe(24);
      expect(reserved.length).toBe(2);
      expect(reserved.value).toBe(0);

      const rpPriority = requireField(layer.fields, 'RP Priority[0]');
      expect(rpPriority.value).toBe(7);
      expect(rpPriority.offset).toBe(34);
      expect(rpPriority.length).toBe(1);
      const rpReserved = requireField(layer.fields, 'RP Reserved[0]');
      expect(rpReserved.value).toBe(0);
      expect(rpReserved.offset).toBe(35);
      expect(rpReserved.length).toBe(1);
      expect(requireField(layer.fields, 'RP Holdtime[0]').value).toBe(150);
      expect(requireField(layer.fields, 'Group Prefix[0]').value).toBe('239.1.1.1');
    });

    it('Hello option 21 is Version(1B) + Interval(1B) + Reserved(2B)', () => {
      const layer = firstLayer(decodeStart(pimHelloOpt21Packet(), 'pim'));
      const option = requireField(layer.fields, 'Hello Option: State Refresh Capable');
      expect(childNames(option)).toEqual(['Option Type', 'Option Length', 'Version', 'Interval', 'Reserved']);
      const version = childField(option, 'Version');
      expect(version.value).toBe(2);
      expect(version.offset).toBe(8);
      expect(version.length).toBe(1);
      const interval = childField(option, 'Interval');
      expect(interval.value).toBe(30);
      expect(interval.offset).toBe(9);
      expect(interval.length).toBe(1);
      const reserved = childField(option, 'Reserved');
      expect(reserved.value).toBe(0xabcd);
      expect(reserved.offset).toBe(10);
      expect(reserved.length).toBe(2);
      expect(findField(option.children ?? [], 'Timeout')).toBeUndefined();
      expect(option.displayValue).toContain('Reserved 0xabcd');
    });

    it('Register exposes Reserved2 (30-bit) and rejects PIM versions other than 2', () => {
      const layer = firstLayer(decodeStart(pimRegisterPacket(), 'pim'));
      const flags = requireField(layer.fields, 'Register Flags');
      expect(childNames(flags)).toEqual(['Border bit (B)', 'Null-Register bit (N)', 'Reserved2']);
      expect(childField(flags, 'Border bit (B)').value).toBe(1);
      expect(childField(flags, 'Null-Register bit (N)').value).toBe(0);
      const reserved2 = childField(flags, 'Reserved2');
      expect(reserved2.value).toBe(5);
      expect(reserved2.length).toBe(4);
      expect(reserved2.bitOffset).toBe(2);
      expect(reserved2.bitLength).toBe(30);
      expect(reserved2.displayValue).toContain('30 bits');

      const v1 = decodeStart(new Uint8Array([0x10, 0, 0, 0]), 'pim');
      expect(v1.layers.some((decodedLayer) => decodedLayer.protocol === 'PIM')).toBe(false);
    });
  });

  describe('RSVP fixes', () => {
    it('SESSION_ATTRIBUTE C-Type 1 reads affinities before Setup/Hold/Flags/Name', () => {
      const layer = firstLayer(decodeStart(rsvpSessionAttr1Packet(), 'rsvp'));
      const object = firstObjectField(layer);
      expect(object.name).toBe('Object: SESSION_ATTRIBUTE');
      expect(object.displayValue).toContain('C-Type 1');
      expect(object.displayValue).toContain('Session test');
      expect(object.offset).toBe(8);
      expect(object.length).toBe(24);
      expect(childNames(object)).toEqual([
        'Exclude-Any Affinity',
        'Include-Any Affinity',
        'Include-All Affinity',
        'Setup Priority',
        'Holding Priority',
        'Flags',
        'Session Name',
      ]);
      const exclude = childField(object, 'Exclude-Any Affinity');
      expect(exclude.value).toBe(0x11111111);
      expect(exclude.offset).toBe(12);
      expect(exclude.length).toBe(4);
      expect(childField(object, 'Include-Any Affinity').offset).toBe(16);
      expect(childField(object, 'Include-All Affinity').offset).toBe(20);
      expect(childField(object, 'Setup Priority').value).toBe(3);
      expect(childField(object, 'Setup Priority').offset).toBe(24);
      expect(childField(object, 'Holding Priority').value).toBe(4);
      const flags = childField(object, 'Flags');
      expect(flags.value).toBe(0x1d);
      expect(flags.offset).toBe(26);
      expect(flags.displayValue).toContain('Local Protection desired');
      expect(flags.displayValue).toContain('Node Protection desired');
      expect(flags.displayValue).not.toContain('Label Recording');
      const name = childField(object, 'Session Name');
      expect(name.value).toBe('test');
      expect(name.offset).toBe(28);
      expect(name.length).toBe(4);
    });

    it('SESSION_ATTRIBUTE C-Type 7 has no affinity words', () => {
      const layer = firstLayer(decodeStart(rsvpSessionAttr7Packet(), 'rsvp'));
      const object = firstObjectField(layer);
      expect(object.displayValue).toContain('C-Type 7');
      expect(object.offset).toBe(8);
      expect(object.length).toBe(12);
      expect(childNames(object)).toEqual(['Setup Priority', 'Holding Priority', 'Flags', 'Session Name']);
      expect(findField(object.children ?? [], 'Exclude-Any Affinity')).toBeUndefined();
      expect(childField(object, 'Setup Priority').value).toBe(2);
      expect(childField(object, 'Setup Priority').offset).toBe(12);
      expect(childField(object, 'Holding Priority').value).toBe(5);
      expect(childField(object, 'Flags').value).toBe(0x04);
      const name = childField(object, 'Session Name');
      expect(name.value).toBe('abc');
      expect(name.offset).toBe(16);
      expect(name.length).toBe(3);
    });

    it('FAST_REROUTE is Class 205 and parses Setup/Hold/Hop-limit/Flags/Bandwidth/Affinity order', () => {
      const layer1 = firstLayer(decodeStart(rsvpFrr1Packet(), 'rsvp'));
      const object1 = firstObjectField(layer1);
      expect(object1.name).toBe('Object: FAST_REROUTE');
      expect(object1.value).toBe(205);
      expect(object1.displayValue).toContain('Class 205');
      expect(object1.displayValue).toContain('C-Type 1');
      expect(childNames(object1)).toEqual([
        'Setup Priority',
        'Holding Priority',
        'Hop-limit',
        'FRR Flags',
        'Bandwidth',
        'Include-Any Colors',
        'Exclude-Any Colors',
        'Include-All Colors',
      ]);
      expect(childField(object1, 'Setup Priority').value).toBe(2);
      expect(childField(object1, 'Setup Priority').offset).toBe(12);
      expect(childField(object1, 'Holding Priority').value).toBe(3);
      expect(childField(object1, 'Holding Priority').offset).toBe(13);
      expect(childField(object1, 'Hop-limit').value).toBe(10);
      expect(childField(object1, 'Hop-limit').offset).toBe(14);
      const flags = childField(object1, 'FRR Flags');
      expect(flags.value).toBe(3);
      expect(flags.offset).toBe(15);
      expect(flags.displayValue).toContain('One-to-One Backup desired');
      expect(flags.displayValue).toContain('Facility Backup desired');
      const bw = childField(object1, 'Bandwidth');
      expect(bw.value).toBe(f32bits(1e6));
      expect(bw.offset).toBe(16);
      expect(bw.length).toBe(4);
      expect(childField(object1, 'Include-Any Colors').value).toBe(0x0f);
      expect(childField(object1, 'Include-Any Colors').offset).toBe(20);
      expect(childField(object1, 'Exclude-Any Colors').value).toBe(0xf0);
      expect(childField(object1, 'Exclude-Any Colors').offset).toBe(24);
      expect(childField(object1, 'Include-All Colors').value).toBe(0xf00);
      expect(childField(object1, 'Include-All Colors').offset).toBe(28);

      const layer7 = firstLayer(decodeStart(rsvpFrr7Packet(), 'rsvp'));
      const object7 = firstObjectField(layer7);
      expect(object7.displayValue).toContain('C-Type 7');
      expect(childNames(object7)).toEqual([
        'Setup Priority',
        'Holding Priority',
        'Hop-limit',
        'Reserved',
        'Bandwidth',
        'Include-Any Colors',
        'Exclude-Any Colors',
      ]);
      expect(findField(object7.children ?? [], 'Include-All Colors')).toBeUndefined();
      expect(childField(object7, 'Reserved').value).toBe(0);
      expect(childField(object7, 'Reserved').offset).toBe(15);
    });

    it('SENDER_TSPEC/FLOWSPEC parse common header + service header + parameter 127 + 5 token-bucket words', () => {
      const layer = firstLayer(decodeStart(rsvpSenderTspecPacket(), 'rsvp'));
      const bucket = requireField(layer.fields, 'Sender TSPEC Token Bucket');
      expect(bucket.offset).toBe(12);
      expect(bucket.length).toBe(32);
      expect(childNames(bucket)).toEqual([
        'Version',
        'Reserved',
        'Reserved (2)',
        'Data Length',
        'Service Header',
        'Service Flags',
        'Service Length',
        'Parameter ID',
        'Parameter Flags',
        'Parameter Length',
        'Token Bucket Rate (r)',
        'Token Bucket Size (b)',
        'Peak Data Rate (p)',
        'Minimum Policed Unit (m)',
        'Maximum Packet Size (M)',
      ]);
      expect(childField(bucket, 'Version').value).toBe(0);
      expect(childField(bucket, 'Version').offset).toBe(12);
      expect(childField(bucket, 'Data Length').value).toBe(7);
      expect(childField(bucket, 'Data Length').offset).toBe(14);
      expect(childField(bucket, 'Data Length').length).toBe(2);
      expect(childField(bucket, 'Service Header').value).toBe(1);
      expect(childField(bucket, 'Service Header').offset).toBe(16);
      expect(childField(bucket, 'Service Length').value).toBe(6);
      expect(childField(bucket, 'Parameter ID').value).toBe(127);
      expect(childField(bucket, 'Parameter ID').offset).toBe(20);
      expect(childField(bucket, 'Parameter Length').value).toBe(5);
      const rate = childField(bucket, 'Token Bucket Rate (r)');
      expect(rate.value).toBe(f32bits(1e6));
      expect(rate.offset).toBe(24);
      expect(rate.length).toBe(4);
      expect(childField(bucket, 'Token Bucket Size (b)').value).toBe(f32bits(2e6));
      expect(childField(bucket, 'Token Bucket Size (b)').offset).toBe(28);
      expect(childField(bucket, 'Peak Data Rate (p)').value).toBe(f32bits(3e6));
      expect(childField(bucket, 'Peak Data Rate (p)').offset).toBe(32);
      const minUnit = childField(bucket, 'Minimum Policed Unit (m)');
      expect(minUnit.value).toBe(100);
      expect(minUnit.offset).toBe(36);
      expect(childField(bucket, 'Maximum Packet Size (M)').value).toBe(1500);
      expect(childField(bucket, 'Maximum Packet Size (M)').offset).toBe(40);

      const flowLayer = firstLayer(decodeStart(rsvpFlowspecPacket(), 'rsvp'));
      const flowBucket = requireField(flowLayer.fields, 'Flowspec Token Bucket');
      expect(flowBucket.value).toBe(0);
      expect(childField(flowBucket, 'Service Header').value).toBe(5);
      expect(childField(flowBucket, 'Service Header').displayValue).toContain('Controlled-Load');
      expect(childField(flowBucket, 'Token Bucket Rate (r)').value).toBe(f32bits(1e6));
      expect(childField(flowBucket, 'Token Bucket Rate (r)').offset).toBe(24);
    });

    it('FILTER_SPEC/SENDER_TEMPLATE decode C-Type 1/2/3/8 layouts', () => {
      for (const classNum of [10, 11]) {
        const layer1 = firstLayer(decodeStart(rsvpFilterPacket(classNum, 1, rsvpFilterContentV4()), 'rsvp'));
        const object1 = firstObjectField(layer1);
        expect(childNames(object1)).toEqual(['Source Address', 'Unused / Protocol', 'UDP/TCP Source Port']);
        expect(childField(object1, 'Source Address').value).toBe('10.1.1.1');
        expect(childField(object1, 'Source Address').offset).toBe(12);
        expect(childField(object1, 'Source Address').length).toBe(4);
        const unused1 = childField(object1, 'Unused / Protocol');
        expect(unused1.value).toBe(0x1234);
        expect(unused1.offset).toBe(16);
        expect(unused1.length).toBe(2);
        const port1 = childField(object1, 'UDP/TCP Source Port');
        expect(port1.value).toBe(5000);
        expect(port1.offset).toBe(18);
        expect(port1.length).toBe(2);

        const layer2 = firstLayer(decodeStart(rsvpFilterPacket(classNum, 2, rsvpFilterContentV6()), 'rsvp'));
        const object2 = firstObjectField(layer2);
        expect(childNames(object2)).toEqual(['Source Address (IPv6)', 'Unused / Protocol', 'UDP/TCP Source Port']);
        expect(childField(object2, 'Source Address (IPv6)').value).toBe('2001:db8::1');
        expect(childField(object2, 'Source Address (IPv6)').offset).toBe(12);
        expect(childField(object2, 'Source Address (IPv6)').length).toBe(16);
        const unused2 = childField(object2, 'Unused / Protocol');
        expect(unused2.value).toBe(0xabcd);
        expect(unused2.offset).toBe(28);
        expect(unused2.length).toBe(2);
        expect(childField(object2, 'UDP/TCP Source Port').value).toBe(6000);
        expect(childField(object2, 'UDP/TCP Source Port').offset).toBe(30);
      }

      const layer3 = firstLayer(decodeStart(rsvpFilterPacket(10, 3, rsvpFilterContentFlow()), 'rsvp'));
      const object3 = firstObjectField(layer3);
      expect(childNames(object3)).toEqual(['Source Address (IPv6)', 'Reserved', 'Flow Label']);
      expect(childField(object3, 'Source Address (IPv6)').value).toBe('2001:db8::1');
      expect(childField(object3, 'Reserved').value).toBe(0);
      expect(childField(object3, 'Reserved').offset).toBe(28);
      const flowLabel = childField(object3, 'Flow Label');
      expect(flowLabel.value).toBe(0x12345);
      expect(flowLabel.offset).toBe(29);
      expect(flowLabel.length).toBe(3);

      const layer8 = firstLayer(decodeStart(rsvpFilterPacket(10, 8, rsvpFilterContentTunnelV6()), 'rsvp'));
      const object8 = firstObjectField(layer8);
      expect(childNames(object8)).toEqual(['Source Address (IPv6)', 'Must Be Zero (Reserved)', 'LSP ID']);
      expect(childField(object8, 'Source Address (IPv6)').value).toBe('2001:db8::1');
      expect(childField(object8, 'Source Address (IPv6)').length).toBe(16);
      expect(childField(object8, 'Must Be Zero (Reserved)').offset).toBe(28);
      expect(childField(object8, 'Must Be Zero (Reserved)').length).toBe(2);
      expect(childField(object8, 'LSP ID').value).toBe(100);
      expect(childField(object8, 'LSP ID').offset).toBe(30);
    });

    it('RRO displays IPv4/IPv6 flags and decodes Label subobject as Flags + C-Type + 4B Label', () => {
      const layer = firstLayer(decodeStart(rsvpRroPacket(), 'rsvp'));
      const object = firstObjectField(layer);
      expect(object.displayValue).toContain('RECORD_ROUTE (RRO)');
      const subobjects = object.children ?? [];
      expect(subobjects.map((subobject) => subobject.name)).toEqual([
        'Subobject: IPv4 Prefix',
        'Subobject: IPv6 Prefix',
        'Subobject: Label',
      ]);

      const ipv4 = subobjects[0] as ParsedField;
      expect(childNames(ipv4)).toEqual(['IPv4 Prefix', 'Prefix Length', 'Flags']);
      const ipv4Flags = childField(ipv4, 'Flags');
      expect(ipv4Flags.value).toBe(5);
      expect(ipv4Flags.offset).toBe(19);
      expect(ipv4Flags.length).toBe(1);
      expect(ipv4Flags.displayValue).toContain('LocalProtectionAvailable:1');
      expect(ipv4Flags.displayValue).toContain('BandwidthProtection:1');

      const ipv6 = subobjects[1] as ParsedField;
      expect(childNames(ipv6)).toEqual(['IPv6 Prefix', 'Prefix Length', 'Flags']);
      expect(childField(ipv6, 'IPv6 Prefix').value).toBe('2001:db8::1');
      const ipv6Flags = childField(ipv6, 'Flags');
      expect(ipv6Flags.value).toBe(0x0a);
      expect(ipv6Flags.offset).toBe(39);
      expect(ipv6Flags.length).toBe(1);

      const label = subobjects[2] as ParsedField;
      expect(childNames(label)).toEqual(['Flags', 'C-Type', 'Label']);
      expect(childField(label, 'Flags').value).toBe(1);
      expect(childField(label, 'Flags').offset).toBe(42);
      expect(childField(label, 'C-Type').value).toBe(1);
      expect(childField(label, 'C-Type').offset).toBe(43);
      const labelValue = childField(label, 'Label');
      expect(labelValue.value).toBe(0x00012345);
      expect(labelValue.offset).toBe(44);
      expect(labelValue.length).toBe(4);
      expect(labelValue.displayValue).toContain('0x00012345');
    });

    it('decodes documented message types, error codes and STYLE option vectors', () => {
      const messageTypes: [number, string][] = [
        [8, 'DREQ Message'],
        [9, 'DREP Message'],
        [10, 'ResvTearConfirm Message'],
        [12, 'Bundle Message'],
        [13, 'Ack Message'],
        [15, 'Srefresh (Summary Refresh)'],
        [20, 'Hello Message'],
        [21, 'Notify Message'],
        [25, 'Integrity Challenge'],
        [26, 'Integrity Response'],
        [66, 'DSBM_willing'],
        [67, 'I_AM_DSBM'],
      ];
      for (const [type, expected] of messageTypes) {
        const layer = firstLayer(decodeStart(rsvpMessage(type), 'rsvp'));
        const field = requireField(layer.fields, 'Message Type');
        expect(field.value).toBe(type);
        expect(field.displayValue).toContain(expected);
      }

      const errorCodes: [number, string][] = [
        [2, 'Policy Control failure'],
        [3, 'No path information'],
        [4, 'No sender information'],
        [5, 'Conflicting reservation style'],
        [6, 'Unknown reservation style'],
        [7, 'Conflicting destination ports'],
        [8, 'Conflicting sender ports'],
        [12, 'Service preempted'],
        [13, 'Unknown object class'],
        [14, 'Unknown object C-Type'],
        [21, 'Traffic Control error'],
        [22, 'Traffic Control System error'],
        [23, 'RSVP System error'],
        [24, 'Routing problem'],
        [25, 'Notify error'],
      ];
      for (const [code, expected] of errorCodes) {
        const content = concatBytes(new Uint8Array([10, 0, 0, 1]), new Uint8Array([0, code, 0, 0]));
        const layer = firstLayer(decodeStart(rsvpMessage(3, rsvpObject(6, 1, content)), 'rsvp'));
        const field = requireField(layer.fields, 'Error Code');
        expect(field.value).toBe(code);
        expect(field.displayValue).toContain(expected);
      }

      const styles: [number, string][] = [
        [0x11, 'WF (Wildcard Filter)'],
        [0x0a, 'FF (Fixed Filter)'],
        [0x12, 'SE (Shared Explicit)'],
      ];
      for (const [vector, expected] of styles) {
        const content = concatBytes(new Uint8Array([0]), u24be(vector));
        const layer = firstLayer(decodeStart(rsvpMessage(2, rsvpObject(8, 1, content)), 'rsvp'));
        const object = firstObjectField(layer);
        expect(object.displayValue).toContain(expected);
        const vectorField = childField(object, 'Option Vector');
        expect(vectorField.value).toBe(vector);
        expect(vectorField.displayValue).toContain(expected);
      }
    });

    it('decodes documented extra RSVP object classes including IPv6 SESSION and DETOUR/DIFFSERV', () => {
      const layer = firstLayer(decodeStart(rsvpExtraObjectsPacket(), 'rsvp'));
      const objects = allFields(layer.fields).filter((field) => field.name.startsWith('Object: '));
      expect(objects.map((object) => object.name)).toEqual([
        'Object: NULL',
        'Object: INTEGRITY',
        'Object: SCOPE',
        'Object: SCOPE',
        'Object: ADSPEC',
        'Object: POLICY_DATA',
        'Object: RESV_CONFIRM',
        'Object: RESV_CONFIRM',
        'Object: SESSION',
        'Object: DETOUR',
        'Object: DETOUR',
        'Object: DIFFSERV',
      ]);

      const integrity = objects[1] as ParsedField;
      expect(childField(integrity, 'Keyed Message Digest').value).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      expect(childField(objects[2] as ParsedField, 'IPv4 Source Address[0]').value).toBe('10.0.0.1');
      expect(childField(objects[2] as ParsedField, 'IPv4 Source Address[1]').value).toBe('10.0.0.2');
      expect(childField(objects[3] as ParsedField, 'IPv6 Source Address[0]').value).toBe('2001:db8::1');
      expect(childField(objects[4] as ParsedField, 'Message Length').value).toBe(2);
      expect(childField(objects[5] as ParsedField, 'Policy Data').value).toBe('01020304');
      expect(childField(objects[6] as ParsedField, 'IPv4 Confirm Address').value).toBe('10.0.0.9');
      expect(childField(objects[7] as ParsedField, 'IPv6 Confirm Address').value).toBe('2001:db8::1');

      const session = objects[8] as ParsedField;
      expect(session.displayValue).toContain('C-Type 2');
      expect(childField(session, 'IPv6 Tunnel End Point Address').value).toBe('2001:db8::1');
      expect(childField(session, 'Protocol ID').value).toBe(17);
      expect(childField(session, 'UDP/TCP Destination Port').value).toBe(5000);

      expect(childField(objects[9] as ParsedField, 'Detour[0] PLR ID').value).toBe('10.0.0.1');
      expect(childField(objects[9] as ParsedField, 'Detour[0] Avoid Node ID').value).toBe('10.0.0.2');
      expect(childField(objects[10] as ParsedField, 'Detour[0] PLR ID (IPv6)').value).toBe('2001:db8::1');
      expect(childField(objects[11] as ParsedField, 'DiffServ Object Data').value).toBe('01020304');
    });
  });

  describe('VRRP fixes', () => {
    it('labels Auth Type 1/2 as Reserved and warns on unknown Auth Type', () => {
      const layer1 = firstLayer(decodeStart(vrrpPacket(2, 1, 1, ascii('secret\0\0')), 'vrrp'));
      const auth1 = requireField(layer1.fields, 'Auth Type');
      expect(auth1.value).toBe(1);
      expect(auth1.displayValue).toBe('Reserved (1)');
      expect(layer1.warnings).toBeUndefined();
      expect(requireField(layer1.fields, 'Authentication Data').displayValue).toContain('secret');

      const layer2 = firstLayer(decodeStart(vrrpPacket(2, 1, 2, new Uint8Array(8)), 'vrrp'));
      expect(requireField(layer2.fields, 'Auth Type').displayValue).toBe('Reserved (2)');

      const layer3 = firstLayer(decodeStart(vrrpPacket(2, 1, 3, new Uint8Array(8)), 'vrrp'));
      const auth3 = requireField(layer3.fields, 'Auth Type');
      expect(auth3.displayValue).toBe('Unknown (3)');
      expect(auth3.isError).toBe(true);
      expect(auth3.tags ?? []).toContain('Unknown Auth Type');
      expect(layer3.warnings ?? []).toContain('Unknown VRRPv2 Auth Type 3');
    });

    it('rejects non-Advertisement message types', () => {
      const v2 = decodeStart(vrrpPacket(2, 2, 0, new Uint8Array(8)), 'vrrp');
      expect(v2.layers.some((layer) => layer.protocol.startsWith('VRRP'))).toBe(false);
      const v3 = decodeStart(vrrpPacket(3, 2, 0, new Uint8Array(8)), 'vrrp');
      expect(v3.layers.some((layer) => layer.protocol.startsWith('VRRP'))).toBe(false);
    });
  });

  describe('re-audit OSPFv3 and RSVP fixes', () => {
    it('marks a truncated RFC 8362 E-LSA address prefix instead of zero-padding it', () => {
      const shortPrefix = concatBytes(new Uint8Array([64, 0, 0, 0]), hexToBytes('20010db8'));
      const lsa = ospfV3Lsa(
        0xc025,
        new Uint8Array([0, 0, 0, 1]),
        tlv(5, concatBytes(new Uint8Array([0x04]), u24be(300), shortPrefix)),
      );
      const layer = firstLayer(decodeStart(ospfV3LsuPacket(lsa), 'ospfv3'));
      const lsa0 = requireFieldWhere(layer.fields, (field) => field.name.startsWith('LSA[0]:'), 'missing E-AS-External-LSA');
      const extPrefix = childField(lsa0, 'External-Prefix TLV');
      const prefix = childField(extPrefix, 'Prefix');
      expect(prefix.isError).toBe(true);
      expect(prefix.tags ?? []).toContain('Truncated');
      expect(prefix.displayValue).toContain('Truncated');
      expect(childField(prefix, 'Truncated Address Prefix').tags ?? []).toContain('Truncated');
    });

    it('requires AuthType 1 for the structural LSR/LSU/LSAck RFC 7166 trailer', () => {
      const lsrBody = concatBytes(u16be(0), u16be(0x2001), u32be(1), new Uint8Array([1, 1, 1, 1]));
      const trailer2 = concatBytes(u16be(2), u16be(32), u16be(0), u16be(7), u32be(0), u32be(1), new Uint8Array(16).fill(0xaa));
      const noAuth = firstLayer(decodeStart(ospfV3Packet(3, lsrBody, trailer2), 'ospfv3'));
      expect(findField(noAuth.fields, 'Authentication Trailer (RFC 7166)')).toBeUndefined();
      expect(requireField(noAuth.fields, 'Optional Trailing Data (LLS/raw)').length).toBe(32);
      const trailer1 = new Uint8Array(trailer2);
      trailer1[0] = 0;
      trailer1[1] = 1;
      const withAuth = firstLayer(decodeStart(ospfV3Packet(3, lsrBody, trailer1), 'ospfv3'));
      expect(requireField(withAuth.fields, 'Authentication Trailer (RFC 7166)')).toBeDefined();
    });

    it('labels the final octet of an ERO IPv4 subobject as Reserved / Padding', () => {
      const eroSub = new Uint8Array([1, 8, 10, 0, 1, 1, 32, 0x05]);
      const layer = firstLayer(decodeStart(rsvpMessage(1, rsvpObject(20, 1, eroSub)), 'rsvp'));
      const sub = requireFieldWhere(layer.fields, (field) => field.name === 'Subobject: IPv4 Prefix', 'missing ERO subobject');
      expect(childNames(sub)).toEqual(['IPv4 Prefix', 'Prefix Length', 'Reserved / Padding']);
      expect(childField(sub, 'Reserved / Padding').value).toBe(0x05);
    });
  });

  describe('truncation fuzz and sample compatibility', () => {
    it('never throws and never reports fields outside the packet for truncated prefixes', () => {
      const vectors: { name: string; bytes: Uint8Array; startProtocol: string }[] = [
        { name: 'ospf-sr', bytes: ospfSrPacket(), startProtocol: 'ospf' },
        { name: 'ospf-ext-link', bytes: ospfExtendedLinkPacket(), startProtocol: 'ospf' },
        { name: 'ospf-ri', bytes: ospfRiPacket(), startProtocol: 'ospf' },
        { name: 'ospf-tos', bytes: ospfTosPacket(), startProtocol: 'ospf' },
        { name: 'ospf-hello', bytes: ospfHelloPacket(0xff), startProtocol: 'ospf' },
        { name: 'ospf-dd', bytes: ospfDdPacket(0x41), startProtocol: 'ospf' },
        { name: 'ospfv3-e-lsa', bytes: ospfV3ELsaPackets(), startProtocol: 'ospfv3' },
        { name: 'ospfv3-link-lsa', bytes: ospfV3LinkLsaPacket(), startProtocol: 'ospfv3' },
        { name: 'ospfv3-hello-at', bytes: ospfV3HelloPacket(0x400, ospfV3AuthTrailer()), startProtocol: 'ospfv3' },
        { name: 'ospfv3-hello-lls-at', bytes: ospfV3HelloPacket(0x600, concatBytes(u16be(8), u16be(0x1111), u32be(0xdeadbeef), ospfV3AuthTrailer())), startProtocol: 'ospfv3' },
        { name: 'pim-assert', bytes: pimAssertPacket(), startProtocol: 'pim' },
        { name: 'pim-crp', bytes: pimCrpPacket(), startProtocol: 'pim' },
        { name: 'pim-bootstrap', bytes: pimBootstrapPacket(), startProtocol: 'pim' },
        { name: 'pim-hello-opt21', bytes: pimHelloOpt21Packet(), startProtocol: 'pim' },
        { name: 'pim-register', bytes: pimRegisterPacket(), startProtocol: 'pim' },
        { name: 'pim-join-prune-v6', bytes: pimJoinPruneV6Packet(), startProtocol: 'pim' },
        { name: 'rsvp-session-attr1', bytes: rsvpSessionAttr1Packet(), startProtocol: 'rsvp' },
        { name: 'rsvp-session-attr7', bytes: rsvpSessionAttr7Packet(), startProtocol: 'rsvp' },
        { name: 'rsvp-frr1', bytes: rsvpFrr1Packet(), startProtocol: 'rsvp' },
        { name: 'rsvp-frr7', bytes: rsvpFrr7Packet(), startProtocol: 'rsvp' },
        { name: 'rsvp-tspec', bytes: rsvpSenderTspecPacket(), startProtocol: 'rsvp' },
        { name: 'rsvp-flowspec', bytes: rsvpFlowspecPacket(), startProtocol: 'rsvp' },
        { name: 'rsvp-filter-v4', bytes: rsvpFilterPacket(10, 1, rsvpFilterContentV4()), startProtocol: 'rsvp' },
        { name: 'rsvp-filter-v6', bytes: rsvpFilterPacket(11, 2, rsvpFilterContentV6()), startProtocol: 'rsvp' },
        { name: 'rsvp-rro', bytes: rsvpRroPacket(), startProtocol: 'rsvp' },
        { name: 'rsvp-extra-objects', bytes: rsvpExtraObjectsPacket(), startProtocol: 'rsvp' },
        { name: 'vrrp-v2', bytes: vrrpPacket(2, 1, 1, ascii('secret\0\0')), startProtocol: 'vrrp' },
        { name: 'vrrp-v3', bytes: vrrpPacket(3, 1, 0, new Uint8Array(0)), startProtocol: 'vrrp' },
      ];
      for (const vector of vectors) {
        for (let length = 0; length < vector.bytes.length; length++) {
          const prefix = vector.bytes.slice(0, length);
          let decoded: DecodedPacket;
          try {
            decoded = decodeStart(prefix, vector.startProtocol);
          } catch (error) {
            throw new Error(vector.name + ' threw at prefix length ' + length + ': ' + String(error), { cause: error });
          }
          assertBounded(decoded, prefix.length, vector.name + ' prefix ' + length);
        }
      }
    });

    it('keeps every SAMPLE_PACKETS entry decodable with bounded fields', () => {
      for (const sample of SAMPLE_PACKETS) {
        const decoded =
          sample.startProtocol === undefined
            ? decodePacket(sample.hex)
            : decodePacket(sample.hex, { startProtocol: sample.startProtocol });
        expect(decoded.layers.length, sample.id + ' should decode at least one layer').toBeGreaterThan(0);
        assertBounded(decoded, decoded.rawBytes.length, sample.id);
      }
    });
  });
});
