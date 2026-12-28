// frontend/src/features/packet-decoder/parsers/link/ethernet.ts
// Ethernet II / IEEE 802.3 / 802.1Q / 802.1ad (QinQ) parser.
import type { ParsedField, ParsedLayer, ParseContext, ProtocolRef } from '../../engine/types';
import { PacketReader } from '../../engine/PacketReader';
import { registry } from '../../engine/registry';
import { bytesToMac, toHex } from '../../engine/utils';

type NextProto = ProtocolRef | string | null;

/** Hex with exactly one leading 0x prefix (guards against 0x0x double prefixes). */
function hx(value: number, width: number): string {
  const raw = toHex(value, width);
  return '0x' + (raw.startsWith('0x') ? raw.slice(2) : raw);
}

/** Well-known EtherType names. */
export const ETHER_TYPE_NAMES: Record<number, string> = {
  0x0800: 'IPv4 (Internet Protocol version 4)',
  0x0801: 'X.75 Internet',
  0x0805: 'X.25 Level 3',
  0x0806: 'ARP (Address Resolution Protocol)',
  0x0808: 'Frame Relay ARP',
  0x0842: 'Wake-on-LAN',
  0x22f3: 'TRILL (Transparent Interconnection of Lots of Links)',
  0x22f4: 'IS-IS over Ethernet',
  0x6003: 'DECnet Phase IV',
  0x6558: 'Transparent Ethernet Bridging (Trans Ether Bridging)',
  0x6559: 'Raw Frame Relay',
  0x8035: 'RARP (Reverse Address Resolution Protocol)',
  0x809b: 'AppleTalk (EtherTalk)',
  0x80f3: 'AARP (AppleTalk Address Resolution Protocol)',
  0x8100: '802.1Q (VLAN-tagged frame)',
  0x8137: 'Novell IPX',
  0x8138: 'Novell, Inc.',
  0x814c: 'SNMP over Ethernet',
  0x86dd: 'IPv6 (Internet Protocol version 6)',
  0x876b: 'TCP/IP Compression',
  0x876c: 'IP Autonomous Systems',
  0x876d: 'Secure Data',
  0x8808: 'Ethernet Flow Control (Pause Frame) / EPON (IEEE 802.3)',
  0x8809: 'Slow Protocols (LACP / EFM OAM / Marker)',
  0x8847: 'MPLS Unicast',
  0x8848: 'MPLS Multicast',
  0x8863: 'PPPoE Discovery Stage',
  0x8864: 'PPPoE Session Stage',
  0x8870: 'Jumbo Frames',
  0x887b: 'HomePNA / HomePlug',
  0x888e: 'EAP over LAN (802.1X)',
  0x88a8: '802.1ad (Provider Bridging / S-VLAN / QinQ)',
  0x880b: 'PPP (Point-to-Point Protocol)',
  0x880c: 'GSMP (General Switch Management Protocol)',
  0x88b8: 'GOOSE (IEC 61850)',
  0x88ba: 'GSE (IEC 61850)',
  0x88b7: 'IEEE 802 OUI Extended EtherType',
  0x88c7: 'IEEE 802.11 Pre-Authentication (802.11i)',
  0x88cc: 'LLDP (Link Layer Discovery Protocol)',
  0x88cd: 'SERCOS III',
  0x88e1: 'HomePlug AV MME',
  0x88e3: 'MRP (Media Redundancy Protocol)',
  0x88e5: 'MACsec (802.1AE MAC Security)',
  0x88e7: 'PBB (Provider Backbone Bridges, 802.1ah)',
  0x88f5: 'MVRP (Multiple VLAN Registration Protocol)',
  0x88f6: 'MMRP (Multiple Multicast Registration Protocol)',
  0x88f7: 'PTP (Precision Time Protocol / IEEE 1588)',
  0x88fa: 'RRPP (Rapid Ring Protection Protocol)',
  0x8902: 'CFM / ITU-T Y.1731 (Ethernet OAM)',
  0x8906: 'FCoE (Fibre Channel over Ethernet)',
  0x8914: 'FCoE Initialization Protocol (FIP)',
  0x8915: 'RoCE (RDMA over Converged Ethernet v1)',
  0x893b: 'TRILL Fine Grained Labeling (FGL)',
  0x8946: 'TRILL RBridge Channel',
  0x9000: 'Ethernet Configuration Testing Protocol (Loopback)',
  0x9100: 'QinQ (VLAN Double Tagging)',
  0x9200: 'QinQ (VLAN Double Tagging Alt)',
  0xab37: 'BIERv6 (Bit Index Explicit Replication over IPv6)',
};

