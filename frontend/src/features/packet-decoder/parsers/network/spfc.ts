// frontend/src/features/packet-decoder/parsers/network/spfc.ts
import type { ChecksumStatus, ParsedLayer, ParsedField, ParseContext } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { calculateChecksum16, toHex } from '../../engine/utils';
import { buildIcmpv6Pseudo } from './icmpv6';

export function parseSPFC(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 32) return null;

  // SPFC is carried in ICMPv6 and is identified by Type=170, Code=0.
  if (reader.peekUint8(0) !== 170 || reader.peekUint8(1) !== 0) return null;

  const startOffset = reader.absoluteOffset;
  const rawBytes = reader.peekBytes(reader.remaining);
  reader.fieldUint8('Type', {
    displayValue: val => `SPFC Message (${val})`,
    description: 'ICMPv6 消息类型 (固定为 170)',
  });

  reader.fieldUint8('Code', {
    displayValue: val => `${val}`,
    description: '消息代码 (固定为 0)',
  });

  const checksumOffset = reader.absoluteOffset;
  const checksum = reader.readUint16();
  let checksumStatus: ChecksumStatus = 'unchecked';
  let checksumError = false;
  let calculatedChecksum = 0;
  let validationText = '';
  if (context?.srcIpBytes && context?.dstIpBytes) {
    const calc = calculateChecksum16(buildIcmpv6Pseudo(context.srcIpBytes, context.dstIpBytes, rawBytes));
    calculatedChecksum = calc;
    checksumError = calc !== 0;
    checksumStatus = checksumError ? 'invalid' : 'valid';
    validationText = checksumError ? ` [Validation: ${toHex(calc, 4)}]` : ' [Correct]';
  }
  reader.customField(
    'Checksum',
    checksum,
    `${toHex(checksum, 4)}${validationText}`,
    checksumOffset,
    2,
    {
      description: 'SPFC 校验和 (覆盖 IPv6 伪首部及整个 ICMPv6/SPFC 报文)',
      checksumStatus,
      tags: checksumError ? ['Checksum Error'] : checksumStatus === 'valid' ? ['Checksum OK'] : undefined,
      isError: checksumError || undefined,
    },
  );

  const flag = reader.fieldUint8('Flag', {
    displayValue: val => (val === 0 ? '0 (Slice ID format)' : `${val}`),
    description: '用户标识标志',
  });

  const priorityOffset = reader.absoluteOffset;
  const priority = reader.readUint8();
  const priChildren: ParsedField[] = [];
  for (let i = 0; i < 8; i++) {
    const isBp = (priority >> (7 - i)) & 1;
    priChildren.push({
      name: `Priority[${i}]`,
      value: isBp,
      displayValue: isBp ? '1 (Backpressure)' : '0 (Normal)',
      offset: priorityOffset,
      length: 1,
      bitOffset: i,
      bitLength: 1,
    });
  }

  reader.customField('Backpressure Priority', priority, `Bitmask: ${toHex(priority, 2)}`, priorityOffset, 1, {
    description: '8 个反压优先级标志位',
    children: priChildren,
  });

  reader.fieldUint16('Reserved');

  // Pausetime[0..7] (8 x 2 = 16 bytes)
  const ptStart = reader.absoluteOffset;
  const ptChildren: ParsedField[] = [];
  for (let i = 0; i < 8; i++) {
    const ptOff = reader.absoluteOffset;
    const ptVal = reader.readUint16();
    ptChildren.push({
      name: `Pausetime[${i}]`,
      value: ptVal,
      displayValue: `${ptVal} us`,
      offset: ptOff,
      length: 2,
    });
  }

  reader.customField('Pausetime Array', 8, '8 Priority Pause Times (16 bytes)', ptStart, 16, {
    description: '每个优先级的反压暂停时间 (微秒 us)',
    children: ptChildren,
  });

  // 华为文档顺序: 字节 24-27 为 Delaysum, 字节 28-31 为 Subscriber/Slice ID。
  const delaysumOffset = reader.absoluteOffset;
  const delaysum = reader.readUint32();
  reader.customField('Delaysum', delaysum, `${delaysum} us`, delaysumOffset, 4, {
    description: '路径总时延 (微秒 us)',
  });

  const subscriberOffset = reader.absoluteOffset;
  const subscriber = reader.readUint32();
  reader.customField('Subscriber / Slice ID', subscriber, flag === 0 ? `Slice ID: ${subscriber}` : `${subscriber}`, subscriberOffset, 4, {
    description: '用户或网络切片 Slice ID (Flag=0 时表示 Slice ID)',
  });

  const summary = `SPFC (Subscriber Priority Flow Control), Slice ID: ${subscriber}, Priority: ${toHex(priority, 2)}`;
  const totalLen = reader.absoluteOffset - startOffset;

  return {
    id: `layer_spfc_${startOffset}`,
    protocol: 'SPFC',
    layerCategory: 'Network',
    summary,
    headerLength: totalLen,
    offset: startOffset,
    length: totalLen,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    color: '#0284c7',
    docKey: 'cd_feature_spfc_message',
    isError: checksumError || undefined,
    warnings: checksumError
      ? [`SPFC/ICMPv6 checksum validation failed (expected 0x0000, got ${toHex(calculatedChecksum, 4)})`]
      : undefined,
  };
}

// 注册 SPFC
registry.register('spfc', parseSPFC);
