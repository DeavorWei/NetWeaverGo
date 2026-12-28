import { describe, expect, it } from 'vitest';
import { decodePacket, START_PROTOCOL_OPTIONS } from '../engine';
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

/** Build a 53-byte UNI cell (GFC 0, HEC 0). */
function uniCell(vpi: number, vci: number, pti: number, clp: number, payloadHex = '00'.repeat(48)): string {
  const bytes = [
    (vpi >> 4) & 0x0f,
    ((vpi & 0x0f) << 4) | ((vci >> 12) & 0x0f),
    (vci >> 4) & 0xff,
    ((vci & 0x0f) << 4) | ((pti & 0x07) << 1) | (clp & 1),
    0x00,
  ];
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join('') + payloadHex;
}

/** Build a 53-byte NNI cell: VPI is the 12 bits at offsets 0..11, HEC 0. */
function nniCell(vpi: number, vci: number, pti: number, clp: number, payloadHex = '00'.repeat(48)): string {
  const bytes = [
    (vpi >> 4) & 0xff,
    ((vpi & 0x0f) << 4) | ((vci >> 12) & 0x0f),
    (vci >> 4) & 0xff,
    ((vci & 0x0f) << 4) | ((pti & 0x07) << 1) | (clp & 1),
    0x00,
  ];
  return bytes.map((b) => b.toString(16).padStart(2, '0')).join('') + payloadHex;
}

const IPV4 = '45000014123400004001e559c0a80101c0a80102';
const MPLS_LABEL_100 = '00064140';

// ---------------------------------------------------------------------------
// ATM PWE3: M=0 non-LLC/PPPoA 1:1 vs PDU ambiguity, multi-cell 1:1
// ---------------------------------------------------------------------------
// Legacy M=0 PDU carrying VC-mux IPv4 (no LLC/SNAP, no PPPoA): CPCS-PDU =
// IPv4 20 + PAD 20 + trailer (UU 00, CPI 00, Length 0x0014 = 20, CRC deadbeef).
const PDU_VC = IPV4 + '00'.repeat(20) + '0000' + '0014' + 'deadbeef';
const PWE3_PDU_VC_M0 = '00000001' + PDU_VC;
const PWE3_PDU_VC_M1 = '00000180' + PDU_VC;
// 1:1 V=0 two compact 48B cells whose trailing zero padding is not a trailer.
const PWE3_1TO1_MULTI_COMPACT_IP = '00000100' + IPV4 + '00'.repeat(76);
// 1:1 V=1 two compact cells: CW + VCI + 48B + 48B (no repeated VCI/ATM byte).
const PWE3_1TO1_V1_MULTI_COMPACT = '00000140' + '0010' + '00'.repeat(96);
// PDU M=0 bridged Ethernet: LLC/SNAP OUI 00:80:C2 PID 0x0007 + pad 0000 +
// Ethernet/IPv4 = 44B SDU; AAL5 PAD 44; trailer Length 0x002c (44).
const ETH_IPV4 = '001122334455' + 'aabbccddeeff' + '0800' + IPV4;
const PDU_BRIDGED = '00000100' + 'aaaa030080c20007' + '0000' + ETH_IPV4 + '00'.repeat(44) + '0000' + '002c' + 'deadbeef';

