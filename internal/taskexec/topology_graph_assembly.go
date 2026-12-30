package taskexec

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"gorm.io/gorm"
)

type endpointOccupancy struct {
	occupiedBy string
	score      float64
	isTerminal bool
}

func isTerminalCandidate(c *TopologyEdgeCandidate) bool {
	return c.BDeviceID == "" ||
		strings.HasPrefix(c.BDeviceID, "unknown:") ||
		strings.HasPrefix(c.BDeviceID, "endpoint:") ||
		strings.HasPrefix(c.BDeviceID, "server:") ||
		strings.HasPrefix(c.BDeviceID, "terminal:")
}

// resolveCandidatesGlobal 全局冲突消解
func (b *TopologyBuilder) resolveCandidatesGlobal(candidates []*TopologyEdgeCandidate) ([]*TopologyEdgeCandidate, []TopologyDecisionTrace) {
	traces := make([]TopologyDecisionTrace, 0)

	if len(candidates) == 0 {
		return candidates, traces
	}

	// ====== 第一遍：构建端点冲突图 ======
	// endpointKey → 共享该端点的候选列表
	endpointCandidates := make(map[string][]*TopologyEdgeCandidate)

	for _, c := range candidates {
		localA := c.ADeviceID + "|" + chooseValue(c.LogicalAIf, c.AIf, "unknown")
		endpointCandidates[localA] = append(endpointCandidates[localA], c)

		if !isTerminalCandidate(c) {
			localB := c.BDeviceID + "|" + chooseValue(c.LogicalBIf, c.BIf, "unknown")
			endpointCandidates[localB] = append(endpointCandidates[localB], c)
		}
	}

	// ====== 第二遍：全局评分排序 + 逐候选决策 ======
	sorted := make([]*TopologyEdgeCandidate, len(candidates))
	copy(sorted, candidates)
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].TotalScore == sorted[j].TotalScore {
			return sorted[i].CandidateID < sorted[j].CandidateID
		}
		return sorted[i].TotalScore > sorted[j].TotalScore
	})

	endpointMap := make(map[string]endpointOccupancy)
	decided := make(map[string]bool)

	for _, c := range sorted {
		if decided[c.CandidateID] {
			continue
		}

		localA := c.ADeviceID + "|" + chooseValue(c.LogicalAIf, c.AIf, "unknown")
		localB := ""
		isTerm := isTerminalCandidate(c)
		if !isTerm {
			localB = c.BDeviceID + "|" + chooseValue(c.LogicalBIf, c.BIf, "unknown")
		}

		// 检查端点是否可用
		aOcc, aOccupied := endpointMap[localA]
		bOcc, bOccupied := endpointMap[localB]

		aConflict := aOccupied
		if aOccupied && isTerm && aOcc.isTerminal {
			aConflict = false // 允许多个终端设备连接到同一个接口
		}

		if !aConflict && !bOccupied {
			// 端点可用 → retained
			c.Status = "retained"
			c.DecisionReason = "highest score candidate (global)"
			if !aOccupied {
				endpointMap[localA] = endpointOccupancy{occupiedBy: c.CandidateID, score: c.TotalScore, isTerminal: isTerm}
			}
			if localB != "" {
				endpointMap[localB] = endpointOccupancy{occupiedBy: c.CandidateID, score: c.TotalScore, isTerminal: false}
			}
			decided[c.CandidateID] = true

			// 检查冲突窗口：找出与该候选共享端点且分数接近的候选标记为 conflict
			b.traceConflictWindow(c, localA, localB, endpointCandidates, endpointMap, decided, &traces)
		} else {
			// 至少一个端点已被占据 → rejected
			c.Status = "rejected"
			var reasons []string
			if aOccupied {
				reasons = append(reasons, fmt.Sprintf("%s occupied by %s (%.1f)", localA, aOcc.occupiedBy, aOcc.score))
			}
			if bOccupied && localB != "" {
				reasons = append(reasons, fmt.Sprintf("%s occupied by %s (%.1f)", localB, bOcc.occupiedBy, bOcc.score))
			}
			c.DecisionReason = "endpoint occupied: " + strings.Join(reasons, ", ")
			decided[c.CandidateID] = true

			// 记录淘汰决策轨迹
			traces = append(traces, TopologyDecisionTrace{
				TraceID:              makeTaskEdgeID(),
				DecisionType:         "conflict_resolution",
				DecisionGroup:        localA,
				DecisionResult:       "rejected",
				DecisionReason:       c.DecisionReason,
				DecisionBasis:        fmt.Sprintf("score=%.2f, occupied_endpoints=%d", c.TotalScore, len(reasons)),
				RejectedCandidateIDs: []string{c.CandidateID},
			})
		}
	}

	// 标记未处理的候选为保留
	retained := make([]*TopologyEdgeCandidate, 0)
	for _, c := range candidates {
		if c.Status == "pending" {
			c.Status = "retained"
			c.DecisionReason = "no conflict"
		}
		if c.Status == "retained" || c.Status == "conflict" {
			retained = append(retained, c)
		}
	}

	return retained, traces
}

