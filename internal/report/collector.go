package report

import (
	"context"
	"encoding/csv"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
)

// DeviceSummary 存储单台设备的最终汇总信息
type DeviceSummary struct {
	IP        string
	Status    string // "Success", "Error", "Aborted", "Warning", "Suspended", "Running", "Init"
	TotalCmds int
	ExecCmds  int
	ErrorMsg  string
}

// DeviceViewState 单设备视图状态（用于前端快照）
type DeviceViewState struct {
	IP        string   `json:"ip"`
	Status    string   `json:"status"`    // running/success/error/aborted/waiting
	Logs      []string `json:"logs"`      // 已截断的日志数组
	LogCount  int      `json:"logCount"`  // 原始日志总条数
	Truncated bool     `json:"truncated"` // 是否已截断标记
	CmdIndex  int      `json:"cmdIndex"`  // 当前执行命令索引
	TotalCmd  int      `json:"totalCmd"`  // 总命令数
	Message   string   `json:"message"`   // 当前状态消息
}

// ExecutionSnapshot 执行快照（前端直接绑定渲染）
type ExecutionSnapshot struct {
	TaskName      string            `json:"taskName"`
	TotalDevices  int               `json:"totalDevices"`
	FinishedCount int               `json:"finishedCount"`
	Progress      int               `json:"progress"` // 0-100
	IsRunning     bool              `json:"isRunning"`
	StartTime     string            `json:"startTime"`
	Devices       []DeviceViewState `json:"devices"`
}

// getMaxLogsPerDevice 获取每设备最大日志数（从运行时配置，未初始化时回退默认值）
func getMaxLogsPerDevice() int {
	if manager := config.GetRuntimeManagerIfInitialized(); manager != nil {
		return manager.GetMaxLogsPerDevice()
	}
	return config.MaxLogsPerDevice
}

// getMaxLogLength 获取单条日志最大长度（从运行时配置，未初始化时回退默认值）
func getMaxLogLength() int {
	if manager := config.GetRuntimeManagerIfInitialized(); manager != nil {
		return manager.GetMaxLogLength()
	}
	return config.MaxLogLength
}

// ProgressTracker 终端进度盘面板与报告收集器
type ProgressTracker struct {
	EventBus chan ExecutorEvent

	mu       sync.Mutex
	status   map[string]*DeviceSummary // 用于大盘展示各设备状态
	finished int                       // 已经彻底跑完的设备数量
	total    int                       // 总设备数量
	paused   bool                      // 是否因交互被挂起

	// 新增：状态树管理
	taskName    string
	startTime   time.Time
	logStore    *ExecutionLogStore
	logCounts   map[string]int // 简略日志计数（用于大屏）
	sortedIPs   []string       // 有序的 IP 列表
	finishedIPs map[string]bool
}

func NewProgressTracker(totalDevices int) *ProgressTracker {
	logger.Verbose("Report", "-", "生成与编排新的终端任务信息收集进度板，目标设备总量规模: %d 台", totalDevices)

	// 创建日志存储
	startTime := time.Now()
	storage, err := NewExecutionLogStore("任务执行", startTime)
	if err != nil {
		logger.Error("Report", "-", "创建日志存储失败: %v", err)
		// 降级处理：storage 为 nil 时会在后续方法中处理
	}

	return &ProgressTracker{
		EventBus:    make(chan ExecutorEvent, 1000), // 留足缓冲
		status:      make(map[string]*DeviceSummary),
		total:       totalDevices,
		taskName:    "任务执行",
		startTime:   startTime,
		logStore:    storage,
		logCounts:   make(map[string]int),
		sortedIPs:   make([]string, 0, totalDevices),
		finishedIPs: make(map[string]bool),
	}
}

// SetTaskName 设置任务名称
func (p *ProgressTracker) SetTaskName(name string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.taskName = name
}

// GetStartTime 获取开始时间
func (p *ProgressTracker) GetStartTime() time.Time {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.startTime
}

