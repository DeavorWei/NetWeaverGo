// frontend/src/features/packet-decoder/parsers/application/ntp.ts
import type { ParsedLayer, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToNtpTime, bytesToString, toHex } from '../../engine/utils';

const NTP_MODES: Record<number, string> = {
  0: 'Reserved (0)',
  1: 'Symmetric Active (1)',
  2: 'Symmetric Passive (2)',
  3: 'Client (3)',
  4: 'Server (4)',
  5: 'Broadcast (5)',
  6: 'NTP Control Message (6)',
  7: 'Reserved for Private Use (7)',
};

const NTP_LEAP_INDICATORS: Record<number, string> = {
  0: 'No warning (0)',
  1: 'Last minute has 61 seconds (1)',
  2: 'Last minute has 59 seconds (2)',
  3: 'Alarm condition / Clock not synchronized (3)',
};

/**
 * NTP 32 位定点数 (16.16) 显示。Root Delay 为有符号值 (RFC 1305),
 * >= 0x80000000 时按负数处理, 不再按无符号掩码显示。
 */
function formatNtpShortSigned(raw: number): string {
  let signed = raw >>> 0;
  if (signed >= 0x80000000) {
    signed -= 0x100000000;
  }
  const secs = signed / 65536;
  return `${(secs * 1000).toFixed(4)} ms (${secs.toFixed(6)} s)`;
}

/**
 * 无符号 NTP 32 位定点数 (Root Dispersion 等)
 */
function formatNtpShortUnsigned(raw: number): string {
  const secs = (raw >>> 0) / 65536;
  return `${(secs * 1000).toFixed(4)} ms (${secs.toFixed(6)} s)`;
}

interface NtpExtensionField {
  pos: number;
  type: number;
  len: number;
  data: Uint8Array;
}

/**
 * Parse as many RFC 7822 extension fields as form a valid prefix.
 * Field Type 0 is reserved; a legacy MAC's key ID is a 32-bit value whose
 * high 16 bits are typically 0, so rejecting type 0 prevents a key ID such
 * as 0x00000010 (low 16 bits = 16) from being mistaken for an extension.
 */
function parseNtpExtensionPrefix(tail: Uint8Array): { fields: NtpExtensionField[]; consumed: number } {
  const fields: NtpExtensionField[] = [];
  let pos = 0;
  while (pos + 4 <= tail.length) {
    const type = ((tail[pos] ?? 0) << 8) | (tail[pos + 1] ?? 0);
    const len = ((tail[pos + 2] ?? 0) << 8) | (tail[pos + 3] ?? 0);
    if (type === 0) break;
    if (len < 16 || len % 4 !== 0 || pos + len > tail.length) break;
    fields.push({ pos, type, len, data: tail.subarray(pos + 4, pos + len) });
    pos += len;
  }
  return { fields, consumed: pos };
}

