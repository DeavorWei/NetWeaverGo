// frontend/src/features/packet-decoder/parsers/network/vrrp.ts
import type { ParsedLayer, ParseContext, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import {
  bytesToHex,
  bytesToString,
  calculateChecksum16,
  calculateIPv6PseudoChecksum,
  toHex,
} from '../../engine/utils';

export const VRRP_AUTH_TYPES: Record<number, string> = {
  0: 'No Authentication',
  1: 'Reserved',
  2: 'Reserved',
};

export function parseVRRP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 8) return null;

  // RFC 5798 §5.2.1: Type must be 1 (Advertisement); other types are discarded.
  const peek = reader.peekUint8();
  const peekVersion = peek >> 4;
  const peekType = peek & 0x0f;
  if ((peekVersion !== 2 && peekVersion !== 3) || peekType !== 1) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const rawBytes = reader.peekBytes(reader.remaining);
  const verType = reader.readUint8();
  const version = verType >> 4;
  const type = verType & 0x0f;

  const warnings: string[] = [];

  reader.customField(
    'Version & Type',
    verType,
    `VRRPv${version}, Type: ${type === 1 ? 'Advertisement (1)' : type}`,
    startOffset,
    1,
    {
      description: 'VRRP 版本与报文类型 (1 为通告 Advertisement)',
      children: [
        { name: 'Version', value: version, displayValue: `VRRPv${version} (${version})`, offset: startOffset, length: 1, bitOffset: 0, bitLength: 4 },
        { name: 'Type', value: type, displayValue: type === 1 ? 'Advertisement (1)' : `${type}`, offset: startOffset, length: 1, bitOffset: 4, bitLength: 4 },
      ],
    }
  );

  const vrid = reader.fieldUint8('Virtual Router ID (VRID)', {
    displayValue: val => `${val} (${toHex(val, 2)})`,
    description: '虚拟路由器标识 VRID (1-255)',
  });

  const priority = reader.fieldUint8('Priority', {
    displayValue: val => (val === 255 ? '255 (Address Owner)' : val === 0 ? '0 (Stop/Relinquish Master)' : `${val} (Backup/Master)`),
    description: '路由器优先级 (255 为 IP 地址拥有者 Master)',
  });

  const countAddrs = reader.fieldUint8('Count IP Addrs', {
    displayValue: val => `${val} IP address(es)`,
  });

  let adverIntDisplay: string;
  let authType = 0;

  if (version === 2) {
    authType = reader.fieldUint8('Auth Type', {
      displayValue: val => `${VRRP_AUTH_TYPES[val] || 'Unknown'} (${val})`,
    });
    if (authType !== 0 && authType !== 1 && authType !== 2) {
      const authField = reader.fields[reader.fields.length - 1];
      if (authField) {
        authField.tags = [...(authField.tags ?? []), 'Unknown Auth Type'];
        authField.isError = true;
      }
      warnings.push(`Unknown VRRPv2 Auth Type ${authType}`);
    }
    const adverInt = reader.fieldUint8('Advertisement Interval', {
      displayValue: val => `${val} second(s)`,
    });
    adverIntDisplay = `${adverInt}s`;
  } else {
    // VRRPv3: Reserved (4 bits) + Max Adver Int (12 bits, 厘秒)
    const rsvdAdverOffset = reader.absoluteOffset;
    const rsvdAdver = reader.readUint16();
    const rsvdBits = (rsvdAdver >> 12) & 0x0f;
    const maxAdverInt = rsvdAdver & 0x0fff; // 12 bits in centiseconds
    reader.customField(
      'Reserved + Max Adver Int',
      maxAdverInt,
      `${maxAdverInt / 100} seconds (${maxAdverInt} centiseconds)`,
      rsvdAdverOffset,
      2,
      {
        description: '通告时间间隔 (以 10 毫秒 / 厘秒为单位)',
        children: [
          { name: 'Reserved', value: rsvdBits, displayValue: `${rsvdBits} (${toHex(rsvdBits, 2)})`, description: '实际保留位值 (发送方必须置 0)', offset: rsvdAdverOffset, length: 2, bitOffset: 0, bitLength: 4 },
          { name: 'Max Adver Int', value: maxAdverInt, displayValue: `${maxAdverInt / 100}s`, offset: rsvdAdverOffset, length: 2, bitOffset: 4, bitLength: 12 },
        ],
      }
    );
    adverIntDisplay = `${maxAdverInt / 100}s`;
  }

  // 校验和 (RFC 5798 §5.2.8): v2 与 v3 over IPv4 仅覆盖 VRRP 报文本身；
  // 只有 v3 over IPv6 才包含 IPv6 伪首部。
  const checksumOffset = reader.absoluteOffset;
  const checksum = reader.readUint16();
  // VRRPv3 has no length/auth fields; remaining bytes are the address list:
  // 16B per address for IPv6 vs 4B per address for IPv4.
  const standaloneV6 = version === 3 && countAddrs > 0 && reader.remaining === countAddrs * 16;
  const isIPv6Context = context.ipVersion === 6;
  let checksumDisplay = toHex(checksum, 4);
  let checksumError = false;
  let checksumVerified = false;
  if (version === 2 || (version === 3 && !isIPv6Context && !standaloneV6)) {
    const calc = calculateChecksum16(rawBytes);
    const isValid = calc === 0;
    checksumDisplay = `${toHex(checksum, 4)} [${isValid ? 'Correct' : 'Validation: ' + toHex(calc, 4)}]`;
    checksumError = !isValid;
    checksumVerified = true;
  } else if (isIPv6Context && context.srcIpBytes && context.dstIpBytes) {
    const calc = calculateIPv6PseudoChecksum(context.srcIpBytes, context.dstIpBytes, 112, rawBytes);
    const isValid = calc === 0;
    checksumDisplay = `${toHex(checksum, 4)} [${isValid ? 'Correct' : 'Validation: ' + toHex(calc, 4)}] (pseudo-header)`;
    checksumError = !isValid;
    checksumVerified = true;
  }

  reader.customField('Checksum', checksum, checksumDisplay, checksumOffset, 2, {
    description: 'VRRP 校验和',
    tags: checksumVerified ? (checksumError ? ['Checksum Error'] : ['Checksum OK']) : undefined,
    isError: checksumVerified ? checksumError : undefined,
  });

  // IPv6 独立判定: 优先上下文, 否则按剩余长度与地址数量匹配 (VRRPv3 无长度字段)
  const isIPv6 = isIPv6Context || standaloneV6;

  const ipList: ParsedField[] = [];
  for (let i = 0; i < countAddrs && reader.remaining >= (isIPv6 ? 16 : 4); i++) {
    const ipOff = reader.absoluteOffset;
    const ipAddr = isIPv6 ? reader.readIPv6() : reader.readIPv4();
    ipList.push({
      name: `IP Address[${i}]`,
      value: ipAddr,
      displayValue: ipAddr,
      offset: ipOff,
      length: isIPv6 ? 16 : 4,
    });
  }

  const firstIp = ipList[0];
  if (firstIp) {
    reader.customField('Virtual IP Addresses', ipList.length, `${ipList.length} address(es)`, firstIp.offset, ipList.reduce((acc, ip) => acc + ip.length, 0), {
      children: ipList,
    });
  }

  // VRRPv2 Auth Data (8 bytes): 显示真实字节内容, 不再使用硬编码 toHex(8, 2)
  if (version === 2 && reader.remaining >= 8) {
    const authDataOff = reader.absoluteOffset;
    const authBytes = reader.readBytes(8);
    const authStr = authType === 1 ? bytesToString(authBytes).replace(/\0/g, '') : bytesToHex(authBytes);
    reader.customField('Authentication Data', bytesToHex(authBytes), '"' + authStr + '"', authDataOff, 8, {
      description: authType === 1 ? '简单文本口令 (8 字节, 补零)' : '认证数据 (8 字节, 显示实际内容)',
    });
  }

  const summary = `VRRPv${version} Advertisement, VRID: ${vrid}, Priority: ${priority}, Int: ${adverIntDisplay}${standaloneV6 ? ', IPv6 (detected by length)' : ''}`;
  const totalLen = reader.absoluteOffset - startOffset;

  return {
    id: `layer_vrrp_${startOffset}`,
    protocol: `VRRPv${version}`,
    layerCategory: 'Network',
    summary,
    headerLength: totalLen,
    offset: startOffset,
    length: totalLen,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    color: '#e11d48',
    docKey: 'cd_feature_vrrp_message_format',
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

// 注册 VRRP
registry.register('vrrp', parseVRRP, ['vrrpv2', 'vrrpv3']);
registry.registerIpProto(112, 'vrrp');
