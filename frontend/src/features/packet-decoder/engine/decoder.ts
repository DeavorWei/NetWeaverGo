/**
 * Core Packet Decoder Engine - main decode loop (Phase 1A).
 *
 * Chains registered protocol parsers layer by layer, preserves trailing
 * payloads as Data / Payload layers, guards against zero progress and
 * depth overflow, and never fabricates fake zero-byte raw-IP link layers.
 */

import type {
  DecodedPacket,
  DecodeOptions,
  DetectionResult,
  LayerCategory,
  ParsedLayer,
  ParseContext,
  ProtocolRef,
} from './types';
import { PacketReader } from './PacketReader';
import { bytesToHex, extractHexFromInput, hexToBytes } from './utils';
import { detectInitialProtocol } from './detector';
import { registry } from './registry';

const DEFAULT_MAX_DEPTH = 16;

/** Curated manual Decode-As option entry for the UI dropdown. */
export interface StartProtocolOption {
  value: string;
  label: string;
  category: LayerCategory;
  description?: string;
}

/** Curated manual Decode-As options for the UI dropdown. */
export const START_PROTOCOL_OPTIONS: StartProtocolOption[] = [
  { value: 'ethernet', label: 'Ethernet II / 802.3', category: 'Link' },
  { value: 'arp', label: 'ARP / RARP', category: 'Network' },
  { value: 'ipv4', label: 'IPv4', category: 'Network' },
  { value: 'ipv6', label: 'IPv6', category: 'Network' },
  { value: 'icmp', label: 'ICMP', category: 'Network' },
  { value: 'icmpv6', label: 'ICMPv6', category: 'Network' },
  { value: 'igmp', label: 'IGMP', category: 'Network' },
  { value: 'gre', label: 'GRE', category: 'Network' },
  { value: 'mpls', label: 'MPLS', category: 'MPLS' },
  { value: 'isis', label: 'IS-IS', category: 'Routing' },
  { value: 'ospf', label: 'OSPF', category: 'Routing' },
  { value: 'bgp', label: 'BGP', category: 'Routing' },
  { value: 'pim', label: 'PIM', category: 'Routing' },
  { value: 'vrrp', label: 'VRRP', category: 'Routing' },
  { value: 'tcp', label: 'TCP', category: 'Transport' },
  { value: 'udp', label: 'UDP', category: 'Transport' },
  { value: 'sctp', label: 'SCTP', category: 'Transport' },
  { value: 'ppp', label: 'PPP', category: 'Link' },
  { value: 'pppoe', label: 'PPPoE', category: 'Link' },
  { value: 'l2tp', label: 'L2TP', category: 'Transport' },
  { value: 'stp', label: 'STP / RSTP / MSTP BPDU', category: 'Link' },
  { value: 'lacp', label: 'LACP / Slow Protocols', category: 'Link' },
  { value: 'lldp', label: 'LLDP', category: 'Link' },
  { value: 'rpr', label: 'RPR (IEEE 802.17)', category: 'Link' },
  { value: 'atm-nni', label: 'ATM (NNI)', category: 'Link', description: 'ATM cells with the 12-bit NNI cell header (no GFC field)' },
  { value: 'dhcp', label: 'DHCPv4', category: 'Application' },
  { value: 'dhcpv6', label: 'DHCPv6', category: 'Application' },
  { value: 'dns', label: 'DNS', category: 'Application' },
  { value: 'http', label: 'HTTP', category: 'Application' },
  { value: 'snmp', label: 'SNMP', category: 'Application' },
  { value: 'ntp', label: 'NTP', category: 'Application' },
  { value: 'radius', label: 'RADIUS', category: 'Application' },
  { value: 'diameter', label: 'Diameter', category: 'Application' },
  { value: 'netstream', label: 'NetStream / NetFlow / IPFIX', category: 'Application' },
  { value: 'sflow', label: 'sFlow', category: 'Application' },
  { value: 'ifit', label: 'IFIT', category: 'Application' },
  { value: 'ipfpm', label: 'IP FPM', category: 'Application' },
  { value: 'ah', label: 'AH (IPsec Authentication Header)', category: 'Network' },
  { value: 'atm', label: 'ATM', category: 'Link' },
  { value: 'atm-pwe3', label: 'ATM PWE3', category: 'MPLS' },
  { value: 'bfd', label: 'BFD', category: 'Routing' },
  { value: 'erps', label: 'ERPS (G.8032)', category: 'Link' },
  { value: 'esp', label: 'ESP (IPsec Encapsulating Security Payload)', category: 'Network' },
  { value: 'evpn', label: 'EVPN', category: 'Routing' },
  { value: 'fr', label: 'Frame Relay', category: 'Link' },
  { value: 'geneve', label: 'Geneve', category: 'Link' },
  { value: 'gvrp', label: 'GVRP', category: 'Link' },
  { value: 'hdlc', label: 'HDLC / Cisco HDLC', category: 'Link' },
  { value: 'ieee80211', label: 'IEEE 802.11 MAC', category: 'Link' },
  { value: 'ike', label: 'IKE / ISAKMP', category: 'Application' },
  { value: 'ipinip', label: 'IP-in-IP', category: 'Network' },
  { value: 'ldp', label: 'LDP', category: 'Routing' },
  { value: 'linux-sll', label: 'Linux Cooked Capture v1 (SLL)', category: 'Link' },
  { value: 'linux-sll2', label: 'Linux Cooked Capture v2 (SLL2)', category: 'Link' },
  { value: 'llc', label: 'IEEE 802.2 LLC / SNAP', category: 'Link' },
  { value: 'mld', label: 'MLD', category: 'Network' },
  { value: 'mpls-ping', label: 'MPLS LSP Ping / MPLS Echo', category: 'MPLS' },
  { value: 'msdp', label: 'MSDP', category: 'Routing' },
  { value: 'netconf', label: 'NETCONF', category: 'Application' },
  { value: 'oam', label: 'Ethernet OAM (CFM / EFM)', category: 'Link' },
  { value: 'ospfv3', label: 'OSPFv3', category: 'Routing' },
  { value: 'ptp', label: 'PTP (IEEE 1588)', category: 'Application' },
  { value: 'rip', label: 'RIP / RIPng', category: 'Routing' },
  { value: 'rrpp', label: 'RRPP', category: 'Link' },
  { value: 'rsvp', label: 'RSVP / RSVP-TE', category: 'Network' },
  { value: 'stamp', label: 'STAMP', category: 'Application' },
  { value: 'syslog', label: 'Syslog', category: 'Application' },
  { value: 'twamp', label: 'TWAMP', category: 'Application' },
  { value: 'vxlan', label: 'VXLAN', category: 'Link' },
  { value: 'xsec', label: 'Xsec', category: 'Network' },
  { value: 'srv6', label: 'SRv6 (SRH)', category: 'Routing' },
  { value: 'bierv6', label: 'BIERv6 / BIER', category: 'Network' },
  { value: 'spfc', label: 'SPFC (ICMPv6 Type 170)', category: 'Network' },
  { value: 'raw-ip', label: 'Raw IP (auto-detect v4 / v6)', category: 'Network' },
];

