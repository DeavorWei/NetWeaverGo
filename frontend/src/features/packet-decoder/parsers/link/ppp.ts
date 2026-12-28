// frontend/src/features/packet-decoder/parsers/link/ppp.ts
// PPP (Point-to-Point Protocol) parser: LCP / IPCP / IPv6CP / PAP / CHAP and
// data-plane protocol routing (RFC 1661 / 1332 / 5072 / 1994 / 2484).
import type { ParsedField, ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToString, toHex } from '../../engine/utils';

type NextProto = ProtocolRef | string | null;

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

export const PPP_PROTO_NAMES: Record<number, string> = {
  0x0021: 'IPv4 (Internet Protocol v4)',
  0x0029: 'AppleTalk',
  0x002b: 'Novell IPX',
  0x002d: 'Van Jacobson Compressed TCP/IP',
  0x002f: 'Van Jacobson Uncompressed TCP/IP',
  0x0057: 'IPv6 (Internet Protocol v6)',
  0x0281: 'MPLS Unicast',
  0x0283: 'MPLS Multicast',
  0x4001: 'Cray Communications Proprietary VRN',
  0x8021: 'IPCP (IP Control Protocol)',
  0x8029: 'AppleTalk Control Protocol',
  0x802b: 'Novell IPX Control Protocol',
  0x8031: 'BCP (Bridging Control Protocol)',
  0x8057: 'IPv6CP (IPv6 Control Protocol)',
  0x80fd: 'CCP (Compression Control Protocol)',
  0x8281: 'MPLSCP (MPLS Control Protocol)',
  0xc021: 'LCP (Link Control Protocol)',
  0xc023: 'PAP (Password Authentication Protocol)',
  0xc025: 'LQR (Link Quality Report)',
  0xc029: 'CBCP (Callback Control Protocol)',
  0xc223: 'CHAP (Challenge Handshake Authentication Protocol)',
};

const LCP_CODES: Record<number, string> = {
  1: 'Configure-Request',
  2: 'Configure-Ack',
  3: 'Configure-Nak',
  4: 'Configure-Reject',
  5: 'Terminate-Request',
  6: 'Terminate-Ack',
  7: 'Code-Reject',
  8: 'Protocol-Reject',
  9: 'Echo-Request',
  10: 'Echo-Reply',
  11: 'Discard-Request',
  12: 'Identification (RFC 1570 / Huawei Doc: Reserved)',
  13: 'Time-Remaining',
};

const PAP_CODES: Record<number, string> = {
  1: 'Authenticate-Request',
  2: 'Authenticate-Ack',
  3: 'Authenticate-Nak',
};

const CHAP_CODES: Record<number, string> = {
  1: 'Challenge',
  2: 'Response',
  3: 'Success',
  4: 'Failure',
};

type OptionKind = 'lcp' | 'ipcp' | 'ipv6cp' | 'ccp';

function formatInterfaceId(bytes: Uint8Array): string {
  const hex = bytesToHex(bytes);
  if (hex.length < 16) return hex;
  return `${hex.slice(0, 4)}:${hex.slice(4, 8)}:${hex.slice(8, 12)}:${hex.slice(12, 16)}`;
}