describe('ATM PWE3 M=0 non-LLC/PPPoA 1:1 vs PDU disambiguation', () => {
  it('legacy M=0 PDU with VC-mux IPv4 payload is selected as AAL5 PDU', () => {
    const d = decodePacket(PWE3_PDU_VC_M0, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, 'pdu-m0-vc');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM PWE3', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-pdu');
    expect(layer.offset).toBe(0);
    expect(layer.length).toBe(52);
    // Header = Generic CW (4) only (VC-mux has no LLC header); AAL5 PAD (20)
    // and trailer (8) stay inside layer.length but not headerLength.
    expect(layer.headerLength).toBe(4);
    expect(layer.payloadOffset).toBe(4);
    expect(layer.payload?.length).toBe(20);
    expect(layer.nextProtocol).toEqual({ ns: 'ethertype', value: 0x0800 });
    expect(findField(layer.fields, (f) => f.name.includes('LLC/SNAP'))).toBeUndefined();
    expect(findField(layer.fields, (f) => f.name.startsWith('CPCS-UU'))?.offset).toBe(44);
    expect(findField(layer.fields, (f) => f.name === 'CPCS-SDU Length')?.value).toBe(20);
    expect(findField(layer.fields, (f) => f.name.startsWith('CRC-32'))?.offset).toBe(48);
    const atm = findField(layer.fields, (f) => f.name === 'ATM Specific Header')!;
    expect(findField(atm.children ?? [], (f) => f.name.startsWith('M '))?.value).toBe(0);
    const ip = d.layers[1]!;
    expect(ip.offset).toBe(4);
    expect(ip.length).toBe(20);
  });

  it('M=1 explicitly selects AAL5 PDU even when the payload is VC-mux IPv4', () => {
    const d = decodePacket(PWE3_PDU_VC_M1, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, 'pdu-m1-vc');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM PWE3', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-pdu');
    expect(layer.length).toBe(52);
    expect(layer.headerLength).toBe(4);
    expect(layer.payloadOffset).toBe(4);
    const atm = findField(layer.fields, (f) => f.name === 'ATM Specific Header')!;
    expect(findField(atm.children ?? [], (f) => f.name.startsWith('M '))?.value).toBe(1);
    expect(findField(layer.fields, (f) => f.name === 'CPCS-SDU Length')?.value).toBe(20);
  });

  it('MPLS auto-detection hands the M=0 VC-mux PDU to atm-pwe3 as PDU', () => {
    const d = decodePacket(MPLS_LABEL_100 + PWE3_PDU_VC_M0, { startProtocol: 'mpls' });
    assertInvariants(d, 'mpls-pdu-m0-vc');
    expect(d.layers.map((l) => l.protocol)).toEqual(['MPLS', 'ATM PWE3', 'IPv4']);
    expect(d.layers[1]!.docKey).toBe('cd_feature_ATM_PWE3-pdu');
    expect(d.layers[1]!.offset).toBe(4);
    expect(d.layers[1]!.length).toBe(52);
    expect(d.layers[1]!.payloadOffset).toBe(8);
    expect(d.layers[2]!.offset).toBe(8);
    expect(d.layers[2]!.length).toBe(20);
  });

  it('1:1 V=0 compact multi-cell whose tail is zero padding stays 1:1 (not a PDU)', () => {
    const d = decodePacket(PWE3_1TO1_MULTI_COMPACT_IP, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, '1to1-multi-compact-ip');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM PWE3', 'Data / Payload']);
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-1-1');
    expect(layer.length).toBe(100);
    expect(layer.payloadOffset).toBe(4);
    expect(layer.payload?.length).toBe(48);
    expect(findField(layer.fields, (f) => f.name.startsWith('CPCS-UU'))).toBeUndefined();
    expect(findField(layer.fields, (f) => f.name === 'CPCS-SDU Length')).toBeUndefined();
    const cell2 = findField(layer.fields, (f) => f.name === 'Cell #2 Payload')!;
    expect(cell2.offset).toBe(52);
    expect(cell2.length).toBe(48);
  });

  it('MPLS auto-detection keeps the 1:1 multi-cell stream as 1:1', () => {
    const d = decodePacket(MPLS_LABEL_100 + PWE3_1TO1_MULTI_COMPACT_IP, { startProtocol: 'mpls' });
    assertInvariants(d, 'mpls-1to1-multi');
    expect(d.layers.map((l) => l.protocol)).toEqual(['MPLS', 'ATM PWE3', 'Data / Payload']);
    expect(d.layers[1]!.docKey).toBe('cd_feature_ATM_PWE3-1-1');
    expect(d.layers[1]!.offset).toBe(4);
    expect(d.layers[1]!.length).toBe(100);
    expect(d.layers[1]!.payloadOffset).toBe(8);
  });

  it('1:1 V=1 compact multi-cell keeps 1:1 and repeats neither VCI nor ATM byte', () => {
    const d = decodePacket(PWE3_1TO1_V1_MULTI_COMPACT, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, '1to1-v1-multi-compact');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM PWE3', 'Data / Payload']);
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-1-1');
    expect(layer.length).toBe(102);
    expect(layer.payloadOffset).toBe(6);
    expect(layer.payload?.length).toBe(48);
    const vci = findField(layer.fields, (f) => f.name.startsWith('VCI'))!;
    expect(vci.offset).toBe(4);
    expect(vci.length).toBe(2);
    expect(vci.value).toBe(16);
    expect(findField(layer.fields, (f) => f.name.startsWith('VCI') && f.offset !== 4)).toBeUndefined();
    const cell2 = findField(layer.fields, (f) => f.name === 'Cell #2 Payload')!;
    expect(cell2.offset).toBe(54);
    expect(cell2.length).toBe(48);
  });

  it('PDU M=0 bridged Ethernet: PID/pad handling, header excludes PAD/trailer, chain intact', () => {
    const d = decodePacket(PDU_BRIDGED, { startProtocol: 'atm-pwe3' });
    assertInvariants(d, 'pdu-bridged');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM PWE3', 'Ethernet II', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-pdu');
    expect(layer.length).toBe(100);
    // Header = Generic CW (4) + LLC/SNAP (8); bridged pad (2), AAL5 PAD (44)
    // and trailer (8) are excluded from headerLength.
    expect(layer.headerLength).toBe(12);
    expect(layer.payloadOffset).toBe(14);
    expect(layer.payload?.length).toBe(34);
    const llc = findField(layer.fields, (f) => f.name.includes('LLC/SNAP'))!;
    expect(llc.offset).toBe(4);
    expect(llc.length).toBe(8);
    expect(llc.value).toBe(0x0007);
    const pad = findField(layer.fields, (f) => f.name === 'Pad')!;
    expect(pad.offset).toBe(12);
    expect(pad.length).toBe(2);
    expect(findField(layer.fields, (f) => f.name.startsWith('CPCS-UU'))?.offset).toBe(92);
    expect(findField(layer.fields, (f) => f.name === 'CPCS-SDU Length')?.value).toBe(44);
    expect(findField(layer.fields, (f) => f.name.startsWith('CRC-32'))?.offset).toBe(96);
    const eth = d.layers[1]!;
    expect(eth.offset).toBe(14);
    expect(findField(eth.fields, (f) => f.name === 'Destination MAC')?.displayValue).toBe('00:11:22:33:44:55');
    expect(d.layers[2]!.offset).toBe(28);

    const viaMpls = decodePacket(MPLS_LABEL_100 + PDU_BRIDGED, { startProtocol: 'mpls' });
    assertInvariants(viaMpls, 'mpls-pdu-bridged');
    expect(viaMpls.layers.map((l) => l.protocol)).toEqual(['MPLS', 'ATM PWE3', 'Ethernet II', 'IPv4']);
    expect(viaMpls.layers[1]!.offset).toBe(4);
    expect(viaMpls.layers[1]!.docKey).toBe('cd_feature_ATM_PWE3-pdu');
    expect(viaMpls.layers[2]!.offset).toBe(18);
    expect(viaMpls.layers[3]!.offset).toBe(32);
  });

  it('N:1 cell header uses the doc 12-bit VPI layout (01000200 => VPI 16, VCI 32)', () => {
    // cd_feature_ATM_PWE3-N-1: VPI is the 12 bits at offsets 0..11, VCI the
    // next 16 bits. 01000200 => VPI 16, VCI 32; the old ((b0&0xf)<<8)|b1
    // formula wrongly read 00100200 as VPI 16.
    const d = decodePacket('00000001' + '01000200' + '00'.repeat(48), { startProtocol: 'atm-pwe3' });
    assertInvariants(d, 'n1-vpi-12bit');
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-N-1');
    expect(layer.length).toBe(56);
    expect(layer.headerLength).toBe(56);
    const vpi = findField(layer.fields, (f) => f.name.startsWith('VPI'))!;
    expect(vpi.value).toBe(16);
    expect(vpi.bitOffset).toBe(0);
    expect(vpi.bitLength).toBe(12);
    const vci = findField(layer.fields, (f) => f.name.startsWith('VCI'))!;
    expect(vci.value).toBe(32);
    const cell = layer.fields.find((f) => f.name.startsWith('ATM Cell #1'))!;
    expect(cell.displayValue).toContain('VPI: 16, VCI: 32');
  });

  it('sample mpls-atm-pwe3 stays N:1 and its 01000200 header decodes as VPI 16 / VCI 32', () => {
    const sample = SAMPLE_PACKETS.find((s) => s.id === 'mpls-atm-pwe3');
    expect(sample).toBeDefined();
    const d = decodePacket(sample!.hex, { startProtocol: 'mpls' });
    assertInvariants(d, 'mpls-atm-pwe3-sample');
    expect(d.layers.map((l) => l.protocol)).toEqual(['MPLS', 'ATM PWE3']);
    const layer = d.layers[1]!;
    expect(layer.docKey).toBe('cd_feature_ATM_PWE3-N-1');
    expect(findField(layer.fields, (f) => f.name.startsWith('VPI'))?.value).toBe(16);
    expect(findField(layer.fields, (f) => f.name.startsWith('VCI'))?.value).toBe(32);
    const cell = layer.fields.find((f) => f.name.startsWith('ATM Cell #1'))!;
    expect(cell.displayValue).toContain('VPI: 16, VCI: 32');
  });
});

