import { describe, expect, it } from 'vitest';
import { SAMPLE_PACKETS } from '../data/samples';
import { decodePacket, START_PROTOCOL_OPTIONS } from '../engine';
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
});
