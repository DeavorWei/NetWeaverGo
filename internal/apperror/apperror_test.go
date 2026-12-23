package apperror

import (
	"encoding/json"
	"errors"
	"fmt"
	"testing"
)

func TestNew(t *testing.T) {
	err := New("NOT_FOUND", "not found")
	if err.Code != "NOT_FOUND" || err.Message != "not found" || err.Error() != "not found" {
		t.Fatalf("unexpected error: %+v", err)
	}
	if err.Unwrap() != nil || err.Details != nil || err.TraceID != "" {
		t.Fatalf("unexpected optional fields: %+v", err)
	}
}

func TestWrap(t *testing.T) {
	cause := errors.New("disk failure")
	err := Wrap("IO_ERROR", "write failed", cause)
	if err.Code != "IO_ERROR" || err.Error() != "write failed" || err.Unwrap() != cause {
		t.Fatalf("unexpected wrapped error: %+v", err)
	}
	if !errors.Is(err, cause) {
		t.Fatal("wrapped cause is not discoverable with errors.Is")
	}
	if Wrap("UNKNOWN", "unknown", nil).Unwrap() != nil {
		t.Fatal("wrapping nil should retain a nil cause")
	}
}

func TestWithDetailAndTraceID(t *testing.T) {
	err := New("INVALID", "invalid input")
	if err.WithDetail("field", "port").WithDetail("attempt", 1).WithTraceID("trace-1") != err {
		t.Fatal("fluent methods must return the same error")
	}
	err.WithDetail("attempt", 2).WithTraceID("trace-2")
	if len(err.Details) != 2 || err.Details["field"] != "port" || err.Details["attempt"] != 2 {
		t.Fatalf("unexpected details: %#v", err.Details)
	}
	if err.TraceID != "trace-2" {
		t.Fatalf("unexpected trace ID: %q", err.TraceID)
	}
}

func TestAs(t *testing.T) {
	appErr := New("FAILED", "failed")
	for _, tt := range []struct {
		name string
		err  error
		want *AppError
	}{
		{"direct", appErr, appErr},
		{"wrapped", fmt.Errorf("outer: %w", appErr), appErr},
		{"ordinary", errors.New("ordinary"), nil},
		{"nil", nil, nil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got, ok := As(tt.err)
			if got != tt.want || ok != (tt.want != nil) {
				t.Fatalf("As() = (%v, %v), want (%v, %v)", got, ok, tt.want, tt.want != nil)
			}
		})
	}
}

func TestJSONExcludesCause(t *testing.T) {
	err := Wrap("FAILED", "failed", errors.New("private cause")).
		WithDetail("field", "port").WithTraceID("trace-1")
	data, marshalErr := json.Marshal(err)
	if marshalErr != nil {
		t.Fatal(marshalErr)
	}
	want := `{"code":"FAILED","message":"failed","details":{"field":"port"},"traceId":"trace-1"}`
	if string(data) != want {
		t.Fatalf("JSON = %s, want %s", data, want)
	}
}
