package events

import (
	"github.com/NetWeaverGo/core/internal/fileserver"
	"github.com/NetWeaverGo/core/internal/icmp"
	"github.com/NetWeaverGo/core/internal/taskexec"
	"github.com/wailsapp/wails/v3/pkg/application"
)

const (
	TopicTaskLifecycle      = "task:lifecycle"
	TopicTaskSnapshotBatch  = "task:snapshot-batch"
	TopicTaskSchedule       = "task:schedule"
	TopicPingBatchUpdate    = "ping:batch-update"
	TopicTracertUpdate      = "tracert:update"
	TopicFileServerLogBatch = "fileserver:log-batch"
)

func init() {
	application.RegisterEvent[TaskLifecycleEvent](TopicTaskLifecycle)
	application.RegisterEvent[TaskSnapshotBatchEvent](TopicTaskSnapshotBatch)
	application.RegisterEvent[TaskScheduleEvent](TopicTaskSchedule)
	application.RegisterEvent[PingBatchUpdateEvent](TopicPingBatchUpdate)
	application.RegisterEvent[TracertUpdateEvent](TopicTracertUpdate)
	application.RegisterEvent[FileServerLogBatchEvent](TopicFileServerLogBatch)

	// Phase 2 transitional registrations: preserve the exact legacy payload types,
	// including pointer/value distinctions, until the old UI bridges are retired.
	application.RegisterEvent[map[string]interface{}]("task:event")
	application.RegisterEvent[map[string]interface{}]("task:started")
	application.RegisterEvent[map[string]interface{}]("task:finished")
	application.RegisterEvent[map[string]interface{}]("task:stage_updated")
	application.RegisterEvent[map[string]interface{}]("task:unit_updated")
	application.RegisterEvent[map[string]interface{}]("task:schedule_event")
	application.RegisterEvent[*taskexec.SnapshotDelta]("task:snapshot_delta")
	application.RegisterEvent[*icmp.BatchPingProgress]("ping:progress")
	application.RegisterEvent[icmp.HostPingUpdate]("ping:host-update")
	application.RegisterEvent[*icmp.TracertProgress]("tracert:progress")
	application.RegisterEvent[icmp.TracertHopUpdate]("tracert:hop-update")
	application.RegisterEvent[icmp.TracertHeartbeat]("tracert:heartbeat")
	application.RegisterEvent[fileserver.LogEvent]("fileserver:log")
}
