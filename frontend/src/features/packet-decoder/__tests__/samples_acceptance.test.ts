import { describe, expect, it } from 'vitest';
import { SAMPLE_PACKETS } from '../data/samples';
import { decodePacket, detectInitialProtocol, hexToBytes, START_PROTOCOL_OPTIONS } from '../engine';
import type { ParsedField } from '../engine';
import '../parsers';

/** Samples intentionally without a docKey: assert their expected layer stack instead. */
const NO_DOC_EXPECTED: Readonly<Record<string, readonly string[]>> = {
  'link-hdlc-cisco-ipv4': ['Cisco HDLC', 'IPv4', 'TCP'],
  'tunnel-geneve-overlay': ['Ethernet II', 'IPv4', 'UDP', 'Geneve', 'ICMP'],
  'app-http-get-req': ['HTTP'],
  'app-http-200-ok-resp': ['HTTP'],
  'app-syslog-rfc5424': ['Ethernet II', 'IPv4', 'UDP', 'Syslog'],
  'app-syslog-rfc3164': ['Ethernet II', 'IPv4', 'UDP', 'Syslog'],
};

function collectFieldProblems(fields: ParsedField[], rawLen: number, path: string, out: string[]): void {
  for (const f of fields) {
    if (f.offset < 0 || f.length < 0 || f.offset + f.length > rawLen) {
      out.push(`${path} > ${f.name}: bounds ${f.offset}+${f.length} > ${rawLen}`);
    }
    if (f.displayValue !== undefined) {
      if (f.displayValue.includes('undefined')) out.push(`${path} > ${f.name}: displayValue contains 'undefined'`);
      if (f.displayValue.includes('NaN')) out.push(`${path} > ${f.name}: displayValue contains 'NaN'`);
      if (f.displayValue.includes('0x0x')) out.push(`${path} > ${f.name}: displayValue contains '0x0x'`);
    }
    if (f.children) collectFieldProblems(f.children, rawLen, `${path} > ${f.name}`, out);
  }
}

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

/**
 * These four application samples previously carried an Ethernet header that
 * jumped straight to UDP/TCP (no IPv4 header) while forcing the application
 * layer through startProtocol. They must auto-detect as complete 4-layer
 * frames with valid IPv4/UDP/TCP checksums and parseable business fields.
 */
const RADIUS_DIAMETER_SAMPLE_CASES = [
  {
    id: 'app-radius-access-req',
    stack: ['Ethernet II', 'IPv4', 'UDP', 'RADIUS'],
    transport: 'UDP',
    expectedFields: [
      { name: 'Code', displayValue: 'Access-Request (1)' },
      { name: 'Attribute: User-Name', displayValue: 'User-Name: admin' },
    ],
  },
  {
    id: 'app-radius-access-accept',
    stack: ['Ethernet II', 'IPv4', 'UDP', 'RADIUS'],
    transport: 'UDP',
    expectedFields: [
      { name: 'Code', displayValue: 'Access-Accept (2)' },
      { name: 'Attribute: Service-Type', displayValue: 'Service-Type: Framed (2)' },
      { name: 'Attribute: Framed-IP-Address', displayValue: 'Framed-IP-Address: 10.1.1.100' },
    ],
  },
  {
    id: 'app-diameter-cer',
    stack: ['Ethernet II', 'IPv4', 'TCP', 'Diameter'],
    transport: 'TCP',
    expectedFields: [
      { name: 'Command Code', displayValue: 'Capabilities-Exchange-Request (257)' },
      { name: 'AVP: Origin-Host', displayValue: 'Origin-Host: host.example.com' },
    ],
  },
  {
    id: 'app-diameter-cea',
    stack: ['Ethernet II', 'IPv4', 'TCP', 'Diameter'],
    transport: 'TCP',
    expectedFields: [
      { name: 'Command Code', displayValue: 'Capabilities-Exchange-Answer (257)' },
      { name: 'AVP: Result-Code', displayValue: 'Result-Code: DIAMETER_SUCCESS (2001)' },
    ],
  },
] as const;

