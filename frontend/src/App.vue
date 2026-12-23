<template>
  <div
    class="flex h-screen w-screen flex-col overflow-hidden bg-bg-primary font-sans text-text-primary"
  >
    <TitleBar />

    <div class="flex min-h-0 flex-1">
      <aside
        class="flex shrink-0 flex-col overflow-hidden border-r border-border bg-bg-secondary transition-[width] duration-300 ease-in-out"
        :class="collapsed ? 'w-[68px]' : 'w-[150px]'"
      >
        <nav
          id="app-sidebar-navigation"
          aria-label="主导航"
          class="scrollbar-custom min-h-0 flex-1 space-y-1 overflow-y-auto p-2"
        >
          <button
            v-for="item in menuItems"
            :key="item.key"
            type="button"
            :aria-label="item.label"
            :aria-current="activeKey === item.key ? 'page' : undefined"
            :title="collapsed ? item.label : undefined"
            class="flex h-11 w-full items-center rounded-lg border text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            :class="[
              collapsed ? 'justify-center px-0' : 'gap-3 px-3',
              activeKey === item.key
                ? 'border-accent/30 bg-accent-bg text-accent shadow-glow'
                : 'border-transparent text-text-secondary hover:bg-bg-hover hover:text-text-primary',
            ]"
            @click="handleNav(item.key)"
          >
            <component :is="item.icon" class="size-5 shrink-0" aria-hidden="true" />
            <span v-if="!collapsed" class="truncate font-medium">{{ item.label }}</span>
          </button>
        </nav>

        <button
          type="button"
          aria-controls="app-sidebar-navigation"
          :aria-expanded="!collapsed"
          :aria-label="collapsed ? '展开侧边栏' : '折叠侧边栏'"
          :title="collapsed ? '展开侧边栏' : '折叠侧边栏'"
          class="flex h-12 w-full shrink-0 items-center justify-center border-t border-border text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          @click="collapsed = !collapsed"
        >
          <ChevronsLeft
            class="size-[18px] transition-transform duration-300"
            :class="collapsed ? 'rotate-180' : ''"
            aria-hidden="true"
          />
        </button>
      </aside>

      <main class="scrollbar-custom relative min-h-0 min-w-0 flex-1 overflow-auto bg-bg-primary p-6">
        <router-view v-slot="{ Component }">
          <Suspense>
            <template #default>
              <keep-alive :include="['NetworkCalc', 'SNMPQuery']">
                <component :is="Component" />
              </keep-alive>
            </template>
            <template #fallback>
              <RouteLoading />
            </template>
          </Suspense>
        </router-view>
      </main>
    </div>

    <Toaster />
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, watch, onUnmounted } from "vue";
import { useRouter, useRoute } from "vue-router";
import {
  Activity,
  BookOpen,
  ChevronsLeft,
  ClipboardCheck,
  Cpu,
  Crosshair,
  FileDiff,
  FolderOpen,
  Globe,
  LayoutTemplate,
  Network,
  Play,
  Plus,
  Search,
  Server,
  Settings,
  Terminal,
  Wrench,
} from "@lucide/vue";
import TitleBar from "@/components/common/TitleBar.vue";
import RouteLoading from "@/components/common/RouteLoading.vue";
import { Toaster } from "@/shared/components/ui";
import { useTheme } from "@/composables/useTheme";
import { useTaskexecStore } from "@/stores/taskexecStore";

const router = useRouter();
const route = useRoute();
const taskexecStore = useTaskexecStore();

// 初始化主题
useTheme();

const collapsed = ref(false);
const activeKey = ref("Devices");

const menuItems = [
  { key: "Devices", label: "设备资产", icon: Server },
  { key: "HardwareInventory", label: "硬件清单", icon: Cpu },
  { key: "Inspection", label: "设备巡检", icon: ClipboardCheck },
  { key: "Commands", label: "命令管理", icon: Terminal },
  { key: "ParseTemplates", label: "解析模板", icon: LayoutTemplate },
  { key: "Tasks", label: "任务创建", icon: Plus },
  { key: "TaskExecution", label: "任务执行", icon: Play },
  { key: "Topology", label: "拓扑图谱", icon: Network },
  { key: "PlanCompare", label: "规划比对", icon: FileDiff },
  { key: "NetworkCalc", label: "子网计算", icon: Globe },
  { key: "ConfigForge", label: "配置生成", icon: Wrench },
  { key: "ProtocolRef", label: "端口速查", icon: BookOpen },
  { key: "BatchPing", label: "批量 Ping", icon: Crosshair },
  { key: "Tracert", label: "路径探测", icon: Activity },
  { key: "FileServers", label: "文件服务器", icon: FolderOpen },
  { key: "SNMPQuery", label: "SNMP 查询", icon: Search },
  { key: "Settings", label: "系统设置", icon: Settings },
];

watch(
  () => route.name,
  (name) => {
    if (name) {
      activeKey.value = name as string;
    }
  },
  { immediate: true },
);

function handleNav(key: string) {
  activeKey.value = key;
  router.push({ name: key });
}

onMounted(() => {
  taskexecStore.initListeners();

  // 预加载高频页面，提升用户体验
  setTimeout(() => {
    import("@/views/Devices.vue");
    import("@/views/Tasks.vue");
    import("@/views/TaskExecution.vue");
  }, 1000);
});

onUnmounted(() => {
  taskexecStore.cleanupListeners();
});
</script>
