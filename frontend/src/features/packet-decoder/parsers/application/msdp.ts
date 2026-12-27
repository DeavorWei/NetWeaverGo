// frontend/src/features/packet-decoder/parsers/application/msdp.ts
// MSDP (RFC 3618). Multi-TLV TCP streams are looped with a bounded
// createSubReader(msgLength - 3) per TLV so a second TLV can never spill
// into the encapsulated IPv4 multicast data of the first one.
import type { ParsedField, ParsedLayer } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, toHex } from '../../engine/utils';

const MSDP_TLV_NAMES: Record<number, string> = {
  1: 'Source-Active (SA)',
  2: 'Source-Active Request (SA-Request)',
  3: 'Source-Active Response (SA-Response)',
  4: 'KeepAlive',
  5: 'Notification',
  6: 'Traceroute In-Progress (MAFS-NAI)',
  7: 'Traceroute Reply (MAFS-NAI)',
};

interface TlvResult {
  display: string;
  children: ParsedField[];
  payload?: Uint8Array;
  payloadOffset?: number;
}

/** SA / SA-Response value: Entry Count, RP address, (S,G) entries + encapsulated IPv4. */
function parseSourceActive(val: PacketReader, isResponse: boolean): TlvResult {
  const children: ParsedField[] = [];
  const summaries: string[] = [];
  if (val.remaining < 5) {
    const rest = val.readRemaining();
    return { display: `${rest.length}B (truncated)`, children: [{ name: 'Value', value: bytesToHex(rest), displayValue: bytesToHex(rest), offset: val.absoluteOffset - rest.length, length: rest.length }] };
  }
  const ecOff = val.absoluteOffset;
  const entryCount = val.readUint8();
  children.push({ name: 'Entry Count', value: entryCount, displayValue: `${entryCount}`, offset: ecOff, length: 1 });
  const rpOff = val.absoluteOffset;
  const rpAddr = val.readIPv4();
  children.push({ name: 'RP Address (Rendezvous Point)', value: rpAddr, displayValue: rpAddr, offset: rpOff, length: 4 });

  for (let i = 0; i < entryCount && val.remaining >= 12; i++) {
    const eStart = val.absoluteOffset;
    const reserved = val.readBytes(3);
    const prefixLen = val.readUint8();
    const groupAddr = val.readIPv4();
    const srcAddr = val.readIPv4();
    const sg = `(S: ${srcAddr}, G: ${groupAddr}/${prefixLen})`;
    summaries.push(sg);
    children.push({
      name: `(S, G) Entry ${i + 1}`,
      value: sg,
      displayValue: `${sg}, Reserved: ${bytesToHex(reserved)}`,
      offset: eStart,
      length: 12,
      children: [
        { name: 'Reserved', value: bytesToHex(reserved), displayValue: bytesToHex(reserved), offset: eStart, length: 3 },
        { name: 'Prefix Length', value: prefixLen, displayValue: `${prefixLen}`, offset: eStart + 3, length: 1 },
        { name: 'Group Address (G)', value: groupAddr, displayValue: groupAddr, offset: eStart + 4, length: 4 },
        { name: 'Source Address (S)', value: srcAddr, displayValue: srcAddr, offset: eStart + 8, length: 4 },
      ],
    });
  }

  let display = `${isResponse ? 'SA-Response' : 'SA'}: RP ${rpAddr}, ${summaries.length}/${entryCount} (S,G) entr(y/ies)`;
  if (summaries.length > 0) {
    display += `: ${summaries.slice(0, 3).join(', ')}${summaries.length > 3 ? ', ...' : ''}`;
  }
  return { display, children };
}

/** SA-Request value: Reserved(3) + Group Address(4) + Mask Len(1). */
function parseSourceActiveRequest(val: PacketReader): TlvResult {
  const children: ParsedField[] = [];
  if (val.remaining < 8) {
    const rest = val.readRemaining();
    return { display: `${rest.length}B (truncated)`, children: [{ name: 'Value', value: bytesToHex(rest), displayValue: bytesToHex(rest), offset: val.absoluteOffset - rest.length, length: rest.length }] };
  }
  const rOff = val.absoluteOffset;
  const reserved = val.readBytes(3);
  children.push({ name: 'Reserved', value: bytesToHex(reserved), displayValue: bytesToHex(reserved), offset: rOff, length: 3 });
  const gOff = val.absoluteOffset;
  const groupAddr = val.readIPv4();
  children.push({ name: 'Group Address', value: groupAddr, displayValue: groupAddr, offset: gOff, length: 4 });
  const mOff = val.absoluteOffset;
  const maskLen = val.readUint8();
  children.push({ name: 'Mask Length', value: maskLen, displayValue: `/${maskLen}`, offset: mOff, length: 1 });
  return { display: `SA-Request: G ${groupAddr}/${maskLen}`, children };
}

/** KeepAlive value: reserved padding only. */
function parseKeepAlive(val: PacketReader): TlvResult {
  const rest = val.readRemaining();
  const children: ParsedField[] = rest.length > 0
    ? [{ name: 'Reserved', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: val.absoluteOffset - rest.length, length: rest.length }]
    : [];
  return { display: 'KeepAlive', children };
}

