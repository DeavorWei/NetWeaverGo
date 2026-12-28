// Stage-2 application telemetry/OAM/NMS parser regression suite:
//   - netstream.ts: v9 20B header, NS_ID 0x80, v5 Reserved, v8 all documented
//     aggregation schemes + Total Flows, IPFIX 0xFF variable IE, multi-template offsets
//   - twamp.ts: Request-TW-Session layout, 48B Server-Start/Accept-Session,
//     STAMP vs TWAMP probe, STAMP TLVs/auth, Eth-Trunk micro-session IDs,
//     TWAMP-Test auth trailer, TCP-coalesced control PDUs
//   - sflow.ts: Flow formats 2/3/4 + bounded Raw Packet Header
//   - ifit.ts: FIEH Len=0 malformed, IP FPM PDU type dispatch + TLV naming
//   - netconf.ts: rpc-error extras, edit-config children, notification event
import { describe, expect, it } from 'vitest';
import {
  bytesToHex,
  calculateChecksum16,
  calculateIPv4PseudoChecksum,
  decodePacket,
  hexToBytes,
  PacketReader,
  registry,
} from '../engine';
import type { DecodedPacket, ParsedField, ParsedLayer, ParseContext } from '../engine';
import { SAMPLE_PACKETS } from '../data/samples';
import '../parsers';

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}
function u16be(value: number): Uint8Array {
  return new Uint8Array([(value >> 8) & 0xff, value & 0xff]);
}
function u32be(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}
function buildIPv4(proto: number, payload: Uint8Array): Uint8Array {
  const totalLen = 20 + payload.length;
  const hdr = new Uint8Array(20);
  hdr[0] = 0x45;
  hdr[2] = (totalLen >> 8) & 0xff;
  hdr[3] = totalLen & 0xff;
  hdr[6] = 0x40;
  hdr[8] = 64;
  hdr[9] = proto;
  hdr.set([10, 0, 0, 1], 12);
  hdr.set([10, 0, 0, 2], 16);
  const checksum = calculateChecksum16(hdr);
  hdr[10] = (checksum >> 8) & 0xff;
  hdr[11] = checksum & 0xff;
  return concatBytes(hdr, payload);
}
function buildUDP(srcPort: number, dstPort: number, payload: Uint8Array): Uint8Array {
  const srcIp = new Uint8Array([10, 0, 0, 1]);
  const dstIp = new Uint8Array([10, 0, 0, 2]);
  const seg = concatBytes(u16be(srcPort), u16be(dstPort), u16be(8 + payload.length), new Uint8Array(2), payload);
  const checksum = calculateIPv4PseudoChecksum(srcIp, dstIp, 17, seg) || 0xffff;
  seg[6] = (checksum >> 8) & 0xff;
  seg[7] = checksum & 0xff;
  return seg;
}
function buildTCP(srcPort: number, dstPort: number, payload: Uint8Array): Uint8Array {
  const srcIp = new Uint8Array([10, 0, 0, 1]);
  const dstIp = new Uint8Array([10, 0, 0, 2]);
  const hdr = new Uint8Array(20);
  hdr.set(u16be(srcPort), 0);
  hdr.set(u16be(dstPort), 2);
  hdr.set(u32be(1), 4);
  hdr.set(u32be(1), 8);
  hdr[12] = 0x50;
  hdr[13] = 0x18;
  hdr.set(u16be(65535), 14);
  const seg = concatBytes(hdr, payload);
  const checksum = calculateIPv4PseudoChecksum(srcIp, dstIp, 6, seg);
  seg[16] = (checksum >> 8) & 0xff;
  seg[17] = checksum & 0xff;
  return seg;
}
function udp862(payload: Uint8Array): Uint8Array {
  return buildIPv4(17, buildUDP(50000, 862, payload));
}
function tcp862(payload: Uint8Array): Uint8Array {
  return buildIPv4(6, buildTCP(862, 50000, payload));
}
function allFields(fields: ParsedField[]): ParsedField[] {
  const out: ParsedField[] = [];
  for (const f of fields) { out.push(f); if (f.children) out.push(...allFields(f.children)); }
  return out;
}
function findField(fields: ParsedField[], name: string): ParsedField | undefined {
  return allFields(fields).find((f) => f.name === name);
}
function layerNamed(decoded: DecodedPacket, protocol: string): ParsedLayer {
  const layer = decoded.layers.find((l) => l.protocol === protocol);
  if (!layer) throw new Error('missing layer ' + protocol + ' in [' + decoded.layers.map((l) => l.protocol).join(', ') + ']');
  return layer;
}
function assertBounds(decoded: DecodedPacket): void {
  const checkFields = (fields: ParsedField[], label: string): void => {
    for (const field of fields) {
      expect(Number.isFinite(field.offset), label + ' > ' + field.name + ' offset').toBe(true);
      expect(Number.isFinite(field.length), label + ' > ' + field.name + ' length').toBe(true);
      expect(field.offset, label + ' > ' + field.name + ' offset >= 0').toBeGreaterThanOrEqual(0);
      expect(field.length, label + ' > ' + field.name + ' length >= 0').toBeGreaterThanOrEqual(0);
      expect(field.offset + field.length, label + ' > ' + field.name + ' end').toBeLessThanOrEqual(decoded.rawBytes.length);
      if (field.children) checkFields(field.children, label + ' > ' + field.name);
    }
  };
  for (const layer of decoded.layers) {
    expect(layer.offset).toBeGreaterThanOrEqual(0);
    expect(layer.length).toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length).toBeLessThanOrEqual(decoded.rawBytes.length);
    checkFields(layer.fields, layer.protocol);
  }
}
function fuzzPrefixes(bytes: Uint8Array, startProtocol?: string): void {
  for (let len = 1; len < bytes.length; len++) {
    const decoded = decodePacket(bytesToHex(bytes.subarray(0, len)), startProtocol ? { startProtocol } : undefined);
    assertBounds(decoded);
  }
}

