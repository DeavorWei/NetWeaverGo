package parser

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/device"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
)

//go:embed templates/builtin/*.json
var builtinTemplateFS embed.FS

// StoredTemplate 用户自定义存储模板数据传输对象
type StoredTemplate struct {
	Vendor       string
	CommandKey   string
	Engine       string
	Pattern      string
	Multiline    bool
	Aggregation  string
	ParseRules   string
	AppliesTo    string
	FieldMapping string
	Enabled      bool
}

// UserTemplateSource 用户自定义模板持久化数据源接口（打通断头路 #2）
type UserTemplateSource interface {
	ListEnabled(vendor string) ([]StoredTemplate, error)
}

// scopedCompiledTemplate 绑定适用范围的编译模板
type scopedCompiledTemplate struct {
	commandKey string
	compiled   *CompiledTemplate
	appliesTo  models.TemplateAppliesTo
}

// ParserManager 模板管理器
// 负责模板装载、覆盖、重载、快照发布与特定设备选配
type ParserManager struct {
	mu              sync.RWMutex
	snapshots       map[string]*CompositeParser
	scopedTemplates map[string][]scopedCompiledTemplate
	userSource      UserTemplateSource
	engineMode      EngineMode
	metrics         ParserMetrics
}

// 确保 ParserManager 实现 ParserProvider 和 ParserReloader 接口
var _ ParserProvider = (*ParserManager)(nil)
var _ ParserReloader = (*ParserManager)(nil)

// NewParserManager 创建模板管理器
func NewParserManager() *ParserManager {
	return &ParserManager{
		snapshots:       make(map[string]*CompositeParser),
		scopedTemplates: make(map[string][]scopedCompiledTemplate),
		engineMode:      EngineModeAuto,
	}
}

// SetUserTemplateSource 设置用户模板数据源（打通断头路 #2）
func (m *ParserManager) SetUserTemplateSource(src UserTemplateSource) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.userSource = src
}

// SetEngineMode 设置灰度引擎模式（方案 §10.3）
func (m *ParserManager) SetEngineMode(mode EngineMode) {
	m.mu.Lock()
	oldMode := m.engineMode
	m.engineMode = mode
	m.mu.Unlock()
	if oldMode != mode {
		logger.Info("ParserManager", "-", "解析引擎模式变更: %s -> %s", oldMode, mode)
	}
}

// GetEngineMode 获取当前灰度引擎模式
func (m *ParserManager) GetEngineMode() EngineMode {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.engineMode == "" {
		return EngineModeAuto
	}
	return m.engineMode
}

// GetMetrics 获取解析运行指标（方案 §10.2）
func (m *ParserManager) GetMetrics() ParserMetrics {
	return ParserMetrics{
		TotalParsed:     atomic.LoadUint64(&m.metrics.TotalParsed),
		SuccessCount:    atomic.LoadUint64(&m.metrics.SuccessCount),
		FailureCount:    atomic.LoadUint64(&m.metrics.FailureCount),
		FallbackCount:   atomic.LoadUint64(&m.metrics.FallbackCount),
		TotalDurationMs: atomic.LoadInt64(&m.metrics.TotalDurationMs),
	}
}

// RecordParse 累加解析运行指标（并发原子安全）
func (m *ParserManager) RecordParse(success bool, fallback bool, durationMs int64) {
	atomic.AddUint64(&m.metrics.TotalParsed, 1)
	if success {
		atomic.AddUint64(&m.metrics.SuccessCount, 1)
	} else {
		atomic.AddUint64(&m.metrics.FailureCount, 1)
	}
	if fallback {
		atomic.AddUint64(&m.metrics.FallbackCount, 1)
	}
	atomic.AddInt64(&m.metrics.TotalDurationMs, durationMs)
}

