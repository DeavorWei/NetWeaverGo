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
        displayValue: `Inner IPv${ipVer} datagram`,
        offset: startOffset,
        length: payload.length,
      },
    ],
    payload,
    payloadOffset: startOffset,
    nextProtocol,
    color: '#0ea5e9',
    // IP-in-IP (protocol 4) keeps the IP-in-IP doc; 6to4 is IPv6-in-IPv4
    // (protocol 41) and is linked from the IPv6 parser's cd_feature_6to4_message_format.
    docKey: 'cd_feature_ipinip_message_format',
  };
}

// 注册 IP-in-IP
registry.register('ipinip', parseIPinIP, ['ip-in-ip', 'ipip']);
registry.registerIpProto(4, 'ipinip');