// ---------------------------------------------------------------------------
// NetStream / NetFlow / IPFIX
// ---------------------------------------------------------------------------
function nsV5Header(nsId: number, count: number, samplingWord = 0): Uint8Array {
  return concatBytes(
    new Uint8Array([nsId, 5]), u16be(count), u32be(1000), u32be(1700000000),
    u32be(123456), u32be(7), new Uint8Array([0, 1]), u16be(samplingWord),
  );
}
function nsV5Record(): Uint8Array {
  return concatBytes(
    new Uint8Array([10, 0, 0, 1]), new Uint8Array([10, 0, 0, 2]), new Uint8Array([10, 0, 0, 3]),
    u16be(1), u16be(2), u32be(10), u32be(1500), u32be(100), u32be(200),
    u16be(12345), u16be(80), new Uint8Array([0, 0x12, 6, 0x10]),
    u16be(65001), u16be(65002), new Uint8Array([24, 16]), u16be(0),
  );
}
function nsV9Header(count: number): Uint8Array {
  return concatBytes(new Uint8Array([0x00, 0x09]), u16be(count), u32be(1000), u32be(1700000000), u32be(7), u32be(1));
}
function nsV8Header(nsId: number, aggMethod: number, count: number): Uint8Array {
  return concatBytes(
    new Uint8Array([nsId, 8]), u16be(count), u32be(1000), u32be(1700000000), u32be(0),
    u32be(5), new Uint8Array([0, 1, aggMethod, 2]), u16be(0), u16be(0),
  );
}
function v8Common(totalFlows = 5, packets = 10, octets = 1000, first = 100, last = 200): Uint8Array {
  return concatBytes(u32be(totalFlows), u32be(packets), u32be(octets), u32be(first), u32be(last));
}

