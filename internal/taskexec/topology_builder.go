package taskexec

import (
	"context"
	"fmt"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"gorm.io/gorm"
)

// =============================================================================
// Phase A: 拓扑构建执行器重构
// 本文件实现分层架构的拓扑构建器，支持可解释、可追溯的拓扑还原
// =============================================================================

// BuildProgressCallback 进度回调函数类型
// step: 当前步骤号 (1-based)
// totalSteps: 总步骤数
// stepName: 步骤名称
type BuildProgressCallback func(step int, totalSteps int, stepName string)

// TopologyBuilder 拓扑构建器
// 实现分层构建流程：事实收集 -> 标准化 -> 候选生成 -> 评分 -> 冲突消解 -> 边落库
type TopologyBuilder struct {
	db     *gorm.DB
	config TopologyBuildConfig
}

// NewTopologyBuilder 创建拓扑构建器
func NewTopologyBuilder(db *gorm.DB, cfg TopologyBuildConfig) *TopologyBuilder {
	return &TopologyBuilder{
		db:     db,
		config: cfg,
	}
}

// Build 执行拓扑构建主流程
// onProgress: 进度回调函数，可为nil
func (b *TopologyBuilder) Build(ctx context.Context, runID string, onProgress BuildProgressCallback) (*TopologyBuildOutput, error) {
	startedAt := time.Now()
	output := &TopologyBuildOutput{
		Errors: []string{},
	}
	const totalSteps = 10
	logger.Info("TopologyBuilder", runID, "开始构建拓扑: maxInferenceCandidates=%d, saveCandidates=%t, saveDecisionTraces=%t",
		b.config.MaxInferenceCandidates, b.config.SaveCandidates, b.config.SaveDecisionTraces)

	// Step 1: 收集构建输入
	if onProgress != nil {
		onProgress(1, totalSteps, "收集构建输入")
	}
	input, err := b.collectBuildInputs(runID)
	if err != nil {
		logger.Error("TopologyBuilder", runID, "收集拓扑构建输入失败: %v", err)
		return nil, fmt.Errorf("收集构建输入失败: %w", err)
	}
	input.BuildConfig = b.config
	logger.Info("TopologyBuilder", runID, "已收集拓扑构建事实: devices=%d, if=%d, lldp=%d, fdb=%d, arp=%d, aggGroups=%d",
		len(input.Devices), len(input.Interfaces), len(input.LLDPNeighbors), len(input.FDBEntries), len(input.ARPEntries), len(input.AggGroups))

	// 检查取消
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
	}

	// Step 2: 创建事实快照
	if onProgress != nil {
		onProgress(2, totalSteps, "创建事实快照")
	}
	snapshot := b.createFactSnapshot(input)
	output.FactSnapshot = snapshot

	// Step 3: 标准化事实
	if onProgress != nil {
		onProgress(3, totalSteps, "标准化处理")
	}
	normalized := b.normalizeFacts(input)

	// 检查取消
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
	}

	// Step 4: 生成 LLDP 候选
	if onProgress != nil {
		onProgress(4, totalSteps, "LLDP候选生成")
	}
	lldpCandidates := b.buildLLDPCandidates(normalized)

	// Step 5: 生成 FDB/ARP 推断候选
	if onProgress != nil {
		onProgress(5, totalSteps, "FDB/ARP推断候选生成")
	}
	fdbCandidates := b.buildFDBARPCandidates(normalized)

	// 检查取消
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
	}

	// Step 6: 合并候选
	if onProgress != nil {
		onProgress(6, totalSteps, "候选合并")
	}
	allCandidates := make([]*TopologyEdgeCandidate, 0, len(lldpCandidates)+len(fdbCandidates))
	allCandidates = append(allCandidates, lldpCandidates...)
	allCandidates = append(allCandidates, fdbCandidates...)

	// Step 7: 用接口事实丰富候选
	if onProgress != nil {
		onProgress(7, totalSteps, "接口事实丰富")
	}
	b.enrichCandidatesWithInterfaceFacts(allCandidates, normalized)

	// 检查取消
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
	}

	// Step 8: 全局冲突消解
	if onProgress != nil {
		onProgress(8, totalSteps, "全局冲突消解")
	}
	resolvedCandidates, decisionTraces := b.resolveCandidatesGlobal(allCandidates)

	// Step 9: 生成最终边
	if onProgress != nil {
		onProgress(9, totalSteps, "边物化")
	}
	edges := b.materializeEdges(resolvedCandidates, runID, normalized)

	// 检查取消
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	default:
	}

	// Step 10: 持久化结果
	if onProgress != nil {
		onProgress(10, totalSteps, "结果持久化")
	}
	if err := b.persistResults(runID, edges, allCandidates, decisionTraces, snapshot); err != nil {
		return nil, fmt.Errorf("持久化结果失败: %w", err)
	}

	// 统计
	output.Edges = edges
	output.Candidates = allCandidates
	output.DecisionTraces = decisionTraces
	output.Statistics = b.computeStatistics(edges, allCandidates, decisionTraces, startedAt)

	// 生成错误信息
	output.Errors = b.generateErrors(normalized, output.Statistics)
	for _, errMsg := range output.Errors {
		logger.Warn("TopologyBuilder", runID, "拓扑构建告警: %s", errMsg)
	}
	logger.Info("TopologyBuilder", runID, "拓扑构建完成: totalEdges=%d (confirmed=%d, semi=%d, inferred=%d, conflict=%d), candidates=%d, traces=%d, elapsed=%s",
		output.Statistics.TotalEdges, output.Statistics.ConfirmedEdges, output.Statistics.SemiConfirmedEdges,
		output.Statistics.InferredEdges, output.Statistics.ConflictEdges,
		output.Statistics.TotalCandidates, output.Statistics.DecisionTraceCount,
		output.Statistics.BuildDuration.Round(time.Millisecond))

	return output, nil
}

