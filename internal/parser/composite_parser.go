package parser

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
)

// ModeProvider 提供当前引擎模式获取函数
type ModeProvider func() EngineMode

// MetricsRecorder 提供解析运行指标记录函数
type MetricsRecorder func(success bool, fallback bool, durationMs int64)

// CompositeParser 厂商级只读解析器快照
// 内部保存已编译模板
// Parse 时根据 EngineMode 和模板声明智能路由分发，并记录指标
type CompositeParser struct {
	vendor          string
	templates       map[string]*CompiledTemplate
	regex           *RegexParser
	aggregate       *AggregateEngine
	tree            *TreeEngine
	xmlconfig       *XmlConfigEngine
	modeProvider    ModeProvider
	metricsRecorder MetricsRecorder
}

// 确保 CompositeParser 实现 CliParser 接口
var _ CliParser = (*CompositeParser)(nil)

// NewCompositeParser 创建组合解析器
func NewCompositeParser(vendor string, templates map[string]*CompiledTemplate) *CompositeParser {
	return &CompositeParser{
		vendor:    vendor,
		templates: templates,
		regex:     NewRegexParser(),
		aggregate: NewAggregateEngine(),
		tree:      NewTreeEngine(),
		xmlconfig: GetDefaultXmlConfigEngine(),
	}
}

// SetModeProvider 设置灰度引擎模式提供者
func (p *CompositeParser) SetModeProvider(mp ModeProvider) {
	p.modeProvider = mp
}

// SetMetricsRecorder 设置指标记录器
func (p *CompositeParser) SetMetricsRecorder(mr MetricsRecorder) {
	p.metricsRecorder = mr
}

// Parse 实现 CliParser 接口，等价于丢弃元信息的 ParseDetail
func (p *CompositeParser) Parse(commandKey string, rawText string) ([]map[string]string, error) {
	rows, _, err := p.ParseDetail(commandKey, rawText)
	return rows, err
}

// ValidateCommandKey 校验模板与命令键安全性，防止路径穿越风险 (P2-1)
func ValidateCommandKey(key string) error {
	trimmed := strings.TrimSpace(key)
	if trimmed == "" {
		return errors.New("commandKey 不能为空")
	}
	if strings.Contains(trimmed, "..") || strings.Contains(trimmed, "/") || strings.Contains(trimmed, "\\") {
		return fmt.Errorf("非法 commandKey: %q 包含路径穿越字符", key)
	}
	return nil
}

