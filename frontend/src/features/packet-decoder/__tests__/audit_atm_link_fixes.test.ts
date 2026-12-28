import { describe, expect, it } from 'vitest';
import { decodePacket } from '../engine';
import type { DecodedPacket, ParsedField } from '../engine';
import { SAMPLE_PACKETS } from '../data/samples';
import '../parsers';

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

function assertFieldBounds(fields: ParsedField[], rawLen: number, label: string): void {
  for (const f of fields) {
    expect(f.offset, label + ' > ' + f.name + ' offset').toBeGreaterThanOrEqual(0);
    expect(f.length, label + ' > ' + f.name + ' length').toBeGreaterThanOrEqual(0);
    expect(f.offset + f.length, label + ' > ' + f.name + ' end').toBeLessThanOrEqual(rawLen);
    if (f.displayValue !== undefined) {
      expect(f.displayValue, label + ' > ' + f.name + ' display undefined').not.toContain('undefined');
      expect(f.displayValue, label + ' > ' + f.name + ' display NaN').not.toContain('NaN');
      expect(f.displayValue, label + ' > ' + f.name + ' display 0x0x').not.toContain('0x0x');
    }
    if (f.children) assertFieldBounds(f.children, rawLen, label + ' > ' + f.name);
  }
}

function assertInvariants(decoded: DecodedPacket, label: string): void {
  const rawLen = decoded.rawBytes.length;
  for (const layer of decoded.layers) {
    expect(layer.offset, label + ' layer offset').toBeGreaterThanOrEqual(0);
    expect(layer.length, label + ' layer length').toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, label + ' layer end').toBeLessThanOrEqual(rawLen);
    if (layer.payload) {
      expect(layer.payloadOffset, label + ' payloadOffset set').toBeDefined();
      const po = layer.payloadOffset as number;
      expect(po, label + ' payload start').toBeGreaterThanOrEqual(0);
      expect(po + layer.payload.length, label + ' payload end > raw').toBeLessThanOrEqual(rawLen);
      expect(po + layer.payload.length, label + ' payload end > layer').toBeLessThanOrEqual(layer.offset + layer.length);
      expect(po, label + ' payload start < layer').toBeGreaterThanOrEqual(layer.offset);
    }
    assertFieldBounds(layer.fields, rawLen, label + ' ' + layer.protocol);
  }
}

// ---------------------------------------------------------------------------
// Fixtures (RFC 4717 / docs layouts)
// ---------------------------------------------------------------------------
const IPV4 = '45000014123400004001e559c0a80101c0a80102';
// AAL5 CPCS-PDU: LLC/SNAP 8 + IPv4 20 + pad 12 + trailer 8 (CPCS-SDU len 28) = 48B.
const PDU_LLC = 'aaaa030000000800' + IPV4 + '00'.repeat(12) + '0000' + '001c' + 'deadbeef';
// 1:1 VCC V=0: Generic CW + 48B cell payload = 52B.
const PWE3_1TO1_V0 = '00000100' + '00'.repeat(48);
// 1:1 VCC V=0 with a VC-mux IPv4 payload: 4B CW + 48B cell payload (IPv4 20B + pad).
const PWE3_1TO1_V0_IP = '00000100' + IPV4 + '00'.repeat(28);
// 1:1 VPC V=1: Generic CW + VCI 0x0010 + 48B cell payload = 54B.
const PWE3_1TO1_V1 = '00000140' + '0010' + '00'.repeat(48);
// 1:1 V=0 two cells: RFC 4717 repeats the ATM-specific byte (4 + 48 + 1 + 48 = 101B).
const PWE3_1TO1_MULTI_RFC = '00000100' + '00'.repeat(48) + '00' + '00'.repeat(48);
// 1:1 V=0 compact concatenation: 4 + 48 + 48 = 100B.
const PWE3_1TO1_MULTI_COMPACT = '00000100' + '00'.repeat(96);
// 1:1 V=1 two cells: CW+VCI+48 then ATM-specific+VCI+48 = 105B.
const PWE3_1TO1_MULTI_V1 = '00000140' + '0010' + '00'.repeat(48) + '40' + '0010' + '00'.repeat(48);
// AAL5 PDU: Generic CW with M=1 (0x80) + 48B CPCS-PDU = 52B.
const PWE3_PDU = '00000180' + PDU_LLC;
// N:1 cell mode sample layout: Preferred CW (seq 1) + 52B cell = 56B.
const PWE3_N1 = '00000001' + '00100200' + '00'.repeat(48);
const MPLS_LABEL_100 = '00064140';

