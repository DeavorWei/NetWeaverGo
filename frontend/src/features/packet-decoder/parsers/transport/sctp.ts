// frontend/src/features/packet-decoder/parsers/transport/sctp.ts
// SCTP (RFC 4960 / 3758) parser: CRC32c verification, strictly bounded chunk
// parsing, INIT/ABORT parameter decoding, and PPID-based data dispatch.
import type { ParsedField, ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToHex, bytesToIPv4, bytesToIPv6, bytesToString, calculateCRC32c, toHex } from '../../engine/utils';

type NextProto = ProtocolRef | string | null;

function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

export const SCTP_CHUNK_TYPES: Record<number, string> = {
  0: 'DATA',
  1: 'INIT (Initiation)',
  2: 'INIT_ACK (Initiation Acknowledgment)',
  3: 'SACK (Selective Acknowledgment)',
  4: 'HEARTBEAT',
  5: 'HEARTBEAT_ACK',
  6: 'ABORT',
  7: 'SHUTDOWN',
  8: 'SHUTDOWN_ACK',
  9: 'ERROR',
  10: 'COOKIE_ECHO',
  11: 'COOKIE_ACK',
  12: 'ECNE (ECN Echo)',
  13: 'CWR (Congestion Window Reduced)',
  14: 'SHUTDOWN_COMPLETE',
  15: 'AUTH',
  64: 'IDATA (RFC 8260)',
  128: 'ASCONF_ACK',
  192: 'FORWARD_TSN',
  193: 'ASCONF',
};

/** 3GPP / standard payload protocol identifiers. */
export const SCTP_PPID: Record<number, string> = {
  0: 'Reserved',
  1: 'IUA',
  2: 'M2UA',
  3: 'M3UA',
  4: 'SUA',
  5: 'M2PA',
  6: 'V5UA',
  7: 'H.248',
  8: 'BICC',
  9: 'TALI',
  10: 'DUA',
  11: 'SCTP-Tunneling',
  18: 'S1AP',
  27: 'X2AP',
  46: 'Diameter',
  47: 'Diameter DTLS',
  60: 'NGAP',
  61: 'XnAP',
  62: 'F1AP',
  64: 'E1AP',
};

const INIT_PARAM_NAMES: Record<number, string> = {
  5: 'IPv4 Address Parameter',
  6: 'IPv6 Address Parameter',
  7: 'State Cookie',
  8: 'Unrecognized Parameters',
  9: 'Cookie Preservative',
  10: 'Address for Error Cause',
  11: 'Host Name Address',
  12: 'Supported Address Types',
  13: 'Outgoing SSN Reset Request',
  14: 'Incoming SSN Reset Request',
  15: 'SSN/TSN Reset Request',
  16: 'Re-configuration Response',
  17: 'Add Outgoing Streams',
  18: 'Add Incoming Streams',
  0x8002: 'Supported Extensions',
  0x8000: 'ECN Capability',
  0x8003: 'PR-SCTP Supported',
  0x8004: 'Set Primary Address',
  0x8008: 'Adaptation Layer Indication',
};

const CAUSE_NAMES: Record<number, string> = {
  1: 'Invalid Stream Identifier',
  2: 'Missing Mandatory Parameter',
  3: 'Stale Cookie Error',
  4: 'Out of Resource',
  5: 'Unresolvable Address',
  6: 'Unrecognized Chunk Type',
  7: 'Invalid Mandatory Parameter',
  8: 'Unrecognized Parameters',
  9: 'No User Data',
  10: 'Cookie Received While Shutting Down',
  11: 'Restart of an Association with New Addresses',
  12: 'User Initiated Abort',
  13: 'Protocol Violation',
};

const CHUNK_DOCKEYS: Record<number, string> = {
  0: 'cd_feature_sctp_DATA',
  1: 'cd_feature_sctp_INIT',
  2: 'cd_feature_sctp_INIT_ACK',
  3: 'cd_feature_sctp_SACK',
  4: 'cd_feature_sctp_HEARTBEAT',
  5: 'cd_feature_sctp_HEARTBEAT_ACK',
  6: 'cd_feature_sctp_ABORT',
  7: 'cd_feature_sctp_SHUTDOWN',
  8: 'cd_feature_sctp_SHUTDOWN_ACK',
  9: 'cd_feature_sctp_ERROR',
  10: 'cd_feature_sctp_COOKIE_ECHO',
  11: 'cd_feature_sctp_COOKIE_ACK',
  14: 'cd_feature_sctp_SHUTDOWN_COMPLETE',
};