// traceConflictWindow 处理冲突窗口内的竞争候选
func (b *TopologyBuilder) traceConflictWindow(retainedCand *TopologyEdgeCandidate, localA, localB string, endpointCandidates map[string][]*TopologyEdgeCandidate, endpointMap map[string]endpointOccupancy, decided map[string]bool, traces *[]TopologyDecisionTrace) {
	conflictCandidates := make([]*TopologyEdgeCandidate, 0)

	for _, endpoint := range []string{localA, localB} {
		if endpoint == "" {
			continue
		}
		for _, c := range endpointCandidates[endpoint] {
			if c.CandidateID == retainedCand.CandidateID || decided[c.CandidateID] {
				continue
			}

			// 如果是本地接口端点，并且保留候选和当前候选都是连接到终端，则不认为它们相互冲突
			if endpoint == localA && isTerminalCandidate(retainedCand) && isTerminalCandidate(c) {
				continue
			}

			if c.TotalScore >= retainedCand.TotalScore-b.config.ConflictWindow {
				conflictCandidates = append(conflictCandidates, c)
			}
		}
	}

	if len(conflictCandidates) == 0 {
		return
	}

	trace := TopologyDecisionTrace{
		TraceID:              makeTaskEdgeID(),
		DecisionType:         "conflict_resolution",
		DecisionGroup:        localA,
		DecisionResult:       "retained",
		DecisionReason:       "top candidate retained, close competitors marked",
		DecisionBasis:        fmt.Sprintf("top_score=%.2f, window=%.2f, conflict_count=%d", retainedCand.TotalScore, b.config.ConflictWindow, len(conflictCandidates)),
		RetainedCandidateIDs: []string{retainedCand.CandidateID},
	}

	for _, c := range conflictCandidates {
		c.Status = "conflict"
		c.DecisionReason = fmt.Sprintf("conflict: within window of %s (%.1f)", retainedCand.CandidateID, retainedCand.TotalScore)
		decided[c.CandidateID] = true

		// 锁定 conflict 候选的端点，防止后续候选误占
		confLocalA := c.ADeviceID + "|" + chooseValue(c.LogicalAIf, c.AIf, "unknown")
		if _, ok := endpointMap[confLocalA]; !ok {
			endpointMap[confLocalA] = endpointOccupancy{occupiedBy: c.CandidateID, score: c.TotalScore, isTerminal: isTerminalCandidate(c)}
		}
		if !isTerminalCandidate(c) {
			confLocalB := c.BDeviceID + "|" + chooseValue(c.LogicalBIf, c.BIf, "unknown")
			if _, ok := endpointMap[confLocalB]; !ok {
				endpointMap[confLocalB] = endpointOccupancy{occupiedBy: c.CandidateID, score: c.TotalScore, isTerminal: false}
			}
		}

		trace.RejectedCandidateIDs = append(trace.RejectedCandidateIDs, c.CandidateID)
	}

	*traces = append(*traces, trace)
}

// materializeEdges 生成最终边
func (b *TopologyBuilder) materializeEdges(candidates []*TopologyEdgeCandidate, runID string, facts ...*NormalizedFacts) []TaskTopologyEdge {
	var n *NormalizedFacts
	if len(facts) > 0 {
		n = facts[0]
	}
	edges := make([]TaskTopologyEdge, 0, len(candidates))

	for _, c := range candidates {
		if c.Status == "rejected" {
			continue
		}

		// 确定边状态
		status := "inferred"
		confidence := c.TotalScore / 100.0
		if confidence > confidenceConfirmed {
			status = "confirmed"
		} else if confidence > confidenceSemiConfirmed {
			status = "semi_confirmed"
		}

		if c.Status == "conflict" {
			status = "conflict"
		}

		// 提取B端设备MAC信息
		bDeviceMAC := ""
		bDeviceMACsJSON := ""
		if len(c.BDeviceMACs) > 0 {
			bDeviceMAC = c.BDeviceMACs[0] // 主MAC
			if len(c.BDeviceMACs) > 1 {
				// 多MAC序列化为JSON数组
				macsJSON, err := json.Marshal(c.BDeviceMACs)
				if err != nil {
					logger.Warn("TopologyBuilder", runID, "序列化 BDeviceMACs 失败: candidate=%s, err=%v", c.CandidateID, err)
				} else {
					bDeviceMACsJSON = string(macsJSON)
				}
			}
		} else {
			// 从Evidence中提取MAC（兼容旧逻辑）
			for _, ev := range c.EvidenceRefs {
				if ev.RemoteMAC != "" {
					bDeviceMAC = ev.RemoteMAC
					break
				}
			}
		}

		// 推断端口角色
		var aRole, bRole string
		if n != nil && n.Devices != nil {
			if dev, ok := n.Devices[c.ADeviceID]; ok {
				aRole = dev.Role
			}
			if dev, ok := n.Devices[c.BDeviceID]; ok {
				bRole = dev.Role
			}
		}
		inferredRole := string(models.InferPortRole(aRole, bRole, c.AIf, c.BIf))

		edge := TaskTopologyEdge{
			ID:                  makeTaskEdgeID(),
			TaskRunID:           runID,
			ADeviceID:           c.ADeviceID,
			AIf:                 c.AIf,
			BDeviceID:           c.BDeviceID,
			BIf:                 c.BIf,
			BDeviceMAC:          bDeviceMAC,      // 填充B端MAC
			BDeviceMACs:         bDeviceMACsJSON, // 填充多MAC
			LogicalAIf:          c.LogicalAIf,
			LogicalBIf:          c.LogicalBIf,
			EdgeType:            c.EdgeType,
			Status:              status,
			Confidence:          confidence,
			Role:                inferredRole,
			DiscoveryMethods:    c.Features,
			Evidence:            c.EvidenceRefs,
			ConfidenceBreakdown: b.serializeScoreBreakdown(c.score),
			DecisionReason:      c.DecisionReason,
			CandidateID:         c.CandidateID,
		}

		edges = append(edges, edge)
	}

	return edges
}

