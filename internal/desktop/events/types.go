package events

import (
	"github.com/NetWeaverGo/core/internal/fileserver"
	"github.com/NetWeaverGo/core/internal/icmp"
	"github.com/NetWeaverGo/core/internal/taskexec"
)

type TaskLifecycleEvent struct {
	Seq       uint64 `json:"seq"`
	RunID     string `json:"runId"`
	Status    string `json:"status"`
	Message   string `json:"message"`
	Timestamp int64  `json:"timestamp"`
}

type TaskEventItem struct {
	ID        string         `json:"id"`
	StageID   string         `json:"stageId,omitempty"`
	UnitID    string         `json:"unitId,omitempty"`
	Type      string         `json:"type"`
	Level     string         `json:"level"`
	Message   string         `json:"message"`
	Payload   map[string]any `json:"payload,omitempty"`
	Timestamp int64          `json:"timestamp"`
}

type TaskSnapshotBatchEvent struct {
	Seq           uint64                  `json:"seq"`
	RunID         string                  `json:"runId"`
	Events        []TaskEventItem         `json:"events"`
	SnapshotDelta *taskexec.SnapshotDelta `json:"snapshotDelta,omitempty"`
	Timestamp     int64                   `json:"timestamp"`
}

type TaskScheduleEvent struct {
	Seq         uint64 `json:"seq"`
	TaskGroupID uint   `json:"taskGroupId"`
	Type        string `json:"type"`
	Message     string `json:"message"`
	Timestamp   int64  `json:"timestamp"`
}

// PingHostItem carries the existing per-host statistics in the new batch envelope.
type PingHostItem struct {
	IP           string            `json:"ip"`
	Index        int               `json:"index"`
	CurrentSeq   int               `json:"currentSeq"`
	PartialStats icmp.PartialStats `json:"partialStats"`
	IsComplete   bool              `json:"isComplete"`
	Timestamp    int64             `json:"timestamp"`
}

type PingBatchUpdateEvent struct {
	Seq       uint64         `json:"seq"`
	SessionID string         `json:"sessionId"`
	Completed int            `json:"completed"`
	Total     int            `json:"total"`
	Hosts     []PingHostItem `json:"hosts"`
	Timestamp int64          `json:"timestamp"`
}

type TracertUpdateEvent struct {
	Seq       uint64  `json:"seq"`
	SessionID string  `json:"sessionId"`
	Kind      string  `json:"kind"` // heartbeat, progress, hop, or geo
	TTL       int     `json:"ttl"`
	IP        string  `json:"ip"`
	RTTMs     float64 `json:"rttMs"`
	Geo       string  `json:"geo"`
	Message   string  `json:"message"`
	Timestamp int64   `json:"timestamp"`
}

type FileServerLogBatchEvent struct {
	Seq       uint64                `json:"seq"`
	Entries   []fileserver.LogEvent `json:"entries"`
	Timestamp int64                 `json:"timestamp"`
}