// enrichCandidatesWithInterfaceFacts 用接口事实丰富候选
func (b *TopologyBuilder) enrichCandidatesWithInterfaceFacts(candidates []*TopologyEdgeCandidate, n *NormalizedFacts) {
	for _, c := range candidates {
		// 检查本端接口状态
		localIfKey := c.ADeviceID + "|" + c.AIf
		if localIf, ok := n.Interfaces[localIfKey]; ok {
			if localIf.Status == "up" {
				c.score.InterfaceScore.LocalIfUp = true
				c.score.InterfaceScore.LocalIfUpScore = wIfUpBonus
			}
		}

		// 检查远端接口状态（如果有）
		if c.BDeviceID != "" && c.BIf != "" && c.BIf != "unknown" && c.BIf != "access" {
			remoteIfKey := c.BDeviceID + "|" + c.BIf
			if remoteIf, ok := n.Interfaces[remoteIfKey]; ok {
				if remoteIf.Status == "up" {
					c.score.InterfaceScore.RemoteIfUp = true
					c.score.InterfaceScore.RemoteIfUpScore = wIfUpBonus
				}
			}
		}

		// 更新总分
		c.score.TotalScore += c.score.InterfaceScore.LocalIfUpScore + c.score.InterfaceScore.RemoteIfUpScore
		c.TotalScore = c.score.TotalScore
	}
}

// computeStatistics 计算统计信息
func (b *TopologyBuilder) computeStatistics(edges []TaskTopologyEdge, candidates []*TopologyEdgeCandidate, traces []TopologyDecisionTrace, startedAt time.Time) TopologyBuildStatistics {
	stats := TopologyBuildStatistics{
		TotalEdges:         len(edges),
		TotalCandidates:    len(candidates),
		DecisionTraceCount: len(traces),
		BuildDuration:      time.Since(startedAt),
	}

	for _, e := range edges {
		switch e.Status {
		case "confirmed":
			stats.ConfirmedEdges++
		case "semi_confirmed":
			stats.SemiConfirmedEdges++
		case "inferred":
			stats.InferredEdges++
		case "conflict":
			stats.ConflictEdges++
		}
	}

	for _, c := range candidates {
		switch c.Status {
		case "retained":
			stats.RetainedCandidates++
		case "rejected":
			stats.RejectedCandidates++
		}
	}

	return stats
}

// generateErrors 生成错误信息
func (b *TopologyBuilder) generateErrors(n *NormalizedFacts, stats TopologyBuildStatistics) []string {
	errors := make([]string, 0)

	if len(n.LLDPNeighbors) == 0 {
		if stats.InferredEdges > 0 {
			errors = append(errors, "未解析到任何 LLDP 邻居事实，当前拓扑边来自 FDB/ARP 推断，请重点关注置信度与冲突验证")
		} else {
			errors = append(errors, "未解析到任何 LLDP 邻居事实，请重点检查 LLDP 采集命令输出与解析模板是否匹配")
		}
	}

	if len(n.LLDPNeighbors) > 0 && stats.TotalEdges == 0 {
		errors = append(errors, "存在 LLDP 邻居事实，但未成功构建出任何拓扑边，请检查接口名规范化和邻居设备映射逻辑")
	}

	if stats.ConflictEdges > 0 {
		errors = append(errors, fmt.Sprintf("有 %d 条拓扑边因同端口多候选冲突被标记为 conflict，请结合证据评分进一步确认", stats.ConflictEdges))
	}

	return errors
}

// BuildTopologyWithNewLogic 使用新逻辑构建拓扑（入口函数）
// ctx: 上下文，用于取消操作
// onProgress: 进度回调函数，可为nil
func BuildTopologyWithNewLogic(ctx context.Context, db *gorm.DB, runID string, onProgress BuildProgressCallback) (*TopologyBuildOutput, error) {
	cfg := DefaultTopologyBuildConfig()

	// 从运行时配置加载参数
	maxCandidates, conflictWindow, saveCandidates, saveTraces := config.ResolveTopologyConfig()
	if maxCandidates > 0 {
		cfg.MaxInferenceCandidates = maxCandidates
	}
	if conflictWindow > 0 {
		cfg.ConflictWindow = conflictWindow
	}
	cfg.SaveCandidates = saveCandidates
	cfg.SaveDecisionTraces = saveTraces

	builder := NewTopologyBuilder(db, cfg)
	return builder.Build(ctx, runID, onProgress)
}