function portName(port: number): string {
  return `${port}`;
}

/** Parse INIT / INIT_ACK mandatory fields + optional parameter TLVs. */
function parseInitChunk(body: PacketReader, baseOffset: number): { children: ParsedField[]; desc: string } {
  const children: ParsedField[] = [];
  const initTag = body.readUint32();
  const aRwnd = body.readUint32();
  const numOutStreams = body.readUint16();
  const numInStreams = body.readUint16();
  const initialTsn = body.readUint32();

  children.push(
    { name: 'Initiate Tag', value: initTag, displayValue: `${hx(initTag, 8)} (${initTag})`, offset: baseOffset + 4, length: 4 },
    { name: 'Advertised Receiver Window Credit (a_rwnd)', value: aRwnd, displayValue: `${aRwnd} bytes`, offset: baseOffset + 8, length: 4 },
    { name: 'Number of Outbound Streams', value: numOutStreams, displayValue: `${numOutStreams}`, offset: baseOffset + 12, length: 2 },
    { name: 'Number of Inbound Streams', value: numInStreams, displayValue: `${numInStreams}`, offset: baseOffset + 14, length: 2 },
    { name: 'Initial TSN', value: initialTsn, displayValue: `${initialTsn} (${hx(initialTsn, 8)})`, offset: baseOffset + 16, length: 4 },
  );

  // Optional parameter TLVs (Type 2B, Length 2B, Value).
  while (body.remaining >= 4) {
    const paramOffset = body.absoluteOffset;
    const paramType = body.readUint16();
    const paramLen = body.readUint16();
    if (paramLen < 4 || paramLen - 4 > body.remaining) break; // malformed
    const value = body.readBytes(paramLen - 4);
    const paramName = INIT_PARAM_NAMES[paramType] || `Parameter ${hx(paramType, 4)}`;
    const paramChildren: ParsedField[] = [];
    let paramDisplay = bytesToHex(value);
    if (paramType === 5 && value.length >= 4) {
      paramDisplay = bytesToIPv4(value.subarray(0, 4));
    } else if (paramType === 6 && value.length >= 16) {
      paramDisplay = bytesToIPv6(value.subarray(0, 16));
    } else if (paramType === 9 && value.length >= 4) {
      paramDisplay = `Cookie Lifespan: ${(((value[0] ?? 0) << 24) | ((value[1] ?? 0) << 16) | ((value[2] ?? 0) << 8) | (value[3] ?? 0)) >>> 0} ms`;
    } else if (paramType === 12 && value.length >= 2) {
      const types: string[] = [];
      for (let i = 0; i + 2 <= value.length; i += 2) {
        const t = ((value[i] ?? 0) << 8) | (value[i + 1] ?? 0);
        types.push(`${t} (${INIT_PARAM_NAMES[t] || 'Unknown'})`);
      }
      paramDisplay = types.join(', ');
    } else if (paramType === 11) {
      // Host Name Address parameter: variable-length host name string.
      const hostName = bytesToString(value).replace(/\0+$/, '');
      paramDisplay = hostName || '(empty)';
      paramChildren.push({ name: 'Host Name', value: hostName, displayValue: hostName, offset: paramOffset + 4, length: value.length });
    } else if (paramType === 0x8000) {
      paramDisplay = 'ECN Capability';
      paramChildren.push({ name: 'ECN Capability', value: 1, displayValue: 'ECN Capable', offset: paramOffset + 4, length: 0 });
    } else if (paramType === 8 && value.length >= 4) {
      // RFC 4960 §3.3.3 / §3.2.1: Unrecognized Parameters wraps one or more
      // embedded parameter TLVs, each padded to a 4-byte boundary.
      const embeddedNames: string[] = [];
      let off = 0;
      let idx = 0;
      while (off + 4 <= value.length) {
        const innerType = ((value[off] ?? 0) << 8) | (value[off + 1] ?? 0);
        const innerLen = ((value[off + 2] ?? 0) << 8) | (value[off + 3] ?? 0);
        if (innerLen < 4) break;
        const innerEnd = Math.min(value.length, off + innerLen);
        const innerVal = value.subarray(off + 4, innerEnd);
        let innerDisp = bytesToHex(innerVal);
        if (innerType === 5 && innerVal.length >= 4) innerDisp = bytesToIPv4(innerVal.subarray(0, 4));
        else if (innerType === 6 && innerVal.length >= 16) innerDisp = bytesToIPv6(innerVal.subarray(0, 16));
        else if (innerType === 11 && innerVal.length > 0) innerDisp = bytesToString(innerVal).replace(/\0+$/, '');
        const innerName = INIT_PARAM_NAMES[innerType] || `Parameter ${innerType}`;
        embeddedNames.push(`${innerType} (${innerName})`);
        paramChildren.push({
          name: `Unrecognized Parameter ${++idx}`,
          value: innerDisp,
          displayValue: `Type ${innerType} (${innerName}): ${innerDisp}`,
          offset: paramOffset + 4 + off,
          length: innerEnd - off,
        });
        const padded = innerLen + ((4 - (innerLen % 4)) % 4);
        const next = Math.min(value.length, off + padded);
        if (next <= off) break;
        off = next;
      }
      if (embeddedNames.length > 0) paramDisplay = embeddedNames.join(', ');
    }
    const paramPad = (4 - (paramLen % 4)) % 4;
    if (paramPad > 0 && body.remaining > 0) {
      body.skip(Math.min(paramPad, body.remaining));
    }
    children.push({
      name: `Optional Parameter: ${paramName}`,
      value: paramType,
      displayValue: paramDisplay,
      description: `INIT parameter (Type ${paramType}, Length ${paramLen})`,
      offset: paramOffset,
      length: paramLen,
      children: paramChildren.length > 0 ? paramChildren : undefined,
    });
  }

  return { children, desc: `InitTag: ${hx(initTag, 8)}, a_rwnd: ${aRwnd}, Out: ${numOutStreams}, In: ${numInStreams}, InitTSN: ${initialTsn}` };
}

