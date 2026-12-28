/**
 * Audit phase 2 (2/8) regression tests - Link layer (lower) + MPLS parsers.
 *
 * Covers the Huawei protocol-document / RFC aligned fixes:
 *  - LLDP ID subtypes (Chassis vs Port), IEEE 802.3 MAC/PHY + Power Via MDI,
 *    IEEE 802.1 PPVID/Protocol Identity/VID Usage Digest/Management VID/
 *    Link Aggregation, System Capabilities C-VLAN/S-VLAN/TPMR, hex OID.
 *  - LACP Actor/Partner (20) and Collector (16) TLV length validation,
 *    actual consumed length, truncated / malformed flags.
 *  - EFM OAM Information TLV 1-byte OAM Configuration, DTE State bits,
 *    Event Notification widths (no fabricated Version), org-specific
 *    0xFE info/event TLVs, Variable Request/Response (2-byte Leaf,
 *    Width/Value with Indication width).
 *  - CFM / Y.1731 TLVs 1/2/3/5/6/7/8/31, 8-byte timestamps for
 *    1DM/DMM/DMR, AIS/LCK 3-bit period, MAID MA Name Format offset.
 *  - MPLS LSP Ping FEC types 9/10/11/12/13, Vendor Enterprise / Vendor
 *    Private TLVs, Global Flags Validate FEC Stack decode.
 *  - MPLS VLAN-tagged raw Ethernet PW (no CW) detection and G-ACh
 *    0x0001 -> mpls-ping dispatch.
 *  - ATM PWE3 optional N:1 control word, N:1 CW field naming, SDU T-bit
 *    branching, PDU 48-byte multiple validation.
 *  - IS-IS TLV 3/4/7/131, TLV 23/141/223 adjacency sub-TLVs, Router
 *    Capability FAD(26) / IPv6 TE Router ID(12) / SRv6 Capabilities
 *    optional sub-sub-TLVs, dynamic SRv6/SR-MPLS docKey, 3-byte SID/Label
 *    20-bit mask, range subLen truncation, Prefix Attribute Flags(4) and
 *    BIER MPLS Encapsulation sub-sub-TLV(1).
 *  - Document-derived samples (EFM local/remote information, FEC 128 new
 *    length 14, Vendor Private 64512) and truncation fuzz.
 */
import { describe, expect, it } from 'vitest';
import { bytesToHex, decodePacket, hexToBytes, PacketReader } from '../engine';
import type { DecodedPacket, ParsedField, ParsedLayer, ParseContext } from '../engine';
import '../parsers';
import { parseAtmPwe3 } from '../parsers/mpls/atmPwe3';
import { SAMPLE_PACKETS } from '../data/samples';

// ---------------------------------------------------------------------------
// Byte / wire helpers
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
const u8 = (v: number): Uint8Array => new Uint8Array([v & 0xff]);
const u16be = (v: number): Uint8Array => new Uint8Array([(v >> 8) & 0xff, v & 0xff]);
const u32be = (v: number): Uint8Array => new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
const ascii = (s: string): Uint8Array => new Uint8Array([...s].map((c) => c.charCodeAt(0)));
const IP = hexToBytes('4500001400000000401100000a0000010a000002');

// ---------------------------------------------------------------------------
// Field / invariant helpers
// ---------------------------------------------------------------------------
function fieldsOf(layer: ParsedLayer): ParsedField[] {
  const out: ParsedField[] = [];
  const walk = (list: ParsedField[] | undefined): void => {
    for (const field of list ?? []) {
      out.push(field);
      if (field.children) walk(field.children);
    }
  };
  walk(layer.fields);
  return out;
}

function findField(fields: ParsedField[] | undefined, predicate: (f: ParsedField) => boolean): ParsedField | undefined {
  for (const field of fields ?? []) {
    if (predicate(field)) return field;
    const hit = findField(field.children, predicate);
    if (hit) return hit;
  }
  return undefined;
}

function byName(fields: ParsedField[] | undefined, name: string): ParsedField {
  const field = findField(fields, (f) => f.name === name);
  expect(field, 'missing field: ' + name).toBeDefined();
  return field as ParsedField;
}

function layerAt(decoded: DecodedPacket, index = 0): ParsedLayer {
  expect(decoded.error).toBeFalsy();
  const layer = decoded.layers[index];
  expect(layer, 'missing layer ' + index).toBeDefined();
  return layer as ParsedLayer;
}

function assertInvariants(decoded: DecodedPacket, label: string): void {
  expect(decoded.error, label + ' error').toBeFalsy();
  for (const layer of decoded.layers) {
    expect(layer.offset, label + ' layer offset').toBeGreaterThanOrEqual(0);
    expect(layer.length, label + ' layer length').toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, label + ' layer end').toBeLessThanOrEqual(decoded.rawBytes.length);
    const check = (fields: ParsedField[] | undefined): void => {
      for (const field of fields ?? []) {
        expect(field.offset, label + ' ' + field.name + ' offset').toBeGreaterThanOrEqual(0);
        expect(field.length, label + ' ' + field.name + ' length').toBeGreaterThanOrEqual(0);
        expect(field.offset + field.length, label + ' ' + field.name + ' end').toBeLessThanOrEqual(decoded.rawBytes.length);
        if (field.displayValue !== undefined) {
          expect(field.displayValue, label + ' ' + field.name + ' undefined').not.toContain('undefined');
          expect(field.displayValue, label + ' ' + field.name + ' NaN').not.toContain('NaN');
          expect(field.displayValue, label + ' ' + field.name + ' 0x0x').not.toContain('0x0x');
        }
        if (field.children) check(field.children);
      }
    };
    check(layer.fields);
  }
}

function assertBoundsOnly(decoded: DecodedPacket, label: string): void {
  for (const layer of decoded.layers) {
    expect(layer.offset, label + ' layer offset').toBeGreaterThanOrEqual(0);
    expect(layer.length, label + ' layer length').toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, label + ' layer end').toBeLessThanOrEqual(decoded.rawBytes.length);
    const check = (fields: ParsedField[] | undefined): void => {
      for (const field of fields ?? []) {
        expect(field.offset, label + ' ' + field.name + ' offset').toBeGreaterThanOrEqual(0);
        expect(field.length, label + ' ' + field.name + ' length').toBeGreaterThanOrEqual(0);
        expect(field.offset + field.length, label + ' ' + field.name + ' end').toBeLessThanOrEqual(decoded.rawBytes.length);
        if (field.displayValue !== undefined) {
          expect(field.displayValue, label + ' ' + field.name + ' undefined').not.toContain('undefined');
          expect(field.displayValue, label + ' ' + field.name + ' NaN').not.toContain('NaN');
          expect(field.displayValue, label + ' ' + field.name + ' 0x0x').not.toContain('0x0x');
        }
        if (field.children) check(field.children);
      }
    };
    check(layer.fields);
  }
}

// ===========================================================================
// 1. LLDP
// ===========================================================================
function lldpTlv(type: number, value: Uint8Array): Uint8Array {
  return concatBytes(u16be(((type << 9) | value.length) & 0xffff), value);
}

function buildLldpFixture(): Uint8Array {
  const org = (oui: string, subtype: number, data: Uint8Array): Uint8Array =>
    lldpTlv(127, concatBytes(hexToBytes(oui), u8(subtype), data));
  return concatBytes(
    lldpTlv(1, concatBytes(u8(5), u8(1), hexToBytes('0a000001'))), // Chassis: Network Address IPv4
    lldpTlv(2, concatBytes(u8(3), hexToBytes('001122334455'))), // Port: MAC address
    lldpTlv(3, u16be(120)),
    lldpTlv(7, concatBytes(u16be(0x0780), u16be(0x0700))), // Station Only + C-VLAN + S-VLAN + TPMR
    lldpTlv(8, concatBytes(u8(5), u8(1), hexToBytes('0a000001'), u8(2), u32be(3), u8(3), hexToBytes('2b0601'))),
    org('00120f', 1, concatBytes(u8(0x03), u16be(0x1234), u16be(0x0011))), // AutoNeg support/status + MAU type
    org('00120f', 2, concatBytes(u8(0x0f), u8(0x01), u8(0x02))), // Power Via MDI
    org('0080c2', 2, concatBytes(u8(0x06), u16be(100))), // PPVID supported + enabled
    org('0080c2', 4, concatBytes(u8(2), hexToBytes('abcd'))),
    org('0080c2', 5, hexToBytes('11223344')),
    org('0080c2', 6, u16be(200)),
    org('0080c2', 7, concatBytes(u8(0x03), u32be(0x01020304))),
    org('00120f', 3, concatBytes(u8(0x01), u32be(0x01020304))), // deprecated 802.3 link aggregation
    lldpTlv(0, new Uint8Array(0)),
  );
}

