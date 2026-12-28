/**
 * Audit phase 4 regression tests - IS-IS SR / BIERv6 helper wire formats and
 * TLV 237 / 222 wiring.
 *
 * Covers:
 *  - TLV 149 SID/Label Binding (RFC 8667 2.4): Flags/RESERVED/Range(2)/
 *    PrefixLen/prefix/sub-TLVs, F=Address-Family (IPv4/IPv6), no W flag.
 *  - TLV 27 SRv6 Locator (RFC 9352 7.1): MTID|Metric|Flags|Algorithm|LocSize|
 *    Locator|Sub-TLV-len|Sub-TLVs and End SID(5) with sub-sub-TLV-len.
 *  - End.X SID(43) / LAN End.X SID(44) (RFC 9352 8.1/8.2): 44 neighbour first,
 *    Flags|Algorithm|Weight|Behavior|SID|Sub-sub-TLV-len|sub-sub-TLVs.
 *  - TLV 242 Router Capability flags (S=0x01, D=0x02) + SRv6 Capabilities
 *    sub-TLV 25 (2-octet flags, O=0x4000).
 *  - BIER Info Sub-TLV 32 sub-sub-TLV 6: MAX SI | BSL(high nibble) +
 *    BIFT-ID(20 bits), no BFR-Prefix; longer lengths ignore trailing bytes.
 *  - TLV 237 (MT-ID + IPv6 reachability) and TLV 222 (MT-ID + IS reachability)
 *    routed through the prefix / adjacency handlers and SR / BIER docKeyHints.
 *  - Absolute field offsets for every value field (value base = TLV start + 2).
 *  - Truncation fuzz over every prefix length of every fixture.
 */
import { describe, expect, it } from 'vitest';
import { bytesToHex, decodePacket, hexToBytes } from '../engine';
import type { DecodedPacket, ParsedField } from '../engine';
import '../parsers';

// ---------------------------------------------------------------------------
// Wire builders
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

function u32be(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function tlv(type: number, value: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([type, value.length]), value);
}

/** L1 LSP (PDU type 18) with a 27-byte header; TLV area starts at byte 27. */
function buildLsp(...tlvs: Uint8Array[]): Uint8Array {
  const body = concatBytes(...tlvs);
  const hdr = new Uint8Array(27);
  hdr[0] = 0x83;
  hdr[1] = 27;
  hdr[2] = 1;
  hdr[3] = 0;
  hdr[4] = 18;
  hdr[5] = 1;
  const pduLen = 27 + body.length;
  hdr[8] = (pduLen >> 8) & 0xff;
  hdr[9] = pduLen & 0xff;
  hdr[10] = 0x04;
  hdr[11] = 0xb0; // Remaining lifetime 1200s
  return concatBytes(hdr, body);
}

function decodeIsis(bytes: Uint8Array): DecodedPacket {
  return decodePacket(bytesToHex(bytes), { startProtocol: 'isis' });
}

// ---------------------------------------------------------------------------
// Field lookup / invariants
// ---------------------------------------------------------------------------

function findField(fields: ParsedField[] | undefined, predicate: (f: ParsedField) => boolean): ParsedField | undefined {
  if (!fields) return undefined;
  for (const f of fields) {
    if (predicate(f)) return f;
    if (f.children) {
      const hit = findField(f.children, predicate);
      if (hit) return hit;
    }
  }
  return undefined;
}

function mustFind(fields: ParsedField[] | undefined, predicate: (f: ParsedField) => boolean, label: string): ParsedField {
  const field = findField(fields, predicate);
  expect(field, 'missing field: ' + label).toBeDefined();
  return field!;
}

function byName(fields: ParsedField[] | undefined, name: string): ParsedField {
  return mustFind(fields, (f) => f.name === name, name);
}

/** Children of a parsed field, or an empty list when it has none. */
function childrenOf(field: ParsedField): ParsedField[] {
  return field.children ?? [];
}

function layerFields(decoded: DecodedPacket): ParsedField[] {
  expect(decoded.error).toBeFalsy();
  const layer = decoded.layers[0];
  expect(layer, 'expected an IS-IS layer').toBeDefined();
  expect(layer!.protocol).toBe('IS-IS');
  return layer!.fields;
}

/** Top-level TLV field on the IS-IS layer (name = 'TLV: <ISIS_TLV_NAMES entry>'). */
function getTlv(fields: ParsedField[], name: string): ParsedField {
  const field = fields.find((f) => f.name.startsWith('TLV:') && f.name.includes(name));
  expect(field, 'missing TLV: ' + name).toBeDefined();
  return field!;
}

function assertInvariants(decoded: DecodedPacket, label: string): void {
  expect(decoded.error, label + ' error').toBeFalsy();
  expect(decoded.layers.length, label + ' layers').toBeGreaterThan(0);
  for (const layer of decoded.layers) {
    expect(layer.offset, label + ' layer offset').toBeGreaterThanOrEqual(0);
    expect(layer.length, label + ' layer length').toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, label + ' layer end').toBeLessThanOrEqual(decoded.rawBytes.length);
    const check = (fields: ParsedField[]): void => {
      for (const f of fields) {
        expect(f.offset, label + ' > ' + f.name + ' offset').toBeGreaterThanOrEqual(0);
        expect(f.length, label + ' > ' + f.name + ' length').toBeGreaterThanOrEqual(0);
        expect(f.offset + f.length, label + ' > ' + f.name + ' end').toBeLessThanOrEqual(decoded.rawBytes.length);
        if (f.displayValue !== undefined) {
          expect(f.displayValue, label + ' > ' + f.name + ' display undefined').not.toContain('undefined');
          expect(f.displayValue, label + ' > ' + f.name + ' display NaN').not.toContain('NaN');
          expect(f.displayValue, label + ' > ' + f.name + ' display 0x0x').not.toContain('0x0x');
        }
        if (f.children) check(f.children);
      }
    };
    check(layer.fields);
  }
}

// ---------------------------------------------------------------------------
// Fixtures (LSP value base = 27 + 2 = 29 for the first TLV)
// ---------------------------------------------------------------------------

