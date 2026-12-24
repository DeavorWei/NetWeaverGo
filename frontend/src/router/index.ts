import { createRouter, createWebHashHistory } from 'vue-router'

// 页面 - 懒加载，降低首屏资源体积
const Devices = () => import('../views/Devices.vue')
const Commands = () => import('../views/Commands.vue')
const Tasks = () => import('../views/Tasks.vue')
const TaskExecution = () => import('../views/TaskExecution.vue')
const NetworkCalc = () => import('../views/Tools/NetworkCalc.vue')
const ProtocolRef = () => import('../views/Tools/ProtocolRef.vue')
const ConfigForge = () => import('../views/Tools/ConfigForge.vue')
const BatchPing = () => import('../views/Tools/BatchPing.vue')
const Tracert = () => import('../views/Tools/Tracert.vue')
const FileServers = () => import('../views/Tools/FileServers.vue')
const Settings = () => import('../views/Settings.vue')
const Topology = () => import('../views/Topology.vue')
const PlanCompare = () => import('../views/PlanCompare.vue')
const SNMPQuery = () => import('../views/SNMP/SNMPQuery.vue')
const ParseTemplates = () => import('../views/ParseTemplates.vue')
const HardwareInventory = () => import('../views/HardwareInventory.vue')
const Inspection = () => import('../views/Inspection.vue')

const routes = [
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
    path: '/parse-templates',
    name: 'ParseTemplates',
    component: ParseTemplates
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
    path: '/tools/protocol',
    name: 'ProtocolRef',
    component: ProtocolRef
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
  }
]

const router = createRouter({
  history: createWebHashHistory(),
  routes
})

export default router