describe('LLDP audit fixes', () => {
  it('uses Chassis vs Port ID subtype tables, fixes 802.3/802.1 org TLVs, capabilities and OID hex', () => {
    const decoded = decodePacket(bytesToHex(buildLldpFixture()), { startProtocol: 'lldp' });
    assertInvariants(decoded, 'lldp-fixes');
    const layer = layerAt(decoded);
    expect(layer.protocol).toBe('LLDP');
    expect(byName(layer.fields, 'Port ID').displayValue).toBe('00:11:22:33:44:55');

    const caps = byName(layer.fields, 'System Capabilities');
    for (const name of ['Station Only', 'C-VLAN Component', 'S-VLAN Component', 'TPMR']) {
      expect(caps.displayValue).toContain(name);
    }
    const autoNeg = byName(layer.fields, 'Auto-Negotiation Support/Status');
    expect(autoNeg.displayValue).toContain('Support: 1');
    expect(autoNeg.displayValue).toContain('Status: 1');
    const mau = byName(layer.fields, 'Operational MAU Type');
    expect(mau.value).toBe(0x0011);
    expect(mau.length).toBe(2);
    const power = byName(layer.fields, 'MDI Power Support');
    expect(power.displayValue).toContain('Port Class: PSE');
    expect(power.displayValue).toContain('PSE Power Support: 1');
    expect(power.displayValue).toContain('Power State (Enabled): 1');
    expect(power.displayValue).toContain('Pair Control: 1');
    const ppvid = byName(layer.fields, 'PPVID Flags');
    expect(ppvid.displayValue).toContain('Supported: 1');
    expect(ppvid.displayValue).toContain('Enabled: 1');
    expect(byName(layer.fields, 'Protocol Identity').displayValue).toContain('abcd');
    expect(byName(layer.fields, 'VID Usage Digest').value).toEqual(hexToBytes('11223344'));
    expect(byName(layer.fields, 'Management VID').value).toBe(200);
    expect(byName(layer.fields, 'Aggregated Port ID').value).toBe(0x01020304);
    const aggs = fieldsOf(layer).filter((f) => f.name === 'Aggregated Port ID');
    expect(aggs).toHaveLength(2);
    const deprecatedAgg = findField(layer.fields, (f) => f.name === 'Aggregation Status' && (f.displayValue ?? '').includes('Capability: 1, Enabled: 0'));
    expect(deprecatedAgg).toBeDefined();
    expect(byName(layer.fields, 'Object Identifier (OID)').displayValue).toBe('2b0601');
  });

  it('port subtype 5 is Interface Name text and port subtype 4 is Network Address', () => {
    const lldp = concatBytes(
      lldpTlv(1, concatBytes(u8(4), hexToBytes('001122334455'))),
      lldpTlv(2, concatBytes(u8(5), ascii('GE0/0/1'))),
      lldpTlv(3, u16be(120)),
      lldpTlv(2, concatBytes(u8(4), u8(1), hexToBytes('0a000002'))),
      lldpTlv(0, new Uint8Array(0)),
    );
    const decoded = decodePacket(bytesToHex(lldp), { startProtocol: 'lldp' });
    assertInvariants(decoded, 'lldp-port-subtypes');
    const layer = layerAt(decoded);
    const portIds = fieldsOf(layer).filter((f) => f.name === 'Port ID');
    expect(portIds[0]?.displayValue).toBe('GE0/0/1');
    expect(portIds[1]?.displayValue).toContain('10.0.0.2');
  });
});

// ===========================================================================
// 2. LACP
// ===========================================================================
describe('LACP audit fixes', () => {
  it('validates Actor/Partner length 20 and Collector length 16', () => {
    const good = concatBytes(
      u8(1), u8(1),
      u8(1), u8(20), new Uint8Array(18),
      u8(2), u8(20), new Uint8Array(18),
      u8(3), u8(16), new Uint8Array(14),
      u8(0), u8(0),
    );
    const decoded = decodePacket(bytesToHex(good), { startProtocol: 'lacp' });
    assertInvariants(decoded, 'lacp-good');
    const layer = layerAt(decoded);
    expect(byName(layer.fields, 'Actor Information TLV').isError).toBeUndefined();
    expect(byName(layer.fields, 'Partner Information TLV').isError).toBeUndefined();
    expect(byName(layer.fields, 'Collector Information TLV').isError).toBeUndefined();
    expect(byName(layer.fields, 'Actor Information TLV').length).toBe(20);
    expect(byName(layer.fields, 'Collector Information TLV').length).toBe(16);
  });

  it('marks length mismatch / truncation and records actual consumed bytes', () => {
    const mismatch = concatBytes(u8(1), u8(1), u8(1), u8(19), new Uint8Array(19), u8(0), u8(0));
    const d1 = decodePacket(bytesToHex(mismatch), { startProtocol: 'lacp' });
    assertInvariants(d1, 'lacp-mismatch');
    const actor = byName(layerAt(d1).fields, 'Actor Information TLV');
    expect(actor.isError).toBe(true);
    expect(actor.tags).toContain('Malformed Length');
    expect(actor.length).toBe(19);
    expect(actor.children?.find((c) => c.name === 'TLV Length')?.value).toBe(19);

    const truncated = concatBytes(u8(1), u8(1), u8(1), u8(20), new Uint8Array(8));
    const d2 = decodePacket(bytesToHex(truncated), { startProtocol: 'lacp' });
    assertInvariants(d2, 'lacp-truncated');
    const actor2 = byName(layerAt(d2).fields, 'Actor Information TLV');
    expect(actor2.isError).toBe(true);
    expect(actor2.tags).toContain('Truncated');
    expect(actor2.length).toBe(10);
  });

  it('rejects a Collector TLV with a non-16 length', () => {
    const badCollector = concatBytes(u8(1), u8(1), u8(3), u8(12), new Uint8Array(10), u8(0), u8(0));
    const decoded = decodePacket(bytesToHex(badCollector), { startProtocol: 'lacp' });
    assertInvariants(decoded, 'lacp-collector-bad');
    const collector = byName(layerAt(decoded).fields, 'Collector Information TLV');
    expect(collector.isError).toBe(true);
    expect(collector.tags).toContain('Malformed Length');
    expect(collector.length).toBe(12);
  });
});

// ===========================================================================
// 3. EFM OAM (802.3ah)
// ===========================================================================
const efmHeader = (code: number, flags = 0x0250): Uint8Array => concatBytes(u8(0x03), u16be(flags), u8(code));