// ---- TLV 149: IPv4 mapping, flags M/S/D/A = 0x78 (F=0), Range 4, /32 prefix,
// Prefix-SID sub-TLV (type 3, len 6) with SID index 1.
const TLV149_IPV4_LSP = buildLsp(
  tlv(
    149,
    concatBytes(
      new Uint8Array([0x78, 0x00]), // Flags + RESERVED
      u16be(4), // Range
      new Uint8Array([32]), // Prefix Length
      hexToBytes('c0000201'), // 192.0.2.1
      tlv(3, concatBytes(new Uint8Array([0x40, 0x00]), u32be(1))), // Prefix-SID: N flag, algo 0, index 1
    ),
  ),
);

// ---- TLV 149: IPv6 mirror binding, flags F+M = 0xC0, Range 1, /64 prefix,
// SID/Label sub-TLV (type 1, len 4) with SID/Index 5.
const TLV149_IPV6_LSP = buildLsp(
  tlv(
    149,
    concatBytes(
      new Uint8Array([0xc0, 0x00]),
      u16be(1),
      new Uint8Array([64]),
      hexToBytes('20010db800010000'), // 2001:db8:1::
      tlv(1, u32be(5)),
    ),
  ),
);

// ---- TLV 27: MTID (R=1, MT-ID=2 in raw 0x1002), Metric 10, Flags D=1, algo 0,
// LocSize 64, locator 2001:db8:130::, Sub-TLV-len 28 -> End SID(5) w/ SID Structure.
const END_SID_27_VALUE = concatBytes(
  new Uint8Array([0x00]), // Flags
  u16be(2), // Endpoint Behavior: End (PSP)
  hexToBytes('20010db8013000000000000100000001'), // 2001:db8:130::1:0:1
  new Uint8Array([0x06]), // Sub-sub-TLV length
  new Uint8Array([0x01, 0x04, 0x20, 0x10, 0x10, 0x00]), // SID Structure: 32/16/16/0
);
const TLV27_LSP = buildLsp(
  tlv(
    27,
    concatBytes(
      u16be(0x1002), // 4b R + 12b MT-ID (2)
      u32be(10), // Metric
      new Uint8Array([0x80, 0x00, 64]), // Flags D=1, Algorithm 0, Loc Size 64
      hexToBytes('20010db801300000'), // Locator 2001:db8:130::
      new Uint8Array([END_SID_27_VALUE.length + 2]), // Sub-TLV-len = 28
      tlv(5, END_SID_27_VALUE),
    ),
  ),
);

// ---- TLV 27 with Sub-TLV-len = 20 (one End SID, no sub-sub-TLVs) plus 4 bytes
// trailing after the declared sub-TLV span; trailing bytes must not be parsed.
const TLV27_BOUNDED_LSP = buildLsp(
  tlv(
    27,
    concatBytes(
      u16be(0x0002),
      u32be(5),
      new Uint8Array([0x00, 0x00, 32]),
      hexToBytes('20010db8'), // /32 locator (4 bytes)
      new Uint8Array([22]), // Sub-TLV-len = 22 (includes the 2-byte type+length of End SID)
      tlv(
        5,
        concatBytes(
          new Uint8Array([0x00]),
          u16be(1), // End
          hexToBytes('20010db8000000000000000000000001'),
          new Uint8Array([0x00]), // Sub-sub-TLV length 0
        ),
      ),
      new Uint8Array([0x06, 0x02, 0xaa, 0xbb]), // trailing, outside Sub-TLV-len
    ),
  ),
);

// ---- TLV 242: Router ID 1.1.1.1 + flags + optional SRv6 Capabilities sub-TLV 25.
function build242(flags: number, srv6Flags: number | null): Uint8Array {
  const sub = srv6Flags === null ? new Uint8Array(0) : tlv(25, u16be(srv6Flags));
  return tlv(242, concatBytes(hexToBytes('01010101'), new Uint8Array([flags]), sub));
}
const TLV242_LSP = buildLsp(build242(0x01, 0x4000));

// ---- TLV 222: MT-ID 2 + one neighbor (0000.0000.0003.01, metric 10, 60B sub-TLVs)
// carrying End.X SID(43, len 28 with SID Structure) and LAN End.X SID(44, len 28).
const ENDX_43_VALUE = concatBytes(
  new Uint8Array([0x80]), // Flags: B
  new Uint8Array([0x00]), // Algorithm: SPF
  new Uint8Array([0x05]), // Weight
  u16be(5), // Endpoint Behavior: End.X
  hexToBytes('20010db8013000000000000100000002'), // 2001:db8:130::1:0:2
  new Uint8Array([0x06]), // Sub-sub-TLV length
  new Uint8Array([0x01, 0x04, 0x20, 0x10, 0x10, 0x00]),
);
const ENDX_44_VALUE = concatBytes(
  hexToBytes('000000000002'), // Neighbor System-ID FIRST
  new Uint8Array([0x40]), // Flags: S
  new Uint8Array([0x80]), // Algorithm: 128
  new Uint8Array([0x00]), // Weight
  u16be(6), // Endpoint Behavior: End.X (PSP)
  hexToBytes('20010db8013000000000000100000003'), // 2001:db8:130::1:0:3
  new Uint8Array([0x00]), // Sub-sub-TLV length 0
);
const ADJ_SUBTLVS = concatBytes(tlv(43, ENDX_43_VALUE), tlv(44, ENDX_44_VALUE)); // 60 bytes
const TLV222_LSP = buildLsp(
  tlv(
    222,
    concatBytes(
      u16be(0x0002), // MT-ID 2
      hexToBytes('000000000003'), // neighbor system ID
      new Uint8Array([0x01]), // pseudonode
      hexToBytes('00000a'), // metric 10
      new Uint8Array([ADJ_SUBTLVS.length]), // Sub-TLVs length 60
      ADJ_SUBTLVS,
    ),
  ),
);

// ---- BIERv6 control information (TLV 236 / 237 sub-TLV 32).
const BFR_PREFIX = hexToBytes('20010db8000100000000000000000001'); // 2001:db8:1::1
const END_BIER_SID = hexToBytes('20010db8000200000000000000000002'); // 2001:db8:2::2
const BIER_HEADER = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x0d]); // BAR 0, IPA 0, sub-domain 0, BFR-ID 13
const BIER_SUBSUB7 = tlv(7, END_BIER_SID);
// sub-sub-TLV 6: MAX SI=3, BSL=2 (high nibble 0x2 -> 128 bits), BIFT-ID=0x12345 (0x1_2345).
const BIER_SUBSUB6 = tlv(6, new Uint8Array([0x03, 0x21, 0x23, 0x45]));
const BIER_INFO = tlv(32, concatBytes(BIER_HEADER, BIER_SUBSUB7, BIER_SUBSUB6)); // value 29B, total 31B
const TLV236_BIER_LSP = buildLsp(
  tlv(
    236,
    concatBytes(
      u32be(0), // Metric
      new Uint8Array([0x20, 128]), // Control: S=1; PrefixLen 128
      BFR_PREFIX,
      new Uint8Array([BIER_INFO.length]), // Sub-TLVs length 31
      BIER_INFO,
    ),
  ),
);

