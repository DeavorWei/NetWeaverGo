package taskexec

import (
	"context"
	"fmt"
	"sort"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
)

// SuspendRequest 挂起决策请求
type SuspendRequest struct {
	ID        string    `json:"id"`
	RunID     string    `json:"runId"`
	DeviceIP  string    `json:"deviceIp"`
	Prompt    string    `json:"prompt"`
	Command   string    `json:"command"`
	CreatedAt time.Time `json:"createdAt"`
	decision  chan executor.ErrorAction
}

// SuspendManager 挂起决策管理器，管理运行中设备的挂起状态与用户审批
type SuspendManager struct {
	mu         sync.RWMutex
	requests   map[string]*SuspendRequest
	onRegister func(req *SuspendRequest)
}

// SetOnRegister 注册挂起请求通知回调，用于将挂起事件实时推送至事件总线与前端。
func (m *SuspendManager) SetOnRegister(fn func(req *SuspendRequest)) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.onRegister = fn
	m.mu.Unlock()
}

var (
	globalSuspendManager *SuspendManager
	onceSuspendManager   sync.Once
)

// GetGlobalSuspendManager 获取全局挂起管理器实例
func GetGlobalSuspendManager() *SuspendManager {
	onceSuspendManager.Do(func() {
		globalSuspendManager = &SuspendManager{
			requests: make(map[string]*SuspendRequest),
		}
	})
	return globalSuspendManager
}

// Register 注册新的挂起请求
func (m *SuspendManager) Register(req *SuspendRequest) {
	if m == nil || req == nil {
		return
	}
	m.mu.Lock()
	req.decision = make(chan executor.ErrorAction, 1)
	m.requests[req.ID] = req
	onRegister := m.onRegister
	m.mu.Unlock()

	logger.Info("SuspendManager", req.RunID, "设备 %s 挂起等待决策 [RequestID: %s, Command: %s, Reason: %s]",
		req.DeviceIP, req.ID, req.Command, req.Prompt)
	if onRegister != nil {
		onRegister(req)
	}
}

// Resolve 响应挂起请求
func (m *SuspendManager) Resolve(requestID string, action executor.ErrorAction) bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	req, found := m.requests[requestID]
	if found {
		delete(m.requests, requestID)
	}
	m.mu.Unlock()

	if !found || req == nil {
		logger.Warn("SuspendManager", "-", "挂起请求不存在或已被处理: requestID=%s", requestID)
		return false
	}

	select {
	case req.decision <- action:
		logger.Info("SuspendManager", req.RunID, "已决议挂起请求 %s: action=%v", requestID, action)
		return true
	default:
		logger.Warn("SuspendManager", req.RunID, "挂起请求决策通道已满或已有决策: requestID=%s, action=%v", requestID, action)
		return false
	}
}

// ResolveBatch 批量响应挂起请求，返回实际生效的请求数量
func (m *SuspendManager) ResolveBatch(requestIDs []string, action executor.ErrorAction) int {
	if m == nil || len(requestIDs) == 0 {
		return 0
	}
	resolved := 0
	for _, requestID := range requestIDs {
		if m.Resolve(requestID, action) {
			resolved++
		}
	}
	return resolved
}

// ListPending 获取所有待处理的挂起请求（按创建时间与设备IP稳定排序）
func (m *SuspendManager) ListPending() []*SuspendRequest {
	if m == nil {
		return nil
	}
	m.mu.RLock()
	defer m.mu.RUnlock()

	list := make([]*SuspendRequest, 0, len(m.requests))
	for _, req := range m.requests {
		list = append(list, req)
	}
	sort.Slice(list, func(i, j int) bool {
		if !list[i].CreatedAt.Equal(list[j].CreatedAt) {
			return list[i].CreatedAt.Before(list[j].CreatedAt)
		}
		if list[i].DeviceIP != list[j].DeviceIP {
			return list[i].DeviceIP < list[j].DeviceIP
		}
		return list[i].ID < list[j].ID
	})
	return list
}

