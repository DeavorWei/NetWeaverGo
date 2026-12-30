package executor

import (
	"context"
	"strings"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/matcher"
)

// DecisionKind classifies why execution is asking the caller/UI for a decision.
// Splitting this from a single generic SuspendHandler prevents errorMode=skip
// from silently approving high-risk commands, interactive [Y/N] confirms, or
// failed view-entering commands.
type DecisionKind string

const (
	DecisionDeviceError        DecisionKind = "device_error"        // Device returned cleanly to prompt with an error message
	DecisionViewShiftFailed    DecisionKind = "view_shift_failed"   // View-entering command failed (config drift guard)
	DecisionRiskApproval       DecisionKind = "risk_approval"       // High-risk command requires human approval before send
	DecisionInteractiveConfirm DecisionKind = "interactive_confirm" // Device asked [Y/N] interactive confirmation
	DecisionTimeout            DecisionKind = "timeout"             // Command timed out (session tainted)
)

// DecisionRequest carries structured context for a DecisionHandler call.
type DecisionRequest struct {
	Kind        DecisionKind
	DeviceIP    string
	Command     string
	CmdIndex    int
	Prompt      string
	Detail      string
	CurrentView matcher.View
}

// DecisionHandler resolves a typed human/policy decision request.
type DecisionHandler func(ctx context.Context, req DecisionRequest) ErrorAction

// AdaptLegacySuspendHandler wraps a legacy untyped SuspendHandler into a safe
// DecisionHandler. Even under errorMode=skip, it NEVER auto-continues
// DecisionTimeout, DecisionViewShiftFailed, DecisionRiskApproval, or
// DecisionInteractiveConfirm.
func AdaptLegacySuspendHandler(h SuspendHandler, errorMode string) DecisionHandler {
	if h == nil {
		return nil
	}
	mode := strings.ToLower(strings.TrimSpace(errorMode))
	return func(ctx context.Context, req DecisionRequest) ErrorAction {
		// Timeout marks the channel tainted; never continue blindly.
		if req.Kind == DecisionTimeout {
			logger.Warn("Executor", req.DeviceIP, "Legacy SuspendHandler 安全覆盖: 超时事件强制中止 kind=%s idx=%d cmd=%q",
				req.Kind, req.CmdIndex, sanitizeCmdForLog("", req.Command))
			return ActionAbort
		}
		// Under errorMode=skip, sensitive decision kinds must NEVER be delegated
		// to a legacy handler that blindly returns ActionContinue.
		if mode == "skip" {
			switch req.Kind {
			case DecisionViewShiftFailed, DecisionRiskApproval, DecisionInteractiveConfirm:
				logger.Warn("Executor", req.DeviceIP, "Legacy SuspendHandler 安全覆盖: errorMode=skip 下拒绝自动放行敏感决策 kind=%s idx=%d cmd=%q",
					req.Kind, req.CmdIndex, sanitizeCmdForLog("", req.Command))
				return ActionAbort
			}
		}
		reason := req.Detail
		if reason == "" {
			reason = req.Prompt
		}
		return h(ctx, req.DeviceIP, reason, req.Command)
	}
}
