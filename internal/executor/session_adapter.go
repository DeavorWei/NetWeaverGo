package executor

import (
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/matcher"
	"github.com/NetWeaverGo/core/internal/terminal"
)

// SessionAdapter 会话适配器
// 统一封装 Replayer + Detector + Reducer 的会话处理流程。
//
// 并发约束（C-001）：SessionAdapter 的所有方法仅限在 StreamEngine.Run 的主事件循环
// goroutine 中调用，不支持并发访问。如果未来需要多 goroutine 使用，必须添加互斥锁保护。
type SessionAdapter struct {
	detector *SessionDetector
	reducer  *SessionReducer

	replayer *terminal.Replayer
	matcher  *matcher.StreamMatcher

	newState          NewSessionState
	newContext        *SessionContext
	newCommittedLines []string
}

// NewSessionAdapter 创建新的会话适配器
func NewSessionAdapter(width int, commands []string, m *matcher.StreamMatcher) *SessionAdapter {
	reducer := NewSessionReducer(commands, m)

	newCtx := reducer.Context()
	if m != nil && m.Policy != nil && m.Policy.ValidateModel != "" {
		newCtx.ValidateModel = m.Policy.ValidateModel
	}

	adapter := &SessionAdapter{
		detector:          NewSessionDetector(m),
		reducer:           reducer,
		replayer:          terminal.NewReplayer(width),
		matcher:           m,
		newState:          reducer.State(), // 使用 reducer 的状态
		newContext:        newCtx,          // 复用 reducer 的上下文，避免双实例问题
		newCommittedLines: make([]string, 0),
	}

	return adapter
}

// FeedTransitionBatch 消费原始 chunk，返回 reducer 批次结果。
//
// 注意：此方法仅限单 goroutine 调用（由 StreamEngine 主事件循环驱动），不支持并发访问。
func (a *SessionAdapter) FeedTransitionBatch(chunk string) *TransitionBatch {
	// 当存在活跃命令时，将原始 chunk 追加到当前命令的 RawBuffer
	if a.newContext.Current != nil {
		a.newContext.Current.AppendRawData([]byte(chunk))
	}

	// 1. 使用 Replayer 处理 chunk
	events := a.replayer.Process(chunk)
	newLines := make([]string, 0)
	activeLineUpdated := false

	// 收集新提交的行
	for _, event := range events {
		switch event.Type {
		case terminal.EventLineCommitted:
			newLines = append(newLines, event.Line)
			a.newCommittedLines = append(a.newCommittedLines, event.Line)
		case terminal.EventActiveLineUpdated:
			activeLineUpdated = true
		}
	}

	// 2. 使用 Detector 检测协议事件
	protocolEvents := a.detectSessionEvents(newLines, activeLineUpdated)

	// 3. 使用 Reducer 进行状态归约
	batch := NewTransitionBatch()
	for _, event := range protocolEvents {
		reduced := a.reducer.ReduceBatch(event)
		if reduced == nil || reduced.IsEmpty() {
			continue
		}
		batch.Effects = append(batch.Effects, reduced.Effects...)
	}

	// 同步状态和上下文快照
	a.newState = a.reducer.State()
	a.newContext = a.reducer.Context()

	return batch
}

// NewState 返回当前状态（新架构）
func (a *SessionAdapter) NewState() NewSessionState {
	return a.newState
}

// CurrentCommand 返回当前命令上下文
func (a *SessionAdapter) CurrentCommand() *CommandContext {
	return a.newContext.Current
}

// Results 返回 report-only 的命令结果集合（不参与执行状态机驱动）。
func (a *SessionAdapter) Results() []*CommandResult {
	return a.newContext.Results
}

// ActiveLine 返回当前活动行
func (a *SessionAdapter) ActiveLine() string {
	return a.replayer.ActiveLine()
}

// Lines 返回已提交的逻辑行
func (a *SessionAdapter) Lines() []string {
	return a.replayer.Lines()
}

