// Dedicated Phase 2 (link layer part 1) audit fix verification tests.
// Covers STP/MSTP, PPPoE, LLC/SNAP/Novell, ERPS, ATM, PPP, RPR, HDLC, RRPP and Ethernet.
import { describe, expect, it } from 'vitest';
import { bytesToHex, decodePacket } from '../engine';
import type { DecodedPacket, ParsedField } from '../engine';
import { SAMPLE_PACKETS } from '../data/samples';
import '../parsers';
import { ETHER_TYPE_NAMES } from '../parsers/link/ethernet';
import { PPPOE_TAG_NAMES } from '../parsers/link/pppoe';
import { PPP_PROTO_NAMES } from '../parsers/link/ppp';
import { HDLC_PROTO_NAMES } from '../parsers/link/hdlc';
import { RPR_CONTROL_TYPES } from '../parsers/link/rpr';
import { RRPP_MIN_HEADER_LENGTH } from '../parsers/link/rrpp';

const IPV4_ICMP = '4500001c123400004001e559c0a80101c0a801020800f7fd00010001';
const INNER_ETH = '001122334455' + 'aabbccddeeff' + '0800' + IPV4_ICMP;

function h8(v: number): string { return v.toString(16).padStart(2, '0'); }
function h16(v: number): string { return v.toString(16).padStart(4, '0'); }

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

function collectProblems(fields: ParsedField[], rawLen: number, path: string, out: string[]): void {
  for (const f of fields) {
    if (f.offset < 0 || f.length < 0 || f.offset + f.length > rawLen) {
      out.push(path + ' > ' + f.name + ': bounds ' + f.offset + '+' + f.length + ' > ' + rawLen);
    }
    if (f.displayValue !== undefined) {
      if (f.displayValue.includes('undefined')) out.push(path + ' > ' + f.name + ': display undefined');
      if (f.displayValue.includes('NaN')) out.push(path + ' > ' + f.name + ': display NaN');
      if (f.displayValue.includes('0x0x')) out.push(path + ' > ' + f.name + ': display 0x0x');
    }
    if (f.children) collectProblems(f.children, rawLen, path + ' > ' + f.name, out);
  }
}

function collectBoundsProblems(decoded: DecodedPacket, label: string, strictPayloadToLayer = true): string[] {
  const out: string[] = [];
  const rawLen = decoded.rawBytes.length;
  for (let i = 0; i < decoded.layers.length; i++) {
    const layer = decoded.layers[i]!;
    if (layer.offset < 0 || layer.length < 0 || layer.offset + layer.length > rawLen) {
      out.push(label + ' layer#' + i + ' ' + layer.protocol + ': bounds ' + layer.offset + '+' + layer.length + ' > ' + rawLen);
    }
    if (layer.payload) {
      const po = layer.payloadOffset;
      if (po === undefined || po < 0 || po < layer.offset || po + layer.payload.length > rawLen) {
        out.push(label + ' layer#' + i + ' ' + layer.protocol + ': payload bounds ' + String(po) + '+' + layer.payload.length + ' > ' + rawLen);
      } else if (strictPayloadToLayer && po + layer.payload.length > layer.offset + layer.length) {
        out.push(label + ' layer#' + i + ' ' + layer.protocol + ': payload end beyond layer end');
      }
    }
    collectProblems(layer.fields, rawLen, label + ' layer#' + i + ' ' + layer.protocol, out);
  }
  return out;
}

function buildMstp(v3Len: number, mstiCount: number): string {
  const b: number[] = [0x00, 0x00, 0x03, 0x02, 0x2c];
  b.push(0x80, 0x0a, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05);
  b.push(0x00, 0x00, 0x00, 0x04);
  b.push(0x80, 0x00, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff);
  b.push(0x80, 0x05);
  b.push(0x00, 0x01, 0x00, 0x14, 0x00, 0x02, 0x00, 0x0f);
  b.push(0x00);
  b.push((v3Len >> 8) & 0xff, v3Len & 0xff);
  b.push(0x00);
  for (let i = 0; i < 32; i++) b.push(0x41 + (i % 26));
  b.push(0x00, 0x00);
  for (let i = 0; i < 16; i++) b.push(i);
  b.push(0x00, 0x00, 0x00, 0x00);
  b.push(0x80, 0x00, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55);
  b.push(0x14);
  for (let m = 0; m < mstiCount; m++) {
    b.push(0x3c, 0x80, (m + 1) & 0xff, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x00, 0x00, 0x00, 0x09, 0x80, 0x40, 0x0a);
  }
  return bytesToHex(new Uint8Array(b));
}

function build8023Frame(dst: string, src: string, bodyHex: string, trailingHex = ''): string {
  return dst + src + h16(bodyHex.length / 2) + bodyHex + trailingHex;
}

function buildAal5(sduHex: string): string {
  const sduLen = sduHex.length / 2;
  const totalBeforeTrailer = sduLen + 8;
  const total = Math.ceil(totalBeforeTrailer / 48) * 48;
  const padLen = total - totalBeforeTrailer;
  const trailer = '0000' + h16(sduLen) + 'deadbeef';
  return sduHex + '00'.repeat(padLen) + trailer;
}

function uniCell(vpi: number, vci: number, pti: number, clp: number, payloadHex = ''): string {
  const bytes = [
    (vpi >> 4) & 0x0f,
    ((vpi & 0x0f) << 4) | ((vci >> 12) & 0x0f),
    (vci >> 4) & 0xff,
    ((vci & 0x0f) << 4) | ((pti & 0x07) << 1) | (clp & 1),
    0x00,
  ];
  return bytesToHex(new Uint8Array(bytes)) + payloadHex;
}

function buildRaps(version: number, reqByte: number, tlvHex = '', firstTlvOffset = 32, padBeforeTlv = ''): string {
  const b0 = (1 << 5) | (version & 0x1f);
  const common = h8(b0) + '28' + '00' + h8(firstTlvOffset);
  const fixed = h8(reqByte) + '80' + '001122334455' + '00'.repeat(24);
  return common + fixed + padBeforeTlv + tlvHex + '00';
}

function buildPppoeDiscovery(code: number, tagsHex: string, declaredLen?: number, trailingHex = ''): string {
  const payloadLen = declaredLen === undefined ? tagsHex.length / 2 : declaredLen;
  return '11' + h8(code) + '0000' + h16(payloadLen) + tagsHex + trailingHex;
}

