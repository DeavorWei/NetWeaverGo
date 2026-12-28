// frontend/src/features/packet-decoder/parsers/link/pppoe.ts
// PPPoE (PPP over Ethernet, RFC 2516): Discovery stage tags and Session stage.
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToString, toHex } from '../../engine/utils';

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

export const PPPOE_CODES: Record<number, string> = {
  0x00: 'Session Data',
  0x09: 'PADI (Active Discovery Initiation)',
  0x07: 'PADO (Active Discovery Offer)',
  0x19: 'PADR (Active Discovery Request)',
  0x65: 'PADS (Active Discovery Session-confirmation)',
  0xa7: 'PADT (Active Discovery Terminate)',
};

export const PPPOE_TAG_NAMES: Record<number, string> = {
  0x0000: 'End-Of-List',
  0x0101: 'Service-Name',
  0x0102: 'AC-Name',
  0x0103: 'Host-Uniq',
  0x0104: 'AC-Cookie',
  0x0105: 'Vendor-Specific',
  0x0110: 'Relay-Session-Id',
  0x0120: 'PPP-Max-Payload (RFC 4638)',
  0x0201: 'Service-Name-Error',
  0x0202: 'AC-System-Error',
  0x0203: 'Generic-Error',
};

/** Build one PPPoE tag field (value decode per tag type). */
function buildTagField(tagType: number, tagLen: number, valBytes: Uint8Array, tagStart: number, valOffset: number): ParsedField {
  const tagName = PPPOE_TAG_NAMES[tagType] || `Unknown Tag (${hx(tagType, 4)})`;
  let valDisplay = bytesToHex(valBytes);
  const children: ParsedField[] = [
    { name: 'Tag Type', value: tagType, displayValue: `${hx(tagType, 4)} (${tagName})`, offset: tagStart, length: 2 },
    { name: 'Tag Length', value: tagLen, displayValue: `${tagLen} bytes`, offset: tagStart + 2, length: 2 },
  ];

  if (tagType === 0x0101 || tagType === 0x0102 || tagType === 0x0201 || tagType === 0x0202 || tagType === 0x0203) {
    valDisplay = tagLen === 0 ? '(Empty / Any Service)' : `"${bytesToString(valBytes)}"`;
  } else if (tagType === 0x0120 && valBytes.length >= 2) {
    valDisplay = `${((valBytes[0] ?? 0) << 8) | (valBytes[1] ?? 0)} bytes`;
  } else if (tagType === 0x0105 && valBytes.length >= 4) {
    // Vendor-Specific: 4-byte Vendor ID + vendor data.
    const vendorId = (((valBytes[0] ?? 0) << 24) | ((valBytes[1] ?? 0) << 16) | ((valBytes[2] ?? 0) << 8) | (valBytes[3] ?? 0)) >>> 0;
    const vendorData = valBytes.subarray(4);
    valDisplay = `Vendor ID: ${hx(vendorId, 8)}, ${vendorData.length} bytes data`;
    children.push({
      name: 'Vendor ID',
      value: vendorId,
      displayValue: `${hx(vendorId, 8)} (OUI-derived)`,
      description: 'Vendor ID follows the IEEE 802.1 OUI assignment (e.g. 0x00000C Cisco, 0x0000DE Huawei family)',
      offset: valOffset,
      length: 4,
    });
    if (vendorData.length > 0) {
      children.push({
        name: 'Vendor Data',
        value: vendorData,
        displayValue: bytesToHex(vendorData),
        offset: valOffset + 4,
        length: vendorData.length,
      });
    }
  }

  children.push({
    name: 'Tag Value',
    value: valBytes,
    displayValue: valDisplay,
    offset: valOffset,
    length: tagLen,
  });

  return {
    name: `Tag: ${tagName}`,
    value: tagType,
    displayValue: valDisplay,
    description: `PPPoE Tag Type: ${hx(tagType, 4)}, Length: ${tagLen}`,
    offset: tagStart,
    length: 4 + tagLen,
    children,
  };
}

/** Parse discovery-stage tags inside a bounded sub reader. */
function parsePPPoETags(body: PacketReader): ParsedField[] {
  const fields: ParsedField[] = [];
  while (body.remaining >= 4) {
    const tagStart = body.absoluteOffset;
    const tagType = body.readUint16();
    const tagLen = body.readUint16();
    if (tagLen > body.remaining) {
      break; // malformed tag
    }
    const valOffset = body.absoluteOffset;
    const valBytes = body.readBytes(tagLen);
    fields.push(buildTagField(tagType, tagLen, valBytes, tagStart, valOffset));
    if (tagType === 0x0000) break; // End-Of-List
  }
  return fields;
}

/**
 * PPPoE parser. Discovery frames carry TLV tags, session frames carry PPP.
 */