describe('NetStream / NetFlow / IPFIX fixes', () => {
  it('v9 header is 20 bytes (no Unix Nanoseconds) and decodes FlowSets at offset 20', () => {
    const tpl = concatBytes(u16be(0), u16be(12), u16be(256), u16be(1), u16be(8), u16be(4));
    const data = concatBytes(u16be(256), u16be(8), new Uint8Array([10, 0, 0, 1]));
    const raw = concatBytes(nsV9Header(2), tpl, data);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netstream' });
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'NetStream v9');
    expect(findField(layer.fields, 'NS_ID')?.offset).toBe(0);
    expect(findField(layer.fields, 'Version')?.offset).toBe(1);
    expect(findField(layer.fields, 'Source ID')?.offset).toBe(16);
    expect(findField(layer.fields, 'Unix Nanoseconds')).toBeUndefined();
    expect(findField(layer.fields, 'Template FlowSet (ID 0)')?.offset).toBe(20);
    const dataSet = findField(layer.fields, 'Data FlowSet (ID 256)');
    expect(dataSet?.offset).toBe(32);
    expect(findField(dataSet?.children ?? [], 'IPV4_SRC_ADDR')?.value).toBe('10.0.0.1');
    fuzzPrefixes(raw, 'netstream');
  });

  it('decodes two templates in one v9 FlowSet with per-template start offsets', () => {
    const t1 = concatBytes(u16be(256), u16be(1), u16be(8), u16be(4));
    const t2 = concatBytes(u16be(257), u16be(2), u16be(7), u16be(2), u16be(11), u16be(2));
    const tplSetLen = 4 + t1.length + t2.length;
    const tplSet = concatBytes(u16be(0), u16be(tplSetLen), t1, t2);
    const raw = concatBytes(nsV9Header(1), tplSet);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netstream' });
    assertBounds(decoded);
    const set = findField(layerNamed(decoded, 'NetStream v9').fields, 'Template FlowSet (ID 0)');
    const tplFields = (set?.children ?? []).filter((f) => f.name.startsWith('Template '));
    expect(tplFields).toHaveLength(2);
    expect(tplFields[0]).toMatchObject({ name: 'Template 256', offset: 24, length: 8 });
    expect(tplFields[1]).toMatchObject({ name: 'Template 257', offset: 32, length: 12 });
  });

  it('IPFIX 0xFF variable-length IE consumes a 3-byte length (no extra skip)', () => {
    const tplSet = concatBytes(u16be(2), u16be(12), u16be(256), u16be(1), u16be(1), u16be(0xffff));
    const rec = concatBytes(new Uint8Array([255]), u16be(4), new Uint8Array([0, 0, 0x01, 0x02]));
    const dataSet = concatBytes(u16be(256), u16be(4 + rec.length), rec);
    const raw = concatBytes(u16be(10), u16be(16 + tplSet.length + dataSet.length), u32be(1700000000), u32be(7), u32be(1), tplSet, dataSet);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netstream' });
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'IPFIX (v10)');
    const set = findField(layer.fields, 'Data FlowSet (ID 256)');
    const records = (set?.children ?? []).filter((f) => f.name.startsWith('Data Record'));
    expect(records).toHaveLength(1);
    const ie = records[0]?.children?.[0];
    expect(ie).toMatchObject({ name: 'IN_BYTES', offset: 32, length: 7 });
    fuzzPrefixes(raw, 'netstream');

    // The same record inside a 4-byte-aligned FlowSet ending with 1 zero padding byte.
    const paddedRec = concatBytes(new Uint8Array([255]), u16be(4), new Uint8Array([0, 0, 0x01, 0x02]), new Uint8Array(1));
    const paddedSet = concatBytes(u16be(256), u16be(4 + paddedRec.length), paddedRec);
    const paddedRaw = concatBytes(u16be(10), u16be(16 + tplSet.length + paddedSet.length), u32be(1700000000), u32be(7), u32be(1), tplSet, paddedSet);
    const paddedDecoded = decodePacket(bytesToHex(paddedRaw), { startProtocol: 'netstream' });
    assertBounds(paddedDecoded);
    const paddedSetField = findField(layerNamed(paddedDecoded, 'IPFIX (v10)').fields, 'Data FlowSet (ID 256)');
    const paddedRecords = (paddedSetField?.children ?? []).filter((f) => f.name.startsWith('Data Record'));
    expect(paddedRecords).toHaveLength(1);
    expect(findField(paddedSetField?.children ?? [], 'FlowSet Padding')).toMatchObject({ offset: 39, length: 1 });
    fuzzPrefixes(paddedRaw, 'netstream');
  });

  it('accepts NS_ID=0x80 for v5 and labels the trailing 2 bytes Reserved (Sampling Mode/Interval)', () => {
    const raw = concatBytes(nsV5Header(0x80, 1, 0x4001), nsV5Record());
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netstream' });
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'NetStream v5');
    expect(findField(layer.fields, 'NS_ID')?.displayValue).toContain('Egress');
    const reserved = findField(layer.fields, 'Reserved (Sampling Mode/Interval)');
    expect(reserved).toBeDefined();
    expect(reserved).toMatchObject({ offset: 22, length: 2 });
    expect(findField(layer.fields, 'Source Address')?.value).toBe('10.0.0.1');
    fuzzPrefixes(raw, 'netstream');
  });

  it('decodes all Huawei v8 aggregation schemes (1/2/3/4/5/9/10/11/12/13) with Total Flows', () => {
    const records: Record<number, Uint8Array> = {
      1: concatBytes(v8Common(), u16be(65001), u16be(65002), u16be(1), u16be(2)),
      2: concatBytes(v8Common(), new Uint8Array([6, 0]), u16be(0), u16be(1234), u16be(80)),
      3: concatBytes(v8Common(), new Uint8Array([10, 0, 0, 0]), new Uint8Array([24, 0]), u16be(65001), u16be(3), u16be(0)),
      4: concatBytes(v8Common(), new Uint8Array([10, 0, 0, 0]), new Uint8Array([16, 0]), u16be(65002), u16be(4), u16be(0)),
      5: concatBytes(v8Common(), new Uint8Array([10, 0, 0, 0]), new Uint8Array([10, 0, 1, 0]), new Uint8Array([16, 24]), u16be(0), u16be(65001), u16be(65002), u16be(5), u16be(6)),
      9: concatBytes(v8Common(), u16be(65001), u16be(65002), u16be(5), u16be(6), new Uint8Array([0x10, 0]), u16be(0)),
      10: concatBytes(v8Common(), new Uint8Array([17, 0x20]), u16be(0), u16be(5000), u16be(53), u16be(7), u16be(8)),
      11: concatBytes(v8Common(), new Uint8Array([10, 0, 0, 0, 24, 0x10]), u16be(65001), u16be(9), u16be(0)),
      12: concatBytes(v8Common(), new Uint8Array([10, 0, 0, 0, 16, 0x20]), u16be(65002), u16be(10), u16be(0)),
      13: concatBytes(v8Common(), new Uint8Array([10, 0, 0, 0]), new Uint8Array([10, 0, 1, 0]), new Uint8Array([16, 24, 0x30, 0]), u16be(65001), u16be(65002), u16be(11), u16be(12)),
    };
    const expectedSizes: Record<number, number> = { 1: 28, 2: 28, 3: 32, 4: 32, 5: 40, 9: 32, 10: 32, 11: 32, 12: 32, 13: 40 };
    for (const method of [1, 2, 3, 4, 5, 9, 10, 11, 12, 13]) {
      const rec = records[method]!;
      expect(rec.length, 'scheme ' + method + ' record size').toBe(expectedSizes[method]);
      const raw = concatBytes(nsV8Header(0x80, method, 1), rec);
      const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netstream' });
      assertBounds(decoded);
      const layer = layerNamed(decoded, 'NetStream v8');
      expect(findField(layer.fields, 'NS_ID')?.displayValue).toContain('Egress');
      expect(findField(layer.fields, 'Sampling Interval')).toMatchObject({ offset: 24, length: 2 });
      expect(findField(layer.fields, 'Reserved')).toMatchObject({ offset: 26, length: 2 });
      expect(findField(layer.fields, 'Aggregation Method')?.value).toBe(method);
      const recordField = findField(layer.fields, 'Aggregation Flow Record');
      expect(recordField, 'scheme ' + method).toMatchObject({ offset: 28, length: expectedSizes[method] });
      expect(findField(recordField?.children ?? [], 'Total Flows')?.value).toBe(5);
      expect(findField(recordField?.children ?? [], 'Packet Count')?.value).toBe(10);
      expect(findField(recordField?.children ?? [], 'Byte Count')?.value).toBe(1000);
      expect(findField(recordField?.children ?? [], 'First Switched')?.value).toBe(100);
      expect(findField(recordField?.children ?? [], 'Last Switched')?.value).toBe(200);
      if (method === 1) {
        expect(findField(recordField?.children ?? [], 'Source AS')?.value).toBe(65001);
        expect(findField(recordField?.children ?? [], 'Destination AS')?.value).toBe(65002);
      } else if (method === 2) {
        expect(findField(recordField?.children ?? [], 'Protocol')?.value).toBe(6);
        expect(findField(recordField?.children ?? [], 'Source Port')?.value).toBe(1234);
        expect(findField(recordField?.children ?? [], 'Destination Port')?.value).toBe(80);
      } else if (method === 3) {
        expect(findField(recordField?.children ?? [], 'Source Prefix')?.value).toBe('10.0.0.0');
        expect(findField(recordField?.children ?? [], 'Source Mask')?.value).toBe(24);
      } else if (method === 5) {
        expect(findField(recordField?.children ?? [], 'Source Prefix')?.value).toBe('10.0.0.0');
        expect(findField(recordField?.children ?? [], 'Destination Prefix')?.value).toBe('10.0.1.0');
      } else if (method === 9) {
        expect(findField(recordField?.children ?? [], 'TOS')?.value).toBe(0x10);
      } else if (method === 10) {
        expect(findField(recordField?.children ?? [], 'TOS')?.value).toBe(0x20);
      } else if (method === 11) {
        expect(findField(recordField?.children ?? [], 'TOS')?.value).toBe(0x10);
      } else if (method === 12) {
        expect(findField(recordField?.children ?? [], 'TOS')?.value).toBe(0x20);
      } else if (method === 13) {
        expect(findField(recordField?.children ?? [], 'TOS')?.value).toBe(0x30);
      }
      fuzzPrefixes(raw, 'netstream');
    }
  });
});

