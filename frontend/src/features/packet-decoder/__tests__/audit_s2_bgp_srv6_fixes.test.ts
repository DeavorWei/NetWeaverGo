/**
 * Audit S2 regression tests: BGP / EVPN / NG-MVPN / SRv6 core fixes.
 *
 * Covers:
 *  - BGP Prefix-SID TLV 4 (legacy SRv6-VPN SID, Huawei message_5) and
 *    RFC 9252 SRv6 L3/L2 Service TLVs (5/6) with RESERVED, SID Information
 *    Sub-TLV and SRv6 SID Structure Sub-Sub-TLV.
 *  - The 7 BGP over SRv6 scenario docKeys (message_3..9) and message_2 fallback.
 *  - SAFI 4/128 labeled NLRI (RFC 8277 / RFC 4364): 15-byte VPNv4 Length=112,
 *    label stacks, withdraw label 0x800000 and MP_REACH next-hop lengths.
 *  - NG MVPN route types 5/6/7 (RFC 6514).
 *  - EVPN route types 6/7/8 (RFC 9251).
 *  - Extended communities (ESI Label, Encapsulation, EVPN L2 Attributes),
 *    PMSI Tunnel attribute, Prefix-SID TLV 1/3, Capability Code 5, Type 6
 *    CAPABILITY flags/header, NOTIFICATION subcodes and AS4_PATH.
 *  - SRH trailing single-byte Pad1 TLV and byte-by-byte truncation fuzz.
 */
import { describe, expect, it } from 'vitest';
import { bytesToHex, decodePacket, hexToBytes } from '../engine';
import type { DecodedPacket, ParsedField } from '../engine';
import '../parsers';

// ---------------------------------------------------------------------------
// Wire builders & helpers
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

function u8(v: number): Uint8Array {
  return new Uint8Array([v & 0xff]);
}

function u16be(v: number): Uint8Array {
  return new Uint8Array([(v >> 8) & 0xff, v & 0xff]);
}

