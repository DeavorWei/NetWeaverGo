// frontend/src/features/packet-decoder/parsers/network/xsec.ts
// Huawei Xsec security protocol header (cd_feature_xsec_format):
//   Extern Flag (4B, fixed 255 / 0x000000FF) + SPI (4B) + Sequence Number (4B)
//   + ESP-style Payload Data / Padding / Pad Length / Next Header / ICV.
// The 32-bit Extern Flag layout follows the Huawei protocol doc and the legacy
// reference implementation (the field is four octets, not a 1-byte marker).
import type { ParsedLayer } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, toHex } from '../../engine/utils';

export function parseXSec(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 12) return null;
  // Extern Flag is a 32-bit field fixed to 255 (0x000000FF).
  if (reader.peekUint32(0) !== 0x000000ff) return null;

  const startOffset = reader.absoluteOffset;
  const externFlagOff = reader.absoluteOffset;
  const externFlag = reader.readUint32();
  reader.customField('Extern Flag', externFlag, `${toHex(externFlag, 8)} (255, Xsec extension marker)`, externFlagOff, 4, {
    description: 'Xsec 扩展标记 (32 比特, 固定为 255 即 0x000000FF)',
  });

  const spi = reader.fieldUint32('Security Parameters Index (SPI)', {
    displayValue: (v) => `${toHex(v, 8)} (${v})`,
    description: 'Xsec 安全参数索引 (SPI)',
  });

  const seq = reader.fieldUint32('Sequence Number', {
    displayValue: (v) => `${v}`,
    description: 'Xsec 序列号',
  });

  // Everything after the fixed 12-byte header is opaque ESP-style data:
  // encrypted payload, padding, Pad Length / Next Header trailer and ICV.
  // Never dispatched (the payload is encrypted).
  const opaqueOff = reader.absoluteOffset;
  const opaque = reader.readRemaining();
  if (opaque.length > 0) {
    reader.customField('Payload Data / Padding / Pad Length / Next Header / ICV', bytesToHex(opaque), `${opaque.length} bytes (encrypted payload, padding, trailer and ICV; not dispatched)`, opaqueOff, opaque.length, {
      description: 'Xsec 加密业务载荷、填充、Pad Length/Next Header 尾部与完整性校验值 (ICV), 不解密分发',
    });
  }

  const headerLength = 12;

  return {
    id: `layer_xsec_${startOffset}`,
    protocol: 'Xsec',
    layerCategory: 'Network',
    summary: `Xsec Security Protocol, SPI: ${toHex(spi, 8)}, Seq: ${seq}`,
    headerLength,
    offset: startOffset,
    length: headerLength + opaque.length,
    fields: reader.fields,
    payload: null,
    nextProtocol: null,
    docKey: 'cd_feature_xsec_format',
    color: '#a855f7',
  };
}

// Registration.
registry.register('xsec', parseXSec);