// ---------------------------------------------------------------------------
// sFlow
// ---------------------------------------------------------------------------
function sflowDatagram(records: { format: number; body: Uint8Array }[]): Uint8Array {
  const recordBytes = records.map((r) => concatBytes(u32be(r.format), u32be(r.body.length), r.body));
  const sampleBody = concatBytes(
    u32be(1), u32be(0), u32be(1), u32be(1024), u32be(10000), u32be(0),
    u32be(0), u32be(1), u32be(0), u32be(2), u32be(records.length), ...recordBytes,
  );
  const sample = concatBytes(u32be(3), u32be(sampleBody.length), sampleBody);
  return concatBytes(
    u32be(5), u32be(1), new Uint8Array([10, 1, 1, 1]), u32be(0), u32be(1), u32be(5000), u32be(1), sample,
  );
}

describe('sFlow fixes', () => {
  it('decodes Flow Record formats 2/3/4 field-by-field', () => {
    const format2 = concatBytes(
      u32be(128), hexToBytes('66778899aabb'), new Uint8Array(2),
      hexToBytes('001122334455'), new Uint8Array(2), u32be(0x0800),
    );
    const format3 = concatBytes(
      u32be(120), u32be(6), new Uint8Array([10, 0, 0, 1]), new Uint8Array([10, 0, 0, 2]),
      u32be(12345), u32be(80), u32be(0x12), u32be(0x10),
    );
    const format4 = concatBytes(
      u32be(140), u32be(17),
      hexToBytes('20010db8000000000000000000000001'),
      hexToBytes('20010db8000000000000000000000002'),
      u32be(443), u32be(50000), u32be(0x10), u32be(0x20),
    );
    const raw = sflowDatagram([{ format: 2, body: format2 }, { format: 3, body: format3 }, { format: 4, body: format4 }]);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'sflow' });
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'sFlow');
    expect(findField(layer.fields, 'Length of MAC Packet')?.value).toBe(128);
    expect(findField(layer.fields, 'Source MAC Address')?.value).toBe('66:77:88:99:AA:BB');
    expect(findField(layer.fields, 'Destination MAC Address')?.value).toBe('00:11:22:33:44:55');
    expect(findField(layer.fields, 'Ethernet Packet Type')?.value).toBe(0x0800);
    expect(allFields(layer.fields).filter((f) => f.name === 'Length of IP Packet').map((f) => f.value)).toEqual([120, 140]);
    expect(findField(layer.fields, 'Source IP Address')?.value).toBe('10.0.0.1');
    expect(findField(layer.fields, 'Destination IP Address')?.value).toBe('10.0.0.2');
    expect(findField(layer.fields, 'Source Port')?.value).toBe(12345);
    expect(findField(layer.fields, 'Destination Port')?.value).toBe(80);
    expect(findField(layer.fields, 'TCP Flags')?.value).toBe(0x12);
    expect(findField(layer.fields, 'Type of Service')?.value).toBe(0x10);
    expect(findField(layer.fields, 'Next Header')?.value).toBe(17);
    expect(findField(layer.fields, 'Source IPv6 Address')?.value).toBe('2001:db8::1');
    expect(findField(layer.fields, 'Destination IPv6 Address')?.value).toBe('2001:db8::2');
    expect(findField(layer.fields, 'Priority')?.value).toBe(0x20);
    fuzzPrefixes(raw, 'sflow');
  });

  it('bounds Raw Packet Header by field 4 and summarizes field 2 (Frame Length)', () => {
    const inner = concatBytes(
      hexToBytes('66778899aabb'), hexToBytes('001122334455'), u16be(0x0800),
      hexToBytes('4500001400000000401100000a0000010a000002'),
    );
    const rawBody = concatBytes(u32be(1), u32be(354), u32be(306), u32be(inner.length), inner, hexToBytes('dead'));
    const raw = sflowDatagram([{ format: 1, body: rawBody }]);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'sflow' });
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'sFlow');
    const headerBytes = findField(layer.fields, 'Header Bytes');
    expect(headerBytes?.length).toBe(inner.length);
    expect(headerBytes?.value).toBe(bytesToHex(inner));
    expect(findField(layer.fields, 'Captured Header Length')?.value).toBe(inner.length);
    const directReader = new PacketReader(raw, 0);
    const directContext: ParseContext = { rawBytes: raw, currentOffset: 0, layers: [], metadata: {} };
    const directLayer = registry.getParser('sflow')?.(directReader, directContext);
    expect(directLayer).toBeTruthy();
    expect(String(directContext.metadata.firstSampledPacket ?? '')).toContain('354');
    expect(decoded.layers.length).toBe(1);
    fuzzPrefixes(raw, 'sflow');
  });
});

