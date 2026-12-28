// frontend/src/features/packet-decoder/__tests__/audit_app_fixes.test.ts
// Regression coverage for the application-layer audit fixes:
//   - netstream.ts: v9 / IPFIX Data FlowSet multi-record decoding + padding
//   - l2tp.ts: L2TPv3-over-UDP Reserved(2B) consumed before Session ID
//   - twamp.ts: Stop-Sessions wire layout + Request-TW-Session routing
import { describe, expect, it } from 'vitest';
import {
  bytesToHex,
  calculateChecksum16,
  calculateIPv4PseudoChecksum,
  decodePacket,
  hexToBytes,
} from '../engine';
import type { DecodedPacket, ParsedField } from '../engine';
import '../parsers';

// ---------------------------------------------------------------------------
// Wire builders (same helpers as parsers_phase3.test.ts)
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

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

function findField(fields: ParsedField[], predicate: (field: ParsedField) => boolean): ParsedField | undefined {
  for (const field of fields) {
    if (predicate(field)) return field;
    if (field.children) {
      const hit = findField(field.children, predicate);
      if (hit) return hit;
    }
  }
  return undefined;
}

/** Every layer and field must stay inside the captured raw bytes. */
function assertBounds(decoded: DecodedPacket): void {
  const checkFields = (fields: ParsedField[], label: string): void => {
    for (const field of fields) {
      expect(Number.isFinite(field.offset), `${label} > ${field.name} offset`).toBe(true);
      expect(Number.isFinite(field.length), `${label} > ${field.name} length`).toBe(true);
      expect(field.offset, `${label} > ${field.name} offset >= 0`).toBeGreaterThanOrEqual(0);
      expect(field.length, `${label} > ${field.name} length >= 0`).toBeGreaterThanOrEqual(0);
      expect(field.offset + field.length, `${label} > ${field.name} end <= raw`).toBeLessThanOrEqual(decoded.rawBytes.length);
      if (field.children) checkFields(field.children, `${label} > ${field.name}`);
    }
  };
  for (const layer of decoded.layers) {
    expect(layer.offset, `${layer.protocol} offset >= 0`).toBeGreaterThanOrEqual(0);
    expect(layer.length, `${layer.protocol} length >= 0`).toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, `${layer.protocol} end <= raw`).toBeLessThanOrEqual(decoded.rawBytes.length);
    checkFields(layer.fields, layer.protocol);
  }
}

// ---------------------------------------------------------------------------
// 1. NetStream v9 / IPFIX Data FlowSet multi-record decoding
// ---------------------------------------------------------------------------

function v9Header(flowSetCount: number): Uint8Array {
  // RFC 3954 / Huawei cd_feature_netstream_message_format_v9: 20-byte header
  // (Version 2B + Count 2B + SysUptime 4B + Unix Secs 4B + Sequence 4B + Source ID 4B).
  return concatBytes(u16be(9), u16be(flowSetCount), u32be(1000), u32be(1700000000), u32be(7), u32be(1));
}

function ipfixHeader(totalLen: number): Uint8Array {
  return concatBytes(u16be(10), u16be(totalLen), u32be(1700000000), u32be(7), u32be(1));
}

/** One-template FlowSet: 4B set header + 4B template header + 4B field spec. */
function templateSet(setId: number, templateId: number, fieldType: number, fieldLen: number): Uint8Array {
  return concatBytes(u16be(setId), u16be(12), u16be(templateId), u16be(1), u16be(fieldType), u16be(fieldLen));
}