describe('RADIUS / Diameter samples: complete Ethernet -> IPv4 -> UDP/TCP -> application frames', () => {
  for (const testCase of RADIUS_DIAMETER_SAMPLE_CASES) {
    it(`${testCase.id} auto-detects as 4 layers with valid checksums and expected fields`, () => {
      const sample = SAMPLE_PACKETS.find((candidate) => candidate.id === testCase.id);
      expect(sample, `missing sample ${testCase.id}`).toBeDefined();
      if (!sample) return;

      // No forced Decode-As override: the full Ethernet frame must auto-detect.
      expect(sample.startProtocol, `${sample.id}: startProtocol must be absent`).toBeUndefined();

      const decoded = decodePacket(sample.hex);
      expect(decoded.error).toBeFalsy();
      expect(decoded.detection.initialProtocol).toBe('ethernet');
      expect(decoded.detection.manual).toBeFalsy();
      expect(decoded.layers.map((layer) => layer.protocol)).toEqual([...testCase.stack]);

      const ipv4 = decoded.layers[1];
      expect(ipv4?.protocol).toBe('IPv4');
      const ipv4Checksum = ipv4 ? findField(ipv4.fields, (field) => field.name === 'Header Checksum') : undefined;
      expect(ipv4Checksum, `${sample.id}: missing IPv4 Header Checksum field`).toBeDefined();
      expect(ipv4Checksum?.tags ?? [], `${sample.id}: IPv4 header checksum`).toContain('Checksum OK');
      expect(ipv4Checksum?.isError).toBeFalsy();

      const transport = decoded.layers[2];
      expect(transport?.protocol).toBe(testCase.transport);
      const transportChecksum = transport
        ? findField(transport.fields, (field) => field.name === 'Checksum Verification')
        : undefined;
      expect(transportChecksum, `${sample.id}: missing ${testCase.transport} checksum field`).toBeDefined();
      expect(transportChecksum?.checksumStatus, `${sample.id}: ${testCase.transport} checksum`).toBe('valid');
      expect(transport?.isError).toBeFalsy();

      const application = decoded.layers[3];
      expect(application?.protocol).toBe(testCase.stack[3]);
      for (const expected of testCase.expectedFields) {
        const field = application
          ? findField(application.fields, (candidate) => candidate.name === expected.name)
          : undefined;
        expect(field, `${sample.id}: missing field ${expected.name}`).toBeDefined();
        expect(field?.displayValue, `${sample.id}: field ${expected.name}`).toBe(expected.displayValue);
      }
    });
  }
});