describe('EFM OAM audit fixes', () => {
  it('parses the Huawei document Information TLV layout with 1-byte OAM Configuration', () => {
    // Huawei cd_feature_eth-oam_efm example: Version 0x01, Revision 9,
    // DTE State 0x00, OAM Configuration 0x0b, Max PDU 1518, OUI 000000.
    const docTlv = concatBytes(
      u8(0x01), u8(16),
      u8(1), u16be(9), u8(0x00), u8(0x0b), u16be(1518), hexToBytes('000000'), hexToBytes('00000000'),
      u8(0),
    );
    const decoded = decodePacket(bytesToHex(concatBytes(efmHeader(0), docTlv)), { startProtocol: 'oam' });
    assertInvariants(decoded, 'efm-doc-info');
    const layer = layerAt(decoded);
    expect(layer.docKey).toBe('cd_feature_eth-oam_efm');
    const cfg = byName(layer.fields, 'OAM Configuration');
    expect(cfg.length).toBe(1);
    expect(cfg.displayValue).toContain('OAM Mode (1 = Active): 1');
    expect(cfg.displayValue).toContain('Unidirectional: 1');
    expect(cfg.displayValue).toContain('Loopback: 0');
    expect(cfg.displayValue).toContain('Link Events: 1');
    expect(cfg.displayValue).toContain('Variable Retrieval: 0');
    expect(byName(layer.fields, 'OAMPDU Configuration (Max PDU Size)').value).toBe(1518);
    expect(byName(layer.fields, 'OUI').displayValue).toBe('00:00:00');
    const dte = byName(layer.fields, 'DTE State');
    expect(dte.displayValue).toContain('Parser Action: Forward non-OAMPDUs to higher sublayer');
    expect(dte.displayValue).toContain('Multiplexer Action: Forward non-OAMPDUs to lower sublayer');
  });

  it('parses DTE State Parser Action (2 bits) + Multiplexer Action (1 bit) and config bits', () => {
    const info = concatBytes(
      u8(0x01), u8(16),
      u8(1), u16be(0), u8(0x05), u8(0x1f), u16be(1518), hexToBytes('00e0fc'), hexToBytes('01020304'),
      u8(0),
    );
    const decoded = decodePacket(bytesToHex(concatBytes(efmHeader(0), info)), { startProtocol: 'oam' });
    assertInvariants(decoded, 'efm-info');
    const layer = layerAt(decoded);
    const state = byName(layer.fields, 'DTE State');
    // 0x05 = 00 000 101: Parser Action = 01 (Loopback), Multiplexer Action = 1 (Discard).
    expect(state.displayValue).toContain('Parser Action: Loopback non-OAMPDUs');
    expect(state.displayValue).toContain('Multiplexer Action: Discard non-OAMPDUs');
    const cfg = byName(layer.fields, 'OAM Configuration');
    expect(cfg.length).toBe(1);
    for (const bit of ['OAM Mode (1 = Active): 1', 'Unidirectional: 1', 'Loopback: 1', 'Link Events: 1', 'Variable Retrieval: 1']) {
      expect(cfg.displayValue).toContain(bit);
    }
    expect(byName(layer.fields, 'OUI').displayValue).toBe('00:e0:fc');
    expect(byName(layer.fields, 'Vendor Specific Info').displayValue).toBe('01020304');
  });

  it('parses Event Notification TLVs without a fabricated Version and with IEEE 802.3ah widths', () => {
    const evt = (type: number, body: Uint8Array): Uint8Array => concatBytes(u8(type), u8(2 + body.length), body);
    const t1 = evt(1, concatBytes(u16be(0x1234), u32be(1), u32be(2), u32be(3), u32be(4), u32be(5), u32be(6), u32be(7), u32be(8), u32be(9)));
    const t2 = evt(2, concatBytes(u16be(0x1234), u16be(10), u32be(20), u32be(30), u32be(40), u32be(50), u32be(60)));
    const t3 = evt(3, concatBytes(u16be(0x1234), u32be(10), u32be(20), u32be(30), u32be(40), u32be(50), u32be(60)));
    const t4 = evt(4, concatBytes(u16be(0x1234), u16be(10), u16be(20), u16be(30), u32be(40), u32be(50), u32be(60)));
    const decoded = decodePacket(bytesToHex(concatBytes(efmHeader(1), u16be(1), t1, t2, t3, t4, u8(0))), { startProtocol: 'oam' });
    assertInvariants(decoded, 'efm-event');
    const layer = layerAt(decoded);
    expect(findField(layer.fields, (f) => f.name === 'Version')).toBeUndefined();

    const all = fieldsOf(layer);
    expect(all.filter((f) => f.name === 'Event Time Stamp').length).toBe(4);
    const errRT = all.filter((f) => f.name === 'Error Running Total');
    expect(errRT).toHaveLength(4);
    for (const f of errRT) expect(f.length).toBe(8);
    const evRT = all.filter((f) => f.name === 'Event Running Total');
    expect(evRT).toHaveLength(4);
    for (const f of evRT) expect(f.length).toBe(4);
    expect(all.filter((f) => f.name === 'Event Time Stamp')[0]?.offset).toBe(8);

    const frame = all;
    expect(frame.find((f) => f.name === 'Errored Frame Window')?.length).toBe(2);
    expect(frame.find((f) => f.name === 'Errored Frame Threshold')?.length).toBe(4);
    expect(frame.find((f) => f.name === 'Errored Frame Threshold')?.value).toBe(20);
    expect(frame.find((f) => f.name === 'Errored Frames')?.length).toBe(4);
    expect(frame.find((f) => f.name === 'Errored Frame Period Window')?.length).toBe(4);
    expect(frame.find((f) => f.name === 'Errored Frame Seconds Summary Window')?.length).toBe(2);
    expect(frame.find((f) => f.name === 'Errored Frame Seconds Threshold')?.length).toBe(2);
    expect(frame.find((f) => f.name === 'Errored Frame Seconds Summary')?.length).toBe(2);
    expect(frame.find((f) => f.name === 'Errored Symbol Period Window')?.length).toBe(8);
    expect(frame.find((f) => f.name === 'Errored Symbols')?.length).toBe(8);
  });

  it('parses Organization Specific 0xFE Info and Event TLVs as OUI + vendor data', () => {
    const orgInfo = concatBytes(u8(0xfe), u8(2 + 3 + 4), hexToBytes('112233'), hexToBytes('aabbccdd'), u8(0));
    const d1 = decodePacket(bytesToHex(concatBytes(efmHeader(0), orgInfo)), { startProtocol: 'oam' });
    assertInvariants(d1, 'efm-org-info');
    const l1 = layerAt(d1);
    expect(byName(l1.fields, 'Organizationally Unique Identifier (OUI)').displayValue).toBe('11:22:33');
    expect(byName(l1.fields, 'Vendor Specific Data').displayValue).toBe('aabbccdd');
    expect(findField(l1.fields, (f) => f.name === 'OAM Version')).toBeUndefined();

    const orgEvt = concatBytes(u8(0xfe), u8(2 + 3 + 3), hexToBytes('445566'), hexToBytes('010203'), u8(0));
    const d2 = decodePacket(bytesToHex(concatBytes(efmHeader(1), u16be(1), orgEvt)), { startProtocol: 'oam' });
    assertInvariants(d2, 'efm-org-event');
    const l2 = layerAt(d2);
    expect(byName(l2.fields, 'Organizationally Unique Identifier (OUI)').displayValue).toBe('44:55:66');
    expect(findField(l2.fields, (f) => f.name === 'Event Time Stamp')).toBeUndefined();
  });

  it('parses Variable Request 2-byte Leaf and Variable Response Width/Value (incl. Indication)', () => {
    const req = concatBytes(efmHeader(0x02), u8(0x07), u16be(0x0006));
    const d1 = decodePacket(bytesToHex(req), { startProtocol: 'oam' });
    assertInvariants(d1, 'efm-var-request');
    const leaf = byName(layerAt(d1).fields, 'Leaf');
    expect(leaf.length).toBe(2);
    expect(leaf.value).toBe(6);

    const resp = concatBytes(
      efmHeader(0x03),
      u8(0x07), u16be(0x0006), u8(4), hexToBytes('01020304'),
      u8(0x07), u16be(0x0007), u8(0x80), // Width 0x80 = Indication (no Value)
    );
    const d2 = decodePacket(bytesToHex(resp), { startProtocol: 'oam' });
    assertInvariants(d2, 'efm-var-response');
    const l2 = layerAt(d2);
    const leaves = fieldsOf(l2).filter((f) => f.name === 'Leaf');
    expect(leaves).toHaveLength(2);
    for (const f of leaves) expect(f.length).toBe(2);
    const widths = fieldsOf(l2).filter((f) => f.name === 'Width');
    expect(widths).toHaveLength(2);
    expect(widths[0]?.value).toBe(4);
    expect(widths[1]?.displayValue).toContain('Indication');
    expect(byName(l2.fields, 'Value').displayValue).toBe('01020304');
  });
});

// ===========================================================================
// 4. CFM / Y.1731 (802.1ag)
// ===========================================================================
const cfmTlv = (type: number, value: Uint8Array): Uint8Array => concatBytes(u8(type), u16be(value.length), value);
function cfmPdu(opcode: number, flags: number, body: Uint8Array, tlvs: Uint8Array = u8(0), firstTlvOffset: number = body.length): Uint8Array {
  return concatBytes(u8(0x20), u8(opcode), u8(flags), u8(firstTlvOffset), body, tlvs);
}

describe('CFM / Y.1731 audit fixes', () => {
  it('parses TLV 1 Sender ID strict order, Port Status 0/1, Data, Reply Ingress/Egress, Egress IDs, Org TLV', () => {
    const senderId = concatBytes(u8(6), u8(4), hexToBytes('001122334455'), u8(0), u8(4), hexToBytes('0a000001'));
    const ingress = concatBytes(u8(1), hexToBytes('001122334455'), u8(2), u8(5), ascii('Gi'));
    const egress = concatBytes(u8(2), hexToBytes('66778899aabb'), u8(2), u8(5), ascii('Ge'));
    const tlvs = concatBytes(
      cfmTlv(1, senderId),
      cfmTlv(2, u8(0)), cfmTlv(2, u8(1)),
      cfmTlv(3, hexToBytes('aabbcc')),
      cfmTlv(5, ingress), cfmTlv(6, egress),
      cfmTlv(7, hexToBytes('1234001122334455')), // Unique ID 0x1234 + MAC 00:11:22:33:44:55
      cfmTlv(8, concatBytes(hexToBytes('1234001122334455'), hexToBytes('5678aabbccddeeff'))), // last + next
      cfmTlv(31, concatBytes(hexToBytes('0080c2'), u8(7), hexToBytes('deadbeef'))),
      u8(0),
    );
    const decoded = decodePacket(bytesToHex(cfmPdu(2, 0, u32be(1), tlvs)), { startProtocol: 'oam' });
    assertInvariants(decoded, 'cfm-tlvs');
    const layer = layerAt(decoded);
    expect(layer.docKey).toBe('cd_feature_eth-oam_cfm');
    expect(byName(layer.fields, 'Chassis ID Length').value).toBe(6);
    expect(byName(layer.fields, 'Chassis ID').displayValue).toBe('00:11:22:33:44:55');
    expect(byName(layer.fields, 'Management Address').displayValue).toBe('10.0.0.1');
    const ps = fieldsOf(layer).filter((f) => f.name === 'Port Status');
    expect(ps).toHaveLength(2);
    expect(ps[0]?.displayValue).toContain('psUp');
    expect(ps[1]?.displayValue).toContain('psBlocked');
    expect(byName(layer.fields, 'Data').displayValue).toBe('aabbcc');
    expect(byName(layer.fields, 'Ingress Action').displayValue).toContain('IngOK');
    expect(byName(layer.fields, 'Egress Action').displayValue).toContain('EgrDown');
    const portIds = fieldsOf(layer).filter((f) => f.name === 'Port ID');
    expect(portIds).toHaveLength(2);
    expect(portIds[0]?.displayValue).toBe('Gi');
    expect(portIds[1]?.displayValue).toBe('Ge');
    expect(byName(layer.fields, 'Egress Identifier').displayValue).toContain('00:11:22:33:44:55');
    expect(fieldsOf(layer).filter((f) => f.name === 'Last Egress Identifier')).toHaveLength(1);
    expect(fieldsOf(layer).filter((f) => f.name === 'Next Egress Identifier')).toHaveLength(1);
    expect(byName(layer.fields, 'Sub-Type').value).toBe(7);
    expect(byName(layer.fields, 'Value').displayValue).toBe('deadbeef');
  });

  it('uses 8-byte timestamps for 1DM/DMM/DMR and never fabricates a 4th DMR timestamp', () => {
    const ts = (seconds: number, nanoseconds: number): Uint8Array => concatBytes(u32be(seconds), u32be(nanoseconds));
    const one = decodePacket(bytesToHex(cfmPdu(45, 0, concatBytes(ts(0x01020304, 0x05060708), new Uint8Array(8)))), { startProtocol: 'oam' });
    assertInvariants(one, 'cfm-1dm');
    const tx1 = byName(layerAt(one).fields, 'TxTimeStampf (Transmit Timestamp, forward)');
    expect(tx1.length).toBe(8);
    expect(tx1.displayValue).toContain('16909060s');
    expect(tx1.displayValue).toContain('84281096ns');
    expect(byName(layerAt(one).fields, 'Reserved').length).toBe(8);

    const dmm = decodePacket(bytesToHex(cfmPdu(47, 0, concatBytes(ts(1, 2), new Uint8Array(24)))), { startProtocol: 'oam' });
    assertInvariants(dmm, 'cfm-dmm');
    expect(fieldsOf(layerAt(dmm)).filter((f) => f.name.includes('TimeStamp'))).toHaveLength(1);
    expect(byName(layerAt(dmm).fields, 'Reserved').length).toBe(24);

    const dmr = decodePacket(bytesToHex(cfmPdu(46, 0, concatBytes(ts(1, 2), ts(3, 4), ts(5, 6), new Uint8Array(8)))), { startProtocol: 'oam' });
    assertInvariants(dmr, 'cfm-dmr');
    expect(fieldsOf(layerAt(dmr)).filter((f) => f.name.includes('TimeStamp'))).toHaveLength(3);
    expect(fieldsOf(layerAt(dmr)).some((f) => f.name.includes('RxTimeStampb'))).toBe(false);
    expect(byName(layerAt(dmr).fields, 'Reserved').length).toBe(8);
  });

  it('uses a 3-bit AIS/LCK period field (100 = 1s, 110 = 1min)', () => {
    for (const [flags, expected] of [[0x80, '1 second'], [0xc0, '1 minute']] as [number, string][]) {
      const decoded = decodePacket(bytesToHex(cfmPdu(33, flags, new Uint8Array(0), u8(0), 0)), { startProtocol: 'oam' });
      assertInvariants(decoded, 'cfm-ais-' + flags);
      const period = byName(layerAt(decoded).fields, 'Period');
      expect(period.bitLength).toBe(3);
      expect(period.displayValue).toContain(expected);
    }
  });

  it('computes the CCM MA Name Format offset from the cumulative MAID fields', () => {
    const maid = new Uint8Array(48);
    maid.set(hexToBytes('0302414203024344'), 0);
    const body = concatBytes(u32be(1), u16be(100), maid, new Uint8Array(16));
    expect(body.length).toBe(70);
    const decoded = decodePacket(bytesToHex(cfmPdu(1, 0, body, u8(0), 70)), { startProtocol: 'oam' });
    assertInvariants(decoded, 'cfm-ccm-maid');
    const maFormat = byName(layerAt(decoded).fields, 'MA Name Format');
    // Common header 4 + Seq 4 + MEP ID 2 + MAID MD format/length/name (1+1+2=4) = 14.
    expect(maFormat.offset).toBe(14);
    expect(maFormat.value).toBe(3);
  });
});

