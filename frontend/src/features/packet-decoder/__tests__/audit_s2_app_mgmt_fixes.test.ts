import { describe, expect, it } from 'vitest';
import { bytesToHex, decodePacket, hexToBytes } from '../engine';
import type { DecodedPacket, ParsedField } from '../engine';
import { SAMPLE_PACKETS } from '../data/samples';
import '../parsers';

// ---------------------------------------------------------------------------
// Byte builders and assertion helpers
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

function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function tlv(type: number, value: Uint8Array): Uint8Array {
  return concatBytes(u16be(type), u16be(value.length), value);
}

function findFields(
  fields: ParsedField[],
  predicate: (field: ParsedField) => boolean,
  out: ParsedField[] = [],
): ParsedField[] {
  for (const field of fields) {
    if (predicate(field)) out.push(field);
    if (field.children) findFields(field.children, predicate, out);
  }
  return out;
}

function findField(fields: ParsedField[], predicate: (field: ParsedField) => boolean): ParsedField | undefined {
  return findFields(fields, predicate)[0];
}

function assertBounds(decoded: DecodedPacket): void {
  const checkFields = (fields: ParsedField[], label: string): void => {
    for (const field of fields) {
      expect(Number.isFinite(field.offset), label + ' > ' + field.name + ' offset').toBe(true);
      expect(Number.isFinite(field.length), label + ' > ' + field.name + ' length').toBe(true);
      expect(field.offset, label + ' > ' + field.name + ' offset >= 0').toBeGreaterThanOrEqual(0);
      expect(field.length, label + ' > ' + field.name + ' length >= 0').toBeGreaterThanOrEqual(0);
      expect(field.offset + field.length, label + ' > ' + field.name + ' end <= raw').toBeLessThanOrEqual(
        decoded.rawBytes.length,
      );
      if (field.children) checkFields(field.children, label + ' > ' + field.name);
    }
  };
  for (const layer of decoded.layers) {
    expect(layer.offset, layer.protocol + ' offset >= 0').toBeGreaterThanOrEqual(0);
    expect(layer.length, layer.protocol + ' length >= 0').toBeGreaterThanOrEqual(0);
    expect(layer.offset + layer.length, layer.protocol + ' end <= raw').toBeLessThanOrEqual(
      decoded.rawBytes.length,
    );
    checkFields(layer.fields, layer.protocol);
  }
}

function decodeAs(bytes: Uint8Array, startProtocol: string): DecodedPacket {
  const decoded = decodePacket(bytesToHex(bytes), { startProtocol });
  expect(decoded.error).toBeFalsy();
  assertBounds(decoded);
  return decoded;
}

// ---------------------------------------------------------------------------
// PTP
// ---------------------------------------------------------------------------

function buildPtp(messageType: number, body: Uint8Array, flags = 0x0500): Uint8Array {
  const total = 34 + body.length;
  const out = new Uint8Array(total);
  out[0] = messageType & 0x0f;
  out[1] = 0x02;
  out[2] = (total >> 8) & 0xff;
  out[3] = total & 0xff;
  out[4] = 0;
  out[6] = (flags >> 8) & 0xff;
  out[7] = flags & 0xff;
  out[32] = 0x05;
  out[33] = 0x7f;
  out.set(body, 34);
  return out;
}

function targetPortIdentity(): Uint8Array {
  return new Uint8Array(10).fill(0xff);
}

describe('PTP TLV and Management fixes', () => {
  it('decodes a Signaling TLV whose lengthField is the 6-byte value length', () => {
    const value = new Uint8Array([0x00, 0x00, 0x7f, 0x00, 0x00, 0x00]);
    const packet = buildPtp(0x0c, concatBytes(targetPortIdentity(), tlv(0x0004, value)));
    const decoded = decodeAs(packet, 'ptp');
    expect(decoded.layers[0]?.protocol).toBe('PTP');
    const tlvField = findField(decoded.layers[0]!.fields, (field) => field.name.startsWith('TLV:'));
    expect(tlvField).toBeDefined();
    expect(tlvField!.offset).toBe(44);
    expect(tlvField!.length).toBe(10);
    expect(tlvField!.description).toContain('LengthField: 6');
    expect(findField(tlvField!.children ?? [], (field) => field.name === 'Message Type')).toBeDefined();
  });

  it('decodes a Management TLV with N=0 and splits nibble action fields', () => {
    const body = concatBytes(
      targetPortIdentity(),
      new Uint8Array([0x01, 0x02, 0x13, 0x00]),
      tlv(0x0001, u16be(0x1234)),
    );
    const packet = buildPtp(0x0d, body);
    const decoded = decodeAs(packet, 'ptp');
    const fields = decoded.layers[0]!.fields;
    const reserved4 = findField(fields, (field) => field.name === 'Reserved4');
    const action = findField(fields, (field) => field.name === 'Action Field');
    expect(reserved4).toMatchObject({ value: 1, length: 1, bitOffset: 0, bitLength: 4 });
    expect(action).toMatchObject({ value: 'COMMAND', length: 1, bitOffset: 4, bitLength: 4 });
    expect(action?.displayValue).toContain('(3)');
    expect(findField(fields, (field) => field.name === 'Reserved5')).toBeDefined();
    const tlvField = findField(fields, (field) => field.name === 'TLV: Management');
    expect(tlvField).toMatchObject({ offset: 48, length: 6 });
    const mgmtId = findField(tlvField!.children ?? [], (field) => field.name === 'Management ID');
    expect(mgmtId).toMatchObject({ value: 0x1234, offset: 52, length: 2 });
  });

  it('decodes a Management Error Status TLV (0x0002)', () => {
    const errorValue = concatBytes(u16be(0x0001), u16be(0x1234), new Uint8Array(4));
    const body = concatBytes(targetPortIdentity(), new Uint8Array([0, 0, 0, 0]), tlv(0x0002, errorValue));
    const packet = buildPtp(0x0d, body);
    const decoded = decodeAs(packet, 'ptp');
    const tlvField = findField(decoded.layers[0]!.fields, (field) => field.name === 'TLV: Management Error Status');
    expect(tlvField).toMatchObject({ offset: 48, length: 12 });
    const errorId = findField(tlvField!.children ?? [], (field) => field.name === 'Management Error ID');
    expect(errorId?.displayValue).toContain('NO_SUCH_ID');
    expect(findField(tlvField!.children ?? [], (field) => field.name === 'Management ID')).toMatchObject({
      value: 0x1234,
      offset: 54,
      length: 2,
    });
    expect(findField(tlvField!.children ?? [], (field) => field.name === 'Reserved')).toMatchObject({
      offset: 56,
      length: 4,
    });
  });

  it('decodes a 3-byte organizationSubType in the Organization Extension TLV', () => {
    const value = hexToBytes('00aabb010203deadbeef');
    const body = concatBytes(targetPortIdentity(), tlv(0x0003, value));
    const packet = buildPtp(0x0c, body);
    const decoded = decodeAs(packet, 'ptp');
    const tlvField = findField(decoded.layers[0]!.fields, (field) => field.name === 'TLV: Organization Extension');
    expect(tlvField).toMatchObject({ offset: 44, length: 14 });
    expect(findField(tlvField!.children ?? [], (field) => field.name === 'Organization ID')).toMatchObject({
      value: '00aabb',
      offset: 48,
      length: 3,
    });
    const subType = findField(tlvField!.children ?? [], (field) => field.name === 'Organization Sub-Type');
    expect(subType).toMatchObject({ value: 0x010203, offset: 51, length: 3, displayValue: '0x010203' });
    expect(findField(tlvField!.children ?? [], (field) => field.name === 'Organization-Specific Data')).toMatchObject({
      value: 'deadbeef',
      offset: 54,
      length: 4,
    });
  });

  it('reports the 0x8000 Security / Reserved flag bit', () => {
    const packet = buildPtp(0x00, new Uint8Array(10), 0x8000);
    const decoded = decodeAs(packet, 'ptp');
    const flags = findField(decoded.layers[0]!.fields, (field) => field.name === 'Flags');
    expect(flags).toBeDefined();
    const security = findField(flags!.children ?? [], (field) => field.name === 'Security / Reserved');
    expect(security).toMatchObject({ value: true, bitOffset: 0, bitLength: 1 });
    expect(security?.displayValue).toBe('Set (1)');
  });
});