// Listen 开始持续监听总线的事件并刷新屏幕
func (p *ProgressTracker) Listen(ctx context.Context) {
	logger.Debug("Report", "-", "总线收信机(Report-Collector)已进入工作循环，等待设备事件通报以生成最终大盘.")
	for {
		select {
		case <-ctx.Done():
			logger.Debug("Report", "-", "收到上级 Context 被中止信标，准备完成最后一次状态统筹汇算.")
			p.renderFinal()
			return
		case evt, ok := <-p.EventBus:
			if !ok {
				// 通道关闭，正常谢幕
				logger.Verbose("Report", "-", "EventBus 频道已经下播，触发最终报表渲染并退出监听循环...")
				p.renderFinal()
				return
			}
			p.handleEvent(evt)
		}
	}
}

// Suspend 暂停界面刷新（用于交接控制权给 fmt.Scan 等标准输入）
func (p *ProgressTracker) Suspend() {
	p.mu.Lock()
	defer p.mu.Unlock()
	logger.Verbose("Report", "-", "用户触发了互动式阻断，现已挂起大盘信息收集的定时排版状态...")
	p.paused = true
}

// Resume 恢复界面刷新
func (p *ProgressTracker) Resume() {
	p.mu.Lock()
	defer p.mu.Unlock()
	logger.Verbose("Report", "-", "用户输入处置结束，大盘状态监控解封，业务继续推进执行.")
	p.paused = false
}

// TrackEvent 将外部事件汇入统一进度追踪器
func (p *ProgressTracker) TrackEvent(evt ExecutorEvent) {
	p.handleEvent(evt)
}

func (p *ProgressTracker) handleEvent(evt ExecutorEvent) {
	p.mu.Lock()
	defer p.mu.Unlock()

	// 【修复】自动注册未记录的设备
	summary, exists := p.status[evt.IP]
	if !exists {
		p.registerDeviceLocked(evt.IP, evt.TotalCmd)
		summary = p.status[evt.IP]
	}

	// 终态设备不再接受非终态更新，避免晚到事件把最终状态覆盖回 Running/Warning。
	if p.finishedIPs[evt.IP] && evt.Type != EventDeviceSuccess && evt.Type != EventDeviceAbort {
		logger.Verbose("Report", evt.IP, "设备已进入终态，忽略非终态事件: Type=%v", evt.Type)
		return
	}

	logger.Verbose("Report", evt.IP, "EventBus接收到事件: Type=%v, Message=%s", evt.Type, evt.Message)

	// 格式化日志消息
	var logMessage string
	switch evt.Type {
	case EventDeviceStart:
		summary.Status = "Running"
		summary.TotalCmds = evt.TotalCmd
		logMessage = fmt.Sprintf("[START] 开始执行，总命令数: %d", evt.TotalCmd)
		logger.Info("Report", evt.IP, "开始执行设备任务，总命令数: %d", evt.TotalCmd)
	case EventDeviceCmd:
		summary.Status = "Running"
		summary.ExecCmds = evt.CmdIndex
		summary.ErrorMsg = evt.Message // 借用记录当前命令
		logMessage = fmt.Sprintf("[CMD] %s [%d/%d]", evt.Message, evt.CmdIndex, evt.TotalCmd)
		if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
			logger.Debug("Report", evt.IP, "正在执行: %s [%d/%d]", summary.ErrorMsg, summary.ExecCmds, summary.TotalCmds)
		}
	case EventDeviceSuccess:
		summary.Status = "Success"
		summary.ExecCmds = summary.TotalCmds
		summary.ErrorMsg = "ALL Done"
		if !p.markFinishedLocked(evt.IP) {
			logger.Verbose("Report", evt.IP, "检测到重复 Success 终态事件，忽略重复计数")
		}
		logMessage = "[SUCCESS] 执行完成"
		logger.Info("Report", evt.IP, "设备任务执行成功")
	case EventDeviceError:
		// Error 先标记为挂起等待人工决策，最终终态由 Abort/Success 决定。
		summary.Status = "Suspended"
		summary.ErrorMsg = evt.Message
		logMessage = fmt.Sprintf("[ERROR] %s", evt.Message)
		logger.Error("Report", evt.IP, "设备任务执行出错: %s", evt.Message)
		// 注意：Error 不是终态事件——后续引擎会根据用户或策略选择发出 Abort 或 Skip。
		// 仅 Abort 和 Success 为终态，p.finished++ 统一在各自分支处理。
		// 边界情况：如果 SSH 流关闭导致 ExecutePlaybook 直接返回 nil（未发 Abort），
		// 引擎不会发 Success/Abort，finished 会少计 1。此类情况极罕见，可在 engine.worker
		// 结束时补发兜底事件来解决（已记录为优化待办）。
	case EventDeviceSkip:
		summary.Status = "Warning"
		summary.ErrorMsg = "Skip: " + evt.Message
		logMessage = fmt.Sprintf("[SKIP] %s", evt.Message)
		logger.Warn("Report", evt.IP, "跳过节点: %s", evt.Message)
	case EventDeviceAbort:
		summary.Status = "Aborted"
		summary.ErrorMsg = "Aborted: " + evt.Message
		if !p.markFinishedLocked(evt.IP) {
			logger.Verbose("Report", evt.IP, "检测到重复 Abort 终态事件，忽略重复计数")
		}
		logMessage = fmt.Sprintf("[ABORT] %s", evt.Message)
		logger.Error("Report", evt.IP, "设备任务被终止: %s", evt.Message)
	default:
		logger.Warn("Report", evt.IP, "收到未知执行事件类型: type=%v", evt.Type)
		logMessage = fmt.Sprintf("[UNKNOWN] %s", evt.Message)
	}

	// 添加日志到设备日志存储（无锁版本，因为已持有锁）
	p.addDeviceLogLocked(evt.IP, logMessage)
}