// ===========================================================================
// 5. MPLS LSP Ping (RFC 8029)
// ===========================================================================
const echoHeader = (flags = 1): Uint8Array =>
  concatBytes(u16be(1), u16be(flags), u8(1), u8(2), u8(0), u8(0), u32be(0x12345678), u32be(1), u32be(1), u32be(2), u32be(3), u32be(4));
const topTlv = (type: number, value: Uint8Array): Uint8Array =>
  concatBytes(u16be(type), u16be(value.length), value, new Uint8Array((4 - (value.length % 4)) % 4));
const subFec = (type: number, value: Uint8Array): Uint8Array =>
  concatBytes(u16be(type), u16be(value.length), value, new Uint8Array((4 - (value.length % 4)) % 4));

function buildMplsPingFixture(): Uint8Array {
  // Huawei cd_feature_mpls-packet-ping example: FEC 128 Pseudowire (new),
  // Length 14, Sender 10.0.0.41, Remote 10.0.0.43, VC ID 0, Ethernet VLAN (4),
  // and Vendor Private (64512) with Vendor Id 2011 (Huawei).
  const fec10 = subFec(10, concatBytes(hexToBytes('0a000029'), hexToBytes('0a00002b'), u32be(0), u16be(4)));
  const fec9 = subFec(9, concatBytes(hexToBytes('0a00002b'), u32be(8), u16be(4)));
  const fec11 = subFec(11, concatBytes(
    hexToBytes('01010101'), hexToBytes('02020202'), u16be(4),
    u8(1), u8(2), hexToBytes('aabb'),
    u8(1), u8(1), u8(0xcc),
    u8(1), u8(1), u8(0xdd),
  ));
  const fec12 = subFec(12, concatBytes(hexToBytes('0a00002b'), u8(32)));
  const fec13 = subFec(13, concatBytes(hexToBytes('20010db8000000000000000000000001'), u8(128)));
  return concatBytes(
    echoHeader(1),
    topTlv(1, concatBytes(fec10, fec9, fec11, fec12, fec13)),
    topTlv(5, u32be(2011)),
    topTlv(64512, concatBytes(u32be(2011), hexToBytes('00070014000000010000000100000004ab00002900000002'))),
  );
}

describe('MPLS LSP Ping audit fixes', () => {
  it('parses FEC 128/129/9/10/11/12/13, vendor TLVs and Global Flags', () => {
    const decoded = decodePacket(bytesToHex(buildMplsPingFixture()), { startProtocol: 'mpls-ping' });
    assertInvariants(decoded, 'mpls-ping');
    const layer = layerAt(decoded);
    expect(layer.protocol).toBe('MPLS LSP Ping');
    const all = fieldsOf(layer);
    expect(all.filter((f) => f.name === 'Sender PE Address').length).toBe(2); // FEC 128 and FEC 129
    expect(byName(layer.fields, 'Sender PE Address').displayValue).toBe('10.0.0.41');
    expect(all.filter((f) => f.name === 'PW ID (VC ID)').length).toBe(2); // deprecated + current FEC 128
    expect(all.some((f) => f.name === 'PW Type (Encapsulation)' && f.value === 4)).toBe(true);
    expect(all.filter((f) => f.name === 'Remote PE Address' && f.displayValue === '10.0.0.43').length).toBe(2);
    expect(all.some((f) => f.name === 'AGI (Attachment Group Identifier) (Type 1)')).toBe(true);
    expect(all.some((f) => f.name === 'SAII (Source Attachment ID) (Type 1)')).toBe(true);
    expect(all.some((f) => f.name === 'TAII (Target Attachment ID) (Type 1)')).toBe(true);
    expect(all.some((f) => f.name === 'BGP Labeled IPv4 Prefix' && f.displayValue === '10.0.0.43/32')).toBe(true);
    expect(all.some((f) => f.name === 'BGP Labeled IPv6 Prefix' && (f.displayValue ?? '').includes('/128'))).toBe(true);
    const ent = byName(layer.fields, 'Enterprise Number');
    expect(ent.value).toBe(2011);
    expect(ent.displayValue).toContain('Huawei');
    expect(byName(layer.fields, 'Vendor Id (Enterprise Number)').value).toBe(2011);
    expect(byName(layer.fields, 'Vendor Private Value').displayValue).toBe('00070014000000010000000100000004ab00002900000002');
    expect(byName(layer.fields, 'Validate FEC Stack').value).toBe(1);
    expect(byName(layer.fields, 'Validate FEC Stack').bitOffset).toBe(15);
    expect(byName(layer.fields, 'Global Flags').displayValue).toContain('Validate FEC Stack: 1');
    const deprecated = findField(layer.fields, (f) => f.name.includes('FEC 128 Pseudowire (deprecated)'));
    expect(deprecated).toBeDefined();
    expect(deprecated?.length).toBe(14); // 4B sub-TLV header + 10B deprecated value
    // FEC 128 (new) Length 14 leaves 2 bytes of 4-byte alignment padding; the
    // Huawei doc shows these as MBZ (Must Be Zero).
    const mbz = findField(layer.fields, (f) => f.name === 'MBZ (Must Be Zero)');
    expect(mbz).toBeDefined();
    expect(mbz?.displayValue).toContain('0000');
  });
});

// ===========================================================================
// 6. MPLS (Ethernet PW / G-ACh)
// ===========================================================================
describe('MPLS audit fixes', () => {
  it('does not treat a VLAN-tagged raw Ethernet PW as having a control word', () => {
    const rawTagged = concatBytes(hexToBytes('001122334455'), hexToBytes('66778899aabb'), u16be(0x8100), u16be(100), u16be(0x0800), IP);
    const decoded = decodePacket(bytesToHex(concatBytes(hexToBytes('00064140'), rawTagged)), { startProtocol: 'mpls' });
    assertInvariants(decoded, 'mpls-raw-vlan-pw');
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['MPLS', 'Ethernet II (802.1Q)', 'IPv4']);
    expect(fieldsOf(decoded.layers[0]!).some((f) => f.name.includes('PW Ethernet Control Word'))).toBe(false);
    expect(decoded.layers[1]?.offset).toBe(4);
    expect(decoded.rawBytes.subarray(4, 10)).toEqual(hexToBytes('001122334455'));

    const rawQinQ = concatBytes(hexToBytes('001122334455'), hexToBytes('66778899aabb'), u16be(0x88a8), u16be(10), u16be(0x8100), u16be(20), u16be(0x0800), IP);
    const decodedQinQ = decodePacket(bytesToHex(concatBytes(hexToBytes('00064140'), rawQinQ)), { startProtocol: 'mpls' });
    assertInvariants(decodedQinQ, 'mpls-raw-qinq-pw');
    expect(decodedQinQ.layers[1]?.protocol).toBe('Ethernet II (QinQ)');
    expect(fieldsOf(decodedQinQ.layers[0]!).some((f) => f.name.includes('PW Ethernet Control Word'))).toBe(false);
  });

  it('dispatches G-ACh channel type 0x0001 to mpls-ping', () => {
    const decoded = decodePacket(
      bytesToHex(concatBytes(hexToBytes('0000d140'), hexToBytes('10000001'), echoHeader(0))),
      { startProtocol: 'mpls' },
    );
    assertInvariants(decoded, 'mpls-gach-ping');
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['MPLS', 'MPLS LSP Ping']);
  });
});