describe('STP/MSTP S2 fixes', () => {
  it('parses Version 3 Length = 0 with the 64-byte fixed MST config and MSTI records', () => {
    const d = decodePacket(buildMstp(0, 1), { startProtocol: 'stp' });
    expect(collectBoundsProblems(d, 'mstp-v3len0')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.protocol).toBe('MSTP');
    expect(layer.truncated).toBeFalsy();
    expect(findField(layer.fields, (f) => f.name === 'Version 3 Length')?.value).toBe(0);
    expect(findField(layer.fields, (f) => f.name === 'MST Format Selector')).toBeDefined();
    expect(findField(layer.fields, (f) => f.name === 'MST Configuration Digest (MD5)')?.length).toBe(16);
    expect(findField(layer.fields, (f) => f.name === 'CIST Remaining Hops')?.value).toBe(0x14);
    const msti = findField(layer.fields, (f) => f.name.startsWith('MSTI Record 1'))!;
    expect(msti).toBeDefined();
    expect(msti.displayValue).toContain('32768 / 1 / 00:11:22:33:44:55');
    expect(findField(layer.fields, (f) => f.name === 'Root Identifier')?.displayValue).toBe('32768 / 10 / 00:01:02:03:04:05');
    expect(findField(layer.fields, (f) => f.name === 'CIST Bridge Identifier')?.displayValue).toBe('32768 / 0 / 00:11:22:33:44:55');
    expect(layer.summary).toContain('Root: 32768 / 10 / 00:01:02:03:04:05');
  });

  it('parses explicit Version 3 Length 64 / 80 and marks short fixed MST configs truncated', () => {
    const full64 = decodePacket(buildMstp(64, 0), { startProtocol: 'stp' });
    expect(collectBoundsProblems(full64, 'mstp-v3len64')).toEqual([]);
    expect(full64.layers[0]!.truncated).toBeFalsy();
    expect(findField(full64.layers[0]!.fields, (f) => f.name === 'CIST Bridge Identifier')).toBeDefined();

    const full80 = decodePacket(buildMstp(80, 1), { startProtocol: 'stp' });
    expect(collectBoundsProblems(full80, 'mstp-v3len80')).toEqual([]);
    expect(full80.layers[0]!.truncated).toBeFalsy();
    expect(findField(full80.layers[0]!.fields, (f) => f.name.startsWith('MSTI Record 1'))).toBeDefined();

    const short0 = buildMstp(0, 1).slice(0, (38 + 40) * 2);
    const d0 = decodePacket(short0, { startProtocol: 'stp' });
    expect(collectBoundsProblems(d0, 'mstp-short-v3len0')).toEqual([]);
    expect(d0.layers[0]!.protocol).toBe('MSTP');
    expect(d0.layers[0]!.truncated).toBe(true);
    expect((d0.layers[0]!.warnings ?? []).join(' ')).toContain('truncated');

    const short64 = buildMstp(64, 0).slice(0, (38 + 32) * 2);
    const d64 = decodePacket(short64, { startProtocol: 'stp' });
    expect(collectBoundsProblems(d64, 'mstp-short-v3len64')).toEqual([]);
    expect(d64.layers[0]!.truncated).toBe(true);
  });
});

describe('PPPoE S2 fixes', () => {
  it('fixes Relay-Session-Id, removes 0x0106 and adds RFC 4638 PPP-Max-Payload', () => {
    expect(PPPOE_TAG_NAMES[0x0110]).toBe('Relay-Session-Id');
    expect(PPPOE_TAG_NAMES[0x0106]).toBeUndefined();
    expect(PPPOE_TAG_NAMES[0x0120]).toContain('PPP-Max-Payload');
  });

  it('keeps Discovery tags inside Payload Length and never points payloadOffset back at the tag start', () => {
    const relayTag = '0110' + '0004' + '01020304';
    const maxTag = '0120' + '0002' + '05dc';
    const svcTag = '0101' + '0003' + '697370';
    const tags = relayTag + maxTag + svcTag;
    const d = decodePacket(buildPppoeDiscovery(0x09, tags, 21, 'deadbeef'), { startProtocol: 'pppoe' });
    expect(collectBoundsProblems(d, 'pppoe-discovery')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.protocol).toBe('PPPoE Discovery');
    expect(layer.payload).toBeNull();
    expect(layer.nextProtocol).toBeNull();
    expect(layer.headerLength).toBe(6);
    expect(layer.length).toBe(27);
    expect(layer.payloadOffset).toBe(layer.offset + 27);
    expect(layer.length).toBeLessThanOrEqual(d.rawBytes.length);
    const relay = findField(layer.fields, (f) => f.name === 'Tag: Relay-Session-Id')!;
    expect(relay).toBeDefined();
    expect(relay.displayValue).toBe('01020304');
    const max = findField(layer.fields, (f) => f.name.includes('PPP-Max-Payload'))!;
    expect(max.displayValue).toBe('1500 bytes');
    expect(findField(layer.fields, (f) => f.name.includes('0x0106'))).toBeUndefined();
  });

  it('clamps an overlong declared Discovery payload length to the available bytes', () => {
    const tags = '0101' + '0003' + '697370';
    const d = decodePacket(buildPppoeDiscovery(0x09, tags, 40), { startProtocol: 'pppoe' });
    expect(collectBoundsProblems(d, 'pppoe-discovery-overlong')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.payload).toBeNull();
    expect(layer.length).toBe(13);
    expect(layer.payloadOffset).toBe(layer.offset + 13);
  });
});

describe('LLC/SNAP S2 fixes', () => {
  it('dispatches 00:80:C2 PID 0001/0007 to Ethernet and keeps 0002 (802.4) out of Ethernet', () => {
    const body7 = 'aaaa03' + '0080c2' + '0007' + '0000' + INNER_ETH;
    const d7 = decodePacket(build8023Frame('001122334455', 'aabbccddeeff', body7));
    expect(collectBoundsProblems(d7, 'llc-pid7')).toEqual([]);
    expect(d7.layers.map((l) => l.protocol)).toEqual(['IEEE 802.3', 'IEEE 802.3 SNAP', 'Ethernet II', 'IPv4', 'ICMP']);
    const llc7 = d7.layers[1]!;
    expect(llc7.docKey).toBe('cd_feature_eth_snap');
    expect(llc7.nextProtocol).toBe('ethernet');
    expect(llc7.payloadOffset).toBe(24);
    expect(llc7.payload?.length).toBe(42);
    expect(d7.layers[0]!.docKey).toBe('cd_feature_eth_format');

    const body1 = 'aaaa03' + '0080c2' + '0001' + '0000' + INNER_ETH + 'deadbeef';
    const d1 = decodePacket(build8023Frame('001122334455', 'aabbccddeeff', body1));
    expect(collectBoundsProblems(d1, 'llc-pid1')).toEqual([]);
    expect(d1.layers.map((l) => l.protocol)).toEqual(['IEEE 802.3', 'IEEE 802.3 SNAP', 'Ethernet II', 'IPv4', 'ICMP']);
    const llc1 = d1.layers[1]!;
    expect(llc1.nextProtocol).toBe('ethernet');
    expect(llc1.payloadOffset).toBe(24);
    expect(llc1.payload?.length).toBe(42);
    const fcs = findField(llc1.fields, (f) => f.name.startsWith('LAN FCS'))!;
    expect(fcs).toBeDefined();
    expect(fcs.offset).toBe(66);
    expect(fcs.length).toBe(4);
    expect(fcs.displayValue).toBe('DEADBEEF');
    expect(llc1.length).toBe(56);

    const body2 = 'aaaa03' + '0080c2' + '0002' + 'aa'.repeat(20);
    const d2 = decodePacket(build8023Frame('001122334455', 'aabbccddeeff', body2));
    expect(collectBoundsProblems(d2, 'llc-pid2')).toEqual([]);
    const llc2 = d2.layers[1]!;
    expect(llc2.nextProtocol).toBeNull();
    expect(llc2.payload?.length).toBe(20);
    expect(d2.layers.some((l) => l.protocol === 'Ethernet II')).toBe(false);
  });

  it('uses MSB-0 bit offsets for DSAP/SSAP 7-bit SAP and 1-bit IG/CR fields', () => {
    const body = 'aaaa03' + '0080c2' + '0007' + '0000' + INNER_ETH;
    const d = decodePacket(build8023Frame('001122334455', 'aabbccddeeff', body));
    const llc = d.layers[1]!;
    const dsapVal = findField(llc.fields, (f) => f.name === 'DSAP Value')!;
    const ig = findField(llc.fields, (f) => f.name === 'IG Bit (Individual/Group SAP)')!;
    const ssapVal = findField(llc.fields, (f) => f.name === 'SSAP Value')!;
    const cr = findField(llc.fields, (f) => f.name === 'CR Bit (Command/Response)')!;
    expect([dsapVal.bitOffset, dsapVal.bitLength]).toEqual([0, 7]);
    expect([ig.bitOffset, ig.bitLength]).toEqual([7, 1]);
    expect([ssapVal.bitOffset, ssapVal.bitLength]).toEqual([0, 7]);
    expect([cr.bitOffset, cr.bitLength]).toEqual([7, 1]);
  });

  it('emits an explicit 2-byte 0xFFFF marker field for Novell NetWare 802.3 Raw', () => {
    const body = 'ffff' + '00'.repeat(30);
    const d = decodePacket(build8023Frame('ffffffffffff', '001122334455', body));
    expect(collectBoundsProblems(d, 'novell-raw')).toEqual([]);
    const raw = d.layers.find((l) => l.docKey === 'cd_feature_eth_netware')!;
    expect(raw).toBeDefined();
    expect(raw.headerLength).toBe(2);
    expect(raw.payload?.length).toBe(30);
    expect(raw.payloadOffset).toBe(raw.offset + 2);
    const marker = findField(raw.fields, (f) => f.name.includes('NetWare Raw Marker'))!;
    expect(marker).toBeDefined();
    expect(marker.value).toBe(0xffff);
    expect(marker.offset).toBe(raw.offset);
    expect(marker.length).toBe(2);
  });
});