// ---------------------------------------------------------------------------
// ATM NNI Decode-As + 12-bit VPI
// ---------------------------------------------------------------------------
const NNI_CELL = nniCell(0xabc, 0x1234, 0, 0);
const NNI_CELL2 = nniCell(0x123, 0x0042, 0, 0);

describe('ATM NNI Decode-As option and 12-bit VPI parsing', () => {
  it('START_PROTOCOL_OPTIONS offers atm-nni as ATM (NNI) in the Link category', () => {
    const opt = START_PROTOCOL_OPTIONS.find((o) => o.value === 'atm-nni');
    expect(opt).toBeDefined();
    expect(opt?.label).toBe('ATM (NNI)');
    expect(opt?.category).toBe('Link');
  });

  it('53-byte NNI cell parses the 12-bit VPI (0xABC) / VCI (0x1234) without a GFC field', () => {
    const d = decodePacket(NNI_CELL, { startProtocol: 'atm-nni' });
    assertInvariants(d, 'atm-nni');
    expect(d.detection.initialProtocol).toBe('atm-nni');
    expect(d.detection.manual).toBe(true);
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM Cell']);
    const layer = d.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ATM_cell_header');
    expect(layer.summary).toContain('NNI');
    expect(layer.length).toBe(53);
    expect(findField(layer.fields, (f) => f.name.startsWith('GFC'))).toBeUndefined();
    const vpi = findField(layer.fields, (f) => f.name.startsWith('VPI'))!;
    expect(vpi.value).toBe(0xabc);
    expect(vpi.displayValue).toContain('2748');
    expect(vpi.offset).toBe(0);
    expect(vpi.length).toBe(2);
    expect(vpi.bitOffset).toBe(0);
    expect(vpi.bitLength).toBe(12);
    const vci = findField(layer.fields, (f) => f.name.startsWith('VCI'))!;
    expect(vci.value).toBe(0x1234);
    expect(vci.displayValue).toContain('4660');
  });

  it('multi-cell NNI stream reports NNI and decodes each 12-bit VPI', () => {
    const d = decodePacket(NNI_CELL + NNI_CELL2, { startProtocol: 'atm-nni' });
    assertInvariants(d, 'atm-nni-2cell');
    expect(d.layers[0]!.protocol).toBe('ATM Cells');
    expect(d.layers[0]!.summary).toContain('NNI');
    expect(d.layers[0]!.summary).toContain('2 cells');
    expect(d.layers[0]!.length).toBe(106);
    const cell2 = d.layers[0]!.fields.find((f) => f.name.startsWith('ATM Cell #2'))!;
    const vpi2 = findField(cell2.children ?? [], (f) => f.name.startsWith('VPI'))!;
    expect(vpi2.value).toBe(0x123);
    expect(vpi2.displayValue).toContain('291');
  });

  it('startProtocol atm (UNI) on the same bytes keeps GFC and 8-bit VPI behaviour', () => {
    const d = decodePacket(NNI_CELL, { startProtocol: 'atm' });
    assertInvariants(d, 'atm-uni-unchanged');
    expect(d.layers[0]!.summary).toContain('UNI');
    const gfc = findField(d.layers[0]!.fields, (f) => f.name.startsWith('GFC'))!;
    expect(gfc).toBeDefined();
    expect(gfc.value).toBe(0x0a);
    const vpi = findField(d.layers[0]!.fields, (f) => f.name.startsWith('VPI'))!;
    expect(vpi.value).toBe(0xbc);
    expect(vpi.bitLength).toBe(8);
    const vci = findField(d.layers[0]!.fields, (f) => f.name.startsWith('VCI'))!;
    expect(vci.value).toBe(0x1234);
  });

  it('NNI Table 3 special cells (VPI=0,VCI=0) still resolve from PTI/CLP', () => {
    const idle = decodePacket(nniCell(0, 0, 0, 1), { startProtocol: 'atm-nni' });
    assertInvariants(idle, 'atm-nni-idle');
    const cell = idle.layers[0]!.fields.find((f) => f.name.startsWith('ATM Cell #1'))!;
    expect(cell.name).toContain('Idle cell');
    expect(cell.tags).toEqual(['Table 3']);
  });
});

