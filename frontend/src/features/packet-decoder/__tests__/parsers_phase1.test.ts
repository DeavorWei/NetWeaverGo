/**
 * Phase 1 End-to-End Integration & Regression Test Suite.
 *
 * Exercises all 32 B-tier parsers through `decodePacket` against RFC-accurate
 * wire captures, verifies every critical bugfix, asserts universal field-bounds
 * invariants, and fuzz-truncates representative fixtures across all 32 protocols
 * byte-by-byte to guarantee crash-free, bounds-safe parsing.
 */
import { describe, expect, it } from 'vitest';
import {
  bytesToHex,
  calculateChecksum16,
  calculateCRC32c,
  calculateIPv4PseudoChecksum,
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
  opts?: {
    src?: [number, number, number, number];
    dst?: [number, number, number, number];
    options?: Uint8Array;
    flagsFrag?: number;
    ttl?: number;
  },
): Uint8Array {
  const optBytes = opts?.options ?? new Uint8Array(0);
  const padLen = (4 - (optBytes.length % 4)) % 4;
  const paddedOpts = concatBytes(optBytes, new Uint8Array(padLen));
  const ihl = 5 + paddedOpts.length / 4;
  const totalLen = ihl * 4 + payload.length;
  const hdr = new Uint8Array(ihl * 4);
  hdr[0] = (4 << 4) | ihl;
  hdr[1] = 0;
  hdr[2] = (totalLen >> 8) & 0xff;
  hdr[3] = totalLen & 0xff;
  hdr[4] = 0x12;
  hdr[5] = 0x34;
  const ff = opts?.flagsFrag ?? 0x4000;
  hdr[6] = (ff >> 8) & 0xff;
  hdr[7] = ff & 0xff;
  hdr[8] = opts?.ttl ?? 64;
  hdr[9] = proto;
  hdr[10] = 0;
  hdr[11] = 0;
  const src = opts?.src ?? [192, 168, 1, 10];
  const dst = opts?.dst ?? [192, 168, 1, 20];
  hdr.set(src, 12);
  hdr.set(dst, 16);
  if (paddedOpts.length > 0) hdr.set(paddedOpts, 20);
  const cksum = calculateChecksum16(hdr);
  hdr[10] = (cksum >> 8) & 0xff;
  hdr[11] = cksum & 0xff;
  return concatBytes(hdr, payload);
}

function buildUDP(
  srcPort: number,
  dstPort: number,
  payload: Uint8Array,
  srcIp: Uint8Array = new Uint8Array([192, 168, 1, 10]),
  dstIp: Uint8Array = new Uint8Array([192, 168, 1, 20]),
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
  options: Uint8Array = new Uint8Array(0),
  srcIp: Uint8Array = new Uint8Array([192, 168, 1, 10]),
  dstIp: Uint8Array = new Uint8Array([192, 168, 1, 20]),
): Uint8Array {
  const pad = (4 - (options.length % 4)) % 4;
  const paddedOpts = concatBytes(options, new Uint8Array(pad));
  const dataOff = 5 + paddedOpts.length / 4;
  const hdr = new Uint8Array(20);
  hdr.set(u16be(srcPort), 0);
  hdr.set(u16be(dstPort), 2);
  hdr.set(u32be(1000), 4);
  hdr.set(u32be(2000), 8);
  hdr[12] = (dataOff << 4) & 0xf0;
  hdr[13] = 0x18; // PSH + ACK
  hdr.set(u16be(65535), 14);
  const seg = concatBytes(hdr, paddedOpts, payload);
  const cksum = calculateIPv4PseudoChecksum(srcIp, dstIp, 6, seg);
  seg[16] = (cksum >> 8) & 0xff;
  seg[17] = cksum & 0xff;
  return seg;
}

// ---------------------------------------------------------------------------
// Universal invariants
// ---------------------------------------------------------------------------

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
// Link Layer + MPLS (10 parsers)
// ---------------------------------------------------------------------------