// ---------------------------------------------------------------------------
// TWAMP / STAMP
// ---------------------------------------------------------------------------
function twampRequest112(): Uint8Array {
  return concatBytes(
    new Uint8Array([5, 4, 0, 0]), u32be(1), u32be(10), u16be(1234), u16be(4321),
    new Uint8Array([10, 0, 0, 1]), new Uint8Array(12),
    new Uint8Array([10, 0, 0, 2]), new Uint8Array(12),
    hexToBytes('00112233445566778899aabbccddeeff'),
    u32be(10),
    concatBytes(u32be(1700000000), u32be(0)),
    concatBytes(u32be(5), u32be(0)),
    u32be((46 << 24) >>> 0),
    new Uint8Array(8),
    hexToBytes('0102030405060708090a0b0c0d0e0f10'),
  );
}
function stopPdu(): Uint8Array {
  return concatBytes(new Uint8Array([3, 0]), u16be(0), u32be(5), new Uint8Array(8), hexToBytes('0102030405060708090a0b0c0d0e0f10'));
}

describe('TWAMP / STAMP fixes', () => {
  it('parses Request-TW-Session fields after SID in RFC 5357 order', () => {
    const payload = twampRequest112();
    expect(payload.length).toBe(112);
    const raw = tcp862(payload);
    const decoded = decodePacket(bytesToHex(raw));
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'TWAMP-Control');
    expect(layer.summary).toBe('TWAMP-Control Request-TW-Session');
    expect(findField(layer.fields, 'SID')).toMatchObject({ offset: 40 + 48, length: 16 });
    expect(findField(layer.fields, 'Padding Length')).toMatchObject({ value: 10, offset: 40 + 64, length: 4 });
    expect(findField(layer.fields, 'Start Time (NTP)')?.offset).toBe(40 + 68);
    expect(findField(layer.fields, 'Timeout (NTP)')?.offset).toBe(40 + 76);
    expect(findField(layer.fields, 'Type-P Descriptor')?.offset).toBe(40 + 84);
    expect(findField(layer.fields, 'DSCP')?.value).toBe(46);
    expect(findField(layer.fields, 'MBZ')).toMatchObject({ offset: 40 + 88, length: 8 });
    expect(findField(layer.fields, 'HMAC')).toMatchObject({ offset: 40 + 96, length: 16 });
    fuzzPrefixes(raw);
  });

  it('distinguishes Accept-Session from Server-Start even when SID byte 15 is non-zero', () => {
    const sid = hexToBytes('00112233445566778899aabbccddeeff');
    const accept = concatBytes(new Uint8Array([0, 0]), u16be(862), sid, new Uint8Array(12), hexToBytes('0102030405060708090a0b0c0d0e0f10'));
    const decAccept = decodePacket(bytesToHex(tcp862(accept)));
    assertBounds(decAccept);
    const acceptLayer = layerNamed(decAccept, 'TWAMP-Control');
    expect(acceptLayer.summary).toContain('Accept-Session');
    expect(findField(acceptLayer.fields, 'Port')?.value).toBe(862);
    expect(findField(acceptLayer.fields, 'SID')?.value).toBe(bytesToHex(sid));

    const serverStart = concatBytes(new Uint8Array(15), new Uint8Array([0]), hexToBytes('11111111111111111111111111111111'), concatBytes(u32be(1700000000), u32be(0)), new Uint8Array(8));
    const decStart = decodePacket(bytesToHex(tcp862(serverStart)));
    assertBounds(decStart);
    const startLayer = layerNamed(decStart, 'TWAMP-Control');
    expect(startLayer.summary).toContain('Server-Start');
    expect(findField(startLayer.fields, 'Server IV')?.value).toBe('11111111111111111111111111111111');
    fuzzPrefixes(tcp862(accept));
    fuzzPrefixes(tcp862(serverStart));
  });

  it('routes STAMP Session-Sender with SSID + extension TLV to STAMP and parses the TLV', () => {
    const stampPayload = concatBytes(
      u32be(1), concatBytes(u32be(1700000000), u32be(0)), u16be(0x8001), u16be(42),
      new Uint8Array(28), new Uint8Array([0, 1, 0, 4, 0, 0, 0, 0]),
    );
    expect(stampPayload.length).toBe(52);
    const auto = decodePacket(bytesToHex(udp862(stampPayload)));
    assertBounds(auto);
    const layer = layerNamed(auto, 'STAMP');
    expect(layer.docKey).toBe('cd_feature_stamp_message');
    expect(findField(layer.fields, 'Session-Sender Identifier (SSID)')?.value).toBe(42);
    expect(findField(layer.fields, 'STAMP Extra Padding TLV')).toBeDefined();
    const manual = decodePacket(bytesToHex(stampPayload), { startProtocol: 'stamp' });
    expect(layerNamed(manual, 'STAMP').docKey).toBe('cd_feature_stamp_message');
    fuzzPrefixes(udp862(stampPayload));
    fuzzPrefixes(stampPayload, 'stamp');
  });

  it('does not reject a TWAMP-Test Sender whose padding bytes 14-15 are non-zero', () => {
    const payload = concatBytes(u32be(100), concatBytes(u32be(1700000000), u32be(0)), u16be(0x8001), hexToBytes('aabbccdd'));
    const decoded = decodePacket(bytesToHex(udp862(payload)));
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'TWAMP-Test');
    expect(layer.docKey).toBe('cd_feature_twamp_message');
    expect(findField(layer.fields, 'Sender Packet Padding')?.value).toBe('aabbccdd');
    fuzzPrefixes(udp862(payload));
  });

  it('parses Eth-Trunk reflector micro-session IDs and authenticated TWAMP/STAMP trailers', () => {
    const reflector = concatBytes(
      u32be(100), concatBytes(u32be(1700000000), u32be(0)), u16be(0x8001), u16be(0),
      concatBytes(u32be(1700000001), u32be(0)), u32be(100), concatBytes(u32be(1700000000), u32be(0)),
      u16be(0x8001), u16be(0x0011), new Uint8Array([64, 0]), u16be(0x0022),
    );
    const decRef = decodePacket(bytesToHex(udp862(reflector)));
    assertBounds(decRef);
    const refLayer = layerNamed(decRef, 'TWAMP-Test');
    expect(findField(refLayer.fields, 'Sender Micro-session ID')?.value).toBe(0x0011);
    expect(findField(refLayer.fields, 'Reflector Micro-session ID')?.value).toBe(0x0022);

    const authSender = concatBytes(
      u32be(100), concatBytes(u32be(1700000000), u32be(0)), u16be(0x8001),
      new Uint8Array(74).fill(0xaa), new Uint8Array(16).fill(0x11),
    );
    expect(authSender.length).toBe(104);
    const decAuth = decodePacket(bytesToHex(udp862(authSender)));
    assertBounds(decAuth);
    const authLayer = layerNamed(decAuth, 'TWAMP-Test');
    expect(findField(authLayer.fields, 'HMAC')).toMatchObject({ offset: 28 + 88, length: 16, value: '11'.repeat(16) });

    const encryptedSender = concatBytes(
      u32be(100), concatBytes(u32be(1700000000), u32be(0)), u16be(0x8001),
      new Uint8Array(74).fill(0xaa), new Uint8Array(16).fill(0x22), new Uint8Array(16).fill(0x33),
    );
    expect(encryptedSender.length).toBe(120);
    const decEnc = decodePacket(bytesToHex(udp862(encryptedSender)));
    assertBounds(decEnc);
    const encLayer = layerNamed(decEnc, 'TWAMP-Test');
    expect(findField(encLayer.fields, 'IV')).toMatchObject({ offset: 28 + 88, length: 16, value: '22'.repeat(16) });
    expect(findField(encLayer.fields, 'HMAC')).toMatchObject({ offset: 28 + 104, length: 16, value: '33'.repeat(16) });

    const stampAuth = concatBytes(
      u32be(1), new Uint8Array(12), concatBytes(u32be(1700000000), u32be(0)), u16be(0x8001),
      new Uint8Array(70), new Uint8Array(16).fill(0x44),
    );
    expect(stampAuth.length).toBe(112);
    const decStampAuth = decodePacket(bytesToHex(udp862(stampAuth)));
    assertBounds(decStampAuth);
    const stampLayer = layerNamed(decStampAuth, 'STAMP');
    expect(stampLayer.summary).toContain('Authenticated Mode');
    expect(findField(stampLayer.fields, 'HMAC')).toMatchObject({ offset: 28 + 96, length: 16, value: '44'.repeat(16) });
    fuzzPrefixes(udp862(reflector));
    fuzzPrefixes(udp862(authSender));
    fuzzPrefixes(udp862(stampAuth));
  });

  it('walks two coalesced TWAMP-Control PDUs in one TCP segment', () => {
    const two = concatBytes(stopPdu(), stopPdu());
    expect(two.length).toBe(64);
    const decoded = decodePacket(bytesToHex(tcp862(two)));
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'TWAMP-Control');
    expect(layer.summary).toBe('TWAMP-Control Stop-Sessions, +1 coalesced PDU(s)');
    expect(findField(layer.fields, 'Command')).toMatchObject({ value: 3, offset: 40, length: 1 });
    const pdu2 = findField(layer.fields, 'TWAMP-Control PDU 2: Stop-Sessions');
    expect(pdu2).toBeDefined();
    expect(pdu2).toMatchObject({ offset: 72, length: 32 });
    expect(findField(pdu2?.children ?? [], 'Command')).toMatchObject({ value: 3, offset: 72, length: 1 });
    fuzzPrefixes(tcp862(two));
  });
});