// ResetMetrics 重置解析运行指标
func (m *ParserManager) ResetMetrics() {
	atomic.StoreUint64(&m.metrics.TotalParsed, 0)
	atomic.StoreUint64(&m.metrics.SuccessCount, 0)
	atomic.StoreUint64(&m.metrics.FailureCount, 0)
	atomic.StoreUint64(&m.metrics.FallbackCount, 0)
	atomic.StoreInt64(&m.metrics.TotalDurationMs, 0)
}

// Bootstrap 启动引导，加载所有厂商及默认内置模板
func (m *ParserManager) Bootstrap() error {
	start := time.Now()
	vendors := []string{"huawei", "h3c", "cisco", "default"}
	for _, vendor := range vendors {
		if err := m.ReloadVendor(vendor); err != nil {
			logger.Error("ParserManager", "-", "Bootstrap 加载厂商模板失败: vendor=%s err=%v", vendor, err)
			return fmt.Errorf("加载厂商 %s 模板失败: %w", vendor, err)
		}
	}
	logger.Info("ParserManager", "-", "Bootstrap 完成: vendors=%d elapsedMs=%d", len(vendors), time.Since(start).Milliseconds())
	return nil
}

// GetParser 获取指定厂商的解析器（实现 ParserProvider 接口）
// 若指定厂商未注册或无可用快照，回退 default 通用保守解析器，杜绝 ErrVendorNotLoaded 崩溃
func (m *ParserManager) GetParser(vendor string) (CliParser, error) {
	v := strings.ToLower(strings.TrimSpace(vendor))
	m.mu.RLock()
	parser := m.snapshots[v]
	usedFallback := false
	if parser == nil {
		parser = m.snapshots["default"]
		usedFallback = true
	}
	m.mu.RUnlock()

	if parser == nil {
		logger.Error("ParserManager", "-", "未加载厂商解析器且 default 快照不可用: vendor=%s", vendor)
		return nil, fmt.Errorf("未加载厂商解析器: %s: %w", vendor, ErrVendorNotLoaded)
	}
	if usedFallback {
		logger.Warn("ParserManager", "-", "厂商解析器未命中，回退至 default 解析器: vendor=%s", vendor)
	}
	return parser, nil
}

// GetParserForDevice 获取针对特定设备形态（Model、Version）选配的复合解析器
func (m *ParserManager) GetParserForDevice(vendor, model, version string) (CliParser, error) {
	baseParser, err := m.GetParser(vendor)
	if err != nil {
		return nil, err
	}

	v := strings.ToLower(strings.TrimSpace(vendor))
	m.mu.RLock()
	scoped := m.scopedTemplates[v]
	m.mu.RUnlock()

	if len(scoped) == 0 || (model == "" && version == "") {
		return baseParser, nil
	}

	// 检索是否有适用的针对款型或版本的覆盖模板（A3-β/P1-7: 多维度更具体优先与确定性破局仲裁）
	var matchedOverrides map[string]*CompiledTemplate
	matchedSpecificity := make(map[string]int)
	matchedTieBreaker := make(map[string]string)

	for _, st := range scoped {
		if matchesAppliesTo(&st.appliesTo, model, version) {
			spec := calculateTemplateSpecificity(&st.appliesTo, model, version)
			// 确定性破局标识
			tieKey := st.commandKey + ":" + st.compiled.Vendor + ":" + string(st.compiled.Engine)
			if len(st.appliesTo.Models) > 0 {
				tieKey += ":" + st.appliesTo.Models[0]
			}

			if matchedOverrides == nil {
				matchedOverrides = make(map[string]*CompiledTemplate)
			}
			currSpec := matchedSpecificity[st.commandKey]
			if spec > currSpec || (spec == currSpec && tieKey > matchedTieBreaker[st.commandKey]) {
				matchedOverrides[st.commandKey] = st.compiled
				matchedSpecificity[st.commandKey] = spec
				matchedTieBreaker[st.commandKey] = tieKey
			}
		}
	}

	if len(matchedOverrides) == 0 {
		return baseParser, nil
	}

	composite, ok := baseParser.(*CompositeParser)
	if !ok {
		logger.Warn("ParserManager", "-", "设备级覆盖跳过：基础解析器非 *CompositeParser: vendor=%s model=%s version=%s overrides=%d", vendor, model, version, len(matchedOverrides))
		return baseParser, nil
	}

	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		keys := make([]string, 0, len(matchedOverrides))
		for k := range matchedOverrides {
			keys = append(keys, k)
		}
		logger.Debug("ParserManager", "-", "命中设备级模板覆盖: vendor=%s model=%s version=%s overrides=%d keys=%v", v, model, version, len(matchedOverrides), keys)
	}

	// 合并生成设备专用快照（只读安全）
	newTemplates := make(map[string]*CompiledTemplate, len(composite.templates)+len(matchedOverrides))
	for k, t := range composite.templates {
		newTemplates[k] = t
	}
	for k, t := range matchedOverrides {
		newTemplates[k] = t
	}

	deviceParser := NewCompositeParser(v, newTemplates)
	deviceParser.SetModeProvider(m.GetEngineMode)
	deviceParser.SetMetricsRecorder(m.RecordParse)
	return deviceParser, nil
}