interface DecodeState {
  warnings: string[];
  payloadCounter: number;
}

/**
 * Decode-As options that select a mode variant of an existing parser.
 * The parser reads the flag from context.metadata, so the option value itself
 * (e.g. 'atm-nni') only has to be registered as a parser alias.
 */
const DECODE_AS_METADATA: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'atm-nni': { atmNni: true },
};

const ELLIPSIS = String.fromCharCode(46, 46, 46);

function emitDataLayer(
  state: DecodeState,
  layers: ParsedLayer[],
  payload: Uint8Array,
  payloadOffset: number,
  reason: string,
): void {
  state.payloadCounter++;
  const previewLen = Math.min(64, payload.length);
  const previewHex = bytesToHex(payload.subarray(0, previewLen));
  layers.push({
    id: `layer_payload_${state.payloadCounter}`,
    protocol: 'Data / Payload',
    layerCategory: 'Payload',
    summary: `Data (${payload.length} bytes) - ${reason}`,
    headerLength: payload.length,
    offset: payloadOffset,
    length: payload.length,
    fields: [
      {
        name: 'Data Length',
        value: payload.length,
        displayValue: `${payload.length} bytes`,
        offset: payloadOffset,
        length: payload.length,
      },
      {
        name: 'Data Preview',
        value: previewHex,
        displayValue: payload.length > 64 ? previewHex + ELLIPSIS : previewHex,
        offset: payloadOffset,
        length: previewLen,
      },
    ],
    payload: null,
    color: '#64748b',
  });
}