// ---------------------------------------------------------------------------
// ATM PWE3 (RFC 4717)
// ---------------------------------------------------------------------------
describe('ATM PWE3 RFC 4717 mode layouts after audit fixes', () => {
  it('1:1 V=0 single cell: 52B total, 4B Generic CW with no 5th ASH octet', () => {
    const d = decodePacket(PWE3_1TO1_V0, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, '1to1-v0');
    // Unrecognised VC-mux payload: the 48B cell payload is emitted as trailing Data.
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM PWE3', 'Data / Payload']);
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-1-1');
    expect(layer.offset).toBe(0);
    expect(layer.length).toBe(52);
    expect(layer.headerLength).toBe(4);
    expect(layer.payloadOffset).toBe(4);
    expect(layer.payload?.length).toBe(48);

    const cw = findField(layer.fields, (f) => f.name === 'PWE3 Control Word')!;
    expect(cw.offset).toBe(0);
    expect(cw.length).toBe(4);
    expect(findField(cw.children ?? [], (f) => f.name === 'Sequence Number')?.value).toBe(1);
    const atm = findField(layer.fields, (f) => f.name === 'ATM Specific Header')!;
    expect(atm.offset).toBe(3);
    expect(atm.length).toBe(1);
    expect(findField(atm.children ?? [], (f) => f.name.startsWith('M '))?.value).toBe(0);
    expect(findField(atm.children ?? [], (f) => f.name.startsWith('V '))?.value).toBe(0);
    expect(findField(layer.fields, (f) => f.name.startsWith('VCI'))).toBeUndefined();
    // First cell payload starts immediately after the 4-byte CW (no ASH gap).
    const cell = findField(layer.fields, (f) => f.name === 'Cell Payload')!;
    expect(cell.offset).toBe(4);
    expect(cell.length).toBe(48);
  });

  it('1:1 V=1 single cell: 54B total with 2B VCI right after the CW', () => {
    const d = decodePacket(PWE3_1TO1_V1, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, '1to1-v1');
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-1-1');
    expect(layer.length).toBe(54);
    expect(layer.headerLength).toBe(6);
    expect(layer.payloadOffset).toBe(6);
    expect(layer.payload?.length).toBe(48);
    const vci = findField(layer.fields, (f) => f.name.startsWith('VCI'))!;
    expect(vci.value).toBe(16);
    expect(vci.offset).toBe(4);
    expect(vci.length).toBe(2);
    const atm = findField(layer.fields, (f) => f.name === 'ATM Specific Header')!;
    expect(atm.offset).toBe(3);
    expect(findField(atm.children ?? [], (f) => f.name.startsWith('V '))?.value).toBe(1);
    const cell = findField(layer.fields, (f) => f.name === 'Cell Payload')!;
    expect(cell.offset).toBe(6);
    expect(cell.length).toBe(48);
  });

  it('1:1 V=0 with VC-mux IPv4 payload dispatches IPv4 from the cell payload', () => {
    const d = decodePacket(PWE3_1TO1_V0_IP, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, '1to1-v0-ip');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM PWE3', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-1-1');
    expect(layer.length).toBe(52);
    expect(layer.headerLength).toBe(4);
    expect(layer.payloadOffset).toBe(4);
    expect(layer.payload?.length).toBe(48);
    expect(layer.nextProtocol).toEqual({ ns: 'ethertype', value: 0x0800 });
    expect(d.layers[1]!.offset).toBe(4);
    expect(d.layers[1]!.length).toBe(20);
  });

  it('1:1 multi-cell: RFC repeated ATM-specific byte and compact 48B concatenation', () => {
    const rfc = decodePacket(PWE3_1TO1_MULTI_RFC, { startProtocol: 'atm-pwe3' });
    assertInvariants(rfc, '1to1-multi-rfc');
    const rfcLayer = rfc.layers[0]!;
    expect(rfcLayer.docKey).toBe('cd_feature_ATM_PWE3-1-1');
    expect(rfcLayer.length).toBe(101);
    expect(rfcLayer.payloadOffset).toBe(4);
    expect(rfcLayer.payload?.length).toBe(48);
    const cell2Atm = findField(rfcLayer.fields, (f) => f.name === 'ATM Specific Header (Cell #2)')!;
    expect(cell2Atm.offset).toBe(52);
    expect(cell2Atm.length).toBe(1);
    const cell2 = findField(rfcLayer.fields, (f) => f.name === 'Cell #2 Payload')!;
    expect(cell2.offset).toBe(53);
    expect(cell2.length).toBe(48);

    const compact = decodePacket(PWE3_1TO1_MULTI_COMPACT, { startProtocol: 'atm-pwe3' });
    assertInvariants(compact, '1to1-multi-compact');
    const compactLayer = compact.layers[0]!;
    expect(compactLayer.docKey).toBe('cd_feature_ATM_PWE3-1-1');
    expect(compactLayer.length).toBe(100);
    const compactCell2 = findField(compactLayer.fields, (f) => f.name === 'Cell #2 Payload')!;
    expect(compactCell2.offset).toBe(52);
    expect(compactCell2.length).toBe(48);
    expect(findField(compactLayer.fields, (f) => f.name === 'ATM Specific Header (Cell #2)')).toBeUndefined();
  });

  it('1:1 V=1 multi-cell repeats ATM-specific byte + VCI per following cell (105B)', () => {
    const d = decodePacket(PWE3_1TO1_MULTI_V1, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, '1to1-multi-v1');
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-1-1');
    expect(layer.length).toBe(105);
    const vci2 = findField(layer.fields, (f) => f.name === 'VCI (Cell #2)')!;
    expect(vci2.offset).toBe(55);
    expect(vci2.length).toBe(2);
    expect(vci2.value).toBe(16);
    const cell2 = findField(layer.fields, (f) => f.name === 'Cell #2 Payload')!;
    expect(cell2.offset).toBe(57);
    expect(cell2.length).toBe(48);
  });

  it('AAL5 PDU with LLC/SNAP: Generic CW M=1, trailer offsets and inner IPv4 payload', () => {
    const d = decodePacket(PWE3_PDU, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, 'pdu-llc');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM PWE3', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-pdu');
    expect(layer.length).toBe(52);
    // Header = Generic CW (4) + LLC/SNAP (8); the 12-byte AAL5 PAD and the
    // 8-byte CPCS-PDU trailer stay in layer.length/payloadOffset but are not
    // counted in headerLength.
    expect(layer.headerLength).toBe(12);
    expect(layer.payloadOffset).toBe(12);
    expect(layer.payload?.length).toBe(20);
    expect(layer.nextProtocol).toEqual({ ns: 'ethertype', value: 0x0800 });

    const cw = findField(layer.fields, (f) => f.name === 'PWE3 Control Word')!;
    expect(cw.offset).toBe(0);
    expect(cw.length).toBe(4);
    const atm = findField(layer.fields, (f) => f.name === 'ATM Specific Header')!;
    expect(atm.offset).toBe(3);
    expect(findField(atm.children ?? [], (f) => f.name.startsWith('M '))?.value).toBe(1);
    expect(findField(atm.children ?? [], (f) => f.name.startsWith('V '))?.value).toBe(0);

    // LLC/SNAP at PDU offset 4 (right after the 4-byte CW: no extra ASH octet).
    const llc = findField(layer.fields, (f) => f.name.includes('LLC/SNAP'))!;
    expect(llc.offset).toBe(4);
    expect(llc.length).toBe(8);
    expect(llc.value).toBe(0x0800);
    // Trailer: CPCS-UU / CPI / CPCS-SDU Length / CRC-32 at PDU end (4 + 48 - 8 = 44).
    expect(findField(layer.fields, (f) => f.name.startsWith('CPCS-UU'))?.offset).toBe(44);
    expect(findField(layer.fields, (f) => f.name.startsWith('CPI'))?.offset).toBe(45);
    const lenField = findField(layer.fields, (f) => f.name === 'CPCS-SDU Length')!;
    expect(lenField.offset).toBe(46);
    expect(lenField.length).toBe(2);
    expect(lenField.value).toBe(28);
    const crc = findField(layer.fields, (f) => f.name === 'CRC-32')!;
    expect(crc.offset).toBe(48);
    expect(crc.length).toBe(4);
    expect(crc.displayValue).toBe('DEADBEEF');

    const ip = d.layers[1]!;
    expect(ip.offset).toBe(12);
    expect(ip.length).toBe(20);
  });

  it('1:1 cell payload that merely starts with AA AA 03 (CPCS-SDU len 0) is not a PDU', () => {
    const hex = '00000100' + 'aaaa030000000800' + '00'.repeat(40);
    const d = decodePacket(hex, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, '1to1-llc-cell');
    expect(d.layers[0]!.docKey).toBe('cd_feature_ATM_PWE3-1-1');
    expect(d.layers[0]!.length).toBe(52);
    expect(d.layers[0]!.headerLength).toBe(4);
    expect(findField(d.layers[0]!.fields, (f) => f.name.startsWith('CPCS-UU'))).toBeUndefined();
  });

  it('legacy M=0 PDU carrying LLC/SNAP + valid trailer still selects PDU mode', () => {
    // Generic CW 00000001 -> M=0, V=0, Res=0, PTI=0, C=1; seq 0.
    const d = decodePacket('00000001' + PDU_LLC, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, 'pdu-m0-llc');
    expect(d.layers[0]!.docKey).toBe('cd_feature_ATM_PWE3-pdu');
    expect(d.layers[0]!.length).toBe(52);
    expect(findField(d.layers[0]!.fields, (f) => f.name.includes('LLC/SNAP'))).toBeDefined();
    expect(findField(d.layers[0]!.fields, (f) => f.name === 'CPCS-SDU Length')?.value).toBe(28);
  });

  it('N:1 cell mode is unchanged (sample layout + MPLS chain)', () => {
    const raw = decodePacket(PWE3_N1, { startProtocol: 'atm-pwe3' });
    assertInvariants(raw, 'n1-raw');
    expect(raw.layers.map((l) => l.protocol)).toEqual(['ATM PWE3']);
    expect(raw.layers[0]!.docKey).toBe('cd_feature_ATM_PWE3-N-1');
    expect(raw.layers[0]!.length).toBe(56);
    expect(raw.layers[0]!.headerLength).toBe(56);
    expect(findField(raw.layers[0]!.fields, (f) => f.name === 'PWE3 Control Word')).toBeDefined();
    expect(findField(raw.layers[0]!.fields, (f) => f.name === 'PWE3 Control Word' && f.offset === 0)).toBeDefined();
    expect(findField(raw.layers[0]!.fields, (f) => f.name === 'Sequence Number')?.value).toBe(1);

    const sample = SAMPLE_PACKETS.find((s) => s.id === 'mpls-atm-pwe3');
    expect(sample).toBeDefined();
    const chained = decodePacket(sample!.hex, { startProtocol: 'mpls' });
    assertInvariants(chained, 'n1-sample-mpls');
    expect(chained.layers.map((l) => l.protocol)).toEqual(['MPLS', 'ATM PWE3']);
    expect(chained.layers[1]!.docKey).toBe('cd_feature_ATM_PWE3-N-1');
  });

  it('MPLS auto-detection hands 1:1 and PDU payloads to atm-pwe3', () => {
    const v0 = decodePacket(MPLS_LABEL_100 + PWE3_1TO1_V0, { startProtocol: 'mpls' });
    assertInvariants(v0, 'mpls-1to1');
    expect(v0.layers.map((l) => l.protocol)).toEqual(['MPLS', 'ATM PWE3', 'Data / Payload']);
    expect(v0.layers[1]!.offset).toBe(4);
    expect(v0.layers[1]!.length).toBe(52);
    expect(v0.layers[1]!.docKey).toBe('cd_feature_ATM_PWE3-1-1');

    const pdu = decodePacket(MPLS_LABEL_100 + PWE3_PDU, { startProtocol: 'mpls' });
    assertInvariants(pdu, 'mpls-pdu');
    expect(pdu.layers.map((l) => l.protocol)).toEqual(['MPLS', 'ATM PWE3', 'IPv4']);
    expect(pdu.layers[1]!.docKey).toBe('cd_feature_ATM_PWE3-pdu');
    expect(pdu.layers[1]!.offset).toBe(4);
    expect(pdu.layers[1]!.length).toBe(52);
  });
});

