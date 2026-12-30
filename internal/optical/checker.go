package optical

import (
	"fmt"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
)

// Level 告警等级
type Level string

const (
	LevelNormal   Level = "normal"
	LevelWarning  Level = "warning"
	LevelCritical Level = "critical"
	LevelLOS      Level = "los" // Loss of Signal 断光
)

// TransceiverMetric 采集到的单端口光模块指标
type TransceiverMetric struct {
	DeviceIP        string  `json:"deviceIp"`
	Port            string  `json:"port"`
	Vendor          string  `json:"vendor"`
	TransceiverType string  `json:"transceiverType"` // 如 10GE-LR, 100GE-SR4, SFP-GE-SX
	TxPower         float64 `json:"txPower"`         // 发射光功率 (dBm)
	RxPower         float64 `json:"rxPower"`         // 接收光功率 (dBm)
	Temperature     float64 `json:"temperature"`     // 工作温度 (°C)
	Voltage         float64 `json:"voltage"`         // 工作电压 (V)
	BiasCurrent     float64 `json:"biasCurrent"`     // 偏置电流 (mA)
	NominalTxPower  float64 `json:"nominalTxPower"`  // 标称发光基准 (dBm, 供百分比模式)
	NominalRxPower  float64 `json:"nominalRxPower"`  // 标称收光基准 (dBm, 供百分比模式)
}

// CheckResult 光模块健康检测结果
type CheckResult struct {
	DeviceIP        string   `json:"deviceIp"`
	Port            string   `json:"port"`
	Vendor          string   `json:"vendor"`
	TransceiverType string   `json:"transceiverType"`
	TxPower         float64  `json:"txPower"`
	RxPower         float64  `json:"rxPower"`
	Level           Level    `json:"level"`
	IsWeakOptical   bool     `json:"isWeakOptical"`
	IsLOS           bool     `json:"isLos"`
	Issues          []string `json:"issues"`
	Advice          string   `json:"advice"`
}

// Checker 光模块弱光与异常检测器
type Checker struct {
	mu          sync.RWMutex
	rules       []models.OpticalCheckRule
	defaultRule models.OpticalCheckRule
}

// NewChecker 创建检测器实例
func NewChecker(rules ...models.OpticalCheckRule) *Checker {
	c := &Checker{
		rules:       rules,
		defaultRule: models.DefaultOpticalRule(),
	}
	return c
}

// SetRules 更新规则集
func (c *Checker) SetRules(rules []models.OpticalCheckRule) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.rules = rules
	enabled := 0
	for _, r := range rules {
		if r.Enabled {
			enabled++
		}
	}
	logger.Info("Optical", "-", "更新光模块检测规则集完成: total=%d enabled=%d", len(rules), enabled)
}

func isWildcardRuleField(s string) bool {
	s = strings.TrimSpace(s)
	return s == "" || s == "*"
}

// matchTypePattern 匹配光模块型号（支持精确匹配与 prefix* 前缀通配）
func matchTypePattern(pattern, target string) (matched bool, exact bool, prefixLen int) {
	p := strings.ToLower(strings.TrimSpace(pattern))
	t := strings.ToLower(strings.TrimSpace(target))
	if p == "" || p == "*" {
		return false, false, 0
	}
	if strings.HasSuffix(p, "*") {
		prefix := strings.TrimSuffix(p, "*")
		if prefix != "" && strings.HasPrefix(t, prefix) {
			return true, false, len(prefix)
		}
		return false, false, 0
	}
	if p == t {
		return true, true, len(p)
	}
	return false, false, 0
}

// matchRule 查找匹配的规则（支持 prefix* 通配与全局 ("*", "*") 第 4 优先级）
func (c *Checker) matchRule(vendor, transceiverType string) models.OpticalCheckRule {
	c.mu.RLock()
	defer c.mu.RUnlock()

	v := strings.ToLower(strings.TrimSpace(vendor))
	t := strings.ToLower(strings.TrimSpace(transceiverType))

	// 1. 精确 vendor + 精确/前缀通配 type（精确 > 最长前缀）
	var bestVendorPrefix *models.OpticalCheckRule
	bestVendorPrefixLen := -1
	for i := range c.rules {
		r := c.rules[i]
		if !r.Enabled || isWildcardRuleField(r.Vendor) || !strings.EqualFold(strings.TrimSpace(r.Vendor), v) {
			continue
		}
		if matched, exact, pLen := matchTypePattern(r.TransceiverType, t); matched {
			if exact {
				return r
			}
			if pLen > bestVendorPrefixLen {
				bestVendorPrefixLen = pLen
				bestVendorPrefix = &c.rules[i]
			}
		}
	}
	if bestVendorPrefix != nil {
		return *bestVendorPrefix
	}

	// 2. 精确 vendor + 通配 type
	for _, r := range c.rules {
		if !r.Enabled || isWildcardRuleField(r.Vendor) {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(r.Vendor), v) && isWildcardRuleField(r.TransceiverType) {
			return r
		}
	}

	// 3. 通配 vendor + 精确/前缀通配 type（精确 > 最长前缀，如 10GE-*、100GE-*）
	var bestWildcardPrefix *models.OpticalCheckRule
	bestWildcardPrefixLen := -1
	for i := range c.rules {
		r := c.rules[i]
		if !r.Enabled || !isWildcardRuleField(r.Vendor) {
			continue
		}
		if matched, exact, pLen := matchTypePattern(r.TransceiverType, t); matched {
			if exact {
				return r
			}
			if pLen > bestWildcardPrefixLen {
				bestWildcardPrefixLen = pLen
				bestWildcardPrefix = &c.rules[i]
			}
		}
	}
	if bestWildcardPrefix != nil {
		return *bestWildcardPrefix
	}

	// 4. 全局通配 ("*", "*") 规则
	for _, r := range c.rules {
		if !r.Enabled {
			continue
		}
		if isWildcardRuleField(r.Vendor) && isWildcardRuleField(r.TransceiverType) {
			return r
		}
	}

	return c.defaultRule
}