const PREFIX_237 = hexToBytes('20010db8000900000000000000000009'); // 2001:db8:9::9
const TLV237_BIER_LSP = buildLsp(
  tlv(
    237,
    concatBytes(
      u16be(0x1002), // 4b reserved (1) + 12b MT-ID (2)
      u32be(10), // Metric
      new Uint8Array([0x20, 128]), // Control: S=1; PrefixLen 128
      PREFIX_237,
      new Uint8Array([BIER_INFO.length]), // Sub-TLVs length 31
      BIER_INFO,
    ),
  ),
);

// ---- TLV 222 + TLV 237 without SR / BIER sub-TLVs: keep the plain LSP docKey.
const TLV222_PLAIN = tlv(
  222,
  concatBytes(
    u16be(0x0002),
    hexToBytes('000000000003'),
    new Uint8Array([0x01]),
    hexToBytes('00000a'),
    new Uint8Array([0x00]), // no sub-TLVs
  ),
);
const TLV237_PLAIN = tlv(
  237,
  concatBytes(
    u16be(0x1002),
    u32be(10),
    new Uint8Array([0x00, 64]), // no sub-TLVs; /64
    hexToBytes('20010db800200000'), // 2001:db8:20::
  ),
);
const PLAIN_222_237_LSP = buildLsp(TLV222_PLAIN, TLV237_PLAIN);