// persistResults 持久化结果（事务保护，防止部分清理/写入导致拓扑快照不一致）
func (b *TopologyBuilder) persistResults(runID string, edges []TaskTopologyEdge, candidates []*TopologyEdgeCandidate, traces []TopologyDecisionTrace, snapshot TopologyFactSnapshot) error {
	err := b.db.Transaction(func(tx *gorm.DB) error {
		// 清理旧数据
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskTopologyEdge{}).Error; err != nil {
			return err
		}

		// 保存边
		if len(edges) > 0 {
			if err := tx.Create(&edges).Error; err != nil {
				return err
			}
		}

		// 保存候选（如果配置启用）
		if b.config.SaveCandidates {
			if err := tx.Where("task_run_id = ?", runID).Delete(&TopologyEdgeCandidate{}).Error; err != nil {
				return err
			}
			for i := range candidates {
				candidates[i].TaskRunID = runID
				// 将运行时 score 字段序列化为持久化字段
				candidates[i].ScoreBreakdown = b.serializeScoreBreakdown(candidates[i].score)
			}
			if len(candidates) > 0 {
				if err := tx.Create(&candidates).Error; err != nil {
					return err
				}
			}
		}

		// 保存决策轨迹（如果配置启用）
		if b.config.SaveDecisionTraces {
			if err := tx.Where("task_run_id = ?", runID).Delete(&TopologyDecisionTrace{}).Error; err != nil {
				return err
			}
			for i := range traces {
				traces[i].TaskRunID = runID
			}
			if len(traces) > 0 {
				if err := tx.Create(&traces).Error; err != nil {
					return err
				}
			}
		}

		// 保存事实快照
		if err := tx.Where("task_run_id = ?", runID).Delete(&TopologyFactSnapshot{}).Error; err != nil {
			return err
		}
		snapshot.TaskRunID = runID
		if err := tx.Create(&snapshot).Error; err != nil {
			return err
		}

		return nil
	})
	if err != nil {
		logger.Error("TopologyBuilder", runID, "持久化拓扑构建结果事务失败: edges=%d, candidates=%d, traces=%d, err=%v",
			len(edges), len(candidates), len(traces), err)
	}
	return err
}

// 辅助方法

func (b *TopologyBuilder) resolveAggregateInterface(n *NormalizedFacts, deviceIP, ifName string) string {
	key := deviceIP + "|" + ifName
	if aggName, ok := n.AggregateMembers[key]; ok {
		return aggName
	}
	return ""
}

func (b *TopologyBuilder) buildCandidateKey(aDevice, aLogicalIf, aIf, bDevice, bLogicalIf, bIf string) string {
	left := aDevice + ":" + chooseValue(aLogicalIf, aIf, "unknown")
	right := bDevice + ":" + chooseValue(bLogicalIf, bIf, "unknown")
	pair := []string{left, right}
	sort.Strings(pair)
	return pair[0] + "<->" + pair[1]
}

func (b *TopologyBuilder) serializeScoreBreakdown(score ScoreBreakdown) string {
	bytes, err := json.Marshal(score)
	if err != nil {
		logger.Warn("TopologyBuilder", "-", "序列化 ScoreBreakdown 失败: %v", err)
		return "{}"
	}
	return string(bytes)
}

// EnsureDBTables 确保数据库表存在
func EnsureDBTables(db *gorm.DB) error {
	return db.AutoMigrate(
		&TopologyFactSnapshot{},
		&TopologyEdgeCandidate{},
		&TopologyDecisionTrace{},
		&TaskTopologyEdge{},
	)
}
