import { onUnmounted } from 'vue'
import { Events } from '@wailsio/runtime'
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
  'tracert:update': TracertUpdateEvent
  'fileserver:log-batch': FileServerLogBatchEvent
}

export type DesktopEventName = keyof DesktopEventMap
export type DesktopEventHandler<K extends DesktopEventName> = (payload: DesktopEventMap[K]) => void

export function onDesktopEvent<K extends DesktopEventName>(
  name: K,
  handler: DesktopEventHandler<K>,
): () => void {
  return Events.On(name, (event: Events.WailsEvent<K>) => handler(event.data as DesktopEventMap[K]))
}

export function useDesktopEvent<K extends DesktopEventName>(
  name: K,
  handler: DesktopEventHandler<K>,
): void {
  const unlisten = onDesktopEvent(name, handler)
  onUnmounted(unlisten)
}