const VLAN_TPIDS: ReadonlySet<number> = new Set([0x8100, 0x88a8, 0x9100, 0x9200, 0x9300]);

/** Display label distinguishing 802.1ad S-Tags from legacy QinQ TPIDs. */
function vlanTpidLabel(tpid: number): string {
  if (tpid === 0x8100) return 'IEEE 802.1Q / C-Tag';
  if (tpid === 0x88a8) return 'IEEE 802.1ad / S-Tag';
  if (tpid === 0x9100 || tpid === 0x9200 || tpid === 0x9300) return 'QinQ / Legacy double-tag TPID';
  return 'VLAN TPID';
}

/** DSAP values that commonly start an IEEE 802.2 LLC payload. */
const LLC_DSAP_HEURISTIC: ReadonlySet<number> = new Set([
  0x04, 0x06, 0x08, 0x0c, 0x20, 0x42, 0x7e, 0x80, 0xaa, 0xbc, 0xe0, 0xf0, 0xfe,
]);

interface VlanTagInfo {
  tpid: number;
  pcp: number;
  dei: number;
  vid: number;
  offset: number;
}

/** MAC sub-bit fields (I/G and G/L). */
function macSubfields(macBytes: Uint8Array, baseOffset: number): ParsedField[] {
  const firstByte = macBytes[0] ?? 0;
  const igBit = firstByte & 0x01;
  const glBit = (firstByte >> 1) & 0x01;
  return [
    {
      name: 'IG Bit (Individual/Group)',
      value: igBit,
      displayValue: igBit === 0 ? '0 (Individual / Unicast)' : '1 (Group / Multicast/Broadcast)',
      description: 'bit 0: 0 = unicast address, 1 = multicast/broadcast address',
      offset: baseOffset,
      length: 1,
      bitOffset: 7,
      bitLength: 1,
    },
    {
      name: 'LG Bit (Globally/Locally Administered)',
      value: glBit,
      displayValue: glBit === 0 ? '0 (Globally Unique / OUI Enforced)' : '1 (Locally Administered)',
      description: 'bit 1: 0 = globally unique (IEEE OUI), 1 = locally administered',
      offset: baseOffset,
      length: 1,
      bitOffset: 6,
      bitLength: 1,
    },
  ];
}

/**
 * Ethernet II / 802.1Q / 802.1ad / IEEE 802.3 length-frame parser.
 *
 * Emits exactly one header layer (MACs + tags + EtherType/Length). 802.3
 * length frames (Length field <= 1500, checked even when VLAN tags are
 * present) are handed to LLC / SNAP / Novell Raw with the payload sliced to
 * the declared frame length so padding/FCS never leaks upward.
 */