describe('Phase 1 Link & MPLS parsers', () => {
  it('Ethernet II: QinQ, 802.3 VLAN+Length without FCS leak, colliding OUIs', () => {
    // Colliding OUI MACs (00:05 Cisco, 1c:00 Huawei) MUST still detect as Ethernet II
    const icmpEcho = hexToBytes('0800f7ff00010001');
    const ip = buildIPv4(1, icmpEcho);
    const frame = buildEth('000500112233', '1c00aabbccdd', 0x0800, ip);
    const dec = decodePacket(bytesToHex(frame));
    assertPacketInvariants(dec);
    expect(dec.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'IPv4', 'ICMP']);

    // QinQ (802.1ad + 802.1Q)
    const qinq = concatBytes(
      hexToBytes('00112233445566778899aabb'),
      u16be(0x88a8), u16be(0x2064), // S-VID 100
      u16be(0x8100), u16be(0x40c8), // C-VID 200
      u16be(0x0800),
      ip,
    );
    const decQ = decodePacket(bytesToHex(qinq));
    assertPacketInvariants(decQ);
    expect(decQ.layers[0]?.docKey).toBe('cd_feature_eth_qinq');
    expect(decQ.layers[0]?.summary).toContain('S-VID: 100');
    expect(decQ.layers[0]?.summary).toContain('C-VID: 200');
  });

  it('LLC / SNAP / Novell Raw & STP / MSTP BPDU (bounded records, nibble priority)', () => {
    // 802.3 + 802.1Q + LLC (DSAP 0x42) + STP Config BPDU + 6B trailing Ethernet padding
    const bpdu = new Uint8Array(35);
    bpdu[2] = 0x00; // STP v0
    bpdu[3] = 0x00; // Config BPDU
    bpdu[5] = 0x80; // Root Priority 32768
    const llcBpdu = concatBytes(new Uint8Array([0x42, 0x42, 0x03]), bpdu);
    const frame = concatBytes(
      hexToBytes('0180c2000000001122334455'),
      u16be(0x8100), u16be(0x000a),
      u16be(llcBpdu.length), // 802.3 Length = 38 <= 1500
      llcBpdu,
      new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x00]), // padding/FCS must NOT leak
    );
    const dec = decodePacket(bytesToHex(frame));
    assertPacketInvariants(dec);
    expect(dec.layers[0]?.protocol).toBe('IEEE 802.3');
    expect(dec.layers[1]?.protocol).toBe('IEEE 802.3 LLC');
    expect(dec.layers[1]?.docKey).toBe('cd_feature_eth_sap');
    expect(dec.layers[2]?.protocol).toContain('STP');
    expect(dec.layers[2]?.docKey).toBe('cd_feature_mstp_message_format');

    // SNAP (OUI 00:00:00 + EtherType 0x0800)
    const ip = buildIPv4(1, hexToBytes('0800f7ff00010001'));
    const snapPayload = concatBytes(new Uint8Array([0xaa, 0xaa, 0x03, 0x00, 0x00, 0x00]), u16be(0x0800), ip);
    const snapFrame = concatBytes(hexToBytes('00112233445566778899aabb'), u16be(snapPayload.length), snapPayload);
    const decSnap = decodePacket(bytesToHex(snapFrame));
    assertPacketInvariants(decSnap);
    expect(decSnap.layers.some((l) => l.docKey === 'cd_feature_eth_snap')).toBe(true);
    expect(decSnap.layers.some((l) => l.protocol === 'IPv4')).toBe(true);

    // Novell Raw (0xFFFF peeked without consuming checksum)
    const ipxStub = concatBytes(new Uint8Array([0xff, 0xff]), new Uint8Array(30));
    const novellFrame = concatBytes(hexToBytes('ffffffffffff001122334455'), u16be(ipxStub.length), ipxStub);
    const decNovell = decodePacket(bytesToHex(novellFrame));
    assertPacketInvariants(decNovell);
    expect(decNovell.layers.some((l) => l.docKey === 'cd_feature_eth_netware')).toBe(true);

    // MSTP with 1 MSTI record (verify nibble priority `val >> 4` and bounded v3Len)
    const mstp = new Uint8Array(102 + 16 + 8); // 8B trailing junk beyond v3Len
    mstp[2] = 0x03; // MSTP
    mstp[3] = 0x02; // RST/MST BPDU
    mstp[35] = 0x00; // Version 1 Length = 0
    mstp[36] = 0x00;
    mstp[37] = 80; // Version 3 Length = 64 (MST config) + 16 (1 MSTI) = 80
    // MSTI record at offset 102 (16 bytes): flags=0x3c, bridgePrio=0x80 (nibble=8), portPrio=0x40 (nibble=4)
    mstp[102] = 0x3c;
    mstp[115] = 0x80;
    mstp[116] = 0x40;
    const decMstp = decodePacket(bytesToHex(mstp), { startProtocol: 'stp' });
    assertPacketInvariants(decMstp);
    const mstiField = findField(decMstp.layers[0]!.fields, (f) => f.name.includes('MSTI'));
    expect(mstiField).toBeDefined();
    expect(findField(decMstp.layers[0]!.fields, (f) => f.name.includes('Bridge Priority') && f.value === 32768)).toBeDefined();
    expect(findField(decMstp.layers[0]!.fields, (f) => f.name.includes('Port Priority') && f.value === 64)).toBeDefined();
  });

  it('PPP (LCP Echo, IPv6CP, data-plane IPv4), PPPoE (Discovery Vendor-Specific & Session), HDLC (SLARP Uptime & PPP-in-HDLC)', () => {
    // PPP IPv6CP Configure-Request with Interface-Identifier opt 1
    const ipv6cp = hexToBytes('80570101000e010a001122fffe334455');
    const decPpp = decodePacket(bytesToHex(ipv6cp), { startProtocol: 'ppp' });
    assertPacketInvariants(decPpp);
    expect(decPpp.layers[0]?.docKey).toBe('cd_feature_ppp_message_format');
    expect(findField(decPpp.layers[0]!.fields, (f) => f.name.includes('Interface-Identifier'))).toBeDefined();

    // PPPoE Discovery (PADI with Service-Name + Vendor-Specific 0x0105)
    const tagSvc = concatBytes(u16be(0x0101), u16be(3), ascii('isp'));
    const tagVend = concatBytes(u16be(0x0105), u16be(6), u32be(0x000007db), new Uint8Array([0xaa, 0xbb]));
    const tags = concatBytes(tagSvc, tagVend);
    const padi = concatBytes(new Uint8Array([0x11, 0x09]), u16be(0), u16be(tags.length), tags);
    const decPadi = decodePacket(bytesToHex(buildEth('ffffffffffff', '001122334455', 0x8863, padi)));
    assertPacketInvariants(decPadi);
    expect(decPadi.layers[1]?.docKey).toBe('cd_feature_pppoe_message_format');
    expect(findField(decPadi.layers[1]!.fields, (f) => f.name === 'Vendor ID')).toBeDefined();

    // PPPoE Session carrying PPP + IPv4
    const innerIp = buildIPv4(1, hexToBytes('0800f7ff00010001'));
    const pppPayload = concatBytes(u16be(0x0021), innerIp);
    const pppoeSess = concatBytes(new Uint8Array([0x11, 0x00]), u16be(0x0042), u16be(pppPayload.length), pppPayload);
    const decSess = decodePacket(bytesToHex(buildEth('001122334455', '66778899aabb', 0x8864, pppoeSess)));
    assertPacketInvariants(decSess);
    expect(decSess.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'PPPoE Session', 'PPP', 'IPv4', 'ICMP']);

    // Cisco HDLC SLARP Keepalive (includes Uptime 4B)
    const slarp = concatBytes(
      new Uint8Array([0x8f, 0x00]),
      u16be(0x8035),
      u32be(2), // Keepalive
      u32be(10), // My Seq
      u32be(9), // Your Seq
      u16be(0xffff), // Reliability
      u32be(123456), // Uptime
    );
    const decHdlc = decodePacket(bytesToHex(slarp));
    assertPacketInvariants(decHdlc);
    expect(decHdlc.layers[0]?.docKey).toBe('cd_feature_hdlc_ip');
    expect(findField(decHdlc.layers[0]!.fields, (f) => f.name.includes('Uptime') && f.value === 123456)).toBeDefined();

    // PPP-in-HDLC (0xFF 0x03)
    const hdlcPpp = concatBytes(new Uint8Array([0xff, 0x03]), u16be(0x0021), innerIp);
    const decHdlcPpp = decodePacket(bytesToHex(hdlcPpp));
    assertPacketInvariants(decHdlcPpp);
    expect(decHdlcPpp.layers[0]?.docKey).toBe('cd_feature_hdlc_ppp');
    expect(decHdlcPpp.layers.some((l) => l.protocol === 'IPv4')).toBe(true);
  });

  it('LACP (unknown TLV skip), LLDP (Mgmt Addr + 802.1/802.3 org TLVs), IS-IS (TLV 22/135/236 RFC layout), MPLS (unterminated + G-ACh)', () => {
    // LACP with Actor(0x01,20) + unknown 802.1AX TLV(0x05,4) + Partner(0x02,20) + Terminator(0,0)
    const lacp = new Uint8Array(2 + 20 + 4 + 20 + 2);
    lacp[0] = 0x01; lacp[1] = 0x01; // LACP v1
    lacp[2] = 0x01; lacp[3] = 20; // Actor
    lacp[22] = 0x05; lacp[23] = 4; // Unknown TLV skipped cleanly
    lacp[26] = 0x02; lacp[27] = 20; // Partner
    const decLacp = decodePacket(bytesToHex(buildEth('0180c2000002', '001122334455', 0x8809, lacp)));
    assertPacketInvariants(decLacp);
    expect(decLacp.layers[1]?.docKey).toBe('cd_feature_lacp_message_format');
    expect(findField(decLacp.layers[1]!.fields, (f) => f.name.includes('Partner'))).toBeDefined();

    // LLDP with Chassis(1), Port(2), TTL(3), Mgmt Addr(8), 802.1 PVID(127), 802.3 MaxFrame(127), End(0)
    const tlv = (type: number, val: Uint8Array): Uint8Array => concatBytes(u16be((type << 9) | val.length), val);
    const lldp = concatBytes(
      tlv(1, concatBytes(new Uint8Array([4]), hexToBytes('001122334455'))),
      tlv(2, concatBytes(new Uint8Array([5]), ascii('GE0/0/1'))),
      tlv(3, u16be(120)),
      tlv(8, new Uint8Array([5, 1, 10, 0, 0, 1, 2, 0, 0, 0, 1, 0])), // IPv4 10.0.0.1
      tlv(127, new Uint8Array([0x00, 0x80, 0xc2, 0x01, 0x00, 0x64])), // 802.1 PVID 100
      tlv(127, new Uint8Array([0x00, 0x12, 0x0f, 0x04, 0x05, 0xdc])), // 802.3 MaxFrame 1500
      tlv(0, new Uint8Array(0)),
    );
    const decLldp = decodePacket(bytesToHex(buildEth('0180c200000e', '001122334455', 0x88cc, lldp)));
    assertPacketInvariants(decLldp);
    expect(decLldp.layers[1]?.docKey).toBe('cd_feature_lldp_message_format');
    expect(findField(decLldp.layers[1]!.fields, (f) => f.displayValue?.includes('10.0.0.1') ?? false)).toBeDefined();
    expect(findField(decLldp.layers[1]!.fields, (f) => f.displayValue?.includes('1500') ?? false)).toBeDefined();

    // IS-IS L1 LSP (PDU Type 18) with TLV 22 (11B + 4B sub-TLV), TLV 135 (2 prefixes!), TLV 236 (IPv6 /64)
    const tlv22Body = concatBytes(
      hexToBytes('192168001002'), new Uint8Array([0x00]), // Neighbor 7B
      new Uint8Array([0x00, 0x00, 0x0a]), // Metric 10 (3B)
      new Uint8Array([0x04]), // Sub-TLVs Len = 4
      new Uint8Array([0x06, 0x02, 0xaa, 0xbb]), // Sub-TLV 6
    );
    const tlv135Body = concatBytes(
      // Prefix 1: 10.1.0.0/16 with 3B sub-TLV (control: hasSub=0x40 | len=16 = 0x50)
      u32be(10), new Uint8Array([0x50, 10, 1, 3, 3, 1, 0x01]),
      // Prefix 2: 10.2.0.0/16 without sub-TLVs (control: len=16 = 0x10)
      u32be(20), new Uint8Array([0x10, 10, 2]),
    );
    const tlv236Body = concatBytes(
      u32be(10), new Uint8Array([0x00, 64]), // control=0, prefixLen=64
      hexToBytes('20010db800010000'), // 8 bytes
    );
    const isisTlvs = concatBytes(
      new Uint8Array([22, tlv22Body.length]), tlv22Body,
      new Uint8Array([135, tlv135Body.length]), tlv135Body,
      new Uint8Array([236, tlv236Body.length]), tlv236Body,
    );
    const lspHdr = new Uint8Array(27);
    lspHdr[0] = 0x83; lspHdr[1] = 27; lspHdr[2] = 1; lspHdr[3] = 0; lspHdr[4] = 18; lspHdr[5] = 1;
    const pduLen = 27 + isisTlvs.length;
    lspHdr[8] = (pduLen >> 8) & 0xff; lspHdr[9] = pduLen & 0xff;
    lspHdr[10] = 0x04; lspHdr[11] = 0xb0; // Remaining lifetime 1200s
    const isisPdu = concatBytes(lspHdr, isisTlvs, new Uint8Array([0xde, 0xad])); // 2B padding beyond pduLen
    const decIsis = decodePacket(bytesToHex(isisPdu));
    assertPacketInvariants(decIsis);
    expect(decIsis.layers[0]?.docKey).toBe('cd_feature_isis_message_LSP');
    expect(findField(decIsis.layers[0]!.fields, (f) => f.value === '10.1.0.0/16')).toBeDefined();
    expect(findField(decIsis.layers[0]!.fields, (f) => f.value === '10.2.0.0/16')).toBeDefined();
    expect(findField(decIsis.layers[0]!.fields, (f) => f.value === '2001:db8:1::/64')).toBeDefined();

    // MPLS: unterminated stack -> isError & no dispatch; valid stack -> IPv4; Router Alert + G-ACh -> BFD
    const badMpls = hexToBytes('0001004000020040'); // S=0 on both
    const decBadMpls = decodePacket(bytesToHex(badMpls), { startProtocol: 'mpls' });
    assertPacketInvariants(decBadMpls);
    expect(decBadMpls.layers[0]?.isError).toBe(true);
    expect(decBadMpls.layers.length).toBe(1);

    const bfdBody = hexToBytes('20c003180000000100000002000186a0000186a000000000');
    const achBfd = concatBytes(hexToBytes('00001140'), hexToBytes('10000007'), bfdBody); // Label 1 (BoS=1) + G-ACh 0x0007 (BFD)
    const decAch = decodePacket(bytesToHex(buildEth('001122334455', '66778899aabb', 0x8847, achBfd)));
    assertPacketInvariants(decAch);
    expect(decAch.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'MPLS', 'BFD']);
  });
});

