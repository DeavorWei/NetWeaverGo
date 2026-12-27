// frontend/src/features/packet-decoder/parsers/network/ipInIp.ts
import type { ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';

export function parseIPinIP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 1) return null;

  const startOffset = reader.absoluteOffset;
  const ipVer = reader.peekUint8() >> 4;

  let nextProtocol: ProtocolRef | string | null = null;
  if (ipVer === 4) {
    nextProtocol = 'ipv4';
  } else if (ipVer === 6) {
    nextProtocol = 'ipv6';
  }

  const payload = reader.readRemaining();

  // 外层 IP 版本来自上下文, 摘要区分 IPv4-in-IPv4 / IPv6-in-IPv4 / IPv4-in-IPv6 等
  const outerVer = context.ipVersion === 6 ? 6 : 4;
  const innerName = ipVer === 4 ? 'IPv4' : ipVer === 6 ? 'IPv6' : 'Unknown';
  const summary = `${innerName}-in-IPv${outerVer}`;

  // 6to4 检测: 内层 IPv6 源/目的前缀 2002::/16 (源地址偏移 8..9, 目的地址偏移 24..25)
  const is6to4 =
    ipVer === 6 &&
    payload.length >= 26 &&
    ((payload[8] === 0x20 && payload[9] === 0x02) || (payload[24] === 0x20 && payload[25] === 0x02));

  return {
    id: `layer_ipinip_${startOffset}`,
    protocol: 'IP-in-IP',
    layerCategory: 'Network',
    summary: `IP in IP Tunnel (${summary}, Inner IPv${ipVer} datagram)`,
    headerLength: 0,
    offset: startOffset,
    length: payload.length,
    fields: [
      {
        name: 'Encapsulation',
        value: summary,
        displayValue: `Inner IPv${ipVer} datagram${is6to4 ? ' (6to4 2002::/16)' : ''}`,
        offset: startOffset,
        length: payload.length,
      },
    ],
    payload,
    payloadOffset: startOffset,
    nextProtocol,
    color: '#0ea5e9',
    docKey: is6to4 ? 'cd_feature_6to4_message_format' : 'cd_feature_ipinip_message_format',
  };
}

// 注册 IP-in-IP
registry.register('ipinip', parseIPinIP, ['ip-in-ip', 'ipip']);
registry.registerIpProto(4, 'ipinip');