// ===========================================================================
// 7. ATM PWE3 (RFC 4717)
// ===========================================================================
const cell = (): Uint8Array => concatBytes(hexToBytes('00100200'), new Uint8Array(48));
function parseAtmDirect(bytes: Uint8Array, metadata: Record<string, unknown> = {}): { layer: ParsedLayer | null; metadata: Record<string, unknown> } {
  const reader = new PacketReader(bytes, 0);
  const context: ParseContext = { rawBytes: bytes, currentOffset: 0, layers: [], metadata: { ...metadata } };
  const layer = parseAtmPwe3(reader, context);
  return { layer, metadata: context.metadata };
}

describe('ATM PWE3 audit fixes', () => {
  it('handles an N:1 cell stream without the optional control word (direct and via MPLS)', () => {
    const noCw = concatBytes(cell(), cell());
    const direct = decodePacket(bytesToHex(noCw), { startProtocol: 'atm-pwe3' });
    assertInvariants(direct, 'atm-n1-no-cw');
    const layer = layerAt(direct);
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-N-1');
    expect(fieldsOf(layer).some((f) => f.name === 'PWE3 Control Word')).toBe(false);
    expect(fieldsOf(layer).filter((f) => f.name.startsWith('ATM Cell #'))).toHaveLength(2);
    expect(layer.summary).toContain('no Control Word');

    const viaMpls = decodePacket(bytesToHex(concatBytes(hexToBytes('00064140'), noCw)), { startProtocol: 'mpls' });
    assertInvariants(viaMpls, 'atm-n1-no-cw-mpls');
    expect(viaMpls.layers.map((l) => l.protocol)).toEqual(['MPLS', 'ATM PWE3']);
    const pw = viaMpls.layers[1]!;
    expect(pw.docKey).toBe('cd_feature_ATM_PWE3-N-1');
    expect(pw.fields.filter((f) => f.name.startsWith('ATM Cell #'))).toHaveLength(2);
  });

  it('uses N:1-specific control-word field naming and still parses CW + cells', () => {
    const decoded = decodePacket(bytesToHex(concatBytes(hexToBytes('00000001'), cell())), { startProtocol: 'atm-pwe3' });
    assertInvariants(decoded, 'atm-n1-cw');
    const layer = layerAt(decoded);
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-N-1');
    expect(byName(layer.fields, 'PWE3 Control Word')).toBeDefined();
    expect(byName(layer.fields, 'Flags (unused in N:1)')).toBeDefined();
    expect(byName(layer.fields, 'Length (unused in N:1)')).toBeDefined();
    expect(byName(layer.fields, 'Sequence Number').value).toBe(1);
    expect(fieldsOf(layer).filter((f) => f.name.startsWith('ATM Cell #'))).toHaveLength(1);
  });

  it('SDU mode branches on CW T bit: T=1 parses ATM cells, T=0 parses the AAL5 SDU', () => {
    const t1Cw = concatBytes(u8(0x08), u8(0x00), u16be(1)); // 0000 | Flags(T=1) | Res=0 | Len=0 | Seq=1
    const r1 = parseAtmDirect(concatBytes(t1Cw, cell()), { atmPwe3Mode: 'sdu' });
    expect(r1.layer).not.toBeNull();
    expect(r1.layer?.docKey).toBe('cd_feature_ATM_PWE3-sdu');
    expect(r1.layer?.fields.some((f) => f.name.startsWith('ATM Cell #'))).toBe(true);
    expect(r1.metadata.atmPwe3ResolvedMode).toBe('sdu');

    const aal5Sdu = concatBytes(hexToBytes('aaaa030000000800'), IP);
    const t0Cw = concatBytes(u8(0x00), u8(0x00), u16be(1));
    const r0 = parseAtmDirect(concatBytes(t0Cw, aal5Sdu), { atmPwe3Mode: 'sdu' });
    expect(r0.layer).not.toBeNull();
    expect(r0.layer?.docKey).toBe('cd_feature_ATM_PWE3-sdu');
    expect(r0.layer?.fields.some((f) => f.name.startsWith('ATM Cell #'))).toBe(false);
    expect(r0.layer?.nextProtocol).toEqual({ ns: 'ethertype', value: 0x0800 });
    expect(r0.metadata.atmPwe3ResolvedMode).toBe('sdu');
  });

  it('PDU mode flags a non-48-byte-multiple PDU while accepting a valid 48-byte-multiple PDU', () => {
    const genericCwM1 = concatBytes(u8(0x00), u16be(1), u8(0x80)); // 4B Generic CW, M=1
    const sdu = concatBytes(hexToBytes('aaaa030000000800'), IP);
    const notMultiple = concatBytes(sdu, new Uint8Array(22)); // 50 bytes
    expect(notMultiple.length % 48).toBe(2);
    const bad = parseAtmDirect(concatBytes(genericCwM1, notMultiple), { atmPwe3Mode: 'pdu' });
    expect(bad.layer?.docKey).toBe('cd_feature_ATM_PWE3-pdu');
    expect(bad.layer?.warnings?.some((w) => w.includes('not a multiple of 48'))).toBe(true);

    const validPdu = concatBytes(sdu, new Uint8Array(12), u8(0), u8(0), u16be(sdu.length), hexToBytes('deadbeef'));
    expect(validPdu.length).toBe(48);
    const good = parseAtmDirect(concatBytes(genericCwM1, validPdu), { atmPwe3Mode: 'pdu' });
    expect(good.layer?.docKey).toBe('cd_feature_ATM_PWE3-pdu');
    expect((good.layer?.warnings ?? []).some((w) => w.includes('not a multiple of 48'))).toBe(false);
  });
});

// ===========================================================================
// 8. IS-IS / SR extensions
// ===========================================================================
function isisTlv(type: number, value: Uint8Array): Uint8Array {
  return concatBytes(u8(type), u8(value.length), value);
}
function buildLsp(...tlvs: Uint8Array[]): Uint8Array {
  const body = concatBytes(...tlvs);
  const hdr = new Uint8Array(27);
  hdr[0] = 0x83; hdr[1] = 27; hdr[2] = 1; hdr[3] = 0; hdr[4] = 18; hdr[5] = 1;
  const pduLen = 27 + body.length;
  hdr[8] = (pduLen >> 8) & 0xff; hdr[9] = pduLen & 0xff;
  hdr[10] = 0x04; hdr[11] = 0xb0;
  return concatBytes(hdr, body);
}
function decodeIsis(bytes: Uint8Array): DecodedPacket {
  return decodePacket(bytesToHex(bytes), { startProtocol: 'isis' });
}
function getIsisTlv(layer: ParsedLayer, name: string): ParsedField {
  const field = findField(layer.fields, (f) => f.name.startsWith('TLV:') && f.name.includes(name));
  expect(field, 'missing IS-IS TLV: ' + name).toBeDefined();
  return field as ParsedField;
}
const ENDX_VALUE = concatBytes(u8(0), u8(0), u8(1), u16be(5), hexToBytes('20010db8000000000000000000000001'), u8(0));
const ENDX_SUBTLV = concatBytes(u8(43), u8(ENDX_VALUE.length), ENDX_VALUE);

