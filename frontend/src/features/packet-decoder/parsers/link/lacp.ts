// frontend/src/features/packet-decoder/parsers/link/lacp.ts
// Slow Protocols (EtherType 0x8809): LACP / Marker (IEEE 802.3ad / 802.1AX),
// with EFM OAM delegation.
import type { ParsedField, ParsedLayer, ParseContext } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToMac, toHex } from '../../engine/utils';

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

export const SLOW_PROTO_SUBTYPES: Record<number, string> = {
  0x01: 'LACP (Link Aggregation Control Protocol)',
  0x02: 'Marker Protocol',
  0x03: 'EFM OAM (802.3ah)',
  0x0a: 'OSSP (Organization Specific Slow Protocol)',
};

/** Parse a 1-byte LACP state field. */
function parseLacpState(reader: PacketReader, fieldName: string): ParsedField {
  const offset = reader.absoluteOffset;
  const state = reader.readUint8();
  const activity = state & 0x01;
  const timeout = (state >> 1) & 0x01;
  const agg = (state >> 2) & 0x01;
  const sync = (state >> 3) & 0x01;
  const col = (state >> 4) & 0x01;
  const dist = (state >> 5) & 0x01;
  const def = (state >> 6) & 0x01;
  const exp = (state >> 7) & 0x01;

  const flags: string[] = [];
  flags.push(activity ? 'Active' : 'Passive');
  flags.push(timeout ? 'ShortTimeout' : 'LongTimeout');
  flags.push(agg ? 'Aggregatable' : 'Individual');
  if (sync) flags.push('InSync');
  if (col) flags.push('Collecting');
  if (dist) flags.push('Distributing');
  if (def) flags.push('Defaulted');
  if (exp) flags.push('Expired');

  return {
    name: fieldName,
    value: state,
    displayValue: `${hx(state, 2)} (${flags.join(', ')})`,
    description: 'LACP port state flags (8 bits)',
    offset,
    length: 1,
    children: [
      { name: 'LACP Activity', value: activity, displayValue: activity ? '1 (Active)' : '0 (Passive)', offset, length: 1, bitOffset: 7, bitLength: 1 },
      { name: 'LACP Timeout', value: timeout, displayValue: timeout ? '1 (Short Timeout)' : '0 (Long Timeout)', offset, length: 1, bitOffset: 6, bitLength: 1 },
      { name: 'Aggregation', value: agg, displayValue: agg ? '1 (Aggregatable)' : '0 (Individual)', offset, length: 1, bitOffset: 5, bitLength: 1 },
      { name: 'Synchronization', value: sync, displayValue: sync ? '1 (In Sync)' : '0 (Out of Sync)', offset, length: 1, bitOffset: 4, bitLength: 1 },
      { name: 'Collecting', value: col, displayValue: col ? '1 (Enabled)' : '0 (Disabled)', offset, length: 1, bitOffset: 3, bitLength: 1 },
      { name: 'Distributing', value: dist, displayValue: dist ? '1 (Enabled)' : '0 (Disabled)', offset, length: 1, bitOffset: 2, bitLength: 1 },
      { name: 'Defaulted', value: def, displayValue: def ? '1 (Defaulted)' : '0 (Operational)', offset, length: 1, bitOffset: 1, bitLength: 1 },
      { name: 'Expired', value: exp, displayValue: exp ? '1 (Expired)' : '0 (Not Expired)', offset, length: 1, bitOffset: 0, bitLength: 1 },
    ],
  };
}

