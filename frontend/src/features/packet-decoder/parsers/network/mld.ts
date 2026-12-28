// frontend/src/features/packet-decoder/parsers/network/mld.ts
import type { ParsedLayer, ParseContext, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { calculateChecksum16, toHex } from '../../engine/utils';
import { IGMPV3_RECORD_TYPES } from './igmp';

/**
 * RFC 3810 §5.1.15/§5.1.10: Max Resp Code >= 32768 与 QQIC >= 128 的浮点编码
 */
export function decodeMldMaxResp(code: number): number {
  if (code < 32768) return code;
  const mant = (code & 0x0fff) | 0x1000;
  const exp = (code >> 12) & 0x07;
  return mant << (exp + 3);
}

export function decodeMldQqic(code: number): number {
  if (code < 128) return code;
  const mant = (code & 0x0f) | 0x10;
  const exp = (code >> 4) & 0x07;
  return mant << (exp + 3);
}

/** 组装 ICMPv6 伪首部 + 报文, 供 calculateChecksum16 校验 */
function buildPseudo(srcIp: Uint8Array, dstIp: Uint8Array, payload: Uint8Array): Uint8Array {
  const pseudo = new Uint8Array(40 + payload.length);
  pseudo.set(srcIp.subarray(0, 16), 0);
  pseudo.set(dstIp.subarray(0, 16), 16);
  const len = payload.length;
  pseudo[32] = (len >>> 24) & 0xff;
  pseudo[33] = (len >>> 16) & 0xff;
  pseudo[34] = (len >>> 8) & 0xff;
  pseudo[35] = len & 0xff;
  pseudo[39] = 58; // Next Header: ICMPv6 (MLD 承载于其中)
  pseudo.set(payload, 40);
  return pseudo;
}

export function parseMLD(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) return null;

  const startOffset = reader.absoluteOffset;
  const rawBytes = reader.peekBytes(reader.remaining);

  const type = reader.fieldUint8('Type', {
    displayValue: val => {
      switch (val) {
        case 130: return 'Multicast Listener Query (130)';
        case 131: return 'MLDv1 Multicast Listener Report (131)';
        case 132: return 'MLDv1 Multicast Listener Done (132)';
        case 143: return 'MLDv2 Multicast Listener Report (143)';
        default: return `MLD Type ${val}`;
      }
    },
  });

  reader.fieldUint8('Code');
  reader.fieldUint16('Checksum', {
    displayValue: val => {
      if (context.srcIpBytes && context.dstIpBytes) {
        const calc = calculateChecksum16(buildPseudo(context.srcIpBytes, context.dstIpBytes, rawBytes));
        const isValid = calc === 0;
        return `${toHex(val, 4)} [${isValid ? 'Correct' : 'Validation: ' + toHex(calc, 4)}] (pseudo-header verified)`;
      }
      return toHex(val, 4);
    },
    description: 'MLD 校验和 (覆盖 ICMPv6 伪首部及整个 MLD 报文)',
    isError: context.srcIpBytes !== undefined && context.dstIpBytes !== undefined
      ? calculateChecksum16(buildPseudo(context.srcIpBytes, context.dstIpBytes, rawBytes)) !== 0
      : undefined,
  });

  let version = 'MLD';
  let summary = `MLD Type ${type}`;
  let truncated = false;
  const warnings: string[] = [];

  if (type === 130) {
    // MLD Query (v1 or v2): Max Resp Code + Reserved + Multicast Address 共 20 字节, 严格校界
    if (reader.remaining < 20) {
      summary = `MLD Query (truncated, ${reader.remaining + 4} bytes captured)`;
      reader.readRemaining();
    } else {
      // Decide MLDv1 vs MLDv2 before decoding the Maximum Response field:
      // MLDv2 Query is 28+ bytes (v2 parameters follow the 24-byte v1 body);
      // MLDv1 Query is exactly 24 bytes and uses plain milliseconds, even when
      // the 16-bit value is >= 0x8000.
      const isMldV2Query = reader.remaining >= 24;
      reader.fieldUint16('Maximum Response Code/Delay', {
        displayValue: val => isMldV2Query
          ? `${decodeMldMaxResp(val)} ms (${toHex(val, 4)}${val >= 32768 ? ', RFC 3810 float encoded' : ''})`
          : `${val} ms (${toHex(val, 4)}, MLDv1 plain milliseconds)`,
        description: isMldV2Query
          ? 'MLDv2 最大响应码 (>= 32768 时为 RFC 3810 浮点编码)'
          : 'MLDv1 最大响应延迟 (普通毫秒值, 0-65535)',
      });
      reader.fieldUint16('Reserved');
      const groupIp = reader.fieldIPv6('Multicast Address', '组播 IPv6 地址 (:: 为通用查询)');

      if (reader.remaining >= 4) {
        // MLDv2 Query
        version = 'MLDv2';

        const resvSQRV = reader.readUint8();
        const resv = (resvSQRV >>> 4) & 0x0f;
        const sFlag = (resvSQRV >> 3) & 0x01;
        const qrv = resvSQRV & 0x07;
        const qqic = reader.readUint8();
        const numSources = reader.readUint16();
        summary = groupIp === '::'
          ? 'MLDv2 General Query'
          : numSources > 0
            ? `MLDv2 Group-and-Source-Specific Query for ${groupIp}`
            : `MLDv2 Query for ${groupIp}`;

        reader.customField(
          'MLDv2 Query Parameters',
          numSources,
          `S=${sFlag}, QRV=${qrv}, QQIC=${decodeMldQqic(qqic)}s${qqic >= 128 ? ' (float encoded)' : ''}, Sources=${numSources}`,
          startOffset + 24,
          4,
          {
            children: [
              {
                name: 'Resv',
                value: resv,
                displayValue: `${resv}`,
                offset: startOffset + 24,
                length: 1,
                bitOffset: 0,
                bitLength: 4,
              },
              {
                name: 'Suppress Router-Side Processing (S)',
                value: sFlag,
                displayValue: `${sFlag}`,
                offset: startOffset + 24,
                length: 1,
                bitOffset: 4,
                bitLength: 1,
              },
              {
                name: "Querier's Robustness Variable (QRV)",
                value: qrv,
                displayValue: `${qrv}`,
                offset: startOffset + 24,
                length: 1,
                bitOffset: 5,
                bitLength: 3,
              },
              {
                name: "Querier's Query Interval Code (QQIC)",
                value: qqic,
                displayValue: `${decodeMldQqic(qqic)} seconds`,
                offset: startOffset + 25,
                length: 1,
              },
              {
                name: 'Number of Sources',
                value: numSources,
                displayValue: `${numSources}`,
                offset: startOffset + 26,
                length: 2,
              },
            ],
          }
        );

        const sourceList: ParsedField[] = [];
        for (let i = 0; i < numSources && reader.remaining >= 16; i++) {
          const srcOff = reader.absoluteOffset;
          const srcIp = reader.readIPv6();
          sourceList.push({
            name: `Source Address[${i}]`,
            value: srcIp,
            displayValue: srcIp,
            offset: srcOff,
            length: 16,
          });
        }

        if (sourceList.length > 0) {
          reader.customField('Source Addresses', numSources, `${sourceList.length} sources`, startOffset + 28, sourceList.length * 16, {
            children: sourceList,
          });
        }
      } else {
        version = 'MLDv1';
        summary = groupIp === '::' ? 'MLDv1 General Query' : `MLDv1 Query for ${groupIp}`;
      }
    }
  } else if (type === 131 || type === 132) {
    // MLDv1 Report / Done: 严格校界 (Max Resp Delay 2B + Reserved 2B + Multicast Address 16B)
    if (reader.remaining < 20) {
      summary = `MLDv1 ${type === 131 ? 'Report' : 'Done'} (truncated, ${reader.remaining + 4} bytes captured)`;
      reader.readRemaining();
    } else {
      version = 'MLDv1';
      reader.fieldUint16('Maximum Response Delay');
      reader.fieldUint16('Reserved');
      const groupIp = reader.fieldIPv6('Multicast Address');
      summary = type === 131 ? `MLDv1 Report for ${groupIp}` : `MLDv1 Done for ${groupIp}`;
    }
  } else if (type === 143) {
    // MLDv2 Report: Reserved 2B + 记录数 2B, 记录逐条严格校界
    if (reader.remaining < 4) {
      summary = 'MLDv2 Report (truncated, no record count available)';
      reader.readRemaining();
    } else {
      version = 'MLDv2';
      reader.fieldUint16('Reserved');
      const numRecords = reader.fieldUint16('Number of Multicast Address Records');
      summary = `MLDv2 Report (${numRecords} records)`;

      const recordFields: ParsedField[] = [];
      for (let r = 0; r < numRecords && reader.remaining >= 20; r++) {
        const recStart = reader.absoluteOffset;
        const recType = reader.readUint8();
        const auxDataLen = reader.readUint8();
        const numSrc = reader.readUint16();
        const groupIp = reader.readIPv6();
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
            length: 16,
          },
        ];

        // Strictly bound the record body (sources + aux data) so one record can
        // never consume bytes that belong to the next record or beyond the packet.
        const declaredBody = numSrc * 16 + auxDataLen * 4;
        const availableBody = reader.remaining;
        const recordTruncated = declaredBody > availableBody;
        if (recordTruncated) {
          truncated = true;
          warnings.push(
            `MLDv2 Report record #${r + 1} declares ${20 + declaredBody} bytes (${numSrc} source(s), aux ${auxDataLen} word(s)) but only ${20 + availableBody} byte(s) are present (truncated)`,
          );
        }
        const recBody = reader.createSubReader(Math.min(declaredBody, availableBody));

        let sourcesRead = 0;
        for (let s = 0; s < numSrc && recBody.remaining >= 16; s++) {
          const srcOff = recBody.absoluteOffset;
          const srcIp = recBody.readIPv6();
          sourcesRead++;
          recChildren.push({
            name: `Source[${s}]`,
            value: srcIp,
            displayValue: srcIp,
            offset: srcOff,
            length: 16,
          });
        }

        if (auxDataLen > 0 && sourcesRead === numSrc && recBody.remaining > 0) {
          const auxBytes = recBody.readBytes(Math.min(auxDataLen * 4, recBody.remaining));
          recChildren.push({
            name: 'Aux Data',
            value: toHex(auxBytes.length, 2),
            displayValue: `${auxBytes.length} bytes`,
            offset: recBody.absoluteOffset - auxBytes.length,
            length: auxBytes.length,
          });
        }
        if (recBody.remaining > 0) recBody.skip(recBody.remaining);

        const recTotalLen = reader.absoluteOffset - recStart;
        recordFields.push({
          name: `Multicast Address Record[${r}]`,
          value: groupIp,
          displayValue: `${recTypeName} ${groupIp} (${numSrc} sources)${recordTruncated ? ' (truncated)' : ''}`,
          offset: recStart,
          length: recTotalLen,
          isError: recordTruncated || undefined,
          tags: recordTruncated ? ['Truncated'] : undefined,
          children: recChildren,
        });
        if (recordTruncated) break;
      }

      const firstRecord = recordFields[0];
      if (firstRecord) {
        reader.customField('Multicast Address Records', numRecords, `${recordFields.length} records`, firstRecord.offset, recordFields.reduce((acc, f) => acc + f.length, 0), {
          children: recordFields,
        });
      }
      if (recordFields.length < numRecords && warnings.length === 0) {
        truncated = true;
        warnings.push(`MLDv2 Report declares ${numRecords} Multicast Address Record(s) but only ${recordFields.length} could be decoded`);
      }
      if (warnings.length > 0) {
        reader.customField('MLDv2 Report Warning', warnings.length, warnings.join('; '), startOffset, 1, {
          description: 'MLDv2 报告记录边界/截断告警',
          tags: ['Warning'],
          isError: true,
        });
      }
    }
  } else {
    // 未知类型: 只展示剩余字节, 不越界
    reader.readRemaining();
  }

  let docKey = 'cd_feature_mld_message';
  if (type === 130) docKey = version === 'MLDv2' ? 'cd_feature_mld_message_v2_Query' : 'cd_feature_mld_message_v1';
  else if (type === 131 || type === 132) docKey = 'cd_feature_mld_message_v1';
  else if (type === 143) docKey = 'cd_feature_mld_message_v2_Report';

  return {
    id: `layer_mld_${startOffset}`,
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
    truncated: truncated || reader.truncated ? true : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

// 注册 MLD
registry.register('mld', parseMLD, ['mldv1', 'mldv2']);
