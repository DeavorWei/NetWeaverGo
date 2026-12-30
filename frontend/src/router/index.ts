import { createRouter, createWebHashHistory, isNavigationFailure } from 'vue-router'
import { getLogger } from '@/utils/logger'
import { toast } from '@/shared/composables/useToast'

// 页面 - 懒加载，降低首屏资源体积
const Devices = () => import('../views/Devices.vue')
const Commands = () => import('../views/Commands.vue')
const Tasks = () => import('../views/Tasks.vue')
const TaskExecution = () => import('../views/TaskExecution.vue')
const NetworkCalc = () => import('../views/Tools/NetworkCalc.vue')
const PacketDecoder = () => import('../views/Tools/PacketDecoder.vue')
const ConfigForge = () => import('../views/Tools/ConfigForge.vue')
const BatchPing = () => import('../views/Tools/BatchPing.vue')
const Tracert = () => import('../views/Tools/Tracert.vue')
const FileServers = () => import('../views/Tools/FileServers.vue')
const Settings = () => import('../views/Settings.vue')
const Topology = () => import('../views/Topology.vue')
const PlanCompare = () => import('../views/PlanCompare.vue')
const SNMPQuery = () => import('../views/SNMP/SNMPQuery.vue')
const HardwareInventory = () => import('../views/HardwareInventory.vue')
const Inspection = () => import('../views/Inspection.vue')

export const routes = [
  {
    path: '/',
    redirect: '/devices'
  },
  {
    path: '/devices',
    name: 'Devices',
    component: Devices
  },
  {
    path: '/hardware-inventory',
    name: 'HardwareInventory',
    component: HardwareInventory
  },
  {
    path: '/inspection',
    name: 'Inspection',
    component: Inspection
  },
  {
    path: '/commands',
    name: 'Commands',
    component: Commands
  },
  {
    path: '/tasks',
    name: 'Tasks',
    component: Tasks
  },
  {
    path: '/task-execution',
    name: 'TaskExecution',
    component: TaskExecution
  },
  {
    path: '/tools/calc',
    name: 'NetworkCalc',
    component: NetworkCalc
  },
  {
    path: '/tools/packet-decoder',
    name: 'PacketDecoder',
    component: PacketDecoder
  },
  {
    path: '/tools/config',
    name: 'ConfigForge',
    component: ConfigForge
  },
  {
    path: '/tools/ping',
    name: 'BatchPing',
    component: BatchPing
  },
  {
    path: '/tools/tracert',
    name: 'Tracert',
    component: Tracert
  },
  {
    path: '/tools/fileservers',
    name: 'FileServers',
    component: FileServers
  },
  {
    path: '/settings',
    name: 'Settings',
    component: Settings
  },
  {
    path: '/topology-command-config',
    redirect: { path: '/settings', query: { tab: 'topologyCmd' } }
  },
  {
    path: '/discovery',
    redirect: '/tasks'
  },
  {
    path: '/topology',
    name: 'Topology',
    component: Topology
  },
  {
    path: '/plan-compare',
    name: 'PlanCompare',
    component: PlanCompare
  },

  {
    path: '/snmp-query',
    name: 'SNMPQuery',
    component: SNMPQuery
  },
  {
    // Catch-all: unknown/deep links land on the default page so the sidebar
    // highlight (driven by route.name) always matches the rendered view.
    path: '/:pathMatch(.*)*',
    name: 'NotFound',
    redirect: '/devices'
  }
]

const router = createRouter({
  history: createWebHashHistory(),
  routes
})

router.onError((err, to) => {
  getLogger().error(`路由导航错误: to=${to?.fullPath ?? 'unknown'}`, 'Router', err)
  toast.error('页面加载失败，请重试')
})

router.afterEach((to, from, failure) => {
  if (failure && !isNavigationFailure(failure, 16 /* NavigationFailureType.duplicated */)) {
    const f: unknown = failure
    const reason = f instanceof Error ? f.message : String(f)
    getLogger().warn(
      `路由导航未完成: from=${from.fullPath} to=${to.fullPath} reason=${reason}`,
      'Router',
    )
  }
})

export default router
