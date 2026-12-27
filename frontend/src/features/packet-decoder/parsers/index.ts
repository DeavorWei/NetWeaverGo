// 统一注册全部协议解析器（Phase 1：32 个 B 级协议，后续阶段逐步追加）

// Link Layer
import './link/ethernet'
import './link/llc'
import './link/ppp'
import './link/pppoe'
import './link/hdlc'
import './link/stp'
import './link/lacp'
import './link/lldp'
import './link/isis'

// MPLS Layer
import './mpls/mpls'

// Network Layer
import './network/arp'
import './network/gre'
import './network/icmp'
import './network/icmpv6'
import './network/igmp'
import './network/ipInIp'
import './network/ipv4'
import './network/mld'
import './network/spfc'
import './network/vrrp'

// Transport Layer
import './transport/tcp'
import './transport/udp'
import './transport/sctp'

// Application Layer
import './application/bfd'
import './application/dhcp'
import './application/diameter'
import './application/http'
import './application/ntp'
import './application/radius'
import './application/rip'
import './application/syslog'
import './application/vxlan'