/** Parse an Actor/Partner Information TLV inside a bounded sub reader (Type/Length included). */
function parseLacpEntityTLV(
  body: PacketReader,
  entityName: 'Actor' | 'Partner',
  baseOffset: number,
  declaredLen: number,
  truncated: boolean,
): ParsedField {
  const tlvTypeOffset = body.absoluteOffset;
  const tlvType = body.readUint8();
  const tlvLenOffset = body.absoluteOffset;
  const tlvLength = body.readUint8();
  const children: ParsedField[] = [
    { name: 'TLV Type', value: tlvType, displayValue: `${tlvType} (${entityName} Information)`, offset: tlvTypeOffset, length: 1 },
    {
      name: 'TLV Length',
      value: tlvLength,
      displayValue: `${tlvLength} bytes (expected 20)`,
      offset: tlvLenOffset,
      length: 1,
      isError: tlvLength !== 20 ? true : undefined,
      tags: tlvLength !== 20 ? ['Malformed Length'] : undefined,
    },
  ];

  let sysPri = 0;
  let sysMac = '';
  let key = 0;
  let port = 0;
  if (body.remaining >= 2) {
    const off = body.absoluteOffset;
    sysPri = body.readUint16();
    children.push({ name: `${entityName} System Priority`, value: sysPri, displayValue: `${sysPri}`, offset: off, length: 2 });
  }
  if (body.remaining >= 6) {
    const off = body.absoluteOffset;
    const macBytes = body.readBytes(6);
    sysMac = bytesToMac(macBytes);
    children.push({ name: `${entityName} System MAC`, value: sysMac, displayValue: sysMac, offset: off, length: 6 });
  }
  if (body.remaining >= 2) {
    const off = body.absoluteOffset;
    key = body.readUint16();
    children.push({ name: `${entityName} Key`, value: key, displayValue: `${key} (${hx(key, 4)})`, offset: off, length: 2 });
  }
  if (body.remaining >= 2) {
    const off = body.absoluteOffset;
    const portPri = body.readUint16();
    children.push({ name: `${entityName} Port Priority`, value: portPri, displayValue: `${portPri}`, offset: off, length: 2 });
  }
  if (body.remaining >= 2) {
    const off = body.absoluteOffset;
    port = body.readUint16();
    children.push({ name: `${entityName} Port Number`, value: port, displayValue: `${port} (${hx(port, 4)})`, offset: off, length: 2 });
  }
  if (body.remaining >= 1) {
    children.push(parseLacpState(body, `${entityName} State`));
  }
  if (body.remaining > 0) {
    const off = body.absoluteOffset;
    const reserved = body.readRemaining();
    children.push({ name: 'Reserved', value: bytesToHex(reserved), displayValue: bytesToHex(reserved), offset: off, length: reserved.length });
  }

  const actualConsumed = body.cursor;
  const isLengthError = declaredLen !== 20 || tlvLength !== 20;
  const tags = [
    ...(isLengthError ? ['Malformed Length'] : []),
    ...(truncated ? ['Truncated'] : []),
  ];
  const display = `${sysPri}/${sysMac}, Key: ${key}, Port: ${port}` +
    (isLengthError || truncated ? ` [TLV Length ${declaredLen}, expected 20, consumed ${actualConsumed}B]` : '');
  return {
    name: `${entityName} Information TLV`,
    value: entityName === 'Actor' ? 1 : 2,
    displayValue: display,
    description: `${entityName} link aggregation configuration and state`,
    offset: baseOffset,
    length: actualConsumed,
    isError: isLengthError || truncated ? true : undefined,
    tags: tags.length > 0 ? tags : undefined,
    children,
  };
}