// ---------------------------------------------------------------------------
// IFIT / IP FPM
// ---------------------------------------------------------------------------
describe('IFIT / IP FPM fixes', () => {
  it('marks IFIT FIEH Len=0 as malformed without consuming 4 extra bytes', () => {
    const fih = (0x12345 << 12) | (1 << 11) | (1 << 10) | (1 << 8) | 0x09;
    const fieh = (1 << 12) | (1 << 11) | (1 << 9) | (0 << 4);
    const inner = buildIPv4(1, new Uint8Array(8));
    const raw = concatBytes(u32be(fih >>> 0), u32be(fieh >>> 0), inner);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'ifit' });
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'IFIT');
    const fiehField = findField(layer.fields, 'Flow Instruction Extension Header (FIEH)');
    expect(fiehField).toBeDefined();
    expect(fiehField?.tags).toContain('Malformed');
    expect(fiehField?.displayValue).toContain('MALFORMED');
    expect(layer.headerLength).toBe(8);
    expect(layerNamed(decoded, 'IPv4').offset).toBe(8);
    fuzzPrefixes(raw, 'ifit');
  });

  it('dispatches IP FPM PDU types 0x01-0x05 as raw body and only parses 0x06 TLVs', () => {
    for (const pduType of [0x01, 0x02, 0x03, 0x04, 0x05]) {
      const body = concatBytes(u16be(0x0010), u16be(4), hexToBytes('deadbeef'));
      const raw = concatBytes(new Uint8Array([0x10, pduType]), u16be(12 + body.length), new Uint8Array([10, 1, 1, 1]), new Uint8Array([10, 1, 1, 2]), body);
      const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'ipfpm' });
      assertBounds(decoded);
      const layer = layerNamed(decoded, 'IP FPM');
      expect(allFields(layer.fields).some((f) => f.name === 'IP FPM TLV: Instance TLV')).toBe(false);
      const rawBody = allFields(layer.fields).find((f) => f.name.startsWith('PDU Body (Undefined Layout for '));
      expect(rawBody, 'pdu 0x' + pduType.toString(16)).toBeDefined();
      expect(rawBody?.value).toBe(bytesToHex(body));
      fuzzPrefixes(raw, 'ipfpm');
    }
    const tlvBody = concatBytes(
      u16be(0x00ff), u16be(4), hexToBytes('01020304'),
      u16be(0x0004), u16be(2), u16be(1),
      u16be(0x0004), u16be(2), u16be(2),
    );
    const tlvRaw = concatBytes(new Uint8Array([0x10, 0x06]), u16be(12 + tlvBody.length), new Uint8Array([10, 1, 1, 1]), new Uint8Array([10, 1, 1, 2]), tlvBody);
    const decodedTlv = decodePacket(bytesToHex(tlvRaw), { startProtocol: 'ipfpm' });
    assertBounds(decodedTlv);
    const layer = layerNamed(decodedTlv, 'IP FPM');
    expect(allFields(layer.fields).filter((f) => f.name === 'IP FPM TLV: Auth TLV')).toHaveLength(1);
    expect(findField(layer.fields, 'IP FPM TLV: Unknown TLV (0x00ff)')).toBeDefined();
    expect(findField(layer.fields, 'IP FPM TLV: Unknown TLV (0x0004)')).toBeDefined();
    expect(layer.summary).toContain('1 Auth TLV');
    fuzzPrefixes(tlvRaw, 'ipfpm');
  });
});