// registerDeviceLocked 内部注册设备（必须在持有锁时调用，判重保证幂等）
func (p *ProgressTracker) registerDeviceLocked(ip string, totalCmd int) {
	if existing, exists := p.status[ip]; exists {
		if totalCmd > 0 && existing.TotalCmds == 0 {
			existing.TotalCmds = totalCmd
		}
		logger.Verbose("Report", ip, "设备已注册到进度追踪器，跳过重复注册")
		return
	}

	logger.Verbose("Report", ip, "自动注册设备到进度追踪器")

	// 添加到状态映射
	p.status[ip] = &DeviceSummary{
		IP:        ip,
		Status:    "Init",
		TotalCmds: totalCmd,
		ExecCmds:  0,
	}

	// 添加到有序列表
	p.sortedIPs = append(p.sortedIPs, ip)
	sort.Strings(p.sortedIPs)

	// 初始化磁盘日志存储
	if p.logStore != nil {
		if _, err := p.logStore.EnsureDevice(ip, false); err != nil {
			logger.Error("Report", ip, "初始化设备日志存储失败: %v", err)
		}
	}

	// 初始化计数
	if p.logCounts == nil {
		p.logCounts = make(map[string]int)
	}
	p.logCounts[ip] = 0
}

// addDeviceLogLocked 添加日志到设备（必须在持有锁时调用）
func (p *ProgressTracker) addDeviceLogLocked(ip string, message string) {
	// 截断过长日志（按 rune 截断，避免切断多字节 UTF-8 中文字符导致乱码）
	maxLen := getMaxLogLength()
	if maxLen > 0 {
		runes := []rune(message)
		if len(runes) > maxLen {
			message = string(runes[:maxLen]) + "...[截断]"
		}
	}

	if p.logStore != nil {
		session, err := p.logStore.EnsureDevice(ip, false)
		if err != nil {
			logger.Error("Report", ip, "初始化简略日志失败: %v", err)
		} else if session.Summary != nil {
			if err := session.Summary.WriteLine(message); err != nil {
				logger.Error("Report", ip, "写入简略日志失败: %v", err)
			}
		}
	}

	if p.logCounts == nil {
		p.logCounts = make(map[string]int)
	}
	if p.logStore != nil {
		p.logCounts[ip] = p.logStore.GetSummaryLogCount(ip)
	} else {
		p.logCounts[ip] = 0
	}
}

// WriteDecisionLog 记录用户决策到简略日志。
func (p *ProgressTracker) WriteDecisionLog(ip string, message string) {
	p.mu.Lock()
	defer p.mu.Unlock()

	if p.logStore == nil {
		logger.Warn("Report", ip, "写入决策日志失败: logStore 未初始化")
		return
	}

	session, err := p.logStore.EnsureDevice(ip, false)
	if err != nil {
		logger.Error("Report", ip, "初始化决策日志失败: %v", err)
		return
	}

	if session.Summary != nil {
		if err := session.Summary.WriteLine(message); err != nil {
			logger.Error("Report", ip, "写入决策日志失败: %v", err)
		}
	}
}