// ---------------------------------------------------------------------------
// ATM Table 3 special VPI/VCI + PTI 6/7 not OAM
// ---------------------------------------------------------------------------
describe('ATM Table 3 special cells and PTI OAM boundaries', () => {
  it('VPI=0/VCI=0: PTI=0/CLP=1 is Idle; PTI!=0 or CLP=0 is Unassigned', () => {
    const idle = decodePacket(uniCell(0, 0, 0, 1), { startProtocol: 'atm' });
    assertInvariants(idle, 'idle');
    const idleCell = idle.layers[0]!.fields.find((f) => f.name.startsWith('ATM Cell #1'))!;
    expect(idleCell.name).toContain('Idle cell');
    expect(idleCell.displayValue).toContain('Idle cell');
    expect(idleCell.tags).toEqual(['Table 3']);

    // PTI!=0 with CLP=1 and PTI=0 with CLP=0 are both Unassigned, never Idle.
    const unassignedVariants: [number, number][] = [[1, 1], [0, 0], [3, 0]];
    for (const [pti, clp] of unassignedVariants) {
      const d = decodePacket(uniCell(0, 0, pti, clp), { startProtocol: 'atm' });
      assertInvariants(d, 'unassigned-' + pti + '-' + clp);
      const cell = d.layers[0]!.fields.find((f) => f.name.startsWith('ATM Cell #1'))!;
      expect(cell.name).toContain('Unassigned cell');
      expect(cell.name).not.toContain('Idle');
      expect(cell.tags).toEqual(['Table 3']);
    }
  });

  it('VCI 1/2/5 are signalling and VCI 3/4 are F4 OAM for any VPI', () => {
    const cases: { vci: number; text: string }[] = [
      { vci: 1, text: 'Meta-signalling' },
      { vci: 2, text: 'General broadcast signalling' },
      { vci: 5, text: 'Point-to-point signalling' },
      { vci: 3, text: 'F4 segment OAM' },
      { vci: 4, text: 'F4 end-to-end OAM' },
    ];
    for (const c of cases) {
      // VPI 5/7/3 are non-zero: VCI 1/2/5 rules apply to any VPI.
      const vpi = c.vci === 1 ? 5 : c.vci === 2 ? 7 : 3;
      const d = decodePacket(uniCell(vpi, c.vci, 0, 0), { startProtocol: 'atm' });
      assertInvariants(d, 'special-vci-' + c.vci);
      const cell = d.layers[0]!.fields.find((f) => f.name.startsWith('ATM Cell #1'))!;
      expect(cell.name).toContain(c.text);
      expect(cell.tags).toEqual(['Table 3']);
    }
  });

  it('Idle/unassigned cells are never dispatched as VC-mux IP', () => {
    const payload = IPV4 + '00'.repeat(28); // starts 0x45, would dispatch if treated as user data
    const d = decodePacket(uniCell(0, 0, 0, 1, payload), { startProtocol: 'atm' });
    assertInvariants(d, 'idle-no-dispatch');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM Cell']);
  });

  it('PTI 6 (RM) and PTI 7 (reserved) are NOT decoded as OAM payloads', () => {
    for (const pti of [6, 7]) {
      const d = decodePacket(uniCell(1, 32, pti, 0, IPV4 + '00'.repeat(28)), { startProtocol: 'atm' });
      assertInvariants(d, 'pti-' + pti);
      expect(d.layers.map((l) => l.protocol)).toEqual(['ATM Cell']);
      const layer = d.layers[0]!;
      expect(findField(layer.fields, (f) => f.name === 'OAM Payload')).toBeUndefined();
      expect(findField(layer.fields, (f) => f.name === 'OAM Type')).toBeUndefined();
      expect(layer.fields.find((f) => f.name.startsWith('ATM Cell #1'))!.displayValue).not.toContain('OAM');
    }
  });

  it('PTI 4/5 still decode the F5 OAM payload and are never dispatched to IP', () => {
    for (const pti of [4, 5]) {
      const d = decodePacket(uniCell(1, 32, pti, 0, IPV4 + '00'.repeat(28)), { startProtocol: 'atm' });
      assertInvariants(d, 'oam-' + pti);
      expect(d.layers.map((l) => l.protocol)).toEqual(['ATM Cell']);
      const layer = d.layers[0]!;
      const oam = findField(layer.fields, (f) => f.name === 'OAM Payload')!;
      expect(oam).toBeDefined();
      expect(oam.offset).toBe(5);
      expect(oam.length).toBe(48);
      // Payload starts with 0x45: OAM Type = high nibble (4).
      expect(findField(oam.children ?? [], (f) => f.name === 'OAM Type')?.value).toBe(4);
    }
  });
});