export function parsePPPoE(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 6) {
    return null;
  }

  // Validate Version / Type nibbles before emitting any field.
  const verTypeByte = reader.peekUint8(0);
  const version = (verTypeByte >> 4) & 0x0f;
  const type = verTypeByte & 0x0f;
  if (version !== 1 || type !== 1) {
    return null; // not a PPPoE frame (ver must be 1, type must be 1)
  }

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;

  // 1. Version (4 bits) & Type (4 bits).
  const verTypeOffset = reader.absoluteOffset;
  reader.readUint8();
  reader.customField('Version & Type', verTypeByte, `Version: ${version}, Type: ${type}`, verTypeOffset, 1, {
    description: 'PPPoE version (4 bits) and type (4 bits), both fixed at 1',
    children: [
      { name: 'Version', value: version, displayValue: `${version}`, description: 'PPPoE version (must be 1)', offset: verTypeOffset, length: 1, bitOffset: 0, bitLength: 4 },
      { name: 'Type', value: type, displayValue: `${type}`, description: 'PPPoE type (must be 1)', offset: verTypeOffset, length: 1, bitOffset: 4, bitLength: 4 },
    ],
  });

  // 2. Code (8 bits).
  const codeOffset = reader.absoluteOffset;
  const code = reader.readUint8();
  const codeName = PPPOE_CODES[code] || `Unknown Code (${hx(code, 2)})`;
  reader.customField('Code', code, `${codeName} (${hx(code, 2)})`, codeOffset, 1, {
    description: 'PPPoE packet code (0x00 = Session, 0x09 = PADI, 0x07 = PADO, 0x19 = PADR, 0x65 = PADS, 0xA7 = PADT)',
  });

  // 3. Session ID (16 bits).
  const sessionIdOffset = reader.absoluteOffset;
  const sessionId = reader.readUint16();
  reader.customField('Session ID', sessionId, `${hx(sessionId, 4)} (${sessionId})`, sessionIdOffset, 2, {
    description: 'PPPoE session identifier (0x0000 during discovery)',
  });

  // 4. Payload Length (16 bits).
  const payloadLenOffset = reader.absoluteOffset;
  const payloadLength = reader.readUint16();
  reader.customField('Payload Length', payloadLength, `${payloadLength} bytes`, payloadLenOffset, 2, {
    description: 'PPPoE payload length (excludes the 6-byte PPPoE header)',
  });

  const headerLength = reader.cursor - initialCursor; // 6
  const isDiscovery = code !== 0x00;
  let nextProtocol: string | null = null;
  let payload: Uint8Array | null;
  let payloadOffset: number | undefined;

  if (isDiscovery) {
    // Discovery frame: bounded tag list.
    const tagsLen = Math.min(payloadLength, reader.remaining);
    const baseCursor = reader.cursor;
    const body = reader.createSubReader(tagsLen);
    for (const f of parsePPPoETags(body)) {
      reader.addField(f);
    }
    // The tag walk stops on End-Of-List or a malformed tag length. Keep any
    // unparsed declared payload visible instead of silently dropping it.
    if (body.remaining > 0) {
      const restOffset = body.absoluteOffset;
      const rest = body.readRemaining();
      body.customField(
        'Unparsed Tag Data',
        rest,
        `${rest.length} bytes (malformed or trailing discovery tag payload)`,
        restOffset,
        rest.length,
        { isError: true, tags: ['Malformed'] },
      );
      reader.addField(body.fields[body.fields.length - 1]!);
    }
    // Tags are the entire Discovery payload: never expose them again as an
    // upper-layer payload and keep the layer bounded by Payload Length.
    const consumedPayload = reader.cursor - baseCursor;
    alignParent(reader, baseCursor, tagsLen);
    payload = null;
    payloadOffset = reader.absoluteOffset;
    const discoveredLength = headerLength + Math.max(0, Math.min(consumedPayload, tagsLen));
    context.metadata['l2Protocol'] = 'pppoe';
    context.metadata['pppoeSessionId'] = sessionId;
    return {
      id: `layer_pppoe_${startOffset}`,
      protocol: 'PPPoE Discovery',
      layerCategory: 'Link',
      summary: `PPPoE Discovery, ${codeName}, Session ID: ${hx(sessionId, 4)}`,
      headerLength,
      offset: startOffset,
      length: discoveredLength,
      fields: reader.fields,
      payload,
      payloadOffset,
      nextProtocol: nextProtocol,
      docKey: 'cd_feature_pppoe_message_format',
      color: '#a855f7',
    };
  } else {
    // Session frame: PPP payload, sliced to the declared length (never double-counted).
    const actualPayloadLen = Math.min(payloadLength, reader.remaining);
    payloadOffset = reader.absoluteOffset;
    payload = reader.readBytes(actualPayloadLen);
    nextProtocol = 'ppp';
  }

  context.metadata['l2Protocol'] = 'pppoe';
  context.metadata['pppoeSessionId'] = sessionId;

  const summary = isDiscovery
    ? `PPPoE Discovery, ${codeName}, Session ID: ${hx(sessionId, 4)}`
    : `PPPoE Session, Session ID: ${hx(sessionId, 4)}, Length: ${payloadLength}`;

  return {
    id: `layer_pppoe_${startOffset}`,
    protocol: isDiscovery ? 'PPPoE Discovery' : 'PPPoE Session',
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength + (payload === null ? 0 : payload.length),
    fields: reader.fields,
    payload,
    payloadOffset,
    nextProtocol,
    docKey: 'cd_feature_pppoe_message_format',
    color: '#a855f7',
  };
}

/** Align the parent reader past a bounded sub reader region. */
function alignParent(parent: PacketReader, baseCursor: number, len: number): void {
  const consumed = parent.cursor - baseCursor;
  if (consumed === 0) {
    parent.skip(len);
  } else if (consumed !== len) {
    parent.seek(baseCursor + len);
  }
}

// Registration.
registry.register('pppoe', parsePPPoE, ['pppoe-session', 'pppoe-discovery']);
registry.registerEtherType(0x8863, 'pppoe');
registry.registerEtherType(0x8864, 'pppoe');