// ---------------------------------------------------------------------------
// TLV 149 SID/Label Binding (RFC 8667 2.4)
// ---------------------------------------------------------------------------
describe('IS-IS TLV 149 SID/Label Binding', () => {
  it('parses Flags/RESERVED/Range(2)/PrefixLen/prefix/sub-TLVs with absolute offsets (IPv4)', () => {
    const decoded = decodeIsis(TLV149_IPV4_LSP);
    assertInvariants(decoded, 'tlv149-ipv4');
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_segment_routing_message_ISIS');
    const fields = layerFields(decoded);
    const t149 = getTlv(fields, 'SID/Label Binding');
    expect(t149.offset).toBe(27);
    expect(t149.length).toBe(19); // 2 + 17
    // Value base = 27 + 2 = 29.
    const flags = byName(t149.children, 'Binding Flags (F/M/S/D/A)');
    expect(flags.offset).toBe(29);
    expect(flags.length).toBe(1);
    expect(flags.value).toBe(0x78);
    expect(flags.children?.map((c) => c.name)).toEqual([
      'F (Address family: 0 IPv4 / 1 IPv6)',
      'M (Mirror context)',
      'S (Flooded across domain)',
      'D (Leaked L2->L1)',
      'A (Attached)',
    ]);
    // M=0x40, S=0x20, D=0x10, A=0x08 set; F (0x80) clear; there is no W flag.
    expect(flags.children?.map((c) => c.value)).toEqual([false, true, true, true, true]);
    expect(flags.children?.some((c) => c.name.startsWith('W'))).toBe(false);
    const reserved = byName(t149.children, 'Reserved');
    expect(reserved.offset).toBe(30);
    expect(reserved.length).toBe(1);
    expect(reserved.value).toBe(0x00);
    // Range is 16 bits (the old uint24 reader swallowed PrefixLen).
    const range = byName(t149.children, 'Range');
    expect(range.offset).toBe(31);
    expect(range.length).toBe(2);
    expect(range.value).toBe(4);
    expect(range.displayValue).toBe('4 prefix(es)');
    const prefixLen = byName(t149.children, 'Prefix Length');
    expect(prefixLen.offset).toBe(33);
    expect(prefixLen.length).toBe(1);
    expect(prefixLen.value).toBe(32);
    const prefix = byName(t149.children, 'Prefix');
    expect(prefix.offset).toBe(34);
    expect(prefix.length).toBe(4);
    expect(prefix.value).toBe('192.0.2.1/32');
    expect(prefix.displayValue).toContain('192.0.2.1/32');
    expect(prefix.displayValue).toContain('c0000201');
    // Sub-TLVs start right after the 4-byte prefix: type 3 at 38, len at 39, value at 40.
    const prefixSid = byName(t149.children, 'Prefix-SID Sub-TLV (3)');
    expect(prefixSid.offset).toBe(40);
    expect(prefixSid.length).toBe(6);
    const sidFlags = byName(prefixSid.children!, 'Prefix-SID Flags');
    expect(sidFlags.offset).toBe(40);
    expect(sidFlags.value).toBe(0x40);
    const algorithm = byName(prefixSid.children!, 'Algorithm');
    expect(algorithm.offset).toBe(41);
    expect(algorithm.value).toBe(0);
    const sidIndex = byName(prefixSid.children!, 'SID (Index)');
    expect(sidIndex.offset).toBe(42);
    expect(sidIndex.length).toBe(4);
    expect(sidIndex.value).toBe(1);
    // Field order follows the wire layout (no leftover Weight field).
    expect(childrenOf(t149).map((c) => c.name).slice(0, 5)).toEqual([
      'Binding Flags (F/M/S/D/A)',
      'Reserved',
      'Range',
      'Prefix Length',
      'Prefix',
    ]);
    expect(findField(fields, (f) => f.name === 'Weight')).toBeUndefined();
  });

  it('reads ceil(PrefixLen/8) prefix bytes, selects IPv6 via F flag, and parses trailing sub-TLVs', () => {
    const decoded = decodeIsis(TLV149_IPV6_LSP);
    assertInvariants(decoded, 'tlv149-ipv6');
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_segment_routing_message_ISIS');
    const t149 = getTlv(layerFields(decoded), 'SID/Label Binding');
    // 2 + (flags 1 + reserved 1 + range 2 + prefixLen 1 + prefix 8 + sub-TLV 6) = 21.
    expect(t149.offset).toBe(27);
    expect(t149.length).toBe(21);
    const flags = byName(t149.children, 'Binding Flags (F/M/S/D/A)');
    expect(flags.value).toBe(0xc0);
    expect(flags.children?.map((c) => c.value)).toEqual([true, true, false, false, false]);
    const prefix = byName(t149.children, 'Prefix');
    // Value base 29 + 5 = 34; /64 reads 8 bytes and zero-pads to 16 for display.
    expect(prefix.offset).toBe(34);
    expect(prefix.length).toBe(8);
    expect(prefix.value).toBe('2001:db8:1::/64');
    const sidLabel = byName(t149.children, 'SID/Index');
    // Sub-TLV type 1 at 42, len at 43, 4-byte value at 44.
    expect(sidLabel.offset).toBe(44);
    expect(sidLabel.length).toBe(4);
    expect(sidLabel.value).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// TLV 27 SRv6 Locator (RFC 9352 7.1) + End SID (5)
// ---------------------------------------------------------------------------
describe('IS-IS TLV 27 SRv6 Locator', () => {
  it('parses MTID|Metric|Flags|Algorithm|LocSize|Locator|Sub-TLV-len|End SID with absolute offsets', () => {
    const decoded = decodeIsis(TLV27_LSP);
    assertInvariants(decoded, 'tlv27');
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_1');
    const t27 = getTlv(layerFields(decoded), 'SRv6 Locator');
    expect(t27.offset).toBe(27);
    expect(childrenOf(t27).map((c) => c.name)).toEqual([
      'MT-ID',
      'Metric',
      'Flags (D-bit)',
      'Algorithm',
      'Locator Size',
      'Locator Prefix',
      'Sub-TLV Length',
      'SRv6 End SID Sub-TLV (5)',
    ]);
    // Value base = 27 + 2 = 29.
    const mtId = byName(t27.children, 'MT-ID');
    expect(mtId.offset).toBe(29);
    expect(mtId.length).toBe(2);
    expect(mtId.value).toBe(2); // raw 0x1002: R nibble masked off
    const metric = byName(t27.children, 'Metric');
    expect(metric.offset).toBe(31);
    expect(metric.length).toBe(4);
    expect(metric.value).toBe(10);
    const flags = byName(t27.children, 'Flags (D-bit)');
    expect(flags.offset).toBe(35);
    expect(flags.length).toBe(1);
    expect(flags.value).toBe(0x80);
    expect(flags.displayValue).toContain('D: 1');
    const algorithm = byName(t27.children, 'Algorithm');
    expect(algorithm.offset).toBe(36);
    expect(algorithm.value).toBe(0);
    expect(algorithm.displayValue).toBe('SPF (0)');
    const locSize = byName(t27.children, 'Locator Size');
    expect(locSize.offset).toBe(37);
    expect(locSize.length).toBe(1);
    expect(locSize.value).toBe(64);
    const locator = byName(t27.children, 'Locator Prefix');
    expect(locator.offset).toBe(38);
    expect(locator.length).toBe(8);
    expect(locator.value).toBe('2001:db8:130::/64');
    // Sub-TLV-len byte at 29+9+8 = 46, must be consumed before the End SID.
    const subLen = byName(t27.children, 'Sub-TLV Length');
    expect(subLen.offset).toBe(46);
    expect(subLen.length).toBe(1);
    expect(subLen.value).toBe(28);
    // End SID sub-TLV: type 47, len 48, value 49..75 (26 bytes).
    const endSid = byName(t27.children, 'SRv6 End SID Sub-TLV (5)');
    expect(endSid.offset).toBe(49);
    expect(endSid.length).toBe(26);
    expect(endSid.value).toBe(2);
    expect(endSid.displayValue).toBe('End (PSP)');
    expect(childrenOf(endSid).map((c) => c.name)).toEqual([
      'Flags',
      'Endpoint Behavior',
      'SID (IPv6)',
      'Sub-sub-TLV Length',
      'SID Structure Sub-sub-TLV (1)',
    ]);
    expect(byName(endSid.children, 'Flags').offset).toBe(49);
    const behavior = byName(endSid.children, 'Endpoint Behavior');
    expect(behavior.offset).toBe(50);
    expect(behavior.length).toBe(2);
    expect(behavior.value).toBe(2);
    const sid = byName(endSid.children, 'SID (IPv6)');
    expect(sid.offset).toBe(52);
    expect(sid.length).toBe(16);
    expect(sid.value).toBe('2001:db8:130::1:0:1');
    const subSubLen = byName(endSid.children, 'Sub-sub-TLV Length');
    expect(subSubLen.offset).toBe(68);
    expect(subSubLen.length).toBe(1);
    expect(subSubLen.value).toBe(6);
    const structure = byName(endSid.children, 'SID Structure Sub-sub-TLV (1)');
    // Sub-sub-TLV fields are offset at the value start (type 69, len 70, value 71..75).
    expect(structure.offset).toBe(71);
    expect(structure.length).toBe(4);
    const blockLen = byName(structure.children!, 'Locator Block Length');
    expect(blockLen.offset).toBe(71);
    expect(blockLen.value).toBe(32);
    expect(byName(structure.children!, 'Locator Node Length').offset).toBe(72);
    expect(byName(structure.children!, 'Function Length').offset).toBe(73);
    expect(byName(structure.children!, 'Argument Length').offset).toBe(74);
    expect(byName(structure.children!, 'Argument Length').value).toBe(0);
  });

  it('bounds sub-TLV parsing to Sub-TLV-len and ignores trailing bytes', () => {
    const decoded = decodeIsis(TLV27_BOUNDED_LSP);
    assertInvariants(decoded, 'tlv27-bounded');
    const t27 = getTlv(layerFields(decoded), 'SRv6 Locator');
    // Value base 29: header 9B -> 38, locator 4B -> 42, Sub-TLV-len at 42, End SID at 43.
    expect(byName(t27.children, 'Sub-TLV Length').offset).toBe(42);
    expect(byName(t27.children, 'Sub-TLV Length').value).toBe(22);
    expect(byName(t27.children, 'Locator Prefix').value).toBe('2001:db8::/32');
    const endSids = childrenOf(t27).filter((c) => c.name === 'SRv6 End SID Sub-TLV (5)');
    expect(endSids).toHaveLength(1);
    // Type at 43, len at 44, value at 45..65 (20 bytes).
    expect(endSids[0]!.offset).toBe(45);
    expect(endSids[0]!.length).toBe(20);
    expect(byName(endSids[0]!.children, 'Sub-sub-TLV Length').offset).toBe(64);
    expect(byName(endSids[0]!.children, 'Sub-sub-TLV Length').value).toBe(0);
    // 4 trailing bytes beyond the declared 20-byte span are not parsed as sub-TLVs.
    expect(childrenOf(t27).some((c) => c.name === 'Sub-TLV 6')).toBe(false);
    expect(childrenOf(t27).some((c) => c.offset >= 65 && c.offset < 69)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// TLV 242 Router Capability + SRv6 Capabilities sub-TLV 25
// ---------------------------------------------------------------------------
describe('IS-IS TLV 242 Router Capability flags and SRv6 Capabilities (25)', () => {
  const cases: { name: string; flags: number; srv6Flags: number; s: boolean; d: boolean; o: boolean }[] = [
    { name: 'S only (0x01) + OAM flag (0x4000)', flags: 0x01, srv6Flags: 0x4000, s: true, d: false, o: true },
    { name: 'D only (0x02) + no OAM', flags: 0x02, srv6Flags: 0x0000, s: false, d: true, o: false },
    { name: 'legacy-wrong masks 0x80/0x40 + reserved 0x8000', flags: 0x80, srv6Flags: 0x8000, s: false, d: false, o: false },
    { name: 'legacy-wrong mask 0x40', flags: 0x40, srv6Flags: 0x2000, s: false, d: false, o: false },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const decoded = decodeIsis(buildLsp(build242(c.flags, c.srv6Flags)));
      assertInvariants(decoded, c.name);
      expect(decoded.layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_1');
      const t242 = getTlv(layerFields(decoded), 'Router Capability');
      expect(t242.offset).toBe(27);
      // Value base = 29: Router ID 29..33, Flags 33, sub-TLV 25 type 34/len 35/value 36..38.
      const routerId = byName(t242.children, 'Router ID');
      expect(routerId.offset).toBe(29);
      expect(routerId.value).toBe('1.1.1.1');
      const flags = byName(t242.children, 'Flags (D / S)');
      expect(flags.offset).toBe(33);
      expect(flags.length).toBe(1);
      expect(flags.value).toBe(c.flags);
      expect(flags.displayValue).toContain('S: ' + (c.s ? '1' : '0'));
      expect(flags.displayValue).toContain('D: ' + (c.d ? '1' : '0'));
      const sField = mustFind(flags.children!, (f) => f.name.startsWith('S ('), 'S flag');
      const dField = mustFind(flags.children!, (f) => f.name.startsWith('D ('), 'D flag');
      expect(sField.value).toBe(c.s);
      expect(dField.value).toBe(c.d);
      const srCap = byName(t242.children, 'SRv6 Capabilities Sub-TLV (25)');
      expect(srCap.offset).toBe(36);
      expect(srCap.length).toBe(2);
      expect(srCap.value).toBe(c.srv6Flags);
      const oField = byName(srCap.children, 'Flags (O-flag)');
      expect(oField.offset).toBe(36);
      expect(oField.length).toBe(2);
      expect(oField.value).toBe(c.srv6Flags);
      expect(oField.displayValue).toContain('O: ' + (c.o ? '1' : '0'));
      expect(oField.displayValue).toContain('Reserved: 0x' + (c.srv6Flags & 0xbfff).toString(16).padStart(4, '0'));
    });
  }
});

// ---------------------------------------------------------------------------
// End.X SID(43) / LAN End.X SID(44) + TLV 222 wiring
// ---------------------------------------------------------------------------
describe('IS-IS End.X SID (43) / LAN End.X SID (44) and TLV 222', () => {
  it('parses TLV 222 MT-ID then End.X(43)/LAN End.X(44) in RFC 9352 order with absolute offsets', () => {
    const decoded = decodeIsis(TLV222_LSP);
    assertInvariants(decoded, 'tlv222-endx');
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message_1');
    const fields = layerFields(decoded);
    const t222 = getTlv(fields, 'Multi Topology IS Reachability');
    expect(t222.offset).toBe(27);
    expect(t222.length).toBe(75); // 2 + (2 MT-ID + 11 header + 60 sub-TLVs)
    // Value base = 29; MT-ID 29..31; neighbor entry 31..102.
    const mtId = byName(t222.children, 'MT-ID');
    expect(mtId.offset).toBe(29);
    expect(mtId.length).toBe(2);
    expect(mtId.value).toBe(2);
    const neighbor = byName(t222.children, 'Extended IS Neighbor 1');
    expect(neighbor.offset).toBe(31);
    expect(neighbor.length).toBe(71); // 11 + 60
    expect(neighbor.value).toBe('0000.0000.0003.01');
    expect(neighbor.displayValue).toContain('Metric: 10');
    // Sub-TLVs start at 31 + 11 = 42.
    const endx = byName(neighbor.children!, 'SRv6 End.X SID Sub-TLV (43)');
    // type 42, len 43, value 44..72 (28 bytes).
    expect(endx.offset).toBe(44);
    expect(endx.length).toBe(28);
    expect(endx.value).toBe(5);
    expect(endx.displayValue).toBe('End.X');
    expect(childrenOf(endx).map((c) => c.name)).toEqual([
      'Flags',
      'Algorithm',
      'Weight',
      'Endpoint Behavior',
      'SID (IPv6)',
      'Sub-sub-TLV Length',
      'SID Structure Sub-sub-TLV (1)',
    ]);
    const xFlags = byName(endx.children, 'Flags');
    expect(xFlags.offset).toBe(44);
    expect(xFlags.length).toBe(1);
    expect(xFlags.value).toBe(0x80);
    expect(xFlags.displayValue).toContain('B');
    expect(xFlags.displayValue).toContain('0x80');
    expect(xFlags.children?.map((c) => c.value)).toEqual([true, false, false, false]);
    const xAlgo = byName(endx.children, 'Algorithm');
    expect(xAlgo.offset).toBe(45);
    expect(xAlgo.value).toBe(0);
    expect(xAlgo.displayValue).toBe('SPF (0)');
    const xWeight = byName(endx.children, 'Weight');
    expect(xWeight.offset).toBe(46);
    expect(xWeight.value).toBe(5);
    const xBehavior = byName(endx.children, 'Endpoint Behavior');
    expect(xBehavior.offset).toBe(47);
    expect(xBehavior.length).toBe(2);
    expect(xBehavior.value).toBe(5);
    expect(xBehavior.displayValue).toBe('End.X');
    const xSid = byName(endx.children, 'SID (IPv6)');
    expect(xSid.offset).toBe(49);
    expect(xSid.length).toBe(16);
    expect(xSid.value).toBe('2001:db8:130::1:0:2');
    const xSubLen = byName(endx.children, 'Sub-sub-TLV Length');
    expect(xSubLen.offset).toBe(65);
    expect(xSubLen.value).toBe(6);
    const xStructure = byName(endx.children, 'SID Structure Sub-sub-TLV (1)');
    // Sub-sub-TLV fields are offset at the value start (type 66, len 67, value 68..72).
    expect(xStructure.offset).toBe(68);
    expect(xStructure.length).toBe(4);
    expect(byName(xStructure.children!, 'Locator Block Length').offset).toBe(68);
    expect(byName(xStructure.children!, 'Locator Block Length').value).toBe(32);
    expect(byName(xStructure.children!, 'Locator Node Length').offset).toBe(69);
    expect(byName(xStructure.children!, 'Function Length').offset).toBe(70);
    expect(byName(xStructure.children!, 'Argument Length').offset).toBe(71);
    // LAN End.X SID (44): type 72, len 73, value 74..102; neighbour System-ID first.
    const lanEndx = byName(neighbor.children!, 'SRv6 LAN End.X SID Sub-TLV (44)');
    expect(lanEndx.offset).toBe(74);
    expect(lanEndx.length).toBe(28);
    expect(lanEndx.value).toBe(6);
    expect(lanEndx.displayValue).toBe('End.X (PSP)');
    expect(childrenOf(lanEndx).map((c) => c.name)).toEqual([
      'Neighbor System-ID',
      'Flags',
      'Algorithm',
      'Weight',
      'Endpoint Behavior',
      'SID (IPv6)',
      'Sub-sub-TLV Length',
    ]);
    const nb = byName(lanEndx.children, 'Neighbor System-ID');
    expect(nb.offset).toBe(74);
    expect(nb.length).toBe(6);
    expect(nb.value).toBe('000000000002');
    const lanFlags = byName(lanEndx.children, 'Flags');
    expect(lanFlags.offset).toBe(80);
    expect(lanFlags.value).toBe(0x40);
    expect(lanFlags.displayValue).toContain('S');
    expect(lanFlags.displayValue).toContain('0x40');
    const lanAlgo = byName(lanEndx.children, 'Algorithm');
    expect(lanAlgo.offset).toBe(81);
    expect(lanAlgo.value).toBe(128);
    expect(lanAlgo.displayValue).toBe('128');
    const lanWeight = byName(lanEndx.children, 'Weight');
    expect(lanWeight.offset).toBe(82);
    expect(lanWeight.value).toBe(0);
    const lanBehavior = byName(lanEndx.children, 'Endpoint Behavior');
    expect(lanBehavior.offset).toBe(83);
    expect(lanBehavior.length).toBe(2);
    expect(lanBehavior.value).toBe(6);
    expect(lanBehavior.displayValue).toBe('End.X (PSP)');
    const lanSid = byName(lanEndx.children, 'SID (IPv6)');
    expect(lanSid.offset).toBe(85);
    expect(lanSid.length).toBe(16);
    expect(lanSid.value).toBe('2001:db8:130::1:0:3');
    const lanSubLen = byName(lanEndx.children, 'Sub-sub-TLV Length');
    expect(lanSubLen.offset).toBe(101);
    expect(lanSubLen.length).toBe(1);
    expect(lanSubLen.value).toBe(0);
    // The old misreading exposed Local/Remote Interface ID; they must be gone.
    expect(findField(fields, (f) => f.name.includes('Interface ID'))).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// BIER Info Sub-TLV 32 + sub-sub-TLV 6 (BIERv6/G-BIER Encapsulation)
// ---------------------------------------------------------------------------
describe('IS-IS BIER Info Sub-TLV 32 sub-sub-TLV 6', () => {
  it('parses MAX SI | BSL(high nibble) + BIFT-ID(20b) with no BFR-Prefix and absolute offsets', () => {
    const decoded = decodeIsis(TLV236_BIER_LSP);
    assertInvariants(decoded, 'tlv236-bier');
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_bierv6_2_message_format');
    const fields = layerFields(decoded);
    const t236 = getTlv(fields, 'IPv6 Reachability');
    expect(t236.offset).toBe(27);
    const prefix = byName(t236.children, 'IPv6 Prefix');
    // Unchanged TLV 236 field convention: inner 'IPv6 Prefix' offset = entry start
    // (value base 29), length = header + prefix bytes only (22); the outer
    // 'IPv6 Prefix 1' entry covers the sub-TLVs too (54).
    expect(prefix.offset).toBe(29);
    expect(prefix.length).toBe(22);
    const entry = byName(t236.children, 'IPv6 Prefix 1');
    expect(entry.offset).toBe(29);
    expect(entry.length).toBe(54);
    expect(prefix.value).toBe('2001:db8:1::1/128');
    // Sub-TLV len at 51; sub-TLVs start 52; BIER Info type 52/len 53/value 54..83.
    const bier = byName(t236.children, 'BIER Info Sub-TLV (32)');
    expect(bier.offset).toBe(54);
    expect(bier.length).toBe(29);
    expect(bier.displayValue).toContain('BFR-ID: 13');
    expect(bier.displayValue).toContain('Sub-domain: 0');
    expect(byName(bier.children, 'BAR (BIER Algorithm)').offset).toBe(54);
    expect(byName(bier.children, 'IPA (IGP Algorithm)').offset).toBe(55);
    expect(byName(bier.children, 'Sub-domain ID').offset).toBe(56);
    const bfrId = byName(bier.children, 'BFR-ID');
    expect(bfrId.offset).toBe(57);
    expect(bfrId.length).toBe(2);
    expect(bfrId.value).toBe(13);
    // Sub-sub-TLV 7: type 59, len 60, 16-byte value 61..77.
    const endBier = byName(bier.children, 'End.BIER SID (Sub-sub-TLV 7)');
    expect(endBier.offset).toBe(61);
    expect(endBier.length).toBe(16);
    expect(endBier.value).toBe('2001:db8:2::2');
    expect(byName(endBier.children, 'SID (IPv6)').offset).toBe(61);
    // Sub-sub-TLV 6: type 77, len 78, 4-byte value 79..83.
    const encap = byName(bier.children, 'BIERv6 Encapsulation (Sub-sub-TLV 6)');
    expect(encap.offset).toBe(79);
    expect(encap.length).toBe(4);
    expect(encap.displayValue).toContain('Max-SI: 3');
    expect(encap.displayValue).toContain('128 bits');
    expect(encap.displayValue).toContain('BIFT-ID: 74565');
    expect(childrenOf(encap).map((c) => c.name)).toEqual(['Max-SI', 'BitString Length (BSL)', 'BIFT-ID']);
    const maxSi = byName(encap.children, 'Max-SI');
    expect(maxSi.offset).toBe(79);
    expect(maxSi.length).toBe(1);
    expect(maxSi.value).toBe(3);
    const bsl = byName(encap.children, 'BitString Length (BSL)');
    expect(bsl.offset).toBe(80);
    expect(bsl.value).toBe(2);
    expect(bsl.displayValue).toBe('128 bits');
    const biftId = byName(encap.children, 'BIFT-ID');
    expect(biftId.offset).toBe(80);
    expect(biftId.length).toBe(3);
    expect(biftId.value).toBe(0x12345); // 74565
    // No IPv6 BFR-Prefix inside sub-sub-TLV 6 (the old 18-byte layout).
    expect(findField(fields, (f) => f.name.includes('BFR-Prefix'))).toBeUndefined();
  });

  function buildBier236(subSub6Value: Uint8Array, withEndBier = false): Uint8Array {
    const subs: Uint8Array[] = [];
    if (withEndBier) subs.push(tlv(7, END_BIER_SID));
    subs.push(tlv(6, subSub6Value));
    const bier = tlv(32, concatBytes(BIER_HEADER, ...subs));
    return tlv(
      236,
      concatBytes(
        u32be(0),
        new Uint8Array([0x20, 128]),
        BFR_PREFIX,
        new Uint8Array([bier.length]),
        bier,
      ),
    );
  }

  it('decodes BSL high nibble (1=64, 2=128, 3=256, other=reserved) and ignores longer lengths', () => {
    // BIFT-ID 0xABCDE = low nibble 0xA of byte 1 + 0xBC 0xDE.
    const cases: { name: string; subSub6: Uint8Array; bslValue: number; bslText: string; bift: number }[] = [
      { name: 'BSL 1 = 64 bits', subSub6: new Uint8Array([0x01, 0x1a, 0xbc, 0xde]), bslValue: 1, bslText: '64 bits', bift: 0xabcde },
      { name: 'BSL 2 = 128 bits', subSub6: new Uint8Array([0x02, 0x2a, 0xbc, 0xde]), bslValue: 2, bslText: '128 bits', bift: 0xabcde },
      { name: 'BSL 3 = 256 bits', subSub6: new Uint8Array([0x03, 0x3a, 0xbc, 0xde]), bslValue: 3, bslText: '256 bits', bift: 0xabcde },
      { name: 'BSL 0 reserved', subSub6: new Uint8Array([0x00, 0x0a, 0xbc, 0xde]), bslValue: 0, bslText: 'Reserved', bift: 0xabcde },
    ];
    for (const c of cases) {
      const decoded = decodeIsis(buildLsp(buildBier236(c.subSub6)));
      assertInvariants(decoded, c.name);
      expect(decoded.layers[0]?.docKey).toBe('cd_feature_bierv6_2_message_format');
      const bier = byName(getTlv(layerFields(decoded), 'IPv6 Reachability').children, 'BIER Info Sub-TLV (32)');
      const encap = byName(bier.children, 'BIERv6 Encapsulation (Sub-sub-TLV 6)');
      const bsl = byName(encap.children, 'BitString Length (BSL)');
      expect(bsl.value, c.name).toBe(c.bslValue);
      expect(bsl.displayValue, c.name).toContain(c.bslText);
      const biftId = byName(encap.children, 'BIFT-ID');
      expect(biftId.value, c.name).toBe(c.bift);
      expect(biftId.displayValue, c.name).toContain('0x' + c.bift.toString(16).padStart(5, '0'));
      expect(findField(encap.children, (f) => f.name.includes('BFR-Prefix'))).toBeUndefined();
    }
    // Longer sub-sub-TLV 6 (6 bytes instead of 4): parse the first 4, keep the rest as ignored extension.
    const longDecoded = decodeIsis(buildLsp(buildBier236(new Uint8Array([0x03, 0x21, 0x23, 0x45, 0xaa, 0xbb]), true)));
    assertInvariants(longDecoded, 'subsub6-long');
    const bier = byName(getTlv(layerFields(longDecoded), 'IPv6 Reachability').children, 'BIER Info Sub-TLV (32)');
    const encap = byName(bier.children, 'BIERv6 Encapsulation (Sub-sub-TLV 6)');
    expect(encap.length).toBe(6);
    expect(byName(encap.children, 'Max-SI').offset).toBe(encap.offset);
    expect(byName(encap.children, 'BitString Length (BSL)').value).toBe(2);
    expect(byName(encap.children, 'BIFT-ID').value).toBe(0x12345);
    const ext = byName(encap.children, 'Extension (ignored)');
    expect(ext.offset).toBe(encap.offset + 4);
    expect(ext.length).toBe(2);
    expect(byName(bier.children, 'End.BIER SID (Sub-sub-TLV 7)').value).toBe('2001:db8:2::2');
  });
});

// ---------------------------------------------------------------------------
// TLV 237 / 222 wiring
// ---------------------------------------------------------------------------
describe('IS-IS TLV 237 / 222 wiring', () => {
  it('parses TLV 237 (2B MT-ID + IPv6 reachability) and triggers the BIERv6 docKeyHint', () => {
    const decoded = decodeIsis(TLV237_BIER_LSP);
    assertInvariants(decoded, 'tlv237-bier');
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_bierv6_2_message_format');
    const fields = layerFields(decoded);
    const t237 = getTlv(fields, 'Multi Topology Reachable IPv6 Prefixes');
    expect(t237.offset).toBe(27);
    // Value base 29: MT-ID 29..31; entry starts 31.
    const mtId = byName(t237.children, 'MT-ID');
    expect(mtId.offset).toBe(29);
    expect(mtId.length).toBe(2);
    expect(mtId.value).toBe(2); // raw 0x1002: reserved nibble masked off
    const prefix = byName(t237.children, 'IPv6 Prefix');
    // Entry starts at 31 (after MT-ID 29..31): metric 31..35, control 35,
    // prefixLen 36, prefix 37..53, sub-TLV len 53, sub-TLVs 54..85.
    // Inner 'IPv6 Prefix' is 22 bytes (6 + prefix), outer entry 54 bytes.
    expect(prefix.offset).toBe(31);
    expect(prefix.length).toBe(22);
    const entry = byName(t237.children, 'IPv6 Prefix 1');
    expect(entry.offset).toBe(31);
    expect(entry.length).toBe(54);
    expect(prefix.value).toBe('2001:db8:9::9/128');
    // Sub-TLV len at 53; BIER Info type 54/len 55/value 56..85.
    const bier = byName(t237.children, 'BIER Info Sub-TLV (32)');
    expect(bier.offset).toBe(56);
    expect(bier.length).toBe(29);
    const encap = byName(bier.children, 'BIERv6 Encapsulation (Sub-sub-TLV 6)');
    // Sub-sub-TLV 7 is 59..79 (type 59/len 60/value 61..77), then sub-sub-TLV 6 type 79/len 80/value 81..85.
    expect(encap.offset).toBe(81);
    expect(encap.length).toBe(4);
    expect(byName(encap.children, 'BitString Length (BSL)').displayValue).toBe('128 bits');
    expect(byName(encap.children, 'BIFT-ID').value).toBe(0x12345);
  });

  it('keeps TLV 22/236 behavior: TLV 222/237 without SR/BIER sub-TLVs stay on the LSP docKey', () => {
    const decoded = decodeIsis(PLAIN_222_237_LSP);
    assertInvariants(decoded, 'plain-222-237');
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_isis_message_LSP');
    const fields = layerFields(decoded);
    // TLV 222 starts at 27, value 29, length 15; TLV 237 starts at 42, value 44.
    const t222 = getTlv(fields, 'Multi Topology IS Reachability');
    expect(t222.offset).toBe(27);
    expect(t222.length).toBe(15);
    const mt222 = byName(t222.children, 'MT-ID');
    expect(mt222.offset).toBe(29);
    expect(mt222.value).toBe(2);
    const neighbor = byName(t222.children, 'Extended IS Neighbor 1');
    expect(neighbor.offset).toBe(31);
    expect(neighbor.length).toBe(11);
    expect(neighbor.value).toBe('0000.0000.0003.01');
    expect(neighbor.displayValue).toContain('Metric: 10');
    const t237 = getTlv(fields, 'Multi Topology Reachable IPv6 Prefixes');
    expect(t237.offset).toBe(42);
    const mt237 = byName(t237.children, 'MT-ID');
    expect(mt237.offset).toBe(44);
    expect(mt237.value).toBe(2);
    const prefix = byName(t237.children, 'IPv6 Prefix');
    // TLV 237 value 44: MT-ID 44..46, entry starts 46; metric 46..50, control 50,
    // prefixLen 51, prefix 52..60; entry length 6 + 8 = 14.
    expect(prefix.offset).toBe(46);
    expect(prefix.length).toBe(14);
    expect(prefix.value).toBe('2001:db8:20::/64');
  });
});

// ---------------------------------------------------------------------------
// Truncation fuzz (crash & bounds safety across every truncated prefix)
// ---------------------------------------------------------------------------
describe('IS-IS SR / BIER audit truncation fuzz safety', () => {
  it('never throws or violates field bounds on any truncated prefix', () => {
    const corpus: { name: string; bytes: Uint8Array }[] = [
      { name: 'tlv149-ipv4', bytes: TLV149_IPV4_LSP },
      { name: 'tlv149-ipv6', bytes: TLV149_IPV6_LSP },
      { name: 'tlv27', bytes: TLV27_LSP },
      { name: 'tlv27-bounded', bytes: TLV27_BOUNDED_LSP },
      { name: 'tlv242', bytes: TLV242_LSP },
      { name: 'tlv222-endx', bytes: TLV222_LSP },
      { name: 'tlv236-bier', bytes: TLV236_BIER_LSP },
      { name: 'tlv237-bier', bytes: TLV237_BIER_LSP },
      { name: 'plain-222-237', bytes: PLAIN_222_237_LSP },
      { name: 'combined', bytes: buildLsp(TLV149_IPV4_LSP.subarray(27), TLV149_IPV6_LSP.subarray(27), TLV27_LSP.subarray(27), TLV242_LSP.subarray(27), TLV222_LSP.subarray(27), TLV236_BIER_LSP.subarray(27), TLV237_BIER_LSP.subarray(27)) },
    ];
    for (const item of corpus) {
      for (let len = 1; len < item.bytes.length; len++) {
        const prefixHex = bytesToHex(item.bytes.subarray(0, len));
        const decoded = decodePacket(prefixHex, { startProtocol: 'isis' });
        const label = item.name + '[0..' + len + ']';
        for (const layer of decoded.layers) {
          expect(layer.offset, label + ' layer offset').toBeGreaterThanOrEqual(0);
          expect(layer.offset + layer.length, label + ' layer end').toBeLessThanOrEqual(decoded.rawBytes.length);
          const check = (fields: ParsedField[]): void => {
            for (const f of fields) {
              expect(f.offset, label + ' ' + f.name + ' offset').toBeGreaterThanOrEqual(0);
              expect(f.length, label + ' ' + f.name + ' length').toBeGreaterThanOrEqual(0);
              expect(f.offset + f.length, label + ' ' + f.name + ' end').toBeLessThanOrEqual(decoded.rawBytes.length);
              if (f.displayValue !== undefined) {
                expect(f.displayValue, label + ' ' + f.name + ' undefined').not.toContain('undefined');
                expect(f.displayValue, label + ' ' + f.name + ' NaN').not.toContain('NaN');
                expect(f.displayValue, label + ' ' + f.name + ' 0x0x').not.toContain('0x0x');
              }
              if (f.children) check(f.children);
            }
          };
          check(layer.fields);
        }
      }
    }
  });
});