// EnsureDeviceLogSession 确保设备日志会话存在，并按需开启原始日志。
func (p *ProgressTracker) EnsureDeviceLogSession(ip string, totalCmd int, enableRaw bool) *DeviceLogSession {
	p.mu.Lock()
	defer p.mu.Unlock()

	if _, exists := p.status[ip]; !exists {
		p.registerDeviceLocked(ip, totalCmd)
	}

	if p.logStore == nil {
		logger.Warn("Report", ip, "初始化设备日志会话失败: logStore 未初始化")
		return nil
	}

	session, err := p.logStore.EnsureDevice(ip, enableRaw)
	if err != nil {
		logger.Error("Report", ip, "初始化设备日志会话失败: %v", err)
		return nil
	}

	p.logCounts[ip] = p.logStore.GetSummaryLogCount(ip)
	return session
}

// RefreshDeviceLogCount 更新设备简略日志行数。
func (p *ProgressTracker) RefreshDeviceLogCount(ip string) {
	p.mu.Lock()
	defer p.mu.Unlock()

	if p.logCounts == nil {
		p.logCounts = make(map[string]int)
	}
	if p.logStore != nil {
		p.logCounts[ip] = p.logStore.GetSummaryLogCount(ip)
	}
}

// markFinishedLocked 仅在首次终态时计数，防止重复终态事件造成 finished 失真。
func (p *ProgressTracker) markFinishedLocked(ip string) bool {
	if p.finishedIPs == nil {
		p.finishedIPs = make(map[string]bool)
	}
	if p.finishedIPs[ip] {
		return false
	}
	p.finishedIPs[ip] = true
	p.finished++
	return true
}

// renderDisplay 简单的静态打印大盘（不再清屏）
func (p *ProgressTracker) renderDisplay() {
	p.mu.Lock()
	defer p.mu.Unlock()

	logger.Verbose("Report", "-", "触发输出并生成新一期阶段设备态势与健康简报...")
	logger.Info("Report", "-", "=== 终端汇总大盘: 完成 [%d/%d] ===", p.finished, p.total)

	var ips []string
	for ip := range p.status {
		ips = append(ips, ip)
	}
	sort.Strings(ips)

	for _, ip := range ips {
		s := p.status[ip]
		bar := renderProgressBar(s.ExecCmds, s.TotalCmds)
		statusColor := s.Status
		if s.Status == "Success" {
			statusColor = "√ Success"
		} else if s.Status == "Error" || s.Status == "Aborted" {
			statusColor = "x " + s.Status
		} else if s.Status == "Suspended" {
			statusColor = "! Suspended"
		}

		dispMsg := strings.ReplaceAll(s.ErrorMsg, "\r", "")
		dispMsg = strings.ReplaceAll(dispMsg, "\n", " ")
		dispMsg = truncateDisplayString(dispMsg, 40)

		logger.Info("Report", "-", " > %-15s [%s] %d/%d | %-9s | %s",
			ip, bar, s.ExecCmds, s.TotalCmds, statusColor, dispMsg)
	}
	logger.Info("Report", "-", "========================================")
}

func (p *ProgressTracker) renderFinal() {
	p.renderDisplay()                  // 最后一帧
	time.Sleep(100 * time.Millisecond) // 刷新等待时间
}

func renderProgressBar(current, total int) string {
	if total == 0 {
		return ".........."
	}
	percent := float64(current) / float64(total)
	filled := int(percent * 10)
	if filled > 10 {
		filled = 10
	}
	bar := ""
	for i := 0; i < filled; i++ {
		bar += "█"
	}
	for i := filled; i < 10; i++ {
		bar += "░"
	}
	return bar
}

// SanitizeCSVCell 中和电子表格公式注入，对以 =/+/-/@/\t/\r 开头的单元格加前导单引号。
func SanitizeCSVCell(cell string) string {
	return neutralizeCSVFormula(cell)
}

