package fileserver

import (
	"testing"

	"github.com/NetWeaverGo/core/internal/eventport"
)

func TestEmitLogPublisher(t *testing.T) {
	manager := &ServerManager{}
	want := LogEvent{
		Timestamp: 123,
		Level:     LogLevelInfo,
		Protocol:  ProtocolHTTP,
		ClientIP:  "127.0.0.1",
		Action:    ActionDownload,
		Message:   "download file",
		File:      "/example.txt",
	}
	var events []LogEvent
	manager.SetLogPublisher(eventport.FuncPublisher(func(topic string, payload any) {
		if topic != "fileserver:log" {
			t.Fatalf("topic = %q, want fileserver:log", topic)
		}
		event, ok := payload.(LogEvent)
		if !ok {
			t.Fatalf("payload type = %T, want LogEvent", payload)
		}
		events = append(events, event)
	}))
	manager.emitLog(want)
	if len(events) != 1 || events[0] != want {
		t.Fatalf("published events = %+v, want %+v", events, want)
	}
	want.Timestamp = 0
	manager.emitLog(want)
	if len(events) != 2 || events[1].Timestamp == 0 {
		t.Fatal("missing timestamp was not populated")
	}
	manager.SetLogPublisher(nil)
	manager.emitLog(want)
	if len(events) != 2 {
		t.Fatal("nil publisher should not publish events")
	}
}

func TestEmitLogWithoutPublisher(t *testing.T) {
	manager := &ServerManager{}
	manager.emitLog(LogEvent{Level: LogLevelInfo, Protocol: ProtocolHTTP, Message: "headless log"})
}