/** Parse one Marker TLV inside a bounded sub reader (Type/Length already consumed). */
function parseMarkerTLV(body: PacketReader, baseOffset: number, declaredLen: number, truncated: boolean): ParsedField {
  const valueStart = body.absoluteOffset;
  const take = (n: number): Uint8Array => {
    const count = Math.min(n, body.remaining);
    return count > 0 ? body.readBytes(count) : new Uint8Array(0);
  };
  const portBytes = take(2);
  const reqPort = portBytes.length === 2 ? (((portBytes[0] ?? 0) << 8) | (portBytes[1] ?? 0)) : 0;
  const sysBytes = take(6);
  const reqSys = sysBytes.length === 6 ? bytesToMac(sysBytes) : bytesToHex(sysBytes);
  const transBytes = take(4);
  const reqTransId = transBytes.length === 4
    ? ((((transBytes[0] ?? 0) << 24) | ((transBytes[1] ?? 0) << 16) | ((transBytes[2] ?? 0) << 8) | (transBytes[3] ?? 0)) >>> 0)
    : 0;
  const padOffset = body.absoluteOffset;
  const pad = body.readRemaining();
  const actualLen = body.absoluteOffset - baseOffset;
  const actualValueLen = body.absoluteOffset - valueStart;
  const partialValue = actualValueLen < Math.max(0, declaredLen - 2);
  const isLengthError = declaredLen !== 16;
  const isTruncated = truncated || partialValue;
  const tags = [
    ...(isLengthError ? ['Malformed Length'] : []),
    ...(isTruncated ? ['Truncated'] : []),
  ];
  const children: ParsedField[] = [];
  if (portBytes.length > 0) {
    children.push({
      name: 'Requester Port',
      value: reqPort,
      displayValue: portBytes.length === 2 ? String(reqPort) : `${bytesToHex(portBytes)} (truncated)`,
      offset: baseOffset + 2,
      length: portBytes.length,
    });
  }
  if (sysBytes.length > 0) {
    children.push({
      name: 'Requester System',
      value: reqSys,
      displayValue: sysBytes.length === 6 ? reqSys : `${bytesToHex(sysBytes)} (truncated)`,
      offset: baseOffset + 4,
      length: sysBytes.length,
    });
  }
  if (transBytes.length > 0) {
    children.push({
      name: 'Requester Transaction ID',
      value: reqTransId,
      displayValue: transBytes.length === 4 ? `${reqTransId} (${hx(reqTransId, 8)})` : `${bytesToHex(transBytes)} (truncated)`,
      offset: baseOffset + 10,
      length: transBytes.length,
    });
  }
  if (pad.length > 0) {
    children.push({ name: 'Pad', value: bytesToHex(pad), displayValue: bytesToHex(pad), offset: padOffset, length: pad.length });
  }
  const displayPort = portBytes.length === 2 ? String(reqPort) : bytesToHex(portBytes);
  const displayTrans = transBytes.length === 4 ? String(reqTransId) : bytesToHex(transBytes);
  return {
    name: 'Marker TLV',
    value: reqTransId,
    displayValue:
      `Req Port: ${displayPort}, Sys: ${sysBytes.length === 6 ? reqSys : bytesToHex(sysBytes)}, TransID: ${displayTrans}` +
      (isLengthError || isTruncated ? ` [TLV Length ${declaredLen}, expected 16, present ${actualLen}B]` : ''),
    description: 'Marker protocol request/response information',
    offset: baseOffset,
    length: actualLen,
    isError: isLengthError || isTruncated ? true : undefined,
    tags: tags.length > 0 ? tags : undefined,
    children,
  };
}

/** Align the parent reader past one TLV. */
function alignTlv(parent: PacketReader, baseCursor: number, len: number): void {
  const consumed = parent.cursor - baseCursor;
  if (consumed === 0) {
    parent.skip(len);
  } else if (consumed !== len) {
    parent.seek(baseCursor + len);
  }
}

/**
 * Slow Protocols parser: LACP, Marker, with EFM OAM (subtype 0x03) delegation.
 */