function buildDetection(
  rawBytes: Uint8Array,
  options: DecodeOptions | undefined,
  state: DecodeState,
): DetectionResult {
  const auto = detectInitialProtocol(rawBytes);
  const autoCandidate = {
    protocol: auto.initialProtocol,
    confidence: auto.confidence,
    reason: auto.reason,
  };

  if (options?.startProtocol) {
    let protocol = options.startProtocol;
    if (protocol === 'raw-ip') {
      const nibble = rawBytes.length > 0 ? (rawBytes[0] ?? 0) >> 4 : 0;
      if (nibble === 4) {
        protocol = 'ipv4';
      } else if (nibble === 6) {
        protocol = 'ipv6';
      } else {
        protocol = 'raw';
        state.warnings.push(
          `raw-ip override: first nibble ${nibble} is neither IPv4 nor IPv6, falling back to raw`,
        );
      }
    }
    const candidates = [
      { protocol, confidence: 1, reason: `Manual Decode-As: ${protocol}` },
      autoCandidate,
      ...(auto.candidates ?? []),
    ];
    return {
      initialProtocol: protocol,
      confidence: 1,
      reason: `Manual Decode-As override (${options.startProtocol})`,
      manual: true,
      candidates,
    };
  }

  if (options?.linkType !== undefined) {
    const byDlt = registry.getProtocolByDlt(options.linkType);
    if (byDlt) {
      let resolvedDlt = byDlt;
      if (resolvedDlt === 'raw-ip') {
        const nibble = rawBytes.length > 0 ? (rawBytes[0] ?? 0) >> 4 : 0;
        resolvedDlt = nibble === 4 ? 'ipv4' : nibble === 6 ? 'ipv6' : 'raw';
      }
      const candidates = [
        {
          protocol: resolvedDlt,
          confidence: 1,
          reason: `PCAP Link-Type (DLT ${options.linkType}) dispatch`,
        },
        autoCandidate,
        ...(auto.candidates ?? []),
      ];
      return {
        initialProtocol: resolvedDlt,
        confidence: 1,
        reason: `PCAP Link-Type (DLT ${options.linkType}) dispatch`,
        manual: true,
        candidates,
      };
    }
    state.warnings.push(`Unknown DLT ${options.linkType}, falling back to automatic detection`);
  }

  return auto;
}

/**
 * Decode a packet from a user-pasted hexadecimal input.
 *
 * Supports manual Decode-As (options.startProtocol, including raw-ip),
 * PCAP DLT dispatch (options.linkType), a maximum decode depth
 * (options.maxDepth, default 16) and always preserves trailing payloads
 * as a Data / Payload layer.
 */