function buildOptionField(
  kind: OptionKind,
  optType: number,
  optLen: number,
  valBytes: Uint8Array,
  optStart: number,
  valOffset: number,
): ParsedField {
  const valLen = valBytes.length;
  let optName: string;
  let optDisplay = bytesToHex(valBytes);

  if (kind === 'lcp') {
    switch (optType) {
      case 1: {
        optName = 'Maximum Receive Unit (MRU)';
        if (valBytes.length >= 2) optDisplay = `${((valBytes[0] ?? 0) << 8) | (valBytes[1] ?? 0)} bytes`;
        break;
      }
      case 2:
        optName = 'Async Control Character Map (ACCM)';
        if (valBytes.length >= 4) {
          optDisplay = `${hx((((valBytes[0] ?? 0) << 24) | ((valBytes[1] ?? 0) << 16) | ((valBytes[2] ?? 0) << 8) | (valBytes[3] ?? 0)) >>> 0, 8)}`;
        }
        break;
      case 3: {
        optName = 'Authentication Protocol';
        if (valBytes.length >= 2) {
          const authProto = ((valBytes[0] ?? 0) << 8) | (valBytes[1] ?? 0);
          optDisplay = PPP_PROTO_NAMES[authProto] || hx(authProto, 4);
        }
        break;
      }
      case 4:
        optName = 'Quality Protocol';
        break;
      case 5: {
        optName = 'Magic Number';
        if (valBytes.length >= 4) {
          const magic = (((valBytes[0] ?? 0) << 24) | ((valBytes[1] ?? 0) << 16) | ((valBytes[2] ?? 0) << 8) | (valBytes[3] ?? 0)) >>> 0;
          optDisplay = hx(magic, 8);
        }
        break;
      }
      case 7:
        optName = 'Protocol Field Compression (PFC)';
        optDisplay = 'Enabled';
        break;
      case 8:
        optName = 'Address and Control Field Compression (ACFC)';
        optDisplay = 'Enabled';
        break;
      case 17:
        optName = 'Multilink MRRU';
        break;
      case 19:
        optName = 'Multilink End-Point Discriminator';
        break;
      default:
        optName = `LCP Option (${optType})`;
    }
  } else if (kind === 'ipcp') {
    switch (optType) {
      case 2:
        optName = 'IP Compression Protocol';
        break;
      case 3:
        optName = 'IP Address';
        optDisplay = valBytes.length >= 4 ? bytesToIPv4(valBytes.subarray(0, 4)) : bytesToHex(valBytes);
        break;
      case 129:
        optName = 'Primary DNS Server IP';
        optDisplay = valBytes.length >= 4 ? bytesToIPv4(valBytes.subarray(0, 4)) : bytesToHex(valBytes);
        break;
      case 130:
        optName = 'Primary WINS/NBNS Server IP';
        optDisplay = valBytes.length >= 4 ? bytesToIPv4(valBytes.subarray(0, 4)) : bytesToHex(valBytes);
        break;
      case 131:
        optName = 'Secondary DNS Server IP';
        optDisplay = valBytes.length >= 4 ? bytesToIPv4(valBytes.subarray(0, 4)) : bytesToHex(valBytes);
        break;
      case 132:
        optName = 'Secondary WINS/NBNS Server IP';
        optDisplay = valBytes.length >= 4 ? bytesToIPv4(valBytes.subarray(0, 4)) : bytesToHex(valBytes);
        break;
      default:
        optName = `IPCP Option (${optType})`;
    }
  } else if (kind === 'ipv6cp') {
    switch (optType) {
      case 1:
        optName = 'Interface-Identifier';
        optDisplay = formatInterfaceId(valBytes.subarray(0, Math.min(8, valBytes.length)));
        break;
      case 2: {
        optName = 'IPv6-Compression-Protocol';
        if (valBytes.length >= 2) {
          const compProto = ((valBytes[0] ?? 0) << 8) | (valBytes[1] ?? 0);
          optDisplay = `${hx(compProto, 4)}${valBytes.length > 2 ? ' + data' : ''}`;
        }
        break;
      }
      default:
        optName = `IPv6CP Option (${optType})`;
    }
  } else {
    optName = `CCP Option (${optType})`;
  }

  return {
    name: optName,
    value: optType,
    displayValue: optDisplay,
    description: `PPP Option Type: ${optType}, Length: ${optLen}`,
    offset: optStart,
    length: optLen,
    children: [
      { name: 'Type', value: optType, displayValue: `${optType} (${optName})`, offset: optStart, length: 1 },
      { name: 'Length', value: optLen, displayValue: `${optLen} bytes`, offset: optStart + 1, length: 1 },
      { name: 'Data', value: valBytes, displayValue: optDisplay, offset: valOffset, length: valLen },
    ],
  };
}