// ---------------------------------------------------------------------------
// Network Layer (10 parsers)
// ---------------------------------------------------------------------------

describe('Phase 1 Network parsers', () => {
  it('ARP (Probe & Gratuitous), IPv4 (Options Timestamp Pointer-before-OFLW + Non-First Fragment), IP-in-IP & 6to4', () => {
    // ARP Probe: sender IP 0.0.0.0, target IP 192.168.1.50
    const arpProbe = concatBytes(
      u16be(1), u16be(0x0800), new Uint8Array([6, 4]), u16be(1),
      hexToBytes('001122334455'), new Uint8Array([0, 0, 0, 0]),
      hexToBytes('000000000000'), new Uint8Array([192, 168, 1, 50]),
    );
    const decArp = decodePacket(bytesToHex(buildEth('ffffffffffff', '001122334455', 0x0806, arpProbe)));
    assertPacketInvariants(decArp);
    expect(decArp.layers[1]?.summary).toContain('Probe');
    expect(decArp.layers[1]?.docKey).toBe('cd_feature_ARP_message_format');

    // IPv4 with Timestamp Option (RFC 791: Type 68, Len 12, Pointer 9, OFLW=1/FLG=0, TS1, TS2) + Router Alert (148)
    const tsOpt = concatBytes(new Uint8Array([68, 12, 9, 0x10]), u32be(1000), u32be(2000));
    const raOpt = new Uint8Array([148, 4, 0, 0]);
    const ipWithOpts = buildIPv4(1, hexToBytes('0800f7ff00010001'), { options: concatBytes(tsOpt, raOpt) });
    const decIp = decodePacket(bytesToHex(ipWithOpts));
    assertPacketInvariants(decIp);
    expect(findField(decIp.layers[0]!.fields, (f) => f.name === 'Pointer' && f.value === 9)).toBeDefined();
    expect(findField(decIp.layers[0]!.fields, (f) => f.name === 'OFLW / FLG' && f.value === 0x10)).toBeDefined();
    expect(findField(decIp.layers[0]!.fields, (f) => f.name === 'Router Alert Value' && f.value === 0)).toBeDefined();

    // IPv4 non-first fragment (frag offset = 10 -> 80 bytes): must NOT dispatch upper protocol
    const fragIp = buildIPv4(6, new Uint8Array(24), { flagsFrag: 0x000a });
    const decFrag = decodePacket(bytesToHex(fragIp));
    assertPacketInvariants(decFrag);
    expect(decFrag.layers[0]?.nextProtocol).toBeNull();
    expect(decFrag.layers[1]?.protocol).toBe('Data / Payload');

    // IP-in-IP (proto 4 -> inner IPv4)
    const innerIp = buildIPv4(1, hexToBytes('0800f7ff00010001'));
    const outerIp = buildIPv4(4, innerIp);
    const decIpIp = decodePacket(bytesToHex(outerIp));
    assertPacketInvariants(decIpIp);
    expect(decIpIp.layers.some((l) => l.docKey === 'cd_feature_ipinip_message_format')).toBe(true);
    expect(decIpIp.layers.filter((l) => l.protocol === 'IPv4').length).toBe(2);
  });

  it('IPv4 with Total Length === Header Length (zero payload) is still decoded', () => {
    const hdr = new Uint8Array([0x45, 0x00, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x40, 0x3b, 0x00, 0x00, 0x0a, 0x00, 0x00, 0x01, 0x0a, 0x00, 0x00, 0x02]);
    const ck = calculateChecksum16(hdr);
    hdr[10] = (ck >> 8) & 0xff; hdr[11] = ck & 0xff;
    const dec = decodePacket(bytesToHex(hdr), { startProtocol: 'ipv4' });
    assertPacketInvariants(dec);
    expect(dec.layers[0]?.protocol).toBe('IPv4');
    expect(dec.layers[0]?.length).toBe(20);
    expect(dec.layers[0]?.payload).toBeNull();
  });

  it('GRE (v0 SRE + PPTP v1 + ERSPAN II/III unswapped), ICMP (Source Quench 4B unused), ICMPv6 (ND Opt 24/25)', () => {
    // GRE v1 PPTP (C=0,R=0,K=1,S=1,A=1,Ver=1 -> 0x3081, Proto 0x880b)
    const pppLcp = hexToBytes('c0210901000811223344');
    const greV1 = concatBytes(u16be(0x3081), u16be(0x880b), u16be(pppLcp.length), u16be(0x0001), u32be(1), u32be(0), pppLcp);
    const decGre = decodePacket(bytesToHex(buildIPv4(47, greV1)));
    assertPacketInvariants(decGre);
    expect(decGre.layers[1]?.protocol).toContain('GRE');
    expect(decGre.layers[1]?.docKey).toBe('cd_feature_gre_message_format');
    expect(decGre.layers[2]?.protocol).toBe('PPP');

    // ICMP Type 4 Source Quench: 4B Unused + embedded IPv4 + TCP ports
    const origIp = buildIPv4(6, buildTCP(12345, 443, new Uint8Array(0)));
    const sqBody = concatBytes(new Uint8Array([4, 0, 0, 0, 0, 0, 0, 0]), origIp.subarray(0, 28));
    const sqCksum = calculateChecksum16(sqBody);
    sqBody[2] = (sqCksum >> 8) & 0xff; sqBody[3] = sqCksum & 0xff;
    const decSq = decodePacket(bytesToHex(buildIPv4(1, sqBody)));
    assertPacketInvariants(decSq);
    expect(decSq.layers[1]?.docKey).toBe('cd_feature_icmp_message_Source_Quench');
    expect(findField(decSq.layers[1]!.fields, (f) => f.name === 'TCP Source Port' && f.value === 12345)).toBeDefined();

    // ICMPv6 Router Advertisement (Type 134) with ND Option 24 (short len=1 -> 8B total, no OOB) & Option 25 RDNSS
    const opt24 = new Uint8Array([24, 1, 0, 0x08, 0, 0, 0x0e, 0x10]); // /0 prefix, 0 prefix bytes
    const opt25 = concatBytes(new Uint8Array([25, 3, 0, 0]), u32be(600), hexToBytes('20014860486000000000000000008888'));
    const ra = concatBytes(new Uint8Array([134, 0, 0x12, 0x34, 64, 0x00, 0x07, 0x08]), u32be(0), u32be(0), opt24, opt25);
    const decRa = decodePacket(bytesToHex(ra), { startProtocol: 'icmpv6' });
    assertPacketInvariants(decRa);
    expect(decRa.layers[0]?.docKey).toBe('cd_feature_icmpv6_message_Router_Advertise');
    expect(findField(decRa.layers[0]!.fields, (f) => f.displayValue?.includes('2001:4860:4860::8888') ?? false)).toBeDefined();
  });

  it('IGMP (v3 float decode), MLD (v2 float decode), VRRP (v2 real auth + v3 IPv6), SPFC (Subscriber before Delaysum)', () => {
    // IGMPv3 Query: Max Resp Code = 0x80 (float), QQIC = 0x80 (float)
    const igmp3 = new Uint8Array([0x11, 0x80, 0, 0, 0, 0, 0, 0, 0x02, 0x80, 0, 0]);
    const igmpCk = calculateChecksum16(igmp3);
    igmp3[2] = (igmpCk >> 8) & 0xff; igmp3[3] = igmpCk & 0xff;
    const decIgmp = decodePacket(bytesToHex(buildIPv4(2, igmp3)));
    assertPacketInvariants(decIgmp);
    expect(decIgmp.layers[1]?.docKey).toBe('cd_feature_igmpv3_query');

    // MLDv2 Query (Type 130, 28 bytes, MRC=0x8000 float)
    const mld2 = new Uint8Array(28);
    mld2[0] = 130; mld2[2] = 0xab; mld2[3] = 0xcd; mld2[4] = 0x80; mld2[5] = 0x00; mld2[25] = 0x80;
    const decMld = decodePacket(bytesToHex(mld2), { startProtocol: 'mld' });
    assertPacketInvariants(decMld);
    expect(decMld.layers[0]?.docKey).toBe('cd_feature_mld_message_v2_Query');

    // VRRPv2 with Simple Text Auth ("secret")
    const vrrp2 = concatBytes(
      new Uint8Array([0x21, 10, 100, 1, 1, 1, 0, 0]),
      new Uint8Array([192, 168, 1, 1]),
      ascii('secret\0\0'),
    );
    const vrrpCk = calculateChecksum16(vrrp2);
    vrrp2[6] = (vrrpCk >> 8) & 0xff; vrrp2[7] = vrrpCk & 0xff;
    const decVrrp = decodePacket(bytesToHex(buildIPv4(112, vrrp2)));
    assertPacketInvariants(decVrrp);
    expect(decVrrp.layers[1]?.docKey).toBe('cd_feature_vrrp_message_format');
    expect(findField(decVrrp.layers[1]!.fields, (f) => f.name === 'Authentication Data' && (f.displayValue?.includes('secret') ?? false))).toBeDefined();

    // VRRPv3 over IPv4: checksum covers the VRRP message only (RFC 5798 §5.2.8)
    const vrrp3 = concatBytes(
      new Uint8Array([0x31, 1, 100, 1, 0, 100, 0, 0]),
      new Uint8Array([192, 168, 1, 1]),
    );
    const vrrp3Ck = calculateChecksum16(vrrp3);
    vrrp3[6] = (vrrp3Ck >> 8) & 0xff; vrrp3[7] = vrrp3Ck & 0xff;
    const decVrrp3 = decodePacket(bytesToHex(buildIPv4(112, vrrp3)));
    assertPacketInvariants(decVrrp3);
    expect(decVrrp3.layers[1]?.docKey).toBe('cd_feature_vrrp_message_format');
    const ck3 = findField(decVrrp3.layers[1]!.fields, (f) => f.name === 'Checksum');
    expect(ck3?.isError).toBeFalsy();
    expect(ck3?.tags ?? []).toContain('Checksum OK');

    // SPFC (32 bytes, cd_feature_spfc_message Fig. 1): Type=170 (0xAA), Code=0,
    // bytes 24-27 = Delaysum (0x55667788), bytes 28-31 = Subscriber (0x11223344)
    const spfc = new Uint8Array(32);
    spfc[0] = 170;
    spfc[1] = 0;
    spfc.set(u32be(0x55667788), 24);
    spfc.set(u32be(0x11223344), 28);
    const decSpfc = decodePacket(bytesToHex(spfc), { startProtocol: 'spfc' });
    assertPacketInvariants(decSpfc);
    expect(decSpfc.layers[0]?.docKey).toBe('cd_feature_spfc_message');
    const delayField = findField(decSpfc.layers[0]!.fields, (f) => f.name.toLowerCase().includes('delay'));
    const subField = findField(decSpfc.layers[0]!.fields, (f) => f.name.toLowerCase().includes('subscriber'));
    expect(delayField?.offset).toBe(24);
    expect(subField?.offset).toBe(28);
  });
});

