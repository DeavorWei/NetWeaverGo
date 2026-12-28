// frontend/src/features/packet-decoder/parsers/application/radius.ts
import type { ParsedLayer, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToString, toHex } from '../../engine/utils';

const RADIUS_CODES: Record<number, string> = {
  1: 'Access-Request',
  2: 'Access-Accept',
  3: 'Access-Reject',
  4: 'Accounting-Request',
  5: 'Accounting-Response',
  11: 'Access-Challenge',
  12: 'Status-Server',
  13: 'Status-Client',
  40: 'Disconnect-Request',
  41: 'Disconnect-ACK',
  42: 'Disconnect-NAK',
  43: 'CoA-Request',
  44: 'CoA-ACK',
  45: 'CoA-NAK',
};

const RADIUS_ATTR_NAMES: Record<number, string> = {
  1: 'User-Name',
  2: 'User-Password',
  3: 'CHAP-Password',
  4: 'NAS-IP-Address',
  5: 'NAS-Port',
  6: 'Service-Type',
  7: 'Framed-Protocol',
  8: 'Framed-IP-Address',
  9: 'Framed-IP-Netmask',
  10: 'Framed-Routing',
  11: 'Filter-Id',
  12: 'Framed-MTU',
  13: 'Framed-Compression',
  14: 'Login-IP-Host',
  15: 'Login-Service',
  16: 'Login-TCP-Port',
  18: 'Reply-Message',
  19: 'Callback-Number',
  20: 'Callback-Id',
  22: 'Framed-Route',
  23: 'Framed-IPX-Network',
  24: 'State',
  25: 'Class',
  26: 'Vendor-Specific',
  27: 'Session-Timeout',
  28: 'Idle-Timeout',
  29: 'Termination-Action',
  30: 'Called-Station-Id',
  31: 'Calling-Station-Id',
  32: 'NAS-Identifier',
  33: 'Proxy-State',
  34: 'Login-LAT-Service',
  35: 'Login-LAT-Node',
  36: 'Login-LAT-Group',
  37: 'Framed-AppleTalk-Link',
  38: 'Framed-AppleTalk-Network',
  39: 'Framed-AppleTalk-Zone',
  40: 'Acct-Status-Type',
  41: 'Acct-Delay-Time',
  42: 'Acct-Input-Octets',
  43: 'Acct-Output-Octets',
  44: 'Acct-Session-Id',
  45: 'Acct-Authentic',
  46: 'Acct-Session-Time',
  47: 'Acct-Input-Packets',
  48: 'Acct-Output-Packets',
  49: 'Acct-Terminate-Cause',
  50: 'Acct-Multi-Session-Id',
  51: 'Acct-Link-Count',
  52: 'Acct-Input-Gigawords',
  53: 'Acct-Output-Gigawords',
  55: 'Event-Timestamp',
  60: 'CHAP-Challenge',
  61: 'NAS-Port-Type',
  62: 'Port-Limit',
  63: 'Login-LAT-Port',
  64: 'Tunnel-Type',
  65: 'Tunnel-Medium-Type',
  66: 'Tunnel-Client-Endpoint',
  67: 'Tunnel-Server-Endpoint',
  68: 'Acct-Tunnel-Connection',
  69: 'Tunnel-Password',
  70: 'ARAP-Password',
  71: 'ARAP-Features',
  72: 'ARAP-Zone-Access',
  73: 'ARAP-Security',
  74: 'ARAP-Security-Data',
  75: 'Password-Retry',
  76: 'Prompt',
  77: 'Connect-Info',
  78: 'Configuration-Token',
  79: 'EAP-Message',
  80: 'Message-Authenticator',
  81: 'Tunnel-Private-Group-ID',
  82: 'Tunnel-Assignment-ID',
  83: 'Tunnel-Preference',
  84: 'ARAP-Challenge-Response',
  85: 'Acct-Interim-Interval',
  86: 'Acct-Tunnel-Packets-Lost',
  87: 'NAS-Port-Id',
  88: 'Framed-Pool',
  89: 'Chargeable-User-Identity',
  90: 'Tunnel-Client-Auth-ID',
  91: 'Tunnel-Server-Auth-ID',
  94: 'Originating-Line-Info',
  95: 'NAS-IPv6-Address',
  96: 'Framed-Interface-Id',
  97: 'Framed-IPv6-Prefix',
  98: 'Login-IPv6-Host',
  99: 'Framed-IPv6-Route',
  100: 'Framed-IPv6-Pool',
  101: 'Error-Cause',
  255: 'Reserved',
};