/** Parse TLV options of a PPP control protocol inside a bounded sub reader. */
function parseControlOptions(body: PacketReader, kind: OptionKind): ParsedField[] {
  const fields: ParsedField[] = [];
  while (body.remaining >= 2) {
    const optStart = body.absoluteOffset;
    const optType = body.readUint8();
    const optLen = body.readUint8();
    if (optLen < 2 || optLen - 2 > body.remaining) {
      break; // malformed option
    }
    const valOffset = body.absoluteOffset;
    const valBytes = body.readBytes(optLen - 2);
    fields.push(buildOptionField(kind, optType, optLen, valBytes, optStart, valOffset));
  }
  return fields;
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

/**
 * PPP parser. Accepts either the bare PPP frame (protocol field first) or an
 * HDLC-like 0xFF 0x03 framing prefix.
 */
export function parsePPP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 1) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;

  // 1. Optional HDLC-like framing prefix (0xFF 0x03). At least 3 bytes are
  //    needed so the shortest PFC-compressed frame (1-byte protocol) still works.
  if (reader.remaining >= 3 && reader.peekUint8(0) === 0xff && reader.peekUint8(1) === 0x03) {
    reader.fieldUint8('Address', {
      displayValue: (v) => `${hx(v, 2)} (All-Stations Address)`,
      description: 'PPP broadcast address 0xFF',
    });
    reader.fieldUint8('Control', {
      displayValue: (v) => `${hx(v, 2)} (Unnumbered Information)`,
      description: 'PPP control field 0x03',
    });
  }

  // 2. PPP Protocol field (1 or 2 bytes; odd first byte = compressed form).
  const protoOffset = reader.absoluteOffset;
  const firstProtoByte = reader.readUint8();
  let pppProto = firstProtoByte;
  let protoTruncated = false;
  if ((firstProtoByte & 0x01) === 0) {
    if (reader.remaining >= 1) {
      pppProto = (firstProtoByte << 8) | reader.readUint8();
    } else {
      // 16-bit PPP protocol: the first byte has LSB=0 and the second byte is missing.
      pppProto = (firstProtoByte << 8) >>> 0;
      protoTruncated = true;
    }
  }
  const protoName = PPP_PROTO_NAMES[pppProto] || `Unknown PPP Protocol (${hx(pppProto, 4)})`;
  reader.customField('PPP Protocol', pppProto, `${protoName} (${hx(pppProto, 4)})` + (protoTruncated ? ' (truncated: missing second protocol byte)' : ''), protoOffset, reader.absoluteOffset - protoOffset, {
    description: `PPP carried protocol identifier (${hx(pppProto, 4)})`,
    isError: protoTruncated ? true : undefined,
    tags: protoTruncated ? ['Truncated'] : undefined,
  });

  let isControlProto = false;
  let summary = `PPP, Protocol: ${protoName.split(' ')[0]}`;
  let nextProtocol: NextProto = null;

  const isLcpLike = pppProto === 0xc021 || pppProto === 0x8021 || pppProto === 0x8057 || pppProto === 0x80fd;
  if (isLcpLike && reader.remaining >= 4) {
    isControlProto = true;
    const code = reader.fieldUint8('Code', {
      displayValue: (v) => `${LCP_CODES[v] || 'Unknown Code'} (${v})`,
      description: 'Control protocol packet type (Code)',
    });
    const identifier = reader.fieldUint8('Identifier', {
      displayValue: (v) => `${v} (${hx(v, 2)})`,
      description: 'Identifier matching requests and responses',
    });
    const protoLen = reader.fieldUint16('Length', {
      displayValue: (v) => `${v} bytes`,
      description: 'Total length of the control protocol packet',
    });

    const optionsLen = Math.min(Math.max(0, protoLen - 4), reader.remaining);
    const baseCursor = reader.cursor;
    const body = reader.createSubReader(optionsLen);

    if (code >= 1 && code <= 4) {
      // Configure-* packets carry TLV options.
      const kind: OptionKind =
        pppProto === 0x8021 ? 'ipcp' : pppProto === 0x8057 ? 'ipv6cp' : pppProto === 0x80fd ? 'ccp' : 'lcp';
      for (const f of parseControlOptions(body, kind)) {
        reader.addField(f);
      }
    } else if (code === 7 && pppProto === 0xc021) {
      // LCP Code-Reject: rejected packet header/data (raw).
      const rejOffset = body.absoluteOffset;
      const rejected = body.readRemaining();
      reader.customField('Rejected-Packet', bytesToHex(rejected), `${rejected.length} bytes`, rejOffset, rejected.length, {
        description: 'Octets of the rejected LCP packet',
      });
    } else if (code === 8 && pppProto === 0xc021) {
      // LCP Protocol-Reject: Rejected-Protocol (2B) + Information.
      if (body.remaining >= 2) {
        const rejProtoOffset = body.absoluteOffset;
        const rejProto = body.readUint16();
        reader.customField('Rejected-Protocol', rejProto, `${PPP_PROTO_NAMES[rejProto] || hx(rejProto, 4)} (${hx(rejProto, 4)})`, rejProtoOffset, 2, {
          description: 'Protocol field value of the rejected packet',
        });
      }
      const infoOffset = body.absoluteOffset;
      const info = body.readRemaining();
      if (info.length > 0) {
        reader.customField('Rejected Information', bytesToHex(info), `${info.length} bytes`, infoOffset, info.length, {
          description: 'Rejected packet payload',
        });
      }
    } else if ((code >= 9 && code <= 12) && pppProto === 0xc021) {
      // Echo-Request / Echo-Reply / Discard-Request / Identification: Magic Number.
      if (body.remaining >= 4) {
        const magicOffset = body.absoluteOffset;
        const magic = body.readUint32();
        reader.customField('Magic Number', magic, hx(magic, 8), magicOffset, 4, {
          description: 'Magic number detecting looped-back links',
        });
      }
      if (code === 12) {
        const msgOffset = body.absoluteOffset;
        const msg = body.readRemaining();
        if (msg.length > 0) {
          reader.customField('Message', bytesToString(msg), `"${bytesToString(msg)}"`, msgOffset, msg.length, {
            description: 'Human-readable identification string',
          });
        }
      } else if (code >= 9 && code <= 11) {
        const dataOffset = body.absoluteOffset;
        const data = body.readRemaining();
        if (data.length > 0) {
          reader.customField('Data', bytesToHex(data), `${data.length} bytes`, dataOffset, data.length, {
            description: 'Echo/Discard data',
          });
        }
      }
    } else {
      // Terminate-Request/Ack, unknown codes: raw data.
      const dataOffset = body.absoluteOffset;
      const data = body.readRemaining();
      if (data.length > 0) {
        reader.customField('Data', bytesToHex(data), `${data.length} bytes`, dataOffset, data.length, {
          description: 'Control protocol packet data',
        });
      }
    }

    alignParent(reader, baseCursor, optionsLen);
    summary = `PPP ${protoName.split(' ')[0]}, ${LCP_CODES[code] || 'Code ' + code} (ID: ${identifier})`;
  } else if (pppProto === 0xc023 && reader.remaining >= 4) {
    // PAP.
    isControlProto = true;
    const code = reader.fieldUint8('Code', {
      displayValue: (v) => `${PAP_CODES[v] || 'Unknown Code'} (${v})`,
      description: 'PAP packet type',
    });
    const id = reader.fieldUint8('Identifier', {
      displayValue: (v) => `${v} (${hx(v, 2)})`,
    });
    const papLength = reader.fieldUint16('Length', { displayValue: (v) => `${v} bytes` });
    // Bound the PAP body by the declared Length - 4 (header) so bytes beyond
    // the PAP packet can never be swallowed as message / password data.
    const bodyLen = Math.min(Math.max(0, papLength - 4), reader.remaining);
    const baseCursor = reader.cursor;
    const body = reader.createSubReader(bodyLen);

    if (code === 1 && body.remaining >= 1) {
      // Authenticate-Request: Peer-ID Length (1B), Peer-ID, Password Length (1B), Password.
      const userLen = body.fieldUint8('Peer-ID Length');
      const actualUserLen = Math.min(userLen, body.remaining);
      if (actualUserLen > 0) {
        body.fieldString('Peer-ID (User-Name)', actualUserLen);
      }
      if (body.remaining >= 1) {
        const passLen = body.fieldUint8('Password Length');
        const actualPassLen = Math.min(passLen, body.remaining);
        if (actualPassLen > 0) {
          body.fieldString('Password', actualPassLen);
        }
      }
    } else if ((code === 2 || code === 3) && body.remaining >= 1) {
      // Authenticate-Ack/Nak: Message Type (1B) + Message.
      body.fieldUint8('Message Type', {
        displayValue: (v) => `${v} (0 = Message)`,
        description: 'PAP message type (0 = Message)',
      });
      const msgOffset = body.absoluteOffset;
      const msg = body.readRemaining();
      if (msg.length > 0) {
        body.customField('Message', bytesToString(msg), `"${bytesToString(msg)}"`, msgOffset, msg.length, {
          description: 'PAP authentication message',
        });
      }
    } else if (body.remaining > 0) {
      const dataOffset = body.absoluteOffset;
      const data = body.readRemaining();
      body.customField('Data', bytesToHex(data), `${data.length} bytes`, dataOffset, data.length, {
        description: 'PAP packet data',
      });
    }
    for (const f of body.fields) reader.addField(f);
    alignParent(reader, baseCursor, bodyLen);
    summary = `PPP PAP, ${PAP_CODES[code] || 'Code ' + code} (ID: ${id})`;
  } else if (pppProto === 0xc223 && reader.remaining >= 4) {
    // CHAP.
    isControlProto = true;
    const code = reader.fieldUint8('Code', {
      displayValue: (v) => `${CHAP_CODES[v] || 'Unknown Code'} (${v})`,
      description: 'CHAP packet type',
    });
    const id = reader.fieldUint8('Identifier', {
      displayValue: (v) => `${v} (${hx(v, 2)})`,
    });
    const chapLen = reader.fieldUint16('Length', { displayValue: (v) => `${v} bytes` });
    // CHAP likewise carries a Length covering the whole CHAP packet; keep the
    // body parser inside Length - 4 so trailing bytes are never swallowed.
    const bodyLen = Math.min(Math.max(0, chapLen - 4), reader.remaining);
    const baseCursor = reader.cursor;
    const body = reader.createSubReader(bodyLen);
    if (code === 1 || code === 2) {
      // Challenge / Response: Value-Size (1B), Value, Name.
      if (body.remaining >= 1) {
        const valSize = body.fieldUint8('Value-Size');
        const actualValSize = Math.min(valSize, body.remaining);
        if (actualValSize > 0) {
          body.fieldBytes('Value (Challenge/Response)', actualValSize);
        }
        const nameLen = Math.max(0, Math.min(chapLen - 5 - valSize, body.remaining));
        if (nameLen > 0) {
          body.fieldString('Name', nameLen);
        }
      }
    } else if (code === 3 || code === 4) {
      // Success / Failure: Message (plain text).
      const msgOffset = body.absoluteOffset;
      const msg = body.readRemaining();
      if (msg.length > 0) {
        body.customField('Message', bytesToString(msg), `"${bytesToString(msg)}"`, msgOffset, msg.length, {
          description: 'CHAP success/failure message',
        });
      }
    } else if (body.remaining > 0) {
      const dataOffset = body.absoluteOffset;
      const data = body.readRemaining();
      body.customField('Data', bytesToHex(data), `${data.length} bytes`, dataOffset, data.length, {
        description: 'CHAP packet data',
      });
    }
    for (const f of body.fields) reader.addField(f);
    alignParent(reader, baseCursor, bodyLen);
    summary = `PPP CHAP, ${CHAP_CODES[code] || 'Code ' + code} (ID: ${id})`;
  } else if (!isLcpLike) {
    // Data-plane protocols are routed through the PPP protocol namespace.
    nextProtocol = { ns: 'ppp', value: pppProto };
  }

  const headerLength = reader.cursor - initialCursor;
  const payloadOffset = reader.absoluteOffset;
  const payload = isControlProto ? null : reader.readRemaining();

  context.metadata['l2Protocol'] = 'ppp';

  return {
    id: `layer_ppp_${startOffset}`,
    protocol: 'PPP',
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength + (payload === null ? 0 : payload.length),
    fields: reader.fields,
    payload,
    payloadOffset,
    nextProtocol,
    docKey: 'cd_feature_ppp_message_format',
    color: '#8b5cf6',
    truncated: protoTruncated || reader.truncated ? true : undefined,
    warnings: protoTruncated
      ? ['PPP protocol field truncated: missing second byte of the 16-bit protocol']
      : reader.truncated
        ? ['PPP frame truncated']
        : undefined,
  };
}

// Registration.
registry.register('ppp', parsePPP, ['point-to-point', 'ppp-data']);
registry.registerPppProto(0x0021, 'ipv4');
registry.registerPppProto(0x0057, 'ipv6');
registry.registerPppProto(0x0281, 'mpls');
registry.registerPppProto(0x0283, 'mpls');
registry.registerPppProto(0x002b, 'ipx');
