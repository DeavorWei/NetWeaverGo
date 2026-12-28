/**
 * Core Packet Decoder Engine - namespaced protocol parser registry.
 *
 * Every lookup space (EtherType, IP-Protocol, IPv6 extension header, PPP,
 * TCP/UDP ports, SCTP PPID, PCAP DLT) is an ISOLATED map, so the number 6
 * registered as an EtherType can never collide with IP-Protocol 6 (TCP).
 */

import type { PacketReader } from './PacketReader';
import type { ParseContext, ParsedLayer, ProtocolNamespace, ProtocolRef, ProtocolParserFunc } from './types';

const NUMERIC_REF_ORDER: ProtocolNamespace[] = ['ethertype', 'ipproto', 'ipv6ext', 'ppp', 'dlt', 'sctp_ppid'];

export class ProtocolRegistry {
  private parsers: Map<string, ProtocolParserFunc> = new Map();
  private etherTypeMap: Map<number, string> = new Map();
  private ipProtoMap: Map<number, string> = new Map();
  private ipv6ExtMap: Map<number, string> = new Map();
  private pppProtoMap: Map<number, string> = new Map();
  private tcpPortMap: Map<number, string[]> = new Map();
  private udpPortMap: Map<number, string[]> = new Map();
  private sctpPpidMap: Map<number, string> = new Map();
  private dltMap: Map<number, string> = new Map();

  constructor() {
    // Standard PCAP / PCAPNG link-type header mappings.
    this.registerDlt(1, 'ethernet'); // LINKTYPE_ETHERNET
    this.registerDlt(9, 'ppp'); // LINKTYPE_PPP
    this.registerDlt(12, 'raw-ip'); // DLT_RAW (BSD)
    this.registerDlt(101, 'raw-ip'); // LINKTYPE_RAW
    this.registerDlt(104, 'hdlc'); // DLT_C_HDLC (Cisco HDLC)
    this.registerDlt(105, 'ieee80211'); // LINKTYPE_IEEE802_11
    this.registerDlt(107, 'fr'); // DLT_FR (Frame Relay)
    this.registerDlt(113, 'linux-sll'); // LINKTYPE_LINUX_SLL (cooked capture v1)
    this.registerDlt(228, 'ipv4'); // DLT_IPV4
    this.registerDlt(229, 'ipv6'); // DLT_IPV6
    this.registerDlt(276, 'linux-sll2'); // LINKTYPE_LINUX_SLL2 (cooked capture v2)
  }

  // ------------------------------------------------------------------
  // Registration
  // ------------------------------------------------------------------

  /** Register (or replace) a protocol parser; aliases point at it too. */
  register(name: string, parser: ProtocolParserFunc, aliases: string[] = []): void {
    const key = name.toLowerCase();
    this.parsers.set(key, parser);
    for (const alias of aliases) {
      this.parsers.set(alias.toLowerCase(), parser);
    }
  }

  registerEtherType(etherType: number, protocolName: string): void {
    this.etherTypeMap.set(etherType, protocolName.toLowerCase());
  }

  registerIpProto(proto: number, protocolName: string): void {
    this.ipProtoMap.set(proto, protocolName.toLowerCase());
  }

  registerIpv6Ext(nextHeader: number, protocolName: string): void {
    this.ipv6ExtMap.set(nextHeader, protocolName.toLowerCase());
  }

  registerPppProto(proto: number, protocolName: string): void {
    this.pppProtoMap.set(proto, protocolName.toLowerCase());
  }

  /** TCP port mapping; multiple candidates per port are supported. */
  registerTcpPort(port: number, protocolName: string): void {
    this.addPortCandidate(this.tcpPortMap, port, protocolName.toLowerCase());
  }

  /** UDP port mapping; multiple candidates per port are supported. */
  registerUdpPort(port: number, protocolName: string): void {
    this.addPortCandidate(this.udpPortMap, port, protocolName.toLowerCase());
  }

  registerSctpPpid(ppid: number, protocolName: string): void {
    this.sctpPpidMap.set(ppid, protocolName.toLowerCase());
  }