// Check 评估单个端口光模块指标
func (c *Checker) Check(metric TransceiverMetric) CheckResult {
	rule := c.matchRule(metric.Vendor, metric.TransceiverType)
	if logger.IsVerboseEnabled() {
		logger.Verbose("Optical", metric.DeviceIP, "光模块规则匹配: port=%s vendor=%s type=%s rule=%q mode=%s", metric.Port, metric.Vendor, metric.TransceiverType, rule.RuleName, rule.Mode)
	}

	res := CheckResult{
		DeviceIP:        metric.DeviceIP,
		Port:            metric.Port,
		Vendor:          metric.Vendor,
		TransceiverType: metric.TransceiverType,
		TxPower:         metric.TxPower,
		RxPower:         metric.RxPower,
		Level:           LevelNormal,
		IsWeakOptical:   false,
		IsLOS:           false,
		Issues:          make([]string, 0),
		Advice:          "",
	}

	// 1. 绝对断光判定 (LOS: Loss of Signal)
	// 百分比模式规则不配置绝对 MinRxPower（常为零值 0），避免 0 - 15.0 = -15 dBm 将正常/弱光链路误判为 LOS
	isAbsoluteLOS := rule.Mode != models.OpticalModePercent && rule.MinRxPower < 0 && metric.RxPower <= (rule.MinRxPower-15.0)
	if metric.RxPower <= -35.0 || isAbsoluteLOS {
		res.Level = LevelLOS
		res.IsLOS = true
		res.IsWeakOptical = true
		res.Issues = append(res.Issues, fmt.Sprintf("光信号中断 (LOS): 接收光功率 %.2f dBm 极低或链路断开", metric.RxPower))
		res.Advice = "请检查对端发光、本端光模块是否插紧以及光纤跳线是否折断"
		if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
			logger.Debug("Optical", metric.DeviceIP, "光模块检测异常: port=%s level=%s rx=%.2f tx=%.2f temp=%.1f rule=%q", metric.Port, res.Level, metric.RxPower, metric.TxPower, metric.Temperature, rule.RuleName)
		}
		return res
	}

	// 2. 接收光功率判定：百分比模式 (Percent Mode) 或 绝对门限模式 (Absolute Mode)
	if rule.Mode == models.OpticalModePercent && metric.NominalRxPower == 0 {
		logger.Warn("Optical", metric.DeviceIP, "百分比模式规则缺少 NominalRxPower 基准值，已回退至绝对门限判定: port=%s rule=%q", metric.Port, rule.RuleName)
	}
	if rule.Mode == models.OpticalModePercent && metric.NominalRxPower != 0 {
		dev := (metric.NominalRxPower - metric.RxPower) / math.Abs(metric.NominalRxPower) * 100.0
		if dev >= rule.CritPercent {
			res.Level = LevelCritical
			res.IsWeakOptical = true
			res.Issues = append(res.Issues, fmt.Sprintf("光衰严重偏离标称值: 实际 %.2f dBm, 标称 %.2f dBm, 偏离度 %.1f%% >= %.1f%%",
				metric.RxPower, metric.NominalRxPower, dev, rule.CritPercent))
			res.Advice = "光纤链路损耗过大，建议清洗光纤接头或使用 OTDR 排查中继熔接点"
		} else if dev >= rule.WarningPercent {
			if res.Level == LevelNormal {
				res.Level = LevelWarning
			}
			res.IsWeakOptical = true
			res.Issues = append(res.Issues, fmt.Sprintf("光衰轻微偏离标称值: 实际 %.2f dBm, 标称 %.2f dBm, 偏离度 %.1f%% >= %.1f%%",
				metric.RxPower, metric.NominalRxPower, dev, rule.WarningPercent))
			res.Advice = "光衰接近临界值，建议列入重点观察清单并在割接窗口清洗法兰盘"
		}
	} else {
		// 3.1 绝对门限模式接收光功率 (RxPower)
		if metric.RxPower < rule.MinRxPower {
			res.IsWeakOptical = true
			if metric.RxPower < rule.MinRxPower-3.0 {
				res.Level = LevelCritical
				res.Issues = append(res.Issues, fmt.Sprintf("严重弱光告警: 接收光功率 %.2f dBm 低于绝对安全下限 %.2f dBm (裕度已穿透)",
					metric.RxPower, rule.MinRxPower))
				res.Advice = "光功率触底严重，极易发生 CRC 错包与链路震荡，请立即检查光纤衰耗"
			} else {
				if res.Level == LevelNormal {
					res.Level = LevelWarning
				}
				res.Issues = append(res.Issues, fmt.Sprintf("轻度弱光预警: 接收光功率 %.2f dBm 低于设计下限 %.2f dBm",
					metric.RxPower, rule.MinRxPower))
				res.Advice = "建议检查光纤法兰盘并用光纤端面显微镜检测端面清洁度"
			}
		} else if metric.RxPower > rule.MaxRxPower {
			if res.Level == LevelNormal {
				res.Level = LevelWarning
			}
			res.Issues = append(res.Issues, fmt.Sprintf("接收过载风险: 接收光功率 %.2f dBm 高于安全上限 %.2f dBm",
				metric.RxPower, rule.MaxRxPower))
			res.Advice = "接收光过强可能导致探测器光电饱和烧毁，短距链路建议加装光衰减器 (Attenuator)"
		}
	}

	// 3.2 发射光功率 (TxPower) —— 仅当规则配置了 Tx 门限时检测，两种模式均生效
	if metric.TxPower != 0 && (rule.MinTxPower != 0 || rule.MaxTxPower != 0) {
		if metric.TxPower < rule.MinTxPower {
			if res.Level == LevelNormal {
				res.Level = LevelWarning
			}
			res.Issues = append(res.Issues, fmt.Sprintf("发光功率偏低: 发射光功率 %.2f dBm 低于下限 %.2f dBm",
				metric.TxPower, rule.MinTxPower))
			if res.Advice == "" {
				res.Advice = "本端光模块发射激光器可能发生老化，建议观察并适时更换模块"
			}
		} else if metric.TxPower > rule.MaxTxPower {
			if res.Level == LevelNormal {
				res.Level = LevelWarning
			}
			res.Issues = append(res.Issues, fmt.Sprintf("发光功率异常过高: 发射光功率 %.2f dBm 高于上限 %.2f dBm",
				metric.TxPower, rule.MaxTxPower))
		}
	}

	// 3.3 工作温度判定
	if metric.Temperature > 75.0 {
		if res.Level == LevelNormal {
			res.Level = LevelWarning
		}
		res.Issues = append(res.Issues, fmt.Sprintf("光模块温度过高: 当前 %.1f°C 超过安全阈值 75.0°C", metric.Temperature))
		if res.Advice == "" {
			res.Advice = "请检查机箱整体散热与风道"
		}
	}

	if res.Level != LevelNormal && (logger.IsDebugEnabled() || logger.IsVerboseEnabled()) {
		logger.Debug("Optical", metric.DeviceIP, "光模块检测异常: port=%s level=%s weak=%t rx=%.2f tx=%.2f temp=%.1f issues=%d", metric.Port, res.Level, res.IsWeakOptical, metric.RxPower, metric.TxPower, metric.Temperature, len(res.Issues))
	}

	return res
}