describe('ERPS S2 fixes', () => {
  it('maps version 0 to G.8032 v1 (Reserved1) and version 1 to G.8032 v2 (Sub-code)', () => {
    const d1 = decodePacket(buildRaps(0, 0xb0), { startProtocol: 'erps' });
    expect(collectBoundsProblems(d1, 'erps-v1')).toEqual([]);
    const l1 = d1.layers[0]!;
    expect(findField(l1.fields, (f) => f.name === 'MD Level & Version')?.displayValue).toContain('G.8032 v1');
    expect(findField(l1.fields, (f) => f.name === 'Request / State & Reserved1')).toBeDefined();
    expect(findField(l1.fields, (f) => f.name === 'Reserved1')).toBeDefined();
    expect(findField(l1.fields, (f) => f.name === 'Sub-code')).toBeUndefined();

    const d2 = decodePacket(buildRaps(1, 0xe0), { startProtocol: 'erps' });
    expect(collectBoundsProblems(d2, 'erps-v2')).toEqual([]);
    const l2 = d2.layers[0]!;
    expect(findField(l2.fields, (f) => f.name === 'MD Level & Version')?.displayValue).toContain('G.8032 v2');
    const req = findField(l2.fields, (f) => f.name === 'Request / State & Sub-code')!;
    expect(req).toBeDefined();
    expect(req.displayValue).toContain('FDB flush request');
    const sub = findField(req.children ?? [], (f) => f.name === 'Sub-code')!;
    expect(sub.value).toBe(0);

    const d3 = decodePacket(buildRaps(2, 0xb0), { startProtocol: 'erps' });
    expect(collectBoundsProblems(d3, 'erps-v3-byte')).toEqual([]);
    expect(findField(d3.layers[0]!.fields, (f) => f.name === 'MD Level & Version')?.displayValue).not.toContain('G.8032 v2');
  });

  it('parses optional TLVs between the fixed 32B R-APS info and the 0x00 End TLV', () => {
    const d = decodePacket(buildRaps(1, 0xb0, '01000411223344'), { startProtocol: 'erps' });
    expect(collectBoundsProblems(d, 'erps-tlv')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.truncated).toBeFalsy();
    const tlv = findField(layer.fields, (f) => f.name === 'TLV 0x01')!;
    expect(tlv).toBeDefined();
    expect(tlv.value).toBe(1);
    expect(tlv.length).toBe(7);
    expect(findField(tlv.children ?? [], (f) => f.name === 'TLV Length')?.value).toBe(4);
    expect(findField(tlv.children ?? [], (f) => f.name === 'TLV Value')?.value).toBeInstanceOf(Uint8Array);
    const end = findField(layer.fields, (f) => f.name === 'End TLV')!;
    expect(end).toBeDefined();
    expect(end.value).toBe(0);
    expect(end.length).toBe(1);
  });

  it('honours a larger First TLV Offset with explicit padding before the TLV chain', () => {
    const d = decodePacket(buildRaps(1, 0xb0, '010002abcd', 36, 'deadbeef'), { startProtocol: 'erps' });
    expect(collectBoundsProblems(d, 'erps-padded-tlv')).toEqual([]);
    const layer = d.layers[0]!;
    const pad = findField(layer.fields, (f) => f.name === 'Reserved (TLV Offset Padding)')!;
    expect(pad).toBeDefined();
    expect(pad.offset).toBe(36);
    expect(pad.length).toBe(4);
    expect(findField(layer.fields, (f) => f.name === 'TLV 0x01')?.length).toBe(5);
    expect(findField(layer.fields, (f) => f.name === 'End TLV')?.offset).toBe(45);
  });

  it('stops safely on a malformed TLV length and on a missing End TLV', () => {
    const bad = decodePacket(buildRaps(1, 0xb0, '0100ff112233'), { startProtocol: 'erps' });
    expect(collectBoundsProblems(bad, 'erps-malformed-tlv')).toEqual([]);
    expect(bad.layers[0]!.truncated).toBe(true);
    expect((bad.layers[0]!.warnings ?? []).join(' ')).toContain('declares');
    expect(findField(bad.layers[0]!.fields, (f) => f.name.includes('malformed'))).toBeDefined();

    const full = buildRaps(1, 0xb0, '010002abcd');
    const noEnd = decodePacket(full.slice(0, full.length - 2), { startProtocol: 'erps' });
    expect(collectBoundsProblems(noEnd, 'erps-no-end')).toEqual([]);
    expect(noEnd.layers[0]!.truncated).toBe(true);
    expect((noEnd.layers[0]!.warnings ?? []).join(' ')).toContain('End TLV');
  });
});

