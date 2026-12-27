<template>
  <div
    class="flex h-screen w-screen flex-col overflow-hidden bg-bg-primary font-sans text-text-primary"
  >
    <TitleBar />

    <div class="flex min-h-0 flex-1">
      <aside
        class="flex shrink-0 flex-col overflow-hidden border-r border-border bg-bg-secondary transition-[width] duration-200 ease-out"
        :class="collapsed ? 'w-[56px]' : 'w-[216px]'"
      >
        <nav
          id="app-sidebar-navigation"
          aria-label="主导航"
          class="scrollbar-custom min-h-0 flex-1 overflow-y-auto px-2 py-2"
        >
          <div
            v-for="(group, groupIdx) in NAV_GROUPS"
            :key="group.id"
            :class="groupIdx > 0 ? (collapsed ? 'mt-2 border-t border-border/80 pt-2' : 'mt-3') : ''"
          >
            <div
              v-if="!collapsed"
              class="px-2.5 pb-1 pt-0.5 text-[11px] font-medium tracking-wide text-text-muted"
            >
              {{ group.label }}
            </div>
            <div class="space-y-0.5">
              <button
                v-for="item in group.items"
                :key="item.key"
                type="button"
                :aria-label="item.label"
                :aria-current="activeKey === item.key ? 'page' : undefined"
                :title="collapsed ? item.label : undefined"
                class="flex h-8 w-full items-center rounded-lg text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset"
                :class="[
                  collapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5',
                  activeKey === item.key
                    ? 'bg-accent-bg font-medium text-accent'
                    : 'text-text-secondary hover:bg-bg-hover/70 hover:text-text-primary',
                ]"
                @click="handleNav(item.key)"
              >
                <component :is="item.icon" class="size-4 shrink-0" aria-hidden="true" />
                <span v-if="!collapsed" class="truncate">{{ item.label }}</span>
              </button>
            </div>
          </div>
        </nav>

        <!-- 底部固定区：系统设置与折叠控制 -->
        <div class="shrink-0 space-y-0.5 border-t border-border p-2">
          <button
            v-for="item in SYSTEM_NAV_ITEMS"
            :key="item.key"
            type="button"
            :aria-label="item.label"
            :aria-current="activeKey === item.key ? 'page' : undefined"
            :title="collapsed ? item.label : undefined"
            class="flex h-8 w-full items-center rounded-lg text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset"
            :class="[
              collapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5',
              activeKey === item.key
                ? 'bg-accent-bg font-medium text-accent'
                : 'text-text-secondary hover:bg-bg-hover/70 hover:text-text-primary',
            ]"
            @click="handleNav(item.key)"
          >
            <component :is="item.icon" class="size-4 shrink-0" aria-hidden="true" />
            <span v-if="!collapsed" class="truncate">{{ item.label }}</span>
          </button>

          <button
            type="button"
            aria-controls="app-sidebar-navigation"
            :aria-expanded="!collapsed"
            :aria-label="collapsed ? '展开侧边栏' : '折叠侧边栏'"
            :title="collapsed ? '展开侧边栏' : '折叠侧边栏'"
            class="flex h-8 w-full items-center rounded-lg text-[13px] text-text-muted transition-colors hover:bg-bg-hover/70 hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset"
            :class="collapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'"
            @click="collapsed = !collapsed"
          >
            <PanelLeftOpen v-if="collapsed" class="size-4 shrink-0" aria-hidden="true" />
            <PanelLeftClose v-else class="size-4 shrink-0" aria-hidden="true" />
            <span v-if="!collapsed" class="truncate">收起导航</span>
          </button>
        </div>
      </aside>

      <main class="scrollbar-custom relative min-h-0 min-w-0 flex-1 overflow-auto bg-bg-primary p-5">
        <router-view v-slot="{ Component }">
          <Suspense>
            <template #default>
              <keep-alive :include="['NetworkCalc', 'SNMPQuery', 'PacketDecoder']">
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
import { PanelLeftClose, PanelLeftOpen } from "@lucide/vue";
import TitleBar from "@/components/common/TitleBar.vue";
import RouteLoading from "@/components/common/RouteLoading.vue";
import { Toaster } from "@/shared/components/ui";
import { NAV_GROUPS, SYSTEM_NAV_ITEMS } from "@/config/navigation";
import { useTheme } from "@/composables/useTheme";
import { useTaskexecStore } from "@/stores/taskexecStore";

const router = useRouter();
const route = useRoute();
const taskexecStore = useTaskexecStore();

// 初始化主题
useTheme();

const collapsed = ref(false);
const activeKey = ref("Devices");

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
