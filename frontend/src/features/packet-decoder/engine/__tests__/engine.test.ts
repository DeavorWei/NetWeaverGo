import { describe, expect, it } from 'vitest';
import { PacketReader } from '../PacketReader';
import { convertASN1ToFields, decodeOID, getASN1TypeName, parseASN1, parseNestedBER } from '../asn1';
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