// ---------------------------------------------------------------------------
// ATM AAL5: headerLength excludes PAD/trailer, bridged PID + pad inference
// ---------------------------------------------------------------------------
// Routed: LLC/SNAP 8 + IPv4 20 = SDU 28; AAL5 PAD 12; trailer Length 0x001c.
const AAL5_ROUTED = 'aaaa030000000800' + IPV4 + '00'.repeat(12) + '0000' + '001c' + 'deadbeef';
// Bridged PID 0x0007 + pad: LLC/SNAP 8 + pad 2 + Ethernet/IPv4 34 = SDU 44;
// AAL5 PAD 44; trailer Length 0x002c.
const AAL5_BRIDGED = 'aaaa030080c200070000' + ETH_IPV4 + '00'.repeat(44) + '0000' + '002c' + 'deadbeef';
// Bridged PID 0x0007 WITHOUT the 2-byte pad (non-conforming un-padded frame,
// non-zero leading destination MAC 02:00:0C:...):
// LLC/SNAP 8 + Ethernet/IPv4 34 = SDU 42; AAL5 PAD 46; trailer Length 0x002a.
const CISCO_ETH = '00000c112233' + 'aabbccddeeff' + '0800' + IPV4;
const UNPADDED_NONZERO_ETH = '02000c112233' + 'aabbccddeeff' + '0800' + IPV4;
const AAL5_BRIDGED_UNPADDED = 'aaaa030080c20007' + UNPADDED_NONZERO_ETH + '00'.repeat(46) + '0000' + '002a' + 'deadbeef';
// Bridged non-Ethernet PID 0x0002 (802.4): SDU 28; PAD 12; trailer 8 => 48.
const AAL5_BRIDGED_PID2 = 'aaaa030080c20002' + 'aa'.repeat(20) + '00'.repeat(12) + '0000' + '001c' + 'deadbeef';
// Bridged PID 0x0001 (LAN FCS retained): LLC/SNAP 8 + pad 2 + Ethernet/IPv4 34
// + LAN FCS 4 = SDU 48; AAL5 PAD 40; trailer Length 0x0030.
const AAL5_BRIDGED_FCS = 'aaaa030080c20001' + '0000' + ETH_IPV4 + 'deadbeef' + '00'.repeat(40) + '0000' + '0030' + 'deadbeef';

describe('ATM AAL5 header/PAD/trailer and bridged PID/pad inference', () => {
  it('routed AAL5: headerLength = LLC/SNAP (8), PAD/trailer excluded, length/payloadOffset unchanged', () => {
    const d = decodePacket(AAL5_ROUTED, { startProtocol: 'atm' });
    assertInvariants(d, 'aal5-routed-hdr');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM AAL5', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.length).toBe(48);
    expect(layer.headerLength).toBe(8);
    expect(layer.payloadOffset).toBe(8);
    expect(layer.payload?.length).toBe(20);
    const llc = findField(layer.fields, (f) => f.name.includes('LLC/SNAP'))!;
    expect(llc.offset).toBe(0);
    expect(llc.length).toBe(8);
    expect(findField(layer.fields, (f) => f.name.startsWith('CPCS-UU'))?.offset).toBe(40);
    expect(findField(layer.fields, (f) => f.name === 'CPCS-SDU Length')?.value).toBe(28);
  });

  it('bridged AAL5 with pad: header = LLC/SNAP (8), payloadOffset stays 10, chain unchanged', () => {
    const d = decodePacket(AAL5_BRIDGED, { startProtocol: 'atm' });
    assertInvariants(d, 'aal5-bridged-hdr');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM AAL5', 'Ethernet II', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.length).toBe(96);
    expect(layer.headerLength).toBe(8);
    expect(layer.payloadOffset).toBe(10);
    expect(layer.payload?.length).toBe(34);
    const pad = findField(layer.fields, (f) => f.name === 'Pad')!;
    expect(pad.offset).toBe(8);
    expect(pad.length).toBe(2);
    const llc = findField(layer.fields, (f) => f.name.includes('LLC/SNAP'))!;
    expect(llc.value).toBe(0x0007);
    expect(llc.displayValue).toContain('802.3/Ethernet');
    expect(d.layers[1]!.offset).toBe(10);
    expect(d.layers[1]!.fields.find((f) => f.name === 'Destination MAC')?.displayValue).toBe('00:11:22:33:44:55');
    expect(d.layers[2]!.offset).toBe(24);
  });

  it('bridged pad fallback accepts a non-conforming un-padded frame with non-zero leading MAC', () => {
    const d = decodePacket(AAL5_BRIDGED_UNPADDED, { startProtocol: 'atm' });
    assertInvariants(d, 'aal5-bridged-unpadded');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM AAL5', 'Ethernet II', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.length).toBe(96);
    expect(layer.headerLength).toBe(8);
    expect(layer.payloadOffset).toBe(8);
    expect(layer.payload?.length).toBe(34);
    expect(findField(layer.fields, (f) => f.name === 'Pad')).toBeUndefined();
    const eth = d.layers[1]!;
    expect(eth.offset).toBe(8);
    expect(findField(eth.fields, (f) => f.name === 'Destination MAC')?.displayValue).toBe('02:00:0C:11:22:33');
    expect(findField(eth.fields, (f) => f.name === 'Source MAC')?.displayValue).toBe('AA:BB:CC:DD:EE:FF');
    expect(d.layers[2]!.offset).toBe(22);
    expect(d.layers[2]!.length).toBe(20);
  });

  it('bridged AAL5 with a padded 00:00 destination MAC still consumes the pad', () => {
    // Same 00:00:xx destination MAC but with the RFC 2684 2-byte pad present:
    // LLC/SNAP 8 + pad 2 + Ethernet/IPv4 34 = SDU 44; AAL5 PAD 44; trailer 8.
    const hex = 'aaaa030080c20007' + '0000' + CISCO_ETH + '00'.repeat(44) + '0000' + '002c' + 'deadbeef';
    const d = decodePacket(hex, { startProtocol: 'atm' });
    assertInvariants(d, 'aal5-bridged-padded-mac00');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM AAL5', 'Ethernet II', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.payloadOffset).toBe(10);
    expect(layer.payload?.length).toBe(34);
    expect(findField(layer.fields, (f) => f.name === 'Pad')?.offset).toBe(8);
    expect(d.layers[1]!.offset).toBe(10);
    expect(d.layers[1]!.fields.find((f) => f.name === 'Destination MAC')?.displayValue).toBe('00:00:0C:11:22:33');
  });

  it('bridged non-Ethernet PID (0x0002 802.4) is reported but not dispatched to Ethernet', () => {
    const d = decodePacket(AAL5_BRIDGED_PID2, { startProtocol: 'atm' });
    assertInvariants(d, 'aal5-bridged-pid2');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM AAL5', 'Data / Payload']);
    const layer = d.layers[0]!;
    expect(layer.length).toBe(48);
    expect(layer.headerLength).toBe(8);
    expect(layer.payloadOffset).toBe(8);
    expect(layer.payload?.length).toBe(20);
    expect(layer.nextProtocol).toBeNull();
    expect(layer.summary).toContain('not Ethernet');
    const llc = findField(layer.fields, (f) => f.name.includes('LLC/SNAP'))!;
    expect(llc.value).toBe(0x0002);
    expect(llc.displayValue).toContain('802.4');
    expect(findField(layer.fields, (f) => f.name === 'Pad')).toBeUndefined();
  });

  it('bridged PID 0x0001 trims the retained LAN FCS out of the payload', () => {
    const d = decodePacket(AAL5_BRIDGED_FCS, { startProtocol: 'atm' });
    assertInvariants(d, 'aal5-bridged-fcs');
    expect(d.layers.map((l) => l.protocol)).toEqual(['ATM AAL5', 'Ethernet II', 'IPv4']);
    const layer = d.layers[0]!;
    expect(layer.length).toBe(96);
    expect(layer.headerLength).toBe(8);
    expect(layer.payloadOffset).toBe(10);
    expect(layer.payload?.length).toBe(34);
    const llc = findField(layer.fields, (f) => f.name.includes('LLC/SNAP'))!;
    expect(llc.value).toBe(0x0001);
    expect(llc.displayValue).toContain('LAN FCS retained');
    const fcs = findField(layer.fields, (f) => f.name.startsWith('LAN FCS'))!;
    expect(fcs).toBeDefined();
    expect(fcs.offset).toBe(44);
    expect(fcs.length).toBe(4);
    expect(fcs.displayValue).toBe('DEADBEEF');
    expect(findField(layer.fields, (f) => f.name === 'CPCS-SDU Length')?.value).toBe(48);
    expect(findField(layer.fields, (f) => f.name.startsWith('CPCS-UU'))?.offset).toBe(88);
    expect(d.layers[1]!.offset).toBe(10);
    expect(d.layers[2]!.offset).toBe(24);
    expect(d.layers[2]!.length).toBe(20);
  });
});