  registerDlt(linkType: number, protocolName: string): void {
    this.dltMap.set(linkType, protocolName.toLowerCase());
  }

  private addPortCandidate(map: Map<number, string[]>, port: number, name: string): void {
    const list = map.get(port);
    if (list) {
      if (!list.includes(name)) list.push(name);
    } else {
      map.set(port, [name]);
    }
  }

  // ------------------------------------------------------------------
  // Lookup (each namespace is isolated)
  // ------------------------------------------------------------------

  getProtocolByEtherType(etherType: number): string | undefined {
    return this.etherTypeMap.get(etherType);
  }

  getProtocolByIpProto(proto: number): string | undefined {
    return this.ipProtoMap.get(proto);
  }

  getProtocolByIpv6Ext(nextHeader: number): string | undefined {
    return this.ipv6ExtMap.get(nextHeader);
  }

  getProtocolByPppProto(proto: number): string | undefined {
    return this.pppProtoMap.get(proto);
  }

  getProtocolBySctpPpid(ppid: number): string | undefined {
    return this.sctpPpidMap.get(ppid);
  }

  getProtocolByDlt(linkType: number): string | undefined {
    return this.dltMap.get(linkType);
  }

  /** Primary TCP protocol (destination port preferred over source). */
  getProtocolByTcpPort(srcPort: number, dstPort: number): string | undefined {
    return this.getCandidatesByTcpPort(srcPort, dstPort)[0];
  }

  /** Primary UDP protocol (destination port preferred over source). */
  getProtocolByUdpPort(srcPort: number, dstPort: number): string | undefined {
    return this.getCandidatesByUdpPort(srcPort, dstPort)[0];
  }

  /** Multi-candidate TCP lookup: destination-port candidates first. */
  getCandidatesByTcpPort(srcPort: number, dstPort: number): string[] {
    return this.mergeCandidates(this.tcpPortMap.get(dstPort), this.tcpPortMap.get(srcPort));
  }

  /** Multi-candidate UDP lookup: destination-port candidates first. */
  getCandidatesByUdpPort(srcPort: number, dstPort: number): string[] {
    return this.mergeCandidates(this.udpPortMap.get(dstPort), this.udpPortMap.get(srcPort));
  }

  private mergeCandidates(first: string[] | undefined, second: string[] | undefined): string[] {
    const out: string[] = [];
    for (const list of [first, second]) {
      for (const name of list ?? []) {
        if (!out.includes(name)) out.push(name);
      }
    }
    return out;
  }

  /**
   * Resolve a typed / bare next-protocol reference to its primary
   * parser name (null when the namespace has no mapping).
   */
  resolveRef(ref: ProtocolRef | string | number): string | null {
    if (typeof ref === 'string') return ref.toLowerCase();
    if (typeof ref === 'number') return this.resolveNumericRef(ref, 0);
    return this.resolveTypedRef(ref);
  }

  private resolveTypedRef(ref: ProtocolRef): string | null {
    const value = ref.value;
    switch (ref.ns) {
      case 'name':
        return typeof value === 'string' ? value.toLowerCase() : String(value);
      case 'ethertype':
        return this.etherTypeMap.get(Number(value)) ?? null;
      case 'ipproto':
        return this.ipProtoMap.get(Number(value)) ?? null;
      case 'ipv6ext':
        return this.ipv6ExtMap.get(Number(value)) ?? null;
      case 'ppp':
        return this.pppProtoMap.get(Number(value)) ?? null;
      case 'tcp':
        return this.tcpPortMap.get(Number(value))?.[0] ?? null;
      case 'udp':
        return this.udpPortMap.get(Number(value))?.[0] ?? null;
      case 'sctp_ppid':
        return this.sctpPpidMap.get(Number(value)) ?? null;
      case 'dlt':
        return this.dltMap.get(Number(value)) ?? null;
      default:
        return null;
    }
  }

