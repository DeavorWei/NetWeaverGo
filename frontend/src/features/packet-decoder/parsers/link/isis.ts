// frontend/src/features/packet-decoder/parsers/link/isis.ts
// IS-IS (ISO/IEC 10589, RFC 1195 / 5304 / 5305 / 5308 / 5306 / 5310).
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToString, toHex } from '../../engine/utils';
import {
  parseIsisAdjSubTlvs,
  parseIsisPrefixSubTlvs,
  parseIsisSrTlv,
} from './isisSrExtensions';

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

export const ISIS_PDU_TYPES: Record<number, string> = {
  15: 'L1 LAN IIH (Level-1 LAN IS-to-IS Hello)',
  16: 'L2 LAN IIH (Level-2 LAN IS-to-IS Hello)',
  17: 'P2P IIH (Point-to-Point IS-to-IS Hello)',
  18: 'L1 LSP (Level-1 Link State PDU)',
  20: 'L2 LSP (Level-2 Link State PDU)',
  24: 'L1 CSNP (Level-1 Complete Sequence Numbers PDU)',
  25: 'L2 CSNP (Level-2 Complete Sequence Numbers PDU)',
  26: 'L1 PSNP (Level-1 Partial Sequence Numbers PDU)',
  27: 'L2 PSNP (Level-2 Partial Sequence Numbers PDU)',
};

export const ISIS_TLV_NAMES: Record<number, string> = {
  1: 'Area Addresses',
  2: 'IS Neighbors (LSP)',
  3: 'ES Neighbors',
  6: 'IS Neighbors (MAC Hello)',
  8: 'Padding',
  9: 'LSP Entries',
  10: 'Authentication Information',
  22: 'Extended IS Reachability',
  27: 'SRv6 Locator',
  128: 'IP Internal Reachability',
  129: 'Protocols Supported (NLPID)',
  130: 'IP External Reachability',
  132: 'IP Interface Address',
  134: 'Traffic Engineering Router ID',
  135: 'Extended IP Reachability',
  137: 'Dynamic Hostname',
  149: 'SID/Label Binding',
  211: 'Restart Signaling',
  222: 'Multi Topology IS Reachability',
  232: 'IPv6 Interface Address',
  236: 'IPv6 Reachability',
  237: 'Multi Topology Reachable IPv6 Prefixes',
  240: 'P2P Three-Way Adjacency',
  242: 'Router Capability',
};

function formatSystemId(bytes: Uint8Array): string {
  const hex = bytesToHex(bytes);
  if (hex.length < 12) return hex;
  return `${hex.slice(0, 4)}.${hex.slice(4, 8)}.${hex.slice(8, 12)}`;
}

function formatLanId(bytes: Uint8Array): string {
  const hex = bytesToHex(bytes);
  if (hex.length < 14) return hex;
  return `${hex.slice(0, 4)}.${hex.slice(4, 8)}.${hex.slice(8, 12)}.${hex.slice(12, 14)}`;
}

function formatLspId(bytes: Uint8Array): string {
  const hex = bytesToHex(bytes);
  if (hex.length < 16) return hex;
  return `${hex.slice(0, 4)}.${hex.slice(4, 8)}.${hex.slice(8, 12)}.${hex.slice(12, 14)}-${hex.slice(14, 16)}`;
}

/** Format an IPv6 prefix of `prefixLen` bits carried in `bytes`. */
function formatIpv6Prefix(bytes: Uint8Array, prefixLen: number): string {
  const padded = new Uint8Array(16);
  const n = Math.min(16, bytes.length);
  padded.set(bytes.subarray(0, n));
  return `${bytesToIPv6(padded)}/${prefixLen}`;
}

/** Doc-key specificity when an LSP carries several SR / BIER TLVs. */
const SR_DOCKEY_PRIORITY: Record<string, number> = {
  'cd_feature_segment_routing_message_ISIS': 1,
  'cd_feature_segment_routing_ipv6_message_1': 2,
  'cd_feature_bierv6_2_message_format': 3,
};

/** Keep the most specific SR / BIER doc-key hint among the parsed TLVs. */
function mergeDocKeyHint(current: string | undefined, next: string | undefined): string | undefined {
  if (!next) return current;
  if (!current) return next;
  return (SR_DOCKEY_PRIORITY[next] ?? 0) > (SR_DOCKEY_PRIORITY[current] ?? 0) ? next : current;
}