describe('ATM S2 fixes', () => {
  it('accepts a 5-byte PPPoA frame and decodes the compressed 8-bit protocol width', () => {
    const d = decodePacket('fefe03cf21', { startProtocol: 'atm' });
    expect(collectBoundsProblems(d, 'pppoa-5')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.protocol).toBe('ATM AAL5');
    expect(layer.docKey).toBe('cd_feature_ATM_AAL5_PPP');
    expect(layer.headerLength).toBe(4);
    expect(layer.payloadOffset).toBe(4);
    expect(layer.payload?.length).toBe(1);
    expect(layer.nextProtocol).toBe('ppp');
    const proto = findField(layer.fields, (f) => f.name === 'PPP Protocol')!;
    expect(proto).toBeDefined();
    expect(proto.value).toBe(0x21);
    expect(proto.offset).toBe(4);
    expect(proto.length).toBe(1);
    expect(proto.displayValue).toContain('Compressed');
  });

  it('decodes the 16-bit PPPoA protocol and marks a missing second protocol byte truncated', () => {
    const d = decodePacket('fefe03cf0021', { startProtocol: 'atm' });
    expect(collectBoundsProblems(d, 'pppoa-6')).toEqual([]);
    const proto = findField(d.layers[0]!.fields, (f) => f.name === 'PPP Protocol')!;
    expect(proto.value).toBe(0x0021);
    expect(proto.offset).toBe(4);
    expect(proto.length).toBe(2);
    expect(d.layers[0]!.payloadOffset).toBe(4);
    expect(d.layers[0]!.payload?.length).toBe(2);

    const trunc = decodePacket('fefe03cf00', { startProtocol: 'atm' });
    expect(collectBoundsProblems(trunc, 'pppoa-5-uncompressed-truncated')).toEqual([]);
    const tlayer = trunc.layers[0]!;
    expect(tlayer.protocol).toBe('ATM AAL5');
    expect(tlayer.nextProtocol).toBe('ppp');
    const tproto = findField(tlayer.fields, (f) => f.name === 'PPP Protocol')!;
    expect(tproto.length).toBe(1);
    expect(tproto.isError).toBe(true);
    expect(tproto.tags ?? []).toContain('Truncated');
  });

  it('deterministically consumes the 2-byte 0x0000 bridged PAD and only falls back for non-zero un-padded frames', () => {
    const zeroMacEth = '00000c112233' + 'aabbccddeeff' + '0800' + IPV4_ICMP;
    const padded = decodePacket(buildAal5('aaaa03' + '0080c2' + '0007' + '0000' + zeroMacEth), { startProtocol: 'atm' });
    expect(collectBoundsProblems(padded, 'aal5-bridged-padded-zero-mac')).toEqual([]);
    expect(padded.layers.map((l) => l.protocol)).toEqual(['ATM AAL5', 'Ethernet II', 'IPv4', 'ICMP']);
    const pl = padded.layers[0]!;
    expect(pl.headerLength).toBe(8);
    expect(pl.payloadOffset).toBe(10);
    expect(pl.payload?.length).toBe(42);
    expect(findField(pl.fields, (f) => f.name === 'Pad')?.offset).toBe(8);
    expect(padded.layers[1]!.fields.find((f) => f.name === 'Destination MAC')?.displayValue).toBe('00:00:0C:11:22:33');

    const unPadded = decodePacket(buildAal5('aaaa03' + '0080c2' + '0007' + INNER_ETH), { startProtocol: 'atm' });
    expect(collectBoundsProblems(unPadded, 'aal5-bridged-nonzero-mac-unpadded')).toEqual([]);
    const ul = unPadded.layers[0]!;
    expect(ul.payloadOffset).toBe(8);
    expect(ul.payload?.length).toBe(42);
    expect(findField(ul.fields, (f) => f.name === 'Pad')).toBeUndefined();
    expect(unPadded.layers[1]!.fields.find((f) => f.name === 'Destination MAC')?.displayValue).toBe('00:11:22:33:44:55');

    const zeroMacNoPad = decodePacket(buildAal5('aaaa03' + '0080c2' + '0007' + zeroMacEth), { startProtocol: 'atm' });
    expect(collectBoundsProblems(zeroMacNoPad, 'aal5-bridged-zero-mac-padded-wins')).toEqual([]);
    expect(zeroMacNoPad.layers[0]!.payloadOffset).toBe(10);
  });

  it('sets encapHeaderLen/headerLength to 8 for an unknown SNAP OUI', () => {
    const sdu = 'aaaa03' + '123456' + '0800' + IPV4_ICMP;
    const d = decodePacket(buildAal5(sdu), { startProtocol: 'atm' });
    expect(collectBoundsProblems(d, 'aal5-unknown-oui')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.protocol).toBe('ATM AAL5');
    expect(layer.headerLength).toBe(8);
    expect(layer.payloadOffset).toBe(8);
    expect(layer.payload?.length).toBe(28);
    expect(layer.nextProtocol).toBeNull();
  });

  it('does not advertise a next protocol when the AAL5 payload is empty', () => {
    const d = decodePacket(buildAal5('aaaa03' + '0080c2' + '0007'), { startProtocol: 'atm' });
    expect(collectBoundsProblems(d, 'aal5-empty-payload')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.protocol).toBe('ATM AAL5');
    expect(layer.payload).toBeNull();
    expect(layer.nextProtocol).toBeNull();
  });

  it('marks short single-cell payloads truncated and clears nextProtocol when there is no payload', () => {
    const d5 = decodePacket(uniCell(1, 32, 0, 0), { startProtocol: 'atm' });
    expect(collectBoundsProblems(d5, 'atm-cell-header-only')).toEqual([]);
    const l5 = d5.layers[0]!;
    expect(l5.protocol).toBe('ATM Cell');
    expect(l5.truncated).toBe(true);
    expect((l5.warnings ?? []).join(' ')).toContain('payload truncated');
    expect(l5.nextProtocol).toBeNull();
    expect(l5.payload).toBeNull();
    expect(l5.length).toBe(5);

    const d15 = decodePacket(uniCell(1, 32, 0, 0, '45'.repeat(10)), { startProtocol: 'atm' });
    expect(collectBoundsProblems(d15, 'atm-cell-partial-payload')).toEqual([]);
    const l15 = d15.layers[0]!;
    expect(l15.truncated).toBe(true);
    expect((l15.warnings ?? []).join(' ')).toContain('10/48');
    expect(l15.nextProtocol).toBeNull();

    const full = decodePacket(uniCell(1, 32, 0, 0, '45' + '00'.repeat(47)), { startProtocol: 'atm' });
    expect(collectBoundsProblems(full, 'atm-cell-full-payload')).toEqual([]);
    expect(full.layers[0]!.truncated).toBeFalsy();
    expect(full.layers[0]!.nextProtocol).toBeNull();
  });
});

describe('PPP S2 fixes', () => {
  it('strips the FF 03 prefix with a 3-byte frame (1-byte compressed protocol)', () => {
    const d = decodePacket('ff0321', { startProtocol: 'ppp' });
    expect(collectBoundsProblems(d, 'ppp-3byte-compressed')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.protocol).toBe('PPP');
    expect(layer.headerLength).toBe(3);
    expect(findField(layer.fields, (f) => f.name === 'Address')?.value).toBe(0xff);
    expect(findField(layer.fields, (f) => f.name === 'Control')?.value).toBe(0x03);
    expect(findField(layer.fields, (f) => f.name === 'PPP Protocol')?.value).toBe(0x0021);
    expect(layer.nextProtocol).toEqual({ ns: 'ppp', value: 0x0021 });

    const full = decodePacket('ff0321' + IPV4_ICMP, { startProtocol: 'ppp' });
    expect(collectBoundsProblems(full, 'ppp-3byte-prefix-ipv4')).toEqual([]);
    expect(full.layers.map((l) => l.protocol)).toEqual(['PPP', 'IPv4', 'ICMP']);
  });

  it('adds Van Jacobson compressed/uncompressed protocol names', () => {
    expect(PPP_PROTO_NAMES[0x002d]).toContain('Van Jacobson Compressed');
    expect(PPP_PROTO_NAMES[0x002f]).toContain('Van Jacobson Uncompressed');
  });

  it('bounds PAP by Length, fixes the message offset and does not swallow trailing bytes', () => {
    const req = decodePacket('c0230101000a026162027879dead', { startProtocol: 'ppp' });
    expect(collectBoundsProblems(req, 'ppp-pap-request')).toEqual([]);
    const rl = req.layers[0]!;
    expect(rl.headerLength).toBe(12);
    const user = findField(rl.fields, (f) => f.name === 'Peer-ID (User-Name)')!;
    const pass = findField(rl.fields, (f) => f.name === 'Password')!;
    expect(user).toBeDefined();
    expect(user.value).toBe('ab');
    expect(user.offset).toBe(7);
    expect(pass).toBeDefined();
    expect(pass.value).toBe('xy');
    expect(pass.offset).toBe(10);

    const ack = decodePacket('c02302010007004f4bff', { startProtocol: 'ppp' });
    expect(collectBoundsProblems(ack, 'ppp-pap-ack')).toEqual([]);
    const al = ack.layers[0]!;
    expect(al.headerLength).toBe(9);
    const msg = findField(al.fields, (f) => f.name === 'Message')!;
    expect(msg).toBeDefined();
    expect(msg.value).toBe('OK');
    expect(msg.offset).toBe(7);
    expect(msg.length).toBe(2);
    expect(msg.displayValue).toBe('"OK"');
  });

  it('bounds CHAP by Length, fixes Success message offset and keeps trailing bytes out', () => {
    const success = decodePacket('c2230301000948656c6c6fff', { startProtocol: 'ppp' });
    expect(collectBoundsProblems(success, 'ppp-chap-success')).toEqual([]);
    const sl = success.layers[0]!;
    expect(sl.headerLength).toBe(11);
    const msg = findField(sl.fields, (f) => f.name === 'Message')!;
    expect(msg).toBeDefined();
    expect(msg.value).toBe('Hello');
    expect(msg.offset).toBe(6);
    expect(msg.length).toBe(5);

    const challenge = decodePacket('c2230101000c0401020304616263ff', { startProtocol: 'ppp' });
    expect(collectBoundsProblems(challenge, 'ppp-chap-challenge')).toEqual([]);
    const cl = challenge.layers[0]!;
    expect(cl.headerLength).toBe(14);
    const name = findField(cl.fields, (f) => f.name === 'Name')!;
    expect(name).toBeDefined();
    expect(name.value).toBe('abc');
    expect(name.offset).toBe(11);
    const value = findField(cl.fields, (f) => f.name === 'Value (Challenge/Response)')!;
    expect(value).toBeDefined();
    expect(value.length).toBe(4);
  });
});

