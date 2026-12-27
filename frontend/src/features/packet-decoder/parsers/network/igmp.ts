// frontend/src/features/packet-decoder/parsers/network/igmp.ts
import type { ParsedLayer, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { calculateChecksum16, toHex } from '../../engine/utils';

export const IGMP_TYPES: Record<number, string> = {
  0x11: 'Membership Query',
  0x12: 'IGMPv1 Membership Report',
  0x16: 'IGMPv2 Membership Report',
  0x17: 'IGMPv2 Leave Group',
  0x22: 'IGMPv3 Membership Report',
  0x30: 'Multicast Router Advertisement',
  0x31: 'Multicast Router Solicitation',
  0x32: 'Multicast Router Termination',
};

export const IGMPV3_RECORD_TYPES: Record<number, string> = {
  1: 'MODE_IS_INCLUDE',
  2: 'MODE_IS_EXCLUDE',
  3: 'CHANGE_TO_INCLUDE_MODE',
  4: 'CHANGE_TO_EXCLUDE_MODE',
  5: 'ALLOW_NEW_SOURCES',
  6: 'BLOCK_OLD_SOURCES',
};

/**
 * RFC 3376 §4.1.1: Max Resp Code / QQIC >= 128 时按浮点编码解码
 * (mant | 0x10) << (exp + 3); Max Resp 单位 1/10 秒, QQIC 单位秒
 */
export function decodeIgmpFloat(code: number): number {
  const mant = (code & 0x0f) | 0x10;
  const exp = (code >> 4) & 0x07;
  return mant << (exp + 3);
}

function formatMaxRespTime(code: number): string {
  if (code < 128) return `${code / 10} sec (${code})`;
  const tenths = decodeIgmpFloat(code);
  return `${tenths / 10} sec (float encoded: ${toHex(code, 2)})`;
}

function formatQqic(code: number): string {
  if (code < 128) return `${code} seconds`;
  const secs = decodeIgmpFloat(code);
  return `${secs} seconds (float encoded: ${toHex(code, 2)})`;
}

export function parseIGMP(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 8) return null;

  const startOffset = reader.absoluteOffset;
  const rawBytes = reader.peekBytes(reader.remaining);
  const calculatedChecksum = calculateChecksum16(rawBytes);
  const isValidChecksum = calculatedChecksum === 0;

  // 1. Type
  const typeOffset = reader.absoluteOffset;
  const type = reader.readUint8();
  const typeName = IGMP_TYPES[type] || `Unknown Type (${toHex(type, 2)})`;

  reader.customField(
    'Type',
    type,
    `${typeName} (${toHex(type, 2)})`,
    typeOffset,
    1,
    {
      description: 'IGMP 报文类型',
    }
  );

  let summary = typeName;
  let version = 'IGMP';

  if (type === 0x11) {
    // Membership Query (v1, v2, or v3)
    const maxRespCode = reader.fieldUint8('Max Response Time', {
      displayValue: val => (val === 0 ? '0 (IGMPv1 Query)' : formatMaxRespTime(val)),
      description: '最大响应时间 (v2 以 1/10 秒为单位, v3 >= 128 时为 RFC 3376 浮点编码)',
    });
    reader.fieldUint16('Checksum', {
      displayValue: val => `${toHex(val, 4)} [${isValidChecksum ? 'Correct' : 'Validation: ' + toHex(calculatedChecksum, 4)}]`,
      description: 'IGMP 校验和 (覆盖整个 IGMP 报文)',
      tags: isValidChecksum ? ['Checksum OK'] : ['Checksum Error'],
      isError: !isValidChecksum,
    });
    const groupIp = reader.fieldIPv4('Multicast Address', '组播组 IPv4 地址 (0.0.0.0 表示通用查询 General Query)');

    if (reader.remaining >= 4) {
      // IGMPv3 Query
      version = 'IGMPv3';
      summary = groupIp === '0.0.0.0' ? 'IGMPv3 General Query' : `IGMPv3 Group-Specific Query for ${groupIp}`;

      const resvSQRV = reader.readUint8();
      const sFlag = (resvSQRV >> 3) & 0x01;
      const qrv = resvSQRV & 0x07;
      const qqic = reader.readUint8();
      const numSources = reader.readUint16();

      reader.customField(
        'IGMPv3 Query Parameters',
        numSources,
        `S=${sFlag}, QRV=${qrv}, QQIC=${formatQqic(qqic)}, Num Sources=${numSources}`,
        startOffset + 8,
        4,
        {
          children: [
            {
              name: 'Suppress Router-Side Processing (S)',
              value: sFlag,
              displayValue: sFlag ? '1 (Suppress)' : '0 (Normal)',
              offset: startOffset + 8,
              length: 1,
              bitOffset: 4,
              bitLength: 1,
            },
            {
              name: "Querier's Robustness Variable (QRV)",
              value: qrv,
              displayValue: `${qrv}`,
              offset: startOffset + 8,
              length: 1,
              bitOffset: 5,
              bitLength: 3,
            },
            {
              name: "Querier's Query Interval Code (QQIC)",
              value: qqic,
              displayValue: formatQqic(qqic),
              offset: startOffset + 9,
              length: 1,
            },
            {
              name: 'Number of Sources',
              value: numSources,
              displayValue: `${numSources}`,
              offset: startOffset + 10,
              length: 2,
            },
          ],
        }
      );

      const sourceList: ParsedField[] = [];
      for (let i = 0; i < numSources && reader.remaining >= 4; i++) {
        const srcOffset = reader.absoluteOffset;
        const srcIp = reader.readIPv4();
        sourceList.push({
          name: `Source Address[${i}]`,
          value: srcIp,
          displayValue: srcIp,
          offset: srcOffset,
          length: 4,
        });
      }

      if (sourceList.length > 0) {
        reader.customField('Source Addresses', numSources, `${sourceList.length} sources`, startOffset + 12, sourceList.length * 4, {
          children: sourceList,
        });
      }
    } else {
      // IGMPv1 or IGMPv2 Query
      if (maxRespCode === 0) {
        version = 'IGMPv1';
        summary = groupIp === '0.0.0.0' ? 'IGMPv1 General Query' : `IGMPv1 Query for ${groupIp}`;
      } else {
        version = 'IGMPv2';
        summary = groupIp === '0.0.0.0' ? `IGMPv2 General Query (Max Resp: ${maxRespCode / 10}s)` : `IGMPv2 Group-Specific Query for ${groupIp}`;
      }
    }
  } else if (type === 0x12) {
    // IGMPv1 Report
    version = 'IGMPv1';
    reader.fieldUint8('Unused');
    reader.fieldUint16('Checksum', {
      displayValue: val => `${toHex(val, 4)} [${isValidChecksum ? 'Correct' : 'Validation: ' + toHex(calculatedChecksum, 4)}]`,
      tags: isValidChecksum ? ['Checksum OK'] : ['Checksum Error'],
      isError: !isValidChecksum,
    });
    const groupIp = reader.fieldIPv4('Multicast Address');
    summary = `IGMPv1 Membership Report for ${groupIp}`;
  } else if (type === 0x16 || type === 0x17) {
    // IGMPv2 Report or Leave: 字节 1 在报告/离开报文中为保留位, 不是 Max Resp Time
    version = 'IGMPv2';
    reader.fieldUint8('Reserved / Unused', {
      displayValue: val => `${val} (${toHex(val, 2)})`,
      description: '报告/离开报文中该字段无意义, 发送方置 0',
    });
    reader.fieldUint16('Checksum', {
      displayValue: val => `${toHex(val, 4)} [${isValidChecksum ? 'Correct' : 'Validation: ' + toHex(calculatedChecksum, 4)}]`,
      tags: isValidChecksum ? ['Checksum OK'] : ['Checksum Error'],
      isError: !isValidChecksum,
    });
    const groupIp = reader.fieldIPv4('Multicast Address');
    summary = type === 0x16 ? `IGMPv2 Membership Report for ${groupIp}` : `IGMPv2 Leave Group ${groupIp}`;
  } else if (type === 0x22) {
    // IGMPv3 Report
    version = 'IGMPv3';
    reader.fieldUint8('Reserved');
    reader.fieldUint16('Checksum', {
      displayValue: val => `${toHex(val, 4)} [${isValidChecksum ? 'Correct' : 'Validation: ' + toHex(calculatedChecksum, 4)}]`,
      tags: isValidChecksum ? ['Checksum OK'] : ['Checksum Error'],
      isError: !isValidChecksum,
    });
    reader.fieldUint16('Reserved');
    const numRecords = reader.fieldUint16('Number of Group Records', {
      displayValue: val => `${val} record(s)`,
    });

    summary = `IGMPv3 Membership Report (${numRecords} records)`;

    const recordFields: ParsedField[] = [];
    for (let r = 0; r < numRecords && reader.remaining >= 8; r++) {
      const recStart = reader.absoluteOffset;
      const recType = reader.readUint8();
      const auxDataLen = reader.readUint8();
      const numSrc = reader.readUint16();
      const groupIp = reader.readIPv4();
      const recTypeName = IGMPV3_RECORD_TYPES[recType] || `Type ${recType}`;

      const recChildren: ParsedField[] = [
        {
          name: 'Record Type',
          value: recType,
          displayValue: `${recTypeName} (${recType})`,
          offset: recStart,
          length: 1,
        },
        {
          name: 'Aux Data Len',
          value: auxDataLen,
          displayValue: `${auxDataLen}`,
          offset: recStart + 1,
          length: 1,
        },
        {
          name: 'Number of Sources',
          value: numSrc,
          displayValue: `${numSrc}`,
          offset: recStart + 2,
          length: 2,
        },
        {
          name: 'Multicast Address',
          value: groupIp,
          displayValue: groupIp,
          offset: recStart + 4,
          length: 4,
        },
      ];

      for (let s = 0; s < numSrc && reader.remaining >= 4; s++) {
        const srcOff = reader.absoluteOffset;
        const srcIp = reader.readIPv4();
        recChildren.push({
          name: `Source[${s}]`,
          value: srcIp,
          displayValue: srcIp,
          offset: srcOff,
          length: 4,
        });
      }

      if (auxDataLen > 0) {
        const auxBytes = reader.readBytes(Math.min(auxDataLen * 4, reader.remaining));
        recChildren.push({
          name: 'Auxiliary Data',
          value: toHex(auxBytes.length, 2),
          displayValue: `${auxBytes.length} bytes`,
          offset: reader.absoluteOffset - auxBytes.length,
          length: auxBytes.length,
        });
      }

      const recTotalLen = reader.absoluteOffset - recStart;
      recordFields.push({
        name: `Group Record[${r}]`,
        value: groupIp,
        displayValue: `${recTypeName} ${groupIp} (${numSrc} sources)`,
        offset: recStart,
        length: recTotalLen,
        children: recChildren,
      });
    }

    const firstRecord = recordFields[0];
    if (firstRecord) {
      reader.customField('Group Records', numRecords, `${recordFields.length} records`, firstRecord.offset, recordFields.reduce((acc, f) => acc + f.length, 0), {
        children: recordFields,
      });
    }
  }

  let docKey = 'cd_feature_igmp_message';
  if (type === 0x11) {
    docKey = version === 'IGMPv3' ? 'cd_feature_igmpv3_query' : version === 'IGMPv2' ? 'cd_feature_igmpv2_message' : 'cd_feature_igmpv1_message';
  } else if (type === 0x12) {
    docKey = 'cd_feature_igmpv1_message';
  } else if (type === 0x16 || type === 0x17) {
    docKey = 'cd_feature_igmpv2_message';
  } else if (type === 0x22) {
    docKey = 'cd_feature_igmpv3_report';
  }

  return {
    id: `layer_igmp_${startOffset}`,
    protocol: version,
    layerCategory: 'Network',
    summary: `${summary}`,
    headerLength: rawBytes.length,
    offset: startOffset,
    length: rawBytes.length,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    color: '#10b981',
    docKey,
  };
}

// 注册 IGMP
registry.register('igmp', parseIGMP, ['igmpv1', 'igmpv2', 'igmpv3']);
registry.registerIpProto(2, 'igmp');