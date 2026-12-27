// Regression tests for the IFIT / IP FPM / detector audit fixes
// (audit-phase4-ifit-ipfpm):
//  - IFIT MPLS layout (FII + FIH + FIEH Len + Trace Type/metadata) and the
//    direct FIH path (FIEH only when NextHeader=0x09; Len counted from FIEH);
//  - unified SRH TLV 130 decoding in segmentRouting.ts and ipv6.ts (2B Rsv);
//  - DOH option 0x12 IFIT layout;
//  - IP FPM 12-byte header + 16-bit Type/Length TLVs (Instance 0x10 with
//    Loss 0x01 / Delay 0x02 / Error 0x03 nested TLVs + Auth TLV);
//  - detector heuristics: raw MPLS/direct IFIT, raw IP FPM, raw chunked NETCONF;
//  - truncation fuzz safety for every new layout.
import { describe, expect, it } from 'vitest';
import { bytesToHex, decodePacket, detectInitialProtocol, hexToBytes, registry } from '../engine';
import type { DecodedPacket, ParsedField, ParsedLayer } from '../engine';
import { SAMPLE_PACKETS } from '../data/samples';
import '../parsers';

const encoder = new TextEncoder();

// --- Fixtures (documented layouts, valid IPv4/ICMP checksums) -----------
// MPLS IFIT (cd_feature_ifit_message Section 1), FIEH Len=6:
//  FII 0000C140 | FIH 12345D09 (FlowID 0x12345, L=1, D=1, SR=1, NH=9)
//  FIEH 00001A60 (FlowIDExt 1, E=1, P=0, F=1, Len=6) | Trace 000F
//  Timestamp 1234 00012345 | Control 1820B00A | Seq 00000001 | Cksum 0000BEEF
//  inner IPv4 4500001C... + ICMP 0800F7FD00010001
const IFIT_MPLS_SAMPLE = '0000C14012345D0900001A60000F1234000123451820B00A000000010000BEEF4500001C123440004001A559C0A80101C0A801020800F7FD00010001';
// Same layout with FIEH Len=1 (FIEH only, no Trace Type/metadata).
const IFIT_MPLS_LEN1 = '0000C14012345D0900001A104500001C123440004001A559C0A80101C0A801020800F7FD00010001';
// Direct FIH with NextHeader=0x21 (no extension): payload starts at offset 4.
const IFIT_DIRECT_NO_EXT = '12345C214500001C123440004001A559C0A80101C0A801020800F7FD00010001';
// Direct FIH with NextHeader=0x09 + FIEH Len=6: payload starts at offset 28.
const IFIT_DIRECT_EXT = '12345D0900001A60000F1234000123451820B00A000000010000BEEF4500001C123440004001A559C0A80101C0A801020800F7FD00010001';
// SRH (total 56B = 8B header + 16B segment + TLV 130: 2B T/L + 30B value).
const SRH_TLV130 = '3B0604000000000020010DB8000000000000000000000001821E000012345D0900001A60000F1234000123451820B00A000000010000BEEF';
// IPv6 (40B) + Routing Header 43 -> SRH with the same TLV 130 (56B).
const IPV6_SRH_TLV130 = '6000000000382B40' + '20010DB8000000000000000000000001' + '20010DB8000000000000000000000002' + SRH_TLV130;
// IPv6 (40B) + Destination Options (16B) carrying IFIT DOH option 0x12 (12B data).
const IPV6_DOH_0X12 = '6000000000103C40' + '20010DB8000000000000000000000001' + '20010DB8000000000000000000000002' + '3B01120C' + '12345C100000794000000000';
// IP FPM Data Report PDU: 12B header + Instance TLV (Loss/Delay/Error) + Auth TLV.
const IPFPM_PDU = '1006007B0A0101010A010102001000450100010000000A000000018000000100140000000000000000000003E8000000000000FA00000200140000000100000000000000000001234500000040000300040000000000040022000100112233445566778899AABBCCDDEEFF00112233445566778899AABBCCDDEEFF';
const IPFPM_ETH = '005056C00008001A2B3C4D5E080045000097123440004011121E0A0101010A010102C00003700083A07D1006007B0A0101010A010102001000450100010000000A000000018000000100140000000000000000000003E8000000000000FA00000200140000000100000000000000000001234500000040000300040000000000040022000100112233445566778899AABBCCDDEEFF00112233445566778899AABBCCDDEEFF';