export function parseEthernet(reader: PacketReader, context: ParseContext): ParsedLayer | null {
  if (reader.remaining < 14) {
    return null;
  }

  const startOffset = reader.absoluteOffset;
  const initialCursor = reader.cursor;

  // 1. Destination MAC (6 bytes).
  const dstMacOffset = reader.absoluteOffset;
  const dstMacBytes = reader.readBytes(6);
  const dstMacStr = bytesToMac(dstMacBytes);
  reader.customField('Destination MAC', dstMacStr, dstMacStr, dstMacOffset, 6, {
    description: 'Destination MAC address (6 bytes)',
    children: macSubfields(dstMacBytes, dstMacOffset),
  });
  context.metadata['dstMac'] = dstMacStr;

  // 2. Source MAC (6 bytes).
  const srcMacOffset = reader.absoluteOffset;
  const srcMacBytes = reader.readBytes(6);
  const srcMacStr = bytesToMac(srcMacBytes);
  reader.customField('Source MAC', srcMacStr, srcMacStr, srcMacOffset, 6, {
    description: 'Source MAC address (6 bytes)',
    children: macSubfields(srcMacBytes, srcMacOffset),
  });
  context.metadata['srcMac'] = srcMacStr;

  // 3. VLAN tags / EtherType / Length.
  let currentType = reader.readUint16();
  const vlanTags: VlanTagInfo[] = [];
  let hasInnerType = true;
  let hasVlanTpid = false;

  while (VLAN_TPIDS.has(currentType) && reader.remaining >= 2) {
    const tagOffset = reader.absoluteOffset - 2;
    const tpid = currentType;
    hasVlanTpid = true;
    const tciOffset = reader.absoluteOffset;
    const tci = reader.readUint16();
    const pcp = (tci >> 13) & 0x07;
    const dei = (tci >> 12) & 0x01;
    const vid = tci & 0x0fff;
    vlanTags.push({ tpid, pcp, dei, vid, offset: tagOffset });

    const tagName = tpid === 0x8100
      ? '802.1Q VLAN Tag'
      : tpid === 0x88a8
        ? '802.1ad Service VLAN Tag (S-Tag)'
        : `QinQ VLAN Tag (${hx(tpid, 4)})`;
    reader.customField(tagName, tci, `VID: ${vid}, CoS: ${pcp}`, tagOffset, 4, {
      description: `VLAN encapsulation (TPID ${hx(tpid, 4)}, VID ${vid})`,
      children: [
        {
          name: 'TPID (Tag Protocol Identifier)',
          value: tpid,
          displayValue: `${hx(tpid, 4)} (${vlanTpidLabel(tpid)})`,
          description: 'VLAN tag protocol identifier (0x8100 = 802.1Q C-Tag, 0x88A8 = 802.1ad S-Tag, 0x9100/0x9200 = legacy QinQ TPID)',
          offset: tagOffset,
          length: 2,
        },
        {
          name: 'TCI (Tag Control Information)',
          value: tci,
          displayValue: `${hx(tci, 4)} (Priority: ${pcp}, DEI: ${dei}, VID: ${vid})`,
          description: 'VLAN tag control information (16 bits)',
          offset: tciOffset,
          length: 2,
          children: [
            {
              name: 'Priority Code Point (PCP / CoS)',
              value: pcp,
              displayValue: `${pcp} (Priority ${pcp})`,
              description: '802.1p priority (3 bits, 0-7)',
              offset: tciOffset,
              length: 2,
              bitOffset: 0,
              bitLength: 3,
            },
            {
              name: 'Drop Eligible Indicator (DEI / CFI)',
              value: dei,
              displayValue: dei === 0 ? '0 (Ineligible for drop)' : '1 (Eligible for drop)',
              description: 'Drop eligible indicator (1 bit)',
              offset: tciOffset,
              length: 2,
              bitOffset: 3,
              bitLength: 1,
            },
            {
              name: 'VLAN Identifier (VID)',
              value: vid,
              displayValue: `${vid} (${hx(vid, 3)})`,
              description: 'VLAN ID (12 bits, 1-4094)',
              offset: tciOffset,
              length: 2,
              bitOffset: 4,
              bitLength: 12,
            },
          ],
        },
      ],
    });

    if (reader.remaining >= 2) {
      currentType = reader.readUint16();
    } else {
      hasInnerType = false;
      break;
    }
  }

  if (VLAN_TPIDS.has(currentType) && reader.remaining < 2) {
    // Truncated VLAN tag: the TPID we just read is not an inner EtherType.
    hasInnerType = false;
    hasVlanTpid = true;
  }

  const headerLength = reader.cursor - initialCursor;
  let nextProtocol: NextProto = null;
  let payload: Uint8Array | null;
  let payloadOffset: number | undefined;
  let is8023 = false;

  if (hasInnerType && currentType <= 1500) {
    // IEEE 802.3 length frame: Length field <= 1500 even with VLAN tags present.
    is8023 = true;
    const declaredLen = Math.min(currentType, reader.remaining);
    const peek = reader.peekBytes(3);
    const isNovellRaw = peek.length >= 2 && peek[0] === 0xff && peek[1] === 0xff;
    const isSnap = peek.length >= 3 && peek[0] === 0xaa && peek[1] === 0xaa && peek[2] === 0x03;
    const looksLLC =
      !isNovellRaw &&
      !isSnap &&
      peek.length >= 3 &&
      peek[0] === peek[1] &&
      LLC_DSAP_HEURISTIC.has(peek[0] ?? -1) &&
      (peek[2] === 0x03 || peek[2] === 0x00);

    reader.customField('Length', currentType, `${currentType} bytes (${hx(currentType, 4)})`, headerEndOffsetOf(reader, 2), 2, {
      description: 'IEEE 802.3 frame length (<= 1500 bytes)',
    });

    // Slice payload to the declared 802.3 frame length: no Ethernet padding / FCS leak.
    payloadOffset = reader.absoluteOffset;
    payload = reader.readBytes(declaredLen);
    context.metadata['frameLength'] = currentType;
    nextProtocol = isNovellRaw ? 'novell-raw' : isSnap ? 'snap' : looksLLC ? 'llc' : 'llc';
  } else if (hasInnerType) {
    // Ethernet II frame.
    const etherTypeOffset = reader.absoluteOffset - 2;
    const etherTypeName = ETHER_TYPE_NAMES[currentType] || 'Unknown EtherType';
    reader.customField('EtherType', currentType, `${etherTypeName} (${hx(currentType, 4)})`, etherTypeOffset, 2, {
      description: `Ethernet carried protocol (EtherType ${hx(currentType, 4)})`,
    });
    context.etherType = currentType;
    nextProtocol = { ns: 'ethertype', value: currentType };
    payloadOffset = reader.absoluteOffset;
    payload = reader.readRemaining();
  } else {
    // Truncated directly after VLAN tag(s): nothing more to carry.
    payloadOffset = reader.absoluteOffset;
    payload = reader.readRemaining();
  }

  // Publish VLAN state for upper layers (e.g. LLC -> GVRP routing).
  context.vlanTags = vlanTags.map((t) => t.vid);
  context.metadata['vlanTags'] = vlanTags.map((t) => ({ tpid: t.tpid, pcp: t.pcp, dei: t.dei, vid: t.vid }));
  context.metadata['l2Protocol'] = is8023 ? 'ieee-802.3' : 'ethernet-ii';

  let summary = `Ethernet, Src: ${srcMacStr}, Dst: ${dstMacStr}`;
  const firstVlan = vlanTags[0];
  const lastVlan = vlanTags[vlanTags.length - 1];
  if (vlanTags.length === 1 && firstVlan) {
    summary += `, VLAN ID: ${firstVlan.vid}`;
  } else if (vlanTags.length > 1 && firstVlan && lastVlan) {
    summary += `, QinQ S-VID: ${firstVlan.vid}, C-VID: ${lastVlan.vid}`;
  }
  if (is8023) {
    summary += `, 802.3 Length: ${currentType}`;
  } else if (hasInnerType) {
    summary += `, Type: ${(ETHER_TYPE_NAMES[currentType] || hx(currentType, 4)).split(' ')[0]}`;
  }

  const protocolTitle = is8023
    ? 'IEEE 802.3'
    : vlanTags.length > 1
      ? 'Ethernet II (QinQ)'
      : vlanTags.length === 1
        ? 'Ethernet II (802.1Q)'
        : 'Ethernet II';

  return {
    id: `layer_eth_${startOffset}`,
    protocol: protocolTitle,
    layerCategory: 'Link',
    summary,
    headerLength,
    offset: startOffset,
    length: headerLength + (payload === null ? 0 : payload.length),
    fields: reader.fields,
    payload,
    payloadOffset,
    nextProtocol,
    docKey: vlanTags.length >= 2
      ? 'cd_feature_eth_qinq'
      : vlanTags.length === 1 || hasVlanTpid
        ? 'cd_feature_eth_vlan'
        : is8023
          ? 'cd_feature_eth_format'
          : 'cd_feature_eth_II',
    color: '#3b82f6',
  };
}