  private resolveNumericRef(value: number, depth: number): string | null {
    const ns = NUMERIC_REF_ORDER[depth];
    if (!ns) return null;
    const name = this.resolveTypedRef({ ns, value });
    return name ?? this.resolveNumericRef(value, depth + 1);
  }

  /**
   * All parser-name candidates for a reference, in probe order.
   * TCP / UDP port refs yield the full multi-candidate list.
   */
  getCandidates(ref: ProtocolRef | string | number): string[] {
    if (typeof ref === 'string') return [ref.toLowerCase()];
    if (typeof ref === 'number') {
      const out: string[] = [];
      for (const ns of NUMERIC_REF_ORDER) {
        const name = this.resolveTypedRef({ ns, value: ref });
        if (name && !out.includes(name)) out.push(name);
      }
      return out;
    }
    if (ref.ns === 'tcp' || ref.ns === 'udp') {
      const map = ref.ns === 'tcp' ? this.tcpPortMap : this.udpPortMap;
      return [...(map.get(Number(ref.value)) ?? [])];
    }
    const primary = this.resolveTypedRef(ref);
    return primary ? [primary] : [];
  }

  /** True when at least one candidate for the ref is a registered parser. */
  canParse(ref: ProtocolRef | string | number | null | undefined): boolean {
    if (ref === null || ref === undefined) return false;
    return this.getCandidates(ref).some((name) => this.parsers.has(name));
  }

  /** Get the parser function behind a name / number / typed reference. */
  getParser(nameOrId: string | number | ProtocolRef): ProtocolParserFunc | undefined {
    if (typeof nameOrId === 'string') return this.parsers.get(nameOrId.toLowerCase());
    const name = this.resolveRef(nameOrId);
    return name ? this.parsers.get(name) : undefined;
  }

  hasParser(name: string): boolean {
    return this.parsers.has(name.toLowerCase());
  }

  /**
   * Parse one layer for a next-protocol reference. When several
   * candidates exist (shared TCP/UDP ports), each candidate is probed
   * against a forked reader and the FIRST non-null result wins.
   */
  parseLayer(
    ref: ProtocolRef | string | number,
    reader: PacketReader,
    context: ParseContext,
  ): ParsedLayer | null {
    const candidates = this.getCandidates(ref).filter((name) => this.parsers.has(name));
    delete context.metadata['lastParserError'];
    let lastErr: string | undefined;
    for (const name of candidates) {
      const parser = this.parsers.get(name);
      if (!parser) continue;
      const probed = reader.fork();
      // Probe each candidate against an isolated copy of the context so a
      // failed/partial candidate can never leak metadata or hand-off state
      // into the next candidate (or into the caller on overall failure).
      const probeContext: ParseContext = {
        ...context,
        metadata: { ...context.metadata },
      };
      // Never carry a previous candidate's failure into this probe.
      delete probeContext.metadata['lastParserError'];
      try {
        const layer = parser(probed, probeContext);
        if (layer) {
          // Commit the winning candidate's field/metadata changes back to the
          // shared context only after it returned a non-null layer.
          const target = context as unknown as Record<string, unknown>;
          const source = probeContext as unknown as Record<string, unknown>;
          for (const key of Object.keys(source)) {
            if (key === 'metadata') continue;
            target[key] = source[key];
          }
          for (const key of Object.keys(context.metadata)) {
            if (!(key in probeContext.metadata)) delete context.metadata[key];
          }
          for (const key of Object.keys(probeContext.metadata)) {
            context.metadata[key] = probeContext.metadata[key];
          }
          reader.adopt(probed);
          return layer;
        }
      } catch (err) {
        // A failing candidate must not block the remaining candidates.
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }
    // Only expose a parser error when every candidate failed.
    if (lastErr !== undefined) context.metadata['lastParserError'] = lastErr;
    return null;
  }

  /** Canonical names of all registered parsers (sorted). */
  listRegisteredProtocols(): string[] {
    const names = new Set<string>();
    for (const key of this.parsers.keys()) names.add(key);
    return [...names].sort();
  }
}

/** Shared singleton used by the decoder and all protocol parsers. */
export const registry = new ProtocolRegistry();
