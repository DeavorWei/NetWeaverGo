// frontend/src/features/packet-decoder/parsers/application/diameter.ts
import type { ParsedLayer, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToString, toHex } from '../../engine/utils';

const DIAMETER_COMMANDS: Record<number, string> = {
  257: 'Capabilities-Exchange',
  258: 'Re-Auth',
  265: 'AA (AAR/AAA)',
  271: 'Accounting',
  272: 'Credit-Control (CCR/CCA)',
  274: 'Session-Termination',
  275: 'Abort-Session',
  280: 'Device-Watchdog',
  282: 'Disconnect-Peer',
  316: 'Update-Location (ULR/ULA)',
  318: 'Authentication-Information (AIR/AIA)',
};

const DIAMETER_APPS: Record<number, string> = {
  0: 'Diameter Common Messages (0)',
  1: 'NASREQ (1)',
  3: 'Base Accounting (3)',
  4: 'Credit-Control (4)',
  16777216: '3GPP Cx (16777216)',
  16777217: '3GPP Sh (16777217)',
  16777236: '3GPP Rx (16777236)',
  16777238: '3GPP Gx (16777238)',
  16777251: '3GPP S6a (16777251)',
};

const DIAMETER_AVPS: Record<number, string> = {
  1: 'User-Name',
  27: 'Session-Timeout',
  257: 'Host-IP-Address',
  258: 'Auth-Application-Id',
  260: 'Vendor-Specific-Application-Id',
  263: 'Session-Id',
  264: 'Origin-Host',
  266: 'Vendor-Id',
  268: 'Result-Code',
  269: 'Product-Name',
  277: 'Auth-Session-State',
  278: 'Origin-State-Id',
  279: 'Failed-AVP',
  283: 'Destination-Realm',
  284: 'Proxy-Info',
  293: 'Destination-Host',
  296: 'Origin-Realm',
  297: 'Experimental-Result',
  415: 'CC-Request-Number',
  416: 'CC-Request-Type',
  437: 'CC-Total-Quota (grouped example)',
  443: 'Subscription-Id',
  456: 'Multiple-Services-Credit-Control',
};

const RESULT_CODES: Record<number, string> = {
  2001: 'DIAMETER_SUCCESS (2001)',
  2002: 'DIAMETER_LIMITED_SUCCESS (2002)',
  3001: 'DIAMETER_COMMAND_UNSUPPORTED (3001)',
  3002: 'DIAMETER_UNABLE_TO_DELIVER (3002)',
  3003: 'DIAMETER_REALM_NOT_SERVED (3003)',
  3004: 'DIAMETER_TOO_BUSY (3004)',
  5001: 'DIAMETER_AVP_UNSUPPORTED (5001)',
  5002: 'DIAMETER_UNKNOWN_SESSION_ID (5002)',
  5003: 'DIAMETER_AUTHORIZATION_REJECTED (5003)',
};

// 标准分组 AVP: 值为嵌套 AVP 流, 支持递归解码
const GROUPED_AVPS: Record<number, boolean> = {
  260: true, // Vendor-Specific-Application-Id
  279: true, // Failed-AVP
  284: true, // Proxy-Info
  297: true, // Experimental-Result
  437: true, // (Grouped)
  443: true, // Subscription-Id
  456: true, // Multiple-Services-Credit-Control
};

const MAX_GROUP_DEPTH = 8;

function readU32(bytes: Uint8Array, pos: number): number {
  return (((bytes[pos] ?? 0) << 24) | ((bytes[pos + 1] ?? 0) << 16) | ((bytes[pos + 2] ?? 0) << 8) | (bytes[pos + 3] ?? 0)) >>> 0;
}

