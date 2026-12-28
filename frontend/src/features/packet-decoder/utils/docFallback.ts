/**
 * Deterministic layer -> protocol-doc mapping helper.
 *
 * Resolution order (no fuzzy / substring matching, ever):
 *   1. `layer.docKey` when the parser supplied one directly;
 *   2. exact (case-insensitive) lookup of `layer.protocol` in
 *      `PROTOCOL_DOC_KEY_MAP`.
 * Returns `null` when no protocol documentation exists for the layer.
 */

import type { ParsedLayer } from '@/features/packet-decoder/engine';

/**
 * Exact protocol name -> protocol doc key map.
 *
 * Keys are uppercase protocol identifiers a parser may emit in
 * `ParsedLayer.protocol`; values are the canonical doc keys built by the
 * Phase-0 doc backend (HedEx HTML file basenames).
 */
export const PROTOCOL_DOC_KEY_MAP: Readonly<Record<string, string | undefined>> = {
  // 链路层
  'ETHERNET': 'cd_feature_eth_II',
  'ETHERNET II': 'cd_feature_eth_II',
  'ETHERNET II (QINQ)': 'cd_feature_eth_qinq',
  'ETHERNET II (802.1Q)': 'cd_feature_eth_vlan',
  '802.3': 'cd_feature_eth_format',
  'IEEE 802.3': 'cd_feature_eth_format',
  'LLC': 'cd_feature_eth_sap',
  'IEEE 802.3 LLC': 'cd_feature_eth_sap',
  'SNAP': 'cd_feature_eth_snap',
  'IEEE 802.3 SNAP': 'cd_feature_eth_snap',
  'NOVELL NETWARE 802.3 RAW': 'cd_feature_eth_netware',
  'VLAN': 'cd_feature_eth_vlan',
  '802.1Q': 'cd_feature_eth_vlan',
  'QINQ': 'cd_feature_eth_qinq',
  '802.1AD': 'cd_feature_eth_qinq',
  'GVRP': 'cd_feature_eth_gvrp',
  'STP': 'cd_feature_mstp_message_format',
  'RSTP': 'cd_feature_mstp_message_format',
  'MSTP': 'cd_feature_mstp_message_format',
  'LACP': 'cd_feature_lacp_message_format',
  'SLOW PROTOCOLS (EFM OAM)': 'cd_feature_eth-oam_efm',
  'MARKER PROTOCOL': 'cd_feature_lacp_message_format',
  'LLDP': 'cd_feature_lldp_message_format',
  'CFM': 'cd_feature_eth-oam_cfm',
  'CFM OAM (802.1AG / Y.1731)': 'cd_feature_eth-oam_cfm',
  '802.1AG': 'cd_feature_eth-oam_cfm',
  'EFM': 'cd_feature_eth-oam_efm',
  'EFM OAM (802.3AH)': 'cd_feature_eth-oam_efm',
  '802.3AH': 'cd_feature_eth-oam_efm',
  'ERPS': 'cd_feature_erps_format',
  'ERPS (G.8032)': 'cd_feature_erps_format',
  'RRPP': 'cd_feature_rrpp_message_format',
  'RPR': 'cd_feature_rpr_message_format',
  'RPR (IEEE 802.17)': 'cd_feature_rpr_message_format',
  'PPP': 'cd_feature_ppp_message_format',
  'LCP': 'cd_feature_ppp_message_format',
  'IPCP': 'cd_feature_ppp_message_format',
  'PAP': 'cd_feature_ppp_message_format',
  'CHAP': 'cd_feature_ppp_message_format',
  'PPPOE': 'cd_feature_pppoe_message_format',
  'PPPOED': 'cd_feature_pppoe_message_format',
  'PPPOES': 'cd_feature_pppoe_message_format',
  'PPPOE DISCOVERY': 'cd_feature_pppoe_message_format',
  'PPPOE SESSION': 'cd_feature_pppoe_message_format',
  'HDLC': 'cd_feature_hdlc_frame',
  'CISCO HDLC': 'cd_feature_hdlc_ip',
  'HDLC-FRAMED PPP': 'cd_feature_hdlc_ppp',
  'SLARP': 'cd_feature_hdlc_frame',
  'FR': 'cd_feature_fr_message',
  'FRAME RELAY': 'cd_feature_fr_message',
  'ATM': 'cd_feature_ATM_cell',
  'ATM CELL': 'cd_feature_ATM_cell',
  'ATM CELLS': 'cd_feature_ATM_cell',
  'ATM AAL5': 'cd_feature_ATM_AAL5_PDU_Format',
  'AAL5': 'cd_feature_ATM_AAL5_PDU_Format',
  'LINUX COOKED CAPTURE V1': undefined,
  'LINUX COOKED CAPTURE V2': undefined,
  'IEEE 802.11': undefined,
  'STP TCN BPDU': 'cd_feature_mstp_message_format',

  // MPLS / 隧道
  'MPLS': 'cd_feature_mpls-packet',
  'MPLS ECHO': 'cd_feature_mpls-packet-ping',
  'MPLS PING': 'cd_feature_mpls-packet-ping',
  'MPLS LSP PING': 'cd_feature_mpls-packet-ping',
  'LSP PING': 'cd_feature_mpls-packet-ping',
  'PWE3': 'cd_feature_ATM_PWE3',
  'ATM PWE3': 'cd_feature_ATM_PWE3',
  'LDP': 'cd_feature_mpls_ldp_message_format',
  'LDP HELLO': 'cd_feature_mpls_ldp_message_format_hello',
  'GRE': 'cd_feature_gre_message_format',
  'IP-IN-IP': 'cd_feature_ipinip_message_format',
  'IP IN IP': 'cd_feature_ipinip_message_format',
  '4IN6': 'cd_feature_ipinip_message_format',
  '6TO4': 'cd_feature_6to4_message_format',
  'VXLAN': 'cd_feature_vxlan',
  'VXLAN-GPE': 'cd_feature_vxlan',
  'GENEVE': undefined,
  'L2TP': 'cd_feature_l2tp-message_format',
  'L2TPV2': 'cd_feature_l2tp-message_format',
  'L2TPV3': 'cd_feature_l2tp-message_format',
  'L2TPV3 CONTROL': 'cd_feature_l2tp-message_format',
  'L2TPV3 DATA': 'cd_feature_l2tp-message_format',
  'L2TPV3 DATA (OVER UDP)': 'cd_feature_l2tp-message_format',
  'L2TP CONTROL': 'cd_feature_l2tp-message_format',
  'L2TP DATA': 'cd_feature_l2tp-message_format',
  'SR-MPLS': 'cd_feature_segment_routing_message',
  'SRV6': 'cd_feature_segment_routing_ipv6_message',

  // 网络层
  'IPV4': 'cd_feature_ip_message_format',
  'IP': 'cd_feature_ip_message_format',
  'IPV6': 'cd_feature_ipv6_message_format',
  'IPV6 HOP-BY-HOP': 'cd_feature_ipv6_message_format',
  'IPV6 FRAGMENT': 'cd_feature_ipv6_message_format',
  'ICMP': 'cd_feature_icmp_message',
  'ICMPV6': 'cd_feature_icmpv6_message',
  'ARP': 'cd_feature_ARP_message_format',
  'RARP': 'cd_feature_ARP_message_format',
  'NDP': 'cd_feature_icmpv6_message',
  'IGMP': 'cd_feature_igmp_message',
  'IGMPV1': 'cd_feature_igmpv1_message',
  'IGMPV2': 'cd_feature_igmpv2_message',
  'IGMPV3': 'cd_feature_igmpv3_report',
  'MLD': 'cd_feature_mld_message',
  'MLDV1': 'cd_feature_mld_message_v1',
  'MLDV2': 'cd_feature_mld_message',
  'VRRP': 'cd_feature_vrrp_message_format',
  'VRRPV2': 'cd_feature_vrrp_message_format',
  'VRRPV3': 'cd_feature_vrrp_message_format',
  'IPSEC': 'cd_feature_ipsec_format',
  'AH': 'cd_feature_ipsec_ah',
  'ESP': 'cd_feature_ipsec_esp',
  'IKE': 'cd_feature_ipsec_ike',
  'IKEV2': 'cd_feature_ipsec_ike',
  'ISAKMP (IKEV1)': 'cd_feature_ipsec_ike',
  'IKE NAT-T KEEPALIVE': 'cd_feature_ipsec_ike',
  'ESP (NAT-T)': 'cd_feature_ipsec_esp',
  'BIERV6': 'cd_feature_bierv6_message_format',
  'BIER': 'cd_feature_bierv6_message_format',
  'SPFC': 'cd_feature_spfc_message',
  'XSEC': 'cd_feature_xsec_format',

  // 传输层
  'TCP': 'cd_feature_tcp_message_format',
  'UDP': 'cd_feature_udp_message_format',
  'SCTP': 'cd_feature_sctp',
  'SCTP INIT': 'cd_feature_sctp_INIT',
  'SCTP INIT ACK': 'cd_feature_sctp_INIT_ACK',
  'SCTP DATA': 'cd_feature_sctp_DATA',
  'SCTP SACK': 'cd_feature_sctp_SACK',

  // 路由协议
  'OSPF': 'cd_feature_ospf_message',
  'OSPFV2': 'cd_feature_ospf_message',
  'OSPFV3': 'cd_feature_ospfv3_message',
  'BGP': 'cd_feature_bgp_message',
  'BGP OPEN': 'cd_feature_bgp_message_OPEN',
  'BGP UPDATE': 'cd_feature_bgp_message_Update',
  'BGP NOTIFICATION': 'cd_feature_bgp_message_NOTIFICATION',
  'BGP KEEPALIVE': 'cd_feature_bgp_message_KEEPALIVE',
  'BGP ROUTE-REFRESH': 'cd_feature_bgp_message_REFRESH',
  'EVPN': 'cd_feature_evpn_message',
  'NG MVPN': 'cd_feature_ngmvpn_message',
  'IS-IS': 'cd_feature_isis_message',
  'ISIS': 'cd_feature_isis_message',
  'RIP': 'cd_feature_rip_format',
  'RIPV1': 'cd_feature_rip_format',
  'RIPV2': 'cd_feature_rip_format',
  'RIPNG': 'cd_feature_ripng_format',
  'PIM': 'cd_feature_pim_message',
  'MSDP': 'cd_feature_msdp_message',
  'RSVP': 'cd_feature_rsvp_message_format',
  'RSVP-TE': 'cd_feature_rsvp_message_format',

  // 应用与网管
  'DHCP': 'cd_feature_dhcp_message_format',
  'BOOTP': 'cd_feature_booptp_message',
  'DHCPV6': 'cd_feature_dhcpv6_message_format',
  'DNS': 'cd_feature_dns_message_format',
  'DIAMETER': 'cd_feature_diameter_message_format',
  'RADIUS': 'cd_feature_radius_message',
  'SNMP': 'cd_feature_snmp_message',
  'SNMPV1': 'cd_feature_snmpv1_message',
  'SNMPV2C': 'cd_feature_snmpv2c_message',
  'SNMPV3': 'cd_feature_snmpv3_message',
  'NETCONF': 'cd_feature_netconf_message',
  'HTTP': 'cd_feature_application-layer',
  'HTTP/2': 'cd_feature_application-layer',
  'SYSLOG': 'cd_feature_application-layer',
  'NTP': 'cd_feature_ntp_message',
  'PTP': 'cd_feature_1588v2_message',
  '1588V2': 'cd_feature_1588v2_message',
  'BFD': 'cd_feature_bfd_message',
  'NETSTREAM': 'cd_feature_netstream_message_format',
  'NETSTREAM V5': 'cd_feature_netstream_message_format_v5',
  'NETSTREAM V9': 'cd_feature_netstream_message_format_v9',
  'NETSTREAM V8': 'cd_feature_netstream_message_format_v8',
  'IPFIX': 'cd_feature_netstream_message_format_ipfix',
  'IPFIX (V10)': 'cd_feature_netstream_message_format_ipfix',
  'SFLOW': 'cd_feature_sflow_message_format',
  'TWAMP': 'cd_feature_twamp_message',
  'TWAMP-CONTROL': 'cd_feature_twamp_message',
  'TWAMP-TEST': 'cd_feature_twamp_message',
  'STAMP': 'cd_feature_stamp_message',
  'IFIT': 'cd_feature_ifit_message',
  'IP FPM': 'cd_feature_ipfpm_message',
};

/** Resolve the protocol doc key for a decoded layer (exact match only). */
export function resolveDocKeyForLayer(layer: ParsedLayer): string | null {
  const direct = layer.docKey;
  if (typeof direct === 'string' && direct.trim() !== '') {
    return direct;
  }
  const protocol = layer.protocol.trim();
  if (protocol === '') return null;
  const mapped = PROTOCOL_DOC_KEY_MAP[protocol.toUpperCase()];
  if (typeof mapped === 'string' && mapped.trim() !== '') {
    return mapped;
  }
  return null;
}