// WaitDecision 等待决策输入或超时
func (m *SuspendManager) WaitDecision(ctx context.Context, req *SuspendRequest, timeout time.Duration) executor.ErrorAction {
	if req == nil {
		return executor.ActionAbort
	}
	defer func() {
		m.mu.Lock()
		delete(m.requests, req.ID)
		m.mu.Unlock()
	}()

	if timeout <= 0 {
		timeout = 5 * time.Minute
	}

	select {
	case act := <-req.decision:
		return act
	case <-time.After(timeout):
		logger.Warn("SuspendManager", req.RunID, "挂起请求 %s (device=%s) 等待决策超时 (%s)，自动中止", req.ID, req.DeviceIP, timeout)
		return executor.ActionAbortTimeout
	case <-ctx.Done():
		logger.Warn("SuspendManager", req.RunID, "挂起请求 %s 上下文已取消", req.ID)
		return executor.ActionAbort
	}
}

// BuildDefaultSuspendHandler 为任务执行构建生产 SuspendHandler
func BuildDefaultSuspendHandler(runID string, errorMode string) executor.SuspendHandler {
	return BuildSuspendHandlerWithMode(runID, errorMode, false)
}

// BuildSuspendHandlerWithMode 构建支持无人值守模式的 SuspendHandler。
// unattended=true（如定时调度）时绝不阻塞等待人工，一律按策略非阻塞决议。
func BuildSuspendHandlerWithMode(runID string, errorMode string, unattended bool) executor.SuspendHandler {
	return func(ctx context.Context, ip string, deviceLog string, failedCmd string) executor.ErrorAction {
		if unattended {
			if errorMode == "skip" {
				logger.Info("TaskExec", runID, "[无人值守放行] 设备 %s 遇到挂起提示，根据 errorMode=skip 自动放行: %s", ip, deviceLog)
				return executor.ActionContinue
			}
			logger.Warn("TaskExec", runID, "[无人值守终止] 设备 %s 遇到挂起提示，无人值守场景禁止阻塞等待人工，立即终止: %s", ip, deviceLog)
			return executor.ActionAbort
		}
		// 1. 若配置为忽略错误并继续
		if errorMode == "skip" {
			logger.Info("TaskExec", runID, "[策略放行] 设备 %s 遇到挂起提示，根据 errorMode=skip 自动放行: %s", ip, deviceLog)
			return executor.ActionContinue
		}

		// 2. 若配置为遇到错误直接终止
		if errorMode == "abort" {
			logger.Warn("TaskExec", runID, "[策略终止] 设备 %s 遇到挂起提示，根据 errorMode=abort 直接终止: %s", ip, deviceLog)
			return executor.ActionAbort
		}

		// 3. 默认 pause：进入全局挂起审批通道
		return waitViaSuspendManager(ctx, runID, ip, deviceLog, failedCmd)
	}
}

// BuildDefaultDecisionHandler 为任务执行构建分类型安全决策处理器。
// 安全铁律：
//   - DecisionDeviceError: skip -> ActionContinue; abort -> ActionAbort; pause -> 人工挂起。
//   - DecisionViewShiftFailed: pause -> 人工挂起（强警告）；skip/abort/空 -> 强制中止（防配置跑偏）。
//   - DecisionRiskApproval: abort/空 -> 阻断；pause/skip -> 人工审批（绝不自动放行高危命令）。
//   - DecisionInteractiveConfirm: abort/空 -> 拒绝；pause/skip -> 人工确认（绝不自动发送 Y）。
//   - DecisionTimeout: 通道已 tainted，始终返回 ActionAbort。
func BuildDefaultDecisionHandler(runID string, errorMode string) executor.DecisionHandler {
	return BuildDecisionHandlerWithMode(runID, errorMode, false)
}