const SERVICE_TYPES: Record<number, string> = {
  1: 'Login (1)',
  2: 'Framed (2)',
  3: 'Callback Login (3)',
  4: 'Callback Framed (4)',
  5: 'Outbound (5)',
  6: 'Administrative (6)',
  7: 'NAS Prompt (7)',
  8: 'Authenticate Only (8)',
};

const ACCT_STATUS_TYPES: Record<number, string> = {
  1: 'Start (1)',
  2: 'Stop (2)',
  3: 'Interim-Update (3)',
  7: 'Accounting-On (7)',
  8: 'Accounting-Off (8)',
};

const TUNNEL_TYPES: Record<number, string> = {
  1: 'PPTP (1)',
  2: 'L2F (2)',
  3: 'L2TP (3)',
  4: 'ATMP (4)',
  5: 'VTP (5)',
  6: 'AH (6)',
  7: 'IP (7)',
  9: 'ESP (9)',
  10: 'GRE (10)',
};

const TUNNEL_MEDIUM_TYPES: Record<number, string> = {
  1: 'IP (1)',
  2: 'IPv6 (2)',
};

const VENDOR_NAMES: Record<number, string> = {
  9: 'Cisco',
  311: 'Microsoft',
  2011: 'Huawei',
  2636: 'Juniper',
  4874: '3GPP2',
  10415: '3GPP',
};

function readU32(bytes: Uint8Array, pos: number): number {
  return (((bytes[pos] ?? 0) << 24) | ((bytes[pos + 1] ?? 0) << 16) | ((bytes[pos + 2] ?? 0) << 8) | (bytes[pos + 3] ?? 0)) >>> 0;
}

/** 可打印内容按字符串显示, 二进制内容按十六进制显示 */
function printableOrHex(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0;
    if (b < 0x20 || b > 0x7e) return bytesToHex(bytes);
  }
  return bytesToString(bytes);
}