// ---------------------------------------------------------------------------
// ATM AAL5 truncation bounds (link/atm.ts)
// ---------------------------------------------------------------------------
describe('ATM AAL5 minimum-length guards and clamping', () => {
  const AAL5_ROUTED = 'aaaa030000000800' + IPV4 + '00'.repeat(12) + '0000' + '001c' + 'deadbeef';
  const ETH = '001122334455' + 'aabbccddeeff' + '0800';
  const BSDU = 'aaaa030080c200070000' + ETH + IPV4;
  const AAL5_BRIDGED = BSDU + '00'.repeat(88 - BSDU.length / 2) + '0000' + '002c' + 'deadbeef';
  const PPSDU = 'fefe03cf0021' + IPV4;
  const AAL5_PPPOA = PPSDU + '00'.repeat(40 - PPSDU.length / 2) + '0000' + '001a' + 'deadbeef';

  it('routed AAL5 CPCS-PDU trims pad/trailer and dispatches IPv4', () => {
    const d = decodePacket(AAL5_ROUTED, { startProtocol: 'atm' });
    assertInvariants(d, 'aal5-routed');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM AAL5', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.length).toBe(48);
    // Header = LLC/SNAP (8) only; AAL5 PAD (12) + trailer (8) are not header.
    expect(layer.headerLength).toBe(8);
    expect(layer.payloadOffset).toBe(8);
    expect(layer.payload?.length).toBe(20);
    const llc = findField(layer.fields, (f) => f.name.includes('LLC/SNAP'))!;
    expect(llc.offset).toBe(0);
    expect(llc.length).toBe(8);
    expect(findField(layer.fields, (f) => f.name.startsWith('CPCS-UU'))?.offset).toBe(40);
    expect(findField(layer.fields, (f) => f.name === 'CPCS-SDU Length')?.value).toBe(28);
    expect(findField(layer.fields, (f) => f.name === 'CRC-32')?.offset).toBe(44);
  });

  it('bridged AAL5 CPCS-PDU consumes the 2-byte pad before Ethernet', () => {
    const d = decodePacket(AAL5_BRIDGED, { startProtocol: 'atm' });
    assertInvariants(d, 'aal5-bridged');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM AAL5', 'Ethernet II', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.length).toBe(96);
    // LLC/SNAP (8) is the header; the 2-byte bridged PAD + AAL5 PAD + trailer
    // are excluded from headerLength while payloadOffset stays after the pad.
    expect(layer.headerLength).toBe(8);
    expect(layer.payloadOffset).toBe(10);
    expect(layer.payload?.length).toBe(34);
    expect(d.layers[1]!.offset).toBe(10);
  });

  it('PPPoA AAL5 CPCS-PDU keeps header + PPP protocol and clamps SDU', () => {
    const d = decodePacket(AAL5_PPPOA, { startProtocol: 'atm' });
    assertInvariants(d, 'aal5-pppoa');
    expect(d.layers[0]!.protocol).toBe('ATM AAL5');
    expect(d.layers[0]!.length).toBe(48);
    expect(d.layers[0]!.headerLength).toBe(4);
    expect(d.layers[0]!.payloadOffset).toBe(4);
    expect(d.layers[0]!.payload?.length).toBe(22);
    expect(findField(d.layers[0]!.fields, (f) => f.name.startsWith('LLC/NLPID'))?.offset).toBe(0);
    const proto = findField(d.layers[0]!.fields, (f) => f.name === 'PPP Protocol')!;
    expect(proto.offset).toBe(4);
    expect(proto.length).toBe(2);
    expect(proto.value).toBe(0x0021);
  });

  it('5-byte AA AA 03 prefixes never enter the AAL5 LLC/SNAP path, while 5-byte FE FE 03 CF enters PPPoA safely', () => {
    for (const hex of ['aaaa0300ff', 'aaaa030000']) {
      const d = decodePacket(hex, { startProtocol: 'atm' });
      assertInvariants(d, 'short-' + hex);
      expect(d.layers[0]!.protocol).not.toBe('ATM AAL5');
      expect(findField(d.layers[0]!.fields, (f) => f.name.includes('LLC/SNAP'))).toBeUndefined();
      expect(findField(d.layers[0]!.fields, (f) => f.name.includes('PPP Protocol'))).toBeUndefined();
    }
    // 5-byte compressed PPPoA (RFC 2364 + RFC 1661 PFC, LSB=1) is valid.
    const comp = decodePacket('fefe03cf21', { startProtocol: 'atm' });
    assertInvariants(comp, 'pppoa-5-compressed');
    expect(comp.layers[0]!.protocol).toBe('ATM AAL5');
    expect(findField(comp.layers[0]!.fields, (f) => f.name === 'PPP Protocol')?.value).toBe(0x21);
    // 5-byte uncompressed PPPoA (LSB=0) stays bounded and marks the protocol truncated.
    const trunc = decodePacket('fefe03cf00', { startProtocol: 'atm' });
    assertInvariants(trunc, 'pppoa-5-trunc');
    expect(trunc.layers[0]!.protocol).toBe('ATM AAL5');
    const tp = findField(trunc.layers[0]!.fields, (f) => f.name === 'PPP Protocol')!;
    expect(tp.length).toBe(1);
    expect(tp.isError).toBe(true);
  });

  it('6-byte PPPoA prefix is a bounded AAL5 frame with LLC/NLPID + PPP Protocol in range', () => {
    const d = decodePacket('fefe03cf0021', { startProtocol: 'atm' });
    assertInvariants(d, 'pppoa-6');
    expect(d.layers[0]!.protocol).toBe('ATM AAL5');
    expect(d.layers[0]!.length).toBe(6);
    expect(findField(d.layers[0]!.fields, (f) => f.name.startsWith('LLC/NLPID'))?.offset).toBe(0);
    const proto = findField(d.layers[0]!.fields, (f) => f.name === 'PPP Protocol')!;
    expect(proto.offset).toBe(4);
    expect(proto.offset + proto.length).toBe(6);
  });

  it('48-byte non-LLC frame without a valid trailer takes the 48-multiple AAL5 branch safely', () => {
    // 48 bytes with an invalid CPCS-SDU length (0xFFFF > 40): not branch 1, but
    // frame.length % 48 === 0 routes to the trailer-less AAL5 classification.
    const bytes = new Uint8Array(48);
    bytes[42] = 0xff;
    bytes[43] = 0xff;
    const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
    const d = decodePacket(hex, { startProtocol: 'atm' });
    assertInvariants(d, 'aal5-48-invalid-trailer');
    expect(d.layers[0]!.protocol).toBe('ATM AAL5');
    expect(d.layers[0]!.length).toBe(48);
  });
});