describe('IS-IS audit fixes', () => {
  it('parses TLV 3 (ES Neighbors), 4 (Partition Designated L2 IS), 7 (SNPA) and 131 (Inter-Domain Info)', () => {
    const lsp = buildLsp(
      isisTlv(3, concatBytes(
        hexToBytes('14808080'), hexToBytes('000000000001'),
        hexToBytes('14808080'), hexToBytes('000000000002'),
      )),
      isisTlv(4, hexToBytes('00000000000301')),
      isisTlv(7, concatBytes(hexToBytes('001122334455'), hexToBytes('66778899aabb'))),
      isisTlv(131, concatBytes(u8(2), u16be(65001))),
    );
    const decoded = decodeIsis(lsp);
    assertInvariants(decoded, 'isis-3-4-7-131');
    const layer = layerAt(decoded);
    expect(getIsisTlv(layer, 'ES Neighbors').displayValue).toBe('0000.0000.0001, 0000.0000.0002');
    const es1 = findField(layer.fields, (f) => f.name === 'ES Neighbor 1')!;
    expect(es1.length).toBe(10);
    expect(es1.displayValue).toContain('Default Metric: 20');
    expect(es1.children?.find((c) => c.name === 'Delay Metric')?.displayValue).toBe('Not supported');
    expect(getIsisTlv(layer, 'Partition Designated Level 2 IS').displayValue).toBe('0000.0000.0003.01');
    const snpa = getIsisTlv(layer, 'IS Neighbors (SNPA Address)');
    expect((snpa.children ?? []).filter((c) => c.name.startsWith('Neighbor SNPA'))).toHaveLength(2);
    const t131 = getIsisTlv(layer, 'Inter-Domain Routing Protocol Information');
    expect((t131.children ?? []).find((c) => c.name === 'Autonomous System Number')?.value).toBe(65001);
  });

  it('wires TLVs 23/223 (IS Neighbor Attribute) and 141 (Inter-AS Reachability) into adjacency sub-TLVs', () => {
    const neighbor = concatBytes(hexToBytes('000000000003'), u8(1), new Uint8Array([0, 0, 10]), u8(2 + ENDX_VALUE.length), ENDX_SUBTLV);
    const cases: { name: string; tlv: Uint8Array }[] = [
      { name: 'TLV 23', tlv: isisTlv(23, neighbor) },
      { name: 'TLV 223', tlv: isisTlv(223, concatBytes(u16be(2), neighbor)) },
      { name: 'TLV 141', tlv: isisTlv(141, concatBytes(hexToBytes('01010101'), new Uint8Array([0, 0, 10]), u8(0x80), u8(2 + ENDX_VALUE.length), ENDX_SUBTLV)) },
    ];
    for (const item of cases) {
      const decoded = decodeIsis(buildLsp(item.tlv));
      assertInvariants(decoded, 'isis-' + item.name);
      const layer = layerAt(decoded);
      expect(findField(layer.fields, (f) => f.name === 'SRv6 End.X SID Sub-TLV (43)'), item.name + ' End.X').toBeDefined();
      expect(layer.docKey, item.name + ' docKey').toBe('cd_feature_segment_routing_ipv6_message_1');
    }
  });

  it('parses Router Capability FAD(26), IPv6 TE Router ID(12) and SRv6 Capabilities optional sub-sub-TLVs', () => {
    const sub25 = isisTlv(25, concatBytes(u16be(0x4000), u8(1), u8(4), u8(32), u8(16), u8(16), u8(8)));
    const sub26 = isisTlv(26, concatBytes(u8(128), u8(0), u8(0), u8(128), u8(4), u8(1), u8(0x80)));
    const sub12 = isisTlv(12, hexToBytes('20010db8000000000000000000000099'));
    const decoded = decodeIsis(buildLsp(isisTlv(242, concatBytes(hexToBytes('01010101'), u8(0x01), sub25, sub26, sub12))));
    assertInvariants(decoded, 'isis-242-srv6');
    const layer = layerAt(decoded);
    expect(layer.docKey).toBe('cd_feature_segment_routing_ipv6_message_1');
    const t242 = getIsisTlv(layer, 'Router Capability');
    expect(findField(t242.children, (f) => f.name === 'SID Structure Sub-sub-TLV (1)')).toBeDefined();
    const fad = findField(t242.children, (f) => f.name === 'Flexible Algorithm Definition (FAD) Sub-TLV (26)');
    expect(fad).toBeDefined();
    expect(fad?.children?.find((c) => c.name === 'Flex-Algorithm')?.value).toBe(128);
    expect(fad?.children?.find((c) => c.name === 'Metric-Type')?.value).toBe(0);
    expect(fad?.children?.find((c) => c.name === 'Calc-Type')?.value).toBe(0);
    expect(fad?.children?.find((c) => c.name === 'Priority')?.value).toBe(128);
    expect(fad?.children?.some((c) => c.name === 'FAD Sub-TLV 4')).toBe(true);
    expect(findField(t242.children, (f) => f.name === 'IPv6 TE Router ID Sub-TLV (12)')?.displayValue).toBe('2001:db8::99');
  });

  it('keeps SR-MPLS docKey when only SR-MPLS sub-TLVs are present and masks 3-byte SID/Label to 20 bits', () => {
    const sub2 = isisTlv(2, concatBytes(u8(0xc0), hexToBytes('000064'), u8(1), u8(3), hexToBytes('abcdef')));
    const decoded = decodeIsis(buildLsp(isisTlv(242, concatBytes(hexToBytes('01010101'), u8(0x01), sub2))));
    assertInvariants(decoded, 'isis-242-srmpls');
    const layer = layerAt(decoded);
    expect(layer.docKey).toBe('cd_feature_segment_routing_message_ISIS');
    expect(findField(layer.fields, (f) => f.name === 'SID/Label')?.value).toBe(0xbcdef);
  });

  it('keeps range cursor/length consistent when subLen exceeds remaining bytes', () => {
    const sub2 = isisTlv(2, concatBytes(u8(0xc0), hexToBytes('000064'), u8(1), u8(0x20), u8(0xab)));
    const decoded = decodeIsis(buildLsp(isisTlv(242, concatBytes(hexToBytes('01010101'), u8(0x01), sub2))));
    assertInvariants(decoded, 'isis-242-truncated-range');
    const layer = layerAt(decoded);
    const range = findField(layer.fields, (f) => f.name === 'SR Range 1');
    expect(range).toBeDefined();
    expect(range?.length).toBe(6); // 3B range size + 2B sub-TLV header + 1B present
    const bad = range?.children?.find((c) => c.name === 'Sub-TLV 1');
    expect(bad?.isError).toBe(true);
    expect(bad?.tags).toContain('Truncated');
    expect(bad?.length).toBe(3);
    expect((bad?.offset ?? 0) + (bad?.length ?? 0)).toBe((range?.offset ?? 0) + (range?.length ?? 0));
  });

  it('parses Prefix Attribute Flags sub-TLV 4 and BIER MPLS Encapsulation sub-sub-TLV 1', () => {
    const tlv135 = isisTlv(135, concatBytes(u32be(10), u8(0x58), hexToBytes('0a0101'), u8(3), u8(4), u8(1), u8(0xe0)));
    const bierInfo = concatBytes(u8(0), u8(0), u8(0), u16be(13), u8(1), u8(4), u8(0x03), u8(0x21), u8(0x23), u8(0x45));
    const sub32 = isisTlv(32, bierInfo);
    const tlv236 = isisTlv(236, concatBytes(u32be(10), u8(0x20), u8(128), hexToBytes('20010db8000000000000000000000001'), u8(sub32.length), sub32));
    const decoded = decodeIsis(buildLsp(tlv135, tlv236));
    assertInvariants(decoded, 'isis-prefix-flags-bier-mpls');
    const layer = layerAt(decoded);
    expect(layer.docKey).toBe('cd_feature_bierv6_2_message_format');
    const paf = findField(layer.fields, (f) => f.name === 'Prefix Attribute Flags Sub-TLV (4)');
    expect(paf).toBeDefined();
    expect(paf?.displayValue).toContain('X');
    expect(paf?.displayValue).toContain('R');
    expect(paf?.displayValue).toContain('N');
    const mplsEncap = findField(layer.fields, (f) => f.name === 'BIER MPLS Encapsulation (Sub-sub-TLV 1)');
    expect(mplsEncap).toBeDefined();
    expect(mplsEncap?.children?.find((c) => c.name === 'Max-SI')?.value).toBe(3);
    expect(mplsEncap?.children?.find((c) => c.name === 'Label')?.value).toBe(0x12345);
    expect(mplsEncap?.children?.find((c) => c.name === 'BitString Length (BSL)')?.value).toBe(2);
  });
});

// ===========================================================================
// 9. Bundled SAMPLE_PACKETS compatibility
// ===========================================================================
describe('SAMPLE_PACKETS compatibility', () => {
  it('decodes all samples without errors and keeps the audit-related doc keys', () => {
    for (const sample of SAMPLE_PACKETS) {
      const decoded = decodePacket(sample.hex, sample.startProtocol ? { startProtocol: sample.startProtocol } : undefined);
      expect(decoded.error, sample.id).toBeFalsy();
      expect(decoded.layers.length, sample.id).toBeGreaterThan(0);
      assertBoundsOnly(decoded, 'sample ' + sample.id);
    }
    const expected: Record<string, string> = {
      'link-lacp-slow-proto': 'cd_feature_lacp_message_format',
      'link-lldp-discovery': 'cd_feature_lldp_message_format',
      'link-oam-cfm-ccm': 'cd_feature_eth-oam_cfm',
      'link-oam-efm-8023ah': 'cd_feature_eth-oam_efm',
      'mpls-echo-lsp-ping-req': 'cd_feature_mpls-packet-ping',
      'mpls-echo-lsp-ping-reply': 'cd_feature_mpls-packet-ping',
      'mpls-atm-pwe3': 'cd_feature_ATM_PWE3-N-1',
      'route-isis-l1-lsp': 'cd_feature_isis_message_LSP',
    };
    for (const [id, docKey] of Object.entries(expected)) {
      const sample = SAMPLE_PACKETS.find((s) => s.id === id);
      expect(sample, 'missing sample ' + id).toBeDefined();
      const decoded = decodePacket(sample!.hex, sample!.startProtocol ? { startProtocol: sample!.startProtocol } : undefined);
      expect(decoded.layers.some((l) => l.docKey === docKey), id + ' docKey ' + docKey).toBe(true);
    }
  });
});

// ===========================================================================
// 10. Truncation fuzz over every prefix of representative fixtures
// ===========================================================================
function buildIsisCombinedFixture(): Uint8Array {
  const neighbor = concatBytes(hexToBytes('000000000003'), u8(1), new Uint8Array([0, 0, 10]), u8(2 + ENDX_VALUE.length), ENDX_SUBTLV);
  return buildLsp(
    isisTlv(3, concatBytes(
      hexToBytes('14808080'), hexToBytes('000000000001'),
      hexToBytes('14808080'), hexToBytes('000000000002'),
    )),
    isisTlv(4, hexToBytes('00000000000301')),
    isisTlv(7, hexToBytes('001122334455')),
    isisTlv(131, concatBytes(u8(2), u16be(65001))),
    isisTlv(23, neighbor),
    isisTlv(141, concatBytes(hexToBytes('01010101'), new Uint8Array([0, 0, 10]), u8(0x80), u8(2 + ENDX_VALUE.length), ENDX_SUBTLV)),
    isisTlv(223, concatBytes(u16be(2), neighbor)),
    isisTlv(242, concatBytes(
      hexToBytes('01010101'), u8(1),
      isisTlv(25, concatBytes(u16be(0x4000), u8(1), u8(4), u8(32), u8(16), u8(16), u8(8))),
      isisTlv(26, concatBytes(u8(128), u8(0), u8(0), u8(128))),
      isisTlv(12, hexToBytes('20010db8000000000000000000000099')),
    )),
    isisTlv(135, concatBytes(u32be(10), u8(0x58), hexToBytes('0a0101'), u8(3), u8(4), u8(1), u8(0xe0))),
    isisTlv(236, concatBytes(u32be(10), u8(0x20), u8(128), hexToBytes('20010db8000000000000000000000001'), u8(13), u8(32), u8(11), u8(0), u8(0), u8(0), u16be(13), u8(1), u8(4), u8(0x03), u8(0x21), u8(0x23), u8(0x45))),
  );
}