// --- Helpers ------------------------------------------------------------
function cat(...parts: (number[] | Uint8Array)[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const be16 = (v: number): number[] => [(v >>> 8) & 0xff, v & 0xff];
const be32 = (v: number): number[] => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
const be64 = (v: bigint): number[] => [56, 48, 40, 32, 24, 16, 8, 0].map((shift) => Number((v >> BigInt(shift)) & 0xffn));

/** Build an RFC 6242 1.1 chunked message: \n#<n>\n + bytes per chunk + \n##\n. */
function chunked(...chunks: string[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const chunk of chunks) {
    const data = encoder.encode(chunk);
    parts.push(encoder.encode(`\n#${data.length}\n`), data);
  }
  parts.push(encoder.encode('\n##\n'));
  return cat(...parts);
}

function allFields(fields: ParsedField[]): ParsedField[] {
  const out: ParsedField[] = [];
  for (const f of fields) {
    out.push(f);
    if (f.children) out.push(...allFields(f.children));
  }
  return out;
}

function fieldNamedIn(fields: ParsedField[], name: string): ParsedField {
  const hit = allFields(fields).find((f) => f.name === name);
  if (!hit) throw new Error('missing field: ' + name);
  return hit;
}

function fieldNamed(layer: ParsedLayer, name: string): ParsedField {
  return fieldNamedIn(layer.fields, name);
}

function childNamed(parent: ParsedField, name: string): ParsedField {
  return fieldNamedIn(parent.children ?? [], name);
}

function assertBounds(decoded: DecodedPacket, label: string): void {
  for (const layer of decoded.layers) {
    expect(layer.offset, `${label} ${layer.protocol} offset`).toBeGreaterThanOrEqual(0);
    expect(layer.length, `${label} ${layer.protocol} length`).toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, `${label} ${layer.protocol} end`).toBeLessThanOrEqual(decoded.rawBytes.length);
    for (const f of allFields(layer.fields)) {
      expect(f.offset, `${label} ${layer.protocol} > ${f.name} offset`).toBeGreaterThanOrEqual(0);
      expect(f.length, `${label} ${layer.protocol} > ${f.name} length`).toBeGreaterThanOrEqual(0);
      expect(f.offset + f.length, `${label} ${layer.protocol} > ${f.name} end`).toBeLessThanOrEqual(decoded.rawBytes.length);
      if (f.displayValue !== undefined) {
        expect(f.displayValue, `${label} > ${f.name} displayValue`).not.toContain('undefined');
        expect(f.displayValue, `${label} > ${f.name} displayValue`).not.toContain('NaN');
        expect(f.displayValue, `${label} > ${f.name} displayValue`).not.toContain('0x0x');
      }
    }
  }
}

describe('IFIT audit fixes (cd_feature_ifit_message)', () => {
  it('samples telemetry-ifit-color / telemetry-ipfpm-dc use the documented layouts and stable docKeys', () => {
    const ifit = SAMPLE_PACKETS.find((s) => s.id === 'telemetry-ifit-color');
    expect(ifit).toBeDefined();
    expect(ifit?.hex.toUpperCase()).toBe(IFIT_MPLS_SAMPLE);
    expect(ifit?.docKey).toBe('cd_feature_ifit_message');
    expect(ifit?.protocol).toBe('MPLS IFIT + IPv4 + ICMP');
    expect(ifit?.startProtocol).toBe('ifit');
    const ipfpm = SAMPLE_PACKETS.find((s) => s.id === 'telemetry-ipfpm-dc');
    expect(ipfpm).toBeDefined();
    expect(ipfpm?.hex.toUpperCase()).toBe(IPFPM_ETH);
    expect(ipfpm?.docKey).toBe('cd_feature_ipfpm_message');
    expect(ipfpm?.protocol).toBe('IPv4 + UDP + IP FPM');
  });

  it('MPLS IFIT (FII + FIH + FIEH Len=6 + metadata): exact offsets, bit fields and inner IPv4/ICMP', () => {
    const decoded = decodePacket(IFIT_MPLS_SAMPLE);
    assertBounds(decoded, 'ifit-mpls');
    expect(decoded.error).toBeFalsy();
    expect(decoded.detection.initialProtocol).toBe('ifit');
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['IFIT', 'IPv4', 'ICMP']);
    const layer = decoded.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ifit_message');
    expect([layer.offset, layer.headerLength, layer.length, layer.payloadOffset]).toEqual([0, 32, 60, 32]);

    const fii = fieldNamed(layer, 'IFIT Indication Label (FII)');
    expect([fii.offset, fii.length, fii.value]).toEqual([0, 4, 0x0000c140]);
    expect(childNamed(fii, 'Label').value).toBe(12);
    expect(childNamed(fii, 'S bit (Bottom of Stack)').value).toBe(1);
    expect(childNamed(fii, 'TTL').value).toBe(64);

    const fih = fieldNamed(layer, 'Flow Instruction Header (FIH)');
    expect([fih.offset, fih.length, fih.value]).toEqual([4, 4, 0x12345d09]);
    expect(childNamed(fih, 'Flow ID').value).toBe(74565);
    expect(childNamed(fih, 'Flow ID').bitOffset).toBe(0);
    expect(childNamed(fih, 'Flow ID').bitLength).toBe(20);
    expect(childNamed(fih, 'Loss Measurement Flag (L)').value).toBe(1);
    expect(childNamed(fih, 'Loss Measurement Flag (L)').bitOffset).toBe(20);
    expect(childNamed(fih, 'Delay Measurement Flag (D)').value).toBe(1);
    expect(childNamed(fih, 'Delay Measurement Flag (D)').bitOffset).toBe(21);
    expect(childNamed(fih, 'Reserved (R)').value).toBe(0);
    expect(childNamed(fih, 'Reserved (R)').bitOffset).toBe(22);
    expect(childNamed(fih, 'SR (Guiding Label / Bottom of Stack)').value).toBe(1);
    expect(childNamed(fih, 'SR (Guiding Label / Bottom of Stack)').bitOffset).toBe(23);
    expect(childNamed(fih, 'Next Header').value).toBe(9);
    expect(childNamed(fih, 'Next Header').bitOffset).toBe(24);
    expect(childNamed(fih, 'Next Header').bitLength).toBe(8);

    const fieh = fieldNamed(layer, 'Flow Instruction Extension Header (FIEH)');
    expect([fieh.offset, fieh.length, fieh.value]).toEqual([8, 4, 0x00001a60]);
    expect(childNamed(fieh, 'Flow ID Extension').value).toBe(1);
    expect(childNamed(fieh, 'E (Statistics Mode)').value).toBe(1);
    expect(childNamed(fieh, 'P (Probe Marker Mismatch)').value).toBe(0);
    expect(childNamed(fieh, 'F (Forward Flow)').value).toBe(1);
    expect(childNamed(fieh, 'Len (Extension Length)').value).toBe(6);
    expect(childNamed(fieh, 'Len (Extension Length)').bitOffset).toBe(24);
    expect(childNamed(fieh, 'Len (Extension Length)').bitLength).toBe(4);
    expect(childNamed(fieh, 'Reserved (Rsv)').value).toBe(0);

    const trace = fieldNamed(layer, 'Trace Type (Bitmap)');
    expect([trace.offset, trace.length, trace.value]).toEqual([12, 2, 0x000f]);
    expect(trace.displayValue).toContain('Bit0 Timestamp');
    expect(trace.displayValue).toContain('Bit1 Control');
    expect(trace.displayValue).toContain('Bit2 Sequence');
    expect(trace.displayValue).toContain('Bit3 Checksum');
    expect(childNamed(trace, 'Flag Bit0 - Timestamp').value).toBe(true);
    expect(childNamed(trace, 'Flag Bit0 - Timestamp').bitOffset).toBe(15);
    expect(childNamed(trace, 'Flag Bit2 - Sequence').value).toBe(true);
    expect(childNamed(trace, 'Flag Bit3 - Checksum').value).toBe(true);
    expect(childNamed(trace, 'Reserved Flag Bits (4-15)').value).toBe(0);

    const ts = fieldNamed(layer, 'Bit0 - Timestamp');
    expect([ts.offset, ts.length]).toEqual([14, 6]);
    const sec = childNamed(ts, 'Timestamp Seconds');
    expect([sec.offset, sec.length, sec.value]).toEqual([14, 2, 0x1234]);
    const ns = childNamed(ts, 'Timestamp Nanoseconds');
    expect([ns.offset, ns.length, ns.value]).toEqual([16, 4, 0x00012345]);

    const control = fieldNamed(layer, 'Bit1 - Control (DIP/SIP Mask, PO, V, DP, T, Period)');
    expect([control.offset, control.length, control.value]).toEqual([20, 4, 0x1820b00a]);
    expect(childNamed(control, 'DIP Mask').value).toBe(24);
    expect(childNamed(control, 'SIP Mask').value).toBe(32);
    expect(childNamed(control, 'PO (Protocol / Source Port / Dest Port)').value).toBe(5);
    expect(childNamed(control, 'PO (Protocol / Source Port / Dest Port)').displayValue).toContain('Protocol, Dest Port');
    expect(childNamed(control, 'V (Reverse Flow)').value).toBe(1);
    expect(childNamed(control, 'DP (DSCP-based Flow)').value).toBe(0);
    expect(childNamed(control, 'T (Tunnel-level Detection)').value).toBe(0);
    expect(childNamed(control, 'Period').value).toBe(10);
    expect(childNamed(control, 'Period').displayValue).toBe('10 s');

    const seq = fieldNamed(layer, 'Bit2 - Sequence');
    expect([seq.offset, seq.length, seq.value]).toEqual([24, 4, 1]);
    const cksum = fieldNamed(layer, 'Bit3 - Checksum');
    expect([cksum.offset, cksum.length, cksum.value]).toEqual([28, 4, 0x0000beef]);
    // No padding: the extension consumed exactly Len*4 = 24 bytes (offset 8..31).
    expect(allFields(layer.fields).some((f) => f.name === 'Reserved Metadata / Padding')).toBe(false);
    // Inner payload starts at offset 32 and chains IPv4 -> ICMP.
    expect(decoded.layers[1]?.offset).toBe(32);
    expect(decoded.layers[2]?.offset).toBe(52);
  });

  it('MPLS IFIT Len=1: FIEH only, no metadata, inner payload directly after the 12-byte header', () => {
    const decoded = decodePacket(IFIT_MPLS_LEN1);
    assertBounds(decoded, 'ifit-mpls-len1');
    expect(decoded.detection.initialProtocol).toBe('ifit');
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['IFIT', 'IPv4', 'ICMP']);
    const layer = decoded.layers[0]!;
    expect([layer.headerLength, layer.payloadOffset, layer.length]).toEqual([12, 12, 40]);
    expect(childNamed(fieldNamed(layer, 'Flow Instruction Extension Header (FIEH)'), 'Len (Extension Length)').value).toBe(1);
    expect(allFields(layer.fields).some((f) => f.name === 'Trace Type (Bitmap)')).toBe(false);
    expect(allFields(layer.fields).some((f) => f.name === 'Reserved Metadata / Padding')).toBe(false);
    expect(decoded.layers[1]?.protocol).toBe('IPv4');
    expect(decoded.layers[1]?.offset).toBe(12);
  });

  it('direct FIH without extension (NextHeader != 0x09) never consumes payload bytes as FIEH', () => {
    const decoded = decodePacket(IFIT_DIRECT_NO_EXT, { startProtocol: 'ifit' });
    assertBounds(decoded, 'ifit-direct-noext');
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['IFIT', 'IPv4', 'ICMP']);
    const layer = decoded.layers[0]!;
    expect([layer.headerLength, layer.payloadOffset, layer.length]).toEqual([4, 4, 32]);
    expect(fieldNamed(layer, 'Flow Instruction Header (FIH)').value).toBe(0x12345c21);
    expect(allFields(layer.fields).some((f) => f.name === 'Flow Instruction Extension Header (FIEH)')).toBe(false);
    expect(decoded.layers[1]?.offset).toBe(4);
    // 12345C21 + IPv4 must not be shifted by an invented FIEH.
    expect(decoded.layers[1]?.protocol).toBe('IPv4');
    expect(fieldNamed(decoded.layers[1]!, 'Total Length').value).toBe(28);
  });

  it('direct FIH with NextHeader=0x09 + FIEH Len=6: metadata after FIEH and payload at offset 28', () => {
    const decoded = decodePacket(IFIT_DIRECT_EXT);
    assertBounds(decoded, 'ifit-direct-ext');
    expect(decoded.detection.initialProtocol).toBe('ifit');
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['IFIT', 'IPv4', 'ICMP']);
    const layer = decoded.layers[0]!;
    expect([layer.headerLength, layer.payloadOffset, layer.length]).toEqual([28, 28, 56]);
    const fih = fieldNamed(layer, 'Flow Instruction Header (FIH)');
    expect([fih.offset, fih.length, fih.value]).toEqual([0, 4, 0x12345d09]);
    const fieh = fieldNamed(layer, 'Flow Instruction Extension Header (FIEH)');
    expect([fieh.offset, fieh.length, fieh.value]).toEqual([4, 4, 0x00001a60]);
    const trace = fieldNamed(layer, 'Trace Type (Bitmap)');
    expect([trace.offset, trace.length, trace.value]).toEqual([8, 2, 0x000f]);
    expect(fieldNamed(layer, 'Bit2 - Sequence').offset).toBe(20);
    expect(fieldNamed(layer, 'Bit3 - Checksum').offset).toBe(24);
    expect(decoded.layers[1]?.offset).toBe(28);
  });

  it('SRH TLV 130 via segmentRouting: 2B Rsv then the shared FIH/FIEH/metadata block', () => {
    const decoded = decodePacket(SRH_TLV130, { startProtocol: 'srv6' });
    assertBounds(decoded, 'srh-tlv130');
    expect(decoded.error).toBeFalsy();
    expect(decoded.layers.length).toBe(1);
    const layer = decoded.layers[0]!;
    expect(layer.protocol).toBe('SRv6');
    expect(layer.docKey).toBe('cd_feature_segment_routing_ipv6_message');
    const tlv = fieldNamed(layer, 'SRH TLV: IFIT');
    expect([tlv.offset, tlv.length, tlv.value]).toEqual([24, 32, 130]);
    expect(tlv.displayValue).toContain('FlowID: 74565');
    expect(allFields(layer.fields).some((f) => f.name === 'IFIT Flow Instruction Word')).toBe(false);
    const rsv = fieldNamedIn(tlv.children ?? [], 'Reserved (Rsv)');
    expect([rsv.offset, rsv.length, rsv.value]).toEqual([26, 2, '0000']);
    const fih = fieldNamedIn(tlv.children ?? [], 'Flow Instruction Header (FIH)');
    expect([fih.offset, fih.length, fih.value]).toEqual([28, 4, 0x12345d09]);
    const fieh = fieldNamedIn(tlv.children ?? [], 'Flow Instruction Extension Header (FIEH)');
    expect([fieh.offset, fieh.length, fieh.value]).toEqual([32, 4, 0x00001a60]);
    expect(childNamed(fieh, 'Len (Extension Length)').value).toBe(6);
    expect(fieldNamedIn(tlv.children ?? [], 'Trace Type (Bitmap)').offset).toBe(36);
    expect(fieldNamedIn(tlv.children ?? [], 'Bit0 - Timestamp').offset).toBe(38);
    expect(fieldNamedIn(tlv.children ?? [], 'Bit1 - Control (DIP/SIP Mask, PO, V, DP, T, Period)').offset).toBe(44);
    expect(fieldNamedIn(tlv.children ?? [], 'Bit2 - Sequence').offset).toBe(48);
    expect(fieldNamedIn(tlv.children ?? [], 'Bit3 - Checksum').offset).toBe(52);
  });

  it('IPv6 inline Routing Header SRH TLV 130 uses the same FIH/FIEH block and offsets', () => {
    const decoded = decodePacket(IPV6_SRH_TLV130, { startProtocol: 'ipv6' });
    assertBounds(decoded, 'ipv6-srh-tlv130');
    expect(decoded.error).toBeFalsy();
    const layer = decoded.layers[0]!;
    expect(layer.protocol).toBe('IPv6');
    expect(layer.offset).toBe(0);
    expect(layer.headerLength).toBe(96);
    const tlv = fieldNamed(layer, 'SRH TLV: IFIT TLV (Huawei)');
    expect([tlv.offset, tlv.length, tlv.value]).toEqual([64, 32, 130]);
    expect(tlv.displayValue).toBe('IFIT TLV (Huawei) (Type 130, Length 30)');
    const rsv = fieldNamedIn(tlv.children ?? [], 'Reserved (Rsv)');
    expect([rsv.offset, rsv.length, rsv.value]).toEqual([66, 2, '0000']);
    const fih = fieldNamedIn(tlv.children ?? [], 'Flow Instruction Header (FIH)');
    expect([fih.offset, fih.length, fih.value]).toEqual([68, 4, 0x12345d09]);
    const fieh = fieldNamedIn(tlv.children ?? [], 'Flow Instruction Extension Header (FIEH)');
    expect([fieh.offset, fieh.length, fieh.value]).toEqual([72, 4, 0x00001a60]);
    expect(fieldNamedIn(tlv.children ?? [], 'Bit2 - Sequence').offset).toBe(88);
    expect(fieldNamedIn(tlv.children ?? [], 'Bit3 - Checksum').offset).toBe(92);
    expect(allFields(layer.fields).some((f) => f.name === 'IFIT Flags')).toBe(false);
  });

  it('IPv6 Destination Options DOH option 0x12: 12-byte IFIT layout with exact offsets', () => {
    const decoded = decodePacket(IPV6_DOH_0X12, { startProtocol: 'ipv6' });
    assertBounds(decoded, 'ipv6-doh');
    expect(decoded.error).toBeFalsy();
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['IPv6']);
    const layer = decoded.layers[0]!;
    const doh = fieldNamed(layer, 'Destination Options Header');
    expect([doh.offset, doh.length]).toEqual([40, 16]);
    const opt = fieldNamedIn(doh.children ?? [], 'IFIT DOH Option');
    expect([opt.offset, opt.length, opt.value]).toEqual([42, 14, 0x12]);
    expect(opt.displayValue).toContain('FlowMonID 74565');
    expect(opt.displayValue).toContain('NodeMonID 7');
    expect(opt.displayValue).toContain('HTI 16');

    const flowMon = fieldNamedIn(opt.children ?? [], 'FlowMonID');
    expect([flowMon.offset, flowMon.length, flowMon.value, flowMon.bitOffset, flowMon.bitLength]).toEqual([44, 4, 74565, 0, 20]);
    const lFlag = fieldNamedIn(opt.children ?? [], 'Loss Measurement Flag (L)');
    expect([lFlag.value, lFlag.bitOffset, lFlag.bitLength]).toEqual([1, 20, 1]);
    const dFlag = fieldNamedIn(opt.children ?? [], 'Delay Measurement Flag (D)');
    expect([dFlag.value, dFlag.bitOffset, dFlag.bitLength]).toEqual([1, 21, 1]);
    const hti = fieldNamedIn(opt.children ?? [], 'HTI (Header Type Indication)');
    expect([hti.offset, hti.value, hti.bitOffset, hti.bitLength]).toEqual([44, 16, 24, 8]);
    expect(hti.displayValue).toContain('16 (standard extension)');

    const nodeMon = fieldNamedIn(opt.children ?? [], 'NodeMonID');
    expect([nodeMon.offset, nodeMon.length, nodeMon.value, nodeMon.bitOffset, nodeMon.bitLength]).toEqual([48, 4, 7, 0, 20]);
    const fFlag = fieldNamedIn(opt.children ?? [], 'F (Reverse Flow Learning)');
    expect([fFlag.value, fFlag.bitOffset, fFlag.bitLength]).toEqual([1, 20, 1]);
    const pField = fieldNamedIn(opt.children ?? [], 'P (Measurement Period)');
    expect([pField.offset, pField.value, pField.bitOffset, pField.bitLength]).toEqual([48, 1, 21, 3]);
    expect(pField.displayValue).toContain('10 s');
    const tField = fieldNamedIn(opt.children ?? [], 'T (Detection Type)');
    expect([tField.value, tField.bitOffset, tField.bitLength]).toEqual([1, 24, 2]);
    expect(tField.displayValue).toContain('End-to-End');
    const rsv = fieldNamedIn(opt.children ?? [], 'Reserved (Rsv)');
    expect([rsv.offset, rsv.value, rsv.bitOffset, rsv.bitLength]).toEqual([48, 0, 26, 6]);
    const extFm = fieldNamedIn(opt.children ?? [], 'Ext FM Type (Bitmap)');
    expect([extFm.offset, extFm.length, extFm.value]).toEqual([52, 2, 0]);
    const finalReserved = (opt.children ?? []).find((c) => c.name === 'Reserved' && c.offset === 54);
    expect(finalReserved?.length).toBe(2);
  });
});