describe('All-sample acceptance (160 curated samples)', () => {
  it('has 160 samples with unique ids and valid hex strings', () => {
    expect(SAMPLE_PACKETS.length).toBe(160);
    const ids = new Set<string>();
    for (const sample of SAMPLE_PACKETS) {
      expect(ids.has(sample.id), `duplicate sample id ${sample.id}`).toBe(false);
      ids.add(sample.id);
      const clean = sample.hex.replace(/\s+/g, '');
      expect(clean.length, `${sample.id}: empty hex`).toBeGreaterThan(0);
      expect(clean.length % 2, `${sample.id}: odd hex length`).toBe(0);
      expect(/^[0-9a-fA-F]+$/.test(clean), `${sample.id}: non-hex`).toBe(true);
    }
  });

  it('offers every sample startProtocol in the Decode-As dropdown', () => {
    const offered = new Set(START_PROTOCOL_OPTIONS.map((option) => option.value));
    const missing = SAMPLE_PACKETS
      .filter((sample) => sample.startProtocol !== undefined && !offered.has(sample.startProtocol))
      .map((sample) => `${sample.id}:${sample.startProtocol}`);
    expect(missing, `missing Decode-As options: ${missing.join(', ')}`).toEqual([]);
  });

  it('decodes every sample without error, matching the expected docKey/layer stack with valid bounds and display values', () => {
    const failures: string[] = [];
    for (const sample of SAMPLE_PACKETS) {
      const decoded = decodePacket(sample.hex, sample.startProtocol ? { startProtocol: sample.startProtocol } : undefined);
      const fail = (message: string): void => { failures.push(`${sample.id}: ${message}`); };
      if (decoded.error) { fail(`decode error: ${decoded.error}`); continue; }
      if (decoded.layers.length === 0) { fail('produced 0 layers'); continue; }
      if (decoded.layers.length === 1 && decoded.layers[0]!.protocol === 'Data / Payload') { fail('single Data/Payload fallback'); }
      for (const layer of decoded.layers) {
        if ((layer.summary ?? '').includes('Unknown EtherType')) fail(`Unknown EtherType in ${layer.protocol} summary`);
        if (layer.offset < 0 || layer.length < 0 || layer.offset + layer.length > decoded.rawBytes.length) {
          fail(`layer ${layer.protocol} bounds ${layer.offset}+${layer.length} > ${decoded.rawBytes.length}`);
        }
        collectFieldProblems(layer.fields, decoded.rawBytes.length, layer.protocol, failures);
      }
      const layerProtocols = decoded.layers.map((l) => l.protocol);
      const layerDocKeys = decoded.layers.map((l) => l.docKey);
      if (sample.docKey) {
        if (!layerDocKeys.includes(sample.docKey)) {
          fail(`docKey mismatch: expected ${sample.docKey}, got [${layerDocKeys.map((k) => k ?? '-').join(', ')}] (${layerProtocols.join(' > ')})`);
        }
      } else {
        const expected = NO_DOC_EXPECTED[sample.id];
        if (!expected) {
          fail(`no docKey and no expected layer stack configured (${layerProtocols.join(' > ')})`);
        } else {
          for (const proto of expected) {
            if (!layerProtocols.includes(proto)) fail(`expected layer '${proto}', got [${layerProtocols.join(', ')}]`);
          }
        }
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('decodes the repaired RSVP-TE Path sample with valid objects and checksums', () => {
    const sample = SAMPLE_PACKETS.find((candidate) => candidate.id === 'route-rsvp-te-path-msg');
    if (!sample) throw new Error('missing route-rsvp-te-path-msg sample');
    const decoded = decodePacket(sample.hex);
    expect(decoded.layers.map((layer) => layer.protocol)).toEqual(['Ethernet II', 'IPv4', 'RSVP']);
    expect(decoded.layers[2]?.docKey).toBe(sample.docKey);
    const allFields = decoded.layers.flatMap((layer) => layer.fields);
    expect(findField(allFields, (field) => field.name === 'Header Checksum')?.tags ?? []).toContain('Checksum OK');
    expect(findField(allFields, (field) => field.name === 'Checksum')?.displayValue).toContain('(correct)');
    const flattenFields = (fields: ParsedField[]): ParsedField[] => {
      const out: ParsedField[] = [];
      for (const field of fields) {
        out.push(field);
        if (field.children) out.push(...flattenFields(field.children));
      }
      return out;
    };
    const objectNames = flattenFields(decoded.layers[2]!.fields)
      .filter((field) => field.name.startsWith('Object: '))
      .map((field) => field.name);
    expect(objectNames).toEqual([
      'Object: SESSION',
      'Object: RSVP_HOP',
      'Object: TIME_VALUES',
      'Object: SENDER_TEMPLATE',
    ]);
    expect(findField(allFields, (field) => field.name === 'Object: SESSION')?.displayValue).toContain('Class 1, C-Type 7');
    expect(findField(allFields, (field) => field.name === 'Object: SENDER_TEMPLATE')?.displayValue).toContain('C-Type 7');
    expect(findField(decoded.layers[2]!.fields, (field) => field.name === 'Reserved')?.displayValue).toBe('0x00');
  });

  it('decodes the repaired L2TPv2 samples and raw-detects their payloads', () => {
    const cases: { id: string; length: number; type: number; message: string }[] = [
      { id: 'tunnel-l2tp-sccrq', length: 20, type: 1, message: 'SCCRQ' },
      { id: 'tunnel-l2tp-sccrp', length: 50, type: 2, message: 'SCCRP' },
    ];
    for (const item of cases) {
      const sample = SAMPLE_PACKETS.find((candidate) => candidate.id === item.id);
      if (!sample) throw new Error('missing ' + item.id + ' sample');
      expect(sample.startProtocol).toBeUndefined();
      const decoded = decodePacket(sample.hex);
      expect(decoded.layers.map((layer) => layer.protocol)).toEqual([
        'Ethernet II',
        'IPv4',
        'UDP',
        'L2TP Control',
      ]);
      const l2tp = decoded.layers[3];
      expect(l2tp?.docKey).toBe(sample.docKey);
      expect(findField(l2tp?.fields ?? [], (field) => field.name === 'Length')?.value).toBe(item.length);
      const messageType = findField(l2tp?.fields ?? [], (field) => field.name === 'Message Type' && field.value === item.type);
      expect(messageType?.displayValue).toContain(item.message);
      if (l2tp) {
        const rawHex = sample.hex.slice(l2tp.offset * 2, (l2tp.offset + l2tp.length) * 2);
        expect(detectInitialProtocol(hexToBytes(rawHex)).initialProtocol).toBe('l2tp');
      }
    }
    const sccrp = SAMPLE_PACKETS.find((candidate) => candidate.id === 'tunnel-l2tp-sccrp');
    if (!sccrp) throw new Error('missing tunnel-l2tp-sccrp sample');
    const sccrpDecoded = decodePacket(sccrp.hex);
    const sccrpFields = sccrpDecoded.layers[3]?.fields ?? [];
    expect(findField(sccrpFields, (field) => field.name === 'Assigned Tunnel ID')?.value).toBe(2);
    expect(findField(sccrpFields, (field) => field.name === 'Challenge Response (MD5 digest, 16 bytes)')).toBeDefined();
  });
});