// GetNewCommittedLines 获取自上次调用以来新提交的规范化行
func (a *SessionAdapter) GetNewCommittedLines() []string {
	if len(a.newCommittedLines) == 0 {
		return nil
	}
	lines := make([]string, len(a.newCommittedLines))
	copy(lines, a.newCommittedLines)
	a.newCommittedLines = a.newCommittedLines[:0]
	return lines
}

// ClearInitResiduals 清空初始化阶段的残留数据
func (a *SessionAdapter) ClearInitResiduals() {
	a.replayer.Reset()
	a.newCommittedLines = a.newCommittedLines[:0]
	a.newContext.PendingLines = a.newContext.PendingLines[:0]
	a.newContext.Current = nil
	logger.Debug("SessionAdapter", "-", "已清空初始化残留数据")
}

// MarkFailed 标记失败
func (a *SessionAdapter) MarkFailed(reason string) {
	a.newState = NewStateFailed
	if a.newContext.Current != nil {
		a.newContext.FailCurrentCommand(reason)
	}
	logger.Debug("SessionAdapter", "-", "标记失败: %s", reason)
}

// GetPendingError 获取待处理的错误上下文
func (a *SessionAdapter) GetPendingError() *ErrorContext {
	return a.newContext.PendingError
}

// ResolveErrorBatch 解决错误（外部决策后调用），返回后续批次。
func (a *SessionAdapter) ResolveErrorBatch(continueExec bool) *TransitionBatch {
	var batch *TransitionBatch
	if continueExec {
		batch = a.reducer.ReduceBatch(EvUserContinue{})
	} else {
		batch = a.reducer.ReduceBatch(EvUserAbort{})
	}
	a.newState = a.reducer.State()
	a.newContext = a.reducer.Context()
	logger.Debug("SessionAdapter", "-", "解决错误: continue=%v", continueExec)
	if batch == nil {
		return NewTransitionBatch()
	}
	return batch
}

// ReduceEventBatch 注入一个外部事件并同步状态快照，返回批次。
func (a *SessionAdapter) ReduceEventBatch(event SessionEvent) *TransitionBatch {
	batch := a.reducer.ReduceBatch(event)
	a.newState = a.reducer.State()
	a.newContext = a.reducer.Context()
	if batch == nil {
		return NewTransitionBatch()
	}
	return batch
}

// ClearError 清除错误状态
func (a *SessionAdapter) ClearError() {
	a.newContext.PendingError = nil
}

// ============================================================================
// 状态转换辅助方法
// ============================================================================

// InitNewArchitecture 初始化新架构组件
// 供测试或重置场景重新初始化内部组件。
func (a *SessionAdapter) InitNewArchitecture(commands []string) {
	a.detector = NewSessionDetector(a.matcher)
	a.reducer = NewSessionReducer(commands, a.matcher)
	a.newContext = NewSessionContext(commands)
	a.newState = NewStateInitAwaitPrompt
	a.newCommittedLines = make([]string, 0)

	logger.Info("SessionAdapter", "-", "会话组件初始化完成")
}

// GetArchitectureMode 返回当前架构模式字符串
func (a *SessionAdapter) GetArchitectureMode() string {
	return "single (Replayer+Detector+Reducer)"
}

// GetStats 返回适配器统计信息
func (a *SessionAdapter) GetStats() map[string]interface{} {
	stats := map[string]interface{}{
		"mode":              a.GetArchitectureMode(),
		"committedLines":    len(a.newCommittedLines),
		"pendingLines":      len(a.newContext.PendingLines),
		"completedCommands": len(a.newContext.Results),
		"state":             a.newState.String(),
		"nextIndex":         a.newContext.NextIndex,
	}

	return stats
}

// TotalCommands 返回总命令数
func (a *SessionAdapter) TotalCommands() int {
	return len(a.newContext.Queue)
}

// SetCurrentTimeout 设置当前命令的超时时间
func (a *SessionAdapter) SetCurrentTimeout(timeout time.Duration) {
	if a.newContext.Current != nil {
		a.newContext.Current.SetCustomTimeout(timeout)
	}
}

