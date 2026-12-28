import { describe, expect, it } from 'vitest';
import { PacketReader } from '../PacketReader';
import { convertASN1ToFields, decodeOID, decodeSignedInteger, getASN1TypeName, parseASN1, parseNestedBER } from '../asn1';
import { decodePacket, START_PROTOCOL_OPTIONS } from '../decoder';
import { detectInitialProtocol } from '../detector';
import { registry } from '../registry';
import type { ParseContext, ProtocolParserFunc } from '../types';
import {
  bytesToHex,
  bytesToIPv6,
  bytesToMac,
  bytesToNtpTime,
  bytesToPtpTime,
  calculateChecksum16,
  calculateCRC32c,
  calculateIPv4PseudoChecksum,
  extractHexFromInput,
  hexToBytes,
  sanitizeHexString,
  toHex,
} from '../utils';
import '../../parsers/link/linuxSll';
import '../../parsers/link/ieee80211';
import { sanitizeDocHtml } from '../../utils/sanitizeDocHtml';
import { PROTOCOL_DOC_KEY_MAP, resolveDocKeyForLayer } from '../../utils/docFallback';
import type { PcapFrame } from '@/shared/api/packetDecoder';

const bytes = (hex: string): Uint8Array => hexToBytes(hex);

function macOctets(text: string): number[] {
  return text.split(':').map((part) => parseInt(part, 16));
}

function ethFrame(dstMac: string, srcMac: string, etherType: number, innerHex: string): Uint8Array {
  const frame: number[] = [
    ...macOctets(dstMac),
    ...macOctets(srcMac),
    (etherType >> 8) & 0xff,
    etherType & 0xff,
    ...bytes(innerHex),
  ];
  return new Uint8Array(frame);
}

function ipv4TcpPacket(payloadHex: string): string {
  const payload = bytes(payloadHex);
  const totalLen = 40 + payload.length;
  const header: number[] = [
    0x45, 0x00, (totalLen >> 8) & 0xff, totalLen & 0xff,
    0x1c, 0x46, 0x40, 0x00, 0x40, 0x06, 0x00, 0x00,
    0x0a, 0x00, 0x00, 0x01, 0xc0, 0xa8, 0x00, 0x01,
  ];
  const sum = calculateChecksum16(new Uint8Array(header));
  header[10] = (sum >> 8) & 0xff;
  header[11] = sum & 0xff;
  const tcp: number[] = [
    0xc0, 0x00, 0x00, 0xb3, 0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x02, 0x50, 0x02, 0x71, 0x10, 0x00, 0x00, 0x00, 0x00,
  ];
  return bytesToHex(new Uint8Array([...header, ...tcp, ...payload]));
}

const emptyContext = (): ParseContext => ({
  rawBytes: new Uint8Array(0),
  currentOffset: 0,
  layers: [],
  metadata: {},
});

// ---------------------------------------------------------------------
// extractHexFromInput
// ---------------------------------------------------------------------

describe('extractHexFromInput', () => {
  it('parses continuous hex', () => {
    const r = extractHexFromInput('4500003C1C464000');
    expect(r.hex).toBe('4500003c1c464000');
    expect(r.detectedFormat).toBe('continuous-hex');
    expect(r.warnings).toEqual([]);
  });

  it('parses separated hex (colon / hyphen / 0x) without corruption', () => {
    expect(extractHexFromInput('45:00:00:3c').hex).toBe('4500003c');
    expect(extractHexFromInput('45-00-00-3c').hex).toBe('4500003c');
    expect(extractHexFromInput('0x45, 0x00, 0x1c, 0x46').hex).toBe('45001c46');
  });

  it('never strips the first word of 16-bit grouped hex', () => {
    const r = extractHexFromInput('4500 003c 1c46 4000\n4006 0000 c0a8 0102');
    expect(r.hex).toBe('4500003c1c46400040060000c0a80102');
  });

  it('never strips the first word of 32-bit grouped hex', () => {
    const r = extractHexFromInput('4500003c 1c464000\n40060000 c0a80102');
    expect(r.hex).toBe('4500003c1c46400040060000c0a80102');
  });

  it('parses Wireshark hexdumps and never absorbs the ASCII sidebar', () => {
    const dump = [
      '0000  00 05 00 00 11 22 00 11  22 33 44 55 66 77 88 99   0123456789abcdef',
      '0010  45 00 00 28 1c 46 40 00  40 06 00 00 c0 a8 01 02   dead cafe beef 1c00',
    ].join("\n");
    const r = extractHexFromInput(dump);
    expect(r.detectedFormat).toBe('wireshark-hexdump');
    expect(r.hex).toBe('00050000112200112233445566778899' + '450000281c46400040060000c0a80102');
    expect(r.hex.includes('dead')).toBe(false);
    expect(r.hex.includes('cafe')).toBe(false);
  });

  it('parses hexdump -C style output (2-space gap, pipe ASCII)', () => {
    const dump = [
      '00000000  30 31 32 33 34 35 36 37  38 39 61 62 63 64 65 66  |0123456789abcdef|',
      '00000010  01 02 03 04 05 06 07 08  09 0a 0b 0c 0d 0e 0f 10  |................|',
    ].join("\n");
    const r = extractHexFromInput(dump);
    expect(r.hex.length).toBe(64);
    expect(r.hex.startsWith('3031323334353637')).toBe(true);
    expect(r.hex.endsWith('0f10')).toBe(true);
  });

  it('parses tcpdump -xx dumps with optional leading whitespace', () => {
    const dump = [
      '   0x0000:  4500 003c 1c46 4000 4006 0000 c0a8 0102',
      '   0x0010:  0a00 0001 0a00 0002 0800 0000 0000 0000',
    ].join("\n");
    const r = extractHexFromInput(dump);
    expect(r.detectedFormat).toBe('tcpdump-hexdump');
    expect(r.hex).toBe('4500003c1c46400040060000c0a80102' + '0a0000010a0000020800000000000000');
  });

  it('parses Huawei VRP bracket and colon dumps', () => {
    const bracket = extractHexFromInput(
      '[0000] 00 11 22 33 44 55 66 77 88 99 aa bb cc dd ee ff\n[0010] 01 02 03 04 05 06 07 08 09 0a 0b 0c 0d 0e 0f 10',
    );
    expect(bracket.detectedFormat).toBe('huawei-vrp-hexdump');
    expect(bracket.hex).toBe('00112233445566778899aabbccddeeff' + '0102030405060708090a0b0c0d0e0f10');

    const colon = extractHexFromInput(
      '0000: 0011 2233 4455 6677 8899 aabb ccdd eeff\n0010: 0102 0304 0506 0708 090a 0b0c 0d0e 0f10',
    );
    expect(colon.hex).toBe('00112233445566778899aabbccddeeff' + '0102030405060708090a0b0c0d0e0f10');
  });

  it('parses C arrays across lines', () => {
    const r = extractHexFromInput('0x45, 0x00, 0x00, 0x3c,\n0x1c, 0x46,');
    expect(r.detectedFormat).toBe('c-array');
    expect(r.hex).toBe('4500003c1c46');
  });

  it('warns on odd-length hex', () => {
    const r = extractHexFromInput('4500 3');
    expect(r.hex).toBe('45003');
    expect(r.warnings.length).toBe(1);
  });

  it('sanitizeHexString delegates to extractHexFromInput', () => {
    expect(sanitizeHexString('4500 003c')).toBe('4500003c');
    expect(sanitizeHexString('')).toBe('');
  });

  it('hexToBytes pads odd nibbles', () => {
    expect(Array.from(hexToBytes('45003'))).toEqual([0x45, 0x00, 0x30]);
  });
});

// ---------------------------------------------------------------------
// byte formatting helpers
// ---------------------------------------------------------------------