describe('RPR S2 fixes', () => {
  it('provides the 0x01..0x0C control type name table and displays it', () => {
    expect(RPR_CONTROL_TYPES[0x01]).toContain('ATD');
    expect(RPR_CONTROL_TYPES[0x02]).toContain('TP');
    expect(RPR_CONTROL_TYPES[0x04]).toContain('LRTT');
    expect(RPR_CONTROL_TYPES[0x06]).toContain('FDD');
    expect(RPR_CONTROL_TYPES[0x0c]).toContain('PIRC');
    const ctrl = '2010' + '001122334455' + 'aabbccddeeff' + '20' + '00' + '0000' + '0c' + '00' + 'aabbccdd';
    const d = decodePacket(ctrl, { startProtocol: 'rpr' });
    expect(collectBoundsProblems(d, 'rpr-control-pirc')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.headerLength).toBe(20);
    expect(layer.truncated).toBeFalsy();
    const type = findField(layer.fields, (f) => f.name === 'Control Type')!;
    expect(type.value).toBe(0x0c);
    expect(type.displayValue).toContain('PIRC');
  });

  it('routes Data frames with Protocol Type <= 1500 to 802.3/LLC and > 1500 to EtherType', () => {
    const llcPayload = 'aaaa03' + '000000' + '0800' + IPV4_ICMP;
    const dataLen = '2030' + '001122334455' + '66778899aabb' + '20' + '00' + '0000' + h16(llcPayload.length / 2) + llcPayload;
    const dLen = decodePacket(dataLen, { startProtocol: 'rpr' });
    expect(collectBoundsProblems(dLen, 'rpr-data-8023-length')).toEqual([]);
    expect(dLen.layers.map((l) => l.protocol)).toEqual(['RPR (IEEE 802.17)', 'IEEE 802.3 SNAP', 'IPv4', 'ICMP']);
    const rl = dLen.layers[0]!;
    expect(rl.nextProtocol).toBe('llc');
    expect(findField(rl.fields, (f) => f.name === 'Protocol Type')?.displayValue).toContain('Length: 36');
    expect(dLen.layers[1]!.offset).toBe(20);
    expect(dLen.layers[1]!.payloadOffset).toBe(28);

    const dataEth = '2030' + '001122334455' + '66778899aabb' + '20' + '00' + '0000' + '0800' + IPV4_ICMP;
    const dEth = decodePacket(dataEth, { startProtocol: 'rpr' });
    expect(collectBoundsProblems(dEth, 'rpr-data-ethertype')).toEqual([]);
    expect(dEth.layers.map((l) => l.protocol)).toEqual(['RPR (IEEE 802.17)', 'IPv4', 'ICMP']);
    expect(dEth.layers[0]!.nextProtocol).toEqual({ ns: 'ethertype', value: 0x0800 });
  });

  it('requires 18 bytes for Data/Control headers and marks missing descriptor bytes truncated', () => {
    const base = '2030' + '001122334455' + '66778899aabb' + '20' + '00' + '0000';
    const d16 = decodePacket(base, { startProtocol: 'rpr' });
    expect(collectBoundsProblems(d16, 'rpr-data-16-descriptor')).toEqual([]);
    expect(d16.layers[0]!.truncated).toBe(true);
    expect((d16.layers[0]!.warnings ?? []).join(' ')).toContain('descriptor truncated');
    expect(d16.layers[0]!.nextProtocol).toBeNull();

    const d17 = decodePacket(base + '08', { startProtocol: 'rpr' });
    expect(collectBoundsProblems(d17, 'rpr-data-17-descriptor')).toEqual([]);
    expect(d17.layers[0]!.truncated).toBe(true);
    expect(findField(d17.layers[0]!.fields, (f) => f.name === 'Protocol Type (truncated)')).toBeDefined();

    const d18 = decodePacket(base + '0800', { startProtocol: 'rpr' });
    expect(collectBoundsProblems(d18, 'rpr-data-18-descriptor')).toEqual([]);
    expect(d18.layers[0]!.truncated).toBeFalsy();
    expect(findField(d18.layers[0]!.fields, (f) => f.name === 'Protocol Type')?.value).toBe(0x0800);

    const ctrl = '2010' + '001122334455' + 'aabbccddeeff' + '20' + '00' + '0000';
    const dc = decodePacket(ctrl, { startProtocol: 'rpr' });
    expect(collectBoundsProblems(dc, 'rpr-control-16-descriptor')).toEqual([]);
    expect(dc.layers[0]!.truncated).toBe(true);
    expect((dc.layers[0]!.warnings ?? []).join(' ')).toContain('descriptor truncated');
  });
});

describe('HDLC S2 fixes', () => {
  it('adds IS-IS (0xFEFE) and LLDP (0x88CC) names and dispatch', () => {
    expect(HDLC_PROTO_NAMES[0xfefe]).toContain('IS-IS');
    expect(HDLC_PROTO_NAMES[0x88cc]).toContain('LLDP');
    const isis = decodePacket('0f00fefe', { startProtocol: 'hdlc' });
    expect(collectBoundsProblems(isis, 'hdlc-isis')).toEqual([]);
    expect(isis.layers[0]!.nextProtocol).toBe('isis');
    expect(findField(isis.layers[0]!.fields, (f) => f.name === 'Protocol')?.displayValue).toContain('IS-IS');

    const lldp = decodePacket('0f0088cc', { startProtocol: 'hdlc' });
    expect(collectBoundsProblems(lldp, 'hdlc-lldp')).toEqual([]);
    expect(lldp.layers[0]!.nextProtocol).toBe('lldp');
    expect(findField(lldp.layers[0]!.fields, (f) => f.name === 'Protocol')?.displayValue).toContain('LLDP');
  });
});