// neutralizeCSVFormula 中和 Excel/表格软件公式注入，对以 =/+/-/@/\t/\r 开头的单元格加前导单引号。
func neutralizeCSVFormula(cell string) string {
	if cell == "" {
		return cell
	}
	switch cell[0] {
	case '=', '+', '-', '@', '\t', '\r':
		return "'" + cell
	}
	return cell
}

func (p *ProgressTracker) ExportCSV() (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	start := time.Now()

	var outputDir string
	if p.logStore != nil && p.logStore.StorageDir() != "" {
		outputDir = p.logStore.StorageDir()
	} else {
		dirName := FormatRunDirName(p.taskName, p.startTime)
		outputDir = filepath.Join(config.GetPathManager().GetStorageRoot(), "execution", dirName)
	}
	logger.Debug("Report", "-", "开始生成结算 CSV 报表 -> %s", outputDir)

	// 确保输出目录存在
	if err := os.MkdirAll(outputDir, 0755); err != nil {
		logger.Error("Report", "-", "无法创建报告目录 %s: %v", outputDir, err)
		return "", fmt.Errorf("创建报告目录失败: %v", err)
	}

	reportName := "report.csv"
	reportPath := filepath.Join(outputDir, reportName)

	file, err := os.Create(reportPath)
	if err != nil {
		logger.Error("Report", "-", "生成报告文件失败: %v", err)
		return "", fmt.Errorf("创建报告文件失败: %v", err)
	}
	defer file.Close()

	// 写入 UTF-8 BOM，以防止在中文系统的 Excel 中被默认以 ANSI/GBK 格式打开导致乱码
	if _, err := file.Write([]byte{0xEF, 0xBB, 0xBF}); err != nil {
		logger.Error("Report", "-", "写入 CSV BOM 失败: path=%s err=%v", reportPath, err)
		return "", fmt.Errorf("写入 CSV BOM 失败: %w", err)
	}

	writer := csv.NewWriter(file)

	// 写入表头
	if err := writer.Write([]string{"Target IP", "Final Status", "Commands Executed", "Total Commands", "Message/Error"}); err != nil {
		logger.Error("Report", "-", "写入 CSV 表头失败: path=%s err=%v", reportPath, err)
		return "", fmt.Errorf("写入 CSV 表头失败: %w", err)
	}

	var ips []string
	for ip := range p.status {
		ips = append(ips, ip)
	}
	sort.Strings(ips)

	for _, ip := range ips {
		s := p.status[ip]
		sanitizedMsg := SanitizeContent("", "", "", s.ErrorMsg)
		cleanedMsg := strings.ReplaceAll(strings.ReplaceAll(sanitizedMsg, "\r", ""), "\n", " | ")
		if err := writer.Write([]string{
			neutralizeCSVFormula(s.IP),
			neutralizeCSVFormula(s.Status),
			fmt.Sprintf("%d", s.ExecCmds),
			fmt.Sprintf("%d", s.TotalCmds),
			neutralizeCSVFormula(cleanedMsg),
		}); err != nil {
			logger.Error("Report", s.IP, "写入 CSV 记录失败: path=%s err=%v", reportPath, err)
			return "", fmt.Errorf("写入 CSV 记录失败: %w", err)
		}
	}

	writer.Flush()
	if err := writer.Error(); err != nil {
		logger.Error("Report", "-", "刷新 CSV 报告失败: path=%s err=%v", reportPath, err)
		return "", fmt.Errorf("刷新 CSV 报告失败: %w", err)
	}

	logger.Info("Report", "-", "[结算报表已生成] path=%s devices=%d elapsed=%s", reportPath, len(ips), time.Since(start))
	return reportPath, nil
}

// truncateDisplayString 根据终端字符显示宽度来截断中英文字符串，避免半角全角混合下的等宽对齐偏离
func truncateDisplayString(s string, maxCol int) string {
	totalWidth := 0
	for _, r := range s {
		if isWideRune(r) {
			totalWidth += 2
		} else {
			totalWidth += 1
		}
	}
	if totalWidth <= maxCol {
		return s
	}

	w := 0
	var res []rune
	for _, r := range s {
		cw := 1
		if isWideRune(r) {
			cw = 2
		}
		if w+cw > maxCol-2 { // 空留2个位置给 ".."
			return string(res) + ".."
		}
		w += cw
		res = append(res, r)
	}
	return string(res) + ".."
}

