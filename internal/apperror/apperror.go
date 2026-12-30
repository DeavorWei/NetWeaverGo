// Package apperror defines transport-independent application errors.
package apperror

import (
	"errors"
	"fmt"
)

// AppError carries a stable code and optional context across application layers.
type AppError struct {
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
	TraceID string         `json:"traceId,omitempty"`
	Cause   error          `json:"-"`
}

// Error returns the application-facing message.
func (e *AppError) Error() string { return e.Message }

// LogString formats structured diagnostic fields for logging without changing Error().
func (e *AppError) LogString() string {
	if e == nil {
		return "<nil>"
	}
	return fmt.Sprintf("code=%s traceId=%s message=%q cause=%v", e.Code, e.TraceID, e.Message, e.Cause)
}

// Unwrap exposes the underlying cause to errors.Is and errors.As.
func (e *AppError) Unwrap() error { return e.Cause }

// New creates an application error without an underlying cause.
func New(code, message string) *AppError {
	return &AppError{Code: code, Message: message}
}

// Wrap creates an application error retaining err as its cause.
func Wrap(code, message string, err error) *AppError {
	return &AppError{Code: code, Message: message, Cause: err}
}

// WithDetail adds or replaces a detail and returns the same error for chaining.
func (e *AppError) WithDetail(k string, v any) *AppError {
	if e.Details == nil {
		e.Details = make(map[string]any)
	}
	e.Details[k] = v
	return e
}

// WithTraceID sets the trace identifier and returns the same error for chaining.
func (e *AppError) WithTraceID(id string) *AppError {
	e.TraceID = id
	return e
}

// As finds the first AppError in err's chain.
func As(err error) (*AppError, bool) {
	var appErr *AppError
	ok := errors.As(err, &appErr)
	return appErr, ok
}
