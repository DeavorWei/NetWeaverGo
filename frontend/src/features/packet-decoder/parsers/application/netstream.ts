// frontend/src/features/packet-decoder/parsers/application/netstream.ts
// NetStream / NetFlow / IPFIX exporter protocol parser supporting all four
// Huawei-documented versions: v5 (48-byte flow records + sampling mode/interval),
// v8 (28-byte header + aggregation schemas), v9 (templates + options templates +
// in-packet template-driven data sets) and v10 IPFIX (multi-template-safe,
// enterprise-bit aware) with an IANA/Cisco/Huawei Information-Element dictionary.
import type { ParsedLayer, ParseContext, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToUnixTime, toHex } from '../../engine/utils';

interface FieldSpec {
  type: number;
  length: number;
  enterprise: number | null;
}

const V8_AGG_METHODS: Record<number, string> = {
  1: 'AS aggregation',
  2: 'Protocol-Port aggregation',
  3: 'Source-Prefix aggregation',
  4: 'Destination-Prefix aggregation',
  5: 'Prefix aggregation',
  6: 'Destination-Only aggregation',
  7: 'Source-Destination aggregation',
  8: 'Full-Flow aggregation',
  9: 'TOS-AS aggregation',
  10: 'TOS-Protocol-Port aggregation',
  11: 'TOS-Source-Prefix aggregation',
  12: 'TOS-Destination-Prefix aggregation',
  13: 'TOS-Prefix aggregation',
  14: 'Prefix-Port aggregation',
};

const ENGINE_TYPES: Record<number, string> = {
  0: 'RP (Route Processor)',
  1: 'VIP / Line Card',
  2: 'Line Card',
  3: 'NetFlow Leetcard / Specific',
  4: 'WS-X6700 series',
};

// IANA / Cisco / Huawei Information Element name dictionary (common standard IEs).
const IE_NAMES: Record<number, string> = {
  1: 'IN_BYTES',
  2: 'IN_PKTS',
  3: 'FLOWS',
  4: 'PROTOCOL',
  5: 'SRC_TOS',
  6: 'TCP_FLAGS',
  7: 'L4_SRC_PORT',
  8: 'IPV4_SRC_ADDR',
  9: 'SRC_MASK',
  10: 'INPUT_SNMP',
  11: 'L4_DST_PORT',
  12: 'IPV4_DST_ADDR',
  13: 'DST_MASK',
  14: 'OUTPUT_SNMP',
  15: 'IPV4_NEXT_HOP',
  16: 'SRC_AS',
  17: 'DST_AS',
  18: 'BGP_IPV4_NEXT_HOP',
  19: 'MUL_DST_PKTS',
  20: 'MUL_DST_BYTES',
  21: 'LAST_SWITCHED',
  22: 'FIRST_SWITCHED',
  23: 'OUT_BYTES',
  24: 'OUT_PKTS',
  25: 'IPV6_NEXT_HOP',
  26: 'BGP_IPV6_NEXT_HOP',
  27: 'IPV6_SRC_ADDR',
  28: 'IPV6_DST_ADDR',
  29: 'IPV6_SRC_MASK',
  30: 'IPV6_DST_MASK',
  31: 'FLOW_LABEL',
  32: 'ICMP_TYPE',
  33: 'MUL_IGMP_TYPE',
  34: 'SAMPLING_INTERVAL',
  35: 'SAMPLING_ALGORITHM',
  36: 'FLOW_SAMPLER_ID',
  37: 'FLOW_SAMPLER_MODE',
  38: 'FLOW_SAMPLER_RANDOM_INTERVAL',
  39: 'MIN_TTL',
  40: 'MAX_TTL',
  41: 'IPV4_IDENT',
  42: 'DST_TOS',
  43: 'SRC_MAC',
  44: 'DST_MAC',
  45: 'VLAN_ID',
  46: 'DST_VLAN',
  47: 'IP_VERSION',
  48: 'DIRECTION',
  49: 'IP_NEXT_HOP',
  50: 'SRC_ADDR_PREFIX',
  51: 'DST_ADDR_PREFIX',
  52: 'SRC_ADDR_MASK',
  53: 'DST_ADDR_MASK',
  54: 'MPLS_TOP_LABEL_TYPE',
  55: 'MPLS_TOP_LABEL_IP_ADDR',
  56: 'FLOW_SAMPLER_ID (v9)',
  57: 'FLOW_SAMPLER_MODE',
  58: 'FLOW_SAMPLER_INTERVAL',
  59: 'FLOW_SAMPLER_RANDOM_INTERVAL',
  60: 'IP_PROTOCOL_VERSION',
  61: 'DIRECTION',
  62: 'IF_NAME',
  63: 'IF_DESC',
  64: 'SAMPLER_NAME',
  70: 'MPLS_LABEL_1',
  71: 'MPLS_LABEL_2',
  72: 'MPLS_LABEL_3',
  73: 'MPLS_LABEL_4',
  74: 'MPLS_LABEL_5',
  75: 'MPLS_LABEL_6',
  76: 'MPLS_LABEL_7',
  77: 'MPLS_LABEL_8',
  78: 'MPLS_LABEL_9',
  79: 'MPLS_LABEL_10',
  80: 'DEST_MAC',
  81: 'SRC_MAC',
  88: 'FRAGMENTS',
  89: 'FORWARDING_STATUS',
  94: 'REWRITTEN_SRC_MAC',
  95: 'REWRITTEN_DST_MAC',
  98: 'REWRITTEN_SRC_ADDR',
  99: 'REWRITTEN_DST_ADDR',
  100: 'REWRITTEN_SRC_PORT',
  101: 'REWRITTEN_DST_PORT',
  105: 'BYTES (Huawei long)',
  106: 'PACKETS (Huawei long)',
  113: 'LATENCY',
  136: 'FLOW_START_MILLISECONDS',
  137: 'FLOW_END_MILLISECONDS',
  158: 'SAMPLING_SIZE',
  159: 'SAMPLING_POPULATION',
  310: 'DATA_FRAMES',
};

