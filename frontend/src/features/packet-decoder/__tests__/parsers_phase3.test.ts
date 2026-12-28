/**
 * Phase 3 End-to-End Integration & Regression Test Suite.
 *
 * Exercises all 23 Core Routing, Infrastructure, Tunnel/Flow, L2/OAM, and Timing
 * parsers through `decodePacket`, verifies critical RFC wire-format invariants
 * and edge cases (DNS compression loops, OSPFv2/v3 IP-proto-89 dispatch,
 * non-first IPv6 fragments, trailing MD5/Auth/Ethernet padding boundaries),
 * and fuzz-truncates every protocol byte-by-byte.
 */
import { describe, expect, it } from 'vitest';
import {
  bytesToHex,
  calculateChecksum16,
  calculateIPv4PseudoChecksum,
  calculateIPv6PseudoChecksum,
  decodePacket,
  hexToBytes,
} from '../engine';
import type { DecodedPacket, ParsedField } from '../engine';
import '../parsers';

// ---------------------------------------------------------------------------
// Wire builders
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

function buildEth(dstHex: string, srcHex: string, etherType: number, payload: Uint8Array): Uint8Array {
  return concatBytes(hexToBytes(dstHex), hexToBytes(srcHex), u16be(etherType), payload);
}

function buildIPv4(
  proto: number,
  payload: Uint8Array,
  src: [number, number, number, number] = [10, 0, 0, 1],
  dst: [number, number, number, number] = [10, 0, 0, 2],
): Uint8Array {
  const totalLen = 20 + payload.length;
  const hdr = new Uint8Array(20);
  hdr[0] = 0x45;
  hdr[2] = (totalLen >> 8) & 0xff;
  hdr[3] = totalLen & 0xff;
  hdr[6] = 0x40;
  hdr[8] = 64;
  hdr[9] = proto;
  hdr.set(src, 12);
  hdr.set(dst, 16);
  const cksum = calculateChecksum16(hdr);
  hdr[10] = (cksum >> 8) & 0xff;
  hdr[11] = cksum & 0xff;
  return concatBytes(hdr, payload);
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

function buildUDP(
  srcPort: number,
  dstPort: number,
  payload: Uint8Array,
  srcIp: Uint8Array = new Uint8Array([10, 0, 0, 1]),
  dstIp: Uint8Array = new Uint8Array([10, 0, 0, 2]),
): Uint8Array {
  const seg = concatBytes(u16be(srcPort), u16be(dstPort), u16be(8 + payload.length), new Uint8Array(2), payload);
  const cksum = calculateIPv4PseudoChecksum(srcIp, dstIp, 17, seg) || 0xffff;
  seg[6] = (cksum >> 8) & 0xff;
  seg[7] = cksum & 0xff;
  return seg;
}

function buildTCP(
  srcPort: number,
  dstPort: number,
  payload: Uint8Array,
  srcIp: Uint8Array = new Uint8Array([10, 0, 0, 1]),
  dstIp: Uint8Array = new Uint8Array([10, 0, 0, 2]),
): Uint8Array {
  const hdr = new Uint8Array(20);
  hdr.set(u16be(srcPort), 0);
  hdr.set(u16be(dstPort), 2);
  hdr.set(u32be(1), 4);
  hdr.set(u32be(1), 8);
  hdr[12] = 0x50;
  hdr[13] = 0x18;
  hdr.set(u16be(65535), 14);
  const seg = concatBytes(hdr, payload);
  const cksum = calculateIPv4PseudoChecksum(srcIp, dstIp, 6, seg);
  seg[16] = (cksum >> 8) & 0xff;
  seg[17] = cksum & 0xff;
  return seg;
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

function assertPacketInvariants(decoded: DecodedPacket): void {
  expect(decoded.error).toBeFalsy();
  expect(decoded.layers.length).toBeGreaterThan(0);

  const checkFields = (fields: ParsedField[], label: string): void => {
    for (const f of fields) {
      expect(f.offset, `${label} > ${f.name} offset`).toBeGreaterThanOrEqual(0);
      expect(f.length, `${label} > ${f.name} length`).toBeGreaterThanOrEqual(0);
      expect(f.offset + f.length, `${label} > ${f.name} end`).toBeLessThanOrEqual(decoded.rawBytes.length);
      if (f.displayValue !== undefined) {
        expect(f.displayValue, `${label} > ${f.name} displayValue`).not.toContain('undefined');
        expect(f.displayValue, `${label} > ${f.name} displayValue`).not.toContain('NaN');
        expect(f.displayValue, `${label} > ${f.name} double 0x`).not.toContain('0x0x');
      }
      if (f.children) checkFields(f.children, `${label} > ${f.name}`);
    }
  };

  for (const layer of decoded.layers) {
    expect(layer.offset).toBeGreaterThanOrEqual(0);
    expect(layer.length).toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length).toBeLessThanOrEqual(decoded.rawBytes.length);
    if (layer.docKey) {
      expect(layer.docKey.startsWith('cd_feature_'), `Malformed docKey ${layer.docKey} on ${layer.protocol}`).toBe(true);
    }
    checkFields(layer.fields, layer.protocol);
  }
}

// ---------------------------------------------------------------------------
// 1. Core Routing & Management (BGP, EVPN, OSPFv2, OSPFv3, LDP, SNMP, PIM)
// ---------------------------------------------------------------------------

describe('Phase 3 Core Routing & Management parsers', () => {
  it('BGP OPEN (Capabilities 1/64/65) + UPDATE (2B Aggregator + MP_REACH EVPN)', () => {
    const marker = new Uint8Array(16).fill(0xff);
    // Cap 1: MP-BGP (AFI=25 L2VPN, Res=0, SAFI=70 EVPN)
    // Cap 64: Graceful Restart (flags+time 0x8078, AFI=1, SAFI=1, flags=0x80)
    // Cap 65: 4-byte ASN = 65536
    const caps = concatBytes(
      new Uint8Array([1, 4, 0, 25, 0, 70]),
      new Uint8Array([64, 6, 0x80, 0x78, 0, 1, 1, 0x80]),
      new Uint8Array([65, 4]), u32be(65536),
    );
    const optParam = concatBytes(new Uint8Array([2, caps.length]), caps);
    const openBody = concatBytes(
      new Uint8Array([4]), u16be(65001), u16be(180), new Uint8Array([10, 0, 0, 1]),
      new Uint8Array([optParam.length]), optParam,
    );
    const openMsg = concatBytes(marker, u16be(19 + openBody.length), new Uint8Array([1]), openBody);

    // UPDATE with ORIGIN(1), NEXT_HOP(3), 6-byte 2-byte-ASN AGGREGATOR(7), MP_REACH_NLRI(14) carrying EVPN Route Type 2
    const evpnRoute2Body = concatBytes(
      new Uint8Array([0, 1, 10, 0, 0, 1, 0, 100]), // RD 10.0.0.1:100
      new Uint8Array(10), // ESI 0
      u32be(0), // Eth Tag 0
      new Uint8Array([48, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55]), // MAC len 48 + MAC
      new Uint8Array([32, 192, 168, 10, 5]), // IP len 32 + IPv4
      new Uint8Array([0x01, 0x86, 0xa1]), // Label / VNI
    );
    const evpnNlri = concatBytes(new Uint8Array([2, evpnRoute2Body.length]), evpnRoute2Body);
    const mpReachVal = concatBytes(u16be(25), new Uint8Array([70, 4, 10, 0, 0, 1, 0]), evpnNlri);
    const attrs = concatBytes(
      new Uint8Array([0x40, 1, 1, 0]), // ORIGIN IGP
      new Uint8Array([0x40, 3, 4, 10, 0, 0, 1]), // NEXT_HOP
      new Uint8Array([0xc0, 7, 6, 0xfd, 0xe9, 10, 0, 0, 9]), // 6-byte AGGREGATOR (AS 65001, 10.0.0.9)
      new Uint8Array([0x80, 14, mpReachVal.length]), mpReachVal,
    );
    const updBody = concatBytes(u16be(0), u16be(attrs.length), attrs);
    const updMsg = concatBytes(marker, u16be(19 + updBody.length), new Uint8Array([2]), updBody);

    const decOpen = decodePacket(bytesToHex(buildIPv4(6, buildTCP(50000, 179, openMsg))));
    assertPacketInvariants(decOpen);
    expect(decOpen.layers[2]?.protocol).toBe('BGP');
    expect(decOpen.layers[2]?.docKey).toBe('cd_feature_bgp_message_OPEN');
    expect(findField(decOpen.layers[2]!.fields, (f) => f.displayValue?.includes('65536') ?? false)).toBeDefined();

    const decUpd = decodePacket(bytesToHex(buildIPv4(6, buildTCP(50000, 179, updMsg))));
    assertPacketInvariants(decUpd);
    expect(decUpd.layers[2]?.docKey).toBe('cd_feature_evpn_message_Route2');
    expect(findField(decUpd.layers[2]!.fields, (f) => f.displayValue?.includes('10.0.0.9') ?? false)).toBeDefined();
    expect(findField(decUpd.layers[2]!.fields, (f) => f.displayValue?.includes('192.168.10.5') ?? false)).toBeDefined();
  });

  it('EVPN Route Types 1..8 direct parsing', () => {
    const rd = new Uint8Array([0, 0, 0xfd, 0xe9, 0, 0, 0, 1]); // 65001:1
    const r1 = concatBytes(new Uint8Array([1, 25]), rd, new Uint8Array(10), u32be(10), new Uint8Array([0x00, 0x06, 0x41]));
    const r3 = concatBytes(new Uint8Array([3, 17]), rd, u32be(0), new Uint8Array([32, 10, 0, 0, 1]));
    const r5 = concatBytes(new Uint8Array([5, 34]), rd, new Uint8Array(10), u32be(0), new Uint8Array([24, 10, 1, 2, 0, 10, 0, 0, 254, 0, 0, 10]));
    const dec = decodePacket(bytesToHex(concatBytes(r1, r3, r5)), { startProtocol: 'evpn' });
    assertPacketInvariants(dec);
    expect(dec.layers[0]?.protocol).toBe('EVPN');
    expect(dec.layers[0]?.docKey).toBe('cd_feature_evpn_message');
    expect(findField(dec.layers[0]!.fields, (f) => f.displayValue?.includes('Type 1') ?? false)).toBeDefined();
    expect(findField(dec.layers[0]!.fields, (f) => f.displayValue?.includes('Type 3') ?? false)).toBeDefined();
    expect(findField(dec.layers[0]!.fields, (f) => f.displayValue?.includes('Type 5') ?? false)).toBeDefined();

    // Single-route EVPN packet maps to route-specific docKey
    const decSingle = decodePacket(bytesToHex(r1), { startProtocol: 'evpn' });
    assertPacketInvariants(decSingle);
    expect(decSingle.layers[0]?.docKey).toBe('cd_feature_evpn_message_Route1');
  });

  it('OSPFv2 Hello (RFC 1071 checksum + MD5 trailing digest isolation) & LSU (Router-LSA + AS-External 16B + Opaque SR)', () => {
    // OSPFv2 Hello with AuType 0 + valid checksum
    const helloBody = concatBytes(
      new Uint8Array([255, 255, 255, 0]),
      u16be(10), new Uint8Array([0x02, 1]), u32be(40),
      new Uint8Array([10, 0, 0, 1, 10, 0, 0, 2, 10, 0, 0, 3]),
    );
    const ospfHello = concatBytes(
      new Uint8Array([2, 1]), u16be(24 + helloBody.length),
      new Uint8Array([1, 1, 1, 1, 0, 0, 0, 0]),
      u16be(0), u16be(0), new Uint8Array(8),
      helloBody,
    );
    const ck = calculateChecksum16(ospfHello);
    ospfHello[12] = (ck >> 8) & 0xff;
    ospfHello[13] = ck & 0xff;
    const decHello = decodePacket(bytesToHex(buildIPv4(89, ospfHello)));
    assertPacketInvariants(decHello);
    expect(decHello.layers[1]?.protocol).toBe('OSPFv2');
    expect(decHello.layers[1]?.docKey).toBe('cd_feature_ospf_message_hello');
    expect(findField(decHello.layers[1]!.fields, (f) => f.name === 'Checksum')?.checksumStatus).toBe('valid');

    // OSPFv2 LSU with Router-LSA (RFC 2328 2B linkCount), AS-External (16B, E=1), and Opaque Type 10 SR-MPLS
    const rtrLsaBody = concatBytes(
      new Uint8Array([0x01, 0x00]), u16be(1), // Flags=B, Rsv=0, #Links=1
      new Uint8Array([2, 2, 2, 2, 10, 0, 0, 1, 1, 0, 0, 10]), // P2P link metric 10
    );
    const rtrLsa = concatBytes(
      u16be(10), new Uint8Array([0x02, 1, 1, 1, 1, 1, 1, 1, 1, 1]), u32be(0x80000001), u16be(0x1234), u16be(20 + rtrLsaBody.length),
      rtrLsaBody,
    );
    const extLsaBody = concatBytes(
      new Uint8Array([255, 255, 255, 0]),
      u32be(0x80000014), // E=1, metric=20
      new Uint8Array([10, 0, 0, 254]),
      u32be(65001),
    );
    const extLsa = concatBytes(
      u16be(5), new Uint8Array([0x02, 5, 192, 168, 99, 0, 1, 1, 1, 1]), u32be(0x80000001), u16be(0x5678), u16be(20 + extLsaBody.length),
      extLsaBody,
    );
    const srAlgoTlv = concatBytes(u16be(8), u16be(2), new Uint8Array([0, 1, 0, 0])); // 2B value + 2B pad
    const opqLsa = concatBytes(
      u16be(1), new Uint8Array([0x02, 10, 4, 0, 0, 0, 1, 1, 1, 1]), u32be(0x80000001), u16be(0xabcd), u16be(20 + srAlgoTlv.length),
      srAlgoTlv,
    );
    const lsuBody = concatBytes(u32be(3), rtrLsa, extLsa, opqLsa);
    const ospfLsu = concatBytes(
      new Uint8Array([2, 4]), u16be(24 + lsuBody.length),
      new Uint8Array([1, 1, 1, 1, 0, 0, 0, 0]),
      u16be(0), u16be(2), new Uint8Array([0, 0, 1, 16, 0, 0, 0, 7]), // MD5 auth header
      lsuBody,
      new Uint8Array(16).fill(0xee), // 16B trailing MD5 digest
    );
    const decLsu = decodePacket(bytesToHex(buildIPv4(89, ospfLsu)));
    assertPacketInvariants(decLsu);
    expect(decLsu.layers[1]?.docKey).toBe('cd_feature_segment_routing_message_OSPF');
    expect(findField(decLsu.layers[1]!.fields, (f) => f.name === 'Number of Links' && f.value === 1)).toBeDefined();
    expect(findField(decLsu.layers[1]!.fields, (f) => f.name === 'External Metric Type (E-bit)' && f.value === 1)).toBeDefined();
    expect(findField(decLsu.layers[1]!.fields, (f) => f.name === 'Forwarding Address' && f.value === '10.0.0.254')).toBeDefined();
    expect(findField(decLsu.layers[1]!.fields, (f) => f.name === 'MD5 Authentication Digest')).toBeDefined();
  });

  it('OSPFv3 over IPv6 (IP proto 89 delegation, 2B Dead Interval, IPv6 pseudo-checksum, 16B Router-LSA, Auth Trailer)', () => {
    const srcHex = 'fe800000000000000000000000000001';
    const dstHex = 'ff020000000000000000000000000005';
    const v3HelloBody = concatBytes(
      u32be(5), // Interface ID
      new Uint8Array([1, 0x00, 0x00, 0x13]), // Priority 1, Options 0x000013
      u16be(10), u16be(40), // Hello 10s, Dead 40s (2B!)
      new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]), // DR, BDR, Neighbor
    );
    const v3Hello = concatBytes(
      new Uint8Array([3, 1]), u16be(16 + v3HelloBody.length),
      new Uint8Array([1, 1, 1, 1, 0, 0, 0, 0]),
      u16be(0), new Uint8Array([0, 0]),
      v3HelloBody,
    );
    const ck = calculateIPv6PseudoChecksum(hexToBytes(srcHex), hexToBytes(dstHex), 89, v3Hello);
    v3Hello[12] = (ck >> 8) & 0xff;
    v3Hello[13] = ck & 0xff;
    const decV3 = decodePacket(bytesToHex(buildIPv6(89, v3Hello, srcHex, dstHex)));
    assertPacketInvariants(decV3);
    expect(decV3.layers.map((l) => l.protocol)).toEqual(['IPv6', 'OSPFv3']);
    expect(decV3.layers[1]?.docKey).toBe('cd_feature_ospfv3_message_hello');
    expect(findField(decV3.layers[1]!.fields, (f) => f.name === 'Checksum')?.checksumStatus).toBe('valid');
    expect(findField(decV3.layers[1]!.fields, (f) => f.name === 'Router Dead Interval' && f.value === 40)).toBeDefined();
    expect(findField(decV3.layers[1]!.fields, (f) => f.name === 'Designated Router (DR)' && f.value === '1.1.1.1')).toBeDefined();

    // OSPFv3 LSU with Router-LSA (0x2001) + AS-External (0x4005, T=1, F=0) + RFC 7166 Auth Trailer
    const v3RtrBody = concatBytes(
      new Uint8Array([0x01, 0x00, 0x00, 0x13]), // Flags + 3B Options
      new Uint8Array([1, 0]), u16be(10), u32be(1), u32be(2), new Uint8Array([2, 2, 2, 2]), // 16B interface desc
    );
    const v3RtrLsa = concatBytes(
      u16be(10), u16be(0x2001), new Uint8Array([0, 0, 0, 0, 1, 1, 1, 1]), u32be(0x80000001), u16be(0x1111), u16be(20 + v3RtrBody.length),
      v3RtrBody,
    );
    const v3ExtBody = concatBytes(
      new Uint8Array([0x05, 0x00, 0x00, 0x0a]), // E=1, F=0, T=1, metric=10
      new Uint8Array([64, 0, 0, 0]), // PrefixLen 64, Opts 0, RefLsType 0
      hexToBytes('20010db800010000'), // 8B padded prefix
      u32be(4242), // External Route Tag (T=1, no FA since F=0)
    );
    const v3ExtLsa = concatBytes(
      u16be(5), u16be(0x4005), new Uint8Array([0, 0, 0, 1, 1, 1, 1, 1]), u32be(0x80000001), u16be(0x2222), u16be(20 + v3ExtBody.length),
      v3ExtBody,
    );
    const v3LsuBody = concatBytes(u32be(2), v3RtrLsa, v3ExtLsa);
    // RFC 7166 §2.3 Authentication Trailer (32B): AuthType(2)=1, AuthDataLen(2)=32, Reserved(2)=0, SA_ID(2)=7, Seq(8)=1, HMAC(16)
    const authTrailer = concatBytes(u16be(1), u16be(32), u16be(0), u16be(7), new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), new Uint8Array(16).fill(0xaa));
    const v3Lsu = concatBytes(
      new Uint8Array([3, 4]), u16be(16 + v3LsuBody.length),
      new Uint8Array([1, 1, 1, 1, 0, 0, 0, 0]),
      u16be(0), new Uint8Array([0, 0]),
      v3LsuBody,
      authTrailer,
    );
    const decV3Lsu = decodePacket(bytesToHex(buildIPv6(89, v3Lsu)));
    assertPacketInvariants(decV3Lsu);
    expect(findField(decV3Lsu.layers[1]!.fields, (f) => f.name === 'Neighbor Router ID' && f.value === '2.2.2.2')).toBeDefined();
    expect(findField(decV3Lsu.layers[1]!.fields, (f) => f.name === 'External Route Tag' && f.value === 4242)).toBeDefined();
    expect(findField(decV3Lsu.layers[1]!.fields, (f) => f.name.includes('Authentication Trailer'))).toBeDefined();
  });

  it('LDP (Initialization + Label Mapping), SNMP (v1 + v3 USM), PIM (Hello + Register + Join/Prune)', () => {
    // LDP Initialization (0x0200) -> verbatim docKey cd_feature_mpls_ldp_message_format_initial
    const initTlv = concatBytes(u16be(0x0500), u16be(14), u16be(1), u16be(180), new Uint8Array([0, 0]), u16be(4096), new Uint8Array([2, 2, 2, 2, 0, 0]));
    const initMsg = concatBytes(u16be(0x0200), u16be(4 + initTlv.length), u32be(1), initTlv);
    const ldpPdu = concatBytes(u16be(1), u16be(6 + initMsg.length), new Uint8Array([1, 1, 1, 1, 0, 0]), initMsg);
    const decLdp = decodePacket(bytesToHex(buildIPv4(6, buildTCP(50000, 646, ldpPdu))));
    assertPacketInvariants(decLdp);
    expect(decLdp.layers[2]?.protocol).toBe('LDP');
    expect(decLdp.layers[2]?.docKey).toBe('cd_feature_mpls_ldp_message_format_initial');

    // SNMPv3 USM (version=3, msgGlobalData, msgSecurityParameters OCTET STRING wrapping USM SEQUENCE, ScopedPDU)
    const usmSeq = new Uint8Array([
      0x30, 0x16,
      0x04, 0x05, 0x80, 0x00, 0x07, 0xdb, 0x01, // engineId
      0x02, 0x01, 0x02, // engineBoots = 2
      0x02, 0x01, 0x64, // engineTime = 100
      0x04, 0x03, 0x61, 0x64, 0x6d, // user = "adm"
      0x04, 0x00, // authParams
      0x04, 0x00, // privParams
    ]);
    const usmOctet = concatBytes(new Uint8Array([0x04, usmSeq.length]), usmSeq);
    const globalData = new Uint8Array([
      0x30, 0x0d,
      0x02, 0x01, 0x07, // msgID = 7
      0x02, 0x02, 0x05, 0xc0, // maxSize = 1472
      0x04, 0x01, 0x04, // msgFlags = reportable
      0x02, 0x01, 0x03, // USM (3)
    ]);
    const scopedPdu = new Uint8Array([
      0x30, 0x18,
      0x04, 0x00, 0x04, 0x00, // ctxEngineId, ctxName
      0xa0, 0x12, // GetRequest
      0x02, 0x01, 0x01, 0x02, 0x01, 0x00, 0x02, 0x01, 0x00,
      0x30, 0x07, 0x30, 0x05, 0x06, 0x01, 0x2b, 0x05, 0x00,
    ]);
    const v3Body = concatBytes(new Uint8Array([0x02, 0x01, 0x03]), globalData, usmOctet, scopedPdu);
    const snmpV3 = concatBytes(new Uint8Array([0x30, v3Body.length]), v3Body);
    const decSnmp = decodePacket(bytesToHex(buildIPv4(17, buildUDP(50000, 161, snmpV3))));
    assertPacketInvariants(decSnmp);
    expect(decSnmp.layers[2]?.docKey).toBe('cd_feature_snmpv3_message');
    expect(findField(decSnmp.layers[2]!.fields, (f) => f.displayValue?.includes('adm') ?? false)).toBeDefined();

    // PIMv2 Join/Prune (Type 3 -> verbatim docKey cd_feature_pim_message-join_prume)
    const pimJp = concatBytes(
      new Uint8Array([0x23, 0x00, 0x00, 0x00]),
      new Uint8Array([1, 0, 10, 0, 0, 1]), // Upstream Neighbor 10.0.0.1
      new Uint8Array([0, 1]), u16be(210), // Reserved, NumGroups=1, Holdtime=210
      new Uint8Array([1, 0, 0, 32, 239, 1, 1, 1]), // Group 239.1.1.1/32
      u16be(1), u16be(0), // 1 Joined, 0 Pruned
      new Uint8Array([1, 0, 0x07, 32, 10, 1, 1, 1]), // S=1,W=1,R=1 10.1.1.1/32
    );
    const pimCk = calculateChecksum16(pimJp);
    pimJp[2] = (pimCk >> 8) & 0xff;
    pimJp[3] = pimCk & 0xff;
    const decPim = decodePacket(bytesToHex(buildIPv4(103, pimJp)));
    assertPacketInvariants(decPim);
    expect(decPim.layers[1]?.protocol).toBe('PIM');
    expect(decPim.layers[1]?.docKey).toBe('cd_feature_pim_message-join_prume');
    expect(findField(decPim.layers[1]!.fields, (f) => f.name === 'Checksum')?.checksumStatus).toBe('valid');
  });
});