/** Parse SACK cumulative TSN, gap blocks and duplicate TSNs (bounded). */
function parseSackChunk(body: PacketReader, baseOffset: number): { children: ParsedField[]; desc: string } {
  const children: ParsedField[] = [];
  const cumTsnAck = body.readUint32();
  const aRwnd = body.readUint32();
  const numGapBlocks = body.readUint16();
  const numDupTsns = body.readUint16();

  children.push(
    { name: 'Cumulative TSN Ack', value: cumTsnAck, displayValue: `${cumTsnAck} (${hx(cumTsnAck, 8)})`, offset: baseOffset + 4, length: 4 },
    { name: 'Advertised Receiver Window Credit (a_rwnd)', value: aRwnd, displayValue: `${aRwnd} bytes`, offset: baseOffset + 8, length: 4 },
    { name: 'Number of Gap Ack Blocks', value: numGapBlocks, displayValue: `${numGapBlocks}`, offset: baseOffset + 12, length: 2 },
    { name: 'Number of Duplicate TSNs', value: numDupTsns, displayValue: `${numDupTsns}`, offset: baseOffset + 14, length: 2 },
  );

  for (let g = 0; g < numGapBlocks && body.remaining >= 4; g++) {
    const gOffset = body.absoluteOffset;
    const gStart = body.readUint16();
    const gEnd = body.readUint16();
    children.push({
      name: `Gap Ack Block ${g + 1}`,
      value: [gStart, gEnd],
      displayValue: `Start: +${gStart}, End: +${gEnd} (${gEnd - gStart + 1} TSNs)`,
      offset: gOffset,
      length: 4,
    });
  }

  for (let d = 0; d < numDupTsns && body.remaining >= 4; d++) {
    const dOffset = body.absoluteOffset;
    const dupTsn = body.readUint32();
    children.push({
      name: `Duplicate TSN ${d + 1}`,
      value: dupTsn,
      displayValue: `${dupTsn} (${hx(dupTsn, 8)})`,
      offset: dOffset,
      length: 4,
    });
  }

  return { children, desc: `CumTSN: ${cumTsnAck}, a_rwnd: ${aRwnd}, GapBlocks: ${numGapBlocks}, DupTSNs: ${numDupTsns}` };
}

