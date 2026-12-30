import { onUnmounted } from 'vue'
import { Events } from '@wailsio/runtime'
import { getLogger } from '@/utils/logger'
import type {
  FileServerLogBatchEvent,
  PingBatchUpdateEvent,
  TaskLifecycleEvent,
  TaskScheduleEvent,
  TaskSnapshotBatchEvent,
  TracertUpdateEvent,
} from '@/bindings/github.com/NetWeaverGo/core/internal/desktop/events/models'

export interface DesktopEventMap {
  'task:lifecycle': TaskLifecycleEvent
  'task:snapshot-batch': TaskSnapshotBatchEvent
  'task:schedule': TaskScheduleEvent
  'ping:batch-update': PingBatchUpdateEvent
  'ping:progress': unknown
  'ping:host-update': unknown
  'tracert:update': TracertUpdateEvent
  'tracert:progress': unknown
  'tracert:hop-update': unknown
  'tracert:heartbeat': unknown
  'tracert:geo-resolved': unknown
  'fileserver:log-batch': FileServerLogBatchEvent
}

export type DesktopEventName = keyof DesktopEventMap
export type DesktopEventHandler<K extends DesktopEventName> = (payload: DesktopEventMap[K]) => void

const nullPayloadWarnAt = new Map<string, number>()

export function onDesktopEvent<K extends DesktopEventName>(
  name: K,
  handler: DesktopEventHandler<K>,
): () => void {
  return Events.On(name, (event: Events.WailsEvent<K>) => {
    if (event?.data == null) {
      const now = Date.now()
      const last = nullPayloadWarnAt.get(name) ?? 0
      if (now - last >= 10_000) {
        nullPayloadWarnAt.set(name, now)
        getLogger().warn(`收到空事件载荷: event=${name}`, 'Events')
      }
      return
    }
    try {
      handler(event.data as DesktopEventMap[K])
    } catch (err) {
      getLogger().error(`事件处理异常: event=${name}`, 'Events', err)
    }
  })
}

export function useDesktopEvent<K extends DesktopEventName>(
  name: K,
  handler: DesktopEventHandler<K>,
): void {
  const unlisten = onDesktopEvent(name, handler)
  onUnmounted(unlisten)
}
