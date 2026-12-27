/**
 * Core Packet Decoder Engine - public barrel (Phase 1A frozen contract).
 */

export type { ASN1Element } from './asn1';
export {
  convertASN1ToFields,
  decodeOID,
  decodeSNMPVarBindException,
  decodeSignedInteger,
  getASN1TypeName,
  parseASN1,
  parseNestedBER,
} from './asn1';

export type { StartProtocolOption } from './decoder';
export { decodePacket, START_PROTOCOL_OPTIONS } from './decoder';

export { detectInitialProtocol } from './detector';

export { PacketReader } from './PacketReader';
export type { BigFieldOptions, CustomFieldOptions, FieldOptions } from './PacketReader';

export { ProtocolRegistry, registry } from './registry';

export type {
  ChecksumStatus,
  DecodedPacket,
  DecodeOptions,
  DetectionCandidate,
  DetectionResult,
  FieldRange,
  LayerCategory,
  ParsedField,
  ParsedLayer,
  ParseContext,
  ProtocolNamespace,
  ProtocolParserFunc,
  ProtocolRef,
} from './types';

export type { ExtractedHex } from './utils';
export {
  bytesToHex,
  bytesToIPv4,
  bytesToIPv6,
  bytesToMac,
  bytesToNtpTime,
  bytesToPtpTime,
  bytesToString,
  bytesToUnixTime,
  calculateCRC32c,
  calculateChecksum16,
  calculateIPv4PseudoChecksum,
  calculateIPv6PseudoChecksum,
  extractHexFromInput,
  hexToBytes,
  sanitizeHexString,
  toHex,
} from './utils';