/** 读取 AVP 流 (含分组 AVP 递归), 返回字段列表 */
function parseAvpStream(reader: PacketReader, endOffset: number, depth: number): ParsedField[] {
  const out: ParsedField[] = [];
  const streamEnd = Math.min(endOffset, reader.baseOffset + reader.length);
  while (reader.absoluteOffset < streamEnd && streamEnd - reader.absoluteOffset >= 8 && reader.remaining >= 8) {
    const avpStart = reader.absoluteOffset;
    const avpCode = reader.readUint32();
    const avpFlags = reader.readUint8();
    const avpLen = reader.readUint24();

    const isVendor = (avpFlags & 0x80) !== 0;
    const isMandatory = (avpFlags & 0x40) !== 0;
    const isProtected = (avpFlags & 0x20) !== 0;

    let headerSize = 8;
    let vendorId = 0;

    if (isVendor) {
      if (reader.remaining < 4 || streamEnd - reader.absoluteOffset < 4) break;
      vendorId = reader.readUint32();
      headerSize = 12;
    }

    if (avpLen < headerSize) {
      // 非法 AVP 长度, 按 4 字节对齐跳过已读头部后终止
      break;
    }

    const dataLen = avpLen - headerSize;
    const dataAvail = Math.max(0, Math.min(streamEnd - reader.absoluteOffset, reader.remaining));
    const actualDataLen = Math.min(dataLen, dataAvail);
    const valOffset = reader.absoluteOffset;
    const valBytes = reader.readBytes(actualDataLen);

    // Skip padding (pad to multiple of 4 bytes)
    const padding = (4 - (avpLen % 4)) % 4;
    if (padding > 0) {
      const padAvail = Math.max(0, Math.min(streamEnd - reader.absoluteOffset, reader.remaining));
      const padToSkip = Math.min(padding, padAvail);
      if (padToSkip > 0) reader.skip(padToSkip);
    }

    const avpName = DIAMETER_AVPS[avpCode] || `AVP (${avpCode})`;
    let displayVal = bytesToHex(valBytes);

    const itemChildren: ParsedField[] = [
      { name: 'AVP Code', value: avpCode, displayValue: `${avpCode} (${avpName})`, offset: avpStart, length: 4 },
      {
        name: 'AVP Flags',
        value: avpFlags,
        displayValue: `${toHex(avpFlags, 2)} (Vendor:${isVendor ? 1 : 0}, Mand:${isMandatory ? 1 : 0}, Prot:${isProtected ? 1 : 0})`,
        offset: avpStart + 4,
        length: 1,
      },
      { name: 'AVP Length', value: avpLen, displayValue: `${avpLen} bytes`, offset: avpStart + 5, length: 3 },
    ];

    if (isVendor) {
      itemChildren.push({ name: 'Vendor-ID', value: vendorId, displayValue: `${vendorId}`, offset: avpStart + 8, length: 4 });
    }

    const isGrouped = (GROUPED_AVPS[avpCode] ?? false) && depth < MAX_GROUP_DEPTH && valBytes.length >= 8;

    if (!isGrouped) {
      switch (avpCode) {
        case 1: // User-Name
        case 263: // Session-Id
        case 264: // Origin-Host
        case 269: // Product-Name
        case 283: // Destination-Realm
        case 293: // Destination-Host
        case 296: { // Origin-Realm
          displayVal = bytesToString(valBytes);
          itemChildren.push({ name: 'Value', value: displayVal, displayValue: displayVal, offset: valOffset, length: actualDataLen });
          break;
        }

        case 268: { // Result-Code: 使用 >>> 0 修正符号位
          if (valBytes.length === 4) {
            const rcode = readU32(valBytes, 0);
            displayVal = RESULT_CODES[rcode] || `${rcode}`;
            itemChildren.push({ name: 'Result-Code', value: rcode, displayValue: displayVal, offset: valOffset, length: 4 });
          }
          break;
        }

        case 257: { // Host-IP-Address
          if (valBytes.length >= 2) {
            const family = ((valBytes[0] ?? 0) << 8) | (valBytes[1] ?? 0);
            const ipData = valBytes.subarray(2);
            if (family === 1 && ipData.length === 4) displayVal = `IPv4: ${bytesToIPv4(ipData)}`;
            else if (family === 2 && ipData.length === 16) displayVal = `IPv6: ${bytesToIPv6(ipData)}`;
            itemChildren.push({ name: 'IP Address', value: displayVal, displayValue: displayVal, offset: valOffset, length: actualDataLen });
          }
          break;
        }

        case 258: // Auth-Application-Id
        case 266: // Vendor-Id
        case 27: // Session-Timeout
        case 278: // Origin-State-Id
        case 415: { // CC-Request-Number
          if (valBytes.length === 4) {
            const num = readU32(valBytes, 0);
            displayVal = `${num}`;
            itemChildren.push({ name: 'Value', value: num, displayValue: `${num}`, offset: valOffset, length: 4 });
          }
          break;
        }

        case 277: { // Auth-Session-State: 使用 >>> 0 修正符号位
          if (valBytes.length === 4) {
            const stateNum = readU32(valBytes, 0);
            displayVal = stateNum === 0 ? 'STATE_MAINTAINED (0)' : stateNum === 1 ? 'NO_STATE_MAINTAINED (1)' : `${stateNum}`;
            itemChildren.push({ name: 'Auth-Session-State', value: stateNum, displayValue: displayVal, offset: valOffset, length: 4 });
          }
          break;
        }

        case 416: { // CC-Request-Type: 使用 >>> 0 修正符号位
          if (valBytes.length === 4) {
            const ccType = readU32(valBytes, 0);
            const ccNames: Record<number, string> = { 1: 'INITIAL_REQUEST (1)', 2: 'UPDATE_REQUEST (2)', 3: 'TERMINATION_REQUEST (3)', 4: 'EVENT_REQUEST (4)' };
            displayVal = ccNames[ccType] || `${ccType}`;
            itemChildren.push({ name: 'CC-Request-Type', value: ccType, displayValue: displayVal, offset: valOffset, length: 4 });
          }
          break;
        }

        default:
          itemChildren.push({ name: 'AVP Data', value: displayVal, displayValue: displayVal, offset: valOffset, length: actualDataLen });
          break;
      }
    } else {
      // 分组 AVP: 在值字节上建子 Reader 递归解析嵌套 AVP
      const subReader = new PacketReader(valBytes, valOffset);
      const nested = parseAvpStream(subReader, valOffset + valBytes.length, depth + 1);
      displayVal = `${nested.length} nested AVP(s)`;
      itemChildren.push(...nested);
    }

    out.push({
      name: `AVP: ${avpName}`,
      value: displayVal,
      displayValue: `${avpName}: ${displayVal}`,
      offset: avpStart,
      length: reader.absoluteOffset - avpStart,
      children: itemChildren,
    });
  }
  return out;
}