describe('RRPP S2 fixes', () => {
  const fullFrame = '0040' + '01' + '05' + '0001' + '0001' + '0000' + '001122334455' + '0001' + '0003' + '00' + '00' + '0000' + '0000';

  it('keeps a complete 26-byte RRPP header untruncated', () => {
    expect(RRPP_MIN_HEADER_LENGTH).toBe(26);
    const d = decodePacket(fullFrame, { startProtocol: 'rrpp' });
    expect(collectBoundsProblems(d, 'rrpp-full')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.protocol).toBe('RRPP');
    expect(layer.truncated).toBeFalsy();
    expect(layer.warnings).toBeUndefined();
    expect(layer.length).toBe(26);
    expect(findField(layer.fields, (f) => f.name === 'Level')?.value).toBe(0);
  });

  it('marks missing required RRPP fields truncated with warnings', () => {
    const d10 = decodePacket(fullFrame.slice(0, 20), { startProtocol: 'rrpp' });
    expect(collectBoundsProblems(d10, 'rrpp-10-bytes')).toEqual([]);
    expect(d10.layers[0]!.protocol).toBe('RRPP');
    expect(d10.layers[0]!.truncated).toBe(true);
    expect((d10.layers[0]!.warnings ?? []).join(' ')).toContain('truncated');

    const d25 = decodePacket(fullFrame.slice(0, 50), { startProtocol: 'rrpp' });
    expect(collectBoundsProblems(d25, 'rrpp-25-bytes')).toEqual([]);
    expect(d25.layers[0]!.truncated).toBe(true);
    expect(d25.layers[0]!.length).toBe(25);
  });
});

describe('Ethernet S2 fixes', () => {
  it('completes the documented EtherType name table entries', () => {
    const expected: Record<number, string> = {
      0x0801: 'X.75', 0x0805: 'X.25', 0x0808: 'Frame Relay ARP', 0x6558: 'Transparent Ethernet Bridging',
      0x6559: 'Raw Frame Relay', 0x8138: 'Novell', 0x814c: 'SNMP over Ethernet', 0x876b: 'TCP/IP Compression',
      0x876c: 'IP Autonomous Systems', 0x876d: 'Secure Data', 0x880b: 'PPP', 0x880c: 'GSMP',
      0x88b7: 'OUI Extended EtherType', 0x88c7: 'Pre-Authentication',
    };
    for (const [code, needle] of Object.entries(expected)) {
      expect(ETHER_TYPE_NAMES[Number(code)], 'EtherType ' + code).toContain(needle);
    }
  });

  it('uses cd_feature_eth_format for a no-VLAN 802.3 length frame', () => {
    const body = '424203' + '00'.repeat(35);
    const d = decodePacket(build8023Frame('0180c2000000', '001122334455', body));
    expect(collectBoundsProblems(d, 'eth-8023-no-vlan')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.protocol).toBe('IEEE 802.3');
    expect(layer.docKey).toBe('cd_feature_eth_format');
    expect(d.layers[1]!.protocol).toBe('IEEE 802.3 LLC');
  });

  it('distinguishes 802.1ad (0x88A8) from legacy QinQ (0x9100/0x9200) labels', () => {
    const macs = '001122334455' + '66778899aabb';
    const adFrame = macs + '88a8' + '000a' + '8100' + '0014' + '0800' + IPV4_ICMP;
    const dAd = decodePacket(adFrame);
    expect(collectBoundsProblems(dAd, 'eth-qinq-88a8')).toEqual([]);
    expect(dAd.layers[0]!.docKey).toBe('cd_feature_eth_qinq');
    expect(dAd.layers[0]!.fields.some((f) => f.name === '802.1ad Service VLAN Tag (S-Tag)')).toBe(true);
    expect(dAd.layers[0]!.fields.some((f) => f.name === '802.1Q VLAN Tag')).toBe(true);
    const adTpid = findField(dAd.layers[0]!.fields, (f) => f.name === 'TPID (Tag Protocol Identifier)')!;
    expect(adTpid.displayValue).toContain('802.1ad');

    for (const tpid of ['9100', '9200']) {
      const qFrame = macs + tpid + '000a' + '8100' + '0014' + '0800' + IPV4_ICMP;
      const dQ = decodePacket(qFrame);
      expect(collectBoundsProblems(dQ, 'eth-qinq-' + tpid)).toEqual([]);
      expect(dQ.layers[0]!.fields.some((f) => f.name === 'QinQ VLAN Tag (0x' + tpid + ')')).toBe(true);
      expect(dQ.layers[0]!.fields.some((f) => f.name === '802.1Q VLAN Tag')).toBe(true);
      const qTpid = findField(dQ.layers[0]!.fields, (f) => f.name === 'TPID (Tag Protocol Identifier)')!;
      expect(qTpid.displayValue).toContain('QinQ');
      expect(qTpid.displayValue).not.toContain('802.1ad');
    }
  });
});

