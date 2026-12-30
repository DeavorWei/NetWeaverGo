<template>
  <div
    class="flex h-10 shrink-0 cursor-default select-none items-center justify-between border-b border-border bg-bg-secondary pl-3"
    :style="{ '--wails-draggable': isMaximized ? 'no-drag' : 'drag' }"
    @dblclick="toggleMaximize"
    @mousedown="handleDragStart"
  >
    <!-- 左侧：品牌与当前页面面包屑 -->
    <div class="flex min-w-0 items-center gap-2.5">
      <div class="flex size-6 shrink-0 items-center justify-center rounded-md bg-accent text-white">
        <Network class="size-3.5" aria-hidden="true" />
      </div>
      <span class="shrink-0 text-[13px] font-semibold tracking-tight text-text-primary">
        NetWeaverGo
      </span>
      <template v-if="currentMeta">
        <span class="h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />
        <nav aria-label="当前位置" class="flex min-w-0 items-center gap-1.5 text-xs">
          <span class="hidden truncate text-text-muted sm:inline">{{ currentMeta.group }}</span>
          <ChevronRight class="hidden size-3 shrink-0 text-text-muted/70 sm:inline" aria-hidden="true" />
          <span class="truncate font-medium text-text-secondary">{{ currentMeta.label }}</span>
        </nav>
      </template>
    </div>

    <!-- 右侧：主题切换与窗口控制按钮 -->
    <div class="titlebar-controls flex h-full shrink-0 items-stretch">
      <button
        type="button"
        class="flex h-full w-10 items-center justify-center text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        :title="isDark ? '切换到浅色模式' : '切换到深色模式'"
        :aria-label="isDark ? '切换到浅色模式' : '切换到深色模式'"
        @click.stop="toggleTheme"
      >
        <Sun v-if="isDark" class="size-4" aria-hidden="true" />
        <Moon v-else class="size-4" aria-hidden="true" />
      </button>

      <span class="my-2.5 w-px bg-border" aria-hidden="true" />

      <button
        type="button"
        class="flex h-full w-[44px] items-center justify-center text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
        title="最小化"
        aria-label="最小化"
        @click.stop="minimize"
      >
        <Minus class="size-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        class="flex h-full w-[44px] items-center justify-center text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
        :title="isMaximized ? '还原' : '最大化'"
        :aria-label="isMaximized ? '还原' : '最大化'"
        @click.stop="toggleMaximize"
      >
        <Copy v-if="isMaximized" class="size-3 rotate-90" aria-hidden="true" />
        <Square v-else class="size-3" aria-hidden="true" />
      </button>
      <button
        type="button"
        class="flex h-full w-[44px] items-center justify-center text-text-secondary transition-colors hover:bg-window-close hover:text-white"
        title="关闭"
        aria-label="关闭"
        @click.stop="close"
      >
        <X class="size-4" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, onMounted, onUnmounted } from "vue";
import { useRoute } from "vue-router";
import { Window } from "@wailsio/runtime";
import { ChevronRight, Copy, Minus, Moon, Network, Square, Sun, X } from "@lucide/vue";
import { findNavMeta } from "@/config/navigation";
import { useTheme } from "@/composables/useTheme";
import logger from "@/utils/logger";

const route = useRoute();
const { isDark, toggleTheme } = useTheme();
const currentMeta = computed(() => findNavMeta(route.name));

const isMaximized = ref(false);

interface WindowState {
  width: number;
  height: number;
  x: number;
  y: number;
}

const normalWindowState = ref<WindowState | null>(null);
let windowCheckInterval: ReturnType<typeof setInterval> | null = null;

onMounted(async () => {
  try {
    isMaximized.value = await Window.IsMaximised();
    if (!isMaximized.value) {
      await saveWindowState();
    }
  } catch (e) {
    logger.warn(`Failed to check window maximize state: ${e}`, "TitleBar");
  }
});

async function saveWindowState() {
  try {
    const size = await Window.Size();
    const position = await Window.Position();
    normalWindowState.value = {
      width: size.width,
      height: size.height,
      x: position.x,
      y: position.y,
    };
  } catch (e) {
    logger.warn(`Failed to save window state: ${e}`, "TitleBar");
  }
}

async function minimize() {
  try {
    await Window.Minimise();
  } catch (e) {
    logger.warn(`Failed to minimize window: ${e}`, "TitleBar");
  }
}

async function toggleMaximize() {
  try {
    if (isMaximized.value) {
      await Window.UnMaximise();
      isMaximized.value = false;
    } else {
      await saveWindowState();
      await Window.Maximise();
      isMaximized.value = true;
    }
  } catch (e) {
    logger.warn(`Failed to toggle maximize: ${e}`, "TitleBar");
  }
}

async function close() {
  try {
    await Window.Close();
  } catch (e) {
    logger.warn(`Failed to close window: ${e}`, "TitleBar");
  }
}

async function handleDragStart(event: MouseEvent) {
  if ((event.target as HTMLElement).closest(".titlebar-controls")) {
    return;
  }

  try {
    const maximised = await Window.IsMaximised();

    if (maximised) {
      event.preventDefault();
      isMaximized.value = false;
      await Window.UnMaximise();

      const currentSize = await Window.Size();
      const windowWidth = currentSize.width;
      const windowHeight = currentSize.height;
      const screenWidth = window.screen.width;
      const mouseX = event.screenX;
      const mouseY = event.screenY;

      const newX = Math.max(0, Math.min(screenWidth - windowWidth, mouseX - windowWidth / 2));
      const newY = Math.max(0, mouseY - 16);

      await Window.SetSize(windowWidth, windowHeight);
      await Window.SetPosition(newX, newY);

      normalWindowState.value = {
        width: windowWidth,
        height: windowHeight,
        x: newX,
        y: newY,
      };
    }
  } catch (e) {
    logger.warn(`Failed to handle drag start: ${e}`, "TitleBar");
  }
}

let windowCheckFailed = false;
onMounted(() => {
  windowCheckInterval = setInterval(async () => {
    try {
      const currentMaximized = await Window.IsMaximised();
      windowCheckFailed = false;
      if (isMaximized.value !== currentMaximized) {
        isMaximized.value = currentMaximized;
        if (!currentMaximized) {
          await saveWindowState();
        }
      }
    } catch (e) {
      if (!windowCheckFailed) {
        windowCheckFailed = true;
        logger.warn("轮询窗口最大化状态失败（后续连续失败已抑制）", "TitleBar", e);
      }
    }
  }, 500);
});

onUnmounted(() => {
  if (windowCheckInterval) {
    clearInterval(windowCheckInterval);
    windowCheckInterval = null;
  }
});
</script>

<style scoped>
.titlebar-controls {
  --wails-draggable: no-drag;
}
</style>
