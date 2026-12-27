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

/** Parse an Actor/Partner Information TLV inside a bounded sub reader (body after Type/Length). */
function parseLacpEntityTLV(body: PacketReader, entityName: 'Actor' | 'Partner', baseOffset: number): ParsedField {
  const sysPri = body.readUint16();
  const sysMac = bytesToMac(body.readBytes(6));
  const key = body.readUint16();
  const portPri = body.readUint16();
  const port = body.readUint16();
  const stateField = parseLacpState(body, `${entityName} State`);
  const reserved = body.readRemaining();

  const display = `${sysPri}/${sysMac}, Key: ${key}, Port: ${port}`;
  return {
    name: `${entityName} Information TLV`,
    value: entityName === 'Actor' ? 1 : 2,
    displayValue: display,
    description: `${entityName} link aggregation configuration and state`,
    offset: baseOffset,
    length: 20,
    children: [
      { name: `${entityName} System Priority`, value: sysPri, displayValue: `${sysPri}`, offset: baseOffset + 2, length: 2 },
      { name: `${entityName} System MAC`, value: sysMac, displayValue: sysMac, offset: baseOffset + 4, length: 6 },
      { name: `${entityName} Key`, value: key, displayValue: `${key} (${hx(key, 4)})`, offset: baseOffset + 10, length: 2 },
      { name: `${entityName} Port Priority`, value: portPri, displayValue: `${portPri}`, offset: baseOffset + 12, length: 2 },
      { name: `${entityName} Port Number`, value: port, displayValue: `${port} (${hx(port, 4)})`, offset: baseOffset + 14, length: 2 },
      stateField,
      { name: 'Reserved', value: bytesToHex(reserved), displayValue: bytesToHex(reserved), offset: baseOffset + 17, length: 3 },
    ],
  };
}

/** Parse one Marker TLV inside a bounded sub reader (body after Type/Length). */
function parseMarkerTLV(body: PacketReader, baseOffset: number): ParsedField {
  const reqPort = body.readUint16();
  const reqSys = bytesToMac(body.readBytes(6));
  const reqTransId = body.readUint32();
  const pad = body.readRemaining();
  return {
    name: 'Marker TLV',
    value: reqTransId,
    displayValue: `Req Port: ${reqPort}, Sys: ${reqSys}, TransID: ${reqTransId}`,
    description: 'Marker protocol request/response information',
    offset: baseOffset,
    length: 16,
    children: [
      { name: 'Requester Port', value: reqPort, displayValue: `${reqPort}`, offset: baseOffset + 2, length: 2 },
      { name: 'Requester System', value: reqSys, displayValue: reqSys, offset: baseOffset + 4, length: 6 },
      { name: 'Requester Transaction ID', value: reqTransId, displayValue: `${reqTransId} (${hx(reqTransId, 8)})`, offset: baseOffset + 10, length: 4 },
      { name: 'Pad', value: bytesToHex(pad), displayValue: bytesToHex(pad), offset: baseOffset + 14, length: 2 },
    ],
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
      if (tlvLen < 2 || tlvLen > reader.remaining) {
        break; // malformed TLV length
      }
      const baseCursor = reader.cursor;
      const tlvOffset = reader.absoluteOffset;
      const body = reader.createSubReader(tlvLen);

      if (tlvType === 1 || tlvType === 2) {
        body.readUint8(); // TLV type
        body.readUint8(); // TLV length
        const field = parseLacpEntityTLV(body, tlvType === 1 ? 'Actor' : 'Partner', tlvOffset);
        reader.addField(field);
        if (tlvType === 1) actorPort = String(field.children?.[4]?.value ?? '');
        else partnerPort = String(field.children?.[4]?.value ?? '');
      } else if (tlvType === 3) {
        body.readUint8(); // TLV type
        body.readUint8(); // TLV length
        const maxDelay = body.readUint16();
        const res = body.readRemaining();
        reader.customField('Collector Information TLV', maxDelay, `Max Delay: ${maxDelay * 10} µs`, tlvOffset, tlvLen, {
          children: [
            { name: 'Collector Max Delay', value: maxDelay, displayValue: `${maxDelay * 10} µs (${maxDelay})`, offset: tlvOffset + 2, length: 2 },
            { name: 'Reserved', value: bytesToHex(res), displayValue: bytesToHex(res), offset: tlvOffset + 4, length: Math.max(0, tlvLen - 4) },
          ],
        });
      } else {
        // Unknown / newer 802.1AX TLV: skip safely with a hex dump field.
        const unknown = body.readRemaining();
        reader.customField(`Unknown LACP TLV (Type ${tlvType})`, tlvType, `${tlvLen} bytes`, tlvOffset, tlvLen, {
          description: 'Unknown or newer (802.1AX-2014) LACP TLV, skipped',
          children: [
            { name: 'Data', value: bytesToHex(unknown), displayValue: bytesToHex(unknown), offset: tlvOffset + 2, length: Math.max(0, tlvLen - 2) },
          ],
        });
      }

      alignTlv(reader, baseCursor, tlvLen);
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
      if (tlvLen < 2 || tlvLen > reader.remaining) {
        break;
      }
      const baseCursor = reader.cursor;
      const tlvOffset = reader.absoluteOffset;
      const body = reader.createSubReader(tlvLen);
      const markerTlvType = body.readUint8(); // TLV type
      body.readUint8(); // TLV length
      const markerField = parseMarkerTLV(body, tlvOffset);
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