// frontend/src/features/packet-decoder/parsers/application/bfd.ts
import type { ParsedLayer, ParseContext, ParsedField } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToString, toHex } from '../../engine/utils';

const BFD_DIAGNOSTICS: Record<number, string> = {
  0: 'No Diagnostic (0x00)',
  1: 'Control Detection Time Expired (0x01)',
  2: 'Echo Function Failed (0x02)',
  3: 'Neighbor Signaled Session Down (0x03)',
  4: 'Forwarding Plane Reset (0x04)',
  5: 'Path Down (0x05)',
  6: 'Concatenated Path Down (0x06)',
  7: 'Administratively Down (0x07)',
  8: 'Reverse Concatenated Path Down (0x08)',
};

const BFD_STATES: Record<number, string> = {
  0: 'AdminDown (0x00)',
  1: 'Down (0x01)',
  2: 'Init (0x02)',
  3: 'Up (0x03)',
};

const BFD_AUTH_TYPES: Record<number, string> = {
  0: 'Reserved (0)',
  1: 'Simple Password (1)',
  2: 'Keyed MD5 (2)',
  3: 'Meticulous Keyed MD5 (3)',
  4: 'Keyed SHA1 (4)',
  5: 'Meticulous Keyed SHA1 (5)',
};

export function parseBFD(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 4) return null;

  // 检查是否为 BFD Echo 报文 (UDP 3785 或小长度 Echo 序列)
  const isEcho =
    context.srcPort === 3785 ||
    context.dstPort === 3785 ||
    (reader.remaining < 24 && reader.peekUint32() === 1);

  if (isEcho) {
    const startOffset = reader.absoluteOffset;
    const fields: ParsedField[] = [];
    const echoSeq = reader.readUint32();
    fields.push({
      name: 'Echo Sequence / Discriminator',
      value: echoSeq,
      displayValue: `${echoSeq} (${toHex(echoSeq, 8)})`,
      offset: startOffset,
      length: 4,
    });
    if (reader.remaining > 0) {
      const echoData = reader.readBytes(reader.remaining);
      fields.push({
        name: 'Echo Opaque Data (Loopback Payload)',
        value: bytesToHex(echoData),
        displayValue: `${bytesToHex(echoData)} (${echoData.length} bytes)`,
        offset: startOffset + 4,
        length: echoData.length,
      });
    }
    const totalLength = reader.absoluteOffset - startOffset;
    return {
      id: `bfd_echo_${startOffset}`,
      protocol: 'BFD',
      layerCategory: 'Routing',
      summary: `BFD Echo Packet, Sequence/Disc: ${toHex(echoSeq, 8)}, Length: ${totalLength} bytes`,
      headerLength: totalLength,
      offset: startOffset,
      length: totalLength,
      fields,
      payload: null,
      color: '#059669',
      docKey: 'cd_feature_bfd_message',
    };
  }

  if (reader.remaining < 24) return null;

  const startOffset = reader.absoluteOffset;
  const fields: ParsedField[] = [];

  // Byte 0: Vers (3 bits) + Diag (5 bits)
  const byte0Offset = reader.absoluteOffset;
  const byte0 = reader.readUint8();
  const version = (byte0 >> 5) & 0x07;
  const diag = byte0 & 0x1f;
  const diagName = BFD_DIAGNOSTICS[diag] || `Reserved (${toHex(diag, 2)})`;

  fields.push({
    name: 'Version & Diagnostic',
    value: byte0,
    displayValue: `Version: ${version}, Diag: ${diagName}`,
    offset: byte0Offset,
    length: 1,
    children: [
      {
        name: 'Protocol Version',
        value: version,
        displayValue: `${version}`,
        offset: byte0Offset,
        length: 1,
        bitOffset: 0,
        bitLength: 3,
      },
      {
        name: 'Diagnostic Code',
        value: diag,
        displayValue: diagName,
        offset: byte0Offset,
        length: 1,
        bitOffset: 3,
        bitLength: 5,
      },
    ],
  });

  // Byte 1: State (2 bits) + P, F, C, A, D, M flags
  const byte1Offset = reader.absoluteOffset;
  const byte1 = reader.readUint8();
  const state = (byte1 >> 6) & 0x03;
  const stateName = BFD_STATES[state] || `Unknown (${state})`;
  const pollFlag = (byte1 & 0x20) !== 0;
  const finalFlag = (byte1 & 0x10) !== 0;
  const cpiFlag = (byte1 & 0x08) !== 0;
  const authFlag = (byte1 & 0x04) !== 0;
  const demandFlag = (byte1 & 0x02) !== 0;
  const multiFlag = (byte1 & 0x01) !== 0;

  const flagsSummary: string[] = [];
  if (pollFlag) flagsSummary.push('Poll');
  if (finalFlag) flagsSummary.push('Final');
  if (cpiFlag) flagsSummary.push('CPI');
  if (authFlag) flagsSummary.push('Auth');
  if (demandFlag) flagsSummary.push('Demand');
  if (multiFlag) flagsSummary.push('Multipoint');

  fields.push({
    name: 'Session State & Flags',
    value: byte1,
    displayValue: `State: ${stateName}${flagsSummary.length > 0 ? `, Flags: [${flagsSummary.join(', ')}]` : ''}`,
    offset: byte1Offset,
    length: 1,
    children: [
      { name: 'Session State', value: state, displayValue: stateName, offset: byte1Offset, length: 1, bitOffset: 0, bitLength: 2 },
      { name: 'Poll (P)', value: pollFlag, displayValue: pollFlag ? 'Set (1)' : 'Not set (0)', offset: byte1Offset, length: 1, bitOffset: 2, bitLength: 1 },
      { name: 'Final (F)', value: finalFlag, displayValue: finalFlag ? 'Set (1)' : 'Not set (0)', offset: byte1Offset, length: 1, bitOffset: 3, bitLength: 1 },
      { name: 'Control Plane Independent (C)', value: cpiFlag, displayValue: cpiFlag ? 'Set (1)' : 'Not set (0)', offset: byte1Offset, length: 1, bitOffset: 4, bitLength: 1 },
      { name: 'Authentication Present (A)', value: authFlag, displayValue: authFlag ? 'Set (1)' : 'Not set (0)', offset: byte1Offset, length: 1, bitOffset: 5, bitLength: 1 },
      { name: 'Demand (D)', value: demandFlag, displayValue: demandFlag ? 'Set (1)' : 'Not set (0)', offset: byte1Offset, length: 1, bitOffset: 6, bitLength: 1 },
      { name: 'Multipoint (M)', value: multiFlag, displayValue: multiFlag ? 'Set (1)' : 'Not set (0)', offset: byte1Offset, length: 1, bitOffset: 7, bitLength: 1 },
    ],
  });

  // Byte 2: Detect Time Multiplier
  const detectMultOffset = reader.absoluteOffset;
  const detectMult = reader.readUint8();
  fields.push({
    name: 'Detect Time Multiplier',
    value: detectMult,
    displayValue: `${detectMult}`,
    offset: detectMultOffset,
    length: 1,
  });

  // Byte 3: Length
  const lenOffset = reader.absoluteOffset;
  const msgLength = reader.readUint8();
  fields.push({
    name: 'Message Length',
    value: msgLength,
    displayValue: `${msgLength} bytes`,
    offset: lenOffset,
    length: 1,
  });

  // Bytes 4-7: My Discriminator
  const myDiscOffset = reader.absoluteOffset;
  const myDisc = reader.readUint32();
  fields.push({
    name: 'My Discriminator',
    value: myDisc,
    displayValue: `${toHex(myDisc, 8)} (${myDisc})`,
    offset: myDiscOffset,
    length: 4,
  });

  // Bytes 8-11: Your Discriminator
  const yourDiscOffset = reader.absoluteOffset;
  const yourDisc = reader.readUint32();
  fields.push({
    name: 'Your Discriminator',
    value: yourDisc,
    displayValue: `${toHex(yourDisc, 8)} (${yourDisc})`,
    offset: yourDiscOffset,
    length: 4,
  });

  // Bytes 12-15: Desired Min TX Interval (microseconds)
  const minTxOffset = reader.absoluteOffset;
  const minTx = reader.readUint32();
  fields.push({
    name: 'Desired Min TX Interval',
    value: minTx,
    displayValue: `${minTx} us (${(minTx / 1000).toFixed(2)} ms)`,
    offset: minTxOffset,
    length: 4,
  });

  // Bytes 16-19: Required Min RX Interval (microseconds)
  const minRxOffset = reader.absoluteOffset;
  const minRx = reader.readUint32();
  fields.push({
    name: 'Required Min RX Interval',
    value: minRx,
    displayValue: `${minRx} us (${(minRx / 1000).toFixed(2)} ms)`,
    offset: minRxOffset,
    length: 4,
  });

  // Bytes 20-23: Required Min Echo RX Interval (microseconds)
  const minEchoOffset = reader.absoluteOffset;
  const minEcho = reader.readUint32();
  fields.push({
    name: 'Required Min Echo Interval',
    value: minEcho,
    displayValue: `${minEcho} us (${(minEcho / 1000).toFixed(2)} ms)`,
    offset: minEchoOffset,
    length: 4,
  });

  // Optional Authentication Section.
  // RFC 5880 section 4.2 / Huawei BFD doc: the mandatory section is 24
  // bytes, Message Length is the total BFD Control length, and Auth Len
  // covers Auth Type + Auth Len + Auth Key ID + authentication data.
  // Strictly bound the authentication bytes by both Length and Auth Len.
  if (authFlag) {
    const declaredAuthSpan = Math.min(reader.remaining, Math.max(0, msgLength - 24));
    if (declaredAuthSpan >= 3) {
      const authStartOffset = reader.absoluteOffset;
      const authArea = reader.createSubReader(declaredAuthSpan);
      const authType = authArea.readUint8();
      const authLen = authArea.readUint8();
      const authKeyId = authArea.readUint8();
      const boundedAuthLen = Math.min(authLen, declaredAuthSpan);
      // Auth Len includes the 3-byte header; never consume body bytes beyond
      // it, even when the declared Auth Len is malformed (< 3).
      const effectiveAuthLen = authLen >= 3 ? boundedAuthLen : Math.min(3, declaredAuthSpan);
      const bodyLen = Math.max(0, boundedAuthLen - 3);
      const authBody = authArea.createSubReader(bodyLen);

      const authTypeDesc = BFD_AUTH_TYPES[authType] || `Type ${authType}`;
      const authChildren: ParsedField[] = [
        { name: 'Auth Type', value: authType, displayValue: authTypeDesc, offset: authStartOffset, length: 1 },
        { name: 'Auth Length', value: authLen, displayValue: `${authLen} bytes`, offset: authStartOffset + 1, length: 1 },
        { name: 'Auth Key ID', value: authKeyId, displayValue: `${authKeyId}`, offset: authStartOffset + 2, length: 1 },
      ];

      const minAuthLen = authType === 1 ? 4 : (authType === 2 || authType === 3) ? 24 : (authType === 4 || authType === 5) ? 28 : 3;
      const lengthValid = authLen >= minAuthLen;
      const spanTruncated = authLen > declaredAuthSpan;

      if (authType === 1) {
        // Simple Password: no Reserved byte, password length = Auth Len - 3.
        const pwLen = Math.min(authBody.remaining, Math.max(0, authLen - 3));
        if (pwLen > 0) {
          const pwOffset = authBody.absoluteOffset;
          const pwBytes = authBody.readBytes(pwLen);
          authChildren.push({
            name: 'Password',
            value: bytesToString(pwBytes),
            displayValue: bytesToString(pwBytes),
            offset: pwOffset,
            length: pwLen,
          });
        }
      } else if (authType >= 2 && authType <= 5) {
        // Keyed MD5 (2/3) / Keyed SHA1 (4/5): Reserved 1B + Seq 4B + digest.
        if (authBody.remaining >= 1) {
          const reservedOffset = authBody.absoluteOffset;
          const authReserved = authBody.readUint8();
          authChildren.push({
            name: 'Reserved',
            value: authReserved,
            displayValue: toHex(authReserved, 2),
            offset: reservedOffset,
            length: 1,
          });
        }
        if (authBody.remaining >= 4) {
          const seqOffset = authBody.absoluteOffset;
          const seqNum = authBody.readUint32();
          authChildren.push({
            name: 'Sequence Number',
            value: seqNum,
            displayValue: `${seqNum}`,
            offset: seqOffset,
            length: 4,
          });

          const expectedDigest = authType <= 3 ? 16 : 20;
          const digestLen = Math.min(authBody.remaining, Math.max(0, authLen - 8), expectedDigest);
          if (digestLen > 0) {
            const hashOffset = authBody.absoluteOffset;
            const hashBytes = authBody.readBytes(digestLen);
            authChildren.push({
              name: authType <= 3 ? 'Auth Key / MD5 Digest' : 'Auth Key / SHA1 Hash',
              value: bytesToHex(hashBytes),
              displayValue: bytesToHex(hashBytes),
              offset: hashOffset,
              length: digestLen,
            });
          }
        }
      }

      if (authBody.remaining > 0) {
        const extraOffset = authBody.absoluteOffset;
        const extra = authBody.readRemaining();
        authChildren.push({
          name: 'Auth Trailing Data',
          value: bytesToHex(extra),
          displayValue: bytesToHex(extra),
          offset: extraOffset,
          length: extra.length,
        });
      }

      if (!lengthValid || spanTruncated) {
        authChildren.push({
          name: 'Auth Length Validation',
          value: 'invalid',
          displayValue: !lengthValid
            ? `Auth Length ${authLen} < minimum ${minAuthLen} bytes for ${authTypeDesc}`
            : `Auth Length ${authLen} exceeds Message Length (only ${declaredAuthSpan} bytes available)`,
          offset: authStartOffset + 1,
          length: 1,
          isError: true,
        });
      }

      // Any bytes inside Message Length but outside Auth Len remain bounded
      // by the PDU Length and are reported separately.
      if (authArea.remaining > 0) {
        const restOffset = authArea.absoluteOffset;
        const rest = authArea.readRemaining();
        authChildren.push({
          name: 'Trailing Bytes after Auth Section',
          value: bytesToHex(rest),
          displayValue: bytesToHex(rest),
          offset: restOffset,
          length: rest.length,
        });
      }

      fields.push({
        name: 'Authentication Section',
        value: authTypeDesc,
        displayValue: `${authTypeDesc}, Key ID: ${authKeyId}${!lengthValid || spanTruncated ? ' (invalid length)' : ''}`,
        offset: authStartOffset,
        length: effectiveAuthLen,
        isError: !lengthValid || spanTruncated ? true : undefined,
        children: authChildren,
      });
    }
  }

  const totalLength = reader.absoluteOffset - startOffset;

  return {
    id: `bfd_${startOffset}`,
    protocol: 'BFD',
    layerCategory: 'Routing',
    summary: `Bidirectional Forwarding Detection, State: ${stateName}, Diag: ${diagName}, MyDisc: ${toHex(myDisc, 8)}, YourDisc: ${toHex(yourDisc, 8)}`,
    headerLength: totalLength,
    offset: startOffset,
    length: totalLength,
    fields,
    payload: null,
    color: '#059669',
    docKey: 'cd_feature_bfd_message',
  };
}

// 注册协议: 仅 UDP 端口注册, 不注册 IP Proto 133 (133 是 Fibre Channel)
registry.register('BFD', parseBFD, ['bfd-control', 'sbfd', 'bidirectional forwarding detection']);
registry.registerUdpPort(3784, 'BFD'); // Single hop
registry.registerUdpPort(3785, 'BFD'); // Echo
registry.registerUdpPort(4784, 'BFD'); // Multi-hop
registry.registerUdpPort(7784, 'BFD'); // S-BFD Reflector