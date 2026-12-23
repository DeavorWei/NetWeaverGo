// Package eventport defines a transport-independent event publishing port.
package eventport

// Publisher publishes a payload under a topic.
type Publisher interface {
	Publish(topic string, payload any)
}

// FuncPublisher adapts a function to Publisher.
type FuncPublisher func(topic string, payload any)

// Publish forwards the event to the wrapped function.
func (f FuncPublisher) Publish(topic string, payload any) { f(topic, payload) }

// NoopPublisher discards all published events.
type NoopPublisher struct{}

// Publish discards the event.
func (NoopPublisher) Publish(topic string, payload any) {}