describe('S2 link layer truncation fuzz and sample compatibility', () => {
  const pppoeTags = '0110' + '0004' + '01020304' + '0120' + '0002' + '05dc';
  const llc7Body = 'aaaa03' + '0080c2' + '0007' + '0000' + INNER_ETH;
  const llc1Body = 'aaaa03' + '0080c2' + '0001' + '0000' + INNER_ETH + 'deadbeef';
  const llc2Body = 'aaaa03' + '0080c2' + '0002' + 'aa'.repeat(20);
  const fixtures: { name: string; hex: string; start?: string }[] = [
    { name: 'mstp-v3len0', hex: buildMstp(0, 1), start: 'stp' },
    { name: 'mstp-v3len64', hex: buildMstp(64, 1), start: 'stp' },
    { name: 'pppoe-discovery', hex: buildPppoeDiscovery(0x09, pppoeTags, 14, 'deadbeef'), start: 'pppoe' },
    { name: 'llc-pid7', hex: build8023Frame('001122334455', 'aabbccddeeff', llc7Body) },
    { name: 'llc-pid1', hex: build8023Frame('001122334455', 'aabbccddeeff', llc1Body) },
    { name: 'llc-pid2', hex: build8023Frame('001122334455', 'aabbccddeeff', llc2Body) },
    { name: 'novell-raw', hex: build8023Frame('ffffffffffff', '001122334455', 'ffff' + '00'.repeat(30)) },
    { name: 'erps-v1', hex: buildRaps(0, 0xb0), start: 'erps' },
    { name: 'erps-v2-tlv', hex: buildRaps(1, 0xe0, '01000411223344'), start: 'erps' },
    { name: 'erps-malformed-tlv', hex: buildRaps(1, 0xb0, '0100ff112233'), start: 'erps' },
    { name: 'pppoa-5', hex: 'fefe03cf21', start: 'atm' },
    { name: 'pppoa-6', hex: 'fefe03cf0021', start: 'atm' },
    { name: 'aal5-bridged-controlled', hex: buildAal5('aaaa03' + '0080c2' + '0007' + '0000' + '00000c112233' + 'aabbccddeeff' + '0800' + IPV4_ICMP), start: 'atm' },
    { name: 'aal5-bridged-unpadded', hex: buildAal5('aaaa03' + '0080c2' + '0007' + INNER_ETH), start: 'atm' },
    { name: 'aal5-unknown-oui', hex: buildAal5('aaaa03' + '123456' + '0800' + IPV4_ICMP), start: 'atm' },
    { name: 'aal5-empty-payload', hex: buildAal5('aaaa03' + '0080c2' + '0007'), start: 'atm' },
    { name: 'atm-cell-5', hex: uniCell(1, 32, 0, 0), start: 'atm' },
    { name: 'atm-cell-15', hex: uniCell(1, 32, 0, 0, '45'.repeat(10)), start: 'atm' },
    { name: 'atm-cell-full', hex: uniCell(1, 32, 0, 0, '45' + '00'.repeat(47)), start: 'atm' },
    { name: 'ppp-3byte', hex: 'ff0321', start: 'ppp' },
    { name: 'ppp-pap-ack', hex: 'c02302010007004f4bff', start: 'ppp' },
    { name: 'ppp-chap-challenge', hex: 'c2230101000c0401020304616263ff', start: 'ppp' },
    { name: 'rpr-control', hex: '2010' + '001122334455' + 'aabbccddeeff' + '20' + '00' + '0000' + '0c' + '00' + 'aabbccdd', start: 'rpr' },
    { name: 'rpr-data-length', hex: '2030' + '001122334455' + '66778899aabb' + '20' + '00' + '0000' + h16(('aaaa03' + '000000' + '0800' + IPV4_ICMP).length / 2) + 'aaaa03' + '000000' + '0800' + IPV4_ICMP, start: 'rpr' },
    { name: 'rpr-data-16', hex: '2030' + '001122334455' + '66778899aabb' + '20' + '00' + '0000', start: 'rpr' },
    { name: 'hdlc-isis', hex: '0f00fefe', start: 'hdlc' },
    { name: 'hdlc-lldp', hex: '0f0088cc', start: 'hdlc' },
    { name: 'rrpp-full', hex: '0040' + '01' + '05' + '0001' + '0001' + '0000' + '001122334455' + '0001' + '0003' + '00' + '00' + '0000' + '0000', start: 'rrpp' },
    { name: 'rrpp-short', hex: '004001050001', start: 'rrpp' },
    { name: 'eth-qinq-88a8', hex: '001122334455' + '66778899aabb' + '88a8' + '000a' + '8100' + '0014' + '0800' + IPV4_ICMP },
    { name: 'eth-qinq-9100', hex: '001122334455' + '66778899aabb' + '9100' + '000a' + '8100' + '0014' + '0800' + IPV4_ICMP },
    { name: 'eth-8023', hex: build8023Frame('0180c2000000', '001122334455', '424203' + '00'.repeat(35)) },
  ];

  it('never throws and never reports out-of-bounds fields/layers for any truncated prefix', () => {
    for (const item of fixtures) {
      const total = item.hex.length / 2;
      for (let len = 1; len <= total; len++) {
        const prefix = item.hex.slice(0, len * 2);
        const label = item.name + '[' + len + '/' + total + ']';
        let decoded: DecodedPacket | null = null;
        expect(() => { decoded = decodePacket(prefix, item.start ? { startProtocol: item.start } : undefined); }, label + ' throws').not.toThrow();
        const d = decoded as unknown as DecodedPacket;
        expect(collectBoundsProblems(d, label), label).toEqual([]);
      }
    }
  });

  it('exercises all five audited link parsers with deterministic random byte sequences', () => {
    let state = 0x12345678;
    const nextByte = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 24) & 0xff;
    };
    for (const proto of ['ethernet', 'llc', 'ppp', 'pppoe', 'hdlc', 'stp', 'atm', 'erps', 'rpr', 'rrpp', 'gvrp', 'fr']) {
      for (let n = 0; n < 40; n++) {
        const length = n * 2;
        const bytes = new Uint8Array(length);
        for (let i = 0; i < length; i++) bytes[i] = nextByte();
        const label = proto + '-random-' + length;
        let decoded: DecodedPacket | null = null;
        expect(() => { decoded = decodePacket(bytesToHex(bytes), { startProtocol: proto }); }, label + ' throws').not.toThrow();
        expect(collectBoundsProblems(decoded as unknown as DecodedPacket, label), label).toEqual([]);
      }
    }
  });

  it('decodes every curated SAMPLE_PACKETS entry without field or layer bounds regressions', () => {
    const problems: string[] = [];
    for (const sample of SAMPLE_PACKETS) {
      let decoded: DecodedPacket | null;
      try {
        decoded = decodePacket(sample.hex, sample.startProtocol ? { startProtocol: sample.startProtocol } : undefined);
      } catch (err) {
        problems.push(sample.id + ': throw ' + String(err));
        continue;
      }
      if (!decoded || decoded.error) {
        problems.push(sample.id + ': ' + (decoded?.error ?? 'no result'));
        continue;
      }
      if (decoded.layers.length === 0) {
        problems.push(sample.id + ': no layers');
        continue;
      }
      problems.push(...collectBoundsProblems(decoded, sample.id, false));
    }
    expect(problems, problems.join('\n')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Re-audit fixes: ERPS status, RPR FCS/length boundary, Ethernet/Ppp/STP/
// RRPP/FR parsing details.
// ---------------------------------------------------------------------------
describe('S2 link re-audit fixes', () => {
  it('decodes ERPS v1 Status without BPR and v2 Status with BPR', () => {
    const rapsStatus = (version: number, statusHex: string): string => {
      const b0 = (1 << 5) | (version & 0x1f);
      return h8(b0) + '28' + '00' + h8(32) + 'b0' + statusHex + '001122334455' + '00'.repeat(24) + '00';
    };
    const v1 = decodePacket(rapsStatus(0, 'ff'), { startProtocol: 'erps' });
    expect(collectBoundsProblems(v1, 'erps-v1-status')).toEqual([]);
    const st1 = findField(v1.layers[0]!.fields, (f) => f.name === 'Status')!;
    expect(st1.displayValue).not.toContain('BPR');
    expect(findField(st1.children ?? [], (f) => f.name.includes('BPR'))).toBeUndefined();
    const r1 = findField(st1.children ?? [], (f) => f.name === 'Reserved (bits 2-7)')!;
    expect(r1.value).toBe(0x3f);
    expect([r1.bitOffset, r1.bitLength]).toEqual([2, 6]);

    const v2 = decodePacket(rapsStatus(1, 'ff'), { startProtocol: 'erps' });
    expect(collectBoundsProblems(v2, 'erps-v2-status')).toEqual([]);
    const st2 = findField(v2.layers[0]!.fields, (f) => f.name === 'Status')!;
    expect(st2.displayValue).toContain('BPR: 1');
    const bpr = findField(st2.children ?? [], (f) => f.name === 'BPR (Blocked Port Reference)')!;
    expect([bpr.value, bpr.bitOffset, bpr.bitLength]).toEqual([1, 2, 1]);
    const r2 = findField(st2.children ?? [], (f) => f.name === 'Reserved (bits 3-7)')!;
    expect(r2.value).toBe(0x1f);
    expect([r2.bitOffset, r2.bitLength]).toEqual([3, 5]);
  });

  it('splits an RPR Data FCS only when the declared SDU length proves it', () => {
    const withFcs = '2030' + '001122334455' + '66778899aabb' + '20' + '00' + '0000' + '0800' + IPV4_ICMP + 'deadbeef';
    const d = decodePacket(withFcs, { startProtocol: 'rpr' });
    expect(collectBoundsProblems(d, 'rpr-data-fcs')).toEqual([]);
    expect(d.layers.map((l) => l.protocol)).toEqual(['RPR (IEEE 802.17)', 'IPv4', 'ICMP']);
    const layer = d.layers[0]!;
    expect(layer.payload?.length).toBe(28);
    const fcs = findField(layer.fields, (f) => f.name.startsWith('FCS'))!;
    expect(fcs.offset).toBe(20 + 28);
    expect(fcs.length).toBe(4);

    const sample = SAMPLE_PACKETS.find((s) => s.id === 'link-rpr-frame')!;
    const sd = decodePacket(sample.hex, { startProtocol: 'rpr' });
    expect(sd.layers.map((l) => l.protocol)).toEqual(['RPR (IEEE 802.17)', 'IPv4', 'ICMP']);
    expect(findField(sd.layers[0]!.fields, (f) => f.name.startsWith('FCS'))).toBeUndefined();
  });

  it('uses 1536 as the RPR Protocol Type / 802.3 Length boundary', () => {
    const make = (proto: number): string =>
      '2030' + '001122334455' + '66778899aabb' + '20' + '00' + '0000' + h16(proto) + 'aaaa030000000800';
    const len = decodePacket(make(1535), { startProtocol: 'rpr' });
    expect(collectBoundsProblems(len, 'rpr-1535')).toEqual([]);
    expect(findField(len.layers[0]!.fields, (f) => f.name === 'Protocol Type')?.displayValue).toContain('Length: 1535');
    expect(len.layers[0]!.nextProtocol).toBe('llc');

    const etype = decodePacket(make(1536), { startProtocol: 'rpr' });
    expect(collectBoundsProblems(etype, 'rpr-1536')).toEqual([]);
    expect(findField(etype.layers[0]!.fields, (f) => f.name === 'Protocol Type')?.displayValue).not.toContain('Length:');
    expect(etype.layers[0]!.nextProtocol).toEqual({ ns: 'ethertype', value: 1536 });
  });

  it('marks truncated RPR Idle/Fairness frames with a warning', () => {
    const cutAfterSmac = decodePacket('2020aabbccddeeff', { startProtocol: 'rpr' });
    expect(cutAfterSmac.layers[0]!.truncated).toBe(true);
    expect((cutAfterSmac.layers[0]!.warnings ?? []).join(' ')).toContain('truncated');
    const cutInSmac = decodePacket('2020aabb', { startProtocol: 'rpr' });
    expect(cutInSmac.layers[0]!.truncated).toBe(true);
    expect((cutInSmac.layers[0]!.warnings ?? []).join(' ')).toContain('fewer than 6');
  });

  it('does not report a truncated VLAN TPID as an Ethernet II EtherType', () => {
    for (const hex of ['00112233445566778899aabb8100', '00112233445566778899aabb810000', '00112233445566778899aabb88a8000a810000']) {
      const d = decodePacket(hex, { startProtocol: 'ethernet' });
      expect(collectBoundsProblems(d, 'eth-truncated-vlan')).toEqual([]);
      const layer = d.layers[0]!;
      expect(findField(layer.fields, (f) => f.name === 'EtherType')).toBeUndefined();
      expect(layer.docKey).not.toBe('cd_feature_eth_II');
    }
    expect(ETHER_TYPE_NAMES[0x8808]).toContain('Ethernet Flow Control (Pause Frame)');
    expect(ETHER_TYPE_NAMES[0x8808]).toContain('EPON');
  });

  it('marks a 16-bit PPP protocol missing its second byte as truncated', () => {
    const d = decodePacket('00', { startProtocol: 'ppp' });
    expect(collectBoundsProblems(d, 'ppp-missing-proto-byte')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.truncated).toBe(true);
    expect((layer.warnings ?? []).join(' ')).toContain('truncated');
    const proto = findField(layer.fields, (f) => f.name === 'PPP Protocol')!;
    expect(proto.length).toBe(1);
    expect(proto.isError).toBe(true);
    expect(proto.tags ?? []).toContain('Truncated');
  });

  it('labels LCP code 12 with both RFC 1570 Identification and Huawei Reserved', () => {
    const d = decodePacket('c0210c010008deadbeef', { startProtocol: 'ppp' });
    expect(collectBoundsProblems(d, 'ppp-lcp-identification')).toEqual([]);
    const code = findField(d.layers[0]!.fields, (f) => f.name === 'Code')!;
    expect(code.displayValue).toContain('Identification (RFC 1570 / Huawei Doc: Reserved)');
  });

  it('marks leftover 1-15 MSTI bytes as truncated', () => {
    const hex = buildMstp(69, 0) + '0102030405';
    const d = decodePacket(hex, { startProtocol: 'stp' });
    expect(collectBoundsProblems(d, 'mstp-leftover-msti')).toEqual([]);
    const layer = d.layers[0]!;
    expect(layer.truncated).toBe(true);
    expect((layer.warnings ?? []).join(' ')).toContain('MSTI records truncated');
    expect(findField(layer.fields, (f) => f.name === 'MST Extension Trailing Bytes')?.length).toBe(5);
  });

  it('measures RRPP length after SNAP and excludes trailing Ethernet padding', () => {
    const snap = 'aaaa03' + '00e02b' + '00bb';
    const body = '01' + '05' + '0001' + '0001' + '0000' + '001122334455' + '0001' + '0003' + '00' + '00' + '0000' + '0000';
    const snapCarried = decodePacket(snap + '0020' + body, { startProtocol: 'rrpp' });
    expect(collectBoundsProblems(snapCarried, 'rrpp-snap')).toEqual([]);
    expect(findField(snapCarried.layers[0]!.fields, (f) => f.name === 'Length Mismatch')).toBeUndefined();
    expect(snapCarried.layers[0]!.truncated).toBeFalsy();

    const padded = decodePacket('001a' + body + '00'.repeat(10), { startProtocol: 'rrpp' });
    expect(collectBoundsProblems(padded, 'rrpp-padded')).toEqual([]);
    expect(findField(padded.layers[0]!.fields, (f) => f.name === 'Length Mismatch')).toBeUndefined();
    expect(padded.layers[0]!.truncated).toBeFalsy();
    const padField = findField(padded.layers[0]!.fields, (f) => f.name === 'Ethernet Padding / Trailing')!;
    expect(padField.offset).toBe(26);
    expect(padField.length).toBe(10);
  });

  it('dispatches only FR SNAP OUI 00:80:C2 PID 0001/0007 to Ethernet', () => {
    const frBridged = (pid: string, payloadHex: string): string => '18410380' + '0080c2' + pid + payloadHex;
    const pid2 = decodePacket(frBridged('0002', 'aa'.repeat(20)), { startProtocol: 'fr' });
    expect(collectBoundsProblems(pid2, 'fr-snap-pid2')).toEqual([]);
    expect(pid2.layers[0]!.nextProtocol).toBeNull();
    expect(pid2.layers[0]!.payload?.length).toBe(20);
    expect(pid2.layers.some((l) => l.protocol === 'Ethernet II')).toBe(false);
    expect(findField(pid2.layers[0]!.fields, (f) => f.name === 'SNAP PID (Bridged)')?.displayValue).toContain('Bridged non-Ethernet (0x0002)');

    const bpdu = decodePacket(frBridged('000e', 'aa'.repeat(10)), { startProtocol: 'fr' });
    expect(collectBoundsProblems(bpdu, 'fr-snap-bpdu')).toEqual([]);
    expect(bpdu.layers[0]!.nextProtocol).toBeNull();

    const pid7 = decodePacket(frBridged('0007', '0000' + INNER_ETH), { startProtocol: 'fr' });
    expect(collectBoundsProblems(pid7, 'fr-snap-pid7')).toEqual([]);
    expect(pid7.layers[0]!.nextProtocol).toBe('ethernet');
    expect(pid7.layers.map((l) => l.protocol)).toContain('Ethernet II');

    const pid1 = decodePacket(frBridged('0001', INNER_ETH), { startProtocol: 'fr' });
    expect(collectBoundsProblems(pid1, 'fr-snap-pid1')).toEqual([]);
    expect(pid1.layers[0]!.nextProtocol).toBe('ethernet');
  });
});