// ---------------------------------------------------------------------------
// BIERv6 mode 4 / mode 1 / BSL list handling
// ---------------------------------------------------------------------------
describe('BIERv6 audit fixes', () => {
  const IP6_DOH =
    '60000000' + '0010' + '3c' + '40' +
    '20010db8000000000000000000000001' + '20010db8000000000000000000000002';
  // DOH: Next Header 41 (IPv6), Hdr Ext Len 1 (16 bytes), option 0x7A len 12 + 12B core.
  const DOH_REAL = '29' + '01' + '7a' + '0c' + '01000040501000000004000a';
  // DOH whose own Next Header is 60 (old trigger condition), plus 2B payload.
  const DOH_WEIRD = '3c' + '01' + '7a' + '0c' + '01000040501000000004000a';
  const ETH_BIERV6 = '001122334455' + 'aabbccddeeff' + 'ab37';

  it('mode 4 triggers on IPv6 base Next Header==60 (not the DOH Next Header) and advances the cursor', () => {
    const real = decodePacket(ETH_BIERV6 + IP6_DOH + DOH_REAL);
    assertInvariants(real, 'bierv6-mode4-real');
    expect(real.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'BIERv6']);
    const eth = real.layers[0]!;
    expect(eth.summary).not.toContain('Unknown EtherType');
    expect(eth.summary).toContain('BIERv6');
    const etherType = findField(eth.fields, (f) => f.name === 'EtherType')!;
    expect(etherType.displayValue).toContain('BIERv6');
    const bier = real.layers[1]!;
    expect(bier.offset).toBe(14);
    expect(bier.length).toBe(56);
    expect(bier.headerLength).toBe(56);
    expect(bier.payload).toBeNull();
    expect(bier.offset + bier.length).toBe(real.rawBytes.length);
    expect(findField(bier.fields, (f) => (f.displayValue ?? '').includes('BIFT-ID: 4096'))).toBeDefined();

    // Same frame with 2 trailing bytes after the DOH (total raw 72B): payload
    // starts right after the DOH, never duplicates the whole packet.
    const weird = decodePacket(ETH_BIERV6 + IP6_DOH + DOH_WEIRD + '0000');
    assertInvariants(weird, 'bierv6-mode4-payload');
    expect(weird.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'BIERv6', 'Data / Payload']);
    const bier2 = weird.layers[1]!;
    expect(bier2.offset).toBe(14);
    expect(bier2.length).toBe(58);
    expect(bier2.headerLength).toBe(56);
    expect(bier2.payloadOffset).toBe(70);
    expect(bier2.payload?.length).toBe(2);
    expect(bier2.offset + bier2.length).toBe(weird.rawBytes.length);
    expect(bier2.payloadOffset! + bier2.payload!.length).toBe(weird.rawBytes.length);
  });

  it('mode 4 rejects a non-DOH IPv6 packet (base Next Header != 60)', () => {
    const ip6Proto = IP6_DOH.slice(0, 12) + '29' + IP6_DOH.slice(14);
    const d = decodePacket(ETH_BIERV6 + ip6Proto + DOH_REAL);
    assertInvariants(d, 'bierv6-mode4-reject');
    expect(d.layers.some((l) => l.protocol === 'BIERv6')).toBe(false);
  });

  it('mode 1 tolerates leading Pad1/PadN options before 0x7A/0x3E/0x70', () => {
    for (const optType of ['7a', '3e', '70']) {
      const core = '01000040' + '50100000' + '0004000A' + '0000000000000001';
      // 30-byte options area (Hdr Ext Len 3): Pad1 | PadN | BIER option | PadN.
      const option = optType + '14' + core; // 2 + 20 bytes
      const options = '00' + '01020000' + option + '010100';
      expect(options.length / 2).toBe(30);
      const doh = '3b' + '03' + options;
      const d = decodePacket(doh, { startProtocol: 'bierv6' });
      assertInvariants(d, 'bierv6-mode1-pad-' + optType);
      expect(d.layers.map((l) => l.protocol)).toEqual(['BIERv6']);
      const layer = d.layers[0]!;
      expect(layer.docKey).toBe('cd_feature_bierv6_1_message_format');
      expect(layer.offset).toBe(0);
      expect(layer.length).toBe(32);
      expect(layer.headerLength).toBe(32);
      expect(findField(layer.fields, (f) => (f.displayValue ?? '').includes('BIFT-ID: 4096'))).toBeDefined();
      expect(findField(layer.fields, (f) => (f.displayValue ?? '').includes('BSL: 64 bits'))).toBeDefined();
      expect(findField(layer.fields, (f) => (f.displayValue ?? '').includes('BFR-IDs: [64]'))).toBeDefined();
      expect(findField(layer.fields, (f) => (f.displayValue ?? '').includes('BFIR-ID: 10'))).toBeDefined();
      expect(findField(layer.fields, (f) => f.name === 'Pad1 Option')).toBeDefined();
      expect(findField(layer.fields, (f) => f.name.startsWith('PadN Option'))).toBeDefined();
      const bierOpt = findField(layer.fields, (f) => f.name === 'BIERv6 Option')!;
      expect(bierOpt.offset).toBe(7);
      expect(bierOpt.length).toBe(22);
    }
  });

  it('BSL>=4 BitString lists more than 48 BFR-IDs and reports explicit truncation when capped', () => {
    const HEAD = '00000000' + '50400000' + '00050000'; // BSL=4 -> 512-bit (64B) BitString, Proto=OAM
    const dense64 = 'ff'.repeat(8) + '00'.repeat(56);
    const d4 = decodePacket(HEAD + dense64, { startProtocol: 'bierv6' });
    assertInvariants(d4, 'bierv6-bsl4');
    expect(d4.layers[0]!.docKey).toBe('cd_feature_bierv6_1_message_format');
    expect(d4.layers[0]!.length).toBe(76);
    const bs4 = findField(d4.layers[0]!.fields, (f) => f.name === 'BitString')!;
    expect(bs4.displayValue).toContain('BFR-IDs: [1, 2,');
    expect(bs4.displayValue).toContain('64]');
    expect(bs4.displayValue).not.toContain('more');

    // BSL=5 -> 1024-bit (128B) BitString with all 1024 bits set; display is
    // capped at 512 expanded IDs but the exact total is reported explicitly.
    const head5 = '00000000' + '50500000' + '00050000';
    const d5 = decodePacket(head5 + 'ff'.repeat(128), { startProtocol: 'bierv6' });
    assertInvariants(d5, 'bierv6-bsl5-dense');
    expect(d5.layers[0]!.length).toBe(140);
    const bs5 = findField(d5.layers[0]!.fields, (f) => f.name === 'BitString')!;
    expect(bs5.displayValue).toContain('(+512 more, total 1024)');
    expect(bs5.description ?? '').toContain('1024 active BFR-IDs total');
  });
});