export function parseNTP(reader: PacketReader): ParsedLayer | null {
  if (reader.remaining < 4) return null;

  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  // Byte 0: LI (2 bits) + VN (3 bits) + Mode (3 bits)
  const byte0Off = reader.absoluteOffset;
  const byte0 = reader.readUint8();
  const li = (byte0 >> 6) & 0x03;
  const vn = (byte0 >> 3) & 0x07;
  const mode = byte0 & 0x07;

  const liName = NTP_LEAP_INDICATORS[li] || `${li}`;
  const modeName = NTP_MODES[mode] || `Mode ${mode}`;

  fields.push({
    name: 'Flags',
    value: byte0,
    displayValue: `LI: ${li}, VN: ${vn}, Mode: ${modeName}`,
    offset: byte0Off,
    length: 1,
    children: [
      { name: 'Leap Indicator (LI)', value: li, displayValue: liName, offset: byte0Off, length: 1, bitOffset: 0, bitLength: 2 },
      { name: 'Version Number (VN)', value: vn, displayValue: `NTP Version ${vn}`, offset: byte0Off, length: 1, bitOffset: 2, bitLength: 3 },
      { name: 'Mode', value: mode, displayValue: modeName, offset: byte0Off, length: 1, bitOffset: 5, bitLength: 3 },
    ],
  });

  // Mode 6 (控制) / Mode 7 (私有): 不再因报文小于 48 字节而直接拒绝
  if (mode === 6 || mode === 7) {
    if (mode === 6 && reader.remaining >= 11) {
      // NTP Control Message (RFC 116? mode 6): R/E/M/Op + Sequence/Status/AssocID/Offset/Count
      const ctlByteOff = reader.absoluteOffset;
      const ctlByte = reader.readUint8();
      const response = (ctlByte & 0x80) !== 0;
      const err = (ctlByte & 0x40) !== 0;
      const more = (ctlByte & 0x20) !== 0;
      const op = ctlByte & 0x1f;
      fields.push({
        name: 'Control Flags',
        value: ctlByte,
        displayValue: `R=${response ? 1 : 0}, E=${err ? 1 : 0}, M=${more ? 1 : 0}, Op: ${op}`,
        offset: ctlByteOff,
        length: 1,
      });
      const seqOff = reader.absoluteOffset;
      const sequence = reader.readUint16();
      const status = reader.readUint16();
      const assocId = reader.readUint16();
      const dataOffset = reader.readUint16();
      const dataCount = reader.readUint16();
      fields.push(
        { name: 'Sequence', value: sequence, displayValue: `${sequence}`, offset: seqOff, length: 2 },
        { name: 'Status', value: status, displayValue: toHex(status, 4), offset: seqOff + 2, length: 2 },
        { name: 'Association ID', value: assocId, displayValue: `${assocId}`, offset: seqOff + 4, length: 2 },
        { name: 'Data Offset', value: dataOffset, displayValue: `${dataOffset}`, offset: seqOff + 6, length: 2 },
        { name: 'Data Count', value: dataCount, displayValue: `${dataCount}`, offset: seqOff + 8, length: 2 }
      );
      // Split control data per Huawei NTP control-message format:
      // Data (Count octets) / Padding (2B) / Authenticator (12B).
      const dataLen = Math.min(dataCount, reader.remaining);
      if (dataLen > 0) {
        const dataOff = reader.absoluteOffset;
        const dataBytes = reader.readBytes(dataLen);
        fields.push({
          name: 'Control Message Data',
          value: bytesToHex(dataBytes.subarray(0, Math.min(32, dataBytes.length))),
          displayValue: `${dataBytes.length} bytes of control data`,
          offset: dataOff,
          length: dataBytes.length,
        });
      }
      if (reader.remaining >= 2) {
        const padOff = reader.absoluteOffset;
        const padBytes = reader.readBytes(2);
        fields.push({
          name: 'Padding',
          value: bytesToHex(padBytes),
          displayValue: bytesToHex(padBytes),
          offset: padOff,
          length: 2,
        });
      }
      if (reader.remaining >= 12) {
        const authOff = reader.absoluteOffset;
        const authBytes = reader.readBytes(12);
        fields.push({
          name: 'Authenticator',
          value: bytesToHex(authBytes),
          displayValue: `${bytesToHex(authBytes)} (12 bytes)`,
          offset: authOff,
          length: 12,
        });
      }
      if (reader.remaining > 0) {
        const trailingOff = reader.absoluteOffset;
        const trailing = reader.readRemaining();
        fields.push({
          name: 'Control Trailing Data',
          value: bytesToHex(trailing),
          displayValue: `${trailing.length} bytes`,
          offset: trailingOff,
          length: trailing.length,
        });
      }
    } else {
      const payload = reader.readRemaining();
      if (payload.length > 0) {
        fields.push({
          name: mode === 6 ? 'Control Message Data' : 'Private Use Data',
          value: bytesToHex(payload.subarray(0, Math.min(32, payload.length))),
          displayValue: `${payload.length} bytes of ${mode === 6 ? 'control' : 'private'} data`,
          offset: reader.absoluteOffset - payload.length,
          length: payload.length,
        });
      }
    }
    const shortLen = reader.absoluteOffset - startOffset;
    return {
      id: `ntp_${startOffset}`,
      protocol: 'NTP',
      layerCategory: 'Application',
      summary: `Network Time Protocol (v${vn}), ${modeName}, Length: ${shortLen} bytes`,
      headerLength: shortLen,
      offset: startOffset,
      length: shortLen,
      fields,
      payload: null,
      color: '#06b6d4',
      docKey: 'cd_feature_ntp_message',
    };
  }

  if (reader.remaining < 47) return null;

  // Byte 1: Stratum
  const stratumOff = reader.absoluteOffset;
  const stratum = reader.readUint8();
  let stratumDesc = `${stratum}`;
  if (stratum === 0) stratumDesc = "0 (Kiss-o'-Death / Unspecified)";
  else if (stratum === 1) stratumDesc = '1 (Primary reference, e.g. GPS)';
  else if (stratum >= 2 && stratum <= 15) stratumDesc = `${stratum} (Secondary reference)`;
  else if (stratum === 16) stratumDesc = '16 (Unsynchronized)';

  fields.push({
    name: 'Peer Stratum',
    value: stratum,
    displayValue: stratumDesc,
    offset: stratumOff,
    length: 1,
  });

  // Byte 2: Peer Poll Interval
  const pollOff = reader.absoluteOffset;
  const poll = reader.readInt8();
  fields.push({
    name: 'Peer Poll Interval',
    value: poll,
    displayValue: `${poll} (${Math.pow(2, poll)} s)`,
    offset: pollOff,
    length: 1,
  });

  // Byte 3: Peer Precision
  const precOff = reader.absoluteOffset;
  const prec = reader.readInt8();
  const precSecs = Math.pow(2, prec);
  fields.push({
    name: 'Peer Precision',
    value: prec,
    displayValue: `${prec} (${(precSecs * 1000000).toFixed(3)} us)`,
    offset: precOff,
    length: 1,
  });

  // Bytes 4-7: Root Delay (有符号 16.16 定点数)
  const delayOff = reader.absoluteOffset;
  const rootDelay = reader.readUint32();
  fields.push({
    name: 'Root Delay',
    value: rootDelay,
    displayValue: `${formatNtpShortSigned(rootDelay)} [raw: ${toHex(rootDelay, 8)}]`,
    offset: delayOff,
    length: 4,
  });

  // Bytes 8-11: Root Dispersion
  const dispOff = reader.absoluteOffset;
  const rootDisp = reader.readUint32();
  fields.push({
    name: 'Root Dispersion',
    value: rootDisp,
    displayValue: `${formatNtpShortUnsigned(rootDisp)} [raw: ${toHex(rootDisp, 8)}]`,
    offset: dispOff,
    length: 4,
  });

  // Bytes 12-15: Reference Identifier
  const refIdOff = reader.absoluteOffset;
  const refIdBytes = reader.readBytes(4);
  let refIdStr: string;
  if (stratum <= 1) {
    refIdStr = bytesToString(refIdBytes).trim();
  } else {
    refIdStr = bytesToIPv4(refIdBytes);
  }

  fields.push({
    name: 'Reference ID',
    value: refIdStr,
    displayValue: `${refIdStr} (${bytesToHex(refIdBytes)})`,
    offset: refIdOff,
    length: 4,
  });

  // Helper to read 8-byte NTP timestamp
  const readNtpTs = (name: string): ParsedField => {
    const tsOff = reader.absoluteOffset;
    const tsBytes = reader.readBytes(8);
    const tsStr = bytesToNtpTime(tsBytes);
    return {
      name,
      value: tsStr,
      displayValue: tsStr,
      offset: tsOff,
      length: tsBytes.length,
    };
  };

  // Timestamps
  const refTs = readNtpTs('Reference Timestamp');
  const orgTs = readNtpTs('Origin Timestamp');
  const rxTs = readNtpTs('Receive Timestamp');
  const txTs = readNtpTs('Transmit Timestamp');

  fields.push(refTs, orgTs, rxTs, txTs);

  // NTPv4 Extension Fields (RFC 7822) vs Legacy MAC (20B/24B).
  // Parse valid extension-field chain prefixes first; a legacy MAC may follow
  // the chain, and a legacy MAC alone must not be misread as an extension
  // just because its Key-ID low 16 bits look like a valid length.
  const tailStartOffset = reader.absoluteOffset;
  const tail = reader.readRemaining();
  if (tail.length > 0) {
    const chain = parseNtpExtensionPrefix(tail);
    const leftover = tail.length - chain.consumed;
    const validTrailingMac = leftover === 0 || leftover === 12 || leftover === 20 || leftover === 24;
    let useChain = chain.fields.length > 0 && validTrailingMac;
    if (
      useChain &&
      (tail.length === 20 || tail.length === 24) &&
      chain.fields.length === 1 &&
      (chain.fields[0]?.type ?? 0) < 0x0100
    ) {
      // One 20/24B field with a small leading value is a legacy MAC
      // (Key ID + 16/20B digest), not a registered extension field.
      useChain = false;
    }

    let pos = 0;
    if (useChain) {
      for (const field of chain.fields) {
        const fOff = tailStartOffset + field.pos;
        fields.push({
          name: 'Extension Field',
          value: toHex(field.type, 4),
          displayValue: `Field Type: ${toHex(field.type, 4)}, Length: ${field.len} bytes`,
          offset: fOff,
          length: field.len,
          children: [
            { name: 'Field Type', value: field.type, displayValue: toHex(field.type, 4), offset: fOff, length: 2 },
            { name: 'Field Length', value: field.len, displayValue: `${field.len} bytes`, offset: fOff + 2, length: 2 },
            { name: 'Field Value', value: bytesToHex(field.data), displayValue: bytesToHex(field.data), offset: fOff + 4, length: field.data.length },
          ],
        });
      }
      pos = chain.consumed;
    }

    if (pos < tail.length) {
      if (tail.length - pos >= 4) {
        // Legacy MAC: Key ID (4B) + Digest (16B or 20B; the trailing MAC
        // after an extension chain is supported as well).
        const keyIdOff = tailStartOffset + pos;
        const keyId =
          (((tail[pos] ?? 0) << 24) |
            ((tail[pos + 1] ?? 0) << 16) |
            ((tail[pos + 2] ?? 0) << 8) |
            (tail[pos + 3] ?? 0)) >>>
          0;
        fields.push({
          name: 'Key Identifier (Legacy MAC)',
          value: keyId,
          displayValue: toHex(keyId, 8),
          offset: keyIdOff,
          length: 4,
        });
        const macBytes = tail.subarray(pos + 4);
        if (macBytes.length > 0) {
          const macOff = keyIdOff + 4;
          fields.push({
            name: 'Message Authentication Code (MAC)',
            value: bytesToHex(macBytes),
            displayValue: `${bytesToHex(macBytes)} (${macBytes.length} bytes digest)`,
            offset: macOff,
            length: macBytes.length,
          });
        }
      } else {
        const leftoverBytes = tail.subarray(pos);
        fields.push({
          name: 'Authentication Trailer',
          value: bytesToHex(leftoverBytes),
          displayValue: `${leftoverBytes.length} bytes`,
          offset: tailStartOffset + pos,
          length: leftoverBytes.length,
        });
      }
    }
  }

  const totalLength = reader.absoluteOffset - startOffset;

  return {
    id: `ntp_${startOffset}`,
    protocol: 'NTP',
    layerCategory: 'Application',
    summary: `Network Time Protocol (v${vn}), ${modeName}, Stratum: ${stratum}, Ref: ${refIdStr}`,
    headerLength: totalLength,
    offset: startOffset,
    length: totalLength,
    fields,
    payload: null,
    color: '#06b6d4',
    docKey: 'cd_feature_ntp_message',
  };
}

// 注册协议
registry.register('NTP', parseNTP, ['sntp', 'network time protocol']);
registry.registerUdpPort(123, 'NTP');