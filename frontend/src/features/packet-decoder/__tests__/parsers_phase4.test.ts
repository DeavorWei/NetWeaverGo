import { describe, expect, it } from 'vitest';
import { decodePacket, hexToBytes } from '../engine';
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
    if (layer.docKey) expect(layer.docKey.startsWith('cd_feature_'), `Malformed docKey ${layer.docKey}`).toBe(true);
    checkFields(layer.fields, layer.protocol);
  }
}

// --- Fixtures (shared with the curated sample library where applicable) ---
const ATM_CELL = '0010020000' + '00'.repeat(48); // 53-byte UNI cell (VPI 1, VCI 32, PTI 0)
const ATM_N1_CELL = '01000200' + '00'.repeat(48); // 52-byte RFC 4717 N:1 cell (4B header: VPI 16, VCI 32 + 48B payload)
const RPR_DATA = '203000112233445566778899AABB2000000008004500001C123400004001E559C0A80101C0A801020800F7FD00010001';
const RRPP_RAW = '00200105000100010000001122334455000100030000000000000000';
const RRPP_ETH = 'FFFFFFFFFFFF001A2B3C4D5E88FA' + RRPP_RAW;
const PWE3_RAW = '00000001' + ATM_N1_CELL;
const PWE3_MPLS = '00064140' + PWE3_RAW; // label 100 (S=1, TTL=64) + CW + 1 N:1 cell
// RFC 4717 audit fixtures: 1:1 V=0 (52B), 1:1 V=1 (54B), PDU with LLC/SNAP (52B).
const PWE3_1TO1_V0 = '00000100' + '00'.repeat(48);
const PWE3_1TO1_V1 = '00000140' + '0010' + '00'.repeat(48);
const PWE3_PDU_LLC = '00000180' + 'aaaa03000000080045000014123400004001e559c0a80101c0a80102' + '00'.repeat(12) + '0000001cdeadbeef';
// ATM AAL5 routed CPCS-PDU (48B: LLC/SNAP 8 + IPv4 20 + pad 12 + trailer 8).
const AAL5_ROUTED = 'aaaa03000000080045000014123400004001e559c0a80101c0a80102' + '00'.repeat(12) + '0000001cdeadbeef';
// RPR fairness / idle 16B frames per cd_feature_rpr_message_format.
const RPR_FAIR = '2020aabbccddeeff00000102deadbeef';
const RPR_IDLE = '2000aabbccddeeff00000000deadbeef';
// RRPP doc frame: type 0x0A EDGE-HELLO, Level 0, HELLO_SEQ 1.
const RRPP_DOC = '0040010a00010001000000112233445500010003000000010000';
// BIERv6 EtherType 0xAB37 + IPv6 (base Next Header 60) + DOH + 2B trailing payload.
const BIERV6_MODE4 = '001122334455aabbccddeeffab37' + '6000000000103c40' + '20010db8000000000000000000000001' + '20010db8000000000000000000000002' + '3c017a0c01000040501000000004000a' + '0000';
const SRV6_SRH = '3B0404010100000020010DB800000000000000000000000120010DB8000000000000000000000002';
const BIERV6 = '01000040501000000004000A0000000000000001';
const IFIT_MPLS = '0000C14012345D0900001A60000F1234000123451820B00A000000010000BEEF4500001C123440004001A559C0A80101C0A801020800F7FD00010001';
const IPFPM_PDU = '1006007B0A0101010A010102001000450100010000000A000000018000000100140000000000000000000003E8000000000000FA00000200140000000100000000000000000001234500000040000300040000000000040022000100112233445566778899AABBCCDDEEFF00112233445566778899AABBCCDDEEFF';
const IPFPM_ETH = '005056C00008001A2B3C4D5E080045000097123440004011121E0A0101010A010102C00003700083A07D1006007B0A0101010A010102001000450100010000000A000000018000000100140000000000000000000003E8000000000000FA00000200140000000100000000000000000001234500000040000300040000000000040022000100112233445566778899AABBCCDDEEFF00112233445566778899AABBCCDDEEFF';
const XSEC_RAW = '000000FF0000123400000001' + '00112233445566778899AABBCCDDEEFF';
const XSEC_ETH = '005056C00008001A2B3C4D5E0800' + '4500003012344000403212640A0101010A010102' + XSEC_RAW;
const XSEC_IPV6 = '60000000' + '001C' + '32' + '40' + '20010DB8000000000000000000000001' + '20010DB8000000000000000000000002' + XSEC_RAW;
const NETCONF_HELLO = '3C68656C6C6F20786D6C6E733D2275726E3A696574663A706172616D733A786D6C3A6E733A6E6574636F6E663A626173653A312E30223E3C6361706162696C69746965733E3C6361706162696C6974793E75726E3A696574663A706172616D733A6E6574636F6E663A626173653A312E303C2F6361706162696C6974793E3C2F6361706162696C69746965733E3C2F68656C6C6F3E5D5D3E5D5D3E';

