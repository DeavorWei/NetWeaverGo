<script setup lang="ts">
import { ref, computed } from 'vue'
import { Search } from '@lucide/vue'
import { Badge, Input, PageHeader } from '@/shared/components/ui'

interface PortItem {
  port: string | number
  protocol: string
  name: string
  description: string
}

interface ProtocolItem {
  number: number
  hex: string
  name: string
  description: string
}

const currentTab = ref<'port' | 'protocol'>('port')
const searchQuery = ref('')

const portsData: PortItem[] = [
  { port: '20/21', protocol: 'TCP', name: 'FTP', description: '文件传输协议 (20 数据, 21 控制)' },
  { port: 22, protocol: 'TCP', name: 'SSH', description: '安全外壳协议，用于安全远程登录' },
  { port: 23, protocol: 'TCP', name: 'Telnet', description: '不安全的远程登录协议' },
  { port: 25, protocol: 'TCP', name: 'SMTP', description: '简单邮件传输协议 (发送邮件)' },
  { port: 53, protocol: 'TCP/UDP', name: 'DNS', description: '域名系统 (UDP 为主，TCP 用于区域传输)' },
  { port: '67/68', protocol: 'UDP', name: 'DHCP', description: '动态主机配置协议 (67 服务端, 68 客户端)' },
  { port: 69, protocol: 'UDP', name: 'TFTP', description: '简单文件传输协议' },
  { port: 80, protocol: 'TCP', name: 'HTTP', description: '超文本传输协议' },
  { port: 110, protocol: 'TCP', name: 'POP3', description: '邮局协议版本3 (接收邮件)' },
  { port: 123, protocol: 'UDP', name: 'NTP', description: '网络时间协议' },
  { port: 143, protocol: 'TCP', name: 'IMAP', description: '因特网信息访问协议 (接收邮件)' },
  { port: '161/162', protocol: 'UDP', name: 'SNMP', description: '简单网络管理协议 (161 代理, 162 Trap)' },
  { port: 179, protocol: 'TCP', name: 'BGP', description: '边界网关协议' },
  { port: 443, protocol: 'TCP', name: 'HTTPS', description: '安全的超文本传输协议' },
  { port: 500, protocol: 'UDP', name: 'ISAKMP', description: 'IPsec Internet 安全关联和密钥管理协议' },
  { port: 514, protocol: 'UDP', name: 'Syslog', description: '系统日志服务' },
  { port: 520, protocol: 'UDP', name: 'RIP', description: '路由信息协议' },
  { port: 1812, protocol: 'UDP', name: 'RADIUS', description: '远程认证拨号用户服务 (认证和授权)' },
  { port: 1813, protocol: 'UDP', name: 'RADIUS', description: '远程认证拨号用户服务 (计费)' },
  { port: 3389, protocol: 'TCP', name: 'RDP', description: '远程桌面协议 (Windows)' },
  { port: 8080, protocol: 'TCP', name: 'HTTP Proxy', description: '常见的备用 HTTP 端口或代理端口' }
]

const protocolsData: ProtocolItem[] = [
  { number: 1, hex: '01', name: 'ICMP', description: '互联网控制消息协议' },
  { number: 2, hex: '02', name: 'IGMP', description: '互联网组管理协议' },
  { number: 4, hex: '04', name: 'IPv4', description: 'IPv4 封装' },
  { number: 6, hex: '06', name: 'TCP', description: '传输控制协议' },
  { number: 17, hex: '11', name: 'UDP', description: '用户数据报协议' },
  { number: 41, hex: '29', name: 'IPv6', description: 'IPv6 封装' },
  { number: 47, hex: '2F', name: 'GRE', description: '通用路由封装' },
  { number: 50, hex: '32', name: 'ESP', description: 'IPsec 封装安全有效载荷' },
  { number: 51, hex: '33', name: 'AH', description: 'IPsec 认证头' },
  { number: 58, hex: '3A', name: 'IPv6-ICMP', description: 'ICMP for IPv6' },
  { number: 88, hex: '58', name: 'EIGRP', description: '增强型内部网关路由协议' },
  { number: 89, hex: '59', name: 'OSPF', description: '开放式最短路径优先' },
  { number: 103, hex: '67', name: 'PIM', description: '协议独立组播' },
  { number: 112, hex: '70', name: 'VRRP', description: '虚拟路由器冗余协议' },
  { number: 115, hex: '73', name: 'L2TP', description: '第二层隧道协议' }
]

const filteredPorts = computed(() => {
  const q = searchQuery.value.toLowerCase().trim()
  if (!q) return portsData
  return portsData.filter(item => 
    item.name.toLowerCase().includes(q) ||
    String(item.port).toLowerCase().includes(q) ||
    item.description.toLowerCase().includes(q) ||
    item.protocol.toLowerCase().includes(q)
  )
})

const filteredProtocols = computed(() => {
  const q = searchQuery.value.toLowerCase().trim()
  if (!q) return protocolsData
  return protocolsData.filter(item => 
    item.name.toLowerCase().includes(q) ||
    String(item.number).includes(q) ||
    item.hex.toLowerCase().includes(q) ||
    item.description.toLowerCase().includes(q)
  )
})