function u24be(v: number): Uint8Array {
  return new Uint8Array([(v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

function u32be(v: number): Uint8Array {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

/** 24-bit MPLS shim: 20-bit label + TC (0) + BoS bit0. */
function mplsLabel(label: number, bos = true): Uint8Array {
  const raw = (((label << 4) >>> 0) | (bos ? 1 : 0)) >>> 0;
  return u24be(raw);
}

const BGP_MARKER = new Uint8Array(16).fill(0xff);
const EMPTY = new Uint8Array(0);

function bgpMessage(type: number, body: Uint8Array): Uint8Array {
  return concatBytes(BGP_MARKER, u16be(19 + body.length), u8(type), body);
}

function bgpAttr(flags: number, type: number, value: Uint8Array): Uint8Array {
  const extended = (flags & 0x10) !== 0;
  return concatBytes(u8(flags), u8(type), extended ? u16be(value.length) : u8(value.length), value);
}

function bgpUpdate(withdrawn: Uint8Array, attrs: Uint8Array, nlri: Uint8Array = EMPTY): Uint8Array {
  const body = concatBytes(u16be(withdrawn.length), withdrawn, u16be(attrs.length), attrs, nlri);
  return bgpMessage(2, body);
}

function mpReach(afi: number, safi: number, nextHop: Uint8Array, nlri: Uint8Array): Uint8Array {
  return concatBytes(u16be(afi), u8(safi), u8(nextHop.length), nextHop, u8(0), nlri);
}

function mpUnreach(afi: number, safi: number, nlri: Uint8Array): Uint8Array {
  return concatBytes(u16be(afi), u8(safi), nlri);
}

function evpnEntry(routeType: number, body: Uint8Array): Uint8Array {
  return concatBytes(u8(routeType), u8(body.length), body);
}

function walkFields(fields: ParsedField[], out: ParsedField[] = []): ParsedField[] {
  for (const field of fields) {
    out.push(field);
    if (field.children) walkFields(field.children, out);
  }
  return out;
}

function allFields(decoded: DecodedPacket): ParsedField[] {
  return decoded.layers.flatMap((layer) => walkFields(layer.fields));
}

function findField(decoded: DecodedPacket, pred: (field: ParsedField) => boolean): ParsedField | undefined {
  return allFields(decoded).find(pred);
}

function assertBounds(decoded: DecodedPacket, label: string): void {
  for (const layer of decoded.layers) {
    expect(layer.offset, label + ' layer offset ' + layer.protocol).toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, label + ' layer end ' + layer.protocol).toBeLessThanOrEqual(decoded.rawBytes.length);
    for (const field of walkFields(layer.fields)) {
      expect(field.offset, label + ' field offset ' + field.name).toBeGreaterThanOrEqual(0);
      expect(field.length, label + ' field length ' + field.name).toBeGreaterThanOrEqual(0);
      expect(field.offset + field.length, label + ' field end ' + field.name).toBeLessThanOrEqual(decoded.rawBytes.length);
    }
  }
}

function decodeAs(bytes: Uint8Array, startProtocol: string, label: string): DecodedPacket {
  const decoded = decodePacket(bytesToHex(bytes), { startProtocol });
  assertBounds(decoded, label);
  return decoded;
}

function decodeBgp(bytes: Uint8Array, label: string): DecodedPacket {
  const decoded = decodeAs(bytes, 'bgp', label);
  expect(decoded.layers[0]?.protocol).toBe('BGP');
  return decoded;
}

const RD_100_1 = hexToBytes('0000006400000001');
const SRV6_SID_HEX = '20010db801300000000000010000005d';
const SRV6_SID = '2001:db8:130::1:0:5d';
const IPV6_NH = hexToBytes('20010db8000000000000000000000001');
const IPV6_LLA = hexToBytes('fe800000000000000000000000000002');

/** Legacy early-draft SRv6-VPN SID TLV (type 4), Huawei message_5 layout. */
function buildLegacySrv6Tlv4(withLeadingReserved = false): Uint8Array {
  const value = withLeadingReserved
    ? concatBytes(u8(0), hexToBytes(SRV6_SID_HEX), u8(0), u16be(0x0017))
    : concatBytes(hexToBytes(SRV6_SID_HEX), u8(0), u16be(0x0017));
  return concatBytes(u8(4), u16be(value.length), value);
}

/** RFC 9252 SRv6 SID Information Sub-TLV (type 1) + SID Structure Sub-Sub-TLV (type 1). */
function buildSrv6SidInfoSubTlv(): Uint8Array {
  const value = concatBytes(
    u8(0), // RESERVED1
    hexToBytes(SRV6_SID_HEX), // SRv6 SID (16B)
    u8(0), // Flags
    u16be(0x0017), // Endpoint Behavior
    u8(0), // RESERVED2
    concatBytes(
      u8(1),
      u16be(6),
      u8(32), // Block Length
      u8(16), // Node Length
      u8(8), // Function Length
      u8(0), // Argument Length
      u8(16), // Transposition Length
      u8(0), // Transposition Offset
    ),
  );
  return concatBytes(u8(1), u16be(value.length), value);
}

/** RFC 9252 SRv6 L3 (5) or L2 (6) Service TLV with leading RESERVED octet. */
function buildSrv6ServiceTlv(tlvType: 5 | 6): Uint8Array {
  const subTlv = buildSrv6SidInfoSubTlv();
  const value = concatBytes(u8(0), subTlv); // RESERVED + Service Sub-TLVs
  return concatBytes(u8(tlvType), u16be(value.length), value);
}

function buildEvpnType5(ipv6: boolean): Uint8Array {
  if (ipv6) {
    const prefix = hexToBytes('20010db8000100000000000000000000');
    const body = concatBytes(RD_100_1, new Uint8Array(10), u32be(0), u8(64), prefix, prefix, mplsLabel(3));
    return evpnEntry(5, body);
  }
  const prefix = hexToBytes('c0a86400');
  const body = concatBytes(RD_100_1, new Uint8Array(10), u32be(0), u8(24), prefix, prefix, mplsLabel(3));
  return evpnEntry(5, body);
}

function buildEvpnType1(tag = 200): Uint8Array {
  const body = concatBytes(RD_100_1, new Uint8Array(10), u32be(tag), mplsLabel(3));
  return evpnEntry(1, body);
}

function buildEvpnType2(): Uint8Array {
  const body = concatBytes(
    RD_100_1,
    new Uint8Array(10),
    u32be(0),
    u8(48),
    hexToBytes('001122334455'),
    u8(0),
    mplsLabel(3),
  );
  return evpnEntry(2, body);
}

function buildEvpnType3(): Uint8Array {
  const body = concatBytes(RD_100_1, u32be(0), u8(32), hexToBytes('0a000001'));
  return evpnEntry(3, body);
}

function lenPrefixedIpv4(hexStr: string): Uint8Array {
  return concatBytes(u8(32), hexToBytes(hexStr));
}

function buildMcastVpnType5(): Uint8Array {
  const rd = hexToBytes('0000000200000001');
  const body = concatBytes(rd, lenPrefixedIpv4('28000564'), lenPrefixedIpv4('e1000001'));
  return concatBytes(u8(5), u8(body.length), body);
}

function buildMcastVpnType67(routeType: 6 | 7): Uint8Array {
  const rd = hexToBytes('0000000200000001');
  const body = concatBytes(rd, u32be(100), lenPrefixedIpv4('28000564'), lenPrefixedIpv4('e1000001'));
  return concatBytes(u8(routeType), u8(body.length), body);
}

function buildVpnv4Nlri(): Uint8Array {
  // Length=112 bits = 24 (label) + 64 (RD) + 24 (10.1.1.0/24) = 14 bytes.
  return concatBytes(u8(112), mplsLabel(3), RD_100_1, hexToBytes('0a0101'));
}

// ---------------------------------------------------------------------------
// 1. BGP over SRv6 scenarios and SRv6 Service TLVs
// ---------------------------------------------------------------------------

describe('BGP over SRv6 (message_2..9)', () => {
  it('message_5: legacy TLV 4 + SAFI 128 VPNv4 15-byte NLRI (Length=112, 10.1.1.0/24)', () => {
    const nextHop = concatBytes(new Uint8Array(8), IPV6_NH);
    const attrs = concatBytes(
      bgpAttr(0x40, 1, u8(2)),
      bgpAttr(0xd0, 40, buildLegacySrv6Tlv4()),
      bgpAttr(0x90, 14, mpReach(1, 128, nextHop, buildVpnv4Nlri())),
    );
    const decoded = decodeBgp(bgpUpdate(EMPTY, attrs), 'bgp-message-5');
    const layer = decoded.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_segment_routing_ipv6_message_5');

    const sid = findField(decoded, (f) => f.name === 'SRv6 SID');
    expect(sid?.value).toBe(SRV6_SID);
    expect(findField(decoded, (f) => f.name === 'Endpoint Behavior')?.value).toBe(0x0017);
    expect(findField(decoded, (f) => f.name === 'Advertised Labeled Prefix' && (f.displayValue ?? '').includes('10.1.1.0/24'))).toBeDefined();
    expect(findField(decoded, (f) => (f.displayValue ?? '').includes('RD: 100:1'))).toBeDefined();
    expect(findField(decoded, (f) => f.name === 'MPLS Label 1' && f.value === 3)).toBeDefined();

    const nlri = findField(decoded, (f) => f.name === 'NLRI');
    expect(nlri).toBeDefined();
    expect(nlri!.offset).toBeGreaterThan(0);
    expect(nlri!.length).toBe(15);
    const nh = findField(decoded, (f) => f.name === 'Network Address of Next Hop');
    expect(nh?.displayValue).toContain('RD 0000000000000000');
    expect(nh?.displayValue).toContain('2001:db8::1');

    // A 20-octet legacy value (leading Reserved octet) is accepted defensively.
    const attrsReserved = concatBytes(
      bgpAttr(0xd0, 40, buildLegacySrv6Tlv4(true)),
      bgpAttr(0x90, 14, mpReach(1, 128, nextHop, buildVpnv4Nlri())),
    );
    const decodedReserved = decodeBgp(bgpUpdate(EMPTY, attrsReserved), 'bgp-message-5-reserved');
    expect(decodedReserved.layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_5');
    expect(findField(decodedReserved, (f) => f.name === 'SRv6 SID')?.value).toBe(SRV6_SID);
  });

  it('message_3/message_4: TLV 5 skips RESERVED, parses SID Information + Structure, EVPN Type 5 IPv4/IPv6', () => {
    const attrsV4 = concatBytes(
      bgpAttr(0xc0, 40, buildSrv6ServiceTlv(5)),
      bgpAttr(0x90, 14, mpReach(25, 70, IPV6_NH, buildEvpnType5(false))),
    );
    const decodedV4 = decodeBgp(bgpUpdate(EMPTY, attrsV4), 'bgp-message-3');
    const layerV4 = decodedV4.layers[0]!;
    expect(layerV4.docKey).toBe('cd_feature_segment_routing_ipv6_message_3');

    const all = allFields(decodedV4);
    expect(all.some((f) => f.name === 'TLV 5' && (f.displayValue ?? '').includes('SRv6 L3 Service'))).toBe(true);
    expect(all.some((f) => f.name === 'RESERVED')).toBe(true);
    expect(all.some((f) => f.name === 'RESERVED1')).toBe(true);
    expect(all.some((f) => f.name === 'SRv6 SID' && f.value === SRV6_SID)).toBe(true);
    expect(all.some((f) => f.name === 'Flags')).toBe(true);
    expect(all.some((f) => f.name === 'Endpoint Behavior' && f.value === 0x0017)).toBe(true);
    expect(all.some((f) => f.name === 'RESERVED2')).toBe(true);
    expect(all.some((f) => f.name === 'SRv6 SID Structure' && (f.displayValue ?? '').includes('Block: 32, Node: 16, Function: 8, Argument: 0, Transposition: 16/0'))).toBe(true);
    expect(all.some((f) => f.name === 'Block Length (BL)' && f.value === 32)).toBe(true);
    expect(all.some((f) => f.name === 'Transposition Offset' && f.value === 0)).toBe(true);

    const attrsV6 = concatBytes(
      bgpAttr(0xc0, 40, buildSrv6ServiceTlv(5)),
      bgpAttr(0x90, 14, mpReach(25, 70, IPV6_NH, buildEvpnType5(true))),
    );
    const decodedV6 = decodeBgp(bgpUpdate(EMPTY, attrsV6), 'bgp-message-4');
    expect(decodedV6.layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_4');
  });

  it('maps IPv4/IPv6 unicast and EVPN VPWS/VPLS SRv6 scenarios (message_6..9) and fallback message_2', () => {
    const tlv5 = buildSrv6ServiceTlv(5);
    const tlv6 = buildSrv6ServiceTlv(6);

    const nlri4 = concatBytes(u8(32), hexToBytes('16161616'));
    const ipv4Update = bgpUpdate(EMPTY, concatBytes(
      bgpAttr(0xc0, 40, tlv5),
      bgpAttr(0x90, 14, mpReach(1, 1, IPV6_NH, nlri4)),
    ));
    expect(decodeBgp(ipv4Update, 'bgp-message-6').layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_6');

    // IPv4 unicast NLRI in the UPDATE body (without MP_REACH) also maps to message_6.
    const bodyIpv4 = bgpUpdate(EMPTY, bgpAttr(0xc0, 40, tlv5), concatBytes(u8(32), hexToBytes('0a000008')));
    expect(decodeBgp(bodyIpv4, 'bgp-message-6-body').layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_6');

    const nlri6 = concatBytes(u8(64), hexToBytes('20010db800200000'));
    const ipv6Update = bgpUpdate(EMPTY, concatBytes(
      bgpAttr(0xc0, 40, tlv5),
      bgpAttr(0x90, 14, mpReach(2, 1, IPV6_NH, nlri6)),
    ));
    expect(decodeBgp(ipv6Update, 'bgp-message-7').layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_7');

    const evpn1Update = bgpUpdate(EMPTY, concatBytes(
      bgpAttr(0xc0, 40, tlv6),
      bgpAttr(0x90, 14, mpReach(25, 70, IPV6_NH, buildEvpnType1())),
    ));
    expect(decodeBgp(evpn1Update, 'bgp-message-8').layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_8');

    const evpn2Update = bgpUpdate(EMPTY, concatBytes(
      bgpAttr(0xc0, 40, tlv6),
      bgpAttr(0x90, 14, mpReach(25, 70, IPV6_NH, buildEvpnType2())),
    ));
    expect(decodeBgp(evpn2Update, 'bgp-message-9-type2').layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_9');

    const evpn3Update = bgpUpdate(EMPTY, concatBytes(
      bgpAttr(0xc0, 40, tlv6),
      bgpAttr(0x90, 14, mpReach(25, 70, IPV6_NH, buildEvpnType3())),
    ));
    expect(decodeBgp(evpn3Update, 'bgp-message-9-type3').layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_9');

    // EVPN Type 1 with an L3 Service TLV (not L2 TLV 6) falls back to message_2.
    const fallbackUpdate = bgpUpdate(EMPTY, concatBytes(
      bgpAttr(0xc0, 40, tlv5),
      bgpAttr(0x90, 14, mpReach(25, 70, IPV6_NH, buildEvpnType1())),
    ));
    expect(decodeBgp(fallbackUpdate, 'bgp-message-2-fallback').layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_2');
  });

  it('non-SRv6 EVPN UPDATE keeps the EVPN route doc with AGGREGATOR or OPEN+UPDATE streams', () => {
    const attrs = concatBytes(
      bgpAttr(0x40, 1, u8(0)),
      bgpAttr(0xc0, 7, concatBytes(u16be(65001), hexToBytes('0a000009'))),
      bgpAttr(0x90, 14, mpReach(25, 70, hexToBytes('0a000001'), buildEvpnType1())),
    );
    const updateOnly = decodeBgp(bgpUpdate(EMPTY, attrs), 'bgp-evpn-aggregator');
    expect(updateOnly.layers[0]?.docKey).toBe('cd_feature_evpn_message_Route1');

    const openBody = concatBytes(u8(4), u16be(65001), u16be(180), hexToBytes('0a000001'), u8(0));
    const stream = concatBytes(bgpMessage(1, openBody), bgpUpdate(EMPTY, attrs));
    const multi = decodeBgp(stream, 'bgp-open-update-evpn');
    expect(multi.layers[0]?.docKey).toBe('cd_feature_evpn_message_Route1');

    const attrsType2 = concatBytes(
      bgpAttr(0x40, 1, u8(0)),
      bgpAttr(0xc0, 7, concatBytes(u16be(65001), hexToBytes('0a000009'))),
      bgpAttr(0x90, 14, mpReach(25, 70, hexToBytes('0a000001'), buildEvpnType2())),
    );
    expect(decodeBgp(bgpUpdate(EMPTY, attrsType2), 'bgp-evpn-type2-aggregator').layers[0]?.docKey).toBe('cd_feature_evpn_message_Route2');
  });
});

// ---------------------------------------------------------------------------
// 2. SAFI 4 / 128 labeled NLRI and MP_REACH next-hop lengths
// ---------------------------------------------------------------------------

describe('MP labeled NLRI and next hop', () => {
  it('parses multi-label SAFI 4 NLRIs with non-octet prefix bits', () => {
    // Two labels (48 bits) + 22-bit prefix (10.1.0.0/22) = 70 bits, 9 body bytes.
    const nlri = concatBytes(u8(70), mplsLabel(100, false), mplsLabel(200, true), hexToBytes('0a0100'));
    const attrs = bgpAttr(0x90, 14, mpReach(1, 4, hexToBytes('0a000001'), nlri));
    const decoded = decodeBgp(bgpUpdate(EMPTY, attrs), 'bgp-safi4-multilabel');
    expect(findField(decoded, (f) => f.name === 'MPLS Label 1' && f.value === 100)).toBeDefined();
    expect(findField(decoded, (f) => f.name === 'MPLS Label 2' && f.value === 200)).toBeDefined();
    expect(findField(decoded, (f) => f.name === 'Prefix' && f.value === '10.1.0.0/22')).toBeDefined();
    const nlriField = findField(decoded, (f) => f.name === 'NLRI');
    expect(nlriField?.length).toBe(10); // length octet + 3 + 3 + 3 prefix bytes
    expect(nlriField?.offset).toBeGreaterThan(0);
  });

  it('parses MP_UNREACH SAFI 128 withdraw NLRI with label 0x800000 and container offsets', () => {
    const withdrawNlri = concatBytes(u8(112), u24be(0x800000), RD_100_1, hexToBytes('0a0101'));
    const attrs = bgpAttr(0x90, 15, mpUnreach(1, 128, withdrawNlri));
    const decoded = decodeBgp(bgpUpdate(EMPTY, attrs), 'bgp-safi128-withdraw');
    const entry = findField(decoded, (f) => f.name === 'Withdrawn Labeled Prefix');
    expect(entry?.displayValue).toContain('10.1.1.0/24');
    expect(entry?.displayValue).toContain('RD: 100:1');
    expect(findField(decoded, (f) => f.name === 'MPLS Label 1' && f.value === 0x80000)).toBeDefined();

    const container = findField(decoded, (f) => f.name === 'Withdrawn Routes');
    expect(container).toBeDefined();
    expect(container!.offset).toBeGreaterThan(0);
    expect(container!.length).toBe(15);
  });

  it('formats MP_REACH next hops of 12, 24 (SAFI 128), 32 and 40 (SAFI 128) bytes', () => {
    const v4Nh = concatBytes(new Uint8Array(8), hexToBytes('0a000001'));
    const update12 = decodeBgp(
      bgpUpdate(EMPTY, bgpAttr(0x90, 14, mpReach(1, 128, v4Nh, buildVpnv4Nlri()))),
      'bgp-nh-12',
    );
    const nh12 = findField(update12, (f) => f.name === 'Network Address of Next Hop');
    expect(nh12?.displayValue).toContain('RD 0000000000000000');
    expect(nh12?.displayValue).toContain('10.0.0.1');

    const v6Nh = concatBytes(new Uint8Array(8), IPV6_NH);
    const update24 = decodeBgp(
      bgpUpdate(EMPTY, bgpAttr(0x90, 14, mpReach(1, 128, v6Nh, buildVpnv4Nlri()))),
      'bgp-nh-24',
    );
    const nh24 = findField(update24, (f) => f.name === 'Network Address of Next Hop');
    expect(nh24?.displayValue).toContain('RD 0000000000000000');
    expect(nh24?.displayValue).toContain('2001:db8::1');

    const update32 = decodeBgp(
      bgpUpdate(EMPTY, bgpAttr(0x90, 14, mpReach(2, 1, concatBytes(IPV6_NH, IPV6_LLA), concatBytes(u8(64), hexToBytes('20010db800200000'))))),
      'bgp-nh-32',
    );
    const nh32 = findField(update32, (f) => f.name === 'Network Address of Next Hop');
    expect(nh32?.displayValue).toContain('(Global)');
    expect(nh32?.displayValue).toContain('(Link-Local)');

    const vpnv6Nlri = concatBytes(u8(152), mplsLabel(3), RD_100_1, hexToBytes('20010db800010000'));
    const update40 = decodeBgp(
      bgpUpdate(EMPTY, bgpAttr(0x90, 14, mpReach(2, 128, concatBytes(new Uint8Array(8), IPV6_NH, IPV6_LLA), vpnv6Nlri))),
      'bgp-nh-40',
    );
    const nh40 = findField(update40, (f) => f.name === 'Network Address of Next Hop');
    expect(nh40?.displayValue).toContain('RD 0000000000000000');
    expect(nh40?.displayValue).toContain('(Global)');
    expect(nh40?.displayValue).toContain('(Link-Local)');
  });
});

// ---------------------------------------------------------------------------
// 3. NG MVPN and EVPN route layouts
// ---------------------------------------------------------------------------

describe('NG MVPN and EVPN route layouts', () => {
  it('decodes NG MVPN route types 5/6/7 with RFC 6514 fields', () => {
    const nlri = concatBytes(buildMcastVpnType5(), buildMcastVpnType67(6), buildMcastVpnType67(7));
    const attrs = bgpAttr(0x90, 14, mpReach(1, 5, hexToBytes('0a000001'), nlri));
    const decoded = decodeBgp(bgpUpdate(EMPTY, attrs), 'bgp-ngmvpn-567');
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_ngmvpn_message');

    const entries = allFields(decoded).filter((f) => f.name.startsWith('NG MVPN NLRI'));
    expect(entries.length).toBe(3);
    expect(entries.map((e) => e.displayValue)).toEqual([
      'Source Active A-D Route (Type 5)',
      'Shared Tree Join Route (Type 6)',
      'Source Tree Join Route (Type 7)',
    ]);

    const type5Children = entries[0]!.children!;
    expect(type5Children.find((f) => f.name === 'Multicast Source')?.value).toBe('40.0.5.100');
    expect(type5Children.find((f) => f.name === 'Multicast Group')?.value).toBe('225.0.0.1');
    expect(type5Children.find((f) => f.name === 'Originating Router IP')).toBeUndefined();

    for (const entry of entries.slice(1)) {
      const children = entry.children!;
      expect(children.find((f) => f.name === 'Source AS')?.value).toBe(100);
      expect(children.find((f) => f.name === 'Multicast Source')?.value).toBe('40.0.5.100');
      expect(children.find((f) => f.name === 'Multicast Group')?.value).toBe('225.0.0.1');
      expect(children.find((f) => f.name === 'Originating Router IP')).toBeUndefined();
    }
  });

  it('decodes EVPN route types 6/7/8 per RFC 9251 fixed headers and tails', () => {
    const rd = hexToBytes('0000000100000001');
    const esi = hexToBytes('00010203040506070809');
    const src = lenPrefixedIpv4('c0000201');
    const grp = lenPrefixedIpv4('ef010101');
    const origin = lenPrefixedIpv4('0a000001');

    const type6Body = concatBytes(rd, u32be(10), src, grp, origin, u8(0x0f));
    const type7Body = concatBytes(rd, esi, u32be(10), src, grp, origin, u8(0x07));
    const type8Body = concatBytes(rd, esi, u32be(10), src, grp, origin, u32be(0), u8(50), u8(0x07));
    const stream = concatBytes(evpnEntry(6, type6Body), evpnEntry(7, type7Body), evpnEntry(8, type8Body));

    const decoded = decodeAs(stream, 'evpn', 'evpn-678');
    expect(decoded.layers[0]?.protocol).toBe('EVPN');
    const entries = decoded.layers[0]!.fields;
    expect(entries.length).toBe(3);

    const type6Children = entries[0]!.children!.map((f) => f.name);
    expect(type6Children).toEqual([
      'Route Type',
      'Route Length',
      'Route Distinguisher (RD)',
      'Ethernet Tag ID',
      'Multicast Source',
      'Multicast Group',
      'Originating Router IP',
      'Flags',
    ]);

    const type7Children = entries[1]!.children!.map((f) => f.name);
    expect(type7Children).toEqual([
      'Route Type',
      'Route Length',
      'Route Distinguisher (RD)',
      'Ethernet Segment Identifier (ESI)',
      'Ethernet Tag ID',
      'Multicast Source',
      'Multicast Group',
      'Originating Router IP',
      'Flags',
    ]);

    const type8Children = entries[2]!.children!.map((f) => f.name);
    expect(type8Children).toEqual([
      'Route Type',
      'Route Length',
      'Route Distinguisher (RD)',
      'Ethernet Segment Identifier (ESI)',
      'Ethernet Tag ID',
      'Multicast Source',
      'Multicast Group',
      'Originating Router IP',
      'Reserved',
      'Max Response Time',
      'Flags',
    ]);
    expect(entries[2]!.children!.find((f) => f.name === 'Max Response Time')?.value).toBe(50);
    expect(entries[2]!.children!.find((f) => f.name === 'Flags')?.value).toBe(0x07);
  });
});

// ---------------------------------------------------------------------------
// 4. Extended communities, PMSI, Prefix-SID TLV 1/3, capabilities, notifications
// ---------------------------------------------------------------------------

describe('BGP attributes and capabilities', () => {
  it('decodes ESI Label value[3..5], Encapsulation last-2-byte tunnel type and EVPN L2 Attributes', () => {
    const esiLabel = concatBytes(hexToBytes('0601'), u8(0x03), u8(0x11), u8(0x22), u24be(0x000031));
    const encap = concatBytes(hexToBytes('030c'), u8(0x11), u8(0x22), u8(0x33), u8(0x44), u16be(5));
    const l2Attrs = concatBytes(hexToBytes('0604'), u16be(0x0002), u16be(1500), u16be(0xaabb));
    const attrs = bgpAttr(0xc0, 16, concatBytes(esiLabel, encap, l2Attrs));
    const decoded = decodeBgp(bgpUpdate(EMPTY, attrs), 'bgp-ext-communities');

    const esiField = findField(decoded, (f) => f.name === 'ESI Label');
    expect(esiField?.displayValue).toContain('ESI Label: 3');
    expect(esiField?.displayValue).toContain('Reserved: 0x1122');

    const encapField = findField(decoded, (f) => f.name === 'Encapsulation');
    expect(encapField?.displayValue).toContain('L2TPv3');

    const l2Field = findField(decoded, (f) => f.name === 'EVPN Layer 2 Attributes');
    expect(l2Field?.displayValue).toContain('Control Flags: 0x0002 (P)');
    expect(l2Field?.displayValue).toContain('L2 MTU: 1500');
    expect(l2Field?.displayValue).toContain('Reserved: 0xaabb');
  });

  it('decodes PMSI L-bit (flags & 0x01), extended tunnel types and common tunnel IDs', () => {
    const rsvp = concatBytes(
      u8(0x01), u8(1), u24be(0),
      hexToBytes('0a0a0a01'), u16be(0), u16be(33282), u32be(0),
    );
    const mldp = concatBytes(u8(0x00), u8(2), u24be(0), u8(1), u8(1), hexToBytes('0a0a0a02'), u16be(0));
    const ingress = concatBytes(u8(0x80), u8(6), u24be(0), hexToBytes('0a0a0a03'));
    const attrs = concatBytes(
      bgpAttr(0xc0, 22, rsvp),
      bgpAttr(0xc0, 22, mldp),
      bgpAttr(0xc0, 22, ingress),
    );
    const decoded = decodeBgp(bgpUpdate(EMPTY, attrs), 'bgp-pmsi');
    const flags = allFields(decoded).filter((f) => f.name === 'PMSI Flags');
    expect(flags.length).toBe(3);
    expect(flags[0]?.displayValue).toContain('Leaf Info required: 1');
    expect(flags[1]?.displayValue).toContain('Leaf Info required: 0');
    expect(flags[2]?.displayValue).toContain('Leaf Info required: 0');

    expect(findField(decoded, (f) => f.name === 'Extended Tunnel ID' && f.value === '10.10.10.1')).toBeDefined();
    expect(findField(decoded, (f) => f.name === 'Tunnel ID' && f.value === 33282)).toBeDefined();
    expect(findField(decoded, (f) => f.name === 'Root Node Address' && f.value === '10.10.10.2')).toBeDefined();
    expect(findField(decoded, (f) => f.name === 'Tunnel Endpoint IP' && f.value === '10.10.10.3')).toBeDefined();

    const expected: [number, string][] = [
      [8, 'Transport Tunnel'],
      [10, 'Assisted Replication'],
      [11, 'BIER'],
      [12, 'SR P2MP'],
      [13, 'SR P2MP'],
    ];
    for (const [type, name] of expected) {
      const single = decodeBgp(
        bgpUpdate(EMPTY, bgpAttr(0xc0, 22, concatBytes(u8(0), u8(type), u24be(0)))),
        'bgp-pmsi-type-' + type,
      );
      expect(findField(single, (f) => f.name === 'Path Attribute - PMSI_TUNNEL')?.displayValue).toContain(name);
    }
  });

  it('decodes Prefix-SID TLV 1 (Reserved+Flags+Label Index) and TLV 3 (Flags + 6B SRGB descriptors)', () => {
    const tlv1 = concatBytes(u8(1), u16be(7), u8(0), u16be(0x0001), u32be(1234));
    const tlv3 = concatBytes(
      u8(3), u16be(14), u16be(0x0000),
      hexToBytes('000001'), hexToBytes('000010'),
      hexToBytes('000100'), hexToBytes('000020'),
    );
    const decoded = decodeBgp(bgpUpdate(EMPTY, bgpAttr(0xc0, 40, concatBytes(tlv1, tlv3))), 'bgp-prefix-sid-1-3');
    expect(findField(decoded, (f) => f.name === 'Label Index' && f.value === 1234)).toBeDefined();
    expect(findField(decoded, (f) => f.name === 'Flags' && f.value === 1)).toBeDefined();
    const descriptors = allFields(decoded).filter((f) => f.name === 'SRGB Descriptor');
    expect(descriptors.length).toBe(2);
    expect(descriptors[0]?.length).toBe(6);
    expect(descriptors[0]?.displayValue).toContain('Base: 1, Range: 16');
    expect(descriptors[1]?.displayValue).toContain('Base: 256, Range: 32');
  });

  it('decodes Capability 5, Type 6 CAPABILITY flags/3-byte header, NOTIFICATION subcodes and AS4_PATH', () => {
    const cap5Value = concatBytes(u16be(1), u16be(1), u16be(2));
    const cap5 = concatBytes(u8(5), u8(cap5Value.length), cap5Value);
    const optParam = concatBytes(u8(2), u8(cap5.length), cap5);
    const openBody = concatBytes(u8(4), u16be(65001), u16be(180), hexToBytes('0a000001'), u8(optParam.length), optParam);
    const openDecoded = decodeBgp(bgpMessage(1, openBody), 'bgp-open-cap5');
    const extNh = findField(openDecoded, (f) => f.name === 'Extended Next Hop Encoding (5)');
    expect(extNh).toBeDefined();
    expect(extNh?.displayValue).toContain('IPv4 (1)');
    expect(extNh?.displayValue).toContain('IPv6 (2)');

    const capBody = concatBytes(u8(0x40), u32be(1), u8(5), u16be(cap5Value.length), cap5Value);
    const capDecoded = decodeBgp(bgpMessage(6, capBody), 'bgp-capability-type6');
    const flagsField = findField(capDecoded, (f) => f.name === 'Flags');
    expect(flagsField?.displayValue).toContain('Ack Request:1');
    expect(flagsField?.children?.some((c) => c.name === 'Init/Ack' && c.value === 0)).toBe(true);
    expect(flagsField?.children?.some((c) => c.name === 'Action' && c.value === 0)).toBe(true);
    const capField = findField(capDecoded, (f) => f.name === 'Extended Next Hop Encoding (5)');
    expect(capField?.offset).toBe(24); // 19-byte BGP header + 1B flags + 4B sequence
    expect(capField?.length).toBe(9); // 3B capability header (Code 1B + Length 2B) + 6B value

    const notifications: [number, number, string][] = [
      [5, 1, 'OpenSent'],
      [5, 2, 'OpenConfirm'],
      [5, 3, 'Established'],
      [6, 9, 'BFD Down'],
    ];
    for (const [code, subcode, text] of notifications) {
      const decoded = decodeBgp(bgpMessage(3, concatBytes(u8(code), u8(subcode))), 'bgp-notify-' + code + '-' + subcode);
      expect(findField(decoded, (f) => f.name === 'Error Subcode')?.displayValue).toContain(text);
    }

    // AS4_PATH uses fixed 4-byte ASNs even when the declared segment count is truncated.
    const truncatedAs4 = concatBytes(u8(2), u8(2), u32be(70000));
    const as4Decoded = decodeBgp(bgpUpdate(EMPTY, bgpAttr(0xc0, 17, truncatedAs4)), 'bgp-as4-path');
    const segment = findField(as4Decoded, (f) => f.name === 'AS_SEQUENCE');
    expect(segment?.displayValue).toContain('70000');
    expect(segment?.displayValue).not.toContain('4464');
  });
});

// ---------------------------------------------------------------------------
// 4b. Re-audit BGP Leaf A-D route key and Huawei extended OPEN
// ---------------------------------------------------------------------------

describe('re-audit BGP Leaf A-D Route Key and Huawei extended OPEN', () => {
  it('splits Leaf A-D Route Key from the fixed trailing Originating Router IP and decodes S-PMSI/I-PMSI children', () => {
    const rd = hexToBytes('0000000200000001');
    const spmsiKey = concatBytes(rd, lenPrefixedIpv4('28000564'), lenPrefixedIpv4('e1000001'));
    const ipmsiKey = concatBytes(rd, hexToBytes('0a000001'));
    const leafFromSpmSi = concatBytes(u8(4), u8(spmsiKey.length + 4), spmsiKey, hexToBytes('0a000006'));
    const leafFromIpmSi = concatBytes(u8(4), u8(ipmsiKey.length + 4), ipmsiKey, hexToBytes('0a000007'));
    const attrs = bgpAttr(0x90, 14, mpReach(1, 5, hexToBytes('0a000001'), concatBytes(leafFromSpmSi, leafFromIpmSi)));
    const decoded = decodeBgp(bgpUpdate(EMPTY, attrs), 'bgp-leaf-ad-routes');
    const entries = allFields(decoded).filter((field) => field.name.startsWith('NG MVPN NLRI'));
    expect(entries.length).toBe(2);
    const first = entries[0]!;
    expect(first.children?.find((child) => child.name === 'Originating Router IP')?.value).toBe('10.0.0.6');
    const spmsiKeyField = first.children?.find((child) => child.name === 'Route Key (S-PMSI A-D NLRI)');
    expect(spmsiKeyField?.value).toBe(bytesToHex(spmsiKey));
    expect(spmsiKeyField?.children?.find((child) => child.name === 'Multicast Source')?.value).toBe('40.0.5.100');
    expect(spmsiKeyField?.children?.find((child) => child.name === 'Multicast Group')?.value).toBe('225.0.0.1');
    const second = entries[1]!;
    expect(second.children?.find((child) => child.name === 'Originating Router IP')?.value).toBe('10.0.0.7');
    const ipmsiKeyField = second.children?.find((child) => child.name === 'Route Key (S-PMSI A-D NLRI)');
    expect(ipmsiKeyField?.children?.find((child) => child.name === 'Originating Router')?.value).toBe('10.0.0.1');
  });

  it('decodes Huawei extended OPEN capability lengths as 2 bytes while keeping standard extended OPEN compat', () => {
    const cap65 = concatBytes(u8(65), u16be(4), u32be(65536));
    const param = concatBytes(u8(2), u16be(cap65.length), cap65);
    const optArea = concatBytes(u8(0xff), u16be(param.length), param);
    const openBody = concatBytes(
      u8(4), u16be(65001), u16be(180), hexToBytes('0a000001'), u8(0xff), optArea,
    );
    const decoded = decodeBgp(bgpMessage(1, openBody), 'bgp-huawei-ext-open');
    const layer = decoded.layers[0]!;
    expect(layer.summary).toContain('Extended Parameters');
    const paramField = allFields(decoded).find((field) => field.name === 'Optional Parameter');
    expect(paramField?.length).toBe(1 + 2 + cap65.length);
    const capability = allFields(decoded).find((field) => field.name === 'Support for 4-Octet AS Number (65)');
    expect(capability?.displayValue).toContain('AS 65536');
    expect(capability).toMatchObject({ offset: 35, length: 3 + 4 });
  });
});

// ---------------------------------------------------------------------------
// 5. SRH TLV boundary + truncation fuzz
// ---------------------------------------------------------------------------

describe('SRH TLV boundary and truncation fuzz', () => {
  it('parses a trailing single-byte Pad1 and all preceding TLVs', () => {
    const header = concatBytes(
      u8(59), // Next Header: No Next Header
      u8(3), // Hdr Ext Len: 32 bytes total
      u8(4), // Routing Type: SRH
      u8(0), // Segments Left
      u8(0), // Last Entry
      u8(0), // Flags
      u16be(0), // Tag
    );
    const segment = hexToBytes('20010db8000000000000000000000001');
    // 8 header + 16 segment + PadN (2B: 04 00) + 6 x Pad1 (1B) = 32 bytes.
    const tlvArea = concatBytes(u8(4), u8(0), new Uint8Array(6));
    const srh = concatBytes(header, segment, tlvArea);
    expect(srh.length).toBe(32);

    const decoded = decodeAs(srh, 'srv6', 'srh-trailing-pad1');
    expect(decoded.layers[0]?.protocol).toBe('SRv6');
    const fields = decoded.layers[0]!.fields;
    expect(fields.filter((f) => f.name === 'SRH TLV: PadN').length).toBe(1);
    const pad1 = fields.filter((f) => f.name === 'Pad1 TLV');
    expect(pad1.length).toBe(6);
    expect(pad1[pad1.length - 1]?.offset).toBe(31);
  });

  it('never throws or violates bounds on any truncated prefix', () => {
    const evpn678 = concatBytes(
      evpnEntry(6, concatBytes(RD_100_1, u32be(10), lenPrefixedIpv4('c0000201'), lenPrefixedIpv4('ef010101'), lenPrefixedIpv4('0a000001'), u8(0x0f))),
      evpnEntry(7, concatBytes(RD_100_1, new Uint8Array(10), u32be(10), lenPrefixedIpv4('c0000201'), lenPrefixedIpv4('ef010101'), lenPrefixedIpv4('0a000001'), u8(0x07))),
      evpnEntry(8, concatBytes(RD_100_1, new Uint8Array(10), u32be(10), lenPrefixedIpv4('c0000201'), lenPrefixedIpv4('ef010101'), lenPrefixedIpv4('0a000001'), u32be(0), u8(50), u8(0x07))),
    );
    const srv6Update = bgpUpdate(EMPTY, concatBytes(
      bgpAttr(0xc0, 40, buildSrv6ServiceTlv(5)),
      bgpAttr(0x90, 14, mpReach(25, 70, IPV6_NH, buildEvpnType5(false))),
    ));
    const vpnv4Update = bgpUpdate(EMPTY, concatBytes(
      bgpAttr(0xc0, 40, buildLegacySrv6Tlv4()),
      bgpAttr(0x90, 14, mpReach(1, 128, concatBytes(new Uint8Array(8), IPV6_NH), buildVpnv4Nlri())),
    ));
    const mvpnUpdate = bgpUpdate(EMPTY, bgpAttr(0x90, 14, mpReach(1, 5, hexToBytes('0a000001'), concatBytes(buildMcastVpnType5(), buildMcastVpnType67(6)))));
    const attrMixUpdate = bgpUpdate(EMPTY, concatBytes(
      bgpAttr(0xc0, 16, concatBytes(hexToBytes('0601'), u8(0x03), u8(0x11), u8(0x22), u24be(0x31), hexToBytes('030c'), new Uint8Array(4), u16be(5), hexToBytes('0604'), u16be(2), u16be(1500), u16be(0))),
      bgpAttr(0xc0, 22, concatBytes(u8(1), u8(1), u24be(0), hexToBytes('0a0a0a01'), u16be(0), u16be(33282), u32be(0))),
      bgpAttr(0xc0, 40, concatBytes(u8(1), u16be(7), u8(0), u16be(1), u32be(1234))),
      bgpAttr(0xc0, 17, concatBytes(u8(2), u8(2), u32be(70000))),
    ));
    const capMessage = bgpMessage(6, concatBytes(u8(0x40), u32be(1), u8(5), u16be(6), u16be(1), u16be(1), u16be(2)));
    const srh = concatBytes(
      u8(59), u8(3), u8(4), u8(0), u8(0), u8(0), u16be(0),
      hexToBytes('20010db8000000000000000000000001'),
      u8(4), u8(0), new Uint8Array(6),
    );

    const corpus: { name: string; bytes: Uint8Array; protocol: string }[] = [
      { name: 'srv6-update', bytes: srv6Update, protocol: 'bgp' },
      { name: 'vpnv4-update', bytes: vpnv4Update, protocol: 'bgp' },
      { name: 'mvpn-update', bytes: mvpnUpdate, protocol: 'bgp' },
      { name: 'attr-mix-update', bytes: attrMixUpdate, protocol: 'bgp' },
      { name: 'capability-type6', bytes: capMessage, protocol: 'bgp' },
      { name: 'evpn-678', bytes: evpn678, protocol: 'evpn' },
      { name: 'srh-pad1', bytes: srh, protocol: 'srv6' },
    ];

    for (const item of corpus) {
      for (let len = 1; len < item.bytes.length; len++) {
        const decoded = decodePacket(bytesToHex(item.bytes.subarray(0, len)), { startProtocol: item.protocol });
        assertBounds(decoded, item.name + '[0..' + len + ']');
      }
    }
  });
});