// ParseDetail 在 Parse 基础上返回解析元信息（引擎、是否降级、耗时）。
// 供 taskexec 在持有 RunID 的调用点按运行维度打点（方案 §10.2），
// 避免在 ParserManager 全局单例上取区间差值导致多任务指标串扰。
func (p *CompositeParser) ParseDetail(commandKey, rawText string) ([]map[string]string, ParseOutcome, error) {
	if err := ValidateCommandKey(commandKey); err != nil {
		logger.Warn("CompositeParser", "-", "commandKey 校验拒绝: vendor=%s commandKey=%q err=%v", p.vendor, commandKey, err)
		return nil, ParseOutcome{}, err
	}

	start := time.Now()
	var (
		results    []map[string]string
		err        error
		isFallback bool
		usedEngine string
		mode       = EngineModeAuto
	)
	defer func() {
		durationMs := time.Since(start).Milliseconds()
		if p.metricsRecorder != nil {
			p.metricsRecorder(err == nil, isFallback, durationMs)
		}
		if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
			logger.Debug("CompositeParser", "-", "解析完成: vendor=%s commandKey=%s mode=%s engine=%s fallback=%v rows=%d rawLen=%d elapsedMs=%d err=%v",
				p.vendor, commandKey, mode, usedEngine, isFallback, len(results), len(rawText), durationMs, err)
		}
	}()

	if p.modeProvider != nil {
		if m := p.modeProvider(); m != "" {
			mode = m
		}
	}

	// A3-β 路由优先级（方案要求）：XmlConfig → 用户模板 → Aggregate → Tree → Regex。
	// 仅在 EngineModeAuto 模式下启用 XmlConfig 优先路由，确保 legacy_only / tree_only 应急开关生效。
	if mode == EngineModeAuto && p.xmlconfig != nil {
		if _, found := p.xmlconfig.ResolveConfig(p.vendor, commandKey); found {
			xmlResults, xmlErr := p.xmlconfig.ParseWithVendor(p.vendor, commandKey, rawText)
			if xmlErr == nil && len(xmlResults) > 0 {
				results = xmlResults
				usedEngine = string(EngineXmlConfig)
				return results, ParseOutcome{
					Engine:     usedEngine,
					Fallback:   false,
					DurationMs: time.Since(start).Milliseconds(),
				}, nil
			}
			isFallback = true
			if xmlErr != nil {
				logger.Warn("CompositeParser", "-", "XmlConfig 解析报错，回退模板引擎: vendor=%s commandKey=%s err=%v", p.vendor, commandKey, xmlErr)
			} else {
				logger.Debug("CompositeParser", "-", "XmlConfig 命中但未产出，回退模板引擎: vendor=%s commandKey=%s", p.vendor, commandKey)
			}
		}
	}

	tpl, ok := p.templates[commandKey]
	if !ok {
		err = fmt.Errorf("未找到模板: vendor=%s commandKey=%s: %w", p.vendor, commandKey, ErrTemplateNotFound)
		logger.Debug("CompositeParser", "-", "未找到解析模板: vendor=%s commandKey=%s mode=%s", p.vendor, commandKey, mode)
		return nil, ParseOutcome{}, err
	}
	usedEngine = string(tpl.Engine)
	buildOutcome := func() ParseOutcome {
		return ParseOutcome{
			Engine:     string(tpl.Engine),
			Fallback:   isFallback,
			DurationMs: time.Since(start).Milliseconds(),
		}
	}

	switch mode {
	case EngineModeLegacyOnly:
		// 方案 §10.3 应急回退模式：完全拒绝 tree 引擎，强制走 legacy (regex/aggregate)
		if tpl.Engine == EngineTree {
			if tpl.CompiledPattern != nil {
				isFallback = true
				logger.Debug("CompositeParser", "-", "legacy_only 模式强制从 tree 降级到 regex: vendor=%s commandKey=%s", p.vendor, commandKey)
				results, err = p.regex.ParseWithTemplate(tpl, rawText)
			} else if len(tpl.CompiledCaptureRules) > 0 {
				isFallback = true
				logger.Debug("CompositeParser", "-", "legacy_only 模式强制从 tree 降级到 aggregate: vendor=%s commandKey=%s", p.vendor, commandKey)
				results, err = p.aggregate.ParseWithTemplate(tpl, rawText)
			} else {
				err = fmt.Errorf("EngineMode 为 legacy_only，但模板 %s 仅提供 tree 引擎且无 legacy 降级规则: %w", commandKey, ErrUnsupportedEngine)
				logger.Warn("CompositeParser", "-", "legacy_only 模式拒绝执行无降级规则的 tree 模板: vendor=%s commandKey=%s", p.vendor, commandKey)
				return nil, buildOutcome(), err
			}
		} else if tpl.Engine == EngineRegex {
			results, err = p.regex.ParseWithTemplate(tpl, rawText)
		} else if tpl.Engine == EngineAggregate {
			results, err = p.aggregate.ParseWithTemplate(tpl, rawText)
		} else {
			err = fmt.Errorf("不支持的模板引擎: %s: %w", tpl.Engine, ErrUnsupportedEngine)
			logger.Warn("CompositeParser", "-", "legacy_only 模式遇到不支持的引擎: vendor=%s commandKey=%s engine=%s", p.vendor, commandKey, tpl.Engine)
			return nil, buildOutcome(), err
		}

	case EngineModeTreeOnly:
		// 强制只使用 tree 引擎
		if tpl.Engine == EngineTree {
			results, err = p.tree.ParseWithTemplate(tpl, rawText)
		} else {
			err = fmt.Errorf("EngineMode 为 tree_only，但模板 %s 的声明引擎为 %s: %w", commandKey, tpl.Engine, ErrUnsupportedEngine)
			logger.Warn("CompositeParser", "-", "tree_only 模式拒绝执行非 tree 模板: vendor=%s commandKey=%s engine=%s", p.vendor, commandKey, tpl.Engine)
			return nil, buildOutcome(), err
		}

	default: // EngineModeAuto 默认自适应模式
		switch tpl.Engine {
		case EngineRegex:
			results, err = p.regex.ParseWithTemplate(tpl, rawText)
		case EngineAggregate:
			results, err = p.aggregate.ParseWithTemplate(tpl, rawText)
		case EngineTree:
			results, err = p.tree.ParseWithTemplate(tpl, rawText)
			// 若 tree 引擎解析失败或无数据产出，且模板配置了 legacy 备选方案，执行应急 fallback
			if (err != nil || len(results) == 0) && (tpl.CompiledPattern != nil || len(tpl.CompiledCaptureRules) > 0) {
				if tpl.CompiledPattern != nil {
					logger.Warn("CompositeParser", "-", "Tree 引擎未产出有效结果，尝试回退 regex: vendor=%s commandKey=%s treeErr=%v treeRows=%d", p.vendor, commandKey, err, len(results))
					fallbackRes, fallbackErr := p.regex.ParseWithTemplate(tpl, rawText)
					if fallbackErr != nil {
						logger.Warn("CompositeParser", "-", "Tree->regex 回退解析失败: vendor=%s commandKey=%s err=%v", p.vendor, commandKey, fallbackErr)
					} else if len(fallbackRes) > 0 {
						isFallback = true
						results = fallbackRes
						err = nil
					}
				} else if len(tpl.CompiledCaptureRules) > 0 {
					logger.Warn("CompositeParser", "-", "Tree 引擎未产出有效结果，尝试回退 aggregate: vendor=%s commandKey=%s treeErr=%v treeRows=%d", p.vendor, commandKey, err, len(results))
					fallbackRes, fallbackErr := p.aggregate.ParseWithTemplate(tpl, rawText)
					if fallbackErr != nil {
						logger.Warn("CompositeParser", "-", "Tree->aggregate 回退解析失败: vendor=%s commandKey=%s err=%v", p.vendor, commandKey, fallbackErr)
					} else if len(fallbackRes) > 0 {
						isFallback = true
						results = fallbackRes
						err = nil
					}
				}
			}
		case EngineXmlConfig:
			results, err = p.xmlconfig.ParseWithVendor(p.vendor, commandKey, rawText)
		default:
			err = fmt.Errorf("不支持的模板引擎: %s: %w", tpl.Engine, ErrUnsupportedEngine)
			logger.Warn("CompositeParser", "-", "遇到不支持的模板引擎: vendor=%s commandKey=%s engine=%s", p.vendor, commandKey, tpl.Engine)
			return nil, buildOutcome(), err
		}
	}

	return results, buildOutcome(), err
}

// GetTemplate 获取指定命令的已编译模板
func (p *CompositeParser) GetTemplate(commandKey string) (*CompiledTemplate, bool) {
	tpl, ok := p.templates[commandKey]
	return tpl, ok
}

// ListCommandKeys 列出所有支持的命令键
func (p *CompositeParser) ListCommandKeys() []string {
	keys := make([]string, 0, len(p.templates))
	for k := range p.templates {
		keys = append(keys, k)
	}
	return keys
}

// Vendor 返回厂商名称
func (p *CompositeParser) Vendor() string {
	return p.vendor
}