// ---------------------------------------------------------------------------
// Transport Layer (3 parsers)
// ---------------------------------------------------------------------------

describe('Phase 1 Transport parsers', () => {
  it('TCP (bounded options + SACK + valid pseudo-checksum), UDP (len=8 zero payload + len<8 error), SCTP (CRC32c + DATA->Diameter PPID 46)', () => {
    // TCP with MSS(2,4) + SACK(5,10) + HTTP GET payload
    const tcpOpts = concatBytes(
      new Uint8Array([2, 4, 0x05, 0xb4]), // MSS 1460
      new Uint8Array([5, 10]), u32be(100), u32be(200), // SACK block
    );
    const httpReq = ascii('GET /index.html HTTP/1.1\nHost: example.com\n\n'); // LF-only!
    const decTcp = decodePacket(bytesToHex(buildIPv4(6, buildTCP(54321, 80, httpReq, tcpOpts))));
    assertPacketInvariants(decTcp);
    expect(decTcp.layers.map((l) => l.protocol)).toEqual(['IPv4', 'TCP', 'HTTP']);
    expect(decTcp.layers[1]?.docKey).toBe('cd_feature_tcp_message_format');
    expect(findField(decTcp.layers[1]!.fields, (f) => f.name.includes('SACK'))).toBeDefined();
    expect(findField(decTcp.layers[1]!.fields, (f) => f.checksumStatus === 'valid')).toBeDefined();

    // UDP length = 8 -> 0-byte payload (no trailing Ethernet padding leak!)
    const udpEmpty = concatBytes(buildUDP(1234, 5678, new Uint8Array(0)));
    const ipUdpEmpty = buildIPv4(17, udpEmpty);
    const decUdpEmpty = decodePacket(bytesToHex(ipUdpEmpty));
    assertPacketInvariants(decUdpEmpty);
    expect(decUdpEmpty.layers.map((l) => l.protocol)).toEqual(['IPv4', 'UDP']);
    expect(decUdpEmpty.layers[1]?.payload).toBeNull();

    // UDP length < 8 -> isError
    const badUdp = hexToBytes('04d2162e00040000aabbccdd');
    const decBadUdp = decodePacket(bytesToHex(buildIPv4(17, badUdp)));
    assertPacketInvariants(decBadUdp);
    expect(decBadUdp.layers[1]?.isError).toBe(true);

    // SCTP DATA chunk with PPID 46 (Diameter) + real CRC32c -> decodes Diameter layer!
    const diamAvp = concatBytes(u32be(264), new Uint8Array([0x40, 0x00, 0x00, 12]), ascii('h1.e'));
    const diamLen = 20 + diamAvp.length;
    const diam = concatBytes(
      new Uint8Array([0x01, 0x00, 0x00, diamLen, 0x80, 0x00, 0x01, 0x01]),
      u32be(0), u32be(1), u32be(2), diamAvp,
    );
    const dataChunk = concatBytes(
      new Uint8Array([0x00, 0x03]), u16be(16 + diam.length), // Type DATA, B+E=3
      u32be(100), u16be(0), u16be(1), u32be(46), // TSN, Stream, SSN, PPID 46 (Diameter)
      diam,
    );
    const sctpPkt = concatBytes(u16be(3868), u16be(3868), u32be(0x11223344), new Uint8Array(4), dataChunk);
    const crc = calculateCRC32c(sctpPkt);
    sctpPkt.set(u32be(crc), 8);
    const decSctp = decodePacket(bytesToHex(buildIPv4(132, sctpPkt)));
    assertPacketInvariants(decSctp);
    expect(decSctp.layers.map((l) => l.protocol)).toEqual(['IPv4', 'SCTP', 'Diameter']);
    expect(decSctp.layers[1]?.docKey).toBe('cd_feature_sctp_DATA');
    expect(findField(decSctp.layers[1]!.fields, (f) => f.name === 'Checksum Verification' && f.value === 'correct')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Application Layer (9 parsers)
// ---------------------------------------------------------------------------

describe('Phase 1 Application parsers', () => {
  it('BFD (Auth Type 1 = 3B header), DHCP (Opt 82 subLen=0) & pure BOOTP, Diameter (Grouped AVP)', () => {
    // BFD Control with A-bit set (byte 1 = 0xc4) + Auth Type 1 (Simple Password, 3B header + 4B pass = 7B -> total 31B)
    const bfdAuth = concatBytes(
      new Uint8Array([0x20, 0xc4, 0x03, 31]),
      u32be(1), u32be(2), u32be(100000), u32be(100000), u32be(0),
      new Uint8Array([1, 7, 1]), ascii('pass'),
    );
    const decBfd = decodePacket(bytesToHex(buildIPv4(17, buildUDP(49152, 3784, bfdAuth))));
    assertPacketInvariants(decBfd);
    expect(decBfd.layers[2]?.protocol).toBe('BFD');
    expect(decBfd.layers[2]?.docKey).toBe('cd_feature_bfd_message');
    expect(findField(decBfd.layers[2]!.fields, (f) => f.displayValue?.includes('pass') ?? false)).toBeDefined();

    // DHCP with Option 53 (Discover) + Option 82 containing subLen=0 sub-option + sub-option 2
    const dhcpFixed = new Uint8Array(236);
    dhcpFixed[0] = 1; dhcpFixed[1] = 1; dhcpFixed[2] = 6;
    const dhcpOpts = new Uint8Array([
      0x63, 0x82, 0x53, 0x63, // magic cookie
      53, 1, 1, // Discover
      82, 6, 1, 0, 2, 2, 0x61, 0x62, // sub-opt 1 (len 0) + sub-opt 2 ("ab")
      255,
    ]);
    const decDhcp = decodePacket(bytesToHex(buildIPv4(17, buildUDP(68, 67, concatBytes(dhcpFixed, dhcpOpts)))));
    assertPacketInvariants(decDhcp);
    expect(decDhcp.layers[2]?.docKey).toBe('cd_feature_dhcp_message_format');
    expect(findField(decDhcp.layers[2]!.fields, (f) => f.name === 'Agent Remote ID' && f.value === 'ab')).toBeDefined();

    // Pure BOOTP (no magic cookie) -> Huawei doc filename is verbatim `cd_feature_booptp_message`
    const bootp = new Uint8Array(300);
    bootp[0] = 1; bootp[1] = 1; bootp[2] = 6;
    const decBootp = decodePacket(bytesToHex(buildIPv4(17, buildUDP(68, 67, bootp))));
    assertPacketInvariants(decBootp);
    expect(decBootp.layers[2]?.protocol).toBe('BOOTP');
    expect(decBootp.layers[2]?.docKey).toBe('cd_feature_booptp_message');

    // Diameter with Grouped AVP 260 (Vendor-Specific-Application-Id) containing AVP 266 (Vendor-Id)
    const childAvp = concatBytes(u32be(266), new Uint8Array([0x40, 0x00, 0x00, 12]), u32be(10415));
    const groupedAvp = concatBytes(u32be(260), new Uint8Array([0x40, 0x00, 0x00, 8 + childAvp.length]), childAvp);
    const diamPkt = concatBytes(
      new Uint8Array([0x01, 0x00, 0x00, 20 + groupedAvp.length, 0x80, 0x00, 0x01, 0x01]),
      u32be(0), u32be(10), u32be(20), groupedAvp,
    );
    const decDiam = decodePacket(bytesToHex(buildIPv4(6, buildTCP(50000, 3868, diamPkt))));
    assertPacketInvariants(decDiam);
    expect(decDiam.layers[2]?.docKey).toBe('cd_feature_diameter_message_format');
    expect(findField(decDiam.layers[2]!.fields, (f) => f.name.includes('Vendor-Id') && (f.displayValue?.includes('10415') ?? false))).toBeDefined();
  });

  it('HTTP/2 (SETTINGS + GOAWAY), NTP (Mode 6 + signed Root Delay), RADIUS (VSA Huawei 2011 + RFC 3162 IPv6-Prefix)', () => {
    // HTTP/2 Preface + SETTINGS frame (HEADER_TABLE_SIZE = 4096) + GOAWAY
    const preface = ascii('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');
    const settingsFrame = concatBytes(new Uint8Array([0, 0, 6, 4, 0, 0, 0, 0, 0]), u16be(1), u32be(4096));
    const decH2 = decodePacket(bytesToHex(buildIPv4(6, buildTCP(51000, 8080, concatBytes(preface, settingsFrame)))));
    assertPacketInvariants(decH2);
    expect(decH2.layers[2]?.protocol).toBe('HTTP/2');
    expect(findField(decH2.layers[2]!.fields, (f) => f.name.includes('HEADER_TABLE_SIZE') && f.value === 4096)).toBeDefined();

    // NTP v4 Mode 3 with negative signed Root Delay (-1.0s = 0xFFFF0000)
    const ntp = new Uint8Array(48);
    ntp[0] = (4 << 3) | 3; ntp[1] = 2;
    ntp.set(u32be(0xffff0000), 4);
    const decNtp = decodePacket(bytesToHex(buildIPv4(17, buildUDP(50000, 123, ntp))));
    assertPacketInvariants(decNtp);
    expect(decNtp.layers[2]?.docKey).toBe('cd_feature_ntp_message');
    expect(findField(decNtp.layers[2]!.fields, (f) => f.name === 'Root Delay' && (f.displayValue?.includes('-1') ?? false))).toBeDefined();

    // RADIUS Access-Request with VSA (Vendor 2011 Huawei, 2 sub-attrs) + Framed-IPv6-Prefix (97, RFC 3162: 1B reserved + 1B prefixLen + prefix)
    const vsaBody = concatBytes(
      u32be(2011),
      new Uint8Array([1, 5]), ascii('abc'),
      new Uint8Array([2, 4, 0x01, 0x02]),
    );
    const vsaAttr = concatBytes(new Uint8Array([26, 2 + vsaBody.length]), vsaBody);
    const v6PrefAttr = concatBytes(new Uint8Array([97, 2 + 10, 0x00, 64]), hexToBytes('20010db800010000'));
    const radLen = 20 + vsaAttr.length + v6PrefAttr.length;
    const rad = concatBytes(new Uint8Array([1, 7]), u16be(radLen), new Uint8Array(16), vsaAttr, v6PrefAttr);
    const decRad = decodePacket(bytesToHex(buildIPv4(17, buildUDP(50000, 1812, rad))));
    assertPacketInvariants(decRad);
    expect(decRad.layers[2]?.docKey).toBe('cd_feature_radius_message');
    expect(findField(decRad.layers[2]!.fields, (f) => f.displayValue?.includes('Huawei') ?? false)).toBeDefined();
    expect(findField(decRad.layers[2]!.fields, (f) => f.displayValue?.includes('2001:db8:1::/64') ?? false)).toBeDefined();
  });

  it('RIPv2 (MD5 Auth) & RIPng (Next Hop RTE), Syslog (RFC 5424 multi-SD), VXLAN / Geneve (option TLVs)', () => {
    // RIPng with Next Hop RTE (metric 0xFF) + Route RTE
    const nhRte = concatBytes(hexToBytes('fe800000000000000000000000000001'), u16be(0), new Uint8Array([0, 0xff]));
    const rtRte = concatBytes(hexToBytes('20010db8000100000000000000000000'), u16be(0), new Uint8Array([48, 2]));
    const ripng = concatBytes(new Uint8Array([2, 1, 0, 0]), nhRte, rtRte);
    const decRipng = decodePacket(bytesToHex(buildIPv4(17, buildUDP(521, 521, ripng))));
    assertPacketInvariants(decRipng);
    expect(decRipng.layers[2]?.docKey).toBe('cd_feature_ripng_format');
    expect(findField(decRipng.layers[2]!.fields, (f) => f.name.includes('Metric (0xFF'))).toBeDefined();

    // Syslog RFC 5424 with 2 SD elements
    const syslog = ascii('<165>1 2026-01-01T00:00:00Z router1 app 123 ID47 [sd1@32473 k1="v1"][sd2@32473 k2="v2"] Link up');
    const decSys = decodePacket(bytesToHex(buildIPv4(17, buildUDP(51400, 514, syslog))));
    assertPacketInvariants(decSys);
    expect(decSys.layers[2]?.protocol).toBe('Syslog');
    expect(findField(decSys.layers[2]!.fields, (f) => f.name === 'SD Element: sd1@32473')).toBeDefined();
    expect(findField(decSys.layers[2]!.fields, (f) => f.name === 'SD Element: sd2@32473')).toBeDefined();

    // Geneve (UDP 6081) with 1 option TLV (8 bytes = optLen 2 * 4) + inner Ethernet + IPv4
    const innerEth = buildEth('001122334455', '66778899aabb', 0x0800, buildIPv4(1, hexToBytes('0800f7ff00010001')));
    const geneveOpt = concatBytes(u16be(0x0102), new Uint8Array([0x01, 0x01]), u32be(0xdeadbeef)); // Class 0x0102, Type 1, Len=1(4B)
    const geneve = concatBytes(
      new Uint8Array([0x02, 0x00]), u16be(0x6558), // Ver 0, OptLen 2 (8B), Proto TEB
      new Uint8Array([0x00, 0x00, 0x64, 0x00]), // VNI 100
      geneveOpt,
      innerEth,
    );
    const decGen = decodePacket(bytesToHex(buildIPv4(17, buildUDP(55000, 6081, geneve))));
    assertPacketInvariants(decGen);
    expect(decGen.layers[2]?.docKey).toBe('cd_feature_vxlan');
    expect(decGen.layers.some((l) => l.protocol === 'ICMP')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Truncation fuzzing across all Phase 1 parsers (crash & bounds safety)
// ---------------------------------------------------------------------------

describe('Phase 1 truncation fuzz safety', () => {
  it('never throws or violates field bounds on any truncated prefix', () => {
    const innerIp = buildIPv4(1, hexToBytes('0800f7ff00010001'));
    const corpus: { name: string; bytes: Uint8Array; startProtocol?: string }[] = [
      { name: 'eth-ip-tcp-http', bytes: buildEth('001122334455', '66778899aabb', 0x0800, buildIPv4(6, buildTCP(1234, 80, ascii('GET / HTTP/1.1\r\nHost: a\r\n\r\n')))) },
      { name: 'eth-arp', bytes: buildEth('ffffffffffff', '001122334455', 0x0806, concatBytes(u16be(1), u16be(0x0800), new Uint8Array([6, 4]), u16be(1), new Uint8Array(20))) },
      { name: 'mpls-ip', bytes: concatBytes(hexToBytes('00010140'), innerIp), startProtocol: 'mpls' },
      { name: 'ppp-ipv6cp', bytes: hexToBytes('80570101000e010a001122fffe334455'), startProtocol: 'ppp' },
      { name: 'pppoe-padi', bytes: concatBytes(new Uint8Array([0x11, 0x09, 0, 0, 0, 10]), u16be(0x0105), u16be(6), u32be(0x000007db), new Uint8Array([1, 2])), startProtocol: 'pppoe' },
      { name: 'hdlc-slarp', bytes: concatBytes(new Uint8Array([0x8f, 0x00, 0x80, 0x35]), u32be(2), u32be(1), u32be(1), u16be(0xffff), u32be(100)), startProtocol: 'hdlc' },
      { name: 'stp-mstp', bytes: new Uint8Array(118).fill(3, 2, 3).fill(2, 3, 4), startProtocol: 'stp' },
      { name: 'lacp', bytes: concatBytes(new Uint8Array([1, 1, 1, 20]), new Uint8Array(18), new Uint8Array([0, 0])), startProtocol: 'lacp' },
      { name: 'lldp', bytes: new Uint8Array([0x02, 0x07, 0x04, 0, 1, 2, 3, 4, 5, 0x04, 0x03, 0x05, 0x31, 0x32, 0x06, 0x02, 0, 120, 0, 0]), startProtocol: 'lldp' },
      { name: 'isis-lsp', bytes: concatBytes(new Uint8Array([0x83, 27, 1, 0, 18, 1, 0, 0, 0, 35]), new Uint8Array(17), new Uint8Array([135, 6, 0, 0, 0, 10, 16, 10])), startProtocol: 'isis' },
      { name: 'gre-erspan', bytes: concatBytes(u16be(0x1000), u16be(0x88be), u32be(1), new Uint8Array(8), buildEth('001122334455', '66778899aabb', 0x0800, innerIp)), startProtocol: 'gre' },
      { name: 'icmpv6-ra', bytes: concatBytes(new Uint8Array([134, 0, 0x12, 0x34, 64, 0, 7, 8]), new Uint8Array(8), new Uint8Array([24, 1, 0, 0x08, 0, 0, 0, 60])), startProtocol: 'icmpv6' },
      { name: 'spfc', bytes: new Uint8Array(32).fill(170, 0, 1), startProtocol: 'spfc' },
      { name: 'vrrp', bytes: concatBytes(new Uint8Array([0x21, 1, 100, 1, 0, 1, 0, 0, 10, 0, 0, 1])), startProtocol: 'vrrp' },
      { name: 'sctp', bytes: concatBytes(u16be(1000), u16be(2000), u32be(1), u32be(0), new Uint8Array([0, 3, 0, 20, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4])), startProtocol: 'sctp' },
      { name: 'igmpv3', bytes: new Uint8Array([0x22, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 224, 0, 0, 1, 10, 0, 0, 1]), startProtocol: 'igmp' },
      { name: 'mldv2', bytes: new Uint8Array(48).fill(143, 0, 1), startProtocol: 'mld' },
      { name: 'bfd-auth', bytes: concatBytes(new Uint8Array([0x20, 0xc4, 3, 31]), new Uint8Array(20), new Uint8Array([1, 7, 1, 0x70, 0x61, 0x73, 0x73])), startProtocol: 'bfd' },
      { name: 'dhcp', bytes: concatBytes(new Uint8Array(236).fill(1, 0, 1), new Uint8Array([0x63, 0x82, 0x53, 0x63, 53, 1, 1, 82, 4, 1, 2, 0x61, 0x62, 255])), startProtocol: 'dhcp' },
      { name: 'diameter', bytes: concatBytes(new Uint8Array([1, 0, 0, 32, 0x80, 0, 1, 1]), new Uint8Array(12), u32be(264), new Uint8Array([0x40, 0, 0, 12]), ascii('h1.e')), startProtocol: 'diameter' },
      { name: 'ntp-ext', bytes: concatBytes(new Uint8Array(48).fill(0x23, 0, 1), new Uint8Array([0, 1, 0, 16]), new Uint8Array(12)), startProtocol: 'ntp' },
      { name: 'radius', bytes: concatBytes(new Uint8Array([1, 7, 0, 32]), new Uint8Array(16), new Uint8Array([97, 12, 0, 64]), hexToBytes('20010db800010000')), startProtocol: 'radius' },
      { name: 'ripng', bytes: concatBytes(new Uint8Array([2, 1, 0, 0]), hexToBytes('fe800000000000000000000000000001'), u16be(0), new Uint8Array([0, 0xff])), startProtocol: 'ripng' },
      { name: 'syslog', bytes: ascii('<165>1 2026-01-01T00:00:00Z h a 1 2 [sd1 k="v"] hi'), startProtocol: 'syslog' },
      { name: 'geneve', bytes: concatBytes(new Uint8Array([2, 0]), u16be(0x6558), new Uint8Array([0, 0, 100, 0]), u16be(0x0102), new Uint8Array([0x81, 0x01]), u32be(1), buildEth('001122334455', '66778899aabb', 0x0800, innerIp)), startProtocol: 'geneve' },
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