describe('byte formatting helpers', () => {
  it('bytesToMac formats and flags incomplete values', () => {
    expect(bytesToMac(new Uint8Array([0, 5, 0, 0, 0x11, 0x22]))).toBe('00:05:00:00:11:22');
    expect(bytesToMac(new Uint8Array([0, 5]))).toBe('00:05 (incomplete)');
  });

  it('bytesToIPv6 applies RFC 5952 zero compression', () => {
    expect(bytesToIPv6(bytes('20010db8000000000000000000000001'))).toBe('2001:db8::1');
    expect(bytesToIPv6(new Uint8Array(16))).toBe('::');
    expect(bytesToIPv6(bytes('00000001000000000000000000000001'))).toBe('0:1::1');
    expect(bytesToIPv6(bytes('00000000000100000000000000000001'))).toBe('0:0:1::1');
    expect(bytesToIPv6(bytes('20010db8000000010000000000000001'))).toBe('2001:db8:0:1::1');
    expect(bytesToIPv6(new Uint8Array([0x20, 0x01]))).toBe('2001 (incomplete)');
  });

  it('bytesToNtpTime converts the NTP epoch', () => {
    const ntpDelta = 2208988800;
    const seconds = ntpDelta + 1;
    const raw = new Uint8Array([
      (seconds >>> 24) & 0xff, (seconds >>> 16) & 0xff, (seconds >>> 8) & 0xff, seconds & 0xff,
      0x20, 0x00, 0x00, 0x00,
    ]);
    expect(bytesToNtpTime(raw)).toContain('1970-01-01 00:00:01.125 UTC');
    expect(bytesToNtpTime(new Uint8Array(8))).toBe('0 (Not set)');
  });

  it('bytesToPtpTime supports 10-byte 1588v2 and 8-byte STAMP forms', () => {
    const tenByte = new Uint8Array([0, 0, 0, 0, 0, 1, 0x1d, 0xcd, 0x65, 0x00]);
    expect(bytesToPtpTime(tenByte)).toContain('1970-01-01 00:00:01.500000000 UTC');
    const eightByte = new Uint8Array([0, 0, 0, 1, 0x1d, 0xcd, 0x65, 0x00]);
    expect(bytesToPtpTime(eightByte)).toContain('1970-01-01 00:00:01.500000000 UTC');
    expect(bytesToPtpTime(new Uint8Array(10))).toBe('0 (Not set)');
    expect(bytesToPtpTime(new Uint8Array(4))).toBe('Invalid PTP timestamp');
  });

  it('checksums use unsigned arithmetic', () => {
    const data = bytes('0001f2f3f4f5f6f7f8f9');
    const ck = calculateChecksum16(data);
    expect(ck).toBeGreaterThanOrEqual(0);
    expect(ck).toBeLessThanOrEqual(0xffff);
    expect(toHex(-1)).toBe('0xffffffff');
    expect(toHex(-1n)).toBe('0xffffffffffffffff');
    expect(toHex(0xab37, 4)).toBe('0xab37');
  });

  it('IPv4 pseudo checksum closes the internet checksum to zero', () => {
    const src = new Uint8Array([10, 0, 0, 1]);
    const dst = new Uint8Array([10, 0, 0, 2]);
    const udp = new Uint8Array([0x1f, 0x90, 0x00, 0x35, 0x00, 0x0c, 0x00, 0x00, 0x74, 0x65, 0x73, 0x74]);
    const ck = calculateIPv4PseudoChecksum(src, dst, 17, udp);
    udp[6] = (ck >> 8) & 0xff;
    udp[7] = ck & 0xff;
    const combined = new Uint8Array([...src, ...dst, 0, 17, 0, 12, ...udp]);
    expect(calculateChecksum16(combined)).toBe(0);
  });

  it('CRC32c matches the Castagnoli test vector', () => {
    expect(calculateCRC32c(new TextEncoder().encode('123456789'))).toBe(0xe3069283);
  });
});

// ---------------------------------------------------------------------
// PacketReader
// ---------------------------------------------------------------------

describe('PacketReader truncation safety', () => {
  it('marks truncated and consumes all remaining bytes on overrun', () => {
    const r = new PacketReader(bytes("1234"), 0);
    const v = r.readUint32();
    expect(r.truncated).toBe(true);
    expect(r.cursor).toBe(2);
    expect(r.isEOF).toBe(true);
    expect(v).toBe(0x12340000);
  });

  it('flags reads at EOF without spinning', () => {
    const r = new PacketReader(new Uint8Array(0), 5);
    expect(r.readUint16()).toBe(0);
    expect(r.truncated).toBe(true);
  });

  it('never lets a while(!isEOF) loop run forever', () => {
    const r = new PacketReader(bytes("010203"), 0);
    let guard = 0;
    while (!r.isEOF && guard < 100) {
      r.readUint16();
      guard++;
    }
    expect(guard).toBeLessThanOrEqual(2);
    expect(r.isEOF).toBe(true);
    expect(r.truncated).toBe(true);
  });

  it('fieldUint32 clamps length to the bytes actually read', () => {
    const r = new PacketReader(bytes("aabb"), 3);
    r.fieldUint32("Total Length");
    expect(r.fields.length).toBe(1);
    expect(r.fields[0]?.length).toBe(2);
    expect(r.fields[0]?.offset).toBe(3);
    expect(r.fields[0]?.isError).toBe(true);
    expect(r.fields[0]?.tags).toContain('Truncated');
  });

  it('fieldIPv4 clamps length on truncated addresses', () => {
    const r = new PacketReader(bytes("0a00"), 0);
    const ip = r.fieldIPv4("Source IP");
    expect(ip).toContain('(incomplete)');
    expect(r.fields[0]?.length).toBe(2);
    expect(r.fields[0]?.isError).toBe(true);
  });

  it('fieldMac records the actual length', () => {
    const r = new PacketReader(bytes("000500001122"), 0);
    r.fieldMac("Destination");
    expect(r.fields[0]?.length).toBe(6);
    expect(r.fields[0]?.isError).toBeUndefined();
  });

  it('readBits uses MSB-0 numbering', () => {
    const r = new PacketReader(bytes("b055"), 0);
    expect(r.readBits(0, 0, 3)).toBe(0b101);
    expect(r.readBits(0, 3, 5)).toBe(0b10000);
    expect(r.readBits(1, 0, 4)).toBe(0b0101);
    expect(r.cursor).toBe(0);
    const t = new PacketReader(bytes("80"), 0);
    t.readBits(0, 0, 9);
    expect(t.truncated).toBe(true);
  });

  it('createSubReader advances the parent, fork does not', () => {
    const parent = new PacketReader(bytes("00010203040506070809"), 100);
    const sub = parent.createSubReader(4);
    expect(parent.cursor).toBe(4);
    expect(sub.length).toBe(4);
    expect(sub.absoluteOffset).toBe(100);

    const parent2 = new PacketReader(bytes("0001020304"), 0);
    const forked = parent2.fork();
    forked.readUint16();
    expect(parent2.cursor).toBe(0);
    expect(forked.cursor).toBe(2);
    parent2.adopt(forked);
    expect(parent2.cursor).toBe(2);
    expect(parent2.fields.length).toBe(0);
  });

  it('adopt merges probed fields', () => {
    const parent = new PacketReader(bytes("aabbcc"), 7);
    const child = parent.fork();
    child.fieldUint8("First");
    parent.adopt(child);
    expect(parent.fields.length).toBe(1);
    expect(parent.fields[0]?.offset).toBe(7);
    expect(parent.cursor).toBe(1);
  });
});

// ---------------------------------------------------------------------
// asn1
// ---------------------------------------------------------------------

