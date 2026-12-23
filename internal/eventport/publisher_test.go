package eventport

import "testing"

func TestFuncPublisher(t *testing.T) {
	payload := &struct{ Message string }{Message: "hello"}
	var calls int
	var publisher Publisher = FuncPublisher(func(topic string, got any) {
		calls++
		if topic != "test:topic" || got != payload {
			t.Fatalf("Publish() = (%q, %v), want original topic and payload", topic, got)
		}
	})
	publisher.Publish("test:topic", payload)
	if calls != 1 {
		t.Fatalf("callback called %d times, want 1", calls)
	}
}

func TestNoopPublisher(t *testing.T) {
	var publisher Publisher = NoopPublisher{}
	publisher.Publish("test:topic", nil)
	publisher.Publish("", struct{}{})
}