// ---------------------------------------------------------------------------
// RPR fairnessHeader Version display; data/control unchanged
// ---------------------------------------------------------------------------
describe('RPR fairnessHeader Version display and control frames', () => {
  // TTL 0x20, Base Control 0x20 (FT=2 Fairness), SMAC aabbccddeeff,
  // fairnessHeader, fairRate 0102, FCS deadbeef => 16 bytes.
  const rprFairWithHeader = (fhHex: string): string => '2020aabbccddeeff' + fhHex + '0102' + 'deadbeef';

  it('Version 0 (Single Choke) is shown in the Fairness Header field and Version child', () => {
    const d = decodePacket(rprFairWithHeader('0000'), { startProtocol: 'rpr' });
    assertInvariants(d, 'rpr-fair-v0');
    const layer = d.layers[0]!;
    expect(layer.length).toBe(16);
    expect(layer.payload).toBeNull();
    const fh = findField(layer.fields, (f) => f.name === 'Fairness Header')!;
    expect(fh.offset).toBe(8);
    expect(fh.length).toBe(2);
    expect(fh.value).toBe(0x0000);
    expect(fh.displayValue).toContain('0x0000');
    expect(fh.displayValue).toContain('Version 0 (Single Choke Fairness)');
    const ver = findField(fh.children ?? [], (f) => f.name === 'Version')!;
    expect(ver.value).toBe(0);
    expect(ver.offset).toBe(8);
    expect(ver.length).toBe(2);
    expect(ver.bitOffset).toBe(0);
    expect(ver.bitLength).toBe(2);
    expect(ver.displayValue).toContain('Single Choke');
    const res = findField(fh.children ?? [], (f) => f.name === 'Reserved')!;
    expect(res.value).toBe(0);
    expect(res.bitOffset).toBe(2);
    expect(res.bitLength).toBe(14);
    const fr = findField(layer.fields, (f) => f.name === 'Fair Rate')!;
    expect(fr.offset).toBe(10);
    expect(fr.value).toBe(0x0102);
    const fcs = findField(layer.fields, (f) => f.name.startsWith('FCS'))!;
    expect(fcs.offset).toBe(12);
    expect(fcs.displayValue).toContain('DEADBEEF');
  });

  it('Version 1 (Multi Choke) display and reserved-version handling', () => {
    const multi = decodePacket(rprFairWithHeader('4000'), { startProtocol: 'rpr' });
    assertInvariants(multi, 'rpr-fair-v1');
    const fh1 = findField(multi.layers[0]!.fields, (f) => f.name === 'Fairness Header')!;
    expect(fh1.value).toBe(0x4000);
    expect(fh1.displayValue).toContain('Version 1 (Multi Choke Fairness)');
    const ver1 = findField(fh1.children ?? [], (f) => f.name === 'Version')!;
    expect(ver1.value).toBe(1);
    expect(ver1.displayValue).toContain('Multi Choke');
    expect(findField(fh1.children ?? [], (f) => f.name === 'Reserved')?.value).toBe(0);

    const reserved = decodePacket(rprFairWithHeader('8000'), { startProtocol: 'rpr' });
    assertInvariants(reserved, 'rpr-fair-v2');
    const fh2 = findField(reserved.layers[0]!.fields, (f) => f.name === 'Fairness Header')!;
    expect(fh2.displayValue).toContain('Version 2 (Reserved)');
    expect(findField(fh2.children ?? [], (f) => f.name === 'Version')?.value).toBe(2);
  });

  it('RPR control frame (FT=1) and data frame behaviour are unchanged', () => {
    // TTL 20, BC 10 (FT=1 Control), DMAC/SMAC, TTL base 20, extCtrl 00,
    // HEC 0000, controlType 01, controlVersion 00, controlData aabbccdd.
    const ctrl = '2010' + '001122334455' + 'aabbccddeeff' + '20' + '00' + '0000' + '01' + '00' + 'aabbccdd';
    const c = decodePacket(ctrl, { startProtocol: 'rpr' });
    assertInvariants(c, 'rpr-ctrl');
    expect(c.layers.map((l) => l.protocol)).toEqual(['RPR (IEEE 802.17)', 'Data / Payload']);
    const layer = c.layers[0]!;
    expect(layer.length).toBe(24);
    expect(layer.headerLength).toBe(20);
    expect(layer.payloadOffset).toBe(20);
    expect(layer.payload?.length).toBe(4);
    expect(findField(layer.fields, (f) => f.name === 'Base Control')?.displayValue).toContain('Control');
    expect(findField(layer.fields, (f) => f.name === 'Control Type')?.value).toBe(1);
    expect(findField(layer.fields, (f) => f.name === 'Control Version')?.value).toBe(0);

    const sample = SAMPLE_PACKETS.find((s) => s.id === 'link-rpr-frame');
    expect(sample).toBeDefined();
    const d = decodePacket(sample!.hex, { startProtocol: 'rpr' });
    assertInvariants(d, 'rpr-data');
    expect(d.layers.map((l) => l.protocol)).toEqual(['RPR (IEEE 802.17)', 'IPv4', 'ICMP']);
  });
});