interface TlvResult {
  display: string;
  children: ParsedField[];
  /** Suggested enclosing-layer docKey when an SR / BIER TLV was parsed. */
  docKeyHint?: string;
}

/** Parse the value of a single IS-IS TLV inside a bounded sub reader. */
function parseTlvValue(tlv: PacketReader, tlvType: number, baseOffset: number): TlvResult {
  const children: ParsedField[] = [];
  let display: string;
  let docKeyHint: string | undefined;

  if (tlvType === 1 && tlv.remaining > 0) {
    // Area Addresses: (length 1B, area ID) entries.
    const areaList: string[] = [];
    while (tlv.remaining >= 1) {
      const aLen = tlv.readUint8();
      if (aLen > tlv.remaining) break;
      const off = tlv.absoluteOffset;
      const areaHex = bytesToHex(tlv.readBytes(aLen));
      areaList.push(areaHex);
      children.push({ name: `Area Address ${areaList.length}`, value: areaHex, displayValue: areaHex, offset: off, length: aLen });
    }
    display = areaList.join(', ');
  } else if (tlvType === 2 && tlv.remaining >= 11) {
    // IS Neighbors (LSP): 11-byte entries (virtual flag, neighbor ID, metrics).
    let idx = 1;
    while (tlv.remaining >= 11) {
      const off = tlv.absoluteOffset;
      const virtualFlag = tlv.readUint8();
      const neighborBytes = tlv.readBytes(6);
      const pseudoNode = tlv.readUint8();
      const metricOctets = tlv.readBytes(3);
      const metric = (metricOctets[0] ?? 0) & 0x3f;
      const neighbor = formatLanId(new Uint8Array([...neighborBytes, pseudoNode]));
      children.push({
        name: `Neighbor ${idx}`,
        value: neighbor,
        displayValue: `${neighbor} (Virtual: ${virtualFlag}, Metric: ${metric})`,
        offset: off,
        length: 11,
      });
      idx++;
    }
    display = `${idx - 1} neighbor(s)`;
  } else if (tlvType === 6 && tlv.remaining >= 6) {
    // IS Neighbors (MAC hello): 6-byte neighbor MACs.
    const macs: string[] = [];
    let idx = 1;
    while (tlv.remaining >= 6) {
      const off = tlv.absoluteOffset;
      const macHex = bytesToHex(tlv.readBytes(6));
      macs.push(macHex);
      children.push({ name: `Neighbor MAC ${idx}`, value: macHex, displayValue: macHex, offset: off, length: 6 });
      idx++;
    }
    display = macs.join(', ');
  } else if (tlvType === 8) {
    // Padding.
    display = `Padding (${tlv.remaining} bytes)`;
  } else if (tlvType === 9 && tlv.remaining >= 16) {
    // LSP Entries: 16-byte entries (lifetime 2, LSP ID 8, sequence 4, checksum 2).
    let idx = 1;
    while (tlv.remaining >= 16) {
      const off = tlv.absoluteOffset;
      const lifetime = tlv.readUint16();
      const lspId = formatLspId(tlv.readBytes(8));
      const seq = tlv.readUint32();
      const checksum = tlv.readUint16();
      children.push({
        name: `LSP Entry ${idx}`,
        value: lspId,
        displayValue: `${lspId}, Lifetime: ${lifetime}s, Seq: ${hx(seq, 8)}, Chksum: ${hx(checksum, 4)}`,
        offset: off,
        length: 16,
      });
      idx++;
    }
    display = `${idx - 1} LSP entr(y/ies)`;
  } else if (tlvType === 10 && tlv.remaining >= 1) {
    // Authentication Information.
    const authType = tlv.readUint8();
    const authName = authType === 1 ? 'Cleartext Password' : authType === 17 ? 'HMAC-MD5' : `Type ${authType}`;
    display = authName;
    children.push({ name: 'Authentication Type', value: authType, displayValue: `${authType} (${authName})`, offset: baseOffset + 2, length: 1 });
    const data = tlv.readRemaining();
    if (data.length > 0) {
      const dataDisplay = authType === 1 ? `"${bytesToString(data)}"` : bytesToHex(data);
      children.push({ name: 'Authentication Data', value: dataDisplay, displayValue: dataDisplay, offset: baseOffset + 3, length: data.length });
    }
  } else if ((tlvType === 22 || tlvType === 222) && tlv.remaining >= (tlvType === 222 ? 2 : 11)) {
    // Extended IS Reachability (RFC 5305 §3): 7B Neighbor ID + 3B Metric + 1B Sub-TLVs Length + Sub-TLVs.
    // TLV 222 (RFC 5120 / docs): 2B MT-ID (4b Reserved + 12b MT-ID) followed by the same entries.
    if (tlvType === 222) {
      const mtOff = tlv.absoluteOffset;
      const mtRaw = tlv.readUint16();
      const mtId = mtRaw & 0x0fff;
      children.push({ name: 'MT-ID', value: mtId, displayValue: `${mtId}`, offset: mtOff, length: 2 });
    }
    let idx = 1;
    while (tlv.remaining >= 11) {
      const off = tlv.absoluteOffset;
      const neighborBytes = tlv.readBytes(6);
      const pseudoNode = tlv.readUint8();
      const metric = (tlv.readUint8() << 16) | (tlv.readUint8() << 8) | tlv.readUint8();
      const subLen = tlv.readUint8();
      const neighbor = formatLanId(new Uint8Array([...neighborBytes, pseudoNode]));
      const actualSubLen = Math.min(subLen, tlv.remaining);
      const entryLen = 11 + actualSubLen;
      const entryChildren: ParsedField[] = [
        { name: 'Neighbor ID', value: neighbor, displayValue: `${neighbor} (Metric: ${metric}, Sub-TLVs: ${subLen}B)`, offset: off, length: 11 },
      ];
      if (actualSubLen > 0) {
        const sub = tlv.createSubReader(actualSubLen);
        const subResult = parseIsisAdjSubTlvs(sub);
        entryChildren.push(...subResult.fields);
        docKeyHint = mergeDocKeyHint(docKeyHint, subResult.docKeyHint);
      }
      children.push({ name: `Extended IS Neighbor ${idx}`, value: neighbor, displayValue: `${neighbor} (Metric: ${metric})`, offset: off, length: entryLen, children: entryChildren });
      idx++;
    }
    display = `${idx - 1} extended neighbor(s)`;
  } else if ((tlvType === 128 || tlvType === 130) && tlv.remaining >= 12) {
    // IP Internal / External Reachability (RFC 1195 §5.3): 4B metrics (Default/Delay/Expense/Error) + 4B IP + 4B Mask.
    let idx = 1;
    while (tlv.remaining >= 12) {
      const off = tlv.absoluteOffset;
      const metricCtl = tlv.readUint32();
      const defaultMetricOctet = (metricCtl >>> 24) & 0xff;
      const upDown = (defaultMetricOctet >>> 7) & 1;
      const ieBit = (defaultMetricOctet >>> 6) & 1;
      const metric = defaultMetricOctet & 0x3f;
      const ip = bytesToIPv4(tlv.readBytes(4));
      const mask = bytesToIPv4(tlv.readBytes(4));
      children.push({
        name: `IPv4 Prefix ${idx}`,
        value: `${ip} / ${mask}`,
        displayValue: `${ip} / ${mask} (Metric: ${metric}, Down: ${upDown}, I/E: ${ieBit})`,
        offset: off,
        length: 12,
      });
      idx++;
    }
    display = `${idx - 1} prefix(es)`;
  } else if (tlvType === 129 && tlv.remaining >= 1) {
    // Protocols Supported (NLPIDs).
    const protos = Array.from(tlv.readRemaining()).map((b) => (b === 0xcc ? 'IPv4 (0xCC)' : b === 0x8e ? 'IPv6 (0x8E)' : hx(b, 2)));
    display = protos.join(', ');
    children.push({ name: 'Supported NLPIDs', value: protos, displayValue: display, offset: baseOffset + 2, length: protos.length });
  } else if (tlvType === 132 && tlv.remaining >= 4) {
    // IP Interface Address: 4-byte IPv4 entries.
    let idx = 1;
    while (tlv.remaining >= 4) {
      const off = tlv.absoluteOffset;
      const ip = bytesToIPv4(tlv.readBytes(4));
      children.push({ name: `Interface IP ${idx}`, value: ip, displayValue: ip, offset: off, length: 4 });
      idx++;
    }
    display = `${idx - 1} interface address(es)`;
  } else if (tlvType === 134 && tlv.remaining >= 4) {
    // TE Router ID.
    const routerId = bytesToIPv4(tlv.readBytes(4));
    display = routerId;
    children.push({ name: 'TE Router ID', value: routerId, displayValue: routerId, offset: baseOffset + 2, length: 4 });
  } else if (tlvType === 135 && tlv.remaining >= 5) {
    // Extended IP Reachability (RFC 5305 §4): 4B Metric + 1B Control (U|S|PrefixLen) + Prefix + optional (1B Sub-TLVs Len + Sub-TLVs).
    let idx = 1;
    while (tlv.remaining >= 5) {
      const off = tlv.absoluteOffset;
      const metric = tlv.readUint32();
      const control = tlv.readUint8();
      const down = (control & 0x80) !== 0;
      const hasSubTlvs = (control & 0x40) !== 0;
      const prefixLen = control & 0x3f;
      const prefixBytes = Math.min(4, Math.ceil(prefixLen / 8), tlv.remaining);
      const prefixData = tlv.readBytes(prefixBytes);
      const padded = new Uint8Array(4);
      padded.set(prefixData);
      const prefix = bytesToIPv4(padded);
      let entryLen = 5 + prefixBytes;
      const entryChildren: ParsedField[] = [
        { name: 'Prefix', value: `${prefix}/${prefixLen}`, displayValue: `${prefix}/${prefixLen} (Metric: ${metric}, Down: ${down ? 1 : 0})`, offset: off, length: entryLen },
      ];
      if (hasSubTlvs && tlv.remaining >= 1) {
        const subLen = tlv.readUint8();
        const actualSubLen = Math.min(subLen, tlv.remaining);
        entryLen += 1 + actualSubLen;
        if (actualSubLen > 0) {
          const sub = tlv.createSubReader(actualSubLen);
          const subResult = parseIsisPrefixSubTlvs(sub);
          entryChildren.push(...subResult.fields);
          docKeyHint = mergeDocKeyHint(docKeyHint, subResult.docKeyHint);
        }
      }
      children.push({ name: `Extended IPv4 Prefix ${idx}`, value: `${prefix}/${prefixLen}`, displayValue: `${prefix}/${prefixLen} (Metric: ${metric})`, offset: off, length: entryLen, children: entryChildren });
      idx++;
    }
    display = `${idx - 1} prefix(es)`;
  } else if (tlvType === 137 && tlv.remaining > 0) {
    // Dynamic Hostname.
    const name = bytesToString(tlv.readRemaining());
    display = `"${name}"`;
    children.push({ name: 'Hostname', value: name, displayValue: `"${name}"`, offset: baseOffset + 2, length: name.length });
  } else if (tlvType === 211 && tlv.remaining >= 1) {
    // Restart Signaling (RFC 5306).
    const flags = tlv.readUint8();
    const rr = flags & 0x01;
    const sa = (flags >> 2) & 0x01;
    display = `Restart (RR: ${rr}, SA: ${sa})`;
    children.push({ name: 'Restart Flags', value: flags, displayValue: `RR: ${rr}, SA: ${sa}`, offset: baseOffset + 2, length: 1 });
    if (tlv.remaining >= 2) {
      const hold = tlv.readUint16();
      children.push({ name: 'Remaining Holding Time', value: hold, displayValue: `${hold}s`, offset: baseOffset + 3, length: 2 });
    }
  } else if (tlvType === 232 && tlv.remaining >= 16) {
    // IPv6 Interface Address: 16-byte IPv6 entries (all of them).
    let idx = 1;
    while (tlv.remaining >= 16) {
      const off = tlv.absoluteOffset;
      const ip6 = bytesToIPv6(tlv.readBytes(16));
      children.push({ name: `IPv6 Interface Address ${idx}`, value: ip6, displayValue: ip6, offset: off, length: 16 });
      idx++;
    }
    display = `${idx - 1} IPv6 address(es)`;
  } else if ((tlvType === 236 || tlvType === 237) && tlv.remaining >= (tlvType === 237 ? 2 : 6)) {
    // IPv6 IP Reachability (RFC 5308 §2): 4B Metric + 1B Control (U|X|S) + 1B PrefixLen + Prefix + optional (1B Sub-TLVs Len + Sub-TLVs).
    // TLV 237 (RFC 5120 / docs): 2B MT-ID (4b Reserved + 12b MT-ID) followed by the same entries.
    if (tlvType === 237) {
      const mtOff = tlv.absoluteOffset;
      const mtRaw = tlv.readUint16();
      const mtId = mtRaw & 0x0fff;
      children.push({ name: 'MT-ID', value: mtId, displayValue: `${mtId}`, offset: mtOff, length: 2 });
    }
    let idx = 1;
    while (tlv.remaining >= 6) {
      const off = tlv.absoluteOffset;
      const metric = tlv.readUint32();
      const control = tlv.readUint8();
      const down = (control & 0x80) !== 0;
      const external = (control & 0x40) !== 0;
      const hasSubTlvs = (control & 0x20) !== 0;
      const prefixLen = tlv.readUint8();
      const prefixBytes = Math.min(16, Math.ceil(prefixLen / 8), tlv.remaining);
      const prefixData = tlv.readBytes(prefixBytes);
      const prefix = formatIpv6Prefix(prefixData, prefixLen);
      let entryLen = 6 + prefixBytes;
      const entryChildren: ParsedField[] = [
        { name: 'IPv6 Prefix', value: prefix, displayValue: `${prefix} (Metric: ${metric}, Down: ${down ? 1 : 0}, External: ${external ? 1 : 0})`, offset: off, length: entryLen },
      ];
      if (hasSubTlvs && tlv.remaining >= 1) {
        const subLen = tlv.readUint8();
        const actualSubLen = Math.min(subLen, tlv.remaining);
        entryLen += 1 + actualSubLen;
        if (actualSubLen > 0) {
          const sub = tlv.createSubReader(actualSubLen);
          const subResult = parseIsisPrefixSubTlvs(sub);
          entryChildren.push(...subResult.fields);
          docKeyHint = mergeDocKeyHint(docKeyHint, subResult.docKeyHint);
        }
      }
      children.push({ name: `IPv6 Prefix ${idx}`, value: prefix, displayValue: `${prefix} (Metric: ${metric})`, offset: off, length: entryLen, children: entryChildren });
      idx++;
    }
    display = `${idx - 1} IPv6 prefix(es)`;
  } else if (tlvType === 27 || tlvType === 149 || tlvType === 242) {
    // SR-MPLS / SRv6 / BIERv6 TLVs (RFC 8667 / RFC 9352) parsed by
    // isisSrExtensions: 242 Router Capability, 149 SID/Label Binding and
    // 27 SRv6 Locator. `baseOffset` is the TLV start (Type + Length), while
    // the helper expects the absolute offset of the TLV value.
    const sr = parseIsisSrTlv(tlvType, tlv, baseOffset + 2);
    if (sr) {
      docKeyHint = mergeDocKeyHint(docKeyHint, sr.docKeyHint);
      display = sr.name;
      children.push(...sr.fields);
    } else {
      // Truncated SR TLV: keep the generic raw hex view.
      const data = tlv.readRemaining();
      display = bytesToHex(data);
      children.push({ name: 'Data', value: bytesToHex(data), displayValue: bytesToHex(data), offset: baseOffset + 2, length: data.length });
    }
  } else if (tlvType === 240 && tlv.remaining >= 1) {
    // P2P Three-Way Adjacency (RFC 5303 §4.1): 0 = Up, 1 = Initializing, 2 = Down.
    const state = tlv.readUint8();
    const stateName = state === 0 ? 'Up' : state === 1 ? 'Initializing' : state === 2 ? 'Down' : `Unknown (${state})`;
    display = `P2P Adjacency State: ${stateName}`;
    children.push({ name: 'Adjacency State', value: state, displayValue: `${state} (${stateName})`, offset: baseOffset + 2, length: 1 });
    if (tlv.remaining >= 4) {
      const off = tlv.absoluteOffset;
      const extLocalCircuitId = tlv.readUint32();
      children.push({ name: 'Extended Local Circuit ID', value: extLocalCircuitId, displayValue: `${extLocalCircuitId} (${hx(extLocalCircuitId, 8)})`, offset: off, length: 4 });
    }
    if ((state === 0 || state === 1) && tlv.remaining >= 10) {
      const off = tlv.absoluteOffset;
      const neighborSys = formatSystemId(tlv.readBytes(6));
      const neighborCircuitId = tlv.readUint32();
      children.push({ name: 'Neighbor System ID', value: neighborSys, displayValue: neighborSys, offset: off, length: 6 });
      children.push({ name: 'Neighbor Extended Local Circuit ID', value: neighborCircuitId, displayValue: `${neighborCircuitId}`, offset: off + 6, length: 4 });
    }
  } else {
    // Unknown TLV: raw hex.
    const data = tlv.readRemaining();
    display = bytesToHex(data);
    children.push({ name: 'Data', value: bytesToHex(data), displayValue: bytesToHex(data), offset: baseOffset + 2, length: data.length });
  }

  return { display, children, docKeyHint };
}