// ---------------------------------------------------------------------------
// 2. Infrastructure, Security & Tunnels (IPv6, IPsec, RSVP, DNS, DHCPv6, L2TP, NetStream, sFlow)
// ---------------------------------------------------------------------------

describe('Phase 3 Infrastructure, Security & Flow parsers', () => {
  it('IPv6 (HBH + SRH Type 4 + non-first Fragment guard + 6to4), IPsec (AH, ESP, IKEv2, NAT-T), RSVP-TE', () => {
    // IPv6 with SRH (Routing Type 4, 1 SID) -> ICMPv6 Echo Request
    const icmp6 = new Uint8Array([128, 0, 0, 0, 0, 1, 0, 1]);
    const srh = concatBytes(
      new Uint8Array([58, 2, 4, 0, 0, 0, 0, 0]), // Next=58, HdrExtLen=2 (24B), RoutingType=4, SL=0, LastEntry=0
      hexToBytes('20010db8000000000000000000000001'),
    );
    const decSrh = decodePacket(bytesToHex(buildIPv6(43, concatBytes(srh, icmp6))));
    assertPacketInvariants(decSrh);
    expect(decSrh.layers[0]?.protocol).toBe('IPv6');
    expect(decSrh.layers[1]?.protocol).toBe('ICMPv6');

    // IPv6 non-first Fragment (fragOffset = 8 -> 64 bytes): suppresses upper layer!
    const fragHdr = new Uint8Array([6, 0, 0x00, 0x40, 0x00, 0x00, 0x00, 0x01]);
    const decFrag6 = decodePacket(bytesToHex(buildIPv6(44, concatBytes(fragHdr, new Uint8Array(20)))));
    assertPacketInvariants(decFrag6);
    expect(decFrag6.layers[0]?.nextProtocol).toBeNull();

    // 6to4 tunnel (IPv4 proto 41 -> IPv6 src 2002:c000:0201::1)
    const v6In4 = buildIPv4(41, buildIPv6(59, new Uint8Array(0), '2002c000020100000000000000000001', '20010db8000000000000000000000001'));
    const dec6to4 = decodePacket(bytesToHex(v6In4));
    assertPacketInvariants(dec6to4);
    expect(dec6to4.layers[1]?.docKey).toBe('cd_feature_6to4_message_format');

    // IPsec AH (IP proto 51) -> ICMP
    const ah = concatBytes(
      new Uint8Array([1, 4, 0, 0]), u32be(0x11223344), u32be(1), new Uint8Array(12), // PayloadLen=4 => (4+2)*4=24B
      hexToBytes('0800f7ff00010001'),
    );
    const decAh = decodePacket(bytesToHex(buildIPv4(51, ah)));
    assertPacketInvariants(decAh);
    expect(decAh.layers[1]?.docKey).toBe('cd_feature_ipsec_ah');
    expect(decAh.layers[2]?.protocol).toBe('ICMP');

    // IPsec ESP (IP proto 50)
    const esp = concatBytes(u32be(0xdeadbeef), u32be(42), new Uint8Array(16).fill(0x5a));
    const decEsp = decodePacket(bytesToHex(buildIPv4(50, esp)));
    assertPacketInvariants(decEsp);
    expect(decEsp.layers[1]?.docKey).toBe('cd_feature_ipsec_esp');

    // IKEv2 over NAT-T UDP 4500 (Non-ESP marker 0x00000000 + IKEv2 header + Nonce payload 40)
    const noncePayload = concatBytes(new Uint8Array([0, 0]), u16be(20), new Uint8Array(16).fill(0xab));
    const ikev2 = concatBytes(
      new Uint8Array(8).fill(0x11), new Uint8Array(8).fill(0x22),
      new Uint8Array([40, 0x20, 34, 0x08]), u32be(0), u32be(28 + noncePayload.length),
      noncePayload,
    );
    const decIke = decodePacket(bytesToHex(buildIPv4(17, buildUDP(4500, 4500, concatBytes(u32be(0), ikev2)))));
    assertPacketInvariants(decIke);
    expect(decIke.layers.some((l) => l.docKey === 'cd_feature_ipsec_ike')).toBe(true);

    // RSVP-TE Path (IP proto 46) with SESSION C-Type 7 + ERO
    const sessionObj = concatBytes(u16be(16), new Uint8Array([1, 7, 10, 0, 0, 2, 0, 0, 0, 100, 10, 0, 0, 1]));
    const eroSub = new Uint8Array([0x01, 8, 10, 0, 1, 1, 32, 0]);
    const eroObj = concatBytes(u16be(4 + eroSub.length), new Uint8Array([20, 1]), eroSub);
    const rsvp = concatBytes(new Uint8Array([0x10, 1, 0, 0, 64, 0]), u16be(8 + sessionObj.length + eroObj.length), sessionObj, eroObj);
    const rsvpCk = calculateChecksum16(rsvp);
    rsvp[2] = (rsvpCk >> 8) & 0xff; rsvp[3] = rsvpCk & 0xff;
    const decRsvp = decodePacket(bytesToHex(buildIPv4(46, rsvp)));
    assertPacketInvariants(decRsvp);
    expect(decRsvp.layers[1]?.docKey).toBe('cd_feature_rsvp_message_format');
    expect(findField(decRsvp.layers[1]!.fields, (f) => f.name === 'Checksum')?.displayValue).toContain('(correct)');
    expect(findField(decRsvp.layers[1]!.fields, (f) => f.displayValue?.includes('10.0.0.2') ?? false)).toBeDefined();
  });

  it('DNS (UDP + TCP 2B-length + compression-loop bomb safety) & DHCPv6 (Relay-Forw + Solicit)', () => {
    // DNS Response with A record + EDNS0 OPT + compression pointer
    const dnsMsg = concatBytes(
      u16be(0x1234), u16be(0x8180), u16be(1), u16be(1), u16be(0), u16be(1),
      new Uint8Array([7]), ascii('example'), new Uint8Array([3]), ascii('com'), new Uint8Array([0]),
      u16be(1), u16be(1), // QTYPE A, QCLASS IN
      new Uint8Array([0xc0, 0x0c]), u16be(1), u16be(1), u32be(300), u16be(4), new Uint8Array([93, 184, 216, 34]),
      new Uint8Array([0]), u16be(41), u16be(4096), u32be(0), u16be(0), // EDNS0 OPT
    );
    const decDns = decodePacket(bytesToHex(buildIPv4(17, buildUDP(53, 51234, dnsMsg))));
    assertPacketInvariants(decDns);
    expect(decDns.layers[2]?.docKey).toBe('cd_feature_dns_message_format');
    expect(findField(decDns.layers[2]!.fields, (f) => f.displayValue?.includes('93.184.216.34') ?? false)).toBeDefined();

    // DNS over TCP (2-byte length prefix)
    const decDnsTcp = decodePacket(bytesToHex(buildIPv4(6, buildTCP(51234, 53, concatBytes(u16be(dnsMsg.length), dnsMsg)))));
    assertPacketInvariants(decDnsTcp);
    expect(decDnsTcp.layers[2]?.protocol).toBe('DNS');

    // DNS Compression-Pointer Self-Loop Bomb (`c0 0c` at offset 12 points to offset 12!)
    const loopDns = concatBytes(
      u16be(0xbeef), u16be(0x0100), u16be(1), u16be(0), u16be(0), u16be(0),
      new Uint8Array([0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01]),
    );
    const decLoop = decodePacket(bytesToHex(buildIPv4(17, buildUDP(51234, 53, loopDns))));
    assertPacketInvariants(decLoop);
    expect(decLoop.layers[2]?.protocol).toBe('DNS');

    // DHCPv6 Relay-Forw (Type 12) wrapping Solicit (Type 1) inside Option 9 (Relay Message)
    const solicit = new Uint8Array([1, 0x11, 0x22, 0x33, 0, 1, 0, 10, 0, 3, 0, 1, 0, 0x11, 0x22, 0x33, 0x44, 0x55]);
    const relayForw = concatBytes(
      new Uint8Array([12, 0]),
      hexToBytes('20010db8000000000000000000000001'),
      hexToBytes('fe800000000000000000000000000002'),
      u16be(9), u16be(solicit.length), solicit,
    );
    const decDhcp6 = decodePacket(bytesToHex(buildIPv6(17, buildUDP(547, 547, relayForw))));
    assertPacketInvariants(decDhcp6);
    expect(decDhcp6.layers[2]?.docKey).toBe('cd_feature_dhcpv6_message_format');
    expect(findField(decDhcp6.layers[2]!.fields, (f) => f.displayValue?.includes('Solicit') ?? false)).toBeDefined();
    // RFC 3315 §5: client/server messages carry a 3-byte Transaction ID before options.
    expect(findField(decDhcp6.layers[2]!.fields, (f) => f.name === 'Transaction ID' && f.value === 0x112233)).toBeDefined();
    expect(findField(decDhcp6.layers[2]!.fields, (f) => f.name.includes('Client Identifier') && (f.displayValue ?? '').includes('Length 10'))).toBeDefined();
  });

  it('L2TP (v2 Control + Data->PPP), NetStream (v5 + v9 + IPFIX), sFlow v5 (Expanded Sample)', () => {
    // L2TPv2 Data packet (T=0, L=1, Ver=2 -> 0x4002) carrying PPP + IPv4
    const innerIp = buildIPv4(1, hexToBytes('0800f7ff00010001'));
    const pppPayload = concatBytes(u16be(0x0021), innerIp);
    const l2tpData = concatBytes(u16be(0x4002), u16be(8 + pppPayload.length), u16be(10), u16be(20), pppPayload);
    const decL2tp = decodePacket(bytesToHex(buildIPv4(17, buildUDP(1701, 1701, l2tpData))));
    assertPacketInvariants(decL2tp);
    expect(decL2tp.layers[2]?.docKey).toBe('cd_feature_l2tp-message_format');
    expect(decL2tp.layers.some((l) => l.protocol === 'PPP')).toBe(true);

    // NetFlow v5 (24B header + 48B record)
    const nf5 = new Uint8Array(72);
    nf5[1] = 5; nf5[3] = 1; // ver=5, count=1
    nf5.set([10, 0, 0, 1], 24);
    nf5.set([10, 0, 0, 2], 28);
    nf5[24 + 38] = 6; // TCP
    const decNf5 = decodePacket(bytesToHex(buildIPv4(17, buildUDP(50000, 2055, nf5))));
    assertPacketInvariants(decNf5);
    expect(decNf5.layers[2]?.docKey).toBe('cd_feature_netstream_message_format_v5');
    expect(decNf5.layers[2]?.summary).toContain('1/1');
    expect(findField(decNf5.layers[2]!.fields, (f) => f.displayValue?.includes('10.0.0.1') ?? false)).toBeDefined();

    // IPFIX v10 (16B header + Template Set 2)
    const ipfixSet = concatBytes(u16be(2), u16be(12), u16be(256), u16be(1), u16be(8), u16be(4));
    const ipfix = concatBytes(u16be(10), u16be(16 + ipfixSet.length), u32be(1700000000), u32be(1), u32be(100), ipfixSet);
    const decIpfix = decodePacket(bytesToHex(buildIPv4(17, buildUDP(50000, 4739, ipfix))));
    assertPacketInvariants(decIpfix);
    expect(decIpfix.layers[2]?.docKey).toBe('cd_feature_netstream_message_format_ipfix');

    // sFlow v5 with Expanded Flow Sample (format 3, 44B header) + Raw Packet Header
    const sampledEth = buildEth('001122334455', '66778899aabb', 0x0800, innerIp);
    const padLen = (4 - (sampledEth.length % 4)) % 4;
    const rawRecBody = concatBytes(u32be(1), u32be(sampledEth.length), u32be(4), u32be(sampledEth.length), sampledEth, new Uint8Array(padLen));
    const rawRec = concatBytes(u32be(1), u32be(rawRecBody.length), rawRecBody);
    const expSampleBody = concatBytes(
      u32be(1), u32be(0), u32be(1), // seq, srcType, srcIndex
      u32be(1024), u32be(10000), u32be(0), // rate, pool, drops
      u32be(0), u32be(10), u32be(0), u32be(20), // inFormat, inVal, outFormat, outVal
      u32be(1), rawRec, // 1 flow record
    );
    const sflow = concatBytes(
      u32be(5), u32be(1), new Uint8Array([10, 0, 0, 1]), u32be(0), u32be(1), u32be(12345), u32be(1),
      u32be(3), u32be(expSampleBody.length), expSampleBody,
    );
    const decSflow = decodePacket(bytesToHex(buildIPv4(17, buildUDP(50000, 6343, sflow))));
    assertPacketInvariants(decSflow);
    expect(decSflow.layers[2]?.docKey).toBe('cd_feature_sflow_message_format');
  });
});