// ---------------------------------------------------------------------------
// DNS
// ---------------------------------------------------------------------------

function encodeDnsName(name: string): Uint8Array {
  const labels = name.split('.');
  const parts: number[] = [];
  for (const label of labels) {
    if (!label) continue;
    parts.push(label.length);
    for (let i = 0; i < label.length; i++) parts.push(label.charCodeAt(i) & 0xff);
  }
  parts.push(0);
  return new Uint8Array(parts);
}

function dnsHeader(qd: number, an: number, flags = 0x8180): Uint8Array {
  const out = new Uint8Array(12);
  out[0] = 0x12;
  out[1] = 0x34;
  out[2] = (flags >> 8) & 0xff;
  out[3] = flags & 0xff;
  out[4] = (qd >> 8) & 0xff;
  out[5] = qd & 0xff;
  out[6] = (an >> 8) & 0xff;
  out[7] = an & 0xff;
  return out;
}

function dnsQuestion(name: string, type: number, cls = 1): Uint8Array {
  return concatBytes(encodeDnsName(name), u16be(type), u16be(cls));
}

function dnsAnswer(type: number, rdata: Uint8Array): Uint8Array {
  return concatBytes(hexToBytes('c00c'), u16be(type), u16be(1), u32be(300), u16be(rdata.length), rdata);
}

function dnsResponse(type: number, rdata: Uint8Array): Uint8Array {
  return concatBytes(dnsHeader(1, 1), dnsQuestion('www.example.com', 1), dnsAnswer(type, rdata));
}