// CheckBatch 批量评估光模块指标
func (c *Checker) CheckBatch(metrics []TransceiverMetric) []CheckResult {
	start := time.Now()
	results := make([]CheckResult, len(metrics))
	normal, warn, crit, los, weak := 0, 0, 0, 0, 0
	for i, m := range metrics {
		r := c.Check(m)
		results[i] = r
		switch r.Level {
		case LevelNormal:
			normal++
		case LevelWarning:
			warn++
		case LevelCritical:
			crit++
		case LevelLOS:
			los++
		}
		if r.IsWeakOptical {
			weak++
		}
	}
	if los > 0 || crit > 0 {
		logger.Warn("Optical", "-", "批量光模块检测完成(存在严重/断光): total=%d normal=%d warn=%d crit=%d los=%d weak=%d elapsed=%s", len(metrics), normal, warn, crit, los, weak, time.Since(start))
	} else {
		logger.Info("Optical", "-", "批量光模块检测完成: total=%d normal=%d warn=%d crit=%d los=%d weak=%d elapsed=%s", len(metrics), normal, warn, crit, los, weak, time.Since(start))
	}
	return results
}

// BatchCheck 别名兼容
func (c *Checker) BatchCheck(metrics []TransceiverMetric) []CheckResult {
	return c.CheckBatch(metrics)
}