describe('Truncation fuzz (bounds safety for every prefix)', () => {
  it('never throws or produces out-of-bounds fields for every truncated prefix', () => {
    const rawTagged = concatBytes(hexToBytes('001122334455'), hexToBytes('66778899aabb'), u16be(0x8100), u16be(100), u16be(0x0800), IP);
    const cfmTlvs = concatBytes(
      u8(0x20), u8(43), u8(0), u8(4), u32be(1),
      cfmTlv(1, concatBytes(u8(6), u8(4), hexToBytes('001122334455'), u8(0), u8(4), hexToBytes('0a000001'))),
      cfmTlv(2, u8(1)),
      cfmTlv(5, concatBytes(u8(1), hexToBytes('001122334455'), u8(2), u8(5), ascii('Gi'))),
      cfmTlv(8, concatBytes(hexToBytes('1234001122334455'), hexToBytes('5678aabbccddeeff'))),
      cfmTlv(31, concatBytes(hexToBytes('0080c2'), u8(7), hexToBytes('deadbeef'))),
      u8(0),
    );
    const cfmDmr = cfmPdu(46, 0, concatBytes(u32be(1), u32be(2), u32be(3), u32be(4), u32be(5), u32be(6), new Uint8Array(8)));
    const maid = new Uint8Array(48);
    maid.set(hexToBytes('0302414203024344'), 0);
    const cfmCcm = cfmPdu(1, 0, concatBytes(u32be(1), u16be(100), maid, new Uint8Array(16)), u8(0), 70);
    const corpus: { name: string; hex: string; start: string }[] = [
      { name: 'lldp', hex: bytesToHex(buildLldpFixture()), start: 'lldp' },
      { name: 'lacp', hex: bytesToHex(concatBytes(u8(1), u8(1), u8(1), u8(20), new Uint8Array(18), u8(2), u8(20), new Uint8Array(18), u8(3), u8(16), new Uint8Array(14), u8(0), u8(0))), start: 'lacp' },
      { name: 'efm-info', hex: bytesToHex(concatBytes(efmHeader(0), u8(1), u8(16), u8(1), u16be(0), u8(0), u8(0x1f), u16be(1518), hexToBytes('00e0fc'), new Uint8Array(4), u8(0))), start: 'oam' },
      { name: 'efm-event', hex: bytesToHex(concatBytes(efmHeader(1), u16be(1), u8(1), u8(40), u16be(1), u32be(1), u32be(2), u32be(3), u32be(4), u32be(5), u32be(6), u32be(7), u32be(8), u32be(9), u8(0))), start: 'oam' },
      { name: 'efm-var', hex: bytesToHex(concatBytes(efmHeader(3), u8(7), u16be(6), u8(4), hexToBytes('01020304'), u8(0))), start: 'oam' },
      { name: 'cfm-tlvs', hex: bytesToHex(cfmTlvs), start: 'oam' },
      { name: 'cfm-dmr', hex: bytesToHex(cfmDmr), start: 'oam' },
      { name: 'cfm-ccm', hex: bytesToHex(cfmCcm), start: 'oam' },
      { name: 'mpls-ping', hex: bytesToHex(buildMplsPingFixture()), start: 'mpls-ping' },
      { name: 'mpls-tagged-pw', hex: bytesToHex(concatBytes(hexToBytes('00064140'), rawTagged)), start: 'mpls' },
      { name: 'mpls-ach-ping', hex: bytesToHex(concatBytes(hexToBytes('0000d140'), hexToBytes('10000001'), echoHeader(0))), start: 'mpls' },
      { name: 'atm-n1-no-cw', hex: bytesToHex(concatBytes(cell(), cell())), start: 'atm-pwe3' },
      { name: 'atm-n1-cw', hex: bytesToHex(concatBytes(hexToBytes('00000001'), cell())), start: 'atm-pwe3' },
      { name: 'atm-1to1', hex: bytesToHex(concatBytes(hexToBytes('00000100'), new Uint8Array(48))), start: 'atm-pwe3' },
      { name: 'atm-pdu', hex: bytesToHex(concatBytes(hexToBytes('00000180'), hexToBytes('aaaa030000000800'), IP, new Uint8Array(12), u8(0), u8(0), u16be(28), hexToBytes('deadbeef'))), start: 'atm-pwe3' },
      { name: 'atm-sdu', hex: bytesToHex(concatBytes(hexToBytes('00000001'), hexToBytes('aaaa030000000800'), IP)), start: 'atm-pwe3' },
      { name: 'isis-all', hex: bytesToHex(buildIsisCombinedFixture()), start: 'isis' },
    ];
    for (const item of corpus) {
      const bytes = hexToBytes(item.hex);
      for (let len = 1; len < bytes.length; len++) {
        const label = item.name + '[0..' + len + ']';
        let decoded: DecodedPacket;
        try {
          decoded = decodePacket(bytesToHex(bytes.subarray(0, len)), { startProtocol: item.start });
        } catch (error) {
          throw new Error(label + ' threw: ' + String(error), { cause: error });
        }
        assertBoundsOnly(decoded, label);
      }
    }
    // Forced ATM SDU (T=1) / PDU metadata modes through the parser directly.
    for (const item of [
      { name: 'atm-sdu-t1', bytes: concatBytes(u8(0x08), u8(0), u16be(1), cell()), mode: 'sdu' },
      { name: 'atm-pdu-not-multiple', bytes: concatBytes(u8(0), u16be(1), u8(0x80), hexToBytes('aaaa030000000800'), IP), mode: 'pdu' },
    ]) {
      for (let len = 1; len <= item.bytes.length; len++) {
        const prefix = item.bytes.subarray(0, len);
        let layer: ParsedLayer | null;
        try {
          layer = parseAtmDirect(prefix, { atmPwe3Mode: item.mode }).layer;
        } catch (error) {
          throw new Error(item.name + '[' + len + '] threw: ' + String(error), { cause: error });
        }
        if (layer) {
          assertBoundsOnly({ rawHex: '', rawBytes: prefix, length: prefix.length, layers: [layer], detection: { initialProtocol: '', confidence: 0, reason: '' }, warnings: [] }, item.name + '[' + len + ']');
        }
      }
    }
  });
});