// ---------------------------------------------------------------------------
// NETCONF
// ---------------------------------------------------------------------------
const enc = new TextEncoder();
function netconfBytes(xml: string): Uint8Array {
  return concatBytes(enc.encode(xml), enc.encode(']]>]]>'));
}

describe('NETCONF fixes', () => {
  it('parses rpc-error error-app-tag/error-path and structured error-info/bad-element', () => {
    const xml = '<rpc-reply message-id="1"><rpc-error><error-type>application</error-type><error-tag>bad-element</error-tag><error-severity>error</error-severity><error-app-tag>app</error-app-tag><error-path>/nc:rpc/nc:edit-config</error-path><error-message>bad value</error-message><error-info><bad-element>vrfAny</bad-element></error-info></rpc-error></rpc-reply>';
    const raw = netconfBytes(xml);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netconf' });
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'NETCONF');
    expect(findField(layer.fields, 'RPC Error error-app-tag')?.value).toBe('app');
    expect(findField(layer.fields, 'RPC Error error-path')?.value).toBe('/nc:rpc/nc:edit-config');
    expect(allFields(layer.fields).filter((f) => f.name === 'RPC Error bad-element').map((f) => f.value)).toContain('vrfAny');
    const info = findField(layer.fields, 'RPC Error error-info');
    expect(info).toBeDefined();
    expect(info?.children?.some((c) => c.name === 'bad-element' && c.value === 'vrfAny')).toBe(true);
    fuzzPrefixes(raw, 'netconf');
  });

  it('parses edit-config target/default-operation/error-option/config structurally', () => {
    const xml = '<rpc message-id="101"><edit-config><target><running/></target><default-operation>merge</default-operation><error-option>rollback-on-error</error-option><config><top xmlns="urn:example"><interface><name>eth0</name></interface></top></config></edit-config></rpc>';
    const raw = netconfBytes(xml);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netconf' });
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'NETCONF');
    const target = findField(layer.fields, 'Edit-Config Target');
    expect(target).toBeDefined();
    expect(target?.children?.some((c) => c.name === 'running')).toBe(true);
    expect(findField(layer.fields, 'Edit-Config Default Operation')?.value).toBe('merge');
    expect(findField(layer.fields, 'Edit-Config Error Option')?.value).toBe('rollback-on-error');
    const config = findField(layer.fields, 'Edit-Config Config');
    expect(config).toBeDefined();
    expect(findField(config?.children ?? [], 'name')?.value).toBe('eth0');
    fuzzPrefixes(raw, 'netconf');
  });

  it('parses notification eventTime and event content node tree', () => {
    const xml = '<notification xmlns="urn:ietf:params:xml:ns:netconf:notification:1.0"><eventTime>2024-01-01T00:00:00Z</eventTime><linkDown xmlns="urn:example"><interface>eth0</interface><adminStatus>down</adminStatus></linkDown></notification>';
    const raw = netconfBytes(xml);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netconf' });
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'NETCONF');
    expect(findField(layer.fields, 'Notification Event Time')?.value).toBe('2024-01-01T00:00:00Z');
    const event = findField(layer.fields, 'Notification Event: linkDown');
    expect(event).toBeDefined();
    expect(findField(event?.children ?? [], 'linkDown')).toBeDefined();
    expect(findField(event?.children ?? [], 'interface')?.value).toBe('eth0');
    expect(findField(event?.children ?? [], 'adminStatus')?.value).toBe('down');
    fuzzPrefixes(raw, 'netconf');
  });
});

// ---------------------------------------------------------------------------
// Re-audit telemetry fixes
// ---------------------------------------------------------------------------

