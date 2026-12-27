/**
 * Core Packet Decoder Engine - frozen data contract (Phase 1A).
 *
 * These types are the stable boundary between the engine and the
 * protocol parser modules (Phase 1B). Do not change exported shapes.
 */

/** Protocol layer category used for coloring / grouping in the UI. */
export type LayerCategory = 'Link' | 'MPLS' | 'Network' | 'Transport' | 'Application' | 'Routing' | 'Payload';

/**
 * Lookup namespace for resolving the next protocol of a layer.
 * Namespaces keep identifiers isolated: EtherType 6 and IP-Protocol 6
 * are completely different protocol keys.
 */
export type ProtocolNamespace = 'name' | 'ethertype' | 'ipproto' | 'ipv6ext' | 'ppp' | 'tcp' | 'udp' | 'sctp_ppid' | 'dlt';

/** Typed next-protocol reference (preferred over bare string/number). */
export interface ProtocolRef {
  ns: ProtocolNamespace;
  value: string | number;
}

export type ChecksumStatus = 'valid' | 'invalid' | 'unchecked' | 'zero';

/** Highlight selection for the hex view. */
export interface FieldRange {
  /** Absolute byte offset inside the whole packet (0-based). */
  offset: number;
  length: number;
  /** Bit offset inside the first byte of the range (MSB-0). */
  bitOffset?: number;
  bitLength?: number;
}

/** Structured field produced by a protocol parser. */
export interface ParsedField {
  name: string;
  /** Raw value: number | bigint | string | Uint8Array | boolean | null. */
  value: unknown;
  displayValue?: string;
  description?: string;
  /** Absolute byte offset of the field inside the whole packet. */
  offset: number;
  length: number;
  bitOffset?: number;
  bitLength?: number;
  children?: ParsedField[];
  tags?: string[];
  isError?: boolean;
  checksumStatus?: ChecksumStatus;
}

/** One decoded protocol layer. */
export interface ParsedLayer {
  id: string;
  protocol: string;
  layerCategory: LayerCategory;
  summary: string;
  /** Header length in bytes (payload excluded). */
  headerLength: number;
  /** Absolute byte offset of the layer inside the whole packet. */
  offset: number;
  /** Total length in bytes (header + payload covered by this layer). */
  length: number;
  fields: ParsedField[];
  /** Upper-layer payload carried by this layer (slice of the packet). */
  payload?: Uint8Array | null;
  /** Absolute offset of the payload inside the whole packet. */
  payloadOffset?: number;
  /** Next protocol; typed refs are preferred over bare string/number. */
  nextProtocol?: ProtocolRef | string | number | null;
  docKey?: string;
  color?: string;
  rawHex?: string;
  truncated?: boolean;
  isError?: boolean;
  warnings?: string[];
}

/** Alternative protocol hypothesis produced by the detector. */
export interface DetectionCandidate {
  protocol: string;
  confidence: number;
  reason: string;
}

/** Result of start-protocol detection. */
export interface DetectionResult {
  initialProtocol: string;
  confidence: number;
  reason: string;
  /** True when the protocol was forced by the user (Decode-As / DLT). */
  manual?: boolean;
  /** All scored hypotheses, sorted by confidence (best first). */
  candidates?: DetectionCandidate[];
}

/** Options for decodePacket. */
export interface DecodeOptions {
  /** Manual Decode-As override (e.g. 'ipv4', 'ethernet', 'raw-ip'). */
  startProtocol?: string;
  /** PCAP link-type header value (DLT) for L2 dispatch. */
  linkType?: number;
  /** Maximum number of decoded layers (default 16). */
  maxDepth?: number;
}

/** Complete decode result. */
export interface DecodedPacket {
  rawHex: string;
  rawBytes: Uint8Array;
  length: number;
  layers: ParsedLayer[];
  detection: DetectionResult;
  error?: string | null;
  warnings: string[];
}

/** Mutable state shared between the chained layer parsers. */
export interface ParseContext {
  rawBytes: Uint8Array;
  currentOffset: number;
  layers: ParsedLayer[];

  // Info handed over between protocol layers
  l2Protocol?: string;
  etherType?: number;
  vlanId?: number;
  vlanTags?: number[];
  ipVersion?: number;
  srcIp?: string;
  dstIp?: string;
  srcIpBytes?: Uint8Array;
  dstIpBytes?: Uint8Array;
  ipProto?: number;
  srcPort?: number;
  dstPort?: number;
  transportProto?: 'tcp' | 'udp' | 'sctp';
  isFragment?: boolean;
  metadata: Record<string, unknown>;
}

/** Protocol parser signature (registered in the engine registry). */
import type { PacketReader } from './PacketReader';
export type ProtocolParserFunc = (reader: PacketReader, context: ParseContext) => ParsedLayer | null;