// calculateTemplateSpecificity 计算模板针对特定款型与版本的多维特异度评分 (A3-β / P1-7)
// 款型与版本各维度取最高命中分值（不累加），避免多条粗通配叠加超过精准型号匹配。
func calculateTemplateSpecificity(applies *models.TemplateAppliesTo, model, version string) int {
	if applies == nil {
		return 0
	}

	// 1. 款型匹配度细化（取最大特异度）
	maxModelScore := 0
	for _, m := range applies.Models {
		m = strings.TrimSpace(m)
		cur := 0
		if m == "" || m == "*" {
			cur = 1
		} else if strings.EqualFold(m, model) {
			cur = 100 // 完全精准型号匹配
		} else if strings.EqualFold(m, device.ConvertSeries(model)) {
			cur = 50 // 系列归一化型号匹配
		} else if strings.HasSuffix(m, "*") && strings.HasPrefix(strings.ToLower(model), strings.ToLower(strings.TrimSuffix(m, "*"))) {
			cur = 10 + len(m) // 前缀通配，前缀越长权重越高
		}
		if cur > maxModelScore {
			maxModelScore = cur
		}
	}

	// 2. 版本匹配度细化（取最大特异度）
	maxVersionScore := 0
	for _, v := range applies.Versions {
		v = strings.TrimSpace(v)
		cur := 0
		if v == "" || v == "*" {
			cur = 1
		} else if strings.EqualFold(v, version) {
			cur = 50 // 完全精准版本匹配
		} else if strings.HasSuffix(v, "*") && strings.HasPrefix(strings.ToLower(version), strings.ToLower(strings.TrimSuffix(v, "*"))) {
			cur = 5 + len(v) // 版本前缀匹配
		}
		if cur > maxVersionScore {
			maxVersionScore = cur
		}
	}

	return maxModelScore + maxVersionScore
}

// matchesAppliesTo 检查 model 和 version 是否符合 AppliesTo 约束
func matchesAppliesTo(applies *models.TemplateAppliesTo, model, version string) bool {
	if applies == nil {
		return true
	}

	// 1. 款型匹配检查（支持通配符或归一化系列）
	if len(applies.Models) > 0 {
		matchedModel := false
		for _, pattern := range applies.Models {
			pattern = strings.TrimSpace(pattern)
			if pattern == "" || pattern == "*" {
				matchedModel = true
				break
			}
			if strings.HasSuffix(pattern, "*") {
				prefix := strings.TrimSuffix(pattern, "*")
				if strings.HasPrefix(strings.ToLower(model), strings.ToLower(prefix)) {
					matchedModel = true
					break
				}
			} else if strings.EqualFold(pattern, model) || strings.EqualFold(pattern, device.ConvertSeries(model)) {
				matchedModel = true
				break
			}
		}
		if !matchedModel {
			return false
		}
	}

	// 2. 版本匹配检查（支持前缀匹配）
	if len(applies.Versions) > 0 {
		matchedVersion := false
		for _, pattern := range applies.Versions {
			pattern = strings.TrimSpace(pattern)
			if pattern == "" || pattern == "*" {
				matchedVersion = true
				break
			}
			if strings.HasSuffix(pattern, "*") {
				prefix := strings.TrimSuffix(pattern, "*")
				if strings.HasPrefix(strings.ToLower(version), strings.ToLower(prefix)) {
					matchedVersion = true
					break
				}
			} else if strings.EqualFold(pattern, version) {
				matchedVersion = true
				break
			}
		}
		if !matchedVersion {
			return false
		}
	}

	return true
}