describe('re-audit telemetry fixes', () => {
  it('decodes NetStream v9 Huawei template-range FlowSets and marks truncated FlowSets', () => {
    const tpl = concatBytes(u16be(256), u16be(1), u16be(8), u16be(4));
    const set = concatBytes(u16be(2), u16be(4 + tpl.length), tpl);
    const decoded = decodePacket(bytesToHex(concatBytes(nsV9Header(1), set)), { startProtocol: 'netstream' });
    assertBounds(decoded);
    const layer = layerNamed(decoded, 'NetStream v9');
    const hwSet = layer.fields.find((field) => field.name === 'Huawei Template FlowSet (ID 2)');
    expect(hwSet).toBeDefined();
    expect(hwSet?.children?.some((child) => child.name === 'Template 256')).toBe(true);

    const truncRaw = concatBytes(nsV9Header(1), u16be(2), u16be(40), tpl);
    const truncDecoded = decodePacket(bytesToHex(truncRaw), { startProtocol: 'netstream' });
    assertBounds(truncDecoded);
    const truncLayer = layerNamed(truncDecoded, 'NetStream v9');
    const truncSet = truncLayer.fields.find((field) => field.name === 'Huawei Template FlowSet (ID 2)');
    expect(truncSet?.tags ?? []).toContain('Truncated');
    expect(truncLayer.truncated).toBe(true);
  });

  it('decodes authenticated STAMP with TLVs, defers plain 44B reflector and coalesces Start-Ack PDUs', () => {
    const base = new Uint8Array(96);
    base.set(u32be(1), 0);
    base.set(u32be(1700000000), 16);
    base.set(u32be(0), 20);
    base.set([0x80, 0x01], 24);
    base.set(u16be(0x1234), 26);
    const stampPayload = concatBytes(
      base,
      new Uint8Array(16).fill(0x44),
      new Uint8Array([0, 1, 0, 4, 0, 0, 0, 0]),
    );
    expect(stampPayload.length).toBe(120);
    const stampDecoded = decodePacket(bytesToHex(udp862(stampPayload)));
    assertBounds(stampDecoded);
    const stampLayer = layerNamed(stampDecoded, 'STAMP');
    expect(stampLayer.summary).toContain('Authenticated Mode');
    expect(findField(stampLayer.fields, 'Session-Sender Identifier (SSID)')?.value).toBe(0x1234);
    expect(findField(stampLayer.fields, 'HMAC')).toMatchObject({ offset: 28 + 96, length: 16, value: '44'.repeat(16) });
    expect(findField(stampLayer.fields, 'STAMP Extra Padding TLV')).toBeDefined();

    const reflector = new Uint8Array(44);
    reflector.set(u32be(7), 0);
    reflector.set(u32be(1700000000), 4);
    reflector.set([0x80, 0x01], 12);
    reflector.set(u16be(42), 14);
    reflector.set(u32be(1700000001), 16);
    reflector.set(u32be(7), 24);
    reflector.set(u32be(1700000000), 28);
    reflector.set([0x80, 0x01], 36);
    reflector[40] = 64;
    const refDecoded = decodePacket(bytesToHex(udp862(reflector)));
    assertBounds(refDecoded);
    const refLayer = layerNamed(refDecoded, 'STAMP');
    expect(refLayer.summary).toContain('Session-Reflector');
    expect(findField(refLayer.fields, 'Sender TTL')?.value).toBe(64);

    const startAck = new Uint8Array(32);
    const stopDecoded = decodePacket(bytesToHex(tcp862(concatBytes(startAck, stopPdu()))));
    assertBounds(stopDecoded);
    const stopLayer = layerNamed(stopDecoded, 'TWAMP-Control');
    expect(stopLayer.summary).toContain('Start-Ack');
    expect(stopLayer.summary).toContain('coalesced PDU');
    const pdu2Stop = allFields(stopLayer.fields).find((field) => field.name.startsWith('TWAMP-Control PDU 2:'));
    expect(pdu2Stop?.name).toContain('Stop-Sessions');
    expect(pdu2Stop?.length).toBe(32);

    const acceptSession = concatBytes(
      new Uint8Array([0, 0]), u16be(862),
      hexToBytes('00112233445566778899aabbccddeeff'),
      new Uint8Array(12), new Uint8Array(16).fill(0x11),
    );
    const acceptDecoded = decodePacket(bytesToHex(tcp862(concatBytes(startAck, acceptSession))));
    assertBounds(acceptDecoded);
    const acceptLayer = layerNamed(acceptDecoded, 'TWAMP-Control');
    expect(acceptLayer.summary).toContain('Start-Ack');
    const pdu2Accept = allFields(acceptLayer.fields).find((field) => field.name.startsWith('TWAMP-Control PDU 2:'));
    expect(pdu2Accept?.name).toContain('Accept-Session');
    expect(pdu2Accept?.length).toBe(48);
  });

  it('tags truncated IFIT FIEH extensions and anchors sFlow samples after the IPv6 agent header', () => {
    const fih = (0x12345 << 12) | (1 << 11) | (1 << 10) | (1 << 8) | 0x09;
    const fieh = (1 << 12) | (1 << 11) | (1 << 9) | (6 << 4);
    const ifitDecoded = decodePacket(bytesToHex(concatBytes(u32be(fih >>> 0), u32be(fieh >>> 0))), { startProtocol: 'ifit' });
    assertBounds(ifitDecoded);
    const ifitLayer = layerNamed(ifitDecoded, 'IFIT');
    const fiehField = findField(ifitLayer.fields, 'Flow Instruction Extension Header (FIEH)');
    expect(fiehField?.tags ?? []).toContain('Truncated');
    expect(ifitLayer.truncated).toBe(true);

    const sflowIpv6 = concatBytes(
      u32be(5), u32be(2), hexToBytes('20010db8000000000000000000000001'),
      u32be(0), u32be(1), u32be(1000), u32be(0),
    );
    const sflowDecoded = decodePacket(bytesToHex(sflowIpv6), { startProtocol: 'sflow' });
    assertBounds(sflowDecoded);
    const sflowLayer = layerNamed(sflowDecoded, 'sFlow');
    expect(findField(sflowLayer.fields, 'Agent Address')?.value).toBe('2001:db8::1');
    const samples = findField(sflowLayer.fields, 'sFlow Samples');
    expect(samples).toMatchObject({ offset: 40, length: 0 });
    const shortDecoded = decodePacket(bytesToHex(sflowIpv6.subarray(0, 36)), { startProtocol: 'sflow' });
    assertBounds(shortDecoded);
    expect(shortDecoded.layers.some((layer) => layer.protocol === 'sFlow')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// All curated samples stay decodable with valid bounds
// ---------------------------------------------------------------------------
describe('SAMPLE_PACKETS compatibility', () => {
  it('decodes every curated sample without errors or out-of-bounds fields', () => {
    for (const sample of SAMPLE_PACKETS) {
      const decoded = decodePacket(sample.hex, sample.startProtocol ? { startProtocol: sample.startProtocol } : undefined);
      expect(decoded.error, sample.id).toBeFalsy();
      expect(decoded.layers.length, sample.id).toBeGreaterThanOrEqual(1);
      assertBounds(decoded);
    }
  });
});