export function parseLACP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 2) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;

  // 1. Slow Protocols Subtype (peeked: never duplicated in the delegated parser).
  const subtype = reader.peekUint8(0);
  if (subtype === 0x03) {
    // EFM OAM: delegate on a fork so the subtype field is emitted exactly once.
    const fork = reader.fork();
    const delegated = registry.parseLayer('oam', fork, context);
    if (delegated) {
      reader.adopt(fork);
      return delegated;
    }
    // Fallback when OAM parser is not yet registered: keep subtype + preserve payload bytes.
    reader.fieldUint8('Slow Protocols Subtype', {
      displayValue: (v) => `${hx(v, 2)} (${SLOW_PROTO_SUBTYPES[v] || 'EFM OAM'})`,
    });
    const payloadOffset = reader.absoluteOffset;
    const payload = reader.readRemaining();
    return {
      id: `layer_lacp_efm_${startOffset}`,
      protocol: 'Slow Protocols (EFM OAM)',
      layerCategory: 'Link',
      summary: 'Slow Protocols, Subtype: EFM OAM (802.3ah)',
      headerLength: 1,
      offset: startOffset,
      length: 1 + payload.length,
      fields: reader.fields,
      payload: payload.length > 0 ? payload : null,
      payloadOffset: payload.length > 0 ? payloadOffset : undefined,
      nextProtocol: 'oam',
      docKey: 'cd_feature_lacp_message_format',
      color: '#0284c7',
    };
  }

  // Consume the subtype field now (LACP / Marker paths).
  reader.fieldUint8('Slow Protocols Subtype', {
    displayValue: (v) => `${hx(v, 2)} (${SLOW_PROTO_SUBTYPES[v] || 'Unknown Subtype'})`,
  });

  if (subtype === 0x01) {
    // 2. LACP.
    reader.fieldUint8('LACP Version', {
      displayValue: (v) => `${v} (IEEE 802.3ad / 802.1AX)`,
    });

    let actorPort: string | null = null;
    let partnerPort: string | null = null;

    // TLV loop: each TLV is bounded by a sub reader; unknown TLVs are skipped
    // safely instead of aborting the loop.
    while (reader.remaining >= 2) {
      const tlvType = reader.peekUint8(0);
      const tlvLen = reader.peekUint8(1);
      if (tlvType === 0) {
        // IEEE 802.1AX Terminator TLV (Type 0, Length 0) followed by remaining padding.
        const tlvOffset = reader.absoluteOffset;
        reader.readUint8();
        reader.readUint8();
        const pad = reader.readRemaining();
        reader.customField('Terminator TLV', 0, `Terminator & Padding (${pad.length} bytes)`, tlvOffset, 2 + pad.length, {
          description: 'LACP terminator followed by frame padding',
        });
        break;
      }
      if (tlvLen < 2) {
        const badOffset = reader.absoluteOffset;
        reader.skip(2);
        reader.customField(`Malformed LACP TLV (Type ${tlvType})`, tlvType, `Invalid TLV length ${tlvLen} (minimum 2)`, badOffset, 2, {
          isError: true,
          tags: ['Malformed Length'],
        });
        break;
      }
      const available = reader.remaining;
      const truncated = tlvLen > available;
      // Consume only the bytes actually present so a truncated frame never
      // fabricates data or loops forever.
      const actualTlvLen = Math.min(tlvLen, available);
      const baseCursor = reader.cursor;
      const tlvOffset = reader.absoluteOffset;
      const body = reader.createSubReader(actualTlvLen);

      if (tlvType === 1 || tlvType === 2) {
        const field = parseLacpEntityTLV(body, tlvType === 1 ? 'Actor' : 'Partner', tlvOffset, tlvLen, truncated);
        reader.addField(field);
        const portField = field.children?.find((c) => c.name === `${tlvType === 1 ? 'Actor' : 'Partner'} Port Number`);
        if (tlvType === 1) actorPort = String(portField?.value ?? '');
        else partnerPort = String(portField?.value ?? '');
      } else if (tlvType === 3) {
        const tlvTypeRead = body.readUint8(); // TLV type
        const tlvLenRead = body.readUint8(); // TLV length
        const delayOffset = body.absoluteOffset;
        const maxDelay = body.remaining >= 2 ? body.readUint16() : 0;
        const resOffset = body.absoluteOffset;
        const res = body.readRemaining();
        const actualConsumed = body.cursor;
        const isLengthError = tlvLen !== 16 || tlvLenRead !== 16;
        const tags = [
          ...(isLengthError ? ['Malformed Length'] : []),
          ...(truncated ? ['Truncated'] : []),
        ];
        reader.customField('Collector Information TLV', maxDelay, `Max Delay: ${maxDelay * 10} µs` + (isLengthError || truncated ? ` [TLV Length ${tlvLen}, expected 16, consumed ${actualConsumed}B]` : ''), tlvOffset, actualConsumed, {
          children: [
            { name: 'TLV Type', value: tlvTypeRead, displayValue: `${tlvTypeRead} (Collector Information)`, offset: tlvOffset, length: 1 },
            { name: 'TLV Length', value: tlvLenRead, displayValue: `${tlvLenRead} bytes (expected 16)`, offset: tlvOffset + 1, length: 1, isError: tlvLenRead !== 16 ? true : undefined },
            { name: 'Collector Max Delay', value: maxDelay, displayValue: `${maxDelay * 10} µs (${maxDelay})`, offset: delayOffset, length: body.cursor >= 4 ? 2 : 0 },
            { name: 'Reserved', value: bytesToHex(res), displayValue: bytesToHex(res), offset: resOffset, length: res.length },
          ],
          isError: isLengthError || truncated ? true : undefined,
          tags: tags.length > 0 ? tags : undefined,
        });
      } else {
        // Unknown / newer 802.1AX TLV: skip safely with a hex dump field.
        const tlvTypeRead = body.readUint8();
        const tlvLenRead = body.readUint8();
        const unknown = body.readRemaining();
        const actualConsumed = body.cursor;
        reader.customField(`Unknown LACP TLV (Type ${tlvType})`, tlvType, `${tlvLen} bytes` + (truncated ? ` (truncated, ${actualConsumed}B present)` : ''), tlvOffset, actualConsumed, {
          description: 'Unknown or newer (802.1AX-2014) LACP TLV, skipped',
          isError: truncated ? true : undefined,
          tags: truncated ? ['Truncated'] : undefined,
          children: [
            { name: 'TLV Type', value: tlvTypeRead, displayValue: `${tlvTypeRead} (Unknown)`, offset: tlvOffset, length: 1 },
            { name: 'TLV Length', value: tlvLenRead, displayValue: `${tlvLenRead} bytes`, offset: tlvOffset + 1, length: 1 },
            { name: 'Data', value: bytesToHex(unknown), displayValue: bytesToHex(unknown), offset: tlvOffset + 2, length: unknown.length },
          ],
        });
      }

      alignTlv(reader, baseCursor, actualTlvLen);
    }

    const headerLength = reader.cursor - initialCursor;
    return {
      id: `layer_lacp_${startOffset}`,
      protocol: 'LACP',
      layerCategory: 'Link',
      summary: `LACP, Actor Port: ${actorPort || '?'}, Partner Port: ${partnerPort || '?'}`,
      headerLength,
      offset: startOffset,
      length: headerLength,
      fields: reader.fields,
      payload: null,
      nextProtocol: null,
      docKey: 'cd_feature_lacp_message_format',
      color: '#0284c7',
    };
  }

  if (subtype === 0x02) {
    // 3. Marker Protocol.
    reader.fieldUint8('Marker Version');

    let markerTlvCount = 0;
    while (reader.remaining >= 2) {
      const tlvType = reader.peekUint8(0);
      const tlvLen = reader.peekUint8(1);
      if (tlvType === 0) {
        const tStart = reader.absoluteOffset;
        reader.readUint8();
        reader.readUint8();
        const padLen = reader.remaining;
        if (padLen > 0) {
          reader.readBytes(padLen);
        }
        reader.customField('Marker Terminator', 0, `Terminator & Padding (${padLen} bytes)`, tStart, 2 + padLen);
        break;
      }
      if (tlvLen < 2) {
        const badOffset = reader.absoluteOffset;
        reader.skip(2);
        reader.customField(`Malformed Marker TLV (Type ${tlvType})`, tlvType, `Invalid TLV length ${tlvLen} (minimum 2)`, badOffset, 2, {
          isError: true,
          tags: ['Malformed Length'],
        });
        break;
      }
      if (tlvLen > reader.remaining) {
        const truncOffset = reader.absoluteOffset;
        const rest = reader.readRemaining();
        reader.customField(
          `Truncated Marker TLV (Type ${tlvType})`,
          tlvType,
          `TLV length ${tlvLen} exceeds remaining ${rest.length} bytes (${rest.length}B present)`,
          truncOffset,
          rest.length,
          {
            description: 'Marker TLV truncated at the end of the frame',
            isError: true,
            tags: ['Truncated'],
          },
        );
        break;
      }
      const baseCursor = reader.cursor;
      const tlvOffset = reader.absoluteOffset;
      const body = reader.createSubReader(tlvLen);
      const markerTlvType = body.readUint8(); // TLV type
      const markerLenRead = body.readUint8(); // TLV length
      const markerField = parseMarkerTLV(body, tlvOffset, markerLenRead, false);
      markerField.name = markerTlvType === 1 ? 'Marker Information TLV' : 'Marker Response TLV';
      reader.addField(markerField);
      markerTlvCount++;
      alignTlv(reader, baseCursor, tlvLen);
    }

    const headerLength = reader.cursor - initialCursor;
    return {
      id: `layer_marker_${startOffset}`,
      protocol: 'Marker Protocol',
      layerCategory: 'Link',
      summary: `Marker Protocol (IEEE 802.3ad), ${markerTlvCount} TLV(s)`,
      headerLength,
      offset: startOffset,
      length: headerLength,
      fields: reader.fields,
      payload: null,
      nextProtocol: null,
      docKey: 'cd_feature_lacp_message_format',
      color: '#0284c7',
    };
  }

  return null;
}

// Registration.
registry.register('lacp', parseLACP, ['slow-protocols', 'marker']);
registry.registerEtherType(0x8809, 'lacp');