// ---------------------------------------------------------------------------
// RPR fairness / idle doc layout + 0x22F3 registration removal
// ---------------------------------------------------------------------------
describe('RPR fairness/idle layout and EtherType handling', () => {
  it('Fairness frame (FT=2): 16B TTL/BC/SMAC/fairnessHeader/fairRate/FCS', () => {
    const d = decodePacket('2020aabbccddeeff00000102deadbeef', { startProtocol: 'rpr' });
    assertInvariants(d, 'rpr-fair');
    expect(d.layers.map((l) => l.protocol)).toEqual(['RPR (IEEE 802.17)']);
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_rpr_message_format');
    expect(layer.length).toBe(16);
    expect(layer.headerLength).toBe(16);
    expect(layer.payload).toBeNull();
    expect(findField(layer.fields, (f) => f.name === 'Base Control' && (f.displayValue ?? '').includes('Fairness'))).toBeDefined();
    const fh = findField(layer.fields, (f) => f.name === 'Fairness Header')!;
    expect(fh.offset).toBe(8);
    expect(fh.length).toBe(2);
    expect(fh.value).toBe(0);
    const fr = findField(layer.fields, (f) => f.name === 'Fair Rate')!;
    expect(fr.offset).toBe(10);
    expect(fr.length).toBe(2);
    expect(fr.value).toBe(0x0102);
    const fcs = findField(layer.fields, (f) => f.name.startsWith('FCS'))!;
    expect(fcs.offset).toBe(12);
    expect(fcs.length).toBe(4);
    expect(fcs.displayValue).toContain('DEADBEEF');
    expect(findField(layer.fields, (f) => f.name === 'HEC (Header Error Check)')).toBeUndefined();
    expect(findField(layer.fields, (f) => f.name === 'Fairness Control')).toBeUndefined();
  });

  it('Idle frame (FT=0): 16B TTL/BC/SMAC/idlePayload/FCS', () => {
    const d = decodePacket('2000aabbccddeeff00000000deadbeef', { startProtocol: 'rpr' });
    assertInvariants(d, 'rpr-idle');
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_rpr_message_format');
    expect(layer.length).toBe(16);
    expect(layer.headerLength).toBe(16);
    expect(layer.payload).toBeNull();
    expect(findField(layer.fields, (f) => f.name === 'Base Control' && (f.displayValue ?? '').includes('Idle'))).toBeDefined();
    const idle = findField(layer.fields, (f) => f.name === 'Idle Payload')!;
    expect(idle.offset).toBe(8);
    expect(idle.length).toBe(4);
    expect(idle.displayValue).toContain('00000000');
    const fcs = findField(layer.fields, (f) => f.name.startsWith('FCS'))!;
    expect(fcs.offset).toBe(12);
    expect(fcs.length).toBe(4);
    expect(fcs.displayValue).toContain('DEADBEEF');
    expect(findField(layer.fields, (f) => f.name.includes('HEC'))).toBeUndefined();
    expect(findField(layer.fields, (f) => f.name === 'Padding / Trailing')).toBeUndefined();
  });

  it('data frames and RPR_FRAME_TYPES mapping are unchanged', () => {
    const sample = SAMPLE_PACKETS.find((s) => s.id === 'link-rpr-frame');
    expect(sample).toBeDefined();
    const d = decodePacket(sample!.hex, { startProtocol: 'rpr' });
    assertInvariants(d, 'rpr-data');
    expect(d.layers.map((l) => l.protocol)).toEqual(['RPR (IEEE 802.17)', 'IPv4', 'ICMP']);
    expect(d.layers[0]!.docKey).toBe('cd_feature_rpr_message_format');
  });

  it('EtherType 0x22F3 is TRILL, not RPR (no rpr EtherType registration)', () => {
    const d = decodePacket('FFFFFFFFFFFF001A2B3C4D5E22F3' + '00'.repeat(20));
    assertInvariants(d, 'ethertype-22f3');
    expect(d.layers[0]!.protocol).toBe('Ethernet II');
    const ethType = findField(d.layers[0]!.fields, (f) => f.name === 'EtherType')!;
    expect(ethType.displayValue).toContain('TRILL');
    expect(d.layers.some((l) => l.protocol.includes('RPR'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// RRPP enums / tail + Ethernet names
// ---------------------------------------------------------------------------
describe('RRPP type enums, tail layout and EtherType names', () => {
  function rrppFrame(typeHex: string, level: number, helloSeq: number, extraHex = ''): string {
    const levelHex = level.toString(16).padStart(2, '0');
    const seqHex = helloSeq.toString(16).padStart(4, '0');
    return '0040' + '01' + typeHex + '0001' + '0001' + '0000' + '001122334455' + '0001' + '0003' + '00' + levelHex + seqHex + '0000' + extraHex;
  }

  it('0x0A is EDGE-HELLO and 0x0B is MAJOR-FAULT; 0x05 stays HEALTH', () => {
    const edge = decodePacket(rrppFrame('0a', 0, 1), { startProtocol: 'rrpp' });
    assertInvariants(edge, 'rrpp-0a');
    expect(edge.layers[0]!.protocol).toBe('RRPP');
    expect(edge.layers[0]!.docKey).toBe('cd_feature_rrpp_message_format');
    const t0a = findField(edge.layers[0]!.fields, (f) => f.name === 'RRPP Type')!;
    expect(t0a.value).toBe(0x0a);
    expect(t0a.displayValue).toContain('EDGE-HELLO');

    const major = decodePacket(rrppFrame('0b', 1, 0x1234), { startProtocol: 'rrpp' });
    assertInvariants(major, 'rrpp-0b');
    const t0b = findField(major.layers[0]!.fields, (f) => f.name === 'RRPP Type')!;
    expect(t0b.value).toBe(0x0b);
    expect(t0b.displayValue).toContain('MAJOR-FAULT');

    const health = decodePacket(rrppFrame('05', 0, 0), { startProtocol: 'rrpp' });
    assertInvariants(health, 'rrpp-05');
    expect(findField(health.layers[0]!.fields, (f) => f.name === 'RRPP Type')!.displayValue).toContain('HEALTH');

    // 0x0C is not MAJOR-FAULT any more.
    const unknown = decodePacket(rrppFrame('0c', 0, 0), { startProtocol: 'rrpp' });
    assertInvariants(unknown, 'rrpp-0c');
    expect(findField(unknown.layers[0]!.fields, (f) => f.name === 'RRPP Type')!.displayValue).toContain('Unknown');
  });

  it('tail is 0x00(1B) | LEVEL(1B) | HELLO_SEQ(2B) | 0x0000(2B)', () => {
    const d = decodePacket(rrppFrame('0a', 1, 0x1234), { startProtocol: 'rrpp' });
    assertInvariants(d, 'rrpp-tail');
    const layer = d.layers[0]!;
    // 2(len)+1(ver)+1(type)+2(domain)+2(ring)+2(0000)+6(mac)+2(hello)+2(fail)+1(00)+1(level)+2(seq)+2(0000) = 26
    expect(layer.length).toBe(26);
    const zero = findField(layer.fields, (f) => f.name === 'Reserved (0x00)')!;
    expect(zero.offset).toBe(20);
    expect(zero.length).toBe(1);
    expect(zero.value).toBe(0);
    const level = findField(layer.fields, (f) => f.name === 'Level')!;
    expect(level.offset).toBe(21);
    expect(level.length).toBe(1);
    expect(level.value).toBe(1);
    expect(level.displayValue).toContain('Sub');
    const seq = findField(layer.fields, (f) => f.name.includes('HELLO_SEQ'))!;
    expect(seq.offset).toBe(22);
    expect(seq.length).toBe(2);
    expect(seq.value).toBe(0x1234);
    expect(findField(layer.fields, (f) => f.name === 'Reserved (0x0000)' && f.offset === 24)).toBeDefined();
  });

  it('sample link-rrpp-health shows RRPP EtherType name and tail fields', () => {
    const sample = SAMPLE_PACKETS.find((s) => s.id === 'link-rrpp-health');
    expect(sample).toBeDefined();
    const d = decodePacket(sample!.hex);
    assertInvariants(d, 'rrpp-sample');
    expect(d.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'RRPP']);
    expect(d.layers[0]!.summary).not.toContain('Unknown EtherType');
    const ethType = findField(d.layers[0]!.fields, (f) => f.name === 'EtherType')!;
    expect(ethType.displayValue).toContain('RRPP');
    const rrpp = d.layers[1]!;
    expect(findField(rrpp.fields, (f) => f.name === 'RRPP Type')!.displayValue).toContain('HEALTH');
    expect(findField(rrpp.fields, (f) => f.name === 'Level')!.value).toBe(0);
    expect(findField(rrpp.fields, (f) => f.name.includes('HELLO_SEQ'))!.value).toBe(0);
  });

  it('Ethernet names cover 0x88FA RRPP and 0xAB37 BIERv6', () => {
    const rrpp = decodePacket('FFFFFFFFFFFF001A2B3C4D5E88FA' + rrppFrame('05', 0, 0));
    assertInvariants(rrpp, 'rrpp-eth-name');
    const rrppTypeField = findField(rrpp.layers[0]!.fields, (f) => f.name === 'EtherType')!;
    expect(rrppTypeField.displayValue).toContain('RRPP');
    expect(rrpp.layers[0]!.summary).toContain('RRPP');
  });
});

// ---------------------------------------------------------------------------
// Prefix fuzz: no throws, no out-of-bounds fields/layers/payloads anywhere
// ---------------------------------------------------------------------------
describe('Audit fixes prefix fuzz safety', () => {
  const ETH_ROUTED = '001122334455' + 'aabbccddeeff' + '0800';
  const BSDU = 'aaaa030080c200070000' + ETH_ROUTED + IPV4;
  const AAL5_BRIDGED = BSDU + '00'.repeat(88 - BSDU.length / 2) + '0000' + '002c' + 'deadbeef';
  const PPSDU = 'fefe03cf0021' + IPV4;
  const AAL5_PPPOA = PPSDU + '00'.repeat(40 - PPSDU.length / 2) + '0000' + '001a' + 'deadbeef';
  const IP6_DOH =
    '60000000' + '0010' + '3c' + '40' +
    '20010db8000000000000000000000001' + '20010db8000000000000000000000002';
  const MODE4_ETH = '001122334455' + 'aabbccddeeff' + 'ab37' + IP6_DOH + '3c017a0c01000040501000000004000a' + '0000';
  const MODE1_PAD =
    '3b03' + '00' + '01020000' + '7a14' + '01000040501000000004000a0000000000000001' + '010100';

  const corpus: { name: string; hex: string; start?: string }[] = [
    { name: 'aal5-routed', hex: 'aaaa030000000800' + IPV4 + '00'.repeat(12) + '0000001cdeadbeef', start: 'atm' },
    { name: 'aal5-bridged', hex: AAL5_BRIDGED, start: 'atm' },
    { name: 'aal5-pppoa', hex: AAL5_PPPOA, start: 'atm' },
    { name: 'aal5-llc-5', hex: 'aaaa0300ff', start: 'atm' },
    { name: 'aal5-llc-6', hex: 'aaaa03000000', start: 'atm' },
    { name: 'aal5-llc-7', hex: 'aaaa0300000000', start: 'atm' },
    { name: 'aal5-pppoa-5', hex: 'fefe03cf00', start: 'atm' },
    { name: 'aal5-pppoa-6', hex: 'fefe03cf0021', start: 'atm' },
    { name: 'aal5-pppoa-7', hex: 'fefe03cf002100', start: 'atm' },
    { name: 'pwe3-n1', hex: PWE3_N1, start: 'atm-pwe3' },
    { name: 'pwe3-1to1-v0', hex: PWE3_1TO1_V0, start: 'atm-pwe3' },
    { name: 'pwe3-1to1-v1', hex: PWE3_1TO1_V1, start: 'atm-pwe3' },
    { name: 'pwe3-1to1-multi-rfc', hex: PWE3_1TO1_MULTI_RFC, start: 'atm-pwe3' },
    { name: 'pwe3-1to1-multi-compact', hex: PWE3_1TO1_MULTI_COMPACT, start: 'atm-pwe3' },
    { name: 'pwe3-1to1-multi-v1', hex: PWE3_1TO1_MULTI_V1, start: 'atm-pwe3' },
    { name: 'pwe3-pdu', hex: PWE3_PDU, start: 'atm-pwe3' },
    { name: 'pwe3-mpls-n1', hex: MPLS_LABEL_100 + PWE3_N1, start: 'mpls' },
    { name: 'pwe3-mpls-pdu', hex: MPLS_LABEL_100 + PWE3_PDU, start: 'mpls' },
    { name: 'rpr-fair', hex: '2020aabbccddeeff00000102deadbeef', start: 'rpr' },
    { name: 'rpr-idle', hex: '2000aabbccddeeff00000000deadbeef', start: 'rpr' },
    { name: 'rrpp-0a', hex: '0040010a00010001000000112233445500010003000000010000', start: 'rrpp' },
    { name: 'rrpp-eth', hex: 'FFFFFFFFFFFF001A2B3C4D5E88FA0040010a00010001000000112233445500010003000000010000' },
    { name: 'bierv6-mode1-pad', hex: MODE1_PAD, start: 'bierv6' },
    { name: 'bierv6-mode4', hex: MODE4_ETH },
    { name: 'bierv6-mode4-raw', hex: IP6_DOH + '3c017a0c01000040501000000004000a' + '0000', start: 'bierv6' },
    { name: 'bierv6-bsl4-dense', hex: '00000000' + '50400000' + '00050000' + 'ff'.repeat(64), start: 'bierv6' },
  ];

  it('every truncated prefix of the fixed protocols keeps field/layer/payload bounds', () => {
    for (const item of corpus) {
      const total = item.hex.length / 2;
      for (let len = 1; len <= total; len++) {
        const prefix = item.hex.slice(0, len * 2);
        const label = item.name + '[' + len + '/' + total + ']';
        let decoded: DecodedPacket | null = null;
        expect(() => { decoded = decodePacket(prefix, item.start ? { startProtocol: item.start } : undefined); }, label + ' throws').not.toThrow();
        const d = decoded as unknown as DecodedPacket;
        assertInvariants(d, label);
      }
    }
  });
});