describe('IP FPM audit fixes (cd_feature_ipfpm_message)', () => {
  it('raw PDU: auto-detected, 12B header + 16-bit T/L Instance/Loss/Delay/Error/Auth TLVs at exact offsets', () => {
    const decoded = decodePacket(IPFPM_PDU);
    assertBounds(decoded, 'ipfpm-pdu');
    expect(decoded.error).toBeFalsy();
    expect(decoded.detection.initialProtocol).toBe('ipfpm');
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['IP FPM']);
    const layer = decoded.layers[0]!;
    expect(layer.docKey).toBe('cd_feature_ipfpm_message');
    expect([layer.offset, layer.headerLength, layer.length, layer.payloadOffset]).toEqual([0, 123, 123, undefined]);
    expect(layer.summary).toBe('IP FPM Data Report, MCP: 10.1.1.1, DCP: 10.1.1.2, 1 Instance TLV(s), 1 Auth TLV');

    const vr = fieldNamed(layer, 'Version / Reserved');
    expect([vr.offset, vr.length, vr.value]).toEqual([0, 1, 0x10]);
    expect(childNamed(vr, 'Version').value).toBe(1);
    expect(childNamed(vr, 'Reserved').value).toBe(0);
    const pduType = fieldNamed(layer, 'PDU Type');
    expect([pduType.offset, pduType.length, pduType.value]).toEqual([1, 1, 0x06]);
    expect(pduType.displayValue).toBe('Data Report (0x06)');
    const pduLen = fieldNamed(layer, 'PDU Length');
    expect([pduLen.offset, pduLen.length, pduLen.value]).toEqual([2, 2, 123]);
    const mcp = fieldNamed(layer, 'MCP ID (Measurement Control Point)');
    expect([mcp.offset, mcp.length, mcp.value]).toEqual([4, 4, '10.1.1.1']);
    expect(mcp.displayValue).toBe('10.1.1.1 (0x0a010101)');
    const dcp = fieldNamed(layer, 'DCP ID (Data Collecting Point)');
    expect([dcp.offset, dcp.length, dcp.value]).toEqual([8, 4, '10.1.1.2']);
    expect(dcp.displayValue).toBe('10.1.1.2 (0x0a010102)');

    const inst = fieldNamed(layer, 'IP FPM TLV: Instance TLV');
    expect([inst.offset, inst.length, inst.value]).toEqual([12, 73, 0x10]);
    expect(inst.displayValue).toContain('Instance TLV: Period 1, Instance ID 1, Sample Interval 10 s, Seq 1');
    expect(inst.displayValue).toContain('Loss TLV: 1000 pkts, 64000 bytes');
    expect(inst.displayValue).toContain('Delay TLV: Tlp ID 1, Timestamp 0x0000000000012345, 64 bytes');
    expect(inst.displayValue).toContain('Error TLV: F 0, ErrNo 0');
    const period = childNamed(inst, 'Period');
    expect([period.offset, period.length, period.value]).toEqual([16, 1, 1]);
    const instId = childNamed(inst, 'Instance ID');
    expect([instId.offset, instId.length, instId.value]).toEqual([17, 2, 1]);
    const interval = childNamed(inst, 'Sample Interval');
    expect([interval.offset, interval.length, interval.value, interval.displayValue]).toEqual([19, 4, 10, '10 s']);
    const seq = childNamed(inst, 'Seq');
    expect([seq.offset, seq.length, seq.value]).toEqual([23, 4, 1]);
    const instFlags = childNamed(inst, 'Flags (E / MG / Resv)');
    expect([instFlags.offset, instFlags.length, instFlags.value]).toEqual([27, 2, 0x8000]);
    expect(childNamed(instFlags, 'E (Last Fragment)').value).toBe(1);
    expect(childNamed(instFlags, 'E (Last Fragment)').bitOffset).toBe(0);
    expect(childNamed(instFlags, 'MG (Multicast)').value).toBe(0);
    expect(childNamed(instFlags, 'MG (Multicast)').bitOffset).toBe(1);
    expect(childNamed(instFlags, 'Reserved').value).toBe(0);

    const loss = childNamed(inst, 'IP FPM Sub-TLV: Loss TLV');
    expect([loss.offset, loss.length, loss.value, loss.displayValue]).toEqual([29, 24, 0x01, 'Loss TLV: 1000 pkts, 64000 bytes']);
    const lossFlags = childNamed(loss, 'Loss Flags (T / I / F / R / S / Resv)');
    expect([lossFlags.offset, lossFlags.length, lossFlags.value]).toEqual([33, 4, 0]);
    expect(childNamed(lossFlags, 'T (TLP Type)').bitOffset).toBe(0);
    expect(childNamed(lossFlags, 'I (Observation Point)').bitOffset).toBe(1);
    expect(childNamed(lossFlags, 'F (Direction)').bitOffset).toBe(2);
    expect(childNamed(lossFlags, 'R (Multicast Source)').bitOffset).toBe(3);
    expect(childNamed(lossFlags, 'S (Source Switch)').bitOffset).toBe(4);
    expect(childNamed(lossFlags, 'Reserved').bitOffset).toBe(5);
    expect(childNamed(lossFlags, 'Reserved').bitLength).toBe(27);
    const pkts = childNamed(loss, 'Pkts (Packet Count)');
    expect([pkts.offset, pkts.length, pkts.value]).toEqual([37, 8, '1000']);
    const byteCount = childNamed(loss, 'Bytes (Byte Count)');
    expect([byteCount.offset, byteCount.length, byteCount.value]).toEqual([45, 8, '64000']);

    const delay = childNamed(inst, 'IP FPM Sub-TLV: Delay TLV');
    expect([delay.offset, delay.length, delay.value, delay.displayValue]).toEqual([53, 24, 0x02, 'Delay TLV: Tlp ID 1, Timestamp 0x0000000000012345, 64 bytes']);
    const tlpId = childNamed(delay, 'Tlp ID');
    expect([tlpId.offset, tlpId.length, tlpId.value]).toEqual([57, 4, 1]);
    const delayFlags = childNamed(delay, 'Delay Flags (T / I / F / W / R / S / Resv)');
    expect([delayFlags.offset, delayFlags.length, delayFlags.value]).toEqual([61, 4, 0]);
    expect(childNamed(delayFlags, 'T (TLP Type)').bitOffset).toBe(0);
    expect(childNamed(delayFlags, 'I (Node Marker)').bitOffset).toBe(1);
    expect(childNamed(delayFlags, 'F (Direction)').bitOffset).toBe(2);
    expect(childNamed(delayFlags, 'W (One-way / Two-way)').bitOffset).toBe(3);
    expect(childNamed(delayFlags, 'R (Multicast Source)').bitOffset).toBe(4);
    expect(childNamed(delayFlags, 'S (Source Switch)').bitOffset).toBe(5);
    expect(childNamed(delayFlags, 'Reserved').bitOffset).toBe(6);
    expect(childNamed(delayFlags, 'Reserved').bitLength).toBe(26);
    const ts = childNamed(delay, 'Timestamp');
    expect([ts.offset, ts.length, ts.value, ts.displayValue]).toEqual([65, 8, '74565', '0x0000000000012345 (74565)']);
    const pktLen = childNamed(delay, 'Pkt Length');
    expect([pktLen.offset, pktLen.length, pktLen.value]).toEqual([73, 4, 64]);

    const error = childNamed(inst, 'IP FPM Sub-TLV: Error TLV');
    expect([error.offset, error.length, error.value, error.displayValue]).toEqual([77, 8, 0x03, 'Error TLV: F 0, ErrNo 0']);
    const errorFlags = childNamed(error, 'Error Flags (F / ErrNo / Resv)');
    expect([errorFlags.offset, errorFlags.length, errorFlags.value, errorFlags.displayValue]).toEqual([81, 4, 0, 'F: 0 (forward), ErrNo: 0, Resv: 0x000000']);
    expect(childNamed(errorFlags, 'F (Direction)').bitOffset).toBe(0);
    expect(childNamed(errorFlags, 'F (Direction)').bitLength).toBe(1);
    expect(childNamed(errorFlags, 'ErrNo (Error Code)').bitOffset).toBe(1);
    expect(childNamed(errorFlags, 'ErrNo (Error Code)').bitLength).toBe(7);
    expect(childNamed(errorFlags, 'Reserved').bitOffset).toBe(8);
    expect(childNamed(errorFlags, 'Reserved').bitLength).toBe(24);

    const auth = fieldNamed(layer, 'IP FPM TLV: Auth TLV');
    expect([auth.offset, auth.length, auth.value, auth.displayValue]).toEqual([85, 38, 0x04, 'Auth TLV: Key ID 1, Key 32 bytes']);
    const keyId = childNamed(auth, 'Key ID');
    expect([keyId.offset, keyId.length, keyId.value]).toEqual([89, 2, 1]);
    const key = childNamed(auth, 'Key (HMAC-SHA256)');
    expect([key.offset, key.length, key.value]).toEqual([91, 32, '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff']);
  });

  it('over UDP 880 auto-detects IP FPM and UDP 50000 stays registered to ipfpm', () => {
    expect(registry.getProtocolByUdpPort(0, 880)).toBe('ipfpm');
    expect(registry.getProtocolByUdpPort(0, 50000)).toBe('ipfpm');
    const sample = SAMPLE_PACKETS.find((s) => s.id === 'telemetry-ipfpm-dc');
    expect(sample).toBeDefined();
    const decoded = decodePacket(sample!.hex);
    assertBounds(decoded, 'ipfpm-udp880');
    expect(decoded.error).toBeFalsy();
    expect(decoded.detection.initialProtocol).toBe('ethernet');
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['Ethernet II', 'IPv4', 'UDP', 'IP FPM']);
    const fpm = decoded.layers[3]!;
    expect(fpm.docKey).toBe('cd_feature_ipfpm_message');
    expect([fpm.offset, fpm.headerLength, fpm.length]).toEqual([42, 123, 123]);
    expect(decoded.layers[2]?.summary).toContain('880');
  });

  it('decodes nonzero Loss/Delay/Error flags, ErrNo, E/MG and Resv bit fields', () => {
    const lossBody = cat(be32(0xf8000123), be64(0x0102030405060708n), be64(0x1122334455667788n));
    const delayBody = cat(be32(0xcafebabe), be32(0xfc000015), be64(0x0000000000012345n), be32(1500));
    const errorBody = cat(be32(0xaaabcdef));
    const sub = (type: number, body: Uint8Array): Uint8Array => cat(be16(type), be16(body.length), body);
    const instBody = cat([5], be16(0x1234), be32(60), be32(7), be16(0xd234), sub(1, lossBody), sub(2, delayBody), sub(3, errorBody));
    const instTlv = cat(be16(0x10), be16(instBody.length), instBody);
    const pduLen = 12 + instTlv.length;
    const pdu = cat([0x10, 0x06], be16(pduLen), be32(0x0a010101), be32(0x0a010102), instTlv);
    expect(pduLen).toBe(85);
    const decoded = decodePacket(bytesToHex(pdu));
    assertBounds(decoded, 'ipfpm-flags');
    expect(decoded.detection.initialProtocol).toBe('ipfpm');
    const layer = decoded.layers[0]!;
    expect(layer.summary).toBe('IP FPM Data Report, MCP: 10.1.1.1, DCP: 10.1.1.2, 1 Instance TLV(s)');
    const inst = fieldNamed(layer, 'IP FPM TLV: Instance TLV');
    expect(childNamed(inst, 'Period').value).toBe(5);
    expect(childNamed(inst, 'Instance ID').value).toBe(0x1234);
    expect(childNamed(inst, 'Sample Interval').value).toBe(60);
    expect(childNamed(inst, 'Seq').value).toBe(7);
    const instFlags = childNamed(inst, 'Flags (E / MG / Resv)');
    expect(instFlags.value).toBe(0xd234);
    expect(childNamed(instFlags, 'E (Last Fragment)').value).toBe(1);
    expect(childNamed(instFlags, 'MG (Multicast)').value).toBe(1);
    expect(childNamed(instFlags, 'Reserved').value).toBe(0x1234);

    const loss = childNamed(inst, 'IP FPM Sub-TLV: Loss TLV');
    const lossFlags = childNamed(loss, 'Loss Flags (T / I / F / R / S / Resv)');
    expect(lossFlags.value).toBe(0xf8000123);
    expect(childNamed(lossFlags, 'T (TLP Type)').value).toBe(1);
    expect(childNamed(lossFlags, 'I (Observation Point)').value).toBe(1);
    expect(childNamed(lossFlags, 'F (Direction)').value).toBe(1);
    expect(childNamed(lossFlags, 'R (Multicast Source)').value).toBe(1);
    expect(childNamed(lossFlags, 'S (Source Switch)').value).toBe(1);
    expect(childNamed(lossFlags, 'Reserved').value).toBe(0x123);
    expect(childNamed(loss, 'Pkts (Packet Count)').value).toBe('72623859790382856');
    expect(childNamed(loss, 'Bytes (Byte Count)').value).toBe('1234605616436508552');

    const delay = childNamed(inst, 'IP FPM Sub-TLV: Delay TLV');
    const delayFlags = childNamed(delay, 'Delay Flags (T / I / F / W / R / S / Resv)');
    expect(delayFlags.value).toBe(0xfc000015);
    expect(childNamed(delayFlags, 'T (TLP Type)').value).toBe(1);
    expect(childNamed(delayFlags, 'I (Node Marker)').value).toBe(1);
    expect(childNamed(delayFlags, 'F (Direction)').value).toBe(1);
    expect(childNamed(delayFlags, 'W (One-way / Two-way)').value).toBe(1);
    expect(childNamed(delayFlags, 'R (Multicast Source)').value).toBe(1);
    expect(childNamed(delayFlags, 'S (Source Switch)').value).toBe(1);
    expect(childNamed(delayFlags, 'Reserved').value).toBe(0x15);
    expect(childNamed(delay, 'Tlp ID').value).toBe(0xcafebabe);
    expect(childNamed(delay, 'Pkt Length').value).toBe(1500);

    const error = childNamed(inst, 'IP FPM Sub-TLV: Error TLV');
    const errorFlags = childNamed(error, 'Error Flags (F / ErrNo / Resv)');
    expect(errorFlags.value).toBe(0xaaabcdef);
    expect(childNamed(errorFlags, 'F (Direction)').value).toBe(1);
    expect(childNamed(errorFlags, 'ErrNo (Error Code)').value).toBe(0x2a);
    expect(childNamed(errorFlags, 'Reserved').value).toBe(0xabcdef);
    expect(errorFlags.displayValue).toBe('F: 1 (backward), ErrNo: 42, Resv: 0xabcdef');
    // No Auth TLV in this PDU.
    expect(allFields(layer.fields).some((f) => f.name === 'IP FPM TLV: Auth TLV')).toBe(false);
  });
});

