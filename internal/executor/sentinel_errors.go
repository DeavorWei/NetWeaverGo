package executor

import "errors"

// Typed sentinel errors replacing fragile Chinese keyword matching in error classification.
var (
	// ErrTransportClosed indicates the underlying SSH/Telnet stream closed or reached EOF.
	ErrTransportClosed = errors.New("transport stream closed")

	// ErrTransportIO indicates a write/read I/O error on the underlying transport.
	ErrTransportIO = errors.New("transport I/O error")

	// ErrSessionTainted indicates the CLI stream is desynchronized or unhealthy;
	// no further commands may be dispatched on this connection.
	ErrSessionTainted = errors.New("session is tainted")

	// ErrCommandTotalTimeout indicates a command exceeded its hard wall-clock timeout
	// even if bytes kept trickling in.
	ErrCommandTotalTimeout = errors.New("command total timeout")

	// ErrCommandIdleTimeout indicates no bytes were received within the idle timeout window.
	ErrCommandIdleTimeout = errors.New("command idle timeout")

	// ErrPaginationLimitExceeded indicates pager continuation exceeded MaxPaginationCount.
	ErrPaginationLimitExceeded = errors.New("pagination limit exceeded")

	// ErrRiskBlocked indicates a command was blocked by a high-risk policy rule.
	ErrRiskBlocked = errors.New("risk command blocked")

	// ErrRiskRejected indicates a high-risk command requiring approval was rejected or canceled.
	ErrRiskRejected = errors.New("risk command rejected")

	// ErrConfirmRejected indicates an interactive confirmation prompt ([Y/N]) was rejected/aborted.
	ErrConfirmRejected = errors.New("interactive confirmation rejected")

	// ErrViewShiftFailed indicates a view/context-entering command failed on the device,
	// so subsequent child commands must not be sent blindly into the wrong view.
	ErrViewShiftFailed = errors.New("view shift command failed")

	// ErrDeviceCommandFailed indicates the device returned cleanly to its prompt,
	// but the command output matched a critical device error rule.
	ErrDeviceCommandFailed = errors.New("device command failed")

	// ErrInvalidCommandInput indicates a single command contained forbidden control characters
	// such as embedded CR/LF injection.
	ErrInvalidCommandInput = errors.New("invalid command input")
)