func isWideRune(r rune) bool {
	// 中文、全角标点、日韩文等宽字符均算两列
	if (r >= 0x4E00 && r <= 0x9FFF) ||
		(r > 0xFF00 && r < 0xFFEF) ||
		(r >= 0x3000 && r <= 0x303F) ||
		(r >= 0x2000 && r <= 0x206F) {
		return true
	}
	return false
}

// ================== 状态树快照方法（前端数据源） ==================

// GetSnapshot 获取当前执行状态的完整快照
// 前端无需任何计算，直接绑定渲染即可
func (p *ProgressTracker) GetSnapshot() *ExecutionSnapshot {
	p.mu.Lock()
	defer p.mu.Unlock()

	// 计算进度百分比（优先使用命令级聚合进度）
	progress := 0
	totalCmds := 0
	executedCmds := 0
	for _, summary := range p.status {
		if summary.TotalCmds <= 0 {
			continue
		}
		totalCmds += summary.TotalCmds
		cmdIndex := summary.ExecCmds
		if cmdIndex < 0 {
			cmdIndex = 0
		}
		if cmdIndex > summary.TotalCmds {
			cmdIndex = summary.TotalCmds
		}
		// 终态成功/告警视为该设备命令全部完成。
		if summary.Status == "Success" || summary.Status == "Warning" {
			cmdIndex = summary.TotalCmds
		}
		executedCmds += cmdIndex
	}
	if totalCmds > 0 {
		progress = int(float64(executedCmds) / float64(totalCmds) * 100)
	} else if p.total > 0 {
		progress = int(float64(p.finished) / float64(p.total) * 100)
	}

	// 构建设备视图状态列表
	devices := make([]DeviceViewState, 0, len(p.status))
	for _, ip := range p.sortedIPs {
		summary, exists := p.status[ip]
		if !exists {
			continue
		}

		// 获取设备日志（已截断）
		logs, truncated := p.getDeviceLogsLocked(ip)

		// 状态转换：后端状态 -> 前端状态
		status := strings.ToLower(summary.Status)
		switch status {
		case "running":
			status = "running"
		case "success":
			status = "success"
		case "error":
			status = "error"
		case "aborted":
			status = "aborted"
		case "warning":
			status = "success" // Skip 视为成功
		case "suspended":
			status = "waiting"
		case "init":
			status = "waiting"
		default:
			status = "waiting"
		}

		logCount := p.logCounts[ip]
		if p.logStore != nil {
			logCount = p.logStore.GetSummaryLogCount(ip)
		}

		deviceState := DeviceViewState{
			IP:        summary.IP,
			Status:    status,
			Logs:      logs,
			LogCount:  logCount,
			Truncated: truncated,
			CmdIndex:  summary.ExecCmds,
			TotalCmd:  summary.TotalCmds,
			Message:   summary.ErrorMsg,
		}
		devices = append(devices, deviceState)
	}

	return &ExecutionSnapshot{
		TaskName:      p.taskName,
		TotalDevices:  p.total,
		FinishedCount: p.finished,
		Progress:      progress,
		IsRunning:     p.total > 0 && p.finished < p.total,
		StartTime:     p.startTime.Format(time.RFC3339),
		Devices:       devices,
	}
}

// getDeviceLogsLocked 获取设备日志（已截断），必须在持有锁时调用
func (p *ProgressTracker) getDeviceLogsLocked(ip string) ([]string, bool) {
	if p.logStore == nil {
		return []string{}, false
	}

	maxLogs := getMaxLogsPerDevice()
	totalCount := p.logStore.GetSummaryLogCount(ip)

	if totalCount == 0 {
		return []string{}, false
	}

	// 读取最新的日志
	logs, err := p.logStore.GetSummaryLastLogs(ip, maxLogs)
	if err != nil {
		logger.Error("Report", ip, "读取日志失败: %v", err)
		return []string{}, false
	}

	truncated := totalCount > maxLogs
	return logs, truncated
}

// RegisterDevice 注册设备到有序列表（公共方法）
func (p *ProgressTracker) RegisterDevice(ip string, totalCmd int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.registerDeviceLocked(ip, totalCmd)
}