describe('asn1 BER decoder', () => {
  it('handles indefinite length with EOC without swallowing siblings', () => {
    const data = bytes('308002010504036162630000' + '020109');
    const elems = parseNestedBER(data, 0);
    expect(elems.length).toBe(2);
    expect(elems[0]?.indefiniteLength).toBe(true);
    expect(elems[0]?.typeName).toBe('SEQUENCE');
    expect(elems[0]?.length).toBe(12);
    expect(elems[0]?.children?.length).toBe(2);
    expect(elems[1]?.value).toBe(9);
  });

  it('decodes arbitrary-width signed INTEGER via BigInt', () => {
    const neg = parseASN1(bytes('0205ffffffffff'), 0);
    expect(neg?.value).toBe(-1);
    const largeNeg = parseASN1(bytes('02058000000001'), 0);
    expect(largeNeg?.value).toBe(-549755813887n);
    const big = parseASN1(bytes('020500ffffff00'), 0);
    expect(big?.value).toBe(0xffffff00n);
    const small = parseASN1(bytes('020101'), 0);
    expect(small?.value).toBe(1);
  });

  it('decodes multi-byte first OIDs (2.48 / 2.999 / 2.25.x)', () => {
    expect(decodeOID(new Uint8Array([0x81, 0x00]))).toBe('2.48');
    expect(decodeOID(new Uint8Array([0x88, 0x37]))).toBe('2.999');
    expect(decodeOID(new Uint8Array([0x69, 0x0a]))).toBe('2.25.10');
    expect(decodeOID(new Uint8Array([0x2b, 0x06, 0x01, 0x02]))).toBe('1.3.6.1.2');
  });

  it('keeps raw OCTET STRING bytes with a printable preview', () => {
    const binary = parseASN1(bytes('0404fffe0102'), 0);
    expect(String(binary?.value)).toContain('fffe0102');
    expect(String(binary?.value)).toContain('preview');
    const text = parseASN1(bytes('040568656c6c6f'), 0);
    expect(text?.value).toBe('hello');
  });

  it('decodes Universal string types and keeps generic tag names', () => {
    const utc = parseASN1(bytes('170d3233303130313030303030305a'), 0);
    expect(utc?.value).toBe('230101000000Z');
    expect(utc?.typeName).toBe('UTCTime');
    expect(getASN1TypeName(2, 0)).toBe('CONTEXT-SPECIFIC [0]');
    expect(getASN1TypeName(1, 0)).toBe('APPLICATION [0]');
    expect(getASN1TypeName(2, 5)).toBe('CONTEXT-SPECIFIC [5]');
  });

  it('converts an ASN.1 tree into parsed fields', () => {
    const seq = parseASN1(bytes('3009020101000500'), 0);
    const field = convertASN1ToFields(seq ?? {
      tag: 0x30, tagClass: 0, isConstructed: true, tagNumber: 0x10, offset: 0,
      headerLength: 2, length: 9, data: new Uint8Array(0), typeName: "SEQUENCE",
    });
    expect(field.name).toBe('SEQUENCE');
    expect(field.children?.length).toBe(2);
  });
});

// ---------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------