// GetCurrentTimeout 获取当前命令的超时时间
func (a *SessionAdapter) GetCurrentTimeout() time.Duration {
	if a.newContext.Current != nil {
		return a.newContext.Current.CustomTimeout
	}
	return 0
}

// SetCommandKeys 设置命令标识列表
func (a *SessionAdapter) SetCommandKeys(keys []string) {
	a.newContext.SetCommandKeys(keys)
}

// SetCommandTimeouts 设置逐命令超时列表，并同步给 Reducer 上下文
func (a *SessionAdapter) SetCommandTimeouts(timeouts []time.Duration) {
	a.newContext.SetCommandTimeouts(timeouts)
	a.reducer.Context().SetCommandTimeouts(timeouts)
}

// SetContinueOnCmdError 设置命令错误时是否继续执行
func (a *SessionAdapter) SetContinueOnCmdError(continueOnError bool) {
	a.newContext.SetContinueOnCmdError(continueOnError)
	// 同时更新 Reducer 的上下文，确保两者一致
	a.reducer.Context().SetContinueOnCmdError(continueOnError)
}

// ConfirmPolicy 获取当前交互确认策略
func (a *SessionAdapter) ConfirmPolicy() string {
	if a.newContext != nil {
		return a.newContext.ConfirmPolicy
	}
	return "ask_user"
}

// SetConfirmPolicy 设置交互确认策略
func (a *SessionAdapter) SetConfirmPolicy(policy string) {
	a.newContext.SetConfirmPolicy(policy)
	a.reducer.Context().SetConfirmPolicy(policy)
}

// SetVendor 设置设备厂商，并同步给 Reducer 上下文（视图反解使用，对应方案 B5）
func (a *SessionAdapter) SetVendor(vendor string) {
	a.newContext.SetVendor(vendor)
	a.reducer.Context().SetVendor(vendor)
}

// SetPreInitialized 将已初始化完成的会话状态直接置为 Ready，用于同一连接连续下发命令时复用。
func (a *SessionAdapter) SetPreInitialized(promptFingerprint string, view matcher.View) {
	if a == nil {
		return
	}
	a.reducer.state = NewStateReady
	a.newState = NewStateReady
	a.newContext.InitResidualCleared = true
	a.reducer.ctx.InitResidualCleared = true
	if promptFingerprint != "" {
		a.newContext.PromptFingerprint = promptFingerprint
		a.reducer.ctx.PromptFingerprint = promptFingerprint
	}
	if view != "" {
		a.newContext.SetCurrentView(view)
		a.reducer.ctx.SetCurrentView(view)
	}
}

// PromptFingerprint 返回当前会话记录的提示符指纹。
func (a *SessionAdapter) PromptFingerprint() string {
	if a == nil || a.newContext == nil {
		return ""
	}
	return a.newContext.PromptFingerprint
}

// CurrentView 获取会话级当前视图（命令缓存键的视图维度）
func (a *SessionAdapter) CurrentView() matcher.View {
	if a.newContext != nil {
		return a.newContext.GetCurrentView()
	}
	return matcher.ViewUnknown
}

// SetRawBufferLimitBytes 设置单命令内存上限（字节）
func (a *SessionAdapter) SetRawBufferLimitBytes(bytes int) {
	a.newContext.SetRawBufferLimitBytes(bytes)
	a.reducer.Context().SetRawBufferLimitBytes(bytes)
}

// GetCommandKey 获取指定索引的命令标识
func (a *SessionAdapter) GetCommandKey(index int) string {
	return a.newContext.GetCommandKey(index)
}

func (a *SessionAdapter) detectSessionEvents(newLines []string, activeLineUpdated bool) []SessionEvent {
	activeLine := ""
	if activeLineUpdated {
		activeLine = a.replayer.ActiveLine()
	}

	switch a.reducer.State() {
	case NewStateInitAwaitPrompt:
		return a.detector.DetectInitPrompt(newLines, activeLine)
	case NewStateInitAwaitWarmupPrompt:
		return a.detector.DetectWarmupPrompt(newLines, activeLine)
	default:
		return a.detector.Detect(newLines, activeLine)
	}
}
