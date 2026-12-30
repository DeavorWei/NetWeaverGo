package executor

import (
	"errors"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/report"
)

// BypassRequest 紧急放行请求
type BypassRequest struct {
	RunID           string `json:"runId"`
	DeviceIP        string `json:"deviceIp"`
	Command         string `json:"command"`
	RuleID          uint   `json:"ruleId"`
	Operator        string `json:"operator"`
	Reason          string `json:"reason"`
	SecondConfirmed bool   `json:"secondConfirmed"`
}

// ValidateBypass 校验放行请求合法性（二次确认 + 理由不少于5个字符）
func ValidateBypass(req BypassRequest) error {
	if !req.SecondConfirmed {
		logger.Warn("RiskAudit", req.DeviceIP, "拒绝紧急放行请求: 未经过二次确认 runID=%s operator=%s ruleID=%d", req.RunID, req.Operator, req.RuleID)
		return errors.New("放行失败: 必须经过二次确认")
	}
	trimmedReason := strings.TrimSpace(req.Reason)
	if len([]rune(trimmedReason)) < 5 {
		logger.Warn("RiskAudit", req.DeviceIP, "拒绝紧急放行请求: 理由不足5个字 runID=%s operator=%s ruleID=%d", req.RunID, req.Operator, req.RuleID)
		return errors.New("放行失败: 必须填写有效的放行理由（不少于5个字）")
	}
	if strings.TrimSpace(req.Operator) == "" {
		logger.Warn("RiskAudit", req.DeviceIP, "拒绝紧急放行请求: 操作人为空 runID=%s ruleID=%d", req.RunID, req.RuleID)
		return errors.New("放行失败: 操作人不能为空")
	}
	return nil
}

// RecordRiskLog 记录高危命令审计日志（留痕）
func RecordRiskLog(log models.RiskCommandLog) {
	GetGlobalRiskValidator().RecordRiskLog(log)
}

// RecordRiskLog 使用校验器显式持有的数据库记录审计日志。
func (v *RiskValidator) RecordRiskLog(log models.RiskCommandLog) {
	if log.CreatedAt.IsZero() {
		log.CreatedAt = time.Now()
	}
	// 审计留痕前先对命令执行敏感凭据脱敏，防止明文口令/密钥落库或写入日志
	// command 参数置空，确保 sensitive_cmd.json 厂商级脱敏规则生效
	log.Command = report.SanitizeContent("", "", "", log.Command)
	logger.Info("RiskAudit", log.DeviceIP, "[高危审计] runID=%s action=%s operator=%s ruleID=%d cmd=%q reason=%q",
		log.RunID, log.Action, log.Operator, log.RuleID, log.Command, log.Reason)

	db := v.db
	if db != nil {
		go func(entry models.RiskCommandLog) {
			if err := db.Create(&entry).Error; err != nil {
				logger.Warn("RiskAudit", entry.DeviceIP, "写入高危审计日志失败: %v", err)
			}
		}(log)
	} else {
		logger.Debug("RiskAudit", log.DeviceIP, "RiskValidator 未绑定DB，高危审计仅写日志不落库: runID=%s", log.RunID)
	}
}