describe('Detector: raw IFIT and raw chunked NETCONF heuristics', () => {
  it('auto-detects raw MPLS IFIT (documented FIH/FIEH/Len layout) and raw direct IFIT', () => {
    expect(detectInitialProtocol(hexToBytes(IFIT_MPLS_SAMPLE)).initialProtocol).toBe('ifit');
    expect(detectInitialProtocol(hexToBytes(IFIT_MPLS_LEN1)).initialProtocol).toBe('ifit');
    const direct = detectInitialProtocol(hexToBytes(IFIT_DIRECT_EXT));
    expect(direct.initialProtocol).toBe('ifit');
    expect(direct.reason).toContain('Direct IFIT');
    // Plain MPLS label 12 (S=1, TTL=64) directly followed by IPv4 is MPLS, not IFIT.
    const plainMpls = '0000C1404500001C123440004001A559C0A80101C0A801020800F7FD00010001';
    expect(detectInitialProtocol(hexToBytes(plainMpls)).initialProtocol).toBe('mpls');
    // A direct FIH without the Data Plane Extension is not guessed from 4 loose bytes.
    expect(detectInitialProtocol(hexToBytes(IFIT_DIRECT_NO_EXT)).initialProtocol).not.toBe('ifit');
  });

  it('auto-detects a chunked NETCONF <rpc> and decodes it through the NETCONF parser with exact offsets', () => {
    const rpc = '<rpc message-id="7" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><get-config><source><running/></source></get-config></rpc>';
    const bytes = chunked(rpc);
    expect(detectInitialProtocol(bytes).initialProtocol).toBe('netconf');
    const decoded = decodePacket(bytesToHex(bytes));
    assertBounds(decoded, 'chunked-rpc');
    expect(decoded.error).toBeFalsy();
    expect(decoded.detection.initialProtocol).toBe('netconf');
    expect(decoded.layers.map((l) => l.protocol)).toEqual(['NETCONF']);
    const layer = decoded.layers[0]!;
    expect(layer.offset).toBe(0);
    expect(layer.length).toBe(bytes.length);
    expect(fieldNamed(layer, 'Framing Mode').displayValue).toContain('Chunked Framing (RFC 6242 1.1)');
    expect(fieldNamed(layer, 'Root Element').displayValue).toBe('<rpc>');
    expect(fieldNamed(layer, 'Message ID').value).toBe('7');
    const msgIdAt = rpc.indexOf('message-id="') + 'message-id="'.length;
    const headerLen = 2 + String(rpc.length).length + 1; // LF '#' digits LF
    expect(fieldNamed(layer, 'Message ID').offset).toBe(headerLen + msgIdAt);
    expect(fieldNamed(layer, 'Message ID').length).toBe(1);
    expect(fieldNamed(layer, 'Operation').displayValue).toBe('<get-config>');
  });

  it('auto-detects chunked NETCONF split across many chunks, <hello>, and <?xml ...><rpc-reply>', () => {
    const rpc = '<rpc message-id="8" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><get/></rpc>';
    const pieces = rpc.match(/.{1,7}/g) ?? [];
    expect(pieces.length).toBeGreaterThan(2);
    const multi = chunked(...pieces);
    expect(detectInitialProtocol(multi).initialProtocol).toBe('netconf');
    const multiDecoded = decodePacket(bytesToHex(multi));
    assertBounds(multiDecoded, 'chunked-multi');
    expect(multiDecoded.layers[0]?.protocol).toBe('NETCONF');
    expect(fieldNamed(multiDecoded.layers[0]!, 'Root Element').displayValue).toBe('<rpc>');
    expect(fieldNamed(multiDecoded.layers[0]!, 'Message ID').value).toBe('8');

    const hello = chunked('<hello xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><capabilities><capability>urn:ietf:params:netconf:base:1.1</capability></capabilities></hello>');
    expect(detectInitialProtocol(hello).initialProtocol).toBe('netconf');
    const helloDecoded = decodePacket(bytesToHex(hello));
    assertBounds(helloDecoded, 'chunked-hello');
    expect(helloDecoded.layers[0]?.protocol).toBe('NETCONF');
    expect(fieldNamed(helloDecoded.layers[0]!, 'Root Element').displayValue).toBe('<hello>');
    expect(fieldNamed(helloDecoded.layers[0]!, 'Capabilities').displayValue).toContain('1 capability');

    const reply = chunked('<?xml version="1.0" encoding="UTF-8"?><rpc-reply message-id="9" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><ok/></rpc-reply>');
    expect(detectInitialProtocol(reply).initialProtocol).toBe('netconf');
    const replyDecoded = decodePacket(bytesToHex(reply));
    assertBounds(replyDecoded, 'chunked-reply');
    expect(replyDecoded.layers[0]?.protocol).toBe('NETCONF');
    expect(fieldNamed(replyDecoded.layers[0]!, 'Root Element').displayValue).toBe('<rpc-reply>');
    expect(fieldNamed(replyDecoded.layers[0]!, 'Reply').displayValue).toBe('<ok/>');
  });

  it('detects a truncated chunked NETCONF frame (TCP segment cut mid-chunk) without misreading data', () => {
    const partial = encoder.encode('\n#200\n<rpc message-id="3" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><get/></rpc>');
    expect(detectInitialProtocol(partial).initialProtocol).toBe('netconf');
    const decoded = decodePacket(bytesToHex(partial));
    assertBounds(decoded, 'chunked-partial');
    expect(decoded.layers[0]?.protocol).toBe('NETCONF');
    expect(fieldNamed(decoded.layers[0]!, 'Root Element').displayValue).toBe('<rpc>');
  });

  it('does not misclassify ordinary text or non-NETCONF chunked content, and keeps raw XML detection', () => {
    const prose = encoder.encode('This prose mentions <rpc message-id="1"> and </rpc> but is not a NETCONF frame.');
    expect(detectInitialProtocol(prose).initialProtocol).not.toBe('netconf');
    const proseChunked = encoder.encode('this is prose with a \n#5\nhello\n##\n marker inside, not at the start');
    expect(detectInitialProtocol(proseChunked).initialProtocol).not.toBe('netconf');
    const notXml = chunked('hello world, this is definitely not an xml document');
    expect(detectInitialProtocol(notXml).initialProtocol).not.toBe('netconf');
    const otherXml = chunked('<html><body>hello</body></html>');
    expect(detectInitialProtocol(otherXml).initialProtocol).not.toBe('netconf');
    const badDigits = encoder.encode('\n#abc\n<rpc message-id="1"/>\n##\n');
    expect(detectInitialProtocol(badDigits).initialProtocol).not.toBe('netconf');
    // Existing raw XML detection stays intact.
    expect(detectInitialProtocol(encoder.encode('<rpc message-id="1" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><get/></rpc>')).initialProtocol).toBe('netconf');
    expect(detectInitialProtocol(encoder.encode('<hello xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"></hello>')).initialProtocol).toBe('netconf');
    expect(detectInitialProtocol(encoder.encode('<?xml version="1.0"?><rpc message-id="1" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><get/></rpc>')).initialProtocol).toBe('netconf');
  });
});