// ===========================================================================
// 11. Re-audit fixes: IS-IS TLV 2/3 + ID Length, LACP Marker, CFM opcodes,
//     MPLS raw Ethernet PW heuristics, DSMAP/DDMAP IPv6 Unnumbered lengths
// ===========================================================================
describe('S2 link/MPLS re-audit fixes', () => {
  it('parses TLV 2 with one TLV-level Virtual Flag and declares 11-byte entries', () => {
    const entries = concatBytes(
      hexToBytes('14808080'), hexToBytes('00000000000301'),
      hexToBytes('0a808080'), hexToBytes('00000000000402'),
    );
    const decoded = decodeIsis(buildLsp(isisTlv(2, concatBytes(u8(1), entries))));
    assertInvariants(decoded, 'isis-tlv2');
    const layer = layerAt(decoded);
    const tlv2 = getIsisTlv(layer, 'IS Neighbors (LSP)');
    expect(tlv2.displayValue).toBe('2 neighbor(s)');
    const virtual = (tlv2.children ?? []).filter((c) => c.name === 'Virtual Flag');
    expect(virtual).toHaveLength(1);
    expect(virtual[0]?.value).toBe(1);
    expect(virtual[0]?.offset).toBe(29);
    const n1 = findField(tlv2.children, (f) => f.name === 'Neighbor 1')!;
    expect(n1.value).toBe('0000.0000.0003.01');
    expect(n1.offset).toBe(30);
    expect(n1.length).toBe(11);
    expect(n1.displayValue).toContain('Default Metric: 20');
    expect(n1.children?.find((c) => c.name === 'Delay Metric')?.displayValue).toBe('Not supported');
    const n2 = findField(tlv2.children, (f) => f.name === 'Neighbor 2')!;
    expect(n2.value).toBe('0000.0000.0004.02');
    expect(n2.displayValue).toContain('Default Metric: 10');
  });

  it('threads ID Length 1..8 and 255 (null System ID) through PDU System ID readers', () => {
    const p2pHello = (idLen: number, sysIdHex: string): Uint8Array => {
      const sys = hexToBytes(sysIdHex);
      const totalLen = 8 + 1 + sys.length + 2 + 2 + 1;
      return concatBytes(
        new Uint8Array([0x83, totalLen, 0x01, idLen, 0x11, 0x01, 0x00, 0x00]),
        u8(0x01),
        sys,
        u16be(10),
        u16be(totalLen),
        u8(1),
      );
    };
    const len2 = decodeIsis(p2pHello(2, 'abcd'));
    assertInvariants(len2, 'isis-p2p-idlen2');
    const l2 = layerAt(len2);
    expect(l2.fields.find((f) => f.name === 'ID Length')?.displayValue).toContain('2 bytes');
    const src2 = findField(l2.fields, (f) => f.name === 'Source System ID')!;
    expect(src2.value).toBe('abcd');
    expect(src2.length).toBe(2);
    expect(src2.offset).toBe(9);

    const len255 = decodeIsis(p2pHello(255, ''));
    assertInvariants(len255, 'isis-p2p-idlen255');
    const l255 = layerAt(len255);
    expect(l255.fields.find((f) => f.name === 'ID Length')?.displayValue).toBe('0 bytes (null System ID, raw 255)');
    const src255 = findField(l255.fields, (f) => f.name === 'Source System ID')!;
    expect(src255.value).toBe('(empty)');
    expect(src255.length).toBe(0);
  });

  it('keeps unknown LACP TLV data inside the TLV and bounds Marker TLV lengths', () => {
    const unknown = concatBytes(u8(1), u8(1), u8(1), u8(20), new Uint8Array(18), u8(5), u8(4), u8(0xaa), u8(0xbb), u8(0), u8(0));
    const dU = decodePacket(bytesToHex(unknown), { startProtocol: 'lacp' });
    assertInvariants(dU, 'lacp-unknown');
    const unknownField = layerAt(dU).fields.find((f) => f.name.startsWith('Unknown LACP TLV'))!;
    expect(unknownField.length).toBe(4);
    const data = unknownField.children?.find((c) => c.name === 'Data');
    expect(data).toBeDefined();
    expect(data!.offset).toBe(unknownField.offset + 2);
    expect(data!.length).toBe(2);
    expect(data!.displayValue).toBe('aabb');
    expect(data!.offset + data!.length).toBeLessThanOrEqual(unknownField.offset + unknownField.length);

    const marker = (tlvHex: string, trailingHex = '0000'): Uint8Array =>
      concatBytes(u8(2), u8(1), hexToBytes(tlvHex), hexToBytes(trailingHex));
    const value16 = '1234' + 'aabbccddeeff' + '11223344' + '0000';
    const good = decodePacket(bytesToHex(marker('01' + '10' + value16)), { startProtocol: 'lacp' });
    assertInvariants(good, 'marker-good');
    const goodField = findField(layerAt(good).fields, (f) => f.name.startsWith('Marker Information TLV'))!;
    expect(goodField.length).toBe(16);
    expect(goodField.isError).toBeUndefined();
    expect(goodField.children?.map((c) => c.length)).toEqual([2, 6, 4, 2]);

    const shortTlv = decodePacket(bytesToHex(marker('01' + '0c' + '1234aabbccddeeff1122')), { startProtocol: 'lacp' });
    assertInvariants(shortTlv, 'marker-short');
    const shortField = findField(layerAt(shortTlv).fields, (f) => f.name.startsWith('Marker Information TLV'))!;
    expect(shortField.length).toBe(12);
    expect(shortField.isError).toBe(true);
    expect(shortField.tags).toContain('Malformed Length');

    const trunc = decodePacket(bytesToHex(marker('01' + '10' + '1234aabbccdd', '')), { startProtocol: 'lacp' });
    assertInvariants(trunc, 'marker-truncated');
    const truncField = findField(layerAt(trunc).fields, (f) => f.name.startsWith('Truncated Marker TLV'))!;
    expect(truncField.length).toBe(8);
    expect(truncField.isError).toBe(true);
    expect(truncField.tags).toContain('Truncated');
  });

  it('decodes CFM TST, APS and MCC bodies and flags an overlong First TLV Offset', () => {
    const tstBody = concatBytes(u32be(0x01020304), u8(32), u16be(2), hexToBytes('aabb'));
    const tst = decodePacket(bytesToHex(cfmPdu(37, 0, tstBody, u8(0), tstBody.length)), { startProtocol: 'oam' });
    assertInvariants(tst, 'cfm-tst');
    const tstLayer = layerAt(tst);
    expect(fieldsOf(tstLayer).find((f) => f.name === 'Sequence Number')?.value).toBe(0x01020304);
    const inlineTest = byName(tstLayer.fields, 'Test TLV');
    expect(inlineTest.offset).toBe(8);
    expect(inlineTest.length).toBe(5);
    expect(inlineTest.displayValue).toBe('200002aabb');

    const tstTlv = decodePacket(bytesToHex(cfmPdu(37, 0, u32be(7), concatBytes(cfmTlv(32, hexToBytes('aabb')), u8(0)), 4)), { startProtocol: 'oam' });
    assertInvariants(tstTlv, 'cfm-tst-tlv');
    expect(findField(layerAt(tstTlv).fields, (f) => f.name.startsWith('Test TLV (Type 32)'))).toBeDefined();

    const aps = decodePacket(bytesToHex(cfmPdu(39, 0, hexToBytes('12030400'), u8(0), 4)), { startProtocol: 'oam' });
    assertInvariants(aps, 'cfm-aps');
    const apsField = byName(layerAt(aps).fields, 'APS Specific Information');
    expect(apsField.length).toBe(4);
    expect(findField(apsField.children, (f) => f.name === 'Request/State')?.value).toBe(1);
    expect(findField(apsField.children, (f) => f.name === 'Protection Type')?.value).toBe(2);
    expect(findField(apsField.children, (f) => f.name === 'Requested Signal Number')?.value).toBe(3);
    expect(findField(apsField.children, (f) => f.name === 'Bridged Signal Number')?.value).toBe(4);

    const mccBody = concatBytes(hexToBytes('0080c2'), u8(0x07), hexToBytes('deadbeef'));
    const mcc = decodePacket(bytesToHex(cfmPdu(41, 0, mccBody, u8(0), mccBody.length)), { startProtocol: 'oam' });
    assertInvariants(mcc, 'cfm-mcc');
    const mccLayer = layerAt(mcc);
    expect(byName(mccLayer.fields, 'OUI').displayValue).toBe('00:80:c2');
    expect(byName(mccLayer.fields, 'SubOpCode').value).toBe(7);
    expect(byName(mccLayer.fields, 'MCC Data').displayValue).toBe('deadbeef');

    const overlong = decodePacket(bytesToHex(cfmPdu(2, 0, u32be(1), new Uint8Array(0), 10)), { startProtocol: 'oam' });
    assertInvariants(overlong, 'cfm-overlong-offset');
    const overlongLayer = layerAt(overlong);
    expect(overlongLayer.truncated).toBe(true);
    expect((overlongLayer.warnings ?? []).join(' ')).toContain('First TLV Offset 10 exceeds the 4 remaining bytes');
  });

  it('recognises raw Ethernet PW destination MACs starting 4/6/other without stealing real IPv4/IPv6', () => {
    const rawEth = (dstFirst: number): Uint8Array => concatBytes(
      new Uint8Array([dstFirst, 0x11, 0x22, 0x33, 0x44, 0x55]),
      hexToBytes('66778899aabb'),
      u16be(0x0800),
      IP,
    );
    for (const first of [0x44, 0x60, 0x20, 0xaa]) {
      const decoded = decodePacket(bytesToHex(concatBytes(hexToBytes('00064140'), rawEth(first))), { startProtocol: 'mpls' });
      assertInvariants(decoded, 'mpls-raw-eth-' + first);
      expect(decoded.layers[0]!.nextProtocol, 'dst nibble ' + first).toBe('ethernet');
      expect(decoded.layers[1]?.protocol).toBe('Ethernet II');
      expect(decoded.layers[1]?.offset).toBe(4);
      expect(fieldsOf(decoded.layers[0]!).some((f) => f.name.includes('PW Ethernet Control Word'))).toBe(false);
    }

    const ipv4 = new Uint8Array(20);
    ipv4[0] = 0x45;
    ipv4[3] = 20;
    ipv4[8] = 64;
    ipv4[9] = 6;
    ipv4.set(hexToBytes('08000101'), 12);
    ipv4.set(hexToBytes('0a000002'), 16);
    let sum = 0;
    for (let i = 0; i < 20; i += 2) sum += ((ipv4[i] ?? 0) << 8) | (ipv4[i + 1] ?? 0);
    while ((sum >>> 16) !== 0) sum = (sum & 0xffff) + (sum >>> 16);
    const ck = (~sum) & 0xffff;
    ipv4[10] = (ck >> 8) & 0xff;
    ipv4[11] = ck & 0xff;
    const realV4 = decodePacket(bytesToHex(concatBytes(hexToBytes('00064140'), ipv4)), { startProtocol: 'mpls' });
    assertInvariants(realV4, 'mpls-real-ipv4-source-0800');
    expect(realV4.layers[0]!.nextProtocol).toBe('ipv4');
    expect(realV4.layers.some((l) => l.protocol === 'IPv4')).toBe(true);

    const ipv6 = new Uint8Array(40);
    ipv6[0] = 0x60;
    ipv6[6] = 59;
    ipv6[7] = 64;
    ipv6.set(hexToBytes('20010db8'), 8);
    ipv6[12] = 0x08;
    ipv6[13] = 0x00;
    ipv6[23] = 0x01;
    ipv6.set(hexToBytes('20010db8'), 24);
    ipv6[39] = 0x02;
    const realV6 = decodePacket(bytesToHex(concatBytes(hexToBytes('00064140'), ipv6)), { startProtocol: 'mpls' });
    assertInvariants(realV6, 'mpls-real-ipv6-source-0800');
    expect(realV6.layers[0]!.nextProtocol).toBe('ipv6');
    expect(realV6.layers.some((l) => l.protocol === 'IPv6')).toBe(true);
  });

  it('uses a 4-byte interface address for DSMAP/DDMAP IPv6 Unnumbered (Type 4)', () => {
    const ipv6Addr = hexToBytes('20010db8000000000000000000000001');
    const dsmapBody = concatBytes(u16be(1500), u8(4), u8(0), ipv6Addr, u32be(7));
    const ddmapBody = concatBytes(u16be(1500), u8(4), u8(0), ipv6Addr, u32be(7));
    const cases: [number, Uint8Array][] = [[2, dsmapBody], [20, ddmapBody]];
    for (const [type, body] of cases) {
      const bytes = concatBytes(echoHeader(1), topTlv(type, body));
      const decoded = decodePacket(bytesToHex(bytes), { startProtocol: 'mpls-ping' });
      assertInvariants(decoded, 'mpls-ping-dsmap-type4-' + type);
      const layer = layerAt(decoded);
      const ds = byName(layer.fields, 'Downstream Address');
      expect(ds.length).toBe(16);
      expect(ds.displayValue).toBe('2001:db8::1');
      const ifField = byName(layer.fields, 'Downstream Interface Address');
      expect(ifField.length).toBe(4);
      expect(ifField.offset).toBe(ds.offset + 16);
    }
  });
});