describe('audit fix: netstream multi-record Data FlowSets', () => {
  it('v9 decodes both records of a Data FlowSet with exact offsets/lengths', () => {
    // 20B v9 header + 12B Template FlowSet (1 field, IPv4 src, 4B) +
    // 12B Data FlowSet (2 records x 4B) = 44B; the set is already 4B-aligned
    // so there is no FlowSet padding.
    const raw = concatBytes(
      v9Header(2),
      templateSet(0, 256, 8, 4),
      u16be(256), u16be(12), hexToBytes('0a000001'), hexToBytes('0a000002'),
    );
    expect(raw.length).toBe(44);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netstream' });
    assertBounds(decoded);
    const layer = decoded.layers[0]!;
    expect(layer.protocol).toBe('NetStream v9');
    expect(layer.docKey).toBe('cd_feature_netstream_message_format_v9');
    const flowSet = findField(layer.fields, (field) => field.name === 'Data FlowSet (ID 256)');
    expect(flowSet).toBeDefined();
    const children = flowSet!.children ?? [];
    const records = children.filter((child) => child.name.startsWith('Data Record'));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ name: 'Data Record 1', offset: 36, length: 4 });
    expect(records[1]).toMatchObject({ name: 'Data Record 2', offset: 40, length: 4 });
    expect(records[0]!.children?.[0]).toMatchObject({ name: 'IPV4_SRC_ADDR', value: '10.0.0.1', offset: 36, length: 4 });
    expect(records[1]!.children?.[0]).toMatchObject({ name: 'IPV4_SRC_ADDR', value: '10.0.0.2', offset: 40, length: 4 });
    // The whole set is covered by records: nothing should be mislabelled padding.
    expect(children.some((child) => child.name === 'FlowSet Padding')).toBe(false);

    // Truncated prefixes must never leave a field/layer past the capture end.
    for (let len = 1; len < raw.length; len++) {
      assertBounds(decodePacket(bytesToHex(raw.subarray(0, len)), { startProtocol: 'netstream' }));
    }
  });

  it('v9 reports trailing bytes shorter than one record as FlowSet Padding', () => {
    // 1 field x 3B -> 2 records (6B) + 2B padding = 8B body, 12B set.
    const raw = concatBytes(
      v9Header(2),
      templateSet(0, 257, 4, 3),
      u16be(257), u16be(12), hexToBytes('010203'), hexToBytes('040506'), new Uint8Array(2),
    );
    expect(raw.length).toBe(44);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netstream' });
    assertBounds(decoded);
    const flowSet = findField(decoded.layers[0]!.fields, (field) => field.name === 'Data FlowSet (ID 257)');
    expect(flowSet).toBeDefined();
    const children = flowSet!.children ?? [];
    const records = children.filter((child) => child.name.startsWith('Data Record'));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ offset: 36, length: 3 });
    expect(records[1]).toMatchObject({ offset: 39, length: 3 });
    const padding = children.find((child) => child.name === 'FlowSet Padding');
    expect(padding).toMatchObject({ offset: 42, length: 2, value: '0000' });
  });

  it('IPFIX decodes both records of a Data FlowSet with exact offsets/lengths', () => {
    // 16B IPFIX header + 12B Template Set (ID 2) + 12B Data Set (ID 256) = 40B.
    const raw = concatBytes(
      ipfixHeader(40),
      templateSet(2, 256, 8, 4),
      u16be(256), u16be(12), hexToBytes('0a000001'), hexToBytes('0a000002'),
    );
    expect(raw.length).toBe(40);
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netstream' });
    assertBounds(decoded);
    const layer = decoded.layers[0]!;
    expect(layer.protocol).toBe('IPFIX (v10)');
    expect(layer.docKey).toBe('cd_feature_netstream_message_format_ipfix');
    expect(layer.length).toBe(40);
    const flowSet = findField(layer.fields, (field) => field.name === 'Data FlowSet (ID 256)');
    expect(flowSet).toBeDefined();
    expect(flowSet).toMatchObject({ offset: 28, length: 12 });
    const children = flowSet!.children ?? [];
    const records = children.filter((child) => child.name.startsWith('Data Record'));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ offset: 32, length: 4 });
    expect(records[1]).toMatchObject({ offset: 36, length: 4 });
    expect(records[0]!.children?.[0]).toMatchObject({ name: 'IPV4_SRC_ADDR', value: '10.0.0.1', offset: 32, length: 4 });
    expect(records[1]!.children?.[0]).toMatchObject({ name: 'IPV4_SRC_ADDR', value: '10.0.0.2', offset: 36, length: 4 });
    expect(children.some((child) => child.name === 'FlowSet Padding')).toBe(false);

    for (let len = 1; len < raw.length; len++) {
      assertBounds(decodePacket(bytesToHex(raw.subarray(0, len)), { startProtocol: 'netstream' }));
    }
  });

  it('IPFIX reports trailing bytes shorter than one record as FlowSet Padding', () => {
    const raw = concatBytes(
      ipfixHeader(40),
      templateSet(2, 257, 4, 3),
      u16be(257), u16be(12), hexToBytes('010203'), hexToBytes('040506'), new Uint8Array(2),
    );
    const decoded = decodePacket(bytesToHex(raw), { startProtocol: 'netstream' });
    assertBounds(decoded);
    const flowSet = findField(decoded.layers[0]!.fields, (field) => field.name === 'Data FlowSet (ID 257)');
    const children = flowSet?.children ?? [];
    const records = children.filter((child) => child.name.startsWith('Data Record'));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ offset: 32, length: 3 });
    expect(records[1]).toMatchObject({ offset: 35, length: 3 });
    expect(children.find((child) => child.name === 'FlowSet Padding')).toMatchObject({ offset: 38, length: 2, value: '0000' });
  });
});