describe('registry', () => {
  it('keeps namespaces isolated (EtherType 6/17/89 vs IP-Proto 6/17/89)', () => {
    registry.register('ns-test-eth6', () => null);
    registry.register('ns-test-ip6', () => null);
    registry.registerEtherType(6, 'ns-test-eth6');
    registry.registerIpProto(6, 'ns-test-ip6');
    registry.registerIpProto(17, 'ns-test-ip6');
    registry.registerIpProto(89, 'ns-test-ip6');
    expect(registry.getProtocolByEtherType(6)).toBe('ns-test-eth6');
    expect(registry.getProtocolByIpProto(6)).toBe('ns-test-ip6');
    expect(registry.getProtocolByIpProto(89)).toBe('ns-test-ip6');
    expect(registry.resolveRef(6)).toBe('ns-test-eth6' === registry.getProtocolByEtherType(6) ? 'ns-test-eth6' : 'ns-test-eth6');
    expect(registry.getParser(6)).toBe(registry.getParser('ns-test-eth6'));
  });

  it('probes multi-candidate TCP ports and returns the first non-null', () => {
    registry.register('port-cand-a', () => null);
    const parserB: ProtocolParserFunc = (reader) => ({
      id: 'cand-b',
      protocol: 'Candidate B',
      layerCategory: 'Application',
      summary: 'b',
      headerLength: 0,
      offset: reader.absoluteOffset,
      length: 0,
      fields: [],
    });
    registry.register('port-cand-b', parserB);
    registry.registerTcpPort(1, 'port-cand-a');
    registry.registerTcpPort(1, 'port-cand-b');
    expect(registry.getCandidatesByTcpPort(1, 1)).toEqual(['port-cand-a', 'port-cand-b']);
    const reader = new PacketReader(new Uint8Array(4), 0);
    const layer = registry.parseLayer({ ns: 'tcp', value: 1 }, reader, emptyContext());
    expect(layer?.protocol).toBe('Candidate B');
    expect(registry.getProtocolByTcpPort(1, 1)).toBe('port-cand-a');
  });

  it('does not leak a failed candidate error into a later winning candidate metadata', () => {
    registry.register('port-err-a', () => {
      throw new Error('boom-a');
    });
    const parserOk: ProtocolParserFunc = (reader) => ({
      id: 'cand-ok',
      protocol: 'Candidate OK',
      layerCategory: 'Application',
      summary: 'ok',
      headerLength: 0,
      offset: reader.absoluteOffset,
      length: 0,
      fields: [],
    });
    registry.register('port-err-b', parserOk);
    registry.registerTcpPort(4242, 'port-err-a');
    registry.registerTcpPort(4242, 'port-err-b');

    const context = emptyContext();
    context.metadata['lastParserError'] = 'stale';
    const layer = registry.parseLayer(
      { ns: 'tcp', value: 4242 },
      new PacketReader(new Uint8Array(4), 0),
      context,
    );
    expect(layer?.protocol).toBe('Candidate OK');
    expect(context.metadata['lastParserError']).toBeUndefined();

    registry.register('port-err-c', () => {
      throw new Error('boom-c');
    });
    registry.registerTcpPort(4243, 'port-err-c');
    const failedContext = emptyContext();
    const failed = registry.parseLayer(
      { ns: 'tcp', value: 4243 },
      new PacketReader(new Uint8Array(4), 0),
      failedContext,
    );
    expect(failed).toBeNull();
    expect(failedContext.metadata['lastParserError']).toBe('boom-c');
  });

  it('pre-registers the standard DLT mappings', () => {
    expect(registry.getProtocolByDlt(1)).toBe('ethernet');
    expect(registry.getProtocolByDlt(9)).toBe('ppp');
    expect(registry.getProtocolByDlt(12)).toBe('raw-ip');
    expect(registry.getProtocolByDlt(101)).toBe('raw-ip');
    expect(registry.getProtocolByDlt(104)).toBe('hdlc');
    expect(registry.getProtocolByDlt(107)).toBe('fr');
    expect(registry.getProtocolByDlt(228)).toBe('ipv4');
    expect(registry.getProtocolByDlt(229)).toBe('ipv6');
  });

  it('lists registered protocols', () => {
    const names = registry.listRegisteredProtocols();
    expect(names).toContain('port-cand-b');
    expect(names.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------
// detector
// ---------------------------------------------------------------------

describe('detector (L2-first, validated, scored)', () => {
  const collidingOuis = [
    '00:05:00:00:11:22',
    '00:08:00:00:11:22',
    '00:09:00:00:11:22',
    '00:0a:00:00:11:22',
    '1c:00:00:00:11:22',
    '24:00:00:00:11:22',
    '20:00:00:00:11:22',
    '10:01:00:00:11:22',
    '80:02:00:00:11:22',
  ];

  it('never lets colliding MAC OUIs hijack a valid Ethernet IPv4/TCP frame', () => {
    const inner = ipv4TcpPacket("aabbccddeeff00112233");
    for (const oui of collidingOuis) {
      const frame = ethFrame(oui, "00:11:22:33:44:55", 0x0800, inner);
      const det = detectInitialProtocol(frame);
      expect(det.initialProtocol).toBe('ethernet');
      expect(det.confidence).toBeGreaterThanOrEqual(0.98);
    }
  });

  it('validates Ethernet with QinQ VLAN tags and known EtherTypes', () => {
    const inner = ipv4TcpPacket("");
    const qinq = ethFrame(
      "00:05:00:00:11:22",
      "00:11:22:33:44:55",
      0x8100,
      "0064" + "88a8" + "00c8" + "0800" + inner,
    );
    const det = detectInitialProtocol(qinq);
    expect(det.initialProtocol).toBe('ethernet');
    expect(det.reason).toContain('VLAN');

    const lldpFrame = ethFrame("01:80:c2:00:00:0e", "00:11:22:33:44:55", 0x88cc, "");
    expect(detectInitialProtocol(lldpFrame).initialProtocol).toBe('ethernet');
  });

  it('returns ipv4/ipv6/arp directly for raw L3 packets', () => {
    const v4 = detectInitialProtocol(bytes(ipv4TcpPacket("aabbccddeeff0011223344556677")));
    expect(v4.initialProtocol).toBe('ipv4');
    expect(v4.candidates?.some((c) => c.protocol === 'atm')).toBe(false);

    const v6 = bytes(
      "6000000000003a40" + "20010db8000000000000000000000001" + "20010db8000000000000000000000002",
    );
    expect(detectInitialProtocol(v6).initialProtocol).toBe('ipv6');

    const arp = bytes("0001080006040001" + "001122334455" + "0a000001" + "ffffffffffff" + "0a000002");
    expect(detectInitialProtocol(arp).initialProtocol).toBe('arp');
  });

  it('detects bare application / routing / L4 protocols with validation', () => {
    const bgp = bytes('ff'.repeat(16) + '0013' + '04');
    expect(detectInitialProtocol(bgp).initialProtocol).toBe('bgp');

    const tcp = bytes('c00000b3' + '00000001' + '00000002' + '5002' + '7110' + '0000' + '0000');
    expect(detectInitialProtocol(tcp).initialProtocol).toBe('tcp');

    const udp = bytes('0035003500080000');
    expect(detectInitialProtocol(udp).initialProtocol).toBe('udp');

    const dns = bytes('1122' + '0100' + '0001' + '0000' + '0000' + '0000' + '0377777703636f6d00' + '0001' + '0001');
    expect(detectInitialProtocol(dns).initialProtocol).toBe('dns');

    const mpls = bytes('000101ff' + '450000141c46400040060000' + '0a0000010a000002');
    expect(detectInitialProtocol(mpls).initialProtocol).toBe('mpls');

    const isis = bytes('830b01001501a1b2');
    expect(detectInitialProtocol(isis).initialProtocol).toBe('isis');

    const icmpEcho = bytes('0800f7ff' + '00000000' + 'aabbccdd');
    expect(detectInitialProtocol(icmpEcho).initialProtocol).toBe('icmp');

    const ospf = bytes(
      "02010030" + "01010101" + "00000000" + "0000" + "0000" + "00".repeat(32),
    );
    expect(detectInitialProtocol(ospf).initialProtocol).toBe('ospf');

    const bfd = bytes('20040318' + '01010101' + '00000000' + '01010101' + '00000000' + '00000000');
    expect(detectInitialProtocol(bfd).initialProtocol).toBe('bfd');

    const ptp = bytes("000200 2c".replace(/ /g, "") + "00".repeat(40));
    expect(detectInitialProtocol(ptp).initialProtocol).toBe('ptp');

    const dhcp: number[] = [1, 1, 6, 0];
    for (let i = 0; i < 232; i++) dhcp.push(0);
    dhcp.push(0x63, 0x82, 0x53, 0x63, 0xff);
    expect(detectInitialProtocol(new Uint8Array(dhcp)).initialProtocol).toBe('dhcp');

    const snmp = bytes("300b" + "020100" + "0406" + "7075626c6963");
    expect(detectInitialProtocol(snmp).initialProtocol).toBe('snmp');

    const radius = bytes("01000014" + "01010101" + "00000000" + "01010101" + "00000000");
    expect(detectInitialProtocol(radius).initialProtocol).toBe('radius');
  });

  it('sorts candidates by confidence and falls back weakly', () => {
    const inner = ipv4TcpPacket("");
    const frame = ethFrame("00:05:00:00:11:22", "00:11:22:33:44:55", 0x0800, inner);
    const det = detectInitialProtocol(frame);
    const candidates = det.candidates ?? [];
    expect(candidates.length).toBeGreaterThan(1);
    for (let i = 1; i < candidates.length; i++) {
      expect(candidates[i - 1]?.confidence).toBeGreaterThanOrEqual(candidates[i]?.confidence ?? 0);
    }

    const junk = bytes("0102030405060708090a0b0c0d0e0f101112");
    const weak = detectInitialProtocol(junk);
    expect(weak.initialProtocol).toBe('ethernet');
    expect(weak.confidence).toBeLessThanOrEqual(0.4);
  });
});

// ---------------------------------------------------------------------
// decoder
// ---------------------------------------------------------------------

describe('decoder', () => {
  const ETHERNET_PROTOCOL = 'ethernet';
  const IPV4_PROTOCOL = 'ipv4';
  const TCP_PROTOCOL = 'tcp';

  const ethernetParser: ProtocolParserFunc = (reader) => {
    if (reader.remaining < 14) return null;
    const dst = reader.fieldMac("Destination");
    const src = reader.fieldMac("Source");
    const etherType = reader.fieldUint16("EtherType");
    const rest = reader.readRemaining();
    return {
      id: "test-ethernet-layer",
      protocol: "Ethernet II",
      layerCategory: 'Link',
      summary: `${dst} -> ${src}`,
      headerLength: 14,
      offset: reader.baseOffset,
      length: 14 + rest.length,
      fields: [...reader.fields],
      payload: rest.length > 0 ? rest : null,
      payloadOffset: reader.absoluteOffset,
      nextProtocol: { ns: 'ethertype', value: etherType },
    };
  };

  const ipv4Parser: ProtocolParserFunc = (reader, context) => {
    if (reader.remaining < 20) return null;
    const first = reader.fieldUint8("Version / IHL");
    if (first >> 4 !== 4) return null;
    reader.skip(8);
    const proto = reader.fieldUint8("Protocol");
    reader.skip(2);
    context.srcIp = reader.fieldIPv4("Source");
    context.dstIp = reader.fieldIPv4("Destination");
    context.ipProto = proto;
    const rest = reader.readRemaining();
    return {
      id: "test-ipv4-layer",
      protocol: "IPv4",
      layerCategory: 'Network',
      summary: `proto ${proto}`,
      headerLength: 20,
      offset: reader.baseOffset,
      length: 20 + rest.length,
      fields: [...reader.fields],
      payload: rest.length > 0 ? rest : null,
      payloadOffset: reader.absoluteOffset,
      nextProtocol: proto === 6 ? "tcp" : proto === 17 ? "udp" : proto === 47 ? "gre" : null,
    };
  };

  const tcpParser: ProtocolParserFunc = (reader) => {
    const header = reader.fieldBytes("TCP Header", 20);
    if (header.length < 20) return null;
    const rest = reader.readRemaining();
    return {
      id: "test-tcp-layer",
      protocol: "TCP",
      layerCategory: 'Transport',
      summary: "tcp",
      headerLength: 20,
      offset: reader.baseOffset,
      length: 20 + rest.length,
      fields: [...reader.fields],
      payload: rest.length > 0 ? rest : null,
      payloadOffset: reader.absoluteOffset,
      nextProtocol: null,
    };
  };

  const zeroProgressParser: ProtocolParserFunc = (reader) => {
    const buf = reader.buffer;
    return {
      id: "test-zero-progress",
      protocol: "Zero Progress",
      layerCategory: 'Payload',
      summary: "zp",
      headerLength: 0,
      offset: reader.baseOffset,
      length: buf.length,
      fields: [],
      payload: buf,
      payloadOffset: reader.baseOffset,
      nextProtocol: "zero-progress-test",
    };
  };

  const depthLoopParser: ProtocolParserFunc = (reader) => {
    reader.readBytes(1);
    const rest = reader.readRemaining();
    return {
      id: "test-depth-loop",
      protocol: "Depth Loop",
      layerCategory: 'Payload',
      summary: "dl",
      headerLength: 1,
      offset: reader.baseOffset,
      length: 1 + rest.length,
      fields: [],
      payload: rest,
      payloadOffset: reader.absoluteOffset,
      nextProtocol: "depth-loop-test",
    };
  };

  registry.register(ETHERNET_PROTOCOL, ethernetParser);
  registry.register(IPV4_PROTOCOL, ipv4Parser);
  registry.register(TCP_PROTOCOL, tcpParser);
  registry.register('zero-progress-test', zeroProgressParser);
  registry.register('depth-loop-test', depthLoopParser);
  registry.registerEtherType(0x0800, IPV4_PROTOCOL);

  it('preserves payloads as Data / Payload when nextProtocol resolves to nothing', () => {
    const packet = ipv4TcpPacket("deadbeef");
    const frame = ethFrame("00:11:22:33:44:55", "66:77:88:99:aa:bb", 0x0800, packet);
    const result = decodePacket(bytesToHex(frame));
    expect(result.detection.initialProtocol).toBe('ethernet');
    const last = result.layers[result.layers.length - 1];
    expect(last?.protocol).toBe('Data / Payload');
    expect(last?.layerCategory).toBe('Payload');
    expect(last?.length).toBe(4);
  });

  it('supports manual startProtocol override including raw-ip', () => {
    const packet = ipv4TcpPacket("");
    const manual = decodePacket(packet, { startProtocol: IPV4_PROTOCOL });
    expect(manual.detection.manual).toBe(true);
    expect(manual.layers[0]?.protocol).toBe('IPv4');

    const rawIp = decodePacket(packet, { startProtocol: "raw-ip" });
    expect(rawIp.detection.initialProtocol).toBe(IPV4_PROTOCOL);
    expect(rawIp.layers[0]?.protocol).toBe('IPv4');
  });

  it('zero-progress guard breaks cleanly with a warning', () => {
    const result = decodePacket("00112233445566778899aabbccddeeff", { startProtocol: "zero-progress-test" });
    expect(result.warnings.some((w) => w.includes("no offset progress"))).toBe(true);
    const last = result.layers[result.layers.length - 1];
    expect(last?.protocol).toBe('Data / Payload');
  });

  it('maxDepth guard emits remaining bytes as payload', () => {
    const result = decodePacket("00".repeat(48), { startProtocol: "depth-loop-test" });
    expect(result.warnings.some((w) => w.includes("Maximum decoding depth"))).toBe(true);
    const last = result.layers[result.layers.length - 1];
    expect(last?.protocol).toBe('Data / Payload');
    expect(result.layers.length).toBe(17);
  });

  it('dispatches by PCAP linkType (DLT)', () => {
    const packet = ipv4TcpPacket("");
    const viaEth = decodePacket(bytesToHex(ethFrame("00:11:22:33:44:55", "66:77:88:99:aa:bb", 0x0800, packet)), { linkType: 1 });
    expect(viaEth.detection.initialProtocol).toBe(ETHERNET_PROTOCOL);
    expect(viaEth.layers[0]?.protocol).toBe('Ethernet II');

    const rawIp = decodePacket(packet, { linkType: 12 });
    expect(rawIp.detection.initialProtocol).toBe(IPV4_PROTOCOL);
  });

  it('reports unregistered next protocols as payload', () => {
    const packet = ipv4TcpPacket("aabbccdd");
    const frame = ethFrame("00:11:22:33:44:55", "66:77:88:99:aa:bb", 0x0800, packet);
    const result = decodePacket(bytesToHex(frame));
    expect(result.layers.some((l) => l.protocol === 'Data / Payload')).toBe(true);
  });

  it('returns a clean error for empty input', () => {
    const result = decodePacket('');
    expect(result.layers).toEqual([]);
    expect(result.error).toBeTruthy();
    expect(result.rawBytes.length).toBe(0);
  });

  it('exports curated manual Decode-As options', () => {
    expect(START_PROTOCOL_OPTIONS.length).toBeGreaterThan(10);
    expect(START_PROTOCOL_OPTIONS.some((o) => o.value === 'ethernet')).toBe(true);
    expect(START_PROTOCOL_OPTIONS.some((o) => o.value === 'ipv4')).toBe(true);
    expect(START_PROTOCOL_OPTIONS.some((o) => o.value === 'raw-ip')).toBe(true);
  });
});

// ---------------------------------------------------------------------
// Phase 1 audit fixes (engine / detection / extraction / docs)
// ---------------------------------------------------------------------

describe('PacketReader audit fixes', () => {
  it('adopt after fork does not rewind the parent cursor when parent cursor > 0', () => {
    const parent = new PacketReader(bytes('0001020304050607'), 10);
    parent.readUint16();
    expect(parent.cursor).toBe(2);
    const child = parent.fork();
    child.readUint16();
    parent.adopt(child);
    expect(parent.cursor).toBe(4);
    expect(parent.absoluteOffset).toBe(14);
  });

  it('createSubReader marks the parent truncated when the requested length exceeds remaining', () => {
    const parent = new PacketReader(bytes('00112233'), 0);
    const sub = parent.createSubReader(10);
    expect(parent.truncated).toBe(true);
    expect(parent.cursor).toBe(4);
    expect(sub.length).toBe(4);
  });
});

describe('engine registry probe isolation and decoder context hand-off', () => {
  it('discards failed-candidate metadata and syncs the winning candidate context', () => {
    registry.register('ctx-probe-leaky', (reader, ctx) => {
      ctx.metadata['leaked'] = 'yes';
      ctx.ipProto = 99;
      reader.readBytes(1);
      return null;
    });
    const okParser: ProtocolParserFunc = (reader, ctx) => {
      ctx.metadata['winner'] = 'ok';
      ctx.ipProto = 17;
      reader.readBytes(2);
      return {
        id: 'ctx-probe-ok-layer',
        protocol: 'Ctx Ok',
        layerCategory: 'Application',
        summary: 'ok',
        headerLength: 2,
        offset: reader.baseOffset,
        length: 2,
        fields: [],
        payload: null,
      };
    };
    registry.register('ctx-probe-ok', okParser);
    registry.registerTcpPort(65001, 'ctx-probe-leaky');
    registry.registerTcpPort(65001, 'ctx-probe-ok');
    const ctx = emptyContext();
    ctx.ipProto = 6;
    const reader = new PacketReader(new Uint8Array([1, 2, 3, 4]), 0);
    const layer = registry.parseLayer({ ns: 'tcp', value: 65001 }, reader, ctx);
    expect(layer?.protocol).toBe('Ctx Ok');
    expect(ctx.metadata['leaked']).toBeUndefined();
    expect(ctx.metadata['winner']).toBe('ok');
    expect(ctx.ipProto).toBe(17);
    expect(reader.cursor).toBe(2);
  });

  it('records a candidate exception in context.metadata.lastParserError', () => {
    registry.register('ctx-probe-throw', () => {
      throw new Error('probe boom');
    });
    registry.registerTcpPort(65002, 'ctx-probe-throw');
    const ctx = emptyContext();
    const result = registry.parseLayer(
      { ns: 'tcp', value: 65002 },
      new PacketReader(new Uint8Array([1]), 0),
      ctx,
    );
    expect(result).toBeNull();
    expect(String(ctx.metadata['lastParserError'])).toContain('probe boom');
  });

  it('refreshes context.ipProto and context.etherType from typed next references', () => {
    let seenIpProto = -1;
    let seenEtherType = -1;
    registry.register('ctx-handoff-ip-src', (reader, ctx) => {
      ctx.ipProto = 51; // stale AH value must be replaced before the next layer
      reader.readBytes(1);
      const rest = reader.readRemaining();
      return {
        id: 'ctx-handoff-src',
        protocol: 'Ctx Handoff Src',
        layerCategory: 'Network',
        summary: 'src',
        headerLength: 1,
        offset: reader.baseOffset,
        length: 1 + rest.length,
        fields: [],
        payload: rest,
        payloadOffset: reader.absoluteOffset,
        nextProtocol: { ns: 'ipproto', value: 115 },
      };
    });
    registry.register('ctx-handoff-ip-dst', (reader, ctx) => {
      seenIpProto = ctx.ipProto ?? -1;
      reader.readBytes(1);
      const rest = reader.readRemaining();
      return {
        id: 'ctx-handoff-ip',
        protocol: 'Ctx Handoff IP',
        layerCategory: 'Network',
        summary: 'ip',
        headerLength: 1,
        offset: reader.baseOffset,
        length: 1 + rest.length,
        fields: [],
        payload: rest,
        payloadOffset: reader.absoluteOffset,
        nextProtocol: { ns: 'ethertype', value: 0x88b5 },
      };
    });
    registry.register('ctx-handoff-eth-dst', (reader, ctx) => {
      seenEtherType = ctx.etherType ?? -1;
      reader.readBytes(1);
      return {
        id: 'ctx-handoff-eth',
        protocol: 'Ctx Handoff Eth',
        layerCategory: 'Link',
        summary: 'eth',
        headerLength: 1,
        offset: reader.baseOffset,
        length: 1,
        fields: [],
        payload: null,
      };
    });
    registry.registerIpProto(115, 'ctx-handoff-ip-dst');
    registry.registerEtherType(0x88b5, 'ctx-handoff-eth-dst');
    const result = decodePacket('aabbcc', { startProtocol: 'ctx-handoff-ip-src' });
    expect(result.layers.map((l) => l.protocol)).toEqual([
      'Ctx Handoff Src',
      'Ctx Handoff IP',
      'Ctx Handoff Eth',
    ]);
    expect(seenIpProto).toBe(115);
    expect(seenEtherType).toBe(0x88b5);
  });

  it('emits only one odd-length hex warning through decodePacket', () => {
    const result = decodePacket('45003');
    expect(result.warnings.filter((w) => w.toLowerCase().includes('odd'))).toHaveLength(1);
  });

  it('registers Linux SLL/SLL2 and IEEE 802.11 DLTs and parses their headers', () => {
    expect(registry.getProtocolByDlt(105)).toBe('ieee80211');
    expect(registry.getProtocolByDlt(113)).toBe('linux-sll');
    expect(registry.getProtocolByDlt(276)).toBe('linux-sll2');

    const inner = ipv4TcpPacket('');
    const sllV1 = '0000' + '0001' + '0006' + '0011223344550000' + '0800' + inner;
    const d1 = decodePacket(sllV1, { linkType: 113 });
    expect(d1.detection.initialProtocol).toBe('linux-sll');
    expect(d1.layers[0]?.protocol).toBe('Linux Cooked Capture v1');
    expect(d1.layers[0]?.headerLength).toBe(16);
    expect(d1.layers[0]?.nextProtocol).toEqual({ ns: 'ethertype', value: 0x0800 });
    expect(d1.layers[1]?.protocol).toBe('IPv4');

    const sllV2 = '0800' + '0000' + '00000001' + '0001' + '00' + '06' + '0011223344550000' + inner;
    const d2 = decodePacket(sllV2, { linkType: 276 });
    expect(d2.detection.initialProtocol).toBe('linux-sll2');
    expect(d2.layers[0]?.protocol).toBe('Linux Cooked Capture v2');
    expect(d2.layers[0]?.headerLength).toBe(20);
    expect(d2.layers[1]?.protocol).toBe('IPv4');

    // IEEE 802.11 Data frame (24-byte header) carrying LLC/SNAP (AA AA 03).
    const dot11 = '0800' + '0000' + '001122334455' + '66778899aabb' + 'ccddeeff0011' + '1000' + 'aaaa03';
    const d3 = decodePacket(dot11, { linkType: 105 });
    expect(d3.detection.initialProtocol).toBe('ieee80211');
    expect(d3.layers[0]?.protocol).toBe('IEEE 802.11');
    expect(d3.layers[0]?.headerLength).toBe(24);
    expect(d3.layers[0]?.nextProtocol).toBe('llc');

    // Data frame with ToDS+FromDS (Address 4) and QoS subtype bit 3.
    const dot11Qos =
      '8803' + '0000' + '001122334455' + '66778899aabb' + 'ccddeeff0011' + '0000' +
      '010203040506' + '0000' + 'aabbcc';
    const d4 = decodePacket(dot11Qos, { linkType: 105 });
    expect(d4.layers[0]?.protocol).toBe('IEEE 802.11');
    expect(d4.layers[0]?.headerLength).toBe(32);
    expect(d4.layers[0]?.fields.some((f) => f.name === 'Address 4')).toBe(true);
    expect(d4.layers[0]?.fields.some((f) => f.name === 'QoS Control')).toBe(true);
  });
});

describe('detector audit fixes', () => {
  it('accepts VRRP with priority 0 and matches v2/v3 address-list lengths', () => {
    // VRRPv2: 8B header + 1 VIP (4B) + 8B auth data, priority 0 is legal.
    const v2 = '2101000100010000' + 'c0a80101' + '0000000000000000';
    expect(detectInitialProtocol(bytes(v2)).initialProtocol).toBe('vrrp');

    // VRRPv3 IPv4: 8B header + 1 VIP (4B); byte 4 is reserved, not a count.
    const v3v4 = '310a640100000000' + 'c0a80101';
    expect(detectInitialProtocol(bytes(v3v4)).initialProtocol).toBe('vrrp');

    // VRRPv3 IPv6: 8B header + 1 VIP (16B); b[4] must not be treated as count.
    const v3v6 = '310a640100000000' + '20010db8000000000000000000000001';
    expect(detectInitialProtocol(bytes(v3v6)).initialProtocol).toBe('vrrp');
  });

  it('validates RSVP via reserved byte 5, extended message types and length', () => {
    const rsvp = '1001123440000008';
    expect(detectInitialProtocol(bytes(rsvp)).initialProtocol).toBe('rsvp');
    const rsvpExtended = '1043123440000008';
    expect(detectInitialProtocol(bytes(rsvpExtended)).initialProtocol).toBe('rsvp');
    // Non-zero reserved byte must not match even with a self-consistent length.
    expect(detectInitialProtocol(bytes('1001123440010008')).initialProtocol).not.toBe('rsvp');
  });

  it('detects single and multiple EVPN NLRIs with 1-byte lengths including Type 5', () => {
    const type1 = '01' + '19' + '11'.repeat(25);
    const type3 = '03' + '11' + '22'.repeat(17);
    const type5 = '05' + '22' + '33'.repeat(34);
    expect(detectInitialProtocol(bytes(type1)).initialProtocol).toBe('evpn');
    expect(detectInitialProtocol(bytes(type5)).initialProtocol).toBe('evpn');
    const multi = type1 + type3 + type5;
    const det = detectInitialProtocol(bytes(multi));
    expect(det.initialProtocol).toBe('evpn');
    expect(det.reason).toContain('3 route');
  });

  it('accepts valid ERPS R-APS v0/v1 with arbitrary MD level and End TLV', () => {
    const body = 'b0' + '80' + '001122334455' + '00'.repeat(24);
    const v1 = 'e1280020' + body + '00';
    expect(detectInitialProtocol(bytes(v1)).initialProtocol).toBe('erps');
    const v0 = '00280020' + body + '00';
    expect(detectInitialProtocol(bytes(v0)).initialProtocol).toBe('erps');
    // Missing End TLV must not be accepted as ERPS.
    const noEnd = '00280020' + body;
    expect(detectInitialProtocol(bytes(noEnd)).initialProtocol).not.toBe('erps');
  });

  it('accepts BIER nibble 0 and 5 and removes the SRH hard hdrExtLen cap', () => {
    const bier5 = '01000040' + '5010' + '00000004000a' + '0000000000000001';
    const bier0 = '01000040' + '0010' + '00000004000a' + '0000000000000001';
    expect(detectInitialProtocol(bytes(bier5)).initialProtocol).toBe('bierv6');
    expect(detectInitialProtocol(bytes(bier0)).initialProtocol).toBe('bierv6');

    const srh = new Uint8Array(88);
    srh[0] = 0x3b; // No Next Header
    srh[1] = 10; // Hdr Ext Len > 8 (11 * 8 = 88 bytes)
    srh[2] = 4; // Routing Type 4
    srh[3] = 0; // Segments Left
    srh[4] = 0; // Last Entry
    expect(detectInitialProtocol(srh).initialProtocol).toBe('srv6');
  });

  it('detects NetStream with NS_ID 0x00/0x80 and v5/v8/v9/v10 versions', () => {
    const v5 = '80' + '05' + '0001' + '00'.repeat(20) + '00'.repeat(48);
    expect(detectInitialProtocol(bytes(v5)).initialProtocol).toBe('netstream');

    const v8 = new Uint8Array(28);
    v8[0] = 0x00; v8[1] = 8; v8[3] = 1;
    expect(detectInitialProtocol(v8).initialProtocol).toBe('netstream');

    const v9 = new Uint8Array(20);
    v9[0] = 0x80; v9[1] = 9; v9[3] = 1;
    expect(detectInitialProtocol(v9).initialProtocol).toBe('netstream');

    const v10 = new Uint8Array(16);
    v10[0] = 0x00; v10[1] = 10; v10[2] = 0; v10[3] = 16;
    expect(detectInitialProtocol(v10).initialProtocol).toBe('netstream');
  });

  it('only accepts L2TP when its length field matches the buffer', () => {
    const valid = 'c8020018' + '00'.repeat(20);
    expect(detectInitialProtocol(bytes(valid)).initialProtocol).toBe('l2tp');
    const truncated = 'c8020018' + '00'.repeat(4);
    expect(detectInitialProtocol(bytes(truncated)).initialProtocol).not.toBe('l2tp');
  });

  it('prefers exact-length bare UDP over loose bare TCP and tightens TCP flags', () => {
    // 20-byte UDP datagram: exact UDP length, byte12=0x50 (data offset 5, reserved 0)
    // and byte13=0x08 (PSH only) used to pass the old loose TCP probe.
    const udp = '0035003500140000' + 'aabbccdd' + '5008' + 'eeff00112233';
    expect(detectInitialProtocol(bytes(udp)).initialProtocol).toBe('udp');

    // Reserved bits non-zero must not pass as a bare TCP segment (byte 12 =
    // 0x52: data offset 5 with reserved bit 1 set; 0x51 is the allowed NS bit).
    const badTcp = 'c00000b3' + '00000001' + '00000002' + '5202' + '7110' + '0000' + '0000';
    expect(detectInitialProtocol(bytes(badTcp)).initialProtocol).not.toBe('tcp');
  });

  it('detects the HTTP/2 connection preface and NTP Mode 6/7 control/private packets', () => {
    const preface = '505249202a20485454502f322e300d0a0d0a534d0d0a0d0a';
    expect(detectInitialProtocol(bytes(preface)).initialProtocol).toBe('http');

    const mode6 = '2602' + '0001' + '0000' + '0000' + '0000' + '0000';
    expect(detectInitialProtocol(bytes(mode6)).initialProtocol).toBe('ntp');
    const mode7 = '2702' + '0001' + '0000' + '0000';
    expect(detectInitialProtocol(bytes(mode7)).initialProtocol).toBe('ntp');
  });
});

describe('independent re-audit regressions', () => {
  it('detects EVPN route types 6, 7 and 8 with structural body validation', () => {
    const src = '20c0000201';
    const grp = '20ef010101';
    const origin = '200a000001';
    const type6Body = '0000000100000001' + '0000000a' + src + grp + origin + '0f';
    const type7Body = '0000000100000001' + '00010203040506070809' + '0000000a' + src + grp + origin + '07';
    const type8Body = '0000000100000001' + '00010203040506070809' + '0000000a' + src + grp + origin + '00000000' + '32' + '07';
    const entry = (type: number, body: string): string =>
      type.toString(16).padStart(2, '0') + (body.length / 2).toString(16).padStart(2, '0') + body;
    const type6 = entry(6, type6Body);
    const type7 = entry(7, type7Body);
    const type8 = entry(8, type8Body);
    expect(detectInitialProtocol(bytes(type6)).initialProtocol).toBe('evpn');
    expect(detectInitialProtocol(bytes(type7)).initialProtocol).toBe('evpn');
    expect(detectInitialProtocol(bytes(type8)).initialProtocol).toBe('evpn');
    const det = detectInitialProtocol(bytes(type6 + type7 + type8));
    expect(det.initialProtocol).toBe('evpn');
    expect(det.reason).toContain('3 route');
    // A truncated Type 6 body must not be accepted.
    expect(detectInitialProtocol(bytes('060c' + '00'.repeat(12))).initialProtocol).not.toBe('evpn');
  });

  it('accepts ERPS R-APS optional TLVs before the End TLV and rejects missing End', () => {
    const body = 'b0' + '80' + '001122334455' + '00'.repeat(24);
    const optionalTlv = '01' + '0002' + 'abcd';
    expect(detectInitialProtocol(bytes('00280020' + body + optionalTlv + '00' + '0000')).initialProtocol).toBe('erps');
    expect(detectInitialProtocol(bytes('00280020' + body + optionalTlv)).initialProtocol).not.toBe('erps');
    expect(detectInitialProtocol(bytes('00280020' + body + optionalTlv + '00' + '0001')).initialProtocol).not.toBe('erps');
  });

  it('requires an 8-byte body for SCTP ECNE/CWR and 4-byte ACK chunks', () => {
    const common = '12345678' + '00000000' + '00000000';
    expect(detectInitialProtocol(bytes(common + '0c000008' + '00000001')).initialProtocol).toBe('sctp');
    expect(detectInitialProtocol(bytes(common + '0d000008' + '00000002')).initialProtocol).toBe('sctp');
    expect(detectInitialProtocol(bytes(common + '0c000004')).initialProtocol).not.toBe('sctp');
    expect(detectInitialProtocol(bytes(common + '0d000004')).initialProtocol).not.toBe('sctp');
    for (const chunk of ['08000004', '0b000004', '0e000004']) {
      expect(detectInitialProtocol(bytes(common + chunk)).initialProtocol).toBe('sctp');
    }
  });

  it('accepts TCP ECN flag combinations and NS but rejects reserved bits', () => {
    const tcp = (byte12: string, flags: string): string =>
      'c00000b3' + '00000001' + '00000002' + byte12 + flags + '7110' + '0000' + '0000';
    for (const flags of ['52', 'd2', '50', '90', 'c2']) {
      expect(detectInitialProtocol(bytes(tcp('50', flags))).initialProtocol).toBe('tcp');
    }
    expect(detectInitialProtocol(bytes(tcp('51', '02'))).initialProtocol).toBe('tcp');
    expect(detectInitialProtocol(bytes(tcp('52', '02'))).initialProtocol).not.toBe('tcp');
  });

  it('accepts the added SRH IPv6 next-header values', () => {
    for (const nextHeader of [143, 132, 47, 50, 51]) {
      const srh = new Uint8Array(88);
      srh[0] = nextHeader;
      srh[1] = 10;
      srh[2] = 4;
      expect(detectInitialProtocol(srh).initialProtocol).toBe('srv6');
    }
  });

  it('parses IEEE 802.11 control frames by subtype-specific header length', () => {
    const ra = '001122334455';
    const ta = '66778899aabb';
    const controlCases: { fc0: string; withTa: boolean; headerLength: number }[] = [
      { fc0: 'd4', withTa: false, headerLength: 10 }, // ACK
      { fc0: 'c4', withTa: false, headerLength: 10 }, // CTS
      { fc0: 'b4', withTa: true, headerLength: 16 }, // RTS
      { fc0: 'a4', withTa: true, headerLength: 16 }, // PS-Poll
      { fc0: 'e4', withTa: true, headerLength: 16 }, // CF-End
      { fc0: 'f4', withTa: true, headerLength: 16 }, // CF-End+CF-Ack
      { fc0: '84', withTa: true, headerLength: 16 }, // BlockAckReq
      { fc0: '94', withTa: true, headerLength: 16 }, // BlockAck
    ];
    for (const control of controlCases) {
      const frame = control.fc0 + '00' + '0000' + ra + (control.withTa ? ta : '');
      const decoded = decodePacket(frame, { linkType: 105 });
      const layer = decoded.layers[0];
      expect(layer?.protocol).toBe('IEEE 802.11');
      expect(layer?.headerLength).toBe(control.headerLength);
      expect(layer?.fields.some((field) => field.name === 'Address 1 (RA)')).toBe(true);
      expect(layer?.fields.some((field) => field.name === 'Address 2 (TA)')).toBe(control.withTa);
      expect(layer?.nextProtocol).toBeNull();
    }
    // Other control subtypes: 10-byte base, TA only when 16+ bytes are present.
    const generic16 = decodePacket('0400' + '0000' + ra + ta, { linkType: 105 });
    expect(generic16.layers[0]?.headerLength).toBe(16);
    expect(generic16.layers[0]?.fields.some((field) => field.name === 'Address 2 (TA)')).toBe(true);
    const genericPayload = decodePacket('0400' + '0000' + ra + '010203', { linkType: 105 });
    expect(genericPayload.layers[0]?.headerLength).toBe(10);
    const payloadField = genericPayload.layers[0]?.fields.find((field) => field.name === 'Control Payload');
    expect(payloadField?.length).toBe(3);
    expect(payloadField?.displayValue).toBe('010203');
  });

  it('parses IEEE 802.11 management/data HT Control and protects LLC dispatch', () => {
    const ra = '001122334455';
    const ta = '66778899aabb';
    const bssid = 'ccddeeff0011';
    const management = '8080' + '0000' + ra + ta + bssid + '1000' + '01020304' + 'aabb';
    const decodedManagement = decodePacket(management, { linkType: 105 });
    expect(decodedManagement.layers[0]?.headerLength).toBe(28);
    expect(decodedManagement.layers[0]?.fields.some((field) => field.name === 'HT Control')).toBe(true);

    const managementNoOrder = '8000' + '0000' + ra + ta + bssid + '1000';
    expect(decodePacket(managementNoOrder, { linkType: 105 }).layers[0]?.headerLength).toBe(24);

    const qosOrder = '8880' + '0000' + ra + ta + bssid + '1000' + '0000' + '01020304' + 'aabb';
    const decodedQos = decodePacket(qosOrder, { linkType: 105 });
    expect(decodedQos.layers[0]?.headerLength).toBe(30);
    expect(decodedQos.layers[0]?.fields.some((field) => field.name === 'QoS Control')).toBe(true);
    expect(decodedQos.layers[0]?.fields.some((field) => field.name === 'HT Control')).toBe(true);

    const llcPayload = 'aaaa030000000800';
    const protectedData = '0840' + '0000' + ra + ta + bssid + '1000' + llcPayload;
    expect(decodePacket(protectedData, { linkType: 105 }).layers[0]?.nextProtocol).toBeNull();
    const unprotectedData = '0800' + '0000' + ra + ta + bssid + '1000' + llcPayload;
    expect(decodePacket(unprotectedData, { linkType: 105 }).layers[0]?.nextProtocol).toBe('llc');
  });

  it('maps Linux SLL ARPHRD values to the if_arp.h names', () => {
    const expected: [number, string][] = [
      [1, 'Ethernet'],
      [6, 'IEEE 802'],
      [7, 'ARCNET'],
      [8, 'LocalTalk'],
      [15, 'Frame Relay DLCI'],
      [19, 'ATM'],
      [24, 'IEEE 1394 (FireWire)'],
      [256, 'SLIP'],
      [512, 'PPP'],
      [519, 'Raw IP'],
      [768, 'IP-in-IP Tunnel'],
      [769, 'IPv6 Tunnel'],
      [772, 'Loopback'],
      [774, 'FDDI'],
      [776, 'IPv6-in-IPv4 (SIT)'],
      [778, 'IPGRE'],
      [801, 'IEEE 802.11'],
      [803, 'IEEE 802.11 Radiotap'],
      [823, 'IPv6 GRE (IP6GRE)'],
      [65534, 'None'],
    ];
    const inner = ipv4TcpPacket('');
    for (const [arp, name] of expected) {
      const arpHex = arp.toString(16).padStart(4, '0');
      const sll = '0000' + arpHex + '0006' + '0011223344550000' + '0800' + inner;
      const decoded = decodePacket(sll, { linkType: 113 });
      const field = decoded.layers[0]?.fields.find((candidate) => candidate.name === 'ARPHRD Type');
      expect(field?.displayValue).toBe(name + ' (0x' + arpHex + ')');
    }
  });
});

describe('hex extractor and ASN.1 audit fixes', () => {
  it('does not treat single-line colon-grouped hex as an offset hexdump', () => {
    const r = extractHexFromInput('0011:2233:4455');
    expect(r.hex).toBe('001122334455');
    expect(r.detectedFormat).not.toContain('hexdump');
  });

  it('handles Wireshark 2-space ASCII columns and caps the final line by column width', () => {
    const dump = [
      '0000  00 11 22 33 44 55 66 77  88 99 aa bb cc dd ee ff  |.."3DUfw........|',
      '0010  45 00 00 28 1c 46 40 00  40 06 00 00 c0 a8 01 02  |E..(.F@.@.......|',
    ].join('\n');
    const r = extractHexFromInput(dump);
    expect(r.detectedFormat).toBe('wireshark-hexdump');
    expect(r.hex).toBe(
      '00112233445566778899aabbccddeeff' + '450000281c46400040060000c0a80102',
    );
  });

  it('ignores plain English words and extracts only the C-array initializer body', () => {
    expect(extractHexFromInput('hello').hex).toBe('');
    const carray = extractHexFromInput('uint8_t pkt[] = { 0x45, 0x00, 0x3c };');
    expect(carray.hex).toBe('45003c');
    expect(carray.detectedFormat).toBe('c-array');
  });

  it('rejects prose blobs instead of mining hex-only words out of sentences', () => {
    expect(extractHexFromInput('Please decode dead beef').hex).toBe('');
    expect(sanitizeHexString('Please decode dead beef')).toBe('');
    expect(hexToBytes('Please decode dead beef')).toHaveLength(0);
    // A declaration prefix outside the C-array initializer body is still fine.
    expect(extractHexFromInput('uint8_t pkt[] = { 0xde, 0xad, 0xbe, 0xef };').hex).toBe('deadbeef');
  });

  it('bounds ASN.1 oversized integers, OID subidentifiers and >6-byte lengths', () => {
    const huge = decodeSignedInteger(new Uint8Array(65).fill(0xff));
    expect(typeof huge).toBe('string');
    expect(String(huge)).toContain('0x');
    expect(String(huge).length).toBeLessThan(200);

    const oidBytes = new Uint8Array(24).fill(0x81);
    oidBytes[23] = 0x00;
    const oid = decodeOID(oidBytes);
    expect(typeof oid).toBe('string');
    expect(oid.length).toBeLessThan(200);

    const tooLongLength = new Uint8Array([0x02, 0x87, 1, 2, 3, 4, 5, 6, 7, 0x00]);
    expect(parseASN1(tooLongLength)).toBeNull();
  });
});

describe('sanitizer and doc fallback audit fixes', () => {
  it('uses a positive allowlist and drops title/plaintext/xmp/noembed/noframes', () => {
    const clean = sanitizeDocHtml(
      '<title>TITLEBAD</title><xmp>XMPBAD</xmp><noembed>NOEMBEDBAD</noembed>' +
        '<noframes>NOFRAMESBAD</noframes><unknown-tag>ok</unknown-tag>' +
        '<span>keep</span><font>legacy</font>',
    );
    expect(clean).not.toContain('TITLEBAD');
    expect(clean).not.toContain('XMPBAD');
    expect(clean).not.toContain('NOEMBEDBAD');
    expect(clean).not.toContain('NOFRAMESBAD');
    expect(clean).not.toContain('<unknown-tag');
    expect(clean).not.toContain('<font');
    expect(clean).toContain('<span>keep</span>');
    expect(clean).toContain('ok');
    expect(clean).toContain('legacy');

    const plaintext = sanitizeDocHtml('<p>before</p><plaintext>PLAINTEXTBAD');
    expect(plaintext).not.toContain('PLAINTEXTBAD');
  });

  it('covers all parser-emitted protocol names with doc fallback keys', () => {
    const keys = [
      'PPPOE DISCOVERY',
      'PPPOE SESSION',
      'MPLS LSP PING',
      'HTTP',
      'HTTP/2',
      'SYSLOG',
      'VRRPV2',
      'VRRPV3',
      'L2TPV3 CONTROL',
      'NETSTREAM V8',
      'IGMPV1',
      'IGMPV2',
      'IGMPV3',
      'MLDV1',
      'MLDV2',
      'LINUX COOKED CAPTURE V1',
      'LINUX COOKED CAPTURE V2',
      'IEEE 802.11',
    ];
    for (const key of keys) {
      expect(Object.prototype.hasOwnProperty.call(PROTOCOL_DOC_KEY_MAP, key)).toBe(true);
    }
    const http2Layer = {
      id: 'http2',
      protocol: 'HTTP/2',
      layerCategory: 'Application' as const,
      summary: '',
      headerLength: 1,
      offset: 0,
      length: 1,
      fields: [],
    };
    expect(resolveDocKeyForLayer(http2Layer)).toBe('cd_feature_application-layer');
  });

  it('keeps nanosecond timestamp precision fields on PcapFrame', () => {
    const frame: PcapFrame = {
      index: 0,
      timestampUs: 1_000_000_001_500,
      timestampSec: 1000,
      timestampNsec: 1500,
      capturedLen: 1,
      originalLen: 1,
      linkType: 1,
      linkTypeName: 'Ethernet',
      hex: '00',
    };
    expect(frame.timestampUs).toBe(1_000_000_001_500);
    expect(frame.timestampSec).toBe(1000);
    expect(frame.timestampNsec).toBe(1500);
  });
});
