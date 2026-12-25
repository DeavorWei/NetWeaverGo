<script setup lang="ts">
import { ref } from 'vue'
import { PageHeader } from '@/shared/components/ui'
import IPv4Calc from '../../components/network/IPv4Calc.vue'
import IPv6Calc from '../../components/network/IPv6Calc.vue'

defineOptions({ name: 'NetworkCalc' })

const activeTab = ref<'ipv4' | 'ipv6'>('ipv4')
</script>

<template>
  <div class="animate-slide-in flex h-full w-full flex-col gap-4">
    <PageHeader
      title="子网计算"
      description="IPv4 / IPv6 网段规划、掩码换算与子网划分工具"
    >
      <template #actions>
        <div
          class="inline-flex h-8 items-center gap-0.5 rounded-lg border border-border/60 bg-muted p-0.5"
          role="group"
          aria-label="协议版本"
        >
          <button
            type="button"
            :aria-pressed="activeTab === 'ipv4'"
            class="h-full rounded-md px-3 text-xs font-medium transition-colors"
            :class="activeTab === 'ipv4' ? 'bg-card text-foreground shadow-xs' : 'text-text-secondary hover:text-foreground'"
            @click="activeTab = 'ipv4'"
          >
            IPv4 计算器
          </button>
          <button
            type="button"
            :aria-pressed="activeTab === 'ipv6'"
            class="h-full rounded-md px-3 text-xs font-medium transition-colors"
            :class="activeTab === 'ipv6' ? 'bg-card text-foreground shadow-xs' : 'text-text-secondary hover:text-foreground'"
            @click="activeTab = 'ipv6'"
          >
            IPv6 计算器
          </button>
        </div>
      </template>
    </PageHeader>

    <main class="scrollbar-custom min-h-0 flex-1 w-full overflow-auto">
      <transition name="fade" mode="out-in">
        <keep-alive>
          <IPv4Calc v-if="activeTab === 'ipv4'" />
          <IPv6Calc v-else-if="activeTab === 'ipv6'" />
        </keep-alive>
      </transition>
    </main>
  </div>
</template>