/** Parse ABORT / ERROR cause TLVs with common cause-specific fields. */
function parseCauseTlvs(body: PacketReader): ParsedField[] {
  const children: ParsedField[] = [];
  while (body.remaining >= 4) {
    const causeOffset = body.absoluteOffset;
    const causeCode = body.readUint16();
    const causeLen = body.readUint16();
    if (causeLen < 4 || causeLen - 4 > body.remaining) break; // malformed
    const info = body.readBytes(causeLen - 4);
    const infoOffset = causeOffset + 4;
    const causePad = (4 - (causeLen % 4)) % 4;
    if (causePad > 0 && body.remaining > 0) {
      body.skip(Math.min(causePad, body.remaining));
    }
    const causeName = CAUSE_NAMES[causeCode] || `Code ${causeCode}`;
    const infoChildren: ParsedField[] = [];
    const readU16At = (off: number): number => ((info[off] ?? 0) << 8) | (info[off + 1] ?? 0);
    const readU32At = (off: number): number =>
      ((((info[off] ?? 0) << 24) >>> 0) | ((info[off + 1] ?? 0) << 16) | ((info[off + 2] ?? 0) << 8) | (info[off + 3] ?? 0)) >>> 0;
    let detail = `${causeName} (${info.length} bytes info)`;

    if (causeCode === 1 && info.length >= 2) {
      // Invalid Stream Identifier: Stream Identifier (2B) + Reserved (2B).
      const streamId = readU16At(0);
      infoChildren.push({ name: 'Stream Identifier', value: streamId, displayValue: `${streamId}`, offset: infoOffset, length: 2 });
      detail += `, Stream Identifier: ${streamId}`;
      if (info.length >= 4) {
        const reserved = info.subarray(2, 4);
        infoChildren.push({ name: 'Reserved', value: bytesToHex(reserved), displayValue: bytesToHex(reserved), offset: infoOffset + 2, length: 2 });
      }
    } else if (causeCode === 2 && info.length >= 4) {
      // Missing Mandatory Parameter: count (4B) + parameter types (2B each).
      const count = readU32At(0);
      infoChildren.push({ name: 'Number of Missing Parameters', value: count, displayValue: `${count}`, offset: infoOffset, length: 4 });
      const missing: string[] = [];
      for (let i = 4, n = 0; i + 2 <= info.length && n < count; i += 2, n++) {
        const t = readU16At(i);
        const tName = INIT_PARAM_NAMES[t] || `Parameter ${t}`;
        missing.push(`${t} (${tName})`);
        infoChildren.push({ name: `Missing Param Type ${n + 1}`, value: t, displayValue: `${t} (${tName})`, offset: infoOffset + i, length: 2 });
      }
      if (missing.length > 0) detail += `, Missing: ${missing.join(', ')}`;
    } else if (causeCode === 3 && info.length >= 4) {
      // Stale Cookie Error: Measure of Staleness (4B, microseconds).
      const staleness = readU32At(0);
      infoChildren.push({ name: 'Measure of Staleness', value: staleness, displayValue: `${staleness} us`, offset: infoOffset, length: 4 });
      detail += `, Staleness: ${staleness} us`;
    } else if (causeCode === 5 && info.length >= 4) {
      // Unresolvable Address: embedded address parameter (Type 2B + Length 2B + value).
      const pType = readU16At(0);
      const pLen = readU16At(2);
      infoChildren.push({ name: 'Unresolvable Address Parameter Type', value: pType, displayValue: `${pType} (${INIT_PARAM_NAMES[pType] || `Parameter ${pType}`})`, offset: infoOffset, length: 2 });
      infoChildren.push({ name: 'Unresolvable Address Parameter Length', value: pLen, displayValue: `${pLen} bytes`, offset: infoOffset + 2, length: 2 });
      if (pLen >= 4 && info.length >= 4) {
        const valEnd = Math.min(info.length, pLen);
        const val = info.subarray(4, valEnd);
        let disp = bytesToHex(val);
        if (pType === 5 && val.length >= 4) disp = bytesToIPv4(val.subarray(0, 4));
        else if (pType === 6 && val.length >= 16) disp = bytesToIPv6(val.subarray(0, 16));
        else if (pType === 11 && val.length > 0) disp = bytesToString(val).replace(/\0+$/, '');
        infoChildren.push({ name: 'Unresolvable Address Value', value: disp, displayValue: disp, offset: infoOffset + 4, length: val.length });
        detail += `, Address: ${disp}`;
      }
      detail += `, Address Param Type: ${pType}`;
    } else if (causeCode === 6 && info.length >= 4) {
      // Unrecognized Chunk Type: embedded chunk type/flags/length.
      const cType = info[0] ?? 0;
      const cFlags = info[1] ?? 0;
      const cLen = readU16At(2);
      infoChildren.push({ name: 'Unrecognized Chunk Type', value: cType, displayValue: `${SCTP_CHUNK_TYPES[cType] || `Chunk ${cType}`} (${cType})`, offset: infoOffset, length: 1 });
      infoChildren.push({ name: 'Unrecognized Chunk Flags', value: cFlags, displayValue: hx(cFlags, 2), offset: infoOffset + 1, length: 1 });
      infoChildren.push({ name: 'Unrecognized Chunk Length', value: cLen, displayValue: `${cLen} bytes`, offset: infoOffset + 2, length: 2 });
      detail += `, Unrecognized Chunk Type: ${cType}`;
    } else if (causeCode === 8 && info.length >= 4) {
      // Unrecognized Parameters: one or more embedded parameter TLVs.
      let off = 0;
      let idx = 0;
      while (off + 4 <= info.length) {
        const pType = readU16At(off);
        const pLen = readU16At(off + 2);
        const paramLen = Math.max(0, Math.min(pLen, info.length - off));
        const val = info.subarray(off + 4, off + paramLen);
        let disp = bytesToHex(val);
        if (pType === 5 && val.length >= 4) disp = bytesToIPv4(val.subarray(0, 4));
        else if (pType === 6 && val.length >= 16) disp = bytesToIPv6(val.subarray(0, 16));
        else if (pType === 11 && val.length > 0) disp = bytesToString(val).replace(/\0+$/, '');
        infoChildren.push({ name: `Unrecognized Parameter ${++idx}`, value: disp, displayValue: `Type ${pType} (${INIT_PARAM_NAMES[pType] || 'Unknown'}): ${disp}`, offset: infoOffset + off, length: paramLen });
        if (pLen < 4) break;
        off = Math.min(info.length, off + pLen + ((4 - (pLen % 4)) % 4));
      }
      detail += `, ${idx} unrecognized parameter(s)`;
    } else if (causeCode === 9 && info.length >= 4) {
      // No User Data: TSN of the DATA chunk with no user data.
      const tsn = readU32At(0);
      infoChildren.push({ name: 'TSN', value: tsn, displayValue: `${tsn} (${hx(tsn, 8)})`, offset: infoOffset, length: 4 });
      detail += `, TSN: ${tsn}`;
    } else if (causeCode === 11 && info.length >= 4) {
      // Restart of an association with new addresses: address parameter list.
      let off = 0;
      let idx = 0;
      while (off + 4 <= info.length) {
        const pType = readU16At(off);
        const pLen = readU16At(off + 2);
        const paramLen = Math.max(0, Math.min(pLen, info.length - off));
        const val = info.subarray(off + 4, off + paramLen);
        let disp = bytesToHex(val);
        if (pType === 5 && val.length >= 4) disp = bytesToIPv4(val.subarray(0, 4));
        else if (pType === 6 && val.length >= 16) disp = bytesToIPv6(val.subarray(0, 16));
        infoChildren.push({ name: `New Address ${++idx}`, value: disp, displayValue: `Type ${pType}: ${disp}`, offset: infoOffset + off, length: paramLen });
        if (pLen < 4) break;
        off = Math.min(info.length, off + pLen + ((4 - (pLen % 4)) % 4));
      }
      detail += `, ${idx} new address(es)`;
    } else if ((causeCode === 12 || causeCode === 13) && info.length > 0) {
      // User Initiated Abort / Protocol Violation: UTF-8 reason text.
      const text = bytesToString(info).replace(/\0+$/, '');
      if (text) detail += `: ${text}`;
    }

    // Never discard cause-specific info: always expose the raw hex too.
    if (info.length > 0) {
      infoChildren.push({ name: 'Cause Specific Info', value: bytesToHex(info), displayValue: bytesToHex(info), offset: infoOffset, length: info.length });
    }

    children.push({
      name: `Cause: ${causeName}`,
      value: causeCode,
      displayValue: detail,
      description: `Cause Code ${causeCode}, Length ${causeLen}`,
      offset: causeOffset,
      length: causeLen,
      children: infoChildren.length > 0 ? infoChildren : undefined,
    });
  }
  return children;
}

