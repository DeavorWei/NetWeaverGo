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
  4: 'Partition Designated Level 2 IS',
  6: 'IS Neighbors (MAC Hello)',
  7: 'IS Neighbors (SNPA Address)',
  8: 'Padding',
  9: 'LSP Entries',
  10: 'Authentication Information',
  22: 'Extended IS Reachability',
  23: 'IS Neighbor Attribute',
  27: 'SRv6 Locator',
  128: 'IP Internal Reachability',
  129: 'Protocols Supported (NLPID)',
  130: 'IP External Reachability',
  131: 'Inter-Domain Routing Protocol Information',
  132: 'IP Interface Address',
  134: 'Traffic Engineering Router ID',
  135: 'Extended IP Reachability',
  137: 'Dynamic Hostname',
  141: 'Inter-AS Reachability Information',
  149: 'SID/Label Binding',
  211: 'Restart Signaling',
  222: 'Multi Topology IS Reachability',
  223: 'MT IS Neighbor Attribute',
  232: 'IPv6 Interface Address',
  236: 'IPv6 Reachability',
  237: 'Multi Topology Reachable IPv6 Prefixes',
  240: 'P2P Three-Way Adjacency',
  242: 'Router Capability',
};

function formatSystemId(bytes: Uint8Array): string {
  if (bytes.length === 0) return '(empty)';
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 2) {
    parts.push(bytesToHex(bytes.subarray(i, Math.min(i + 2, bytes.length))));
  }
  return parts.join('.');
}

function formatLanId(bytes: Uint8Array): string {
  if (bytes.length === 0) return '(empty)';
  if (bytes.length === 1) return '.' + bytesToHex(bytes);
  return `${formatSystemId(bytes.subarray(0, bytes.length - 1))}.${bytesToHex(bytes.subarray(bytes.length - 1))}`;
}

function formatLspId(bytes: Uint8Array): string {
  if (bytes.length === 0) return '(empty)';
  if (bytes.length === 1) return bytesToHex(bytes);
  return `${formatLanId(bytes.subarray(0, bytes.length - 1))}-${bytesToHex(bytes.subarray(bytes.length - 1))}`;
}

