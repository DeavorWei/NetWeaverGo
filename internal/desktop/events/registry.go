package events

import (
	"github.com/NetWeaverGo/core/internal/icmp"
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

	// Retained legacy ping/tracert event registrations still consumed by the frontend.
	application.RegisterEvent[*icmp.BatchPingProgress]("ping:progress")
	application.RegisterEvent[icmp.HostPingUpdate]("ping:host-update")
	application.RegisterEvent[*icmp.TracertProgress]("tracert:progress")
	application.RegisterEvent[icmp.TracertHopUpdate]("tracert:hop-update")
	application.RegisterEvent[icmp.TracertHeartbeat]("tracert:heartbeat")
}