// ReloadVendor 重载指定厂商的解析器快照（实现 ParserReloader 接口）
// 执行流程：加载内置模板 -> 合并数据库用户模板（同 commandKey 覆盖） -> 编译 -> 原子发布快照
func (m *ParserManager) ReloadVendor(vendor string) error {
	start := time.Now()
	vendor = strings.ToLower(strings.TrimSpace(vendor))

	// 1. 加载内置模板
	builtinTemplates, err := m.loadBuiltinTemplates(vendor)
	if err != nil {
		return fmt.Errorf("加载内置模板失败: %w", err)
	}

	mergedTemplates := make(map[string]RegexTemplate, len(builtinTemplates.Templates))
	for k, v := range builtinTemplates.Templates {
		mergedTemplates[k] = v
	}

	// 2. 合并用户持久化模板（断头路 #2 修复，支持 AppliesTo 细分选配）
	var newScoped []scopedCompiledTemplate
	userApplied := 0
	userSkipped := 0
	m.mu.RLock()
	src := m.userSource
	m.mu.RUnlock()

	if src != nil {
		userList, err := src.ListEnabled(vendor)
		if err != nil {
			logger.Warn("ParserManager", "-", "加载厂商 %s 用户模板失败，降级跳过: %v", vendor, err)
		} else {
			for _, ut := range userList {
				if !ut.Enabled {
					continue
				}
				t := RegexTemplate{
					Vendor:      ut.Vendor,
					CommandKey:  ut.CommandKey,
					Engine:      TemplateEngine(ut.Engine),
					Pattern:     ut.Pattern,
					Multiline:   ut.Multiline,
					Description: "User Template",
				}

				if ut.FieldMapping != "" {
					var fm map[string]string
					if err := json.Unmarshal([]byte(ut.FieldMapping), &fm); err != nil {
						logger.Warn("ParserManager", "-", "用户模板 FieldMapping JSON 解析失败(已忽略该字段): vendor=%s commandKey=%s err=%v", vendor, ut.CommandKey, err)
					} else {
						t.FieldMapping = fm
					}
				}

				if ut.Aggregation != "" && t.Engine == EngineAggregate {
					var agg AggregationConfig
					if err := json.Unmarshal([]byte(ut.Aggregation), &agg); err != nil {
						logger.Warn("ParserManager", "-", "用户模板 Aggregation JSON 解析失败(已忽略该字段): vendor=%s commandKey=%s err=%v", vendor, ut.CommandKey, err)
					} else {
						t.Aggregation = &agg
					}
				}

				if ut.ParseRules != "" && t.Engine == EngineTree {
					var treeConfig TreeTemplate
					if err := json.Unmarshal([]byte(ut.ParseRules), &treeConfig); err != nil {
						logger.Warn("ParserManager", "-", "用户模板 ParseRules JSON 解析失败(已忽略该字段): vendor=%s commandKey=%s err=%v", vendor, ut.CommandKey, err)
					} else {
						t.TreeConfig = &treeConfig
					}
				}

				// 检查是否限定适用范围 (AppliesTo)
				var applies models.TemplateAppliesTo
				hasAppliesTo := false
				if ut.AppliesTo != "" {
					if err := json.Unmarshal([]byte(ut.AppliesTo), &applies); err != nil {
						logger.Warn("ParserManager", "-", "用户模板 AppliesTo JSON 解析失败，跳过该模板防止全局泄露: vendor=%s commandKey=%s err=%v", vendor, ut.CommandKey, err)
						userSkipped++
						continue
					}
					if len(applies.Models) > 0 || len(applies.Versions) > 0 {
						hasAppliesTo = true
					}
				}

				if hasAppliesTo {
					compiled, err := m.compileTemplate(&t)
					if err != nil {
						logger.Warn("ParserManager", "-", "用户作用域模板编译失败(已跳过): vendor=%s commandKey=%s engine=%s err=%v", vendor, ut.CommandKey, t.Engine, err)
						userSkipped++
						continue
					}
					newScoped = append(newScoped, scopedCompiledTemplate{
						commandKey: ut.CommandKey,
						compiled:   compiled,
						appliesTo:  applies,
					})
					userApplied++
				} else {
					mergedTemplates[ut.CommandKey] = t
					userApplied++
				}
			}
		}
	}

	// 3. 编译所有模板
	compiledTemplates := make(map[string]*CompiledTemplate, len(mergedTemplates))
	for commandKey, tpl := range mergedTemplates {
		compiled, err := m.compileTemplate(&tpl)
		if err != nil {
			logger.Error("ParserManager", "-", "编译模板失败: vendor=%s commandKey=%s engine=%s err=%v", vendor, commandKey, tpl.Engine, err)
			return fmt.Errorf("编译模板 %s 失败: %w", commandKey, err)
		}
		compiledTemplates[commandKey] = compiled
	}

	// 4. 创建新的组合解析器并注入模式与指标记录器
	newParser := NewCompositeParser(vendor, compiledTemplates)
	newParser.SetModeProvider(m.GetEngineMode)
	newParser.SetMetricsRecorder(m.RecordParse)

	// 5. 原子替换快照
	m.mu.Lock()
	m.snapshots[vendor] = newParser
	m.scopedTemplates[vendor] = newScoped
	m.mu.Unlock()

	logger.Info("ParserManager", "-", "重载厂商模板完成: vendor=%s builtin=%d compiled=%d scoped=%d userApplied=%d userSkipped=%d elapsedMs=%d",
		vendor, len(builtinTemplates.Templates), len(compiledTemplates), len(newScoped), userApplied, userSkipped, time.Since(start).Milliseconds())

	return nil
}