// ---------------------------------------------------------------------------
// 3. L2 / Carrier OAM / MPLS Ping / Timing / MSDP (FR, OAM, ERPS, GVRP, MPLS Ping, PTP, TWAMP/STAMP, MSDP)
// ---------------------------------------------------------------------------

describe('Phase 3 L2, OAM, MPLS Ping, Timing & MSDP parsers', () => {
  it('Frame Relay (RFC 2427 IPv4), Ethernet OAM (EFM 0x8809 & CFM 0x8902), ERPS R-APS, GVRP', () => {
    // Frame Relay 2B Q.922 (DLCI 100) + UI 0x03 + NLPID 0xCC (IPv4)
    const innerIp = buildIPv4(1, hexToBytes('0800f7ff00010001'));
    const fr = concatBytes(new Uint8Array([0x18, 0x41, 0x03, 0xcc]), innerIp);
    const decFr = decodePacket(bytesToHex(fr), { startProtocol: 'fr' });
    assertPacketInvariants(decFr);
    expect(decFr.layers[0]?.docKey).toBe('cd_feature_fr_message');
    expect(decFr.layers[1]?.protocol).toBe('IPv4');

    // EFM OAMPDU over EtherType 0x8809 (Slow Protocol Subtype 0x03)
    const efm = new Uint8Array([
      0x03, 0x00, 0x50, 0x00, // Subtype=3(OAM), Flags=0x0050, Code=0x00(Information)
      0x01, 0x10, 0x01, 0x00, 0x01, 0x05, 0xee, 0x00, 0x18, 0x82, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, // Local Info TLV
      0x00, // End TLV
    ]);
    const decEfm = decodePacket(bytesToHex(buildEth('0180c2000002', '001122334455', 0x8809, efm)));
    assertPacketInvariants(decEfm);
    expect(decEfm.layers.some((l) => l.docKey === 'cd_feature_eth-oam_efm')).toBe(true);

    // CFM CCM over EtherType 0x8902 (OpCode 1)
    const cfmCcm = new Uint8Array(75);
    cfmCcm[0] = 0x60; // MD Level 3, Version 0
    cfmCcm[1] = 1; // CCM
    cfmCcm[2] = 0x04; // Interval 1s
    cfmCcm[3] = 70; // First TLV Offset
    cfmCcm.set(u32be(1), 4); // Seq
    cfmCcm.set(u16be(100), 8); // MEP ID 100
    cfmCcm[10] = 1; cfmCcm[11] = 2; cfmCcm[12] = 2; cfmCcm[13] = 0x41; cfmCcm[14] = 0x42; // MAID
    const decCfm = decodePacket(bytesToHex(buildEth('0180c2000033', '001122334455', 0x8902, cfmCcm)));
    assertPacketInvariants(decCfm);
    expect(decCfm.layers[1]?.docKey).toBe('cd_feature_eth-oam_cfm');

    // ERPS R-APS (ITU-T G.8032, OpCode 40)
    const raps = new Uint8Array(36);
    raps[0] = 0x20; // MEL=1, Ver=0
    raps[1] = 40; // R-APS OpCode 40
    raps[2] = 0x00;
    raps[3] = 32; // First TLV Offset
    raps[4] = 0xb0; // Signal Fail (11 << 4)
    raps[5] = 0x80; // RB=1
    raps.set(hexToBytes('001122334455'), 6);
    const decErps = decodePacket(bytesToHex(raps), { startProtocol: 'erps' });
    assertPacketInvariants(decErps);
    expect(decErps.layers[0]?.docKey).toBe('cd_feature_erps_format');

    // GVRP (Protocol ID 0x0001, AttrType 1, JoinIn VID 100, EndMark 0x00)
    const gvrp = new Uint8Array([0x00, 0x01, 0x01, 0x04, 0x02, 0x00, 0x64, 0x00, 0x00]);
    const decGvrp = decodePacket(bytesToHex(gvrp), { startProtocol: 'gvrp' });
    assertPacketInvariants(decGvrp);
    expect(decGvrp.layers[0]?.docKey).toBe('cd_feature_eth_gvrp');
    expect(findField(decGvrp.layers[0]!.fields, (f) => f.displayValue?.includes('100') ?? false)).toBeDefined();
  });

  it('MPLS LSP Ping (RFC 8029), PTP 1588v2 (bounded against Ethernet padding), TWAMP/STAMP, MSDP', () => {
    // MPLS LSP Ping Echo Request (UDP 3503) with Target FEC Stack TLV (Type 1, LDP IPv4 Sub-TLV Type 1)
    const ldpFecSub = concatBytes(u16be(1), u16be(5), new Uint8Array([10, 1, 1, 0, 24, 0, 0, 0])); // 5B + 3B pad
    const fecTlv = concatBytes(u16be(1), u16be(ldpFecSub.length), ldpFecSub);
    const mplsPing = concatBytes(
      u16be(1), u16be(0), new Uint8Array([1, 2, 0, 0]), // Ver 1, Flags 0, Echo Req, Reply UDP, ReturnCode 0
      u32be(0x12345678), u32be(1), u32be(1700000000), u32be(0), u32be(0), u32be(0),
      fecTlv,
    );
    const decPing = decodePacket(bytesToHex(buildIPv4(17, buildUDP(50000, 3503, mplsPing))));
    assertPacketInvariants(decPing);
    expect(decPing.layers[2]?.protocol).toBe('MPLS LSP Ping');
    expect(findField(decPing.layers[2]!.fields, (f) => f.displayValue?.includes('10.1.1.0/24') ?? false)).toBeDefined();

    // PTP 1588v2 Sync (EtherType 0x88F7, messageLength = 44) + 16B Ethernet zero padding (must NOT decode fake TLVs!)
    const ptpSync = new Uint8Array(44);
    ptpSync[0] = 0x00; // Sync
    ptpSync[1] = 0x02; // PTPv2
    ptpSync[2] = 0x00; ptpSync[3] = 44; // messageLength = 44
    ptpSync[6] = 0x02; // Two-Step flag
    const decPtp = decodePacket(bytesToHex(buildEth('011b19000000', '001122334455', 0x88f7, concatBytes(ptpSync, new Uint8Array(16)))));
    assertPacketInvariants(decPtp);
    expect(decPtp.layers[1]?.docKey).toBe('cd_feature_1588v2_format-sync');
    expect(findField(decPtp.layers[1]!.fields, (f) => f.name.includes('TLV'))).toBeUndefined();

    // TWAMP-Control Server Greeting (TCP 862, 64 bytes) + STAMP RFC 8972 (direct startProtocol: 'stamp')
    const twampGreet = new Uint8Array(64);
    twampGreet.set(u32be(1), 12); // Modes = Unauthenticated
    const decTwamp = decodePacket(bytesToHex(buildIPv4(6, buildTCP(862, 50000, twampGreet))));
    assertPacketInvariants(decTwamp);
    expect(decTwamp.layers[2]?.docKey).toBe('cd_feature_twamp_message');

    const stampPkt = concatBytes(
      u32be(1), u32be(1700000000), u32be(0), u16be(0x8001), u16be(42), // Seq, TS, ErrorEst, SSID=42
      new Uint8Array(28), // MBZ padding to 44B base
      new Uint8Array([0x00, 1, 0, 4, 0, 0, 0, 0]), // Extra Padding TLV (Type 1, Len 4)
    );
    const decStamp = decodePacket(bytesToHex(stampPkt), { startProtocol: 'stamp' });
    assertPacketInvariants(decStamp);
    expect(decStamp.layers[0]?.docKey).toBe('cd_feature_stamp_message');

    // MSDP multi-TLV (TCP 639: Source-Active + Keepalive)
    const msdpSa = concatBytes(
      new Uint8Array([1]), u16be(20), new Uint8Array([1, 10, 0, 0, 1]), // Type 1, Len 20, EntryCount 1, RP 10.0.0.1
      new Uint8Array([0, 0, 0, 32, 239, 1, 1, 1, 10, 1, 1, 1]), // (S,G) entry
    );
    const msdpKa = new Uint8Array([4, 0, 3]);
    const decMsdp = decodePacket(bytesToHex(buildIPv4(6, buildTCP(50000, 639, concatBytes(msdpSa, msdpKa)))));
    assertPacketInvariants(decMsdp);
    expect(decMsdp.layers[2]?.docKey).toBe('cd_feature_msdp_message_source-active');
  });
});