/** Notification value: O-bit + Entry Count + Error Code / Subcode + prefix list. */
function parseNotification(val: PacketReader): TlvResult {
  const children: ParsedField[] = [];
  if (val.remaining < 4) {
    const rest = val.readRemaining();
    return { display: `${rest.length}B (truncated)`, children: [{ name: 'Value', value: bytesToHex(rest), displayValue: bytesToHex(rest), offset: val.absoluteOffset - rest.length, length: rest.length }] };
  }
  const oOff = val.absoluteOffset;
  const oByte = val.readUint8();
  const oBit = (oByte & 0x80) !== 0;
  children.push({
    name: 'O-bit (Open Policy / Triggered Prefix)',
    value: oBit,
    displayValue: `${oBit ? 1 : 0} (Reserved: ${toHex(oByte & 0x7f, 2)})`,
    offset: oOff,
    length: 1,
  });
  const ecOff = val.absoluteOffset;
  const entryCount = val.readUint8();
  children.push({ name: 'Entry Count', value: entryCount, displayValue: `${entryCount}`, offset: ecOff, length: 1 });
  const ec2Off = val.absoluteOffset;
  const errorCode = val.readUint8();
  children.push({ name: 'Error Code', value: errorCode, displayValue: `${errorCode}`, offset: ec2Off, length: 1 });
  const scOff = val.absoluteOffset;
  const subcode = val.readUint8();
  children.push({ name: 'Error Subcode', value: subcode, displayValue: `${subcode}`, offset: scOff, length: 1 });
  if (oBit && val.remaining > 0) {
    const restOff = val.absoluteOffset;
    const rest = val.readRemaining();
    children.push({ name: 'Triggered Prefix List', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: restOff, length: rest.length });
  }
  return { display: `Notification: Error ${errorCode}/${subcode}${oBit ? ', O-bit=1' : ''}`, children };
}

/** Traceroute (MAFS-NAI) values are opaque; dump bounded raw data. */
function parseTraceroute(val: PacketReader, tlvType: number): TlvResult {
  const rest = val.readRemaining();
  const children: ParsedField[] = rest.length > 0
    ? [{ name: 'Traceroute Data', value: bytesToHex(rest), displayValue: `${rest.length} bytes`, offset: val.absoluteOffset - rest.length, length: rest.length }]
    : [];
  return { display: `${MSDP_TLV_NAMES[tlvType] || `TLV ${tlvType}`} (${rest.length}B)`, children };
}

function parseTlvValue(val: PacketReader, tlvType: number): TlvResult {
  switch (tlvType) {
    case 1:
      return parseSourceActive(val, false);
    case 2:
      return parseSourceActiveRequest(val);
    case 3:
      return parseSourceActive(val, true);
    case 4:
      return parseKeepAlive(val);
    case 5:
      return parseNotification(val);
    case 6:
    case 7:
      return parseTraceroute(val, tlvType);
    default: {
      const rest = val.readRemaining();
      return {
        display: `Unknown TLV ${toHex(tlvType, 2)} (${rest.length}B)`,
        children: [{ name: 'Value', value: bytesToHex(rest), displayValue: bytesToHex(rest), offset: val.absoluteOffset - rest.length, length: rest.length }],
      };
    }
  }
}

/**
 * MSDP parser (TCP 639). Every TLV value is parsed inside a bounded
 * createSubReader(msgLength - 3) child; encapsulated IPv4 data is sliced
 * from the SA TLV value only, so it never swallows the next TLV.
 */
export function parseMSDP(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 3) return null;
  const startOffset = reader.absoluteOffset;
  const fields = reader.fields;
  let firstTypeName = 'MSDP';
  let payload: Uint8Array | null = null;
  let payloadOffset: number | undefined;

  while (reader.remaining >= 3) {
    const tlvStart = reader.absoluteOffset;
    const tlvType = reader.readUint8();
    const msgLength = reader.readUint16();
    if (msgLength < 3 || msgLength - 3 > reader.remaining) break; // malformed TLV
    const val = reader.createSubReader(msgLength - 3);
    const result = parseTlvValue(val, tlvType);

    if (fields.length === 0) {
      firstTypeName = MSDP_TLV_NAMES[tlvType] || `TLV ${tlvType}`;
    }
    // Encapsulated IPv4 multicast data (SA TLV only).
    if (tlvType === 1 && val.remaining > 0) {
      payloadOffset = val.absoluteOffset;
      payload = val.readRemaining();
      result.children.push({
        name: 'Encapsulated IPv4 Packet',
        value: payload.length,
        displayValue: `${payload.length} bytes multicast data`,
        offset: payloadOffset,
        length: payload.length,
      });
    }

    reader.customField(`MSDP TLV: ${MSDP_TLV_NAMES[tlvType] || toHex(tlvType, 2)}`, tlvType, result.display, tlvStart, msgLength, {
      description: `MSDP TLV (Type: ${tlvType}, Length: ${msgLength})`,
      children: result.children,
    });
  }

  const headerLength = payload && payloadOffset !== undefined ? payloadOffset - startOffset : reader.absoluteOffset - startOffset;
  const length = payload ? headerLength + payload.length : headerLength;
  const docKey =
    firstTypeName === 'Source-Active (SA)' ? 'cd_feature_msdp_message_source-active'
      : firstTypeName === 'Source-Active Request (SA-Request)' ? 'cd_feature_msdp_message_source-active_request'
        : firstTypeName === 'Source-Active Response (SA-Response)' ? 'cd_feature_msdp_message_source-active_response'
          : firstTypeName === 'KeepAlive' ? 'cd_feature_msdp_message_keepalive'
            : 'cd_feature_msdp_message';

  return {
    id: `msdp_${startOffset}`,
    protocol: 'MSDP',
    layerCategory: 'Routing',
    summary: `Multicast Source Discovery Protocol: ${firstTypeName}${payload ? ', encapsulated IPv4 payload' : ''}`,
    headerLength,
    offset: startOffset,
    length,
    fields: reader.fields,
    payload,
    payloadOffset,
    nextProtocol: payload ? 'ipv4' : null,
    docKey,
    color: '#ec4899',
  };
}

// Registration.
registry.register('msdp', parseMSDP, ['multicast source discovery protocol']);
registry.registerTcpPort(639, 'msdp');