describe('Phase 4 Link / Carrier / Huawei application parsers', () => {
  it('ATM cell (UNI VPI/VCI, PTI/CLP/HEC + 48B payload)', () => {
    const decoded = decodePacket(ATM_CELL, { startProtocol: 'atm' });
    assertPacketInvariants(decoded);
    expect(decoded.layers[0]?.protocol).toBe('ATM Cell');
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_ATM_cell_header');
    expect(findField(decoded.layers[0]!.fields, (f) => f.name.startsWith('VPI') && f.value === 1)).toBeDefined();
    expect(findField(decoded.layers[0]!.fields, (f) => f.name.startsWith('VCI') && f.value === 32)).toBeDefined();
  });

  it('RPR IEEE 802.17 data frame chains inner IPv4/ICMP', () => {
    const decoded = decodePacket(RPR_DATA, { startProtocol: 'rpr' });
    assertPacketInvariants(decoded);
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['RPR (IEEE 802.17)', 'IPv4', 'ICMP']);
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_rpr_message_format');
    expect(findField(decoded.layers[0]!.fields, (f) => f.name === 'Base Control' && (f.displayValue ?? '').includes('Data frame'))).toBeDefined();
  });

  it('RRPP raw and Ethernet-over-0x88FA decode the Huawei ring protocol', () => {
    const raw = decodePacket(RRPP_RAW, { startProtocol: 'rrpp' });
    assertPacketInvariants(raw);
    expect(raw.layers[0]?.docKey).toBe('cd_feature_rrpp_message_format');
    expect(findField(raw.layers[0]!.fields, (f) => f.name === 'RRPP Type' && (f.displayValue ?? '').includes('HEALTH'))).toBeDefined();
    const eth = decodePacket(RRPP_ETH);
    assertPacketInvariants(eth);
    expect(eth.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'RRPP']);
    expect(eth.layers[1]?.docKey).toBe('cd_feature_rrpp_message_format');
  });

  it('ATM PWE3 (N:1) raw and MPLS-chained dispatch with Control Word preserved for the PW parser', () => {
    const raw = decodePacket(PWE3_RAW, { startProtocol: 'atm-pwe3' });
    assertPacketInvariants(raw);
    expect(raw.layers[0]?.protocol).toBe('ATM PWE3');
    expect(raw.layers[0]?.docKey).toBe('cd_feature_ATM_PWE3-N-1');
    expect(findField(raw.layers[0]!.fields, (f) => f.name === 'PWE3 Control Word')).toBeDefined();
    expect(findField(raw.layers[0]!.fields, (f) => f.name.startsWith('VPI') && f.value === 16)).toBeDefined();
    expect(findField(raw.layers[0]!.fields, (f) => f.name.startsWith('VCI') && f.value === 32)).toBeDefined();
    const chained = decodePacket(PWE3_MPLS, { startProtocol: 'mpls' });
    assertPacketInvariants(chained);
    expect(chained.layers.map((l) => l.protocol)).toEqual(['MPLS', 'ATM PWE3']);
    expect(chained.layers[1]?.docKey).toBe('cd_feature_ATM_PWE3-N-1');
    expect(findField(chained.layers[1]!.fields, (f) => f.name === 'PWE3 Control Word')).toBeDefined();
    expect(findField(chained.layers[1]!.fields, (f) => f.name.startsWith('VPI') && f.value === 16)).toBeDefined();
  });
});