export function parseRADIUS(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 20) return null;

  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  // Byte 0: Code
  const codeOff = reader.absoluteOffset;
  const code = reader.readUint8();
  const codeName = RADIUS_CODES[code] || `Code ${code}`;

  fields.push({
    name: 'Code',
    value: code,
    displayValue: `${codeName} (${code})`,
    offset: codeOff,
    length: 1,
  });

  // Byte 1: Packet Identifier
  const idOff = reader.absoluteOffset;
  const packetId = reader.readUint8();
  fields.push({
    name: 'Packet Identifier',
    value: packetId,
    displayValue: `${packetId} (${toHex(packetId, 2)})`,
    offset: idOff,
    length: 1,
  });

  // Bytes 2-3: Length
  const lenOff = reader.absoluteOffset;
  const length = reader.readUint16();
  fields.push({
    name: 'Length',
    value: length,
    displayValue: `${length} bytes`,
    offset: lenOff,
    length: 2,
  });

  // Bytes 4-19: Authenticator
  const authOff = reader.absoluteOffset;
  const authenticator = reader.readBytes(16);
  fields.push({
    name: 'Authenticator',
    value: bytesToHex(authenticator),
    displayValue: bytesToHex(authenticator),
    offset: authOff,
    length: 16,
  });

  // Parse RADIUS Attributes
  const attrEnd = Math.min(startOffset + length, reader.baseOffset + reader.length);
  const attrChildren: ParsedField[] = [];
  const attrSummaries: string[] = [];

  while (attrEnd - reader.absoluteOffset >= 2 && reader.remaining >= 2) {
    const aStart = reader.absoluteOffset;
    const aType = reader.readUint8();
    const aLen = reader.readUint8();

    if (aLen < 2) break;
    const valLen = Math.min(aLen - 2, Math.max(0, attrEnd - reader.absoluteOffset), reader.remaining);
    const valOffset = reader.absoluteOffset;
    const valBytes = reader.readBytes(valLen);
    const attrName = RADIUS_ATTR_NAMES[aType] || `Attribute ${aType}`;

    let valDisplay = bytesToHex(valBytes);
    const itemChildren: ParsedField[] = [
      { name: 'Type', value: aType, displayValue: `${aType} (${attrName})`, offset: aStart, length: 1 },
      { name: 'Length', value: aLen, displayValue: `${aLen} bytes`, offset: aStart + 1, length: 1 },
    ];

    switch (aType) {
      case 1: // User-Name
      case 18: // Reply-Message
      case 30: // Called-Station-Id
      case 31: // Calling-Station-Id
      case 32: // NAS-Identifier
      case 44: // Acct-Session-Id
      case 66: // Tunnel-Client-Endpoint
      case 67: // Tunnel-Server-Endpoint
      case 68: // Acct-Tunnel-Connection
      case 81: // Tunnel-Private-Group-ID
      case 82: // Tunnel-Assignment-ID
      case 90: // Tunnel-Client-Auth-ID
      case 91: { // Tunnel-Server-Auth-ID
        valDisplay = bytesToString(valBytes);
        itemChildren.push({ name: 'String Value', value: valDisplay, displayValue: `"${valDisplay}"`, offset: valOffset, length: valLen });
        break;
      }

      case 69: { // Tunnel-Password: encrypted binary octets (RFC 2868)
        valDisplay = `0x${bytesToHex(valBytes)}`;
        itemChildren.push({ name: 'Encrypted Value', value: bytesToHex(valBytes), displayValue: valDisplay, offset: valOffset, length: valLen });
        break;
      }

      case 3: { // CHAP-Password: 1B CHAP ID + 16B MD5 Hash
        if (valBytes.length >= 17) {
          const chapId = valBytes[0];
          const chapHash = valBytes.subarray(1, 17);
          valDisplay = `CHAP ID: ${chapId}, Hash: 0x${bytesToHex(chapHash)}`;
          itemChildren.push(
            { name: 'CHAP Identifier', value: chapId, displayValue: `${chapId}`, offset: valOffset, length: 1 },
            { name: 'CHAP MD5 Hash', value: bytesToHex(chapHash), displayValue: bytesToHex(chapHash), offset: valOffset + 1, length: 16 }
          );
        }
        break;
      }

      case 4: // NAS-IP-Address
      case 8: // Framed-IP-Address
      case 9: { // Framed-IP-Netmask
        if (valBytes.length === 4) {
          const ip = bytesToIPv4(valBytes);
          valDisplay = ip;
          itemChildren.push({ name: 'IP Address', value: ip, displayValue: ip, offset: valOffset, length: 4 });
        }
        break;
      }

      case 95: { // NAS-IPv6-Address
        if (valBytes.length === 16) {
          const ip = bytesToIPv6(valBytes);
          valDisplay = ip;
          itemChildren.push({ name: 'IPv6 Address', value: ip, displayValue: ip, offset: valOffset, length: 16 });
        }
        break;
      }

      case 97: { // Framed-IPv6-Prefix (RFC 3162 §2.3): Reserved 1B + Prefix-Len 1B + Prefix (0-16B)
        if (valBytes.length >= 2) {
          const reserved = valBytes[0] ?? 0;
          const prefixLen = valBytes[1] ?? 0;
          const prefixRaw = valBytes.subarray(2);
          const padded = new Uint8Array(16);
          padded.set(prefixRaw.subarray(0, 16));
          valDisplay = `${bytesToIPv6(padded)}/${prefixLen}`;
          itemChildren.push(
            { name: 'Reserved', value: reserved, displayValue: toHex(reserved, 2), offset: valOffset, length: 1 },
            { name: 'Prefix Length', value: prefixLen, displayValue: `${prefixLen}`, offset: valOffset + 1, length: 1 },
            { name: 'Prefix', value: bytesToIPv6(padded), displayValue: valDisplay, offset: valOffset + 2, length: prefixRaw.length }
          );
        }
        break;
      }

      case 5: // NAS-Port
      case 41: // Acct-Delay-Time
      case 42: // Acct-Input-Octets
      case 43: // Acct-Output-Octets
      case 46: // Acct-Session-Time
      case 52: // Acct-Input-Gigawords
      case 53: // Acct-Output-Gigawords
      case 83: { // Tunnel-Preference
        if (valBytes.length === 4) {
          const num = readU32(valBytes, 0); // >>> 0 修正符号位
          valDisplay = `${num}`;
          itemChildren.push({ name: 'Value', value: num, displayValue: `${num}`, offset: valOffset, length: 4 });
        }
        break;
      }

      case 6: { // Service-Type: >>> 0 修正符号位
        if (valBytes.length === 4) {
          const sType = readU32(valBytes, 0);
          valDisplay = SERVICE_TYPES[sType] || `${sType}`;
          itemChildren.push({ name: 'Service Type', value: sType, displayValue: valDisplay, offset: valOffset, length: 4 });
        }
        break;
      }

      case 40: { // Acct-Status-Type: >>> 0 修正符号位
        if (valBytes.length === 4) {
          const status = readU32(valBytes, 0);
          valDisplay = ACCT_STATUS_TYPES[status] || `${status}`;
          itemChildren.push({ name: 'Status Type', value: status, displayValue: valDisplay, offset: valOffset, length: 4 });
        }
        break;
      }

      case 7: { // Framed-Protocol: >>> 0 修正符号位
        if (valBytes.length === 4) {
          const fProto = readU32(valBytes, 0);
          const protoNames: Record<number, string> = { 1: 'PPP (1)', 2: 'SLIP (2)', 3: 'AppleTalk (3)', 4: 'Gandalf (4)', 5: 'Xylogics (5)', 6: 'X.75 (6)' };
          valDisplay = protoNames[fProto] || `${fProto}`;
          itemChildren.push({ name: 'Framed Protocol', value: fProto, displayValue: valDisplay, offset: valOffset, length: 4 });
        }
        break;
      }

      case 61: { // NAS-Port-Type: >>> 0 修正符号位
        if (valBytes.length === 4) {
          const pType = readU32(valBytes, 0);
          const portNames: Record<number, string> = { 0: 'Async (0)', 5: 'Virtual (5)', 15: 'Ethernet (15)', 19: 'Wireless-802.11 (19)', 20: 'Token Ring (20)', 21: 'FDDI (21)' };
          valDisplay = portNames[pType] || `${pType}`;
          itemChildren.push({ name: 'NAS Port Type', value: pType, displayValue: valDisplay, offset: valOffset, length: 4 });
        }
        break;
      }

      case 64: { // Tunnel-Type: >>> 0 修正符号位
        if (valBytes.length === 4) {
          const tType = readU32(valBytes, 0);
          valDisplay = TUNNEL_TYPES[tType] || `${tType}`;
          itemChildren.push({ name: 'Tunnel Type', value: tType, displayValue: valDisplay, offset: valOffset, length: 4 });
        }
        break;
      }

      case 65: { // Tunnel-Medium-Type: >>> 0 修正符号位
        if (valBytes.length === 4) {
          const tMedium = readU32(valBytes, 0);
          valDisplay = TUNNEL_MEDIUM_TYPES[tMedium] || `${tMedium}`;
          itemChildren.push({ name: 'Tunnel Medium Type', value: tMedium, displayValue: valDisplay, offset: valOffset, length: 4 });
        }
        break;
      }

      case 80: { // Message-Authenticator
        valDisplay = `0x${bytesToHex(valBytes)}`;
        itemChildren.push({ name: 'Message-Authenticator (MD5 HMAC)', value: bytesToHex(valBytes), displayValue: valDisplay, offset: valOffset, length: valLen });
        break;
      }

      case 26: { // Vendor-Specific: 遍历全部子属性
        if (valBytes.length >= 6) {
          const vendorId = readU32(valBytes, 0); // >>> 0 修正符号位
          const vendorName = VENDOR_NAMES[vendorId] || 'Unknown Vendor';
          itemChildren.push({ name: 'Vendor ID', value: vendorId, displayValue: `${vendorId} (${vendorName})`, offset: valOffset, length: 4 });
          let subCur = 4;
          let subCount = 0;
          while (subCur + 2 <= valBytes.length) {
            const vType = valBytes[subCur] ?? 0;
            const vLen = valBytes[subCur + 1] ?? 0;
            if (vLen < 2 || subCur + vLen > valBytes.length) {
              break; // 非法子属性边界
            }
            const vData = valBytes.subarray(subCur + 2, subCur + vLen);
            const vStr = printableOrHex(vData);
            itemChildren.push(
              { name: `Vendor Type ${vType}`, value: vType, displayValue: `${vType}`, offset: valOffset + subCur, length: 1 },
              { name: `Vendor Length ${vType}`, value: vLen, displayValue: `${vLen} bytes`, offset: valOffset + subCur + 1, length: 1 },
              { name: `Vendor Value ${vType}`, value: vStr, displayValue: vStr, offset: valOffset + subCur + 2, length: vData.length }
            );
            subCount++;
            subCur += vLen;
          }
          valDisplay = `Vendor: ${vendorId} (${vendorName}), ${subCount} sub-attribute(s)`;
        }
        break;
      }

      default:
        valDisplay = printableOrHex(valBytes);
        itemChildren.push({ name: 'Value', value: valDisplay, displayValue: valDisplay, offset: valOffset, length: valLen });
        break;
    }

    attrSummaries.push(`${attrName}: ${valDisplay}`);
    attrChildren.push({
      name: `Attribute: ${attrName}`,
      value: valDisplay,
      displayValue: `${attrName}: ${valDisplay}`,
      offset: aStart,
      length: 2 + valLen,
      children: itemChildren,
    });
  }

  const firstAttr = attrChildren[0];
  if (firstAttr) {
    fields.push({
      name: 'Attributes',
      value: `${attrChildren.length} attributes`,
      displayValue: `${attrChildren.length} attributes: ${attrSummaries.slice(0, 3).join(', ')}`,
      offset: firstAttr.offset,
      length: reader.absoluteOffset - firstAttr.offset,
      children: attrChildren,
    });
  }

  const totalLength = reader.absoluteOffset - startOffset;

  return {
    id: `radius_${startOffset}`,
    protocol: 'RADIUS',
    layerCategory: 'Application',
    summary: `RADIUS Protocol (${codeName}), ID: ${packetId}, Length: ${length} bytes`,
    headerLength: totalLength,
    offset: startOffset,
    length: totalLength,
    fields,
    payload: null,
    color: '#8b5cf6',
    docKey: 'cd_feature_radius_message',
  };
}

// 注册协议
registry.register('RADIUS', parseRADIUS, ['radius-auth', 'radius-acct']);
registry.registerUdpPort(1812, 'RADIUS'); // Authentication
registry.registerUdpPort(1813, 'RADIUS'); // Accounting
registry.registerUdpPort(1645, 'RADIUS'); // Legacy Auth
registry.registerUdpPort(1646, 'RADIUS'); // Legacy Acct
registry.registerUdpPort(3799, 'RADIUS'); // Dynamic Auth / CoA