// Close 关闭并清理资源
func (p *ProgressTracker) Close() {
	if p.logStore != nil {
		p.logStore.Close()
	}
}

// GetStats 获取当前统计信息
func (p *ProgressTracker) GetStats() (total, finished, success, error int) {
	p.mu.Lock()
	defer p.mu.Unlock()

	total = p.total
	finished = p.finished

	for _, summary := range p.status {
		switch summary.Status {
		case "Success", "Warning":
			success++
		case "Error", "Aborted":
			error++
		}
	}

	return
}

// IsFinished 检查是否所有设备都已完成
func (p *ProgressTracker) IsFinished() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.finished >= p.total
}

// ================== 执行摘要方法（用于历史记录保存） ==================

// ExecutionSummaryData 执行摘要数据
type ExecutionSummaryData struct {
	TotalDevices  int
	FinishedCount int
	SuccessCount  int
	ErrorCount    int
	AbortedCount  int
	WarningCount  int
	StartedAt     time.Time
	TaskName      string
}

// ExecutionDeviceData 设备执行数据
type ExecutionDeviceData struct {
	IP             string
	Status         string
	TotalCmd       int
	ExecCmd        int
	ErrorMsg       string
	LogCount       int
	LogTail        []string
	LogFilePath    string
	SummaryLogPath string
	DetailLogPath  string
	RawLogPath     string
}

// BuildExecutionSummary 构建执行摘要
func (p *ProgressTracker) BuildExecutionSummary() *ExecutionSummaryData {
	p.mu.Lock()
	defer p.mu.Unlock()

	summary := &ExecutionSummaryData{
		TotalDevices:  p.total,
		FinishedCount: p.finished,
		TaskName:      p.taskName,
		StartedAt:     p.startTime,
	}

	for _, device := range p.status {
		switch device.Status {
		case "Success":
			summary.SuccessCount++
		case "Error":
			summary.ErrorCount++
		case "Aborted":
			summary.AbortedCount++
		case "Warning":
			summary.WarningCount++
		}
	}

	return summary
}

// BuildExecutionDevices 构建设备执行数据列表
// maxLogTail: 每个设备保留的最大日志尾部条数
func (p *ProgressTracker) BuildExecutionDevices(maxLogTail int) []ExecutionDeviceData {
	p.mu.Lock()
	defer p.mu.Unlock()

	if maxLogTail <= 0 {
		maxLogTail = 30 // 默认保留30条
	}

	devices := make([]ExecutionDeviceData, 0, len(p.sortedIPs))
	for _, ip := range p.sortedIPs {
		summary, exists := p.status[ip]
		if !exists {
			continue
		}

		logCount := p.logCounts[ip]
		if p.logStore != nil {
			logCount = p.logStore.GetDetailLogCount(ip)
		}

		device := ExecutionDeviceData{
			IP:       summary.IP,
			Status:   summary.Status,
			TotalCmd: summary.TotalCmds,
			ExecCmd:  summary.ExecCmds,
			ErrorMsg: summary.ErrorMsg,
			LogCount: logCount,
		}

		if p.logStore != nil {
			if tail, err := p.logStore.GetDetailLastLogs(ip, maxLogTail); err != nil {
				logger.Warn("Report", ip, "读取设备详细日志尾部失败: maxLines=%d err=%v", maxLogTail, err)
			} else {
				device.LogTail = tail
			}
			paths := p.logStore.GetDeviceLogPaths(ip)
			device.SummaryLogPath = paths.SummaryPath
			device.DetailLogPath = paths.DetailPath
			device.RawLogPath = paths.RawPath
			device.LogFilePath = paths.DetailPath
		}

		devices = append(devices, device)
	}

	return devices
}

// GetDeviceLogTail 获取指定设备的日志尾部
func (p *ProgressTracker) GetDeviceLogTail(ip string, maxLines int) ([]string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()

	if p.logStore == nil {
		return []string{}, nil
	}

	if maxLines <= 0 {
		maxLines = 30
	}

	return p.logStore.GetDetailLastLogs(ip, maxLines)
}

// GetLogStore 获取日志存储实例（用于获取日志路径等）。
func (p *ProgressTracker) GetLogStore() *ExecutionLogStore {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.logStore
}