// loadBuiltinTemplates 从嵌入的文件系统加载内置模板
func (m *ParserManager) loadBuiltinTemplates(vendor string) (*VendorTemplates, error) {
	path := fmt.Sprintf("templates/builtin/%s.json", vendor)
	data, err := builtinTemplateFS.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			logger.Debug("ParserManager", "-", "未找到内置模板文件(按空模板集处理): vendor=%s path=%s", vendor, path)
		} else {
			logger.Warn("ParserManager", "-", "读取内置模板文件失败(按空模板集处理): vendor=%s path=%s err=%v", vendor, path, err)
		}
		// 未知厂商/第三方厂商无内置文件时，优雅返回空模板集合，支持纯用户模板
		return &VendorTemplates{
			Vendor:    vendor,
			Templates: make(map[string]RegexTemplate),
		}, nil
	}

	var vendorTemplates VendorTemplates
	if err := json.Unmarshal(data, &vendorTemplates); err != nil {
		logger.Error("ParserManager", "-", "解析内置模板 JSON 失败: vendor=%s path=%s err=%v", vendor, path, err)
		return nil, fmt.Errorf("解析内置模板 JSON %s 失败: %w", path, err)
	}

	// 设置 vendor 字段（如果 JSON 中未指定）
	if vendorTemplates.Vendor == "" {
		vendorTemplates.Vendor = vendor
	}

	return &vendorTemplates, nil
}