describe('IFIT / IP FPM / chunked NETCONF truncation fuzz safety', () => {
  it('never throws or violates field/layer bounds on any truncated prefix', () => {
    const chunkedRpc = bytesToHex(chunked('<rpc message-id="1" xmlns="urn:ietf:params:xml:ns:netconf:base:1.0"><get/></rpc>'));
    const corpus: { name: string; hex: string; start?: string }[] = [
      { name: 'ifit-mpls-sample', hex: IFIT_MPLS_SAMPLE },
      { name: 'ifit-mpls-len1', hex: IFIT_MPLS_LEN1 },
      { name: 'ifit-direct-noext', hex: IFIT_DIRECT_NO_EXT, start: 'ifit' },
      { name: 'ifit-direct-ext', hex: IFIT_DIRECT_EXT },
      { name: 'srh-tlv130', hex: SRH_TLV130, start: 'srv6' },
      { name: 'ipv6-srh-tlv130', hex: IPV6_SRH_TLV130, start: 'ipv6' },
      { name: 'ipv6-doh-0x12', hex: IPV6_DOH_0X12, start: 'ipv6' },
      { name: 'ipfpm-pdu', hex: IPFPM_PDU },
      { name: 'ipfpm-eth', hex: IPFPM_ETH },
      { name: 'chunked-netconf', hex: chunkedRpc, start: 'netconf' },
    ];
    for (const item of corpus) {
      const bytes = hexToBytes(item.hex);
      for (let len = 1; len < bytes.length; len++) {
        const res = decodePacket(item.hex.slice(0, len * 2), item.start ? { startProtocol: item.start } : undefined);
        assertBounds(res, `${item.name}[0..${len}]`);
      }
    }
  });
});