/** Decode one ISO 10589 narrow metric octet (bit 8 = unsupported, low 6 bits = metric). */
function decodeIsisMetric(octet: number): { value: number; text: string } {
  const supported = (octet & 0x80) === 0;
  const value = octet & 0x3f;
  return { value, text: supported ? String(value) : 'Not supported' };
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
function parseTlvValue(tlv: PacketReader, tlvType: number, baseOffset: number, sysIdLen: number): TlvResult {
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
  } else if (tlvType === 2 && tlv.remaining >= 1) {
    // IS Neighbors (LSP, ISO 10589 §9.8): the TLV starts with a single
    // Virtual Flag octet, then N x 11-byte entries for the normal 6-byte
    // System ID: 4 one-octet metrics (Default/Delay/Expense/Error) followed
    // by the 7-byte Neighbor LAN ID (System ID + pseudonode).
    const virtualOffset = tlv.absoluteOffset;
    const virtualFlag = tlv.readUint8();
    children.push({
      name: 'Virtual Flag',
      value: virtualFlag,
      displayValue: virtualFlag === 0 ? '0 (Not Virtual)' : virtualFlag === 1 ? '1 (Virtual)' : String(virtualFlag),
      offset: virtualOffset,
      length: 1,
    });
    const entryLen = 4 + sysIdLen + 1;
    const neighborIds: string[] = [];
    let idx = 1;
    while (tlv.remaining >= entryLen) {
      const off = tlv.absoluteOffset;
      const defMetric = decodeIsisMetric(tlv.readUint8());
      const delayMetric = decodeIsisMetric(tlv.readUint8());
      const expenseMetric = decodeIsisMetric(tlv.readUint8());
      const errorMetric = decodeIsisMetric(tlv.readUint8());
      const neighbor = formatLanId(tlv.readBytes(sysIdLen + 1));
      neighborIds.push(neighbor);
      children.push({
        name: `Neighbor ${idx}`,
        value: neighbor,
        displayValue: `${neighbor} (Default Metric: ${defMetric.text}, Delay: ${delayMetric.text}, Expense: ${expenseMetric.text}, Error: ${errorMetric.text})`,
        offset: off,
        length: entryLen,
        children: [
          { name: 'Default Metric', value: defMetric.value, displayValue: defMetric.text, offset: off, length: 1 },
          { name: 'Delay Metric', value: delayMetric.value, displayValue: delayMetric.text, offset: off + 1, length: 1 },
          { name: 'Expense Metric', value: expenseMetric.value, displayValue: expenseMetric.text, offset: off + 2, length: 1 },
          { name: 'Error Metric', value: errorMetric.value, displayValue: errorMetric.text, offset: off + 3, length: 1 },
          { name: 'Neighbor ID', value: neighbor, displayValue: neighbor, offset: off + 4, length: sysIdLen + 1 },
        ],
      });
      idx++;
    }
    if (tlv.remaining > 0) {
      const off = tlv.absoluteOffset;
      const rest = tlv.readRemaining();
      children.push({ name: 'Trailing', value: bytesToHex(rest), displayValue: bytesToHex(rest), offset: off, length: rest.length });
    }
    display = `${neighborIds.length} neighbor(s)`;
  } else if (tlvType === 3 && tlv.remaining >= 4 + sysIdLen) {
    // ES Neighbors (LSP, ISO 10589 §9.8): each 10-byte entry for a 6-byte
    // System ID is 4 one-octet metrics (Default/Delay/Expense/Error) + the
    // 6-byte ES System ID (no TLV-level Virtual Flag).
    const entryLen = 4 + sysIdLen;
    const ids: string[] = [];
    let idx = 1;
    while (tlv.remaining >= entryLen) {
      const off = tlv.absoluteOffset;
      const defMetric = decodeIsisMetric(tlv.readUint8());
      const delayMetric = decodeIsisMetric(tlv.readUint8());
      const expenseMetric = decodeIsisMetric(tlv.readUint8());
      const errorMetric = decodeIsisMetric(tlv.readUint8());
      const id = formatSystemId(tlv.readBytes(sysIdLen));
      ids.push(id);
      children.push({
        name: `ES Neighbor ${idx}`,
        value: id,
        displayValue: `${id} (Default Metric: ${defMetric.text}, Delay: ${delayMetric.text}, Expense: ${expenseMetric.text}, Error: ${errorMetric.text})`,
        offset: off,
        length: entryLen,
        children: [
          { name: 'Default Metric', value: defMetric.value, displayValue: defMetric.text, offset: off, length: 1 },
          { name: 'Delay Metric', value: delayMetric.value, displayValue: delayMetric.text, offset: off + 1, length: 1 },
          { name: 'Expense Metric', value: expenseMetric.value, displayValue: expenseMetric.text, offset: off + 2, length: 1 },
          { name: 'Error Metric', value: errorMetric.value, displayValue: errorMetric.text, offset: off + 3, length: 1 },
          { name: 'ES System ID', value: id, displayValue: id, offset: off + 4, length: sysIdLen },
        ],
      });
      idx++;
    }
    if (tlv.remaining > 0) {
      const off = tlv.absoluteOffset;
      const rest = tlv.readRemaining();
      children.push({ name: 'Trailing', value: bytesToHex(rest), displayValue: bytesToHex(rest), offset: off, length: rest.length });
    }
    display = ids.length > 0 ? ids.join(', ') : '(none)';
  } else if (tlvType === 4 && tlv.remaining >= sysIdLen + 1) {
    // Partition Designated Level 2 IS (ISO 10589): System ID +
    // 1-byte pseudonode number (LAN ID format).
    const off = tlv.absoluteOffset;
    const lanId = formatLanId(tlv.readBytes(sysIdLen + 1));
    children.push({ name: 'Partition Designated Level 2 IS', value: lanId, displayValue: lanId, offset: off, length: sysIdLen + 1 });
    display = lanId;
  } else if ((tlvType === 6 || tlvType === 7) && tlv.remaining >= 6) {
    // IS Neighbors (MAC hello / SNPA): 6-byte neighbor addresses.
    const macs: string[] = [];
    let idx = 1;
    while (tlv.remaining >= 6) {
      const off = tlv.absoluteOffset;
      const macHex = bytesToHex(tlv.readBytes(6));
      macs.push(macHex);
      children.push({ name: `${tlvType === 6 ? 'Neighbor MAC' : 'Neighbor SNPA'} ${idx}`, value: macHex, displayValue: macHex, offset: off, length: 6 });
      idx++;
    }
    display = macs.join(', ');
  } else if (tlvType === 8) {
    // Padding.
    display = `Padding (${tlv.remaining} bytes)`;
  } else if (tlvType === 9 && tlv.remaining >= sysIdLen + 10) {
    // LSP Entries: 16-byte entries for the normal 6-byte System ID
    // (lifetime 2, LSP ID System ID + pseudonode + fragment, sequence 4, checksum 2).
    const entryLen = sysIdLen + 10;
    let idx = 1;
    while (tlv.remaining >= entryLen) {
      const off = tlv.absoluteOffset;
      const lifetime = tlv.readUint16();
      const lspId = formatLspId(tlv.readBytes(sysIdLen + 2));
      const seq = tlv.readUint32();
      const checksum = tlv.readUint16();
      children.push({
        name: `LSP Entry ${idx}`,
        value: lspId,
        displayValue: `${lspId}, Lifetime: ${lifetime}s, Seq: ${hx(seq, 8)}, Chksum: ${hx(checksum, 4)}`,
        offset: off,
        length: entryLen,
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
  } else if ((tlvType === 22 || tlvType === 23 || tlvType === 222 || tlvType === 223) && tlv.remaining >= ((tlvType === 222 || tlvType === 223) ? 2 : sysIdLen + 5)) {
    // Extended IS Reachability (RFC 5305 §3) / IS Neighbor Attribute
    // (RFC 5311, identical format): 7B Neighbor ID + 3B Metric + 1B Sub-TLVs
    // Length + Sub-TLVs. TLV 222/223 (RFC 5120 / RFC 5311) prepend 2B MT-ID.
    if (tlvType === 222 || tlvType === 223) {
      const mtOff = tlv.absoluteOffset;
      const mtRaw = tlv.readUint16();
      const mtId = mtRaw & 0x0fff;
      children.push({ name: 'MT-ID', value: mtId, displayValue: `${mtId}`, offset: mtOff, length: 2 });
    }
    let idx = 1;
    while (tlv.remaining >= sysIdLen + 5) {
      const off = tlv.absoluteOffset;
      const neighborBytes = tlv.readBytes(sysIdLen);
      const pseudoNode = tlv.readUint8();
      const metric = (tlv.readUint8() << 16) | (tlv.readUint8() << 8) | tlv.readUint8();
      const subLen = tlv.readUint8();
      const neighbor = formatLanId(new Uint8Array([...neighborBytes, pseudoNode]));
      const actualSubLen = Math.min(subLen, tlv.remaining);
      const entryLen = (sysIdLen + 5) + actualSubLen;
      const entryChildren: ParsedField[] = [
        { name: 'Neighbor ID', value: neighbor, displayValue: `${neighbor} (Metric: ${metric}, Sub-TLVs: ${subLen}B)`, offset: off, length: sysIdLen + 5 },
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
  } else if (tlvType === 131 && tlv.remaining >= 1) {
    // Inter-Domain Routing Protocol Information (RFC 1195 Annex A.1):
    // Inter-Domain Information Type (1B), then either a local/opaque external
    // information string (type 1) or a 2-octet AS Number Tag (type 2).
    const typeOff = tlv.absoluteOffset;
    const infoType = tlv.readUint8();
    const typeNames: Record<number, string> = {
      0: 'Reserved', 1: 'Local (routing-domain specific format)', 2: 'AS Number Tag',
    };
    const typeName = typeNames[infoType] ?? `Unassigned (${infoType})`;
    children.push({ name: 'Inter-Domain Information Type', value: infoType, displayValue: `${infoType} (${typeName})`, offset: typeOff, length: 1 });
    if (infoType === 2 && tlv.remaining >= 2) {
      const asOff = tlv.absoluteOffset;
      const asNumber = tlv.readUint16();
      children.push({ name: 'Autonomous System Number', value: asNumber, displayValue: `${asNumber}`, offset: asOff, length: 2 });
      display = `AS Number Tag: ${asNumber}`;
    } else {
      const data = tlv.readRemaining();
      if (data.length > 0) {
        const dataOff = tlv.absoluteOffset - data.length;
        const dataHex = bytesToHex(data);
        children.push({ name: 'External Information', value: dataHex, displayValue: dataHex, offset: dataOff, length: data.length });
      }
      display = typeName + (data.length > 0 ? `: ${bytesToHex(data.subarray(0, Math.min(data.length, 16)))}` : '');
    }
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
  } else if (tlvType === 141 && tlv.remaining >= 9) {
    // Inter-AS Reachability Information TLV (RFC 9346 Section 3.2):
    // Router ID(4) | Default Metric(3) | Flags(1: S|D|Reserved) |
    // Sub-TLVs Length(1) | Sub-TLVs. Sub-TLVs include the adjacency/SRv6
    // End.X attributes, so they are parsed with the adjacency helper.
    const ridOff = tlv.absoluteOffset;
    const routerId = bytesToIPv4(tlv.readBytes(4));
    const metricOff = tlv.absoluteOffset;
    const metric = tlv.readUint24();
    const flagsOff = tlv.absoluteOffset;
    const flags = tlv.readUint8();
    const subLenOff = tlv.absoluteOffset;
    const subLen = tlv.readUint8();
    const sBit = (flags & 0x80) !== 0;
    const dBit = (flags & 0x40) !== 0;
    children.push(
      { name: 'Router ID', value: routerId, displayValue: routerId, offset: ridOff, length: 4 },
      { name: 'Default Metric', value: metric, displayValue: String(metric), offset: metricOff, length: 3 },
      {
        name: 'Flags (S / D)',
        value: flags,
        displayValue: `S: ${sBit ? 1 : 0}, D: ${dBit ? 1 : 0}, Reserved: ${hx(flags & 0x3f, 2)}`,
        offset: flagsOff,
        length: 1,
        children: [
          { name: 'S (Flooding Scope)', value: sBit ? 1 : 0, displayValue: sBit ? '1' : '0', offset: flagsOff, length: 1, bitOffset: 0, bitLength: 1 },
          { name: 'D (Leaked L2->L1)', value: dBit ? 1 : 0, displayValue: dBit ? '1' : '0', offset: flagsOff, length: 1, bitOffset: 1, bitLength: 1 },
        ],
      },
      { name: 'Sub-TLVs Length', value: subLen, displayValue: `${subLen} bytes`, offset: subLenOff, length: 1 },
    );
    const actualSubLen = Math.min(subLen, tlv.remaining);
    if (actualSubLen > 0) {
      const sub = tlv.createSubReader(actualSubLen);
      const subResult = parseIsisAdjSubTlvs(sub);
      children.push(...subResult.fields);
      docKeyHint = mergeDocKeyHint(docKeyHint, subResult.docKeyHint);
    }
    display = `Router ID ${routerId}, Metric ${metric}, Sub-TLVs: ${actualSubLen}B`;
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
    if ((state === 0 || state === 1) && tlv.remaining >= sysIdLen + 4) {
      const off = tlv.absoluteOffset;
      const neighborSys = formatSystemId(tlv.readBytes(sysIdLen));
      const neighborCircuitId = tlv.readUint32();
      children.push({ name: 'Neighbor System ID', value: neighborSys, displayValue: neighborSys, offset: off, length: sysIdLen });
      children.push({ name: 'Neighbor Extended Local Circuit ID', value: neighborCircuitId, displayValue: `${neighborCircuitId}`, offset: off + sysIdLen, length: 4 });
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
  const idLen = reader.fieldUint8('ID Length', {
    displayValue: (v) =>
      v === 255
        ? '0 bytes (null System ID, raw 255)'
        : `${v} (${v === 0 ? '6-byte System ID' : v + ' bytes'})`,
  });
  // ISO 10589 / Huawei cd_feature_isis_message_general: 0 => 6 bytes,
  // 1..8 => N bytes, 255 => 0 bytes (null System ID).
  const sysIdLen = idLen === 0 ? 6 : idLen === 255 ? 0 : idLen;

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
  if ((pduType === 15 || pduType === 16) && reader.remaining >= 2 * sysIdLen + 7) {
    // LAN Hello: 19 bytes for the normal 6-byte System ID (circuit type 1 +
    // source System ID + holding time 2 + PDU length 2 + priority 1 + LAN ID).
    reader.fieldUint8('Circuit Type', {
      displayValue: (v) => `${v & 0x03} (${(v & 0x03) === 1 ? 'Level 1 only' : (v & 0x03) === 2 ? 'Level 2 only' : 'Level 1 and 2'})`,
      description: 'Circuit type (masked to 2 bits)',
    });
    const srcIdOffset = reader.absoluteOffset;
    const srcIdStr = formatSystemId(reader.readBytes(sysIdLen));
    reader.customField('Source System ID', srcIdStr, srcIdStr, srcIdOffset, sysIdLen);
    const holdingTime = reader.fieldUint16('Holding Time', { displayValue: (v) => `${v}s` });
    pduLen = reader.fieldUint16('PDU Length', { displayValue: (v) => `${v} bytes` });
    reader.fieldUint8('Priority', {
      displayValue: (v) => `${v & 0x7f} (DIS priority, masked to 7 bits)`,
      description: 'Priority (masked to 7 bits)',
    });
    const lanIdOffset = reader.absoluteOffset;
    const lanIdStr = formatLanId(reader.readBytes(sysIdLen + 1));
    reader.customField('Designated IS (LAN ID)', lanIdStr, lanIdStr, lanIdOffset, sysIdLen + 1);
    summary = `IS-IS ${pduType === 15 ? 'L1' : 'L2'} LAN Hello, Src: ${srcIdStr}, DIS: ${lanIdStr}, Hold: ${holdingTime}s`;
  } else if (pduType === 17 && reader.remaining >= sysIdLen + 6) {
    // P2P Hello: exactly 12 bytes for the normal 6-byte System ID.
    reader.fieldUint8('Circuit Type', {
      displayValue: (v) => `${v & 0x03} (${(v & 0x03) === 1 ? 'Level 1 only' : (v & 0x03) === 2 ? 'Level 2 only' : 'Level 1 and 2'})`,
    });
    const srcIdOffset = reader.absoluteOffset;
    const srcIdStr = formatSystemId(reader.readBytes(sysIdLen));
    reader.customField('Source System ID', srcIdStr, srcIdStr, srcIdOffset, sysIdLen);
    reader.fieldUint16('Holding Time', { displayValue: (v) => `${v}s` });
    pduLen = reader.fieldUint16('PDU Length');
    const localCircuitId = reader.fieldUint8('Local Circuit ID');
    summary = `IS-IS P2P Hello, Src: ${srcIdStr}, Circuit: ${localCircuitId}`;
  } else if ((pduType === 18 || pduType === 20) && reader.remaining >= sysIdLen + 13) {
    // LSP: 19 bytes for the normal 6-byte System ID.
    pduLen = reader.fieldUint16('PDU Length');
    const remLife = reader.fieldUint16('Remaining Lifetime', { displayValue: (v) => `${v}s` });
    const lspIdOffset = reader.absoluteOffset;
    const lspIdStr = formatLspId(reader.readBytes(sysIdLen + 2));
    reader.customField('LSP ID', lspIdStr, lspIdStr, lspIdOffset, sysIdLen + 2);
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
  } else if ((pduType === 24 || pduType === 25) && reader.remaining >= 3 * sysIdLen + 7) {
    // CSNP: 25 bytes for the normal 6-byte System ID.
    pduLen = reader.fieldUint16('PDU Length');
    const srcIdOffset = reader.absoluteOffset;
    const srcIdStr = formatLanId(reader.readBytes(sysIdLen + 1));
    reader.customField('Source ID', srcIdStr, srcIdStr, srcIdOffset, sysIdLen + 1);
    const startOffsetLsp = reader.absoluteOffset;
    const startLspStr = formatLspId(reader.readBytes(sysIdLen + 2));
    reader.customField('Start LSP ID', startLspStr, startLspStr, startOffsetLsp, sysIdLen + 2);
    const endOffsetLsp = reader.absoluteOffset;
    const endLspStr = formatLspId(reader.readBytes(sysIdLen + 2));
    reader.customField('End LSP ID', endLspStr, endLspStr, endOffsetLsp, sysIdLen + 2);
    summary = `IS-IS ${pduType === 24 ? 'L1' : 'L2'} CSNP, Src: ${srcIdStr}`;
  } else if ((pduType === 26 || pduType === 27) && reader.remaining >= sysIdLen + 3) {
    // PSNP: 9 bytes for the normal 6-byte System ID.
    pduLen = reader.fieldUint16('PDU Length');
    const srcIdOffset = reader.absoluteOffset;
    const srcIdStr = formatLanId(reader.readBytes(sysIdLen + 1));
    reader.customField('Source ID', srcIdStr, srcIdStr, srcIdOffset, sysIdLen + 1);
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
      const result = parseTlvValue(tlv, tlvType, tlvStart, sysIdLen);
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