/**
 * IS-IS parser. The TLV area is bounded by the declared PDU Length, so
 * trailing Ethernet padding is never parsed.
 */
export function parseISIS(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 8) {
    return null;
  }
  // Intradomain Routing Protocol Discriminator must be 0x83 - reject before any field.
  if (reader.peekUint8(0) !== 0x83) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;

  // 1. Common header (8 bytes).
  reader.fieldUint8('Intradomain Routing Protocol Discriminator', {
    displayValue: (v) => `${hx(v, 2)} (IS-IS)`,
  });
  const lengthIndicator = reader.fieldUint8('Length Indicator', {
    displayValue: (v) => `${v} bytes`,
    description: 'Length of the fixed header portion',
  });
  context.metadata['isisLengthIndicator'] = lengthIndicator;
  reader.fieldUint8('Version / Protocol ID Extension', { displayValue: (v) => `${v}` });
  reader.fieldUint8('ID Length', { displayValue: (v) => `${v} (${v === 0 ? '6-byte System ID' : v + ' bytes'})` });

  const pduByteOffset = reader.absoluteOffset;
  const pduByte = reader.readUint8();
  const pduType = pduByte & 0x1f;
  const pduName = ISIS_PDU_TYPES[pduType] || `Unknown PDU Type (${pduType})`;
  reader.customField('PDU Type', pduType, `${pduName} (${pduType})`, pduByteOffset, 1, {
    children: [
      { name: 'Reserved', value: (pduByte >> 5) & 0x07, displayValue: `${(pduByte >> 5) & 0x07}`, offset: pduByteOffset, length: 1, bitOffset: 0, bitLength: 3 },
      { name: 'PDU Type', value: pduType, displayValue: `${pduType} (${pduName})`, offset: pduByteOffset, length: 1, bitOffset: 3, bitLength: 5 },
    ],
  });

  reader.fieldUint8('Version', { displayValue: (v) => `${v}` });
  reader.fieldUint8('Reserved');
  reader.fieldUint8('Maximum Area Addresses', { displayValue: (v) => `${v} (${v === 0 ? '3 Area Addresses' : v})` });

  let summary = `IS-IS ${pduName.split(' ')[0]}`;
  let pduLen = 0;
  let docKeyHint: string | undefined;

  // 2. PDU-specific header.
  if ((pduType === 15 || pduType === 16) && reader.remaining >= 19) {
    // LAN Hello: 19 bytes.
    reader.fieldUint8('Circuit Type', {
      displayValue: (v) => `${v & 0x03} (${(v & 0x03) === 1 ? 'Level 1 only' : (v & 0x03) === 2 ? 'Level 2 only' : 'Level 1 and 2'})`,
      description: 'Circuit type (masked to 2 bits)',
    });
    const srcIdOffset = reader.absoluteOffset;
    const srcIdStr = formatSystemId(reader.readBytes(6));
    reader.customField('Source System ID', srcIdStr, srcIdStr, srcIdOffset, 6);
    const holdingTime = reader.fieldUint16('Holding Time', { displayValue: (v) => `${v}s` });
    pduLen = reader.fieldUint16('PDU Length', { displayValue: (v) => `${v} bytes` });
    reader.fieldUint8('Priority', {
      displayValue: (v) => `${v & 0x7f} (DIS priority, masked to 7 bits)`,
      description: 'Priority (masked to 7 bits)',
    });
    const lanIdOffset = reader.absoluteOffset;
    const lanIdStr = formatLanId(reader.readBytes(7));
    reader.customField('Designated IS (LAN ID)', lanIdStr, lanIdStr, lanIdOffset, 7);
    summary = `IS-IS ${pduType === 15 ? 'L1' : 'L2'} LAN Hello, Src: ${srcIdStr}, DIS: ${lanIdStr}, Hold: ${holdingTime}s`;
  } else if (pduType === 17 && reader.remaining >= 12) {
    // P2P Hello: exactly 12 bytes.
    reader.fieldUint8('Circuit Type', {
      displayValue: (v) => `${v & 0x03} (${(v & 0x03) === 1 ? 'Level 1 only' : (v & 0x03) === 2 ? 'Level 2 only' : 'Level 1 and 2'})`,
    });
    const srcIdOffset = reader.absoluteOffset;
    const srcIdStr = formatSystemId(reader.readBytes(6));
    reader.customField('Source System ID', srcIdStr, srcIdStr, srcIdOffset, 6);
    reader.fieldUint16('Holding Time', { displayValue: (v) => `${v}s` });
    pduLen = reader.fieldUint16('PDU Length');
    const localCircuitId = reader.fieldUint8('Local Circuit ID');
    summary = `IS-IS P2P Hello, Src: ${srcIdStr}, Circuit: ${localCircuitId}`;
  } else if ((pduType === 18 || pduType === 20) && reader.remaining >= 19) {
    // LSP: 19 bytes.
    pduLen = reader.fieldUint16('PDU Length');
    const remLife = reader.fieldUint16('Remaining Lifetime', { displayValue: (v) => `${v}s` });
    const lspIdOffset = reader.absoluteOffset;
    const lspIdStr = formatLspId(reader.readBytes(8));
    reader.customField('LSP ID', lspIdStr, lspIdStr, lspIdOffset, 8);
    const seq = reader.fieldUint32('Sequence Number', { displayValue: (v) => `${hx(v, 8)} (${v})` });
    reader.fieldUint16('Checksum', { displayValue: (v) => `${hx(v, 4)}` });

    const typeBlockOffset = reader.absoluteOffset;
    const typeBlock = reader.readUint8();
    const partition = (typeBlock >> 7) & 0x01;
    const attached = (typeBlock >> 3) & 0x0f;
    const overload = (typeBlock >> 2) & 0x01;
    const isType = typeBlock & 0x03;
    reader.customField('Type Block (Flags)', typeBlock, `Overload: ${overload}, IS-Type: ${isType}`, typeBlockOffset, 1, {
      children: [
        { name: 'Partition Repair', value: partition, displayValue: `${partition}`, offset: typeBlockOffset, length: 1, bitOffset: 0, bitLength: 1 },
        { name: 'Attached Bits', value: attached, displayValue: `${hx(attached, 1)}`, offset: typeBlockOffset, length: 1, bitOffset: 1, bitLength: 4 },
        { name: 'LSPDB Overload (OL)', value: overload, displayValue: overload ? '1 (Overloaded)' : '0 (Normal)', offset: typeBlockOffset, length: 1, bitOffset: 5, bitLength: 1 },
        { name: 'IS Type', value: isType, displayValue: `${isType} (${isType === 1 ? 'Level 1' : isType === 3 ? 'Level 2' : 'Unknown'})`, offset: typeBlockOffset, length: 1, bitOffset: 6, bitLength: 2 },
      ],
    });
    summary = `IS-IS ${pduType === 18 ? 'L1' : 'L2'} LSP, LSP-ID: ${lspIdStr}, Seq: ${hx(seq, 8)}, Lifetime: ${remLife}s`;
  } else if ((pduType === 24 || pduType === 25) && reader.remaining >= 25) {
    // CSNP: 25 bytes.
    pduLen = reader.fieldUint16('PDU Length');
    const srcIdOffset = reader.absoluteOffset;
    const srcIdStr = formatLanId(reader.readBytes(7));
    reader.customField('Source ID', srcIdStr, srcIdStr, srcIdOffset, 7);
    const startOffsetLsp = reader.absoluteOffset;
    const startLspStr = formatLspId(reader.readBytes(8));
    reader.customField('Start LSP ID', startLspStr, startLspStr, startOffsetLsp, 8);
    const endOffsetLsp = reader.absoluteOffset;
    const endLspStr = formatLspId(reader.readBytes(8));
    reader.customField('End LSP ID', endLspStr, endLspStr, endOffsetLsp, 8);
    summary = `IS-IS ${pduType === 24 ? 'L1' : 'L2'} CSNP, Src: ${srcIdStr}`;
  } else if ((pduType === 26 || pduType === 27) && reader.remaining >= 9) {
    // PSNP: 9 bytes.
    pduLen = reader.fieldUint16('PDU Length');
    const srcIdOffset = reader.absoluteOffset;
    const srcIdStr = formatLanId(reader.readBytes(7));
    reader.customField('Source ID', srcIdStr, srcIdStr, srcIdOffset, 7);
    summary = `IS-IS ${pduType === 26 ? 'L1' : 'L2'} PSNP, Src: ${srcIdStr}`;
  }

  // 3. TLV area, bounded by the declared PDU Length.
  const consumedFromStart = reader.cursor - initialCursor;
  let tlvAreaLen = reader.remaining;
  if (pduLen > 0) {
    const remainingByPduLen = pduLen - consumedFromStart;
    if (remainingByPduLen >= 0) {
      tlvAreaLen = Math.min(remainingByPduLen, reader.remaining);
    }
  }

  if (tlvAreaLen >= 2) {
    const baseCursor = reader.cursor;
    const tlvArea = reader.createSubReader(tlvAreaLen);

    while (tlvArea.remaining >= 2) {
      const tlvStart = tlvArea.absoluteOffset;
      const tlvType = tlvArea.readUint8();
      const tlvLen = tlvArea.readUint8();
      if (tlvLen > tlvArea.remaining) {
        break; // malformed TLV
      }
      const tlvBase = tlvArea.cursor;
      const tlv = tlvArea.createSubReader(tlvLen);
      const result = parseTlvValue(tlv, tlvType, tlvStart);
      docKeyHint = mergeDocKeyHint(docKeyHint, result.docKeyHint);

      // Align the TLV-area cursor past the bounded TLV.
      const tlvConsumed = tlvArea.cursor - tlvBase;
      if (tlvConsumed === 0) tlvArea.skip(tlvLen);
      else if (tlvConsumed !== tlvLen) tlvArea.seek(tlvBase + tlvLen);

      reader.customField(`TLV: ${ISIS_TLV_NAMES[tlvType] || `TLV ${tlvType}`}`, tlvType, result.display, tlvStart, 2 + tlvLen, {
        description: `IS-IS TLV (Type: ${tlvType}, Length: ${tlvLen})`,
        children: result.children,
      });
    }

    // Align the parent reader past the bounded TLV area.
    const areaConsumed = reader.cursor - baseCursor;
    if (areaConsumed === 0) reader.skip(tlvAreaLen);
    else if (areaConsumed !== tlvAreaLen) reader.seek(baseCursor + tlvAreaLen);
  }

  context.metadata['l2Protocol'] = 'isis';

  const headerLength = reader.cursor - initialCursor;
  // SR / BIER TLVs may promote the layer to their Huawei reference doc;
  // plain IS-IS PDUs keep the existing PDU-type docKey.
  const pduDocKey =
    pduType === 15 || pduType === 16 || pduType === 17
      ? 'cd_feature_isis_message_hello'
      : pduType === 18 || pduType === 20
        ? 'cd_feature_isis_message_LSP'
        : pduType === 24 || pduType === 25
          ? 'cd_feature_isis_message_CSNP'
          : pduType === 26 || pduType === 27
            ? 'cd_feature_isis_message_PSNP'
            : 'cd_feature_isis_message_general';
  const docKey = docKeyHint ?? pduDocKey;

  return {
    id: `layer_isis_${startOffset}`,
    protocol: 'IS-IS',
    layerCategory: 'Routing',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey,
    color: '#8b5cf6',
  };
}

// Registration.
registry.register('isis', parseISIS, ['is-is', 'iso-isis']);
registry.registerEtherType(0x22f4, 'isis');