/** Offset of a field ending `bytes` before the current cursor. */
function headerEndOffsetOf(reader: PacketReader, bytes: number): number {
  return reader.absoluteOffset - bytes;
}

// Registration.
registry.register('ethernet', parseEthernet, ['eth', 'ethernet-ii', 'eth2', 'vlan', 'qinq']);
registry.registerEtherType(0x0800, 'ipv4');
registry.registerEtherType(0x0806, 'arp');
registry.registerEtherType(0x86dd, 'ipv6');
registry.registerEtherType(0x8847, 'mpls');
registry.registerEtherType(0x8848, 'mpls');
registry.registerEtherType(0x8863, 'pppoe');
registry.registerEtherType(0x8864, 'pppoe');
registry.registerEtherType(0x8809, 'lacp');
registry.registerEtherType(0x88cc, 'lldp');
registry.registerEtherType(0x8902, 'cfm');
registry.registerEtherType(0x22f4, 'isis');
registry.registerEtherType(0x888e, 'eapol');
registry.registerEtherType(0x8808, 'pause');
registry.registerEtherType(0x8100, 'ethernet');
registry.registerEtherType(0x88a8, 'ethernet');
registry.registerEtherType(0x9100, 'ethernet');
registry.registerEtherType(0x9200, 'ethernet');
registry.registerEtherType(0x9300, 'ethernet');