function ieName(type: number, enterprise: number | null): string {
  if (enterprise !== null && enterprise !== 0) return `IE ${type} (enterprise ${enterprise})`;
  return IE_NAMES[type] ?? `IE ${type}`;
}

/** Format one template field value by its Information Element semantics. */
function formatIeValue(type: number, bytes: Uint8Array): string {
  const as32 = (): number => (((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)) >>> 0;
  const as16 = (): number => (((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0));
  if (type === 8 || type === 12 || type === 15 || type === 18 || type === 55) {
    return bytes.length >= 4 ? bytesToIPv4(bytes) : bytesToHex(bytes);
  }
  if (type === 27 || type === 28 || type === 25 || type === 26) {
    return bytes.length >= 16 ? bytesToIPv6(bytes) : bytesToHex(bytes);
  }
  if (type === 7 || type === 11) {
    return bytes.length >= 2 ? `${as16()}` : bytesToHex(bytes);
  }
  if (type === 22 || type === 21) {
    return bytes.length >= 2 ? `${bytes.length === 4 ? as32() : as16()} ms after SysUptime` : bytesToHex(bytes);
  }
  if (type === 1 || type === 2 || type === 23 || type === 24 || type === 3) {
    if (bytes.length === 8) {
      let v = 0n;
      for (const b of bytes) v = (v << 8n) | BigInt(b);
      return `${v}`;
    }
    return `${bytes.length === 4 ? as32() : as16()}`;
  }
  return bytes.length <= 8 ? `${bytesToHex(bytes)}` : `${bytesToHex(bytes)} (${bytes.length} bytes)`;
}

/** Decode one template field specifier (v9: 4 bytes, v10: +4 if enterprise bit). */
function readFieldSpec(reader: PacketReader, ipfix: boolean): FieldSpec | null {
  if (reader.remaining < 4) return null;
  const word = reader.readUint16();
  const len = reader.readUint16();
  if (ipfix && (word & 0x8000) !== 0) {
    if (reader.remaining < 4) return null;
    const enterprise = reader.readUint32();
    return { type: word & 0x7fff, length: len, enterprise };
  }
  return { type: word, length: len, enterprise: null };
}

/** Decode a v9/v10 data record with a cached template. */
function parseDataRecord(fields: FieldSpec[], data: PacketReader, base: number): ParsedField[] {
  const children: ParsedField[] = [];
  for (const spec of fields) {
    const offset = base + (data.length - data.remaining);
    if (spec.length === 0xffff || spec.length === 0) {
      // Variable-length field (IPFIX RFC 7011: a first byte < 255 is the length,
      // 0xFF means the length follows as a 3-byte value).
      if (data.remaining < 1) break;
      const firstLen = data.readUint8();
      let varLen = firstLen;
      if (firstLen === 255) {
        if (data.remaining < 3) break;
        data.readUint8(); // zero byte of the 3-byte length
        varLen = data.readUint16();
      }
      const val = data.createSubReader(varLen).readRemaining();
      children.push({ name: ieName(spec.type, spec.enterprise), value: bytesToHex(val), displayValue: `${val.length} bytes (variable)`, offset, length: (firstLen === 255 ? 4 : 1) + val.length });
      continue;
    }
    if (data.remaining < spec.length) {
      const rest = data.readRemaining();
      children.push({ name: `${ieName(spec.type, spec.enterprise)} (truncated)`, value: bytesToHex(rest), displayValue: `${rest.length}/${spec.length} bytes`, isError: true, tags: ['Truncated'], offset, length: rest.length });
      break;
    }
    const bytes = data.createSubReader(spec.length).readRemaining();
    children.push({
      name: ieName(spec.type, spec.enterprise),
      value: formatIeValue(spec.type, bytes),
      displayValue: formatIeValue(spec.type, bytes),
      offset,
      length: spec.length,
    });
  }
  return children;
}

/** Parse a v9 Template FlowSet (Set ID 0). */
function parseV9Templates(set: PacketReader, templates: Map<number, FieldSpec[]>, setStart: number): ParsedField[] {
  const templateFields: ParsedField[] = [];
  let guard = 0;
  // FIX: stop when fewer than 4 bytes remain or the template id is 0 (4-byte padding).
  while (set.remaining >= 4 && guard++ < 64) {
    const templateId = set.readUint16();
    if (templateId === 0) { set.skip(set.remaining); break; }
    const fieldCount = set.readUint16();
    const fields: FieldSpec[] = [];
    const children: ParsedField[] = [];
    for (let i = 0; i < fieldCount; i++) {
      // FIX: capture the field's exact offset BEFORE reading its specifier.
      const fOff = set.absoluteOffset;
      const spec = readFieldSpec(set, false);
      if (spec === null) break;
      fields.push(spec);
      children.push({ name: `Field ${i + 1}`, value: spec.type, displayValue: `${ieName(spec.type, null)} (IE ${spec.type}, ${spec.length} bytes)`, offset: fOff, length: 4 });
    }
    templates.set(templateId, fields);
    templateFields.push({
      name: `Template ${templateId}`,
      value: templateId,
      displayValue: `Template ${templateId}: ${fields.length} field(s)`,
      offset: setStart,
      length: 4 + children.reduce((acc, c) => acc + c.length, 0),
      children: children.length > 0 ? children : undefined,
    });
  }
  return templateFields;
}

/** Parse a v9 Options Template FlowSet (Set ID 1). */
function parseV9OptionsTemplates(set: PacketReader, templates: Map<number, FieldSpec[]>, setStart: number): ParsedField[] {
  const templateFields: ParsedField[] = [];
  let guard = 0;
  while (set.remaining >= 6 && guard++ < 32) {
    const templateId = set.readUint16();
    if (templateId === 0) { set.skip(set.remaining); break; }
    const scopeLen = set.readUint16();
    const optionLen = set.readUint16();
    const scopeCount = Math.floor(scopeLen / 4);
    const optionCount = Math.floor(optionLen / 4);
    const fields: FieldSpec[] = [];
    const children: ParsedField[] = [];
    for (let i = 0; i < scopeCount; i++) {
      // FIX: capture the field's exact offset BEFORE reading its specifier.
      const fOff = set.absoluteOffset;
      const spec = readFieldSpec(set, false);
      if (spec === null) break;
      fields.push(spec);
      children.push({ name: `Scope Field ${i + 1}`, value: spec.type, displayValue: `${ieName(spec.type, null)} (IE ${spec.type}, ${spec.length} bytes)`, offset: fOff, length: 4 });
    }
    for (let i = 0; i < optionCount; i++) {
      const fOff = set.absoluteOffset;
      const spec = readFieldSpec(set, false);
      if (spec === null) break;
      fields.push(spec);
      children.push({ name: `Option Field ${i + 1}`, value: spec.type, displayValue: `${ieName(spec.type, null)} (IE ${spec.type}, ${spec.length} bytes)`, offset: fOff, length: 4 });
    }
    templates.set(templateId, fields);
    templateFields.push({
      name: `Options Template ${templateId}`,
      value: templateId,
      displayValue: `Options Template ${templateId}: ${scopeCount} scope + ${optionCount} option field(s)`,
      offset: setStart,
      length: 6 + children.reduce((acc, c) => acc + c.length, 0),
      children: children.length > 0 ? children : undefined,
    });
  }
  return templateFields;
}

/** Parse a v10 IPFIX Template Set (Set ID 2), each template bounded by its own span. */
function parseIpfixTemplates(set: PacketReader, templates: Map<number, FieldSpec[]>, setStart: number): ParsedField[] {
  const templateFields: ParsedField[] = [];
  let guard = 0;
  while (set.remaining >= 4 && guard++ < 64) {
    const templateId = set.readUint16();
    if (templateId < 256) { set.skip(set.remaining); break; }
    const fieldCount = set.readUint16();
    const fields: FieldSpec[] = [];
    const children: ParsedField[] = [];
    for (let i = 0; i < fieldCount; i++) {
      // FIX: capture the field's exact offset BEFORE reading its specifier.
      const fOff = set.absoluteOffset;
      const spec = readFieldSpec(set, true);
      if (spec === null) break;
      fields.push(spec);
      children.push({ name: `Field ${i + 1}`, value: spec.type, displayValue: `${ieName(spec.type, spec.enterprise)} (IE ${spec.type}, ${spec.length} bytes${spec.enterprise !== null ? `, enterprise ${spec.enterprise}` : ''})`, offset: fOff, length: spec.enterprise !== null ? 8 : 4 });
    }
    // Each template records ONLY its own byte span (fixes multi-template length bug).
    const span = 4 + children.reduce((acc, c) => acc + c.length, 0);
    templates.set(templateId, fields);
    templateFields.push({
      name: `Template ${templateId}`,
      value: templateId,
      displayValue: `Template ${templateId}: ${fields.length} field(s), ${span} bytes`,
      offset: setStart,
      length: span,
      children: children.length > 0 ? children : undefined,
    });
  }
  return templateFields;
}

/** Parse a v10 IPFIX Options Template Set (Set ID 3). */
function parseIpfixOptionsTemplates(set: PacketReader, templates: Map<number, FieldSpec[]>, setStart: number): ParsedField[] {
  const templateFields: ParsedField[] = [];
  let guard = 0;
  while (set.remaining >= 6 && guard++ < 32) {
    const templateId = set.readUint16();
    if (templateId < 256) { set.skip(set.remaining); break; }
    const fieldCount = set.readUint16();
    const scopeFieldCount = set.readUint16();
    const fields: FieldSpec[] = [];
    const children: ParsedField[] = [];
    for (let i = 0; i < fieldCount; i++) {
      // FIX: capture the field's exact offset BEFORE reading its specifier.
      const fOff = set.absoluteOffset;
      const spec = readFieldSpec(set, true);
      if (spec === null) break;
      fields.push(spec);
      children.push({ name: i < scopeFieldCount ? `Scope Field ${i + 1}` : `Option Field ${i - scopeFieldCount + 1}`, value: spec.type, displayValue: `${ieName(spec.type, spec.enterprise)} (IE ${spec.type}, ${spec.length} bytes${spec.enterprise !== null ? `, enterprise ${spec.enterprise}` : ''})`, offset: fOff, length: spec.enterprise !== null ? 8 : 4 });
    }
    const span = 6 + children.reduce((acc, c) => acc + c.length, 0);
    templates.set(templateId, fields);
    templateFields.push({
      name: `Options Template ${templateId}`,
      value: templateId,
      displayValue: `Options Template ${templateId}: ${scopeFieldCount} scope + ${fieldCount - scopeFieldCount} option field(s)`,
      offset: setStart,
      length: span,
      children: children.length > 0 ? children : undefined,
    });
  }
  return templateFields;
}

/** Decode v5 48-byte flow records. */
function parseV5Records(reader: PacketReader, count: number, start: number): ParsedField[] {
  const records: ParsedField[] = [];
  for (let i = 0; i < count && reader.remaining >= 48; i++) {
    const recStart = start + i * 48;
    const src = bytesToIPv4(reader.readBytes(4));
    const dst = bytesToIPv4(reader.readBytes(4));
    const nextHop = bytesToIPv4(reader.readBytes(4));
    const inIf = reader.readUint16();
    const outIf = reader.readUint16();
    const packets = reader.readUint32();
    const octets = reader.readUint32();
    const first = reader.readUint32();
    const last = reader.readUint32();
    const srcPort = reader.readUint16();
    const dstPort = reader.readUint16();
    reader.readUint8(); // pad
    const tcpFlags = reader.readUint8();
    const proto = reader.readUint8();
    const tos = reader.readUint8();
    const srcAs = reader.readUint16();
    const dstAs = reader.readUint16();
    const srcMask = reader.readUint8();
    const dstMask = reader.readUint8();
    reader.readUint16(); // pad
    records.push({
      name: `Flow Record ${i + 1}`,
      value: packets,
      displayValue: `${src}:${srcPort} -> ${dst}:${dstPort}, ${packets} pkts / ${octets} bytes, ${proto}/${tos}`,
      offset: recStart,
      length: 48,
      children: [
        { name: 'Source Address', value: src, displayValue: src, offset: recStart, length: 4 },
        { name: 'Destination Address', value: dst, displayValue: dst, offset: recStart + 4, length: 4 },
        { name: 'Next Hop', value: nextHop, displayValue: nextHop, offset: recStart + 8, length: 4 },
        { name: 'Input Interface (SNMP)', value: inIf, displayValue: `${inIf}`, offset: recStart + 12, length: 2 },
        { name: 'Output Interface (SNMP)', value: outIf, displayValue: `${outIf}`, offset: recStart + 14, length: 2 },
        { name: 'Packet Count', value: packets, displayValue: `${packets}`, offset: recStart + 16, length: 4 },
        { name: 'Byte Count', value: octets, displayValue: `${octets}`, offset: recStart + 20, length: 4 },
        { name: 'First Switched', value: first, displayValue: `${first} ms after SysUptime`, offset: recStart + 24, length: 4 },
        { name: 'Last Switched', value: last, displayValue: `${last} ms after SysUptime`, offset: recStart + 28, length: 4 },
        { name: 'Source Port', value: srcPort, displayValue: `${srcPort}`, offset: recStart + 32, length: 2 },
        { name: 'Destination Port', value: dstPort, displayValue: `${dstPort}`, offset: recStart + 34, length: 2 },
        { name: 'TCP Flags', value: tcpFlags, displayValue: toHex(tcpFlags, 2), offset: recStart + 37, length: 1 },
        { name: 'IP Protocol', value: proto, displayValue: `${proto}`, offset: recStart + 38, length: 1 },
        { name: 'IP Type of Service', value: tos, displayValue: toHex(tos, 2), offset: recStart + 39, length: 1 },
        { name: 'Source AS', value: srcAs, displayValue: `AS ${srcAs}`, offset: recStart + 40, length: 2 },
        { name: 'Destination AS', value: dstAs, displayValue: `AS ${dstAs}`, offset: recStart + 42, length: 2 },
        { name: 'Source Prefix Mask', value: srcMask, displayValue: `/${srcMask}`, offset: recStart + 44, length: 1 },
        { name: 'Destination Prefix Mask', value: dstMask, displayValue: `/${dstMask}`, offset: recStart + 45, length: 1 },
      ],
    });
  }
  return records;
}

/** NetStream v5. */
function parseV5(reader: PacketReader, start: number): ParsedLayer {
  const count = reader.fieldUint16('Count', { displayValue: (v) => `${v} flow record(s)` });
  const sysUptime = reader.fieldUint32('SysUptime', { displayValue: (v) => `${v} ms` });
  reader.fieldUint32('Unix Secs', { displayValue: (v) => `${bytesToUnixTime(v)} (${v})` });
  reader.fieldUint32('Unix Nanoseconds', { displayValue: (v) => `${v} ns` });
  const flowSequence = reader.fieldUint32('Flow Sequence', { displayValue: (v) => `${v}` });
  const engineType = reader.fieldUint8('Engine Type', { displayValue: (v) => `${ENGINE_TYPES[v] ?? v} (${v})` });
  reader.fieldUint8('Engine ID', { displayValue: (v) => `${v}` });
  const samplingOff = reader.absoluteOffset;
  const samplingAvail = Math.min(2, reader.remaining);
  const samplingWord = reader.readUint16();
  const samplingMode = samplingWord >> 14;
  const samplingInterval = samplingWord & 0x3fff;
  // Truncated prefixes shorter than the 24-byte v5 header must not emit a
  // phantom Sampling field beyond the available bytes.
  if (samplingAvail > 0) {
    reader.customField('Sampling Mode / Interval', samplingWord, `${samplingMode === 0 ? 'No sampling' : samplingMode === 1 ? 'Determined by IP header' : samplingMode === 2 ? 'Count-based sampling' : 'Interval-based sampling'} (mode ${samplingMode}), Interval ${samplingInterval}`, samplingOff, samplingAvail, {
      description: '2-bit 采样模式 + 14-bit 采样间隔 (NetFlow v5)',
      children: [
        { name: 'Sampling Mode', value: samplingMode, displayValue: `${samplingMode}`, offset: samplingOff, length: samplingAvail, bitOffset: 0, bitLength: 2 },
        { name: 'Sampling Interval', value: samplingInterval, displayValue: `${samplingInterval}`, offset: samplingOff, length: samplingAvail, bitOffset: 2, bitLength: 14 },
      ],
    });
  }
  const records = parseV5Records(reader, count, start + 24);
  if (reader.remaining > 0) reader.skip(reader.remaining);
  return {
    id: `layer_netstream_v5_${start}`,
    protocol: 'NetStream v5',
    layerCategory: 'Application',
    summary: `NetStream v5, ${records.length}/${count} flow record(s), SysUptime ${sysUptime} ms, Seq ${flowSequence}, Engine ${engineType}`,
    headerLength: 24,
    offset: start,
    length: reader.absoluteOffset - start,
    fields: [...reader.fields, ...records],
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_netstream_message_format_v5',
    color: '#06b6d4',
  };
}

/** Decode one v8 aggregation record by (method, version) schema (best-effort). */
function parseV8Record(method: number, reader: PacketReader, recStart: number, recLen: number): ParsedField {
  const children: ParsedField[] = [];
  let summary = `${recLen} bytes`;
  const f32 = (): number => reader.readUint32();
  if (method === 1 && recLen === 32 && reader.remaining >= 32) {
    const dstAs = reader.readUint16();
    const srcAs = reader.readUint16();
    const nextHop = bytesToIPv4(reader.readBytes(4));
    const inIf = reader.readUint16();
    const outIf = reader.readUint16();
    const octets = reader.readUint32();
    const packets = reader.readUint32();
    reader.readUint32(); // pad
    const first = reader.readUint32();
    const last = reader.readUint32();
    summary = `AS ${srcAs} -> AS ${dstAs}, ${packets} pkts / ${octets} bytes`;
    children.push(
      { name: 'Source AS', value: srcAs, displayValue: `AS ${srcAs}`, offset: recStart, length: 2 },
      { name: 'Destination AS', value: dstAs, displayValue: `AS ${dstAs}`, offset: recStart + 2, length: 2 },
      { name: 'Next Hop', value: nextHop, displayValue: nextHop, offset: recStart + 4, length: 4 },
      { name: 'Input Interface', value: inIf, displayValue: `${inIf}`, offset: recStart + 8, length: 2 },
      { name: 'Output Interface', value: outIf, displayValue: `${outIf}`, offset: recStart + 10, length: 2 },
      { name: 'Byte Count', value: octets, displayValue: `${octets}`, offset: recStart + 12, length: 4 },
      { name: 'Packet Count', value: packets, displayValue: `${packets}`, offset: recStart + 16, length: 4 },
      { name: 'First Switched', value: first, displayValue: `${first} ms`, offset: recStart + 24, length: 4 },
      { name: 'Last Switched', value: last, displayValue: `${last} ms`, offset: recStart + 28, length: 4 },
    );
  } else if (method === 2 && recLen === 24 && reader.remaining >= 24) {
    const proto = reader.readUint8();
    reader.readUint8(); // pad
    const tcpFlags = reader.readUint8();
    reader.readUint8(); // pad
    const srcPort = reader.readUint16();
    const dstPort = reader.readUint16();
    const octets = f32();
    const packets = f32();
    const first = f32();
    const last = f32();
    summary = `Proto ${proto} ${srcPort} -> ${dstPort}, ${packets} pkts / ${octets} bytes`;
    children.push(
      { name: 'Protocol', value: proto, displayValue: `${proto}`, offset: recStart, length: 1 },
      { name: 'TCP Flags', value: tcpFlags, displayValue: toHex(tcpFlags, 2), offset: recStart + 2, length: 1 },
      { name: 'Source Port', value: srcPort, displayValue: `${srcPort}`, offset: recStart + 4, length: 2 },
      { name: 'Destination Port', value: dstPort, displayValue: `${dstPort}`, offset: recStart + 6, length: 2 },
      { name: 'Byte Count', value: octets, displayValue: `${octets}`, offset: recStart + 8, length: 4 },
      { name: 'Packet Count', value: packets, displayValue: `${packets}`, offset: recStart + 12, length: 4 },
      { name: 'First Switched', value: first, displayValue: `${first} ms`, offset: recStart + 16, length: 4 },
      { name: 'Last Switched', value: last, displayValue: `${last} ms`, offset: recStart + 20, length: 4 },
    );
  }
  if (reader.remaining > 0) {
    const rest = reader.readRemaining();
    children.push({ name: 'Record Data', value: bytesToHex(rest), displayValue: bytesToHex(rest), offset: recStart + (recLen - rest.length), length: rest.length });
  }
  return { name: 'Aggregation Flow Record', value: recLen, displayValue: summary, offset: recStart, length: recLen, children: children.length > 0 ? children : undefined };
}

/** NetStream v8 aggregation export. */
function parseV8(reader: PacketReader, start: number): ParsedLayer | null {
  const count = reader.fieldUint16('Count', { displayValue: (v) => `${v} aggregation record(s)` });
  reader.fieldUint32('SysUptime', { displayValue: (v) => `${v} ms` });
  reader.fieldUint32('Unix Secs', { displayValue: (v) => `${bytesToUnixTime(v)} (${v})` });
  reader.fieldUint32('Unix Nanoseconds', { displayValue: (v) => `${v} ns` });
  const flowSequence = reader.fieldUint32('Flow Sequence', { displayValue: (v) => `${v}` });
  reader.fieldUint8('Engine Type', { displayValue: (v) => `${ENGINE_TYPES[v] ?? v} (${v})` });
  reader.fieldUint8('Engine ID', { displayValue: (v) => `${v}` });
  const aggMethod = reader.fieldUint8('Aggregation Method', { displayValue: (v) => `${V8_AGG_METHODS[v] ?? v} (${v})`, description: '1-14: AS / Proto-Port / Src-Prefix / Dst-Prefix / Prefix / Dst-Only / Src-Dst / Full-Flow / TOS-AS / TOS-Proto-Port / TOS-Src-Prefix / TOS-Dst-Prefix / TOS-Prefix / Prefix-Port' });
  const aggVersion = reader.fieldUint8('Aggregation Version', { displayValue: (v) => `schema v${v}` });
  reader.readUint32(); // reserved
  const records: ParsedField[] = [];
  let guard = 0;
  while (reader.remaining > 0 && records.length < count && guard++ < 256) {
    const recStart = start + 28 + (reader.length - reader.remaining);
    // v8 record sizes are fixed per schema; consume the remaining bytes evenly.
    const recLen = records.length === count - 1 ? reader.remaining : Math.min(reader.remaining, Math.max(4, Math.floor(reader.remaining / Math.max(1, count - records.length))));
    const body = reader.createSubReader(recLen);
    records.push(parseV8Record(aggMethod, body, recStart, recLen));
  }
  if (reader.remaining > 0) reader.skip(reader.remaining);
  return {
    id: `layer_netstream_v8_${start}`,
    protocol: 'NetStream v8',
    layerCategory: 'Application',
    summary: `NetStream v8 ${V8_AGG_METHODS[aggMethod] ?? aggMethod} (schema v${aggVersion}), ${records.length}/${count} record(s), Seq ${flowSequence}`,
    headerLength: 28,
    offset: start,
    length: reader.absoluteOffset - start,
    fields: [...reader.fields, ...records],
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_netstream_message_format_v8',
    color: '#06b6d4',
  };
}

/** NetStream v9 / IPFIX v10 FlowSet-driven parsing. */
function parseFlowSets(reader: PacketReader, start: number, version: 9 | 10, headerLen: number): ParsedLayer | null {
  const templates = new Map<number, FieldSpec[]>();
  const setFields: ParsedField[] = [];
  let guard = 0;
  while (reader.remaining >= 4 && guard++ < 64) {
    const setId = reader.peekUint16(0);
    const setLen = reader.peekUint16(2);
    // FIX: 4-byte zero padding between FlowSets is skipped, and the loop stops
    // when fewer than 4 bytes remain or the set id is invalid.
    if (setId === 0 && setLen === 0) { reader.skip(4); continue; }
    if (setId < 2 && version === 10) { reader.skip(reader.remaining); break; }
    const setStart = reader.absoluteOffset;
    const bounded = Math.min(setLen, reader.remaining);
    if (bounded < 4) break;
    const set = reader.createSubReader(bounded);
    set.readUint16(); // Set ID (already peeked above)
    set.readUint16(); // Set Length (already peeked above)
    const body = set.createSubReader(set.remaining);
    const bodyStart = setStart + 4;
    let children: ParsedField[];
    let title = `FlowSet ${setId}`;
    if (setId === 0 && version === 9) {
      title = 'Template FlowSet (ID 0)';
      children = parseV9Templates(body, templates, bodyStart);
    } else if (setId === 1 && version === 9) {
      title = 'Options Template FlowSet (ID 1)';
      children = parseV9OptionsTemplates(body, templates, bodyStart);
    } else if (setId === 2 && version === 10) {
      title = 'Template Set (ID 2)';
      children = parseIpfixTemplates(body, templates, bodyStart);
    } else if (setId === 3 && version === 10) {
      title = 'Options Template Set (ID 3)';
      children = parseIpfixOptionsTemplates(body, templates, bodyStart);
    } else if (setId >= 256) {
      const spec = templates.get(setId);
      const recordChildren: ParsedField[] = [];
      let rGuard = 0;
      if (spec !== undefined && spec.length > 0) {
        // FIX: the minimum record size is the sum of the template's fixed field
        // lengths (variable-length fields count at least their length byte), so
        // one record can never swallow the following records or the padding.
        const minRecordSize = spec.reduce(
          (acc, s) => acc + (s.length === 0xffff || s.length === 0 ? 1 : s.length),
          0,
        );
        while (body.remaining >= minRecordSize && rGuard++ < 256) {
          const recOffset = body.absoluteOffset;
          // FIX: parse a FORK of the remaining data, not a createSubReader()
          // copy. createSubReader() advances the parent cursor to EOF, which
          // made body.skip(recLen) a no-op and stopped the loop after record 1.
          // The fork keeps the parent at the record start; advancing it by the
          // exact consumed length lands on the next record (or the padding).
          const rec = body.fork(body.remaining);
          const recChildren = parseDataRecord(spec, rec, recOffset);
          const recLen = rec.length - rec.remaining;
          if (recLen <= 0) break;
          body.skip(recLen);
          recordChildren.push({ name: `Data Record ${recordChildren.length + 1}`, value: recLen, displayValue: `${recLen} bytes, ${recChildren.length} field(s)`, offset: recOffset, length: recLen, children: recChildren });
        }
        // FIX: the loop only stops when fewer than minRecordSize bytes remain,
        // so that tail is FlowSet padding (RFC 3954 / RFC 7011 alignment).
        if (body.remaining > 0) {
          const restOff = body.absoluteOffset;
          const rest = body.readRemaining();
          recordChildren.push({ name: 'FlowSet Padding', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: restOff, length: rest.length });
        }
      } else if (body.remaining > 0) {
        // No cached template for this Set ID: surface the raw bytes instead of
        // mislabelling undecodable record data as FlowSet padding.
        const restOff = body.absoluteOffset;
        const rest = body.readRemaining();
        recordChildren.push({ name: 'Data (Template not cached)', value: bytesToHex(rest), displayValue: `${rest.length} bytes (template ${setId} not cached)`, offset: restOff, length: rest.length });
      }
      title = `Data FlowSet (ID ${setId})`;
      children = recordChildren;
    } else {
      body.skip(body.remaining);
      children = [{ name: 'Reserved Set', value: setId, displayValue: `Set ID ${setId} (reserved / unknown)`, offset: setStart, length: bounded }];
    }
    setFields.push({
      name: title,
      value: setId,
      displayValue: `${title}, ${setLen} bytes, ${children.length} record(s)/template(s)`,
      offset: setStart,
      // FIX: report the bytes actually consumed for this FlowSet. set.length is
      // already min(setLen, reader.remaining), so the old "+ 4" could push the
      // field past the end of a truncated capture.
      length: set.length,
      children: children.length > 0 ? children : undefined,
    });
  }
  if (reader.remaining > 0) reader.skip(reader.remaining);
  if (setFields.length === 0) return null;
  const proto = version === 10 ? 'IPFIX (v10)' : 'NetStream v9';
  return {
    id: `layer_netstream_v${version}_${start}`,
    protocol: proto,
    layerCategory: 'Application',
    summary: `${proto}, ${setFields.length} FlowSet(s), ${templates.size} template(s) cached`,
    headerLength: headerLen,
    offset: start,
    length: reader.absoluteOffset - start,
    fields: [...reader.fields, ...setFields],
    payload: null,
    nextProtocol: null,
    docKey: version === 10 ? 'cd_feature_netstream_message_format_ipfix' : 'cd_feature_netstream_message_format_v9',
    color: '#06b6d4',
    truncated: reader.truncated ? true : undefined,
  };
}

/**
 * NetStream / NetFlow / IPFIX entry point (UDP 2055/9995/9996/4739/6000,
 * TCP 4739, SCTP PPID 0 / port 4739).
 */
export function parseNetStream(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) return null;
  void context; // exporter payloads carry no context dependencies

  const start = reader.absoluteOffset;
  const version = reader.readUint16();
  if (version === 5) return parseV5(reader, start);
  if (version === 8) return parseV8(reader, start);
  if (version === 9) {
    reader.fieldUint16('Count', { displayValue: (v) => `${v} FlowSet(s)` });
    reader.fieldUint32('SysUptime', { displayValue: (v) => `${v} ms` });
    reader.fieldUint32('Unix Secs', { displayValue: (v) => `${bytesToUnixTime(v)} (${v})` });
    reader.fieldUint32('Unix Nanoseconds', { displayValue: (v) => `${v} ns` });
    reader.fieldUint32('Flow Sequence', { displayValue: (v) => `${v}` });
    reader.fieldUint32('Source ID / Reserved', { displayValue: (v) => `${v}` });
    const layer = parseFlowSets(reader, start, 9, 24);
    return layer;
  }
  if (version === 10) {
    const totalLen = reader.fieldUint16('Total Length', { displayValue: (v) => `${v} bytes (header + sets)` });
    reader.fieldUint32('Export Time', { displayValue: (v) => `${bytesToUnixTime(v)} (${v})` });
    reader.fieldUint32('Flow Sequence', { displayValue: (v) => `${v}` });
    reader.fieldUint32('Observation Domain ID', { displayValue: (v) => `${v}` });
    // Enforce totalLen via a bounded sub-reader (header = 16 bytes).
    const body = reader.createSubReader(Math.max(0, Math.min(totalLen - 16, reader.remaining)));
    const layer = parseFlowSets(body, start, 10, 16);
    if (reader.remaining > 0) reader.skip(reader.remaining);
    if (layer !== null) {
      layer.length = reader.absoluteOffset - start;
      return { ...layer, fields: [...reader.fields, ...layer.fields] };
    }
    return null;
  }
  return null;
}

// Registration.
registry.register('netstream', parseNetStream, ['netflow', 'ipfix', 'cflow']);
registry.registerUdpPort(2055, 'netstream');
registry.registerUdpPort(9995, 'netstream');
registry.registerUdpPort(9996, 'netstream');
registry.registerUdpPort(4739, 'netstream');
registry.registerUdpPort(6000, 'netstream');
registry.registerTcpPort(4739, 'netstream');
registry.registerSctpPpid(0, 'netstream');