export function decodePacket(rawHexInput: string, options?: DecodeOptions): DecodedPacket {
  const { hex, warnings } = extractHexFromInput(rawHexInput ?? '');
  const state: DecodeState = { warnings: [...warnings], payloadCounter: 0 };

  if (!hex) {
    const emptyBytes = new Uint8Array(0);
    return {
      rawHex: '',
      rawBytes: emptyBytes,
      length: 0,
      layers: [],
      detection: {
        initialProtocol: 'raw',
        confidence: 0,
        reason: 'No hexadecimal data in the input',
        candidates: [],
      },
      error: 'No valid hexadecimal packet data found in the input',
      warnings: state.warnings,
    };
  }

  let cleanHex = hex;
  if (cleanHex.length % 2 !== 0) {
    cleanHex += '0';
    if (!state.warnings.some((w) => w.toLowerCase().includes('odd'))) {
      state.warnings.push('Hex string length is odd, automatically padded with 0 at the end');
    }
  }

  const rawBytes = hexToBytes(cleanHex);
  const layers: ParsedLayer[] = [];
  const context: ParseContext = {
    rawBytes,
    currentOffset: 0,
    layers,
    metadata: {},
  };

  const detection = buildDetection(rawBytes, options, state);
  context.metadata = {
    ...context.metadata,
    initialProtocol: detection.initialProtocol,
    manual: detection.manual === true,
    ...(DECODE_AS_METADATA[detection.initialProtocol] ?? {}),
  };

  let nextRef: ProtocolRef | string | number | null = detection.initialProtocol;
  let currentOffset = 0;
  let currentBuffer: Uint8Array = rawBytes;
  let depth = 0;
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const visitedAtOffset = new Set<string>();
  const refKey = (ref: ProtocolRef | string | number): string =>
    typeof ref === 'object' ? `${ref.ns}:${ref.value}` : String(ref).toLowerCase();

  while (nextRef !== null && nextRef !== undefined && currentBuffer.length > 0) {
    if (depth >= maxDepth) {
      state.warnings.push(`Maximum decoding depth (${maxDepth}) reached, remaining bytes are emitted as payload`);
      emitDataLayer(state, layers, currentBuffer, currentOffset, "depth limit reached");
      break;
    }
    depth++;
    visitedAtOffset.add(refKey(nextRef));

    // Keep the cross-layer hand-off fields aligned with the actual next
    // reference (e.g. IPv4+AH -> L2TPv3 must not keep ipProto=51, and an
    // EtherType dispatch must refresh etherType).
    if (typeof nextRef === 'object' && nextRef !== null) {
      if (nextRef.ns === 'ipproto') context.ipProto = Number(nextRef.value);
      else if (nextRef.ns === 'ethertype') context.etherType = Number(nextRef.value);
    }

    context.currentOffset = currentOffset;
    const reader = new PacketReader(currentBuffer, currentOffset);

    let layer: ParsedLayer | null = null;
    try {
      layer = registry.parseLayer(nextRef, reader, context);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      state.warnings.push(`Exception while parsing layer (${String(nextRef)}): ${message}`);
    }

    if (!layer) {
      const lastParserErr = context.metadata?.['lastParserError'];
      const reason =
        typeof lastParserErr === 'string' && lastParserErr.length > 0
          ? `parser error for ${String(nextRef)}: ${lastParserErr}`
          : lastParserErr instanceof Error
            ? `parser error for ${String(nextRef)}: ${lastParserErr.message}`
            : `unregistered protocol ${String(nextRef)}`;
      emitDataLayer(
        state,
        layers,
        currentBuffer,
        currentOffset,
        reason,
      );
      break;
    }

    layers.push(layer);
    const payload = layer.payload;
    if (!payload || payload.length === 0) break;

    const nextOffset = layer.payloadOffset ?? currentOffset + layer.headerLength;
    const hasNextParser =
      layer.nextProtocol !== null &&
      layer.nextProtocol !== undefined &&
      registry.canParse(layer.nextProtocol);

    // Zero-progress guard: allow a single non-cyclic zero-byte wrapper transition
    // (e.g. IP-in-IP -> IPv4, Novell Raw -> IPX), but break on any cycle or repeat.
    const madeProgress = nextOffset > currentOffset || payload.length < currentBuffer.length;
    if (madeProgress) {
      visitedAtOffset.clear();
    } else if (hasNextParser) {
      const nextKey = refKey(layer.nextProtocol as ProtocolRef | string | number);
      if (visitedAtOffset.has(nextKey) || visitedAtOffset.size >= 2) {
        state.warnings.push('Layer made no offset progress, stopping to avoid an infinite loop');
        emitDataLayer(state, layers, payload, nextOffset, 'zero-progress guard');
        break;
      }
    } else {
      const reason =
        layer.nextProtocol === null || layer.nextProtocol === undefined
          ? 'payload without next protocol'
          : `next protocol ${String(layer.nextProtocol)} is not registered`;
      emitDataLayer(state, layers, payload, nextOffset, reason);
      break;
    }

    if (!hasNextParser) {
      const reason =
        layer.nextProtocol === null || layer.nextProtocol === undefined
          ? 'payload without next protocol'
          : `next protocol ${String(layer.nextProtocol)} is not registered`;
      emitDataLayer(state, layers, payload, nextOffset, reason);
      break;
    }

    currentOffset = nextOffset;
    currentBuffer = payload;
    nextRef = layer.nextProtocol as ProtocolRef | string | number;
  }

  return {
    rawHex: cleanHex,
    rawBytes,
    length: rawBytes.length,
    layers,
    detection,
    error: layers.length === 0 ? 'Unable to decode any protocol layer from the packet' : null,
    warnings: state.warnings,
  };
}
