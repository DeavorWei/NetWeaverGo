// frontend/src/features/packet-decoder/parsers/application/rip.ts
import type { ParsedLayer, ParseContext, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToString, toHex } from '../../engine/utils';

const RIP_COMMANDS: Record<number, string> = {
  1: 'Request (1)',
  2: 'Response (2)',
};

const RIP_AUTH_TYPES: Record<number, string> = {
  1: 'MD5 Digest Trailer (1)',
  2: 'Simple Password (2)',
  3: 'Keyed MD5 (3)',
};

export function parseRIP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) return null;

  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  // Command (1B)
  const cmdOff = reader.absoluteOffset;
  const cmd = reader.readUint8();
  const cmdName = RIP_COMMANDS[cmd] || `Command ${cmd}`;
  fields.push({
    name: 'Command',
    value: cmd,
    displayValue: cmdName,
    offset: cmdOff,
    length: 1,
  });

  // Version (1B)
  const verOff = reader.absoluteOffset;
  const version = reader.readUint8();
  const isRipng = context.srcPort === 521 || context.dstPort === 521 || context.metadata?.initialProtocol === 'ripng';
  const protoName = isRipng ? 'RIPng' : version === 1 ? 'RIPv1' : 'RIPv2';

  fields.push({
    name: 'Version',
    value: version,
    displayValue: `${protoName} (Version ${version})`,
    offset: verOff,
    length: 1,
  });

  // Zero / Routing Domain (2B)
  const domainOff = reader.absoluteOffset;
  const domain = reader.readUint16();
  fields.push({
    name: isRipng ? 'Reserved' : 'Routing Domain / Zero',
    value: domain,
    displayValue: toHex(domain, 4),
    offset: domainOff,
    length: 2,
  });

  // Route Table Entries (RTEs)
  const rteChildren: ParsedField[] = [];
  const rteSummaries: string[] = [];

  if (isRipng) {
    // RIPng Entries (20 bytes each)
    let curNextHop = '::';
    while (reader.remaining >= 20) {
      const rteStart = reader.absoluteOffset;
      const prefix = reader.readIPv6();
      const routeTag = reader.readUint16();
      const prefixLen = reader.readUint8();
      const metric = reader.readUint8();

      if (metric === 0xff) {
        // Next Hop RTE: Prefix Length 位于 rteStart + 18, Metric (0xFF) 位于 rteStart + 19
        curNextHop = prefix;
        rteChildren.push({
          name: 'Next Hop RTE',
          value: prefix,
          displayValue: `Next Hop: ${prefix}`,
          offset: rteStart,
          length: 20,
          children: [
            { name: 'IPv6 Next Hop', value: prefix, displayValue: prefix, offset: rteStart, length: 16 },
            { name: 'Route Tag', value: routeTag, displayValue: toHex(routeTag, 4), offset: rteStart + 16, length: 2 },
            { name: 'Prefix Length', value: prefixLen, displayValue: `${prefixLen}`, offset: rteStart + 18, length: 1 },
            { name: 'Metric (0xFF = Next Hop)', value: metric, displayValue: '0xFF (Next Hop Indicator)', offset: rteStart + 19, length: 1 },
          ],
        });
      } else {
        // Standard RIPng RTE
        const rteStr = `${prefix}/${prefixLen} (Metric: ${metric})`;
        rteSummaries.push(rteStr);
        rteChildren.push({
          name: `Route: ${prefix}/${prefixLen}`,
          value: rteStr,
          displayValue: `${prefix}/${prefixLen}, Metric: ${metric}${curNextHop !== '::' ? `, NextHop: ${curNextHop}` : ''}`,
          offset: rteStart,
          length: 20,
          children: [
            { name: 'IPv6 Prefix', value: prefix, displayValue: prefix, offset: rteStart, length: 16 },
            { name: 'Route Tag', value: routeTag, displayValue: toHex(routeTag, 4), offset: rteStart + 16, length: 2 },
            { name: 'Prefix Length', value: prefixLen, displayValue: `${prefixLen}`, offset: rteStart + 18, length: 1 },
            { name: 'Metric', value: metric, displayValue: `${metric}`, offset: rteStart + 19, length: 1 },
          ],
        });
      }
    }
  } else {
    // RIPv1 / RIPv2 Entries (20 bytes each)
    while (reader.remaining >= 20) {
      const rteStart = reader.absoluteOffset;
      const afi = reader.readUint16();

      if (afi === 0xffff) {
        // RIPv2 Authentication Entry
        const authType = reader.readUint16();
        const authTypeName = RIP_AUTH_TYPES[authType] || `Auth Type ${authType}`;
        const authChildren: ParsedField[] = [
          { name: 'Address Family (Auth Marker)', value: afi, displayValue: '0xFFFF (Authentication)', offset: rteStart, length: 2 },
          { name: 'Authentication Type', value: authType, displayValue: authTypeName, offset: rteStart + 2, length: 2 },
        ];

        let authDisplay: string;
        let authEntryName = 'Authentication Entry';
        if (authType === 3) {
          // RIPv2 Keyed MD5 authentication header (RFC 2082 section 3.2):
          // Packet Len 2B + Key ID 1B + Auth Data Len 1B + Seq 4B + Reserved 8B.
          const packetLen = reader.readUint16();
          const keyId = reader.readUint8();
          const authDataLen = reader.readUint8();
          const seqNum = reader.readUint32();
          const reservedStart = reader.absoluteOffset;
          const reserved = reader.readBytes(8);
          authDisplay = `Keyed MD5 header, Seq: ${seqNum}, Key ID: ${keyId}, Auth Data Len: ${authDataLen}, Packet Len: ${packetLen}`;
          authChildren.push(
            { name: 'Packet Length', value: packetLen, displayValue: `${packetLen} bytes`, offset: rteStart + 4, length: 2 },
            { name: 'Key ID', value: keyId, displayValue: `${keyId}`, offset: rteStart + 6, length: 1 },
            { name: 'Auth Data Len', value: authDataLen, displayValue: `${authDataLen} bytes`, offset: rteStart + 7, length: 1 },
            { name: 'Sequence Number', value: seqNum, displayValue: `${seqNum}`, offset: rteStart + 8, length: 4 },
            { name: 'Reserved', value: bytesToHex(reserved), displayValue: `${reserved.length} bytes reserved (${bytesToHex(reserved)})`, offset: reservedStart, length: reserved.length }
          );
        } else if (authType === 1) {
          // RFC 2082 section 3.3: Keyed MD5 Authentication Trailer, carried
          // after the route entries as 0xFFFF + Auth Type 1 + 16B MD5 digest.
          const digestStart = reader.absoluteOffset;
          const digest = reader.readBytes(16);
          authDisplay = `MD5 Digest Trailer: ${bytesToHex(digest)}`;
          authEntryName = 'Authentication Trailer (MD5 Digest)';
          authChildren.push(
            { name: 'MD5 Digest (Trailer)', value: bytesToHex(digest), displayValue: bytesToHex(digest), offset: digestStart, length: digest.length }
          );
        } else {
          // Auth Type 2: Simple Password (16-byte password field).
          const pwStart = reader.absoluteOffset;
          const authData = reader.readBytes(16);
          authDisplay = bytesToString(authData).replace(/\0/g, '');
          authChildren.push({
            name: 'Authentication Data / Password',
            value: authDisplay,
            displayValue: authDisplay,
            offset: pwStart,
            length: authData.length,
          });
        }

        rteChildren.push({
          name: authEntryName,
          value: authDisplay,
          displayValue: `${authTypeName}: ${authDisplay}`,
          offset: rteStart,
          length: 20,
          children: authChildren,
        });
      } else {
        // Standard RTE
        const routeTag = reader.readUint16();
        const ip = reader.readIPv4();
        const mask = reader.readIPv4();
        const nextHop = reader.readIPv4();
        const metric = reader.readUint32();

        const rteStr = `${ip} (Metric: ${metric})`;
        rteSummaries.push(rteStr);

        rteChildren.push({
          name: `Route: ${ip}`,
          value: rteStr,
          displayValue: `${ip} / ${mask}, Metric: ${metric}, NextHop: ${nextHop}`,
          offset: rteStart,
          length: 20,
          children: [
            { name: 'Address Family Identifier', value: afi, displayValue: afi === 2 ? 'IPv4 (2)' : `${afi}`, offset: rteStart, length: 2 },
            { name: 'Route Tag', value: routeTag, displayValue: toHex(routeTag, 4), offset: rteStart + 2, length: 2 },
            { name: 'IP Address', value: ip, displayValue: ip, offset: rteStart + 4, length: 4 },
            { name: 'Subnet Mask', value: mask, displayValue: mask, offset: rteStart + 8, length: 4 },
            { name: 'Next Hop', value: nextHop, displayValue: nextHop, offset: rteStart + 12, length: 4 },
            { name: 'Metric', value: metric, displayValue: `${metric}`, offset: rteStart + 16, length: 4 },
          ],
        });
      }
    }
  }

  const firstRte = rteChildren[0];
  if (firstRte) {
    fields.push({
      name: 'Route Table Entries',
      value: `${rteChildren.length} routes`,
      displayValue: `${rteChildren.length} entries: ${rteSummaries.slice(0, 3).join(', ')}`,
      offset: firstRte.offset,
      length: reader.absoluteOffset - firstRte.offset,
      children: rteChildren,
    });
  }

  const totalLength = reader.absoluteOffset - startOffset;
  const routesSummaryStr = rteSummaries.length > 0 ? `: ${rteSummaries.slice(0, 2).join(', ')}` : '';

  return {
    id: `rip_${startOffset}`,
    protocol: protoName,
    layerCategory: 'Routing',
    summary: `${protoName} (${cmdName}), ${rteChildren.length} route entries${routesSummaryStr}`,
    headerLength: totalLength,
    offset: startOffset,
    length: totalLength,
    fields,
    payload: null,
    color: '#ca8a04',
    docKey: isRipng ? 'cd_feature_ripng_format' : 'cd_feature_rip_format',
  };
}

// 注册协议
registry.register('RIP', parseRIP, ['ripv1', 'ripv2', 'ripng', 'routing information protocol']);
registry.registerUdpPort(520, 'RIP');
registry.registerUdpPort(521, 'RIP'); // RIPng