/** Parse HEARTBEAT / HEARTBEAT_ACK Heartbeat Info TLV. */
function parseHeartbeatInfo(body: PacketReader): ParsedField[] {
  const children: ParsedField[] = [];
  while (body.remaining >= 4) {
    const tlvOffset = body.absoluteOffset;
    const infoType = body.readUint16();
    const infoLen = body.readUint16();
    if (infoLen < 4 || infoLen - 4 > body.remaining) break; // malformed
    const info = body.readBytes(infoLen - 4);
    // Each Heartbeat Info TLV is padded to a 4-byte boundary; skip the
    // padding so a following TLV is not misaligned.
    const infoPad = (4 - (infoLen % 4)) % 4;
    if (infoPad > 0 && body.remaining > 0) {
      body.skip(Math.min(infoPad, body.remaining));
    }
    children.push({
      name: `Heartbeat Info (Type ${infoType})`,
      value: bytesToHex(info),
      displayValue: `${info.length} bytes`,
      description: 'Heartbeat information TLV',
      offset: tlvOffset,
      length: infoLen,
    });
  }
  return children;
}

/**
 * SCTP parser.
 */
export function parseSCTP(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 12) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const segLen = reader.remaining;
  const segCopy = reader.peekBytes(segLen);
  const rawEnd = startOffset + segLen;

  // 1-2. Ports.
  const srcPort = reader.fieldUint16('Source Port Number', {
    displayValue: (v) => portName(v),
    description: 'Source port number',
  });
  const dstPort = reader.fieldUint16('Destination Port Number', {
    displayValue: (v) => portName(v),
    description: 'Destination port number',
  });
  // 3. Verification Tag.
  reader.fieldUint32('Verification Tag', {
    displayValue: (v) => `${hx(v, 8)} (${v})`,
    description: 'Verification tag',
  });
  // 4. Checksum + CRC32c verification (bytes 8..11 zeroed for the computation).
  const storedChecksumOffset = reader.absoluteOffset;
  const storedChecksum = reader.fieldUint32('Checksum', {
    displayValue: (v) => hx(v, 8),
    description: 'SCTP checksum (CRC32c, RFC 4960)',
  });

  const verifyCopy = new Uint8Array(segCopy);
  const checksumIdx = storedChecksumOffset - startOffset;
  verifyCopy[checksumIdx] = 0;
  verifyCopy[checksumIdx + 1] = 0;
  verifyCopy[checksumIdx + 2] = 0;
  verifyCopy[checksumIdx + 3] = 0;
  const computedCrc = calculateCRC32c(verifyCopy) >>> 0;
  const crcOk = computedCrc === storedChecksum;
  reader.customField('Checksum Verification', crcOk ? 'correct' : 'incorrect', `${crcOk ? 'CRC32c correct' : `CRC32c incorrect, expected ${hx(computedCrc, 8)}`}`, storedChecksumOffset, 4, {
    description: 'SCTP CRC32c verification over the whole datagram with checksum bytes zeroed',
    checksumStatus: crcOk ? 'valid' : 'invalid',
    isError: crcOk ? undefined : true,
  });

  context.transportProto = 'sctp';
  context.srcPort = srcPort;
  context.dstPort = dstPort;

  // 5. Chunk loop (each chunk body bounded by a sub reader).
  const chunkSummaries: string[] = [];
  let firstDataPpid: number | null = null;
  let firstDataPayload: Uint8Array | null = null;
  let firstDataPayloadOffset: number | undefined;
  let firstChunkType: number | null = null;
  let chunkCount = 0;

  while (reader.remaining >= 4 && chunkCount < 128) {
    const chunkStartCursor = reader.cursor;
    const chunkOffset = reader.absoluteOffset;
    const chunkType = reader.readUint8();
    const chunkFlags = reader.readUint8();
    const chunkLength = reader.readUint16();

    if (chunkLength < 4) {
      // Malformed length: rewind to the chunk start and stop.
      reader.seek(chunkStartCursor);
      break;
    }

    // A chunk whose declared length runs past the captured bytes (snaplen
    // truncation or a short/malformed frame) is still decoded as far as the
    // available bytes allow; every field length below uses the actual bytes.
    const declaredBodyLen = chunkLength - 4;
    const bodyLen = Math.min(declaredBodyLen, reader.remaining);
    const chunkTruncated = bodyLen < declaredBodyLen;

    if (firstChunkType === null) firstChunkType = chunkType;
    const typeName = SCTP_CHUNK_TYPES[chunkType] || `Chunk ${chunkType}`;
    const baseCursor = reader.cursor;
    const body = reader.createSubReader(bodyLen);
    const chunkChildren: ParsedField[] = [
      { name: 'Chunk Type', value: chunkType, displayValue: `${typeName} (${chunkType})`, offset: chunkOffset, length: 1 },
      { name: 'Chunk Flags', value: chunkFlags, displayValue: hx(chunkFlags, 2), offset: chunkOffset + 1, length: 1 },
      { name: 'Chunk Length', value: chunkLength, displayValue: `${chunkLength} bytes`, offset: chunkOffset + 2, length: 2 },
    ];
    let chunkDesc = typeName;

    if (chunkType === 0 && body.remaining >= 12) {
      // DATA chunk: explicit I/U/B/E flags.
      const iFlag = (chunkFlags >> 3) & 1;
      const uFlag = (chunkFlags >> 2) & 1;
      const bFlag = (chunkFlags >> 1) & 1;
      const eFlag = chunkFlags & 1;
      const tsn = body.readUint32();
      const streamId = body.readUint16();
      const ssn = body.readUint16();
      const ppid = body.readUint32();
      const userData = body.readRemaining();
      if (firstDataPpid === null) {
        firstDataPpid = ppid;
        if (userData.length > 0) {
          firstDataPayload = userData;
          firstDataPayloadOffset = chunkOffset + 16;
        }
      }
      const ppidName = SCTP_PPID[ppid] || `PPID ${ppid}`;
      chunkDesc = `DATA (I: ${iFlag}, U: ${uFlag}, B: ${bFlag}, E: ${eFlag}, TSN: ${tsn}, Stream: ${streamId}, SSN: ${ssn}, ${ppidName})`;
      chunkChildren.push(
        { name: 'I Flag (SACK immediately, RFC 7053)', value: iFlag, displayValue: `${iFlag}`, offset: chunkOffset + 1, length: 1, bitOffset: 4, bitLength: 1 },
        { name: 'U Flag (Unordered)', value: uFlag, displayValue: `${uFlag}`, offset: chunkOffset + 1, length: 1, bitOffset: 5, bitLength: 1 },
        { name: 'B Flag (Beginning Fragment)', value: bFlag, displayValue: `${bFlag}`, offset: chunkOffset + 1, length: 1, bitOffset: 6, bitLength: 1 },
        { name: 'E Flag (Ending Fragment)', value: eFlag, displayValue: `${eFlag}`, offset: chunkOffset + 1, length: 1, bitOffset: 7, bitLength: 1 },
        { name: 'TSN (Transmission Sequence Number)', value: tsn, displayValue: `${tsn} (${hx(tsn, 8)})`, offset: chunkOffset + 4, length: 4 },
        { name: 'Stream Identifier', value: streamId, displayValue: `${streamId}`, offset: chunkOffset + 8, length: 2 },
        { name: 'Stream Sequence Number (SSN)', value: ssn, displayValue: `${ssn}`, offset: chunkOffset + 10, length: 2 },
        { name: 'Payload Protocol Identifier (PPID)', value: ppid, displayValue: `${ppidName} (${ppid})`, offset: chunkOffset + 12, length: 4 },
        { name: 'User Data', value: bytesToHex(userData), displayValue: `${userData.length} bytes`, offset: chunkOffset + 16, length: userData.length },
      );
    } else if ((chunkType === 1 || chunkType === 2) && body.remaining >= 16) {
      // INIT / INIT_ACK.
      const init = parseInitChunk(body, chunkOffset);
      chunkChildren.push(...init.children);
      chunkDesc = `${typeName} (${init.desc})`;
    } else if (chunkType === 3 && body.remaining >= 12) {
      // SACK.
      const sack = parseSackChunk(body, chunkOffset);
      chunkChildren.push(...sack.children);
      chunkDesc = `SACK (${sack.desc})`;
    } else if ((chunkType === 4 || chunkType === 5) && body.remaining >= 4) {
      // HEARTBEAT / HEARTBEAT_ACK.
      const hb = parseHeartbeatInfo(body);
      chunkChildren.push(...hb);
      chunkDesc = `${typeName} (${hb.length} info TLV(s))`;
    } else if (chunkType === 6 || chunkType === 9) {
      // ABORT (6) has the T-bit; ERROR (9) has reserved chunk flags.
      if (chunkType === 6) {
        const tBit = chunkFlags & 0x01;
        chunkChildren.push({ name: 'T Bit (Tag Reflected)', value: tBit, displayValue: `${tBit}`, offset: chunkOffset + 1, length: 1, bitOffset: 7, bitLength: 1 });
      }
      const causes = parseCauseTlvs(body);
      chunkChildren.push(...causes);
      chunkDesc = `${typeName} (${causes.length} cause(s))`;
    } else if (chunkType === 7 && body.remaining >= 4) {
      // SHUTDOWN.
      const cumTsnAck = body.readUint32();
      chunkChildren.push({ name: 'Cumulative TSN Ack', value: cumTsnAck, displayValue: `${cumTsnAck}`, offset: chunkOffset + 4, length: 4 });
      chunkDesc = `SHUTDOWN (CumTSN: ${cumTsnAck})`;
    } else if (chunkType === 14) {
      // SHUTDOWN_COMPLETE: T-bit only (RFC 4960 section 3.3.5).
      const tBit = chunkFlags & 0x01;
      chunkChildren.push({ name: 'T Bit (Tag Reflected)', value: tBit, displayValue: `${tBit}`, offset: chunkOffset + 1, length: 1, bitOffset: 7, bitLength: 1 });
    } else if (chunkType === 8) {
      // SHUTDOWN_ACK: no T-bit and no parameters.
      chunkDesc = typeName;
    } else if (chunkType === 10) {
      // COOKIE_ECHO: the body is the State Cookie.
      const cookie = body.readRemaining();
      chunkChildren.push({
        name: 'Cookie',
        value: bytesToHex(cookie),
        displayValue: cookie.length > 0 ? bytesToHex(cookie) : '(empty)',
        offset: chunkOffset + 4,
        length: cookie.length,
      });
      chunkDesc = `COOKIE_ECHO (${cookie.length} bytes cookie)`;
    } else {
      // COOKIE_ACK / AUTH / other: raw body.
      const otherData = body.readRemaining();
      if (otherData.length > 0) {
        chunkChildren.push({ name: 'Chunk Data', value: bytesToHex(otherData), displayValue: `${otherData.length} bytes`, offset: chunkOffset + 4, length: otherData.length });
      }
    }

    // Align the parent reader past the bounded chunk body.
    const consumed = reader.cursor - baseCursor;
    if (consumed === 0) reader.skip(bodyLen);
    else if (consumed !== bodyLen) reader.seek(baseCursor + bodyLen);

    // 4-byte chunk padding, never past the buffer end.
    const padding = (4 - (chunkLength % 4)) % 4;
    if (padding > 0 && reader.remaining > 0) {
      reader.skip(Math.min(padding, reader.remaining));
    }

    chunkSummaries.push(chunkDesc);
    chunkCount++;

    const chunkSpan = Math.min(chunkLength + padding, rawEnd - chunkOffset);
    reader.customField(`Chunk: ${typeName}`, chunkType, chunkDesc, chunkOffset, chunkSpan, {
      description: `SCTP chunk (Type ${chunkType}, Length ${chunkLength})`,
      children: chunkChildren,
      tags: chunkTruncated ? ['Truncated'] : undefined,
    });
  }

  // Dispatch the first DATA chunk by PPID (fall back to the raw sctp_ppid ref).
  let nextProtocol: NextProto = null;
  if (firstDataPpid !== null) {
    const ppidProto = registry.getProtocolBySctpPpid(firstDataPpid);
    nextProtocol = ppidProto ?? { ns: 'sctp_ppid', value: firstDataPpid };
  }

  const chunksStr = chunkSummaries.slice(0, 3).join('; ') + (chunkSummaries.length > 3 ? '...' : '');
  const docKey = firstChunkType === null
    ? 'cd_feature_sctp_general'
    : (CHUNK_DOCKEYS[firstChunkType] || 'cd_feature_sctp_general');

  return {
    id: `layer_sctp_${startOffset}`,
    protocol: 'SCTP',
    layerCategory: 'Transport',
    summary: `Stream Control Transmission Protocol, Src: ${srcPort}, Dst: ${dstPort}, [${chunksStr}]`,
    headerLength: 12,
    offset: startOffset,
    length: Math.min(segLen, reader.absoluteOffset - startOffset),
    fields: reader.fields,
    payload: firstDataPayload,
    payloadOffset: firstDataPayloadOffset,
    nextProtocol,
    docKey,
    color: '#3b82f6',
  };
}

// Registration.
registry.register('sctp', parseSCTP);
registry.registerIpProto(132, 'sctp');
registry.registerSctpPpid(1, 'iua');
registry.registerSctpPpid(2, 'm2ua');
registry.registerSctpPpid(3, 'm3ua');
registry.registerSctpPpid(4, 'sua');
registry.registerSctpPpid(5, 'm2pa');
registry.registerSctpPpid(18, 's1ap');
registry.registerSctpPpid(27, 'x2ap');
registry.registerSctpPpid(46, 'diameter');
registry.registerSctpPpid(47, 'diameter-dtls');
registry.registerSctpPpid(60, 'ngap');
registry.registerSctpPpid(61, 'xnap');
registry.registerSctpPpid(62, 'f1ap');