// compileTemplate 编译模板
func (m *ParserManager) compileTemplate(tpl *RegexTemplate) (*CompiledTemplate, error) {
	compiled := &CompiledTemplate{
		RegexTemplate: *tpl,
	}

	// 根据引擎类型编译不同的模式
	switch tpl.Engine {
	case EngineRegex:
		// 编译主正则模式
		if tpl.Pattern != "" {
			pattern := tpl.Pattern
			if tpl.Multiline && !strings.HasPrefix(pattern, "(?m)") {
				pattern = "(?m)" + pattern
			}
			re, err := regexp.Compile(pattern)
			if err != nil {
				return nil, fmt.Errorf("编译正则模式失败: %w", err)
			}
			compiled.CompiledPattern = re
		}

	case EngineAggregate:
		// 编译记录起始模式
		if tpl.Aggregation != nil && len(tpl.Aggregation.RecordStart) > 0 {
			compiled.CompiledRecordStart = make([]*regexp.Regexp, 0, len(tpl.Aggregation.RecordStart))
			for _, pattern := range tpl.Aggregation.RecordStart {
				re, err := regexp.Compile(pattern)
				if err != nil {
					return nil, fmt.Errorf("编译记录起始模式失败: %w", err)
				}
				compiled.CompiledRecordStart = append(compiled.CompiledRecordStart, re)
			}
		}

		// 编译捕获规则
		if tpl.Aggregation != nil && len(tpl.Aggregation.CaptureRules) > 0 {
			compiled.CompiledCaptureRules = make([]CompiledCaptureRule, 0, len(tpl.Aggregation.CaptureRules))
			for _, rule := range tpl.Aggregation.CaptureRules {
				re, err := regexp.Compile(rule.Pattern)
				if err != nil {
					return nil, fmt.Errorf("编译捕获规则模式失败: %w", err)
				}
				compiled.CompiledCaptureRules = append(compiled.CompiledCaptureRules, CompiledCaptureRule{
					Pattern:         re,
					Mode:            rule.Mode,
					OriginalPattern: rule.Pattern,
				})
			}
		}

	case EngineTree:
		// 编译规则树
		if tpl.TreeConfig != nil && len(tpl.TreeConfig.Rules) > 0 {
			compiledRules, rootRules, err := CompileTreeRules(tpl.TreeConfig.Rules)
			if err != nil {
				return nil, fmt.Errorf("编译规则树失败: %w", err)
			}
			compiled.CompiledTreeRules = compiledRules
			compiled.TreeRootRules = rootRules
		}
		// 若同时提供了主正则 Pattern，编译之以备应急 fallback 使用
		if tpl.Pattern != "" {
			pattern := tpl.Pattern
			if tpl.Multiline && !strings.HasPrefix(pattern, "(?m)") {
				pattern = "(?m)" + pattern
			}
			re, err := regexp.Compile(pattern)
			if err != nil {
				logger.Warn("ParserManager", "-", "Tree 模板备选正则编译失败(已忽略 fallback): vendor=%s commandKey=%s err=%v", tpl.Vendor, tpl.CommandKey, err)
			} else {
				compiled.CompiledPattern = re
			}
		}

	default:
		return nil, fmt.Errorf("不支持的模板引擎: %s: %w", tpl.Engine, ErrUnsupportedEngine)
	}

	return compiled, nil
}

// GetSnapshot 获取指定厂商的解析器快照（返回具体类型，便于高级操作）
func (m *ParserManager) GetSnapshot(vendor string) (*CompositeParser, error) {
	v := strings.ToLower(strings.TrimSpace(vendor))
	m.mu.RLock()
	parser := m.snapshots[v]
	m.mu.RUnlock()

	if parser == nil {
		return nil, fmt.Errorf("未加载厂商解析器: %s: %w", vendor, ErrVendorNotLoaded)
	}
	return parser, nil
}

// ListVendors 列出已加载的厂商
func (m *ParserManager) ListVendors() []string {
	m.mu.RLock()
	defer m.mu.RUnlock()

	vendors := make([]string, 0, len(m.snapshots))
	for v := range m.snapshots {
		vendors = append(vendors, v)
	}
	return vendors
}