export function parseDiameter(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 20) return null;

  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  // Byte 0: Version
  const verOff = reader.absoluteOffset;
  const version = reader.readUint8();
  fields.push({
    name: 'Version',
    value: version,
    displayValue: `${version}`,
    offset: verOff,
    length: 1,
  });

  // Bytes 1-3: Message Length
  const lenOff = reader.absoluteOffset;
  const msgLength = reader.readUint24();
  fields.push({
    name: 'Message Length',
    value: msgLength,
    displayValue: `${msgLength} bytes`,
    offset: lenOff,
    length: 3,
  });

  // Byte 4: Command Flags
  const flagsOff = reader.absoluteOffset;
  const flags = reader.readUint8();
  const isRequest = (flags & 0x80) !== 0;
  const isProxiable = (flags & 0x40) !== 0;
  const isError = (flags & 0x20) !== 0;
  const isRetransmit = (flags & 0x10) !== 0;

  const flagNames: string[] = [];
  flagNames.push(isRequest ? 'Request' : 'Answer');
  if (isProxiable) flagNames.push('Proxiable');
  if (isError) flagNames.push('Error');
  if (isRetransmit) flagNames.push('Re-transmitted');

  fields.push({
    name: 'Command Flags',
    value: flags,
    displayValue: `${toHex(flags, 2)} (${flagNames.join(', ')})`,
    offset: flagsOff,
    length: 1,
    children: [
      { name: 'Request (R)', value: isRequest, displayValue: isRequest ? 'Request (1)' : 'Answer (0)', offset: flagsOff, length: 1, bitOffset: 0, bitLength: 1 },
      { name: 'Proxiable (P)', value: isProxiable, displayValue: isProxiable ? 'Proxiable (1)' : 'Not proxiable (0)', offset: flagsOff, length: 1, bitOffset: 1, bitLength: 1 },
      { name: 'Error (E)', value: isError, displayValue: isError ? 'Error (1)' : 'No error (0)', offset: flagsOff, length: 1, bitOffset: 2, bitLength: 1 },
      { name: 'Re-transmitted (T)', value: isRetransmit, displayValue: isRetransmit ? 'Potentially retransmitted (1)' : 'Original (0)', offset: flagsOff, length: 1, bitOffset: 3, bitLength: 1 },
    ],
  });

  // Bytes 5-7: Command Code
  const cmdOff = reader.absoluteOffset;
  const cmdCode = reader.readUint24();
  const cmdBaseName = DIAMETER_COMMANDS[cmdCode] || `Command Code ${cmdCode}`;
  const cmdFullName = isRequest ? `${cmdBaseName}-Request` : `${cmdBaseName}-Answer`;

  fields.push({
    name: 'Command Code',
    value: cmdCode,
    displayValue: `${cmdFullName} (${cmdCode})`,
    offset: cmdOff,
    length: 3,
  });

  // Bytes 8-11: Application-ID
  const appOff = reader.absoluteOffset;
  const appId = reader.readUint32();
  const appName = DIAMETER_APPS[appId] || `Application ${appId}`;
  fields.push({
    name: 'Application-ID',
    value: appId,
    displayValue: appName,
    offset: appOff,
    length: 4,
  });

  // Bytes 12-15: Hop-by-Hop Identifier
  const hbhOff = reader.absoluteOffset;
  const hbhId = reader.readUint32();
  fields.push({
    name: 'Hop-by-Hop Identifier',
    value: hbhId,
    displayValue: toHex(hbhId, 8),
    offset: hbhOff,
    length: 4,
  });

  // Bytes 16-19: End-to-End Identifier
  const e2eOff = reader.absoluteOffset;
  const e2eId = reader.readUint32();
  fields.push({
    name: 'End-to-End Identifier',
    value: e2eId,
    displayValue: toHex(e2eId, 8),
    offset: e2eOff,
    length: 4,
  });

  // Parse AVPs (含分组 AVP 递归)
  const msgEnd = Math.min(startOffset + msgLength, reader.baseOffset + reader.length);
  const avpFields = parseAvpStream(reader, msgEnd, 0);
  fields.push(...avpFields);

  const totalLength = reader.absoluteOffset - startOffset;

  return {
    id: `diameter_${startOffset}`,
    protocol: 'Diameter',
    layerCategory: 'Application',
    summary: `Diameter Protocol, ${cmdFullName}, App: ${appName.split(' ')[0]}, HBH: ${toHex(hbhId, 8)}, E2E: ${toHex(e2eId, 8)}`,
    headerLength: totalLength,
    offset: startOffset,
    length: totalLength,
    fields,
    payload: null,
    color: '#3b82f6',
    docKey: 'cd_feature_diameter_message_format',
  };
}

// 注册协议: TCP 3868 + SCTP PPID 46 (不再注册 UDP 3868, Diameter 不使用 UDP)
registry.register('Diameter', parseDiameter, ['diameter-base', 'diameter-rfc6733']);
registry.registerTcpPort(3868, 'diameter');
registry.registerSctpPpid(46, 'diameter');