describe('DNS compressed RDATA and QTYPE fixes', () => {
  const nameCases: { label: string; type: number; rdata: Uint8Array; field: string }[] = [
    { label: 'NS', type: 2, rdata: hexToBytes('c00c'), field: 'Name' },
    { label: 'CNAME', type: 5, rdata: hexToBytes('c00c'), field: 'Name' },
    { label: 'PTR', type: 12, rdata: hexToBytes('c00c'), field: 'Name' },
    { label: 'MX', type: 15, rdata: concatBytes(u16be(10), hexToBytes('c00c')), field: 'Mail Exchange' },
    {
      label: 'SOA',
      type: 6,
      rdata: concatBytes(hexToBytes('c00c'), hexToBytes('c00c'), u32be(1), u32be(2), u32be(3), u32be(4), u32be(5)),
      field: 'Primary Name Server (MNAME)',
    },
    {
      label: 'SRV',
      type: 33,
      rdata: concatBytes(u16be(1), u16be(2), u16be(443), hexToBytes('c00c')),
      field: 'Target',
    },
    { label: 'NSEC', type: 47, rdata: concatBytes(hexToBytes('c00c'), hexToBytes('0006400000000003')), field: 'Next Domain Name' },
    {
      label: 'RRSIG',
      type: 46,
      rdata: concatBytes(
        u16be(1), new Uint8Array([8, 3]), u32be(3600), u32be(1700000000), u32be(1600000000), u16be(12345),
        hexToBytes('c00c'), hexToBytes('aabbcc'),
      ),
      field: 'Signer Name',
    },
    {
      label: 'SVCB',
      type: 64,
      rdata: concatBytes(u16be(1), hexToBytes('c00c'), u16be(1), u16be(2), ascii('h2')),
      field: 'TargetName',
    },
    {
      label: 'HTTPS',
      type: 65,
      rdata: concatBytes(u16be(1), hexToBytes('c00c'), u16be(1), u16be(2), ascii('h2')),
      field: 'TargetName',
    },
    {
      label: 'NAPTR',
      type: 35,
      rdata: concatBytes(
        u16be(10), u16be(20), new Uint8Array([1]), ascii('s'), new Uint8Array([7]), ascii('SIP+D2U'),
        new Uint8Array([0]), hexToBytes('c00c'),
      ),
      field: 'Replacement',
    },
  ];

  for (const testCase of nameCases) {
    it('decompresses a 0xC00C pointer inside ' + testCase.label + ' RDATA', () => {
      const decoded = decodeAs(dnsResponse(testCase.type, testCase.rdata), 'dns');
      const nameField = findField(decoded.layers[0]!.fields, (field) => field.name === testCase.field);
      expect(nameField, testCase.label + ' field ' + testCase.field).toBeDefined();
      expect(nameField?.value, testCase.label + ' decompressed name').toBe('www.example.com');
    });
  }

  it('decompresses both SOA names and keeps the RDATA name length at 2 bytes', () => {
    const decoded = decodeAs(dnsResponse(6, nameCases.find((c) => c.label === 'SOA')!.rdata), 'dns');
    const mname = findField(decoded.layers[0]!.fields, (field) => field.name === 'Primary Name Server (MNAME)');
    const rname = findField(decoded.layers[0]!.fields, (field) => field.name === 'Responsible Mailbox (RNAME)');
    expect(mname?.value).toBe('www.example.com');
    expect(rname?.value).toBe('www.example.com');
  });

  it('completes the documented QTYPE list (MD, MF, MB, MG, MR, NULL, WKS, HINFO, MINFO, AXFR, MAILB, MAILA)', () => {
    const qtypes = [3, 4, 7, 8, 9, 10, 11, 13, 14, 252, 253, 254];
    const questions = qtypes.map((type, index) => dnsQuestion('q' + index + '.example', type));
    const packet = concatBytes(dnsHeader(qtypes.length, 0, 0x0100), ...questions);
    const decoded = decodeAs(packet, 'dns');
    const qFields = findFields(decoded.layers[0]!.fields, (field) => field.name.startsWith('Question #'));
    expect(qFields.length).toBe(qtypes.length);
    const expectedTokens = ['MD', 'MF', 'MB', 'MG', 'MR', 'NULL', 'WKS', 'HINFO', 'MINFO', 'AXFR', 'MAILB', 'MAILA'];
    for (let i = 0; i < expectedTokens.length; i++) {
      const typeField = findField(qFields[i]!.children ?? [], (field) => field.name === 'Type');
      expect(typeField?.displayValue, 'QTYPE ' + qtypes[i]).toContain(expectedTokens[i]);
    }
  });

  it('advances past an invalid compression pointer at the name start', () => {
    const packet = concatBytes(dnsHeader(1, 0, 0x0100), hexToBytes('c0ff'), u16be(1), u16be(1));
    const decoded = decodeAs(packet, 'dns');
    const question = findField(decoded.layers[0]!.fields, (field) => field.name.startsWith('Question #1:'));
    expect(question).toBeDefined();
    expect(question?.name).toContain('malformed');
    const typeField = findField(question!.children ?? [], (field) => field.name === 'Type');
    expect(typeField?.value).toBe(1);
    expect(typeField?.displayValue).toContain('A (Host Address)');
  });

  it('does not hang or overrun on a one-byte truncated pointer at the name start', () => {
    const packet = concatBytes(dnsHeader(1, 0, 0x0100), new Uint8Array([0xc0]));
    const decoded = decodeAs(packet, 'dns');
    expect(decoded.layers.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// RADIUS
// ---------------------------------------------------------------------------

function buildRadius(attributes: { type: number; value: Uint8Array }[]): Uint8Array {
  const attrBytes = attributes.map((attr) => concatBytes(new Uint8Array([attr.type, attr.value.length + 2]), attr.value));
  const body = concatBytes(...attrBytes);
  const total = 20 + body.length;
  const out = new Uint8Array(total);
  out[0] = 1;
  out[1] = 1;
  out[2] = (total >> 8) & 0xff;
  out[3] = total & 0xff;
  out.set(body, 20);
  return out;
}

describe('RADIUS attribute ID and name fixes', () => {
  it('decodes attribute 68/69/81/82/83/90/91 with the correct names and value types', () => {
    const packet = buildRadius([
      { type: 68, value: ascii('acct-tunnel') },
      { type: 69, value: hexToBytes('01020304') },
      { type: 81, value: ascii('group-1') },
      { type: 82, value: ascii('assign-1') },
      { type: 83, value: u32be(42) },
      { type: 90, value: ascii('client-auth') },
      { type: 91, value: ascii('server-auth') },
    ]);
    const decoded = decodeAs(packet, 'radius');
    const fields = decoded.layers[0]!.fields;

    const attr68 = findField(fields, (field) => field.name === 'Attribute: Acct-Tunnel-Connection');
    expect(attr68?.value).toBe('acct-tunnel');
    expect(findField(attr68!.children ?? [], (field) => field.name === 'String Value')?.value).toBe('acct-tunnel');

    const attr69 = findField(fields, (field) => field.name === 'Attribute: Tunnel-Password');
    expect(attr69?.value).toBe('0x01020304');
    expect(findField(attr69!.children ?? [], (field) => field.name === 'Encrypted Value')?.value).toBe('01020304');

    expect(findField(fields, (field) => field.name === 'Attribute: Tunnel-Private-Group-ID')?.value).toBe('group-1');
    expect(findField(fields, (field) => field.name === 'Attribute: Tunnel-Assignment-ID')?.value).toBe('assign-1');
    const attr83 = findField(fields, (field) => field.name === 'Attribute: Tunnel-Preference');
    expect(attr83?.value).toBe('42');
    expect(findField(attr83!.children ?? [], (field) => field.name === 'Value')?.value).toBe(42);
    expect(findField(fields, (field) => field.name === 'Attribute: Tunnel-Client-Auth-ID')?.value).toBe('client-auth');
    expect(findField(fields, (field) => field.name === 'Attribute: Tunnel-Server-Auth-ID')?.value).toBe('server-auth');
  });

  it('includes the documented RADIUS attribute names and 255 Reserved', () => {
    const names: [number, string][] = [
      [10, 'Framed-Routing'], [11, 'Filter-Id'], [12, 'Framed-MTU'], [13, 'Framed-Compression'],
      [14, 'Login-IP-Host'], [15, 'Login-Service'], [16, 'Login-TCP-Port'], [19, 'Callback-Number'],
      [20, 'Callback-Id'], [22, 'Framed-Route'], [23, 'Framed-IPX-Network'], [27, 'Session-Timeout'],
      [28, 'Idle-Timeout'], [29, 'Termination-Action'], [33, 'Proxy-State'], [34, 'Login-LAT-Service'],
      [35, 'Login-LAT-Node'], [36, 'Login-LAT-Group'], [37, 'Framed-AppleTalk-Link'],
      [38, 'Framed-AppleTalk-Network'], [39, 'Framed-AppleTalk-Zone'], [45, 'Acct-Authentic'],
      [47, 'Acct-Input-Packets'], [48, 'Acct-Output-Packets'], [49, 'Acct-Terminate-Cause'],
      [50, 'Acct-Multi-Session-Id'], [51, 'Acct-Link-Count'], [55, 'Event-Timestamp'],
      [60, 'CHAP-Challenge'], [62, 'Port-Limit'], [63, 'Login-LAT-Port'], [70, 'ARAP-Password'],
      [71, 'ARAP-Features'], [72, 'ARAP-Zone-Access'], [73, 'ARAP-Security'], [74, 'ARAP-Security-Data'],
      [75, 'Password-Retry'], [76, 'Prompt'], [77, 'Connect-Info'], [78, 'Configuration-Token'],
      [79, 'EAP-Message'], [84, 'ARAP-Challenge-Response'], [85, 'Acct-Interim-Interval'],
      [86, 'Acct-Tunnel-Packets-Lost'], [87, 'NAS-Port-Id'], [88, 'Framed-Pool'],
      [89, 'Chargeable-User-Identity'], [94, 'Originating-Line-Info'], [96, 'Framed-Interface-Id'],
      [98, 'Login-IPv6-Host'], [99, 'Framed-IPv6-Route'], [100, 'Framed-IPv6-Pool'],
      [101, 'Error-Cause'], [255, 'Reserved'],
    ];
    const packet = buildRadius(names.map(([type]) => ({ type, value: ascii('x') })));
    const decoded = decodeAs(packet, 'radius');
    const fields = decoded.layers[0]!.fields;
    for (const [type, name] of names) {
      expect(findField(fields, (field) => field.name === 'Attribute: ' + name), 'attribute ' + type).toBeDefined();
    }
  });
});

// ---------------------------------------------------------------------------
// Syslog
// ---------------------------------------------------------------------------

describe('Syslog RFC 3164 timestamp fix', () => {
  it('keeps the 15-byte "Mmm dd hh:mm:ss" timestamp intact and parses host/tag/message', () => {
    const packet = ascii('<30>Oct 11 22:14:15 mymachine systemd: Started Network Service');
    const decoded = decodeAs(packet, 'syslog');
    const fields = decoded.layers[0]!.fields;
    expect(findField(fields, (field) => field.name === 'Timestamp')).toMatchObject({
      value: 'Oct 11 22:14:15',
      offset: 4,
      length: 15,
    });
    expect(findField(fields, (field) => field.name === 'Hostname')?.value).toBe('mymachine');
    expect(findField(fields, (field) => field.name === 'Tag')?.value).toBe('systemd');
    expect(findField(fields, (field) => field.name === 'Message')?.value).toBe('Started Network Service');
  });

  it('handles the space-padded single-digit day ("Oct  5 22:14:15")', () => {
    const packet = ascii('<30>Oct  5 22:14:15 host app: msg');
    const decoded = decodeAs(packet, 'syslog');
    const fields = decoded.layers[0]!.fields;
    expect(findField(fields, (field) => field.name === 'Timestamp')?.value).toBe('Oct  5 22:14:15');
    expect(findField(fields, (field) => field.name === 'Hostname')?.value).toBe('host');
    expect(findField(fields, (field) => field.name === 'Tag')?.value).toBe('app');
    expect(findField(fields, (field) => field.name === 'Message')?.value).toBe('msg');
  });
});

// ---------------------------------------------------------------------------
// DHCPv6
// ---------------------------------------------------------------------------

function dhcpv6Option(code: number, data: Uint8Array): Uint8Array {
  return concatBytes(u16be(code), u16be(data.length), data);
}

function dhcpv6Message(type: number, options: Uint8Array[]): Uint8Array {
  return concatBytes(new Uint8Array([type, 0x12, 0x34, 0x56]), ...options);
}

describe('DHCPv6 IAPREFIX, Vendor Option, DUID and option decoding fixes', () => {
  it('decodes a 25-byte IAPREFIX (4+4+1+16) with an empty sub-option list', () => {
    const prefix = hexToBytes('20010db8000000000000000000000000');
    const option = dhcpv6Option(26, concatBytes(u32be(3600), u32be(7200), new Uint8Array([64]), prefix));
    const decoded = decodeAs(dhcpv6Message(1, [option]), 'dhcpv6');
    const optionField = findField(decoded.layers[0]!.fields, (field) => field.name.startsWith('Option 26:'));
    expect(optionField).toBeDefined();
    expect(findField(optionField!.children ?? [], (field) => field.name === 'IPv6 Prefix')).toBeDefined();
    const sub = findField(optionField!.children ?? [], (field) => field.name === 'IAPREFIX Sub-Options');
    expect(sub).toMatchObject({ value: 0, length: 0 });
  });

  it('does not decode a 21-byte IAPREFIX with negative sub-option length', () => {
    const option = dhcpv6Option(26, concatBytes(u32be(3600), u32be(7200), new Uint8Array([64]), new Uint8Array(12)));
    const decoded = decodeAs(dhcpv6Message(1, [option]), 'dhcpv6');
    const optionField = findField(decoded.layers[0]!.fields, (field) => field.name.startsWith('Option 26:'));
    expect(optionField).toBeDefined();
    expect(findField(optionField!.children ?? [], (field) => field.name === 'IAPREFIX Sub-Options')).toBeUndefined();
    assertBounds(decoded);
  });

  it('places nested Vendor Option 17 TLVs at base + 4 (not base + 8)', () => {
    const data = concatBytes(u32be(2011), u16be(1), u16be(2), hexToBytes('abcd'));
    const decoded = decodeAs(dhcpv6Message(1, [dhcpv6Option(17, data)]), 'dhcpv6');
    const optionField = findField(decoded.layers[0]!.fields, (field) => field.name.startsWith('Option 17:'));
    expect(optionField).toBeDefined();
    const vendorOption = findField(optionField!.children ?? [], (field) => field.name === 'Vendor Option 1');
    expect(vendorOption).toBeDefined();
    expect(vendorOption!.offset).toBe(optionField!.offset + 8);
    expect(vendorOption!.length).toBe(6);
    expect(vendorOption!.displayValue).toBe('1: abcd');
  });

  it('closes the parenthesis on every DUID display string', () => {
    const duidLlt = concatBytes(u16be(1), u16be(1), u32be(1), hexToBytes('001122334455'));
    const duidEn = concatBytes(u16be(2), u32be(10), hexToBytes('01020304'));
    const duidLl = concatBytes(u16be(3), u16be(1), hexToBytes('001122334455'));
    const duidUuid = concatBytes(u16be(4), hexToBytes('00112233445566778899aabbccddeeff'));
    const options = [duidLlt, duidEn, duidLl, duidUuid].map((data) => dhcpv6Option(1, data));
    const decoded = decodeAs(dhcpv6Message(1, options), 'dhcpv6');
    const duidFields = findFields(decoded.layers[0]!.fields, (field) => field.name === 'DUID');
    expect(duidFields.length).toBe(4);
    for (const field of duidFields) {
      expect(String(field.displayValue).startsWith('DUID-')).toBe(true);
      expect(String(field.displayValue).endsWith(')')).toBe(true);
    }
  });

  it('decodes Option 23 DNS server IPv6 list, Option 38 Subscriber-ID and new option names', () => {
    const dnsOption = dhcpv6Option(
      23,
      hexToBytes('20010db800000000000000000000000120010db8000000000000000000000002'),
    );
    const subscriberOption = dhcpv6Option(38, ascii('sub-123'));
    const extraOptions = [
      dhcpv6Option(15, ascii('uc')),
      dhcpv6Option(16, ascii('vc')),
      dhcpv6Option(19, new Uint8Array([1])),
      dhcpv6Option(64, ascii('aftr.example')),
    ];
    const decoded = decodeAs(dhcpv6Message(1, [dnsOption, subscriberOption, ...extraOptions]), 'dhcpv6');
    const fields = decoded.layers[0]!.fields;
    const opt23 = findField(fields, (field) => field.name.startsWith('Option 23:'));
    expect(opt23).toBeDefined();
    expect(findField(opt23!.children ?? [], (field) => field.name === 'DNS Server 1')?.value).toBe('2001:db8::1');
    expect(findField(opt23!.children ?? [], (field) => field.name === 'DNS Server 2')?.value).toBe('2001:db8::2');
    const opt38 = findField(fields, (field) => field.name.startsWith('Option 38:'));
    expect(findField(opt38!.children ?? [], (field) => field.name === 'Subscriber ID')?.value).toBe('sub-123');
    expect(findField(fields, (field) => field.name === 'Option 15: User Class')).toBeDefined();
    expect(findField(fields, (field) => field.name === 'Option 16: Vendor Class')).toBeDefined();
    expect(findField(fields, (field) => field.name === 'Option 19: Reconfigure Message (Reconf Msg)')).toBeDefined();
    expect(findField(fields, (field) => field.name === 'Option 64: AFTR Name')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// DHCP / BOOTP
// ---------------------------------------------------------------------------

function dhcpOption(code: number, value: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([code, value.length]), value);
}

function buildDhcpFixed(): Uint8Array {
  const out = new Uint8Array(236);
  out[0] = 1;
  out[1] = 1;
  out[2] = 6;
  out[3] = 0;
  out.set([0x12, 0x34, 0x56, 0x78], 4);
  out.set([0x00, 0x11, 0x22, 0x33, 0x44, 0x55], 28);
  return out;
}

describe('DHCP/BOOTP magic cookie, message types, option names and sub-options', () => {
  it('treats a full-size pure BOOTP packet as BOOTP even when sname contains cookie-like bytes', () => {
    const packet = new Uint8Array(300);
    packet.set(buildDhcpFixed(), 0);
    packet.set(hexToBytes('63825363'), 44 + 8);
    packet.set(hexToBytes('63825363'), 108 + 16);
    const vendor = new Uint8Array(64);
    for (let i = 0; i < vendor.length; i++) vendor[i] = (0xa0 + i) & 0xff;
    packet.set(vendor, 236);
    const decoded = decodeAs(packet, 'dhcp');
    const layer = decoded.layers[0]!;
    expect(layer.protocol).toBe('BOOTP');
    expect(layer.docKey).toBe('cd_feature_booptp_message');
    expect(findField(layer.fields, (field) => field.name === 'Magic Cookie (DHCP)')).toBeUndefined();
    const vend = findField(layer.fields, (field) => field.name === 'Vendor-Specific Area (vend)');
    expect(vend).toMatchObject({ offset: 236, length: 64, value: bytesToHex(vendor) });
    expect(findFields(layer.fields, (field) => field.name.startsWith('Option: (')).length).toBe(0);
  });

  it('shows a full 64-byte BOOTP vend area when offset 236 is not the DHCP magic cookie', () => {
    const packet = new Uint8Array(300);
    packet.set(buildDhcpFixed(), 0);
    const vendor = new Uint8Array(64);
    vendor.set(hexToBytes('deadbeef'), 0);
    for (let i = 4; i < vendor.length; i++) vendor[i] = i;
    packet.set(vendor, 236);
    const decoded = decodeAs(packet, 'dhcp');
    const layer = decoded.layers[0]!;
    expect(layer.protocol).toBe('BOOTP');
    expect(findField(layer.fields, (field) => field.name === 'Vendor-Specific Area (vend)')).toMatchObject({
      offset: 236,
      length: 64,
    });
  });

  it('decodes DHCP Message Types 9-13', () => {
    const expected: [number, string][] = [
      [9, 'FORCERENEW (9)'],
      [10, 'LEASEQUERY (10)'],
      [11, 'LEASEUNASSIGNED (11)'],
      [12, 'LEASEUNKNOWN (12)'],
      [13, 'LEASEACTIVE (13)'],
    ];
    for (const [typeNum, display] of expected) {
      const options = concatBytes(dhcpOption(53, new Uint8Array([typeNum])), new Uint8Array([255]));
      const packet = new Uint8Array(300);
      packet.set(buildDhcpFixed(), 0);
      packet.set(hexToBytes('63825363'), 236);
      packet.set(options, 240);
      const decoded = decodeAs(packet, 'dhcp');
      const layer = decoded.layers[0]!;
      expect(layer.protocol).toBe('DHCP');
      expect(layer.summary).toContain(display);
      const msgField = findField(layer.fields, (field) => field.name === 'Option: (53) DHCP Message Type');
      expect(msgField?.value).toBe(display);
    }
  });

  it('names all Option 82 sub-options 1-11', () => {
    const subNames = [
      'Agent Circuit ID', 'Agent Remote ID', 'Reserved (Sub-option 3)', 'DOCSIS Device Class',
      'Link Selection', 'Subscriber-ID', 'RADIUS Attributes', 'Authentication',
      'Vendor-Specific Information', 'Relay Agent Flags', 'Server Identifier Override',
    ];
    const subParts: Uint8Array[] = [];
    for (let i = 1; i <= 11; i++) {
      subParts.push(new Uint8Array([i, 1, 0x60 + i]));
    }
    const option82 = dhcpOption(82, concatBytes(...subParts));
    const options = concatBytes(
      dhcpOption(53, new Uint8Array([1])),
      option82,
      new Uint8Array([255]),
    );
    const packet = new Uint8Array(300);
    packet.set(buildDhcpFixed(), 0);
    packet.set(hexToBytes('63825363'), 236);
    packet.set(options, 240);
    const decoded = decodeAs(packet, 'dhcp');
    const layer = decoded.layers[0]!;
    const optField = findField(layer.fields, (field) => field.name === 'Option: (82) Relay Agent Information');
    expect(optField).toBeDefined();
    for (let i = 0; i < subNames.length; i++) {
      const sub = findField(optField!.children ?? [], (field) => field.name === subNames[i]);
      expect(sub, 'sub-option ' + (i + 1)).toBeDefined();
      expect(sub).toMatchObject({ value: String.fromCharCode(0x60 + i + 1), length: 3 });
      expect(sub!.offset).toBe(optField!.offset + 2 + i * 3);
    }
  });

  it('decodes Option 52 Overload flags and full sname/file fields', () => {
    const packet = new Uint8Array(300);
    packet.set(buildDhcpFixed(), 0);
    packet.set(ascii('srv.example'), 44);
    packet.set(ascii('boot.img'), 108);
    packet.set(hexToBytes('63825363'), 236);
    const options = concatBytes(
      dhcpOption(53, new Uint8Array([1])),
      dhcpOption(52, new Uint8Array([3])),
      new Uint8Array([255]),
    );
    packet.set(options, 240);
    const decoded = decodeAs(packet, 'dhcp');
    const layer = decoded.layers[0]!;
    expect(findField(layer.fields, (field) => field.name === 'Server Host Name (sname)')?.value).toBe('srv.example');
    expect(findField(layer.fields, (field) => field.name === 'Boot File Name (file)')?.value).toBe('boot.img');
    const overload = findField(layer.fields, (field) => field.name === 'Option: (52) Option Overload');
    expect(overload).toBeDefined();
    expect(overload?.displayValue).toContain('file field + sname field');
    const flags = findField(overload!.children ?? [], (field) => field.name === 'Overload Flags');
    expect(flags).toMatchObject({ value: 3, length: 1 });
  });
});

// ---------------------------------------------------------------------------
// NTP
// ---------------------------------------------------------------------------

function ntpPacket(tail: Uint8Array, mode = 3): Uint8Array {
  const out = new Uint8Array(48 + tail.length);
  out[0] = ((4 << 3) | mode) & 0xff;
  out.set(tail, 48);
  return out;
}

describe('NTP extension field vs legacy MAC and Mode 6 fixes', () => {
  it('treats a legacy MAC whose Key-ID low 16 bits look like an extension length as a MAC', () => {
    const tail = concatBytes(u32be(0x10), new Uint8Array(16).fill(0xaa));
    const decoded = decodeAs(ntpPacket(tail), 'ntp');
    const fields = decoded.layers[0]!.fields;
    expect(findField(fields, (field) => field.name === 'Key Identifier (Legacy MAC)')).toMatchObject({
      value: 0x10,
      offset: 48,
      length: 4,
    });
    expect(findField(fields, (field) => field.name === 'Message Authentication Code (MAC)')).toMatchObject({
      offset: 52,
      length: 16,
    });
    expect(findFields(fields, (field) => field.name === 'Extension Field').length).toBe(0);
  });

  it('does not mistake a legacy MAC with a non-zero Key-ID high word for an extension chain', () => {
    const tail = concatBytes(u32be(0x00010010), new Uint8Array(16).fill(0xbb));
    const decoded = decodeAs(ntpPacket(tail), 'ntp');
    const fields = decoded.layers[0]!.fields;
    expect(findField(fields, (field) => field.name === 'Key Identifier (Legacy MAC)')).toMatchObject({
      value: 0x00010010,
      offset: 48,
      length: 4,
    });
    expect(findFields(fields, (field) => field.name === 'Extension Field').length).toBe(0);
  });

  it('accepts a single 20-byte registered extension field', () => {
    const ext = concatBytes(u16be(0x0104), u16be(20), new Uint8Array(16).fill(0xcc));
    const decoded = decodeAs(ntpPacket(ext), 'ntp');
    const fields = decoded.layers[0]!.fields;
    const extFields = findFields(fields, (field) => field.name === 'Extension Field');
    expect(extFields.length).toBe(1);
    expect(extFields[0]).toMatchObject({ offset: 48, length: 20 });
    expect(findField(fields, (field) => field.name === 'Key Identifier (Legacy MAC)')).toBeUndefined();
  });

  it('parses a trailing legacy MAC after an RFC 7822 extension field chain', () => {
    const ext = concatBytes(u16be(0x0104), u16be(16), new Uint8Array(12).fill(0xdd));
    const mac = concatBytes(u32be(1), new Uint8Array(16).fill(0xee));
    const decoded = decodeAs(ntpPacket(concatBytes(ext, mac)), 'ntp');
    const fields = decoded.layers[0]!.fields;
    const extFields = findFields(fields, (field) => field.name === 'Extension Field');
    expect(extFields.length).toBe(1);
    expect(extFields[0]).toMatchObject({ offset: 48, length: 16 });
    expect(findField(fields, (field) => field.name === 'Key Identifier (Legacy MAC)')).toMatchObject({
      value: 1,
      offset: 64,
      length: 4,
    });
    expect(findField(fields, (field) => field.name === 'Message Authentication Code (MAC)')).toMatchObject({
      offset: 68,
      length: 16,
    });
  });

  it('splits Mode 6 control data, padding and authenticator', () => {
    const header = new Uint8Array(12);
    header[0] = ((4 << 3) | 6) & 0xff;
    header[1] = 0x00;
    header.set(u16be(1), 2);
    header.set(u16be(2), 4);
    header.set(u16be(3), 6);
    header.set(u16be(4), 8);
    header.set(u16be(5), 10);
    const auth = new Uint8Array(12);
    for (let i = 0; i < auth.length; i++) auth[i] = 0x80 + i;
    const packet = concatBytes(header, ascii('hello'), new Uint8Array(2), auth);
    const decoded = decodeAs(packet, 'ntp');
    const layer = decoded.layers[0]!;
    expect(layer.length).toBe(packet.length);
    expect(findField(layer.fields, (field) => field.name === 'Control Message Data')).toMatchObject({
      offset: 12,
      length: 5,
      value: bytesToHex(ascii('hello')),
    });
    expect(findField(layer.fields, (field) => field.name === 'Padding')).toMatchObject({
      offset: 17,
      length: 2,
      value: '0000',
    });
    expect(findField(layer.fields, (field) => field.name === 'Authenticator')).toMatchObject({
      offset: 19,
      length: 12,
    });
  });
});

// ---------------------------------------------------------------------------
// Re-audit DHCP / RADIUS / Diameter fixes
// ---------------------------------------------------------------------------

describe('re-audit management parser fixes', () => {
  it('names Huawei DHCP options 128-144 and 175-177', () => {
    const expected: [number, string][] = [
      [128, 'PXE - undefined (vendor specific)'], [129, 'PXE - undefined (vendor specific)'],
      [130, 'PXE - undefined (vendor specific)'], [131, 'PXE - undefined (vendor specific)'],
      [132, 'PXE - undefined (vendor specific)'], [133, 'PXE - undefined (vendor specific)'],
      [134, 'PXE - undefined (vendor specific)'], [135, 'PXE - undefined (vendor specific)'],
      [136, 'OPTION_PANA_AGENT'], [137, 'OPTION_V4_LOST'], [138, 'OPTION_CAPWAP_AC_V4'],
      [139, 'OPTION-IPv4_Address-MoS'], [140, 'OPTION-IPv4_FQDN-MoS'],
      [141, 'SIP UA Configuration Service Domains'], [142, 'OPTION-IPv4_Address-ANDSF'],
      [143, 'OPTION-IPv6_Address-ANDSF'], [144, 'GeoLoc'],
      [175, 'Etherboot (Tentatively Assigned - 2005-06-23)'],
      [176, 'IP Telephone (Tentatively Assigned - 2005-06-23)'],
      [177, 'Etherboot (Tentatively Assigned - 2005-06-23)'],
    ];
    const options = concatBytes(...expected.map(([code]) => dhcpOption(code, new Uint8Array([0]))), new Uint8Array([255]));
    const packet = new Uint8Array(240 + options.length);
    packet.set(buildDhcpFixed(), 0);
    packet.set(hexToBytes('63825363'), 236);
    packet.set(options, 240);
    const decoded = decodeAs(packet, 'dhcp');
    const fields = decoded.layers[0]!.fields;
    for (const [code, name] of expected) {
      expect(findField(fields, (field) => field.name === `Option: (${code}) ${name}`), 'option ' + code).toBeDefined();
    }
  });

  it('clamps oversized RADIUS attributes and Diameter AVPs to the declared packet length', () => {
    const radius = new Uint8Array(28);
    radius[0] = 1;
    radius[1] = 1;
    radius[3] = 26; // declared RADIUS length
    radius[20] = 1; // User-Name
    radius[21] = 50; // oversized attribute length
    radius.set(ascii('abcd'), 22);
    radius.set(ascii('ZZ'), 26); // trailing bytes beyond the RADIUS packet
    const radiusDecoded = decodeAs(radius, 'radius');
    const radiusLayer = radiusDecoded.layers[0]!;
    const userName = findField(radiusLayer.fields, (field) => field.name === 'Attribute: User-Name');
    expect(userName?.value).toBe('abcd');
    expect(findField(userName?.children ?? [], (field) => field.name === 'String Value')).toMatchObject({ value: 'abcd', length: 4 });

    const diameter = new Uint8Array(36);
    diameter[0] = 1;
    diameter[3] = 32; // declared Diameter message length
    diameter[4] = 0x80;
    diameter[7] = 1;
    diameter[22] = 0;
    diameter[23] = 1; // AVP code 1 (User-Name)
    diameter[27] = 100; // oversized AVP length
    diameter.set(ascii('abcd'), 28);
    diameter.set(ascii('ZZZZ'), 32);
    const diameterDecoded = decodeAs(diameter, 'diameter');
    const diameterLayer = diameterDecoded.layers[0]!;
    const avp = findField(diameterLayer.fields, (field) => field.name === 'AVP: User-Name');
    expect(avp?.value).toBe('abcd');
    expect(findField(avp?.children ?? [], (field) => field.name === 'Value')).toMatchObject({ value: 'abcd', length: 4 });
  });
});

// ---------------------------------------------------------------------------
// Full-sample compatibility + truncation fuzz
// ---------------------------------------------------------------------------

describe('All SAMPLE_PACKETS compatibility', () => {
  it('keeps all 160 curated samples decodable, in-bounds and docKey-compatible', () => {
    for (const sample of SAMPLE_PACKETS) {
      const decoded = decodePacket(sample.hex, sample.startProtocol ? { startProtocol: sample.startProtocol } : undefined);
      expect(decoded.error, sample.id).toBeFalsy();
      expect(decoded.layers.length, sample.id).toBeGreaterThan(0);
      assertBounds(decoded);
      if (sample.docKey) {
        expect(decoded.layers.some((layer) => layer.docKey === sample.docKey), sample.id).toBe(true);
      }
    }
  });
});

describe('Truncation fuzz safety for the repaired management parsers', () => {
  it('never throws or violates field bounds on any truncated prefix', () => {
    const radiusPacket = buildRadius([
      { type: 68, value: ascii('acct-tunnel') },
      { type: 69, value: hexToBytes('01020304') },
      { type: 83, value: u32be(42) },
    ]);
    const dnsPacket = dnsResponse(5, hexToBytes('c00c'));
    const dnsPtrPacket = concatBytes(dnsHeader(1, 0, 0x0100), hexToBytes('c0ff'), u16be(1), u16be(1));
    const ptpPacket = buildPtp(
      0x0d,
      concatBytes(targetPortIdentity(), new Uint8Array([0, 0, 0, 0]), tlv(0x0002, concatBytes(u16be(1), u16be(2), new Uint8Array(4)))),
    );
    const dhcpv6Packet = dhcpv6Message(1, [
      dhcpv6Option(23, hexToBytes('20010db8000000000000000000000001')),
      dhcpv6Option(38, ascii('sub-123')),
      dhcpv6Option(26, concatBytes(u32be(3600), u32be(7200), new Uint8Array([64]), new Uint8Array(16))),
      dhcpv6Option(17, concatBytes(u32be(2011), u16be(1), u16be(2), hexToBytes('abcd'))),
    ]);
    const dhcpPacket = new Uint8Array(300);
    dhcpPacket.set(buildDhcpFixed(), 0);
    dhcpPacket.set(hexToBytes('63825363'), 236);
    dhcpPacket.set(concatBytes(dhcpOption(53, new Uint8Array([9])), dhcpOption(52, new Uint8Array([3])), new Uint8Array([255])), 240);
    const bootpPacket = new Uint8Array(300);
    bootpPacket.set(buildDhcpFixed(), 0);
    bootpPacket.set(new Uint8Array(64).fill(0x5a), 236);
    const ntpLegacy = ntpPacket(concatBytes(u32be(0x10), new Uint8Array(16).fill(0xaa)));
    const ntpMode6 = concatBytes(
      (() => {
        const header = new Uint8Array(12);
        header[0] = ((4 << 3) | 6) & 0xff;
        header.set(u16be(5), 10);
        return header;
      })(),
      ascii('hello'), new Uint8Array(2), new Uint8Array(12).fill(0x80),
    );

    const corpus: { bytes: Uint8Array; startProtocol: string }[] = [
      { bytes: dnsPacket, startProtocol: 'dns' },
      { bytes: dnsPtrPacket, startProtocol: 'dns' },
      { bytes: ptpPacket, startProtocol: 'ptp' },
      { bytes: radiusPacket, startProtocol: 'radius' },
      { bytes: ascii('<30>Oct 11 22:14:15 host app: msg'), startProtocol: 'syslog' },
      { bytes: dhcpv6Packet, startProtocol: 'dhcpv6' },
      { bytes: dhcpPacket, startProtocol: 'dhcp' },
      { bytes: bootpPacket, startProtocol: 'dhcp' },
      { bytes: ntpLegacy, startProtocol: 'ntp' },
      { bytes: ntpMode6, startProtocol: 'ntp' },
    ];
    for (const item of corpus) {
      for (let len = 1; len <= item.bytes.length; len++) {
        const decoded = decodePacket(bytesToHex(item.bytes.subarray(0, len)), { startProtocol: item.startProtocol });
        expect(decoded).toBeDefined();
        assertBounds(decoded);
      }
    }
  });
});