const switchTab = (tab: 'port' | 'protocol') => {
  currentTab.value = tab
  searchQuery.value = ''
}
</script>

<template>
  <div class="animate-slide-in flex h-full w-full flex-col gap-4">
    <PageHeader
      title="端口速查"
      description="常用 TCP/UDP 服务端口与 IP 协议号快速参考"
    />

    <!-- 控制栏：分段切换与搜索 -->
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-3">
      <div
        class="inline-flex h-8 items-center gap-0.5 rounded-lg border border-border/60 bg-muted p-0.5"
        role="group"
        aria-label="速查分类"
      >
        <button
          type="button"
          :aria-pressed="currentTab === 'port'"
          class="h-full rounded-md px-3 text-xs font-medium transition-colors"
          :class="currentTab === 'port' ? 'bg-card text-foreground shadow-xs' : 'text-text-secondary hover:text-foreground'"
          @click="switchTab('port')"
        >
          常见端口
        </button>
        <button
          type="button"
          :aria-pressed="currentTab === 'protocol'"
          class="h-full rounded-md px-3 text-xs font-medium transition-colors"
          :class="currentTab === 'protocol' ? 'bg-card text-foreground shadow-xs' : 'text-text-secondary hover:text-foreground'"
          @click="switchTab('protocol')"
        >
          IP 协议号
        </button>
      </div>

      <div class="w-full sm:w-72">
        <Input
          v-model="searchQuery"
          placeholder="输入名称、端口或描述进行过滤..."
          clearable
        >
          <template #prefix>
            <Search class="size-3.5" aria-hidden="true" />
          </template>
        </Input>
      </div>
    </div>

    <!-- 常见端口表格视图 -->
    <div v-if="currentTab === 'port'" class="scrollbar-custom min-h-0 flex-1 overflow-auto rounded-xl border border-border bg-card shadow-card">
      <table class="min-w-full border-collapse text-left text-[13px]">
        <thead class="sticky top-0 bg-muted text-xs font-medium text-text-secondary">
          <tr class="border-b border-border">
            <th scope="col" class="w-28 px-5 py-2.5">端口</th>
            <th scope="col" class="w-32 px-5 py-2.5">协议</th>
            <th scope="col" class="w-36 px-5 py-2.5">名称</th>
            <th scope="col" class="px-5 py-2.5">描述</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-border/70">
          <template v-if="filteredPorts.length > 0">
            <tr
              v-for="item in filteredPorts"
              :key="item.name + item.port"
              class="transition-colors hover:bg-bg-hover/40"
            >
              <td class="whitespace-nowrap px-5 py-2.5 font-mono font-semibold text-foreground tabular-nums">
                {{ item.port }}
              </td>
              <td class="whitespace-nowrap px-5 py-2.5">
                <Badge variant="info" size="sm" class="font-mono">{{ item.protocol }}</Badge>
              </td>
              <td class="whitespace-nowrap px-5 py-2.5 font-medium text-foreground">
                {{ item.name }}
              </td>
              <td class="px-5 py-2.5 text-text-secondary">
                {{ item.description }}
              </td>
            </tr>
          </template>
          <tr v-else>
            <td colspan="4" class="px-5 py-12 text-center text-sm text-muted-foreground">
              未找到匹配的端口信息
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- IP协议号表格视图 -->
    <div v-if="currentTab === 'protocol'" class="scrollbar-custom min-h-0 flex-1 overflow-auto rounded-xl border border-border bg-card shadow-card">
      <table class="min-w-full border-collapse text-left text-[13px]">
        <thead class="sticky top-0 bg-muted text-xs font-medium text-text-secondary">
          <tr class="border-b border-border">
            <th scope="col" class="w-28 px-5 py-2.5">协议号</th>
            <th scope="col" class="w-28 px-5 py-2.5">十六进制</th>
            <th scope="col" class="w-36 px-5 py-2.5">名称</th>
            <th scope="col" class="px-5 py-2.5">描述</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-border/70">
          <template v-if="filteredProtocols.length > 0">
            <tr
              v-for="item in filteredProtocols"
              :key="item.name + item.number"
              class="transition-colors hover:bg-bg-hover/40"
            >
              <td class="whitespace-nowrap px-5 py-2.5 font-mono font-semibold text-foreground tabular-nums">
                {{ item.number }}
              </td>
              <td class="whitespace-nowrap px-5 py-2.5 font-mono text-muted-foreground tabular-nums">
                0x{{ item.hex }}
              </td>
              <td class="whitespace-nowrap px-5 py-2.5 font-medium text-foreground">
                {{ item.name }}
              </td>
              <td class="px-5 py-2.5 text-text-secondary">
                {{ item.description }}
              </td>
            </tr>
          </template>
          <tr v-else>
            <td colspan="4" class="px-5 py-12 text-center text-sm text-muted-foreground">
              未找到匹配的协议信息
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>