// BuildDecisionHandlerWithMode 构建支持无人值守模式的分类型安全决策处理器。
// unattended=true（如定时调度）时绝不挂起等待人工；仅普通设备错误在 skip 下放行，
// 其余高危/确认/视图/超时决策一律立即安全中止。
func BuildDecisionHandlerWithMode(runID string, errorMode string, unattended bool) executor.DecisionHandler {
	return func(ctx context.Context, req executor.DecisionRequest) executor.ErrorAction {
		if unattended {
			if req.Kind == executor.DecisionDeviceError && errorMode == "skip" {
				logger.Info("TaskExec", runID, "[无人值守放行] 设备 %s 命令报错，根据 errorMode=skip 自动跳过并保留失败记录: %s",
					req.DeviceIP, req.Detail)
				return executor.ActionContinue
			}
			logger.Warn("TaskExec", runID, "[无人值守终止] 设备 %s 决策类型 %v 在无人值守场景禁止阻塞等待人工，立即中止 (errorMode=%s, command=%q)",
				req.DeviceIP, req.Kind, errorMode, req.Command)
			return executor.ActionAbort
		}
		switch req.Kind {
		case executor.DecisionTimeout:
			logger.Warn("TaskExec", runID, "[超时熔断] 设备 %s 命令 %q 超时，会话已污染，中止执行", req.DeviceIP, req.Command)
			return executor.ActionAbort

		case executor.DecisionViewShiftFailed:
			if errorMode == "pause" {
				prompt := fmt.Sprintf("[视图切换失败，继续可能导致后续配置下发到错误视图] %s", req.Detail)
				return waitViaSuspendManager(ctx, runID, req.DeviceIP, prompt, req.Command)
			}
			logger.Warn("TaskExec", runID, "[ConfigViewGuard] 设备 %s 视图切换命令 %q 失败，禁止 skip 自动放行，中止后续命令",
				req.DeviceIP, req.Command)
			return executor.ActionAbort

		case executor.DecisionRiskApproval:
			if errorMode == "abort" {
				logger.Warn("TaskExec", runID, "[高危阻断] 设备 %s errorMode=abort 直接拒绝高危命令 %q", req.DeviceIP, req.Command)
				return executor.ActionAbort
			}
			// Both pause and skip MUST require explicit human approval for high-risk commands.
			prompt := req.Detail
			if prompt == "" {
				prompt = req.Prompt
			}
			return waitViaSuspendManager(ctx, runID, req.DeviceIP, prompt, req.Command)

		case executor.DecisionInteractiveConfirm:
			if errorMode == "abort" {
				logger.Warn("TaskExec", runID, "[确认拒绝] 设备 %s errorMode=abort 拒绝交互确认: %s", req.DeviceIP, req.Prompt)
				return executor.ActionAbort
			}
			// Both pause and skip MUST NOT silently answer Y to interactive [Y/N] prompts.
			prompt := req.Detail
			if prompt == "" {
				prompt = "需要确认: " + req.Prompt
			}
			return waitViaSuspendManager(ctx, runID, req.DeviceIP, prompt, req.Command)

		case executor.DecisionDeviceError:
			fallthrough
		default:
			if errorMode == "skip" {
				logger.Info("TaskExec", runID, "[策略放行] 设备 %s 命令报错，根据 errorMode=skip 自动跳过并保留失败记录: %s",
					req.DeviceIP, req.Detail)
				return executor.ActionContinue
			}
			if errorMode == "abort" {
				logger.Warn("TaskExec", runID, "[策略终止] 设备 %s 命令报错，根据 errorMode=abort 直接终止: %s",
					req.DeviceIP, req.Detail)
				return executor.ActionAbort
			}
			prompt := req.Detail
			if prompt == "" {
				prompt = req.Prompt
			}
			return waitViaSuspendManager(ctx, runID, req.DeviceIP, prompt, req.Command)
		}
	}
}

func waitViaSuspendManager(ctx context.Context, runID, ip, prompt, cmd string) executor.ErrorAction {
	reqID := fmt.Sprintf("%s_%s_%d", runID, ip, time.Now().UnixNano())
	req := &SuspendRequest{
		ID:        reqID,
		RunID:     runID,
		DeviceIP:  ip,
		Prompt:    prompt,
		Command:   cmd,
		CreatedAt: time.Now(),
	}

	mgr := GetGlobalSuspendManager()
	mgr.Register(req)

	// 等待工程师决策或可配置超时（默认 5 分钟）
	return mgr.WaitDecision(ctx, req, resolveSuspendTimeout(nil))
}

// resolveSuspendTimeout 解析挂起审批等待超时。
// settings 为 nil 时读取全局缓存设置；配置非法/缺失时回退 5 分钟。
func resolveSuspendTimeout(settings *models.GlobalSettings) time.Duration {
	if settings == nil {
		settings = config.GetGlobalSettings()
	}
	if settings != nil && settings.SuspendTimeoutSec > 0 {
		return time.Duration(settings.SuspendTimeoutSec) * time.Second
	}
	return 5 * time.Minute
}