// ---------------------------------------------------------------------------
// 2. L2TPv3-over-UDP data path: Reserved(2B) before Session ID(4B)
// ---------------------------------------------------------------------------

describe('audit fix: L2TPv3-over-UDP data header', () => {
  it('consumes Reserved before Session ID and keeps payload at +8', () => {
    // Flags=0x0003 (T=0, Ver=3) | Reserved=0000 | Session ID=42 | payload DEADBEEF.
    const l2tp = concatBytes(u16be(0x0003), u16be(0), u32be(42), hexToBytes('deadbeef'));
    expect(l2tp.length).toBe(12);
    const raw = buildIPv4(17, buildUDP(1701, 1701, l2tp));
    expect(raw.length).toBe(40);
    const decoded = decodePacket(bytesToHex(raw));
    assertBounds(decoded);
    const layer = decoded.layers[2]!;
    expect(layer.protocol).toBe('L2TPv3 Data (over UDP)');
    expect(layer.docKey).toBe('cd_feature_l2tp-message_format');
    // Layer covers exactly the 12B L2TP payload: 28..39 inside a 40B frame.
    expect(layer.offset).toBe(28);
    expect(layer.length).toBe(12);
    expect(layer.headerLength).toBe(8);
    expect(layer.offset + layer.length).toBe(raw.length);
    expect(layer.payloadOffset).toBe(36);
    expect(bytesToHex(layer.payload ?? new Uint8Array(0))).toBe('deadbeef');

    const reserved = layer.fields.find((field) => field.name === 'Reserved');
    expect(reserved).toMatchObject({ value: 0, offset: 30, length: 2 });
    expect(reserved?.displayValue).toContain('0x0000');
    const sessionId = layer.fields.find((field) => field.name === 'Session ID');
    expect(sessionId).toMatchObject({ value: 42, offset: 32, length: 4 });
    expect(sessionId?.displayValue).toBe('42 (0x0000002a)');
    expect(layer.summary).toContain('Session ID 42');
    expect(layer.summary).toContain('4 bytes payload');
  });

  it('stays bounds-safe for every truncated L2TPv3-over-UDP prefix', () => {
    const l2tp = concatBytes(u16be(0x0003), u16be(0), u32be(42), hexToBytes('deadbeef'));
    for (let len = 1; len <= l2tp.length; len++) {
      const decoded = decodePacket(bytesToHex(l2tp.subarray(0, len)), { startProtocol: 'l2tp' });
      assertBounds(decoded);
    }
    // Partial Session ID prefixes (Reserved consumed, <4B Session ID left) must
    // not emit an L2TP layer with an out-of-range payload.
    for (const len of [4, 5, 6, 7]) {
      const decoded = decodePacket(bytesToHex(l2tp.subarray(0, len)), { startProtocol: 'l2tp' });
      expect(decoded.layers.some((layer) => layer.protocol === 'L2TPv3 Data (over UDP)')).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. TWAMP-Control: Stop-Sessions layout + Request-TW-Session routing
// ---------------------------------------------------------------------------

function twampPdu(payload: Uint8Array): Uint8Array {
  return buildIPv4(6, buildTCP(862, 50000, payload));
}

/** TCP payload starts at 20 (IPv4) + 20 (TCP) = 40 in these fixtures. */
const TWAMP_START = 40;

describe('audit fix: TWAMP-Control Stop-Sessions wire layout', () => {
  it('reads Accept at byte 1 and Number of Sessions at byte 4 (RFC 5357 §3.8)', () => {
    // Command=3 | Accept=0 | MBZ(2) | Sessions=5 | MBZ(8) | HMAC(16) = 32B.
    const stop = new Uint8Array(32);
    stop[0] = 3;
    stop[1] = 0;
    stop.set(u32be(5), 4);
    stop.set(hexToBytes('0102030405060708090a0b0c0d0e0f10'), 16);
    const raw = twampPdu(stop);
    expect(raw.length).toBe(TWAMP_START + 32);
    const decoded = decodePacket(bytesToHex(raw));
    assertBounds(decoded);
    const layer = decoded.layers[2]!;
    expect(layer.protocol).toBe('TWAMP-Control');
    expect(layer.docKey).toBe('cd_feature_twamp_message');
    expect(layer.summary).toBe('TWAMP-Control Stop-Sessions');
    expect(layer.offset).toBe(TWAMP_START);
    expect(layer.length).toBe(32);
    expect(layer.headerLength).toBe(32);
    expect(layer.offset + layer.length).toBe(raw.length);

    const command = layer.fields.find((field) => field.name === 'Command');
    expect(command).toMatchObject({ value: 3, offset: TWAMP_START, length: 1 });
    expect(command?.displayValue).toContain('Stop-Sessions');
    const accept = layer.fields.find((field) => field.name === 'Accept');
    expect(accept).toMatchObject({ value: 0, offset: TWAMP_START + 1, length: 1 });
    const sessions = layer.fields.find((field) => field.name === 'Number of Sessions');
    expect(sessions).toMatchObject({ value: 5, offset: TWAMP_START + 4, length: 4 });
    const mbzFields = layer.fields.filter((field) => field.name === 'MBZ');
    expect(mbzFields).toHaveLength(2);
    expect(mbzFields[0]).toMatchObject({ offset: TWAMP_START + 2, length: 2, value: 0 });
    expect(mbzFields[1]).toMatchObject({ offset: TWAMP_START + 8, length: 8 });
    const hmac = layer.fields.find((field) => field.name === 'HMAC');
    expect(hmac).toMatchObject({
      offset: TWAMP_START + 16,
      length: 16,
      value: '0102030405060708090a0b0c0d0e0f10',
    });
  });
});

describe('audit fix: TWAMP-Control Request-TW-Session routing', () => {
  it('routes a normal 112B cmd=5 PDU to Request-TW-Session', () => {
    const req = new Uint8Array(112);
    req[0] = 5; // Command = Request-TW-Session
    req[1] = 4; // IPVN = IPv4
    req.set(u16be(1234), 12); // Sender Port
    req.set(u16be(4321), 14); // Receiver Port
    req.set([10, 0, 0, 1], 16); // Sender Address
    req.set([10, 0, 0, 2], 32); // Receiver Address
    const raw = twampPdu(req);
    expect(raw.length).toBe(TWAMP_START + 112);
    const decoded = decodePacket(bytesToHex(raw));
    assertBounds(decoded);
    const layer = decoded.layers[2]!;
    expect(layer.protocol).toBe('TWAMP-Control');
    expect(layer.summary).toBe('TWAMP-Control Request-TW-Session');
    expect(layer.offset).toBe(TWAMP_START);
    expect(layer.length).toBe(112);
    expect(layer.offset + layer.length).toBe(raw.length);
    const command = layer.fields.find((field) => field.name === 'Command');
    expect(command).toMatchObject({ value: 5, offset: TWAMP_START, length: 1 });
    expect(command?.displayValue).toContain('Request-TW-Session');
    expect(layer.fields.find((field) => field.name === 'Sender Port')).toMatchObject({ value: 1234, offset: TWAMP_START + 12, length: 2 });
    expect(layer.fields.find((field) => field.name === 'Receiver Port')).toMatchObject({ value: 4321, offset: TWAMP_START + 14, length: 2 });
    expect(layer.fields.find((field) => field.name === 'Sender Address')).toMatchObject({ value: '10.0.0.1', offset: TWAMP_START + 16, length: 16 });
    expect(layer.fields.find((field) => field.name === 'Receiver Address')).toMatchObject({ value: '10.0.0.2', offset: TWAMP_START + 32, length: 16 });
  });

  it('does not let connection-setup/Start-Stop branches steal cmd=5 at 48/64/164 bytes', () => {
    for (const len of [48, 64, 164]) {
      const pdu = new Uint8Array(len);
      pdu[0] = 5;
      const decoded = decodePacket(bytesToHex(twampPdu(pdu)));
      assertBounds(decoded);
      const layer = decoded.layers[2]!;
      expect(layer.protocol, `len=${len}`).toBe('TWAMP-Control');
      expect(layer.summary, `len=${len}`).toBe('TWAMP-Control Request-TW-Session');
      expect(layer.length, `len=${len}`).toBe(len);
      expect(layer.fields.find((field) => field.name === 'Command'), `len=${len}`).toMatchObject({ value: 5 });
      expect(layer.fields.find((field) => field.name === 'Command')?.displayValue, `len=${len}`).toContain('Request-TW-Session');
    }
  });

  it('keeps 32B cmd=5 on the existing Start-Ack semantics and preserves setup PDUs', () => {
    // 32B cmd=5: byte 0 is interpreted as the Start-Ack Accept field.
    const startAck = new Uint8Array(32);
    startAck[0] = 5;
    const decAck = decodePacket(bytesToHex(twampPdu(startAck)));
    assertBounds(decAck);
    expect(decAck.layers[2]?.summary).toBe('TWAMP-Control Start-Ack (Accept)');
    expect(decAck.layers[2]?.fields.find((field) => field.name === 'Accept')).toMatchObject({ value: 5, offset: TWAMP_START, length: 1 });

    // Connection-setup PDUs keep their length-based routing (first byte = 0).
    const greeting = new Uint8Array(64);
    greeting.set(u32be(1), 12);
    const decGreeting = decodePacket(bytesToHex(twampPdu(greeting)));
    assertBounds(decGreeting);
    expect(decGreeting.layers[2]?.summary).toContain('Server Greeting');

    const setUpResponse = new Uint8Array(164);
    setUpResponse.set(u32be(1), 0);
    const decSetUp = decodePacket(bytesToHex(twampPdu(setUpResponse)));
    assertBounds(decSetUp);
    expect(decSetUp.layers[2]?.summary).toContain('Set-Up-Response');

    const serverStart = new Uint8Array(48);
    const decServerStart = decodePacket(bytesToHex(twampPdu(serverStart)));
    assertBounds(decServerStart);
    expect(decServerStart.layers[2]?.summary).toContain('Server-Start');
  });
});