describe('Phase 4 SRv6 / BIERv6 / IFIT / IPFPM / Xsec / NETCONF parsers', () => {
  it('SRv6 SRH (2 segments, active SID marking, lastEntry+1 bound)', () => {
    const decoded = decodePacket(SRV6_SRH, { startProtocol: 'srv6' });
    assertPacketInvariants(decoded);
    expect(decoded.layers[0]?.protocol).toBe('SRv6');
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_segment_routing_ipv6_message');
    expect(findField(decoded.layers[0]!.fields, (f) => f.name === 'Segment List' && (f.displayValue ?? '').includes('2 segment(s)'))).toBeDefined();
    expect(findField(decoded.layers[0]!.fields, (f) => f.name.includes('Active SID'))).toBeDefined();
  });

  it('BIERv6 / RFC 8296 header: BSL 64-bit, BIFT-ID 0x1000, Proto IPv4, BFIR-ID 10 and BFR-ID 64', () => {
    const decoded = decodePacket(BIERV6, { startProtocol: 'bierv6' });
    assertPacketInvariants(decoded);
    expect(decoded.layers[0]?.protocol).toBe('BIERv6');
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_bierv6_1_message_format');
    expect(findField(decoded.layers[0]!.fields, (f) => (f.displayValue ?? '').includes('BIFT-ID: 4096'))).toBeDefined();
    expect(findField(decoded.layers[0]!.fields, (f) => (f.displayValue ?? '').includes('BSL: 64 bits'))).toBeDefined();
    expect(findField(decoded.layers[0]!.fields, (f) => (f.displayValue ?? '').includes('BFIR-ID: 10'))).toBeDefined();
    expect(findField(decoded.layers[0]!.fields, (f) => (f.displayValue ?? '').includes('BFR-IDs: [64]'))).toBeDefined();
  });

  it('IFIT MPLS mode (FII label 12 + FIH + FIEH Len=6 + metadata) chains inner IPv4/ICMP', () => {
    const decoded = decodePacket(IFIT_MPLS, { startProtocol: 'ifit' });
    assertPacketInvariants(decoded);
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['IFIT', 'IPv4', 'ICMP']);
    expect(decoded.layers[0]?.docKey).toBe('cd_feature_ifit_message');
    expect(findField(decoded.layers[0]!.fields, (f) => (f.displayValue ?? '').includes('FlowID: 74565'))).toBeDefined();
    expect(findField(decoded.layers[0]!.fields, (f) => (f.displayValue ?? '').includes('L: 1, D: 1'))).toBeDefined();
    expect(findField(decoded.layers[0]!.fields, (f) => (f.displayValue ?? '').includes('Len: 6 (24 bytes)'))).toBeDefined();
    expect(findField(decoded.layers[0]!.fields, (f) => f.name === 'Trace Type (Bitmap)' && (f.displayValue ?? '').includes('Bit0 Timestamp'))).toBeDefined();
  });

  it('IP FPM PDU (Ver 1, PDU Type 0x06, 12B header, 16-bit T/L Instance/Loss/Delay/Error/Auth TLVs) raw and over UDP 880', () => {
    const raw = decodePacket(IPFPM_PDU, { startProtocol: 'ipfpm' });
    assertPacketInvariants(raw);
    expect(raw.layers[0]?.protocol).toBe('IP FPM');
    expect(raw.layers[0]?.docKey).toBe('cd_feature_ipfpm_message');
    expect(findField(raw.layers[0]!.fields, (f) => (f.displayValue ?? '').includes('Data Report (0x06)'))).toBeDefined();
    expect(findField(raw.layers[0]!.fields, (f) => f.name === 'IP FPM TLV: Instance TLV' && (f.displayValue ?? '').includes('Loss TLV'))).toBeDefined();
    expect(findField(raw.layers[0]!.fields, (f) => f.name === 'IP FPM TLV: Auth TLV' && (f.displayValue ?? '').includes('Key ID 1'))).toBeDefined();
    const eth = decodePacket(IPFPM_ETH);
    assertPacketInvariants(eth);
    expect(eth.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'IPv4', 'UDP', 'IP FPM']);
    expect(eth.layers[3]?.docKey).toBe('cd_feature_ipfpm_message');
  });

  it('Xsec (32-bit Extern Flag 0x000000FF, SPI, Seq) raw and dispatched from IPv4/IPv6 proto 50', () => {
    const raw = decodePacket(XSEC_RAW, { startProtocol: 'xsec' });
    assertPacketInvariants(raw);
    expect(raw.layers[0]?.protocol).toBe('Xsec');
    expect(raw.layers[0]?.docKey).toBe('cd_feature_xsec_format');
    const flag = findField(raw.layers[0]!.fields, (f) => f.name === 'Extern Flag');
    expect(flag).toBeDefined();
    expect(flag?.value).toBe(255);
    expect(flag?.length).toBe(4);
    expect(flag?.displayValue ?? '').toContain('0x000000ff');
    const eth = decodePacket(XSEC_ETH);
    assertPacketInvariants(eth);
    expect(eth.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'IPv4', 'Xsec']);
    expect(eth.layers[2]?.docKey).toBe('cd_feature_xsec_format');
    const v6 = decodePacket(XSEC_IPV6, { startProtocol: 'ipv6' });
    assertPacketInvariants(v6);
    expect(v6.layers.map((l) => l.protocol)).toEqual(['IPv6', 'Xsec']);
    expect(v6.layers[1]?.docKey).toBe('cd_feature_xsec_format');
  });

  it('NETCONF hello XML (raw) and over Ethernet/IPv4/TCP 830', () => {
    const raw = decodePacket(NETCONF_HELLO, { startProtocol: 'netconf' });
    assertPacketInvariants(raw);
    expect(raw.layers[0]?.protocol).toBe('NETCONF');
    expect(raw.layers[0]?.docKey).toBe('cd_feature_netconf_message');
    expect(findField(raw.layers[0]!.fields, (f) => f.name === 'Root Element' && (f.displayValue ?? '').includes('<hello>'))).toBeDefined();
    const sample = SAMPLE_PACKETS.find((s) => s.id === 'app-netconf-rpc-hello');
    expect(sample).toBeDefined();
    const eth = decodePacket(sample!.hex);
    assertPacketInvariants(eth);
    expect(eth.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'IPv4', 'TCP', 'NETCONF']);
    expect(eth.layers[3]?.docKey).toBe('cd_feature_netconf_message');
  });
});