// ---------------------------------------------------------------------------
// BIERv6: expand all active BFR-ID children (no 16-entry cap)
// ---------------------------------------------------------------------------
const BIER_HEAD_BSL4 = '00000000' + '50400000' + '00050000'; // BSL=4 -> 512-bit (64B) BitString, Proto OAM
const BIER_HEAD_BSL5 = '00000000' + '50500000' + '00050000'; // BSL=5 -> 1024-bit (128B) BitString
// 20 active BFR-IDs (bits 0..19): ids 1..20.
const BIER_BSL4_20 = BIER_HEAD_BSL4 + 'fffff0' + '00'.repeat(61);
// 300 active BFR-IDs: 37 dense bytes (296 bits) + 0xF0 (4 bits) => ids 1..300.
const BIER_BSL5_300 = BIER_HEAD_BSL5 + 'ff'.repeat(37) + 'f0' + '00'.repeat(90);

describe('BIERv6 BitString children expand all active BFR-IDs', () => {
  it('BSL=4 with 20 active BFR-IDs exposes all 20 children (more than the old 16 cap)', () => {
    const d = decodePacket(BIER_BSL4_20, { startProtocol: 'bierv6' });
    assertInvariants(d, 'bierv6-bsl4-20');
    expect(d.layers[0]!.docKey).toBe('cd_feature_bierv6_1_message_format');
    expect(d.layers[0]!.length).toBe(76);
    const bs = findField(d.layers[0]!.fields, (f) => f.name === 'BitString')!;
    expect(bs.children?.length).toBe(20);
    expect(bs.children?.map((c) => c.value)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(bs.children?.[0]?.name).toBe('BFR-ID 1');
    expect(bs.children?.[19]?.name).toBe('BFR-ID 20');
    // bit 19 => byte 2, bit 3 (MSB-0 within the byte).
    expect(bs.children?.[19]?.offset).toBe(bs.offset + 2);
    expect(bs.children?.[19]?.bitOffset).toBe(3);
    expect(bs.children?.[19]?.bitLength).toBe(1);
    expect(bs.displayValue).toContain('BFR-IDs: [1, 2,');
    expect(bs.displayValue).toContain(', 20]');
    expect(bs.displayValue).not.toContain('more');
    expect(bs.description ?? '').not.toContain('total');
  });

  it('BSL=4 dense BitString exposes all 64 children with no truncation note', () => {
    const hex = BIER_HEAD_BSL4 + 'ff'.repeat(8) + '00'.repeat(56);
    const d = decodePacket(hex, { startProtocol: 'bierv6' });
    assertInvariants(d, 'bierv6-bsl4-64');
    const bs = findField(d.layers[0]!.fields, (f) => f.name === 'BitString')!;
    expect(bs.children?.length).toBe(64);
    expect(bs.children?.[63]?.value).toBe(64);
    expect(bs.children?.[63]?.offset).toBe(bs.offset + 7);
    expect(bs.children?.[63]?.bitOffset).toBe(7);
    expect(bs.displayValue).toContain('BFR-IDs: [1, 2,');
    expect(bs.displayValue).toContain(', 64]');
    expect(bs.displayValue).not.toContain('more');
  });

  it('BSL=5 with 300 active BFR-IDs expands 300 children without truncation', () => {
    const d = decodePacket(BIER_BSL5_300, { startProtocol: 'bierv6' });
    assertInvariants(d, 'bierv6-bsl5-300');
    expect(d.layers[0]!.length).toBe(140);
    const bs = findField(d.layers[0]!.fields, (f) => f.name === 'BitString')!;
    expect(bs.children?.length).toBe(300);
    expect(bs.children?.[0]?.value).toBe(1);
    expect(bs.children?.[299]?.value).toBe(300);
    expect(bs.children?.[299]?.offset).toBe(bs.offset + Math.floor(299 / 8));
    expect(bs.children?.[299]?.bitOffset).toBe(299 % 8);
    expect(bs.displayValue).toContain(', 300]');
    expect(bs.displayValue).not.toContain('more');
    expect(bs.description ?? '').not.toContain('total');
  });

  it('BSL=5 dense (1024 active) caps at 512 children and reports the exact total explicitly', () => {
    const d = decodePacket(BIER_HEAD_BSL5 + 'ff'.repeat(128), { startProtocol: 'bierv6' });
    assertInvariants(d, 'bierv6-bsl5-dense');
    expect(d.layers[0]!.length).toBe(140);
    const bs = findField(d.layers[0]!.fields, (f) => f.name === 'BitString')!;
    expect(bs.children?.length).toBe(512);
    expect(bs.children?.[0]?.value).toBe(1);
    expect(bs.children?.[511]?.value).toBe(512);
    expect(bs.children?.[511]?.offset).toBe(bs.offset + 63);
    expect(bs.children?.[511]?.bitOffset).toBe(7);
    expect(bs.displayValue).toContain('BFR-IDs: [1, 2,');
    expect(bs.displayValue).toContain(', 512]');
    expect(bs.displayValue).toContain('(+512 more, total 1024)');
    expect(bs.description ?? '').toContain('1024 active BFR-IDs total, first 512 expanded');
  });

  it('sparse BitString names the child by its actual BFR-ID (e.g. 64)', () => {
    // Bit 63 set (byte 7, LSB, MSB-0 bit 7) => BFR-ID 64 only.
    const bitString = '00'.repeat(7) + '01' + '00'.repeat(56);
    const d = decodePacket(BIER_HEAD_BSL4 + bitString, { startProtocol: 'bierv6' });
    assertInvariants(d, 'bierv6-sparse');
    const bs = findField(d.layers[0]!.fields, (f) => f.name === 'BitString')!;
    expect(bs.children?.length).toBe(1);
    expect(bs.children?.[0]?.name).toBe('BFR-ID 64');
    expect(bs.children?.[0]?.value).toBe(64);
    expect(bs.children?.[0]?.offset).toBe(bs.offset + 7);
    expect(bs.children?.[0]?.bitOffset).toBe(7);
    expect(bs.displayValue).toContain('BFR-IDs: [64]');
  });
});

// ---------------------------------------------------------------------------
// Prefix fuzz: no throws, no out-of-bounds fields/layers/payloads anywhere
// ---------------------------------------------------------------------------
describe('Boundary fixes prefix fuzz safety', () => {
  const corpus: { name: string; hex: string; start?: string }[] = [
    { name: 'pwe3-pdu-vc-m0', hex: PWE3_PDU_VC_M0, start: 'atm-pwe3' },
    { name: 'pwe3-pdu-vc-m1', hex: PWE3_PDU_VC_M1, start: 'atm-pwe3' },
    { name: 'pwe3-mpls-pdu-vc-m0', hex: MPLS_LABEL_100 + PWE3_PDU_VC_M0, start: 'mpls' },
    { name: 'pwe3-pdu-bridged', hex: PDU_BRIDGED, start: 'atm-pwe3' },
    { name: 'pwe3-mpls-pdu-bridged', hex: MPLS_LABEL_100 + PDU_BRIDGED, start: 'mpls' },
    { name: 'pwe3-1to1-multi-compact-ip', hex: PWE3_1TO1_MULTI_COMPACT_IP, start: 'atm-pwe3' },
    { name: 'pwe3-1to1-v1-multi-compact', hex: PWE3_1TO1_V1_MULTI_COMPACT, start: 'atm-pwe3' },
    { name: 'atm-nni-cell', hex: NNI_CELL, start: 'atm-nni' },
    { name: 'atm-nni-2cell', hex: NNI_CELL + NNI_CELL2, start: 'atm-nni' },
    { name: 'atm-idle', hex: uniCell(0, 0, 0, 1, IPV4 + '00'.repeat(28)), start: 'atm' },
    { name: 'atm-pti6', hex: uniCell(1, 32, 6, 0, IPV4 + '00'.repeat(28)), start: 'atm' },
    { name: 'atm-pti7', hex: uniCell(1, 32, 7, 0), start: 'atm' },
    { name: 'atm-oam4', hex: uniCell(1, 32, 4, 0), start: 'atm' },
    { name: 'aal5-routed', hex: AAL5_ROUTED, start: 'atm' },
    { name: 'aal5-bridged', hex: AAL5_BRIDGED, start: 'atm' },
    { name: 'aal5-bridged-unpadded', hex: AAL5_BRIDGED_UNPADDED, start: 'atm' },
    { name: 'aal5-bridged-pid2', hex: AAL5_BRIDGED_PID2, start: 'atm' },
    { name: 'aal5-bridged-fcs', hex: AAL5_BRIDGED_FCS, start: 'atm' },
    { name: 'rpr-fair-v1', hex: '2020aabbccddeeff40000102deadbeef', start: 'rpr' },
    { name: 'rpr-ctrl', hex: '201000112233445566778899aabb20000000000100aabbccdd', start: 'rpr' },
    { name: 'bierv6-bsl4-20', hex: BIER_BSL4_20, start: 'bierv6' },
    { name: 'bierv6-bsl5-300', hex: BIER_BSL5_300, start: 'bierv6' },
  ];

  it('every truncated prefix of the boundary fixtures keeps field/layer/payload bounds', () => {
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