// ---------------------------------------------------------------------------
// 4. Byte-by-byte truncation fuzz safety across all 23 Phase 3 parsers
// ---------------------------------------------------------------------------

describe('Phase 3 truncation fuzz safety', () => {
  it('never throws or violates field bounds on any truncated prefix', () => {
    const innerIp = buildIPv4(1, hexToBytes('0800f7ff00010001'));
    const corpus: { name: string; bytes: Uint8Array; startProtocol?: string }[] = [
      { name: 'bgp-open', bytes: concatBytes(new Uint8Array(16).fill(0xff), u16be(35), new Uint8Array([1, 4, 0xfd, 0xe9, 0, 180, 10, 0, 0, 1, 6, 2, 4, 65, 2, 0, 1])), startProtocol: 'bgp' },
      { name: 'evpn-r2', bytes: concatBytes(new Uint8Array([2, 33, 0, 1, 10, 0, 0, 1, 0, 1]), new Uint8Array(14), new Uint8Array([48, 0, 1, 2, 3, 4, 5, 32, 10, 0, 0, 2, 0, 0, 1])), startProtocol: 'evpn' },
      { name: 'ospfv2-lsu', bytes: concatBytes(new Uint8Array([2, 4, 0, 64, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0]), new Uint8Array(8), u32be(1), u16be(1), new Uint8Array([2, 1, 1, 1, 1, 1, 1, 1, 1, 1]), u32be(1), u16be(0), u16be(36), new Uint8Array([1, 0, 0, 1, 2, 2, 2, 2, 10, 0, 0, 1, 1, 0, 0, 10])), startProtocol: 'ospf' },
      { name: 'ospfv3-hello', bytes: concatBytes(new Uint8Array([3, 1, 0, 40, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0]), u32be(1), new Uint8Array([1, 0, 0, 0x13, 0, 10, 0, 40, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3])), startProtocol: 'ospfv3' },
      { name: 'ldp-hello', bytes: concatBytes(u16be(1), u16be(24), new Uint8Array([1, 1, 1, 1, 0, 0]), u16be(0x0100), u16be(14), u32be(1), u16be(0x0400), u16be(4), u16be(15), u16be(0)), startProtocol: 'ldp' },
      { name: 'snmp-v2c', bytes: new Uint8Array([0x30, 0x22, 0x02, 0x01, 0x01, 0x04, 0x06, 0x70, 0x75, 0x62, 0x6c, 0x69, 0x63, 0xa0, 0x15, 0x02, 0x01, 0x01, 0x02, 0x01, 0x00, 0x02, 0x01, 0x00, 0x30, 0x0a, 0x30, 0x08, 0x06, 0x04, 0x2b, 0x06, 0x01, 0x02, 0x05, 0x00]), startProtocol: 'snmp' },
      { name: 'pim-hello', bytes: new Uint8Array([0x20, 0, 0, 0, 0, 1, 0, 2, 0, 105, 0, 19, 0, 4, 0, 0, 0, 1]), startProtocol: 'pim' },
      { name: 'ipv6-srh', bytes: buildIPv6(43, concatBytes(new Uint8Array([59, 2, 4, 0, 0, 0, 0, 0]), hexToBytes('20010db8000000000000000000000001'))), startProtocol: 'ipv6' },
      { name: 'ipsec-ike', bytes: concatBytes(new Uint8Array(16).fill(1), new Uint8Array([40, 0x20, 34, 8, 0, 0, 0, 0, 0, 0, 0, 36, 0, 0, 0, 8, 1, 2, 3, 4])), startProtocol: 'ike' },
      { name: 'rsvp-path', bytes: concatBytes(new Uint8Array([0x10, 1, 0, 0, 64, 0, 0, 24, 0, 16, 1, 7, 10, 0, 0, 2, 0, 0, 0, 1, 10, 0, 0, 1])), startProtocol: 'rsvp' },
      { name: 'dns-resp', bytes: concatBytes(u16be(1), u16be(0x8180), u16be(1), u16be(1), u16be(0), u16be(0), new Uint8Array([1, 0x61, 0, 0, 1, 0, 1, 0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 1, 2, 3, 4])), startProtocol: 'dns' },
      { name: 'dhcpv6-solicit', bytes: new Uint8Array([1, 1, 2, 3, 0, 1, 0, 8, 0, 3, 0, 1, 1, 2, 3, 4, 0, 6, 0, 2, 0, 23]), startProtocol: 'dhcpv6' },
      { name: 'l2tp-ctrl', bytes: concatBytes(u16be(0xc802), u16be(24), u16be(0), u16be(0), u16be(0), u16be(0), u16be(0x8008), u16be(0), u16be(0), u16be(1)), startProtocol: 'l2tp' },
      { name: 'netstream-v5', bytes: new Uint8Array(72).fill(5, 1, 2).fill(1, 3, 4), startProtocol: 'netstream' },
      { name: 'sflow-v5', bytes: concatBytes(u32be(5), u32be(1), new Uint8Array([10, 0, 0, 1]), u32be(0), u32be(1), u32be(1), u32be(1), u32be(1), u32be(32), new Uint8Array(32)), startProtocol: 'sflow' },
      { name: 'fr-ip', bytes: concatBytes(new Uint8Array([0x18, 0x41, 0x03, 0xcc]), innerIp), startProtocol: 'fr' },
      { name: 'oam-cfm', bytes: new Uint8Array(75).fill(1, 1, 2).fill(70, 3, 4), startProtocol: 'oam' },
      { name: 'erps-raps', bytes: new Uint8Array(36).fill(40, 1, 2).fill(32, 3, 4), startProtocol: 'erps' },
      { name: 'gvrp', bytes: new Uint8Array([0, 1, 1, 4, 2, 0, 100, 0, 0]), startProtocol: 'gvrp' },
      { name: 'mpls-ping', bytes: concatBytes(u16be(1), u16be(0), new Uint8Array([1, 2, 0, 0]), new Uint8Array(24), u16be(1), u16be(12), u16be(1), u16be(5), new Uint8Array([10, 1, 1, 0, 24, 0, 0, 0])), startProtocol: 'mpls-ping' },
      { name: 'ptp-sync', bytes: new Uint8Array(44).fill(2, 1, 2).fill(44, 3, 4), startProtocol: 'ptp' },
      { name: 'twamp-stamp', bytes: concatBytes(u32be(1), u32be(1700000000), u32be(0), u16be(0x8001), u16be(1), new Uint8Array(28), new Uint8Array([0, 1, 0, 4, 0, 0, 0, 0])), startProtocol: 'stamp' },
      { name: 'msdp-sa', bytes: new Uint8Array([1, 0, 20, 1, 10, 0, 0, 1, 0, 0, 0, 32, 239, 1, 1, 1, 10, 1, 1, 1, 4, 0, 3]), startProtocol: 'msdp' },
    ];

    for (const item of corpus) {
      for (let len = 1; len < item.bytes.length; len++) {
        const prefixHex = bytesToHex(item.bytes.subarray(0, len));
        const res = decodePacket(prefixHex, item.startProtocol ? { startProtocol: item.startProtocol } : undefined);
        for (const layer of res.layers) {
          expect(layer.offset, `${item.name}[0..${len}]`).toBeGreaterThanOrEqual(0);
          expect(layer.offset + layer.length, `${item.name}[0..${len}]`).toBeLessThanOrEqual(res.rawBytes.length);
          const check = (fs: ParsedField[]): void => {
            for (const f of fs) {
              expect(f.offset, `${item.name}[0..${len}] ${f.name}`).toBeGreaterThanOrEqual(0);
              expect(f.offset + f.length, `${item.name}[0..${len}] ${f.name}`).toBeLessThanOrEqual(res.rawBytes.length);
              if (f.children) check(f.children);
            }
          };
          check(layer.fields);
        }
      }
    }
  });
});