describe('Phase 4 truncation fuzz safety', () => {
  it('never throws or violates field/layer bounds on any truncated prefix', () => {
    const corpus: { name: string; hex: string; start?: string; sample?: string }[] = [
      { name: 'atm', hex: ATM_CELL, start: 'atm' },
      { name: 'rpr', hex: RPR_DATA, start: 'rpr' },
      { name: 'rrpp-raw', hex: RRPP_RAW, start: 'rrpp' },
      { name: 'rrpp-eth', hex: RRPP_ETH },
      { name: 'pwe3-raw', hex: PWE3_RAW, start: 'atm-pwe3' },
      { name: 'pwe3-mpls', hex: PWE3_MPLS, start: 'mpls' },
      { name: 'pwe3-1to1-v0', hex: PWE3_1TO1_V0, start: 'atm-pwe3' },
      { name: 'pwe3-1to1-v1', hex: PWE3_1TO1_V1, start: 'atm-pwe3' },
      { name: 'pwe3-pdu-llc', hex: PWE3_PDU_LLC, start: 'atm-pwe3' },
      { name: 'pwe3-mpls-pdu', hex: '00064140' + PWE3_PDU_LLC, start: 'mpls' },
      { name: 'aal5-routed', hex: AAL5_ROUTED, start: 'atm' },
      { name: 'rpr-fairness', hex: RPR_FAIR, start: 'rpr' },
      { name: 'rpr-idle', hex: RPR_IDLE, start: 'rpr' },
      { name: 'rrpp-doc', hex: RRPP_DOC, start: 'rrpp' },
      { name: 'bierv6-mode4-eth', hex: BIERV6_MODE4 },
      { name: 'srv6', hex: SRV6_SRH, start: 'srv6' },
      { name: 'bierv6', hex: BIERV6, start: 'bierv6' },
      { name: 'ifit', hex: IFIT_MPLS, start: 'ifit' },
      { name: 'ipfpm', hex: IPFPM_PDU, start: 'ipfpm' },
      { name: 'ipfpm-eth', hex: IPFPM_ETH },
      { name: 'xsec', hex: XSEC_RAW, start: 'xsec' },
      { name: 'xsec-eth', hex: XSEC_ETH },
      { name: 'xsec-ipv6', hex: XSEC_IPV6, start: 'ipv6' },
      { name: 'netconf', hex: NETCONF_HELLO, start: 'netconf' },
      { name: 'netconf-eth', hex: SAMPLE_PACKETS.find((s) => s.id === 'app-netconf-rpc-hello')!.hex },
    ];
    for (const item of corpus) {
      const bytes = hexToBytes(item.hex);
      for (let len = 1; len < bytes.length; len++) {
        const prefixHex = item.hex.slice(0, len * 2);
        const res = decodePacket(prefixHex, item.start ? { startProtocol: item.start } : undefined);
        for (const layer of res.layers) {
          expect(layer.offset, `${item.name}[0..${len}]`).toBeGreaterThanOrEqual(0);
          expect(layer.offset + layer.length, `${item.name}[0..${len}]`).toBeLessThanOrEqual(res.rawBytes.length);
          const check = (fs: ParsedField[]): void => {
            for (const f of fs) {
              expect(f.offset, `${item.name}[0..${len}] ${f.name}`).toBeGreaterThanOrEqual(0);
              expect(f.offset + f.length, `${item.name}[0..${len}] ${f.name}`).toBeLessThanOrEqual(res.rawBytes.length);
              expect(f.displayValue ?? '', `${item.name}[0..${len}] ${f.name} display`).not.toContain('undefined');
              expect(f.displayValue ?? '', `${item.name}[0..${len}] ${f.name} display`).not.toContain('NaN');
              if (f.children) check(f.children);
            }
          };
          check(layer.fields);
        }
      }
    }
  });
});
