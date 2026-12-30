package inspection

import (
	"embed"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
)

// validAssertTypes 支持的断言类型集合（P2-8 字段完整性校验）
var validAssertTypes = map[string]bool{
	"must_not_contain": true,
	"must_contain":     true,
	"regex":            true,
	"threshold":        true,
	"bound":            true,
	"numeric":          true,
	"equals":           true,
}

//go:embed rules/builtin/*.json
var builtinRulesFS embed.FS

// LocaleText 多语言文案
type LocaleText struct {
	ZH string `json:"zh"`
	EN string `json:"en"`
}

// RuleScope 规则生效范围
type RuleScope struct {
	Vendors  []string `json:"vendors,omitempty"`
	Models   []string `json:"models,omitempty"`   // 正则或前缀
	Versions []string `json:"versions,omitempty"` // 正则
}

// FieldExtract 字段提取规约
type FieldExtract struct {
	Name    string `json:"name"`
	Pattern string `json:"pattern"`
	Group   int    `json:"group"`
}

// ExtractSpec 数据提取规约
type ExtractSpec struct {
	BlockRegex string         `json:"blockRegex,omitempty"` // 分块正则
	Fields     []FieldExtract `json:"fields"`
}

// AssertSpec 断言规约
type AssertSpec struct {
	Type     string      `json:"type"`     // threshold | must_contain | must_not_contain | regex | equals | bound
	Field    string      `json:"field"`    // 判定的字段名
	Expr     interface{} `json:"expr"`     // 判定表达式 (数值阈值或字符串或正则)
	Operator string      `json:"operator"` // < | <= | > | >= | == | != | between
}

// PreCollectItem 前置采集规约（B11：前置采集项，结果进入上下文供后续检查项复用）
type PreCollectItem struct {
	Name        string      `json:"name"`        // 前置项名称/标识
	Command     string      `json:"command"`     // 执行命令
	Extract     ExtractSpec `json:"extract"`     // 提取规约
	StoreAs     string      `json:"storeAs"`     // 存储到上下文中的变量名
	Description string      `json:"description"` // 说明
}

// DSLRule 声明式巡检规则
type DSLRule struct {
	CheckNo       string           `json:"checkno"`
	Title         LocaleText       `json:"title"`
	Category      string           `json:"category"`                // Health | Reliability | BGP | OSPF | BASE
	RiskLevel     string           `json:"riskLevel"`               // critical | major | minor | info
	Commands      []string         `json:"commands"`                // 依赖的 CLI 命令
	Scope         RuleScope        `json:"scope"`                   // 适用范围
	Extract       ExtractSpec      `json:"extract"`                 // 数据提取规约
	Assert        AssertSpec       `json:"assert"`                  // 断言判定规约
	Advice        LocaleText       `json:"advice"`                  // 修复建议
	PreCollects   []PreCollectItem `json:"preCollects,omitempty"`   // B11：前置采集项规约
	ParentCheckNo string           `json:"parentCheckNo,omitempty"` // B11：继承父规则 CheckNo
	IsBig         bool             `json:"isBig,omitempty"`         // B11：大表标记（触发流式落盘保护）
}

// DSLInterpreter 规则 DSL 解释器
type DSLInterpreter struct {
	mu       sync.RWMutex
	rules    []*DSLRule
	builtins map[string]bool // 内置规则编号集合（用于覆盖告警）
	imported map[string]bool // 经导入规则集（用于持久化导出）
}

var (
	globalDSLInterpreter *DSLInterpreter
	dslOnce              sync.Once
)

// GetGlobalDSLInterpreter 获取全局 DSL 解释器单例
func GetGlobalDSLInterpreter() *DSLInterpreter {
	dslOnce.Do(func() {
		globalDSLInterpreter = NewDSLInterpreter()
		if err := globalDSLInterpreter.LoadBuiltin(); err != nil {
			logger.Error("DSL", "-", "加载内置 DSL 规则库失败: %v", err)
		}
	})
	return globalDSLInterpreter
}

// NewDSLInterpreter 创建 DSL 解释器
func NewDSLInterpreter() *DSLInterpreter {
	return &DSLInterpreter{
		rules:    make([]*DSLRule, 0),
		builtins: make(map[string]bool),
		imported: make(map[string]bool),
	}
}

// LoadBuiltin 从内嵌目录加载内置规则库
func (di *DSLInterpreter) LoadBuiltin() error {
	di.mu.Lock()
	defer di.mu.Unlock()

	entries, err := builtinRulesFS.ReadDir("rules/builtin")
	if err != nil {
		logger.Error("DSL", "-", "读取内置 DSL 规则目录失败: %v", err)
		return err
	}

	filesLoaded := 0
	rulesLoaded := 0
	var firstErr error
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		data, err := builtinRulesFS.ReadFile("rules/builtin/" + entry.Name())
		if err != nil {
			logger.Error("DSL", "-", "读取内置 DSL 规则文件失败: file=%s err=%v", entry.Name(), err)
			if firstErr == nil {
				firstErr = fmt.Errorf("读取内置规则文件 %s 失败: %w", entry.Name(), err)
			}
			continue
		}
		var ruleList []DSLRule
		if err := json.Unmarshal(data, &ruleList); err != nil {
			logger.Error("DSL", "-", "解析内置 DSL 规则文件失败: file=%s err=%v", entry.Name(), err)
			if firstErr == nil {
				firstErr = fmt.Errorf("解析内置规则文件 %s 失败: %w", entry.Name(), err)
			}
			continue
		}
		filesLoaded++
		for i := range ruleList {
			r := ruleList[i]
			di.rules = append(di.rules, &r)
			rulesLoaded++
			if r.CheckNo != "" {
				di.builtins[r.CheckNo] = true
			}
		}
	}
	logger.Info("DSL", "-", "内置 DSL 规则库加载完成: files=%d rules=%d", filesLoaded, rulesLoaded)
	return firstErr
}

// AllRules 返回所有已加载的规则
func (di *DSLInterpreter) AllRules() []*DSLRule {
	di.mu.RLock()
	defer di.mu.RUnlock()
	res := make([]*DSLRule, len(di.rules))
	copy(res, di.rules)
	return res
}

// RulesByCategory 按分类过滤已加载的规则
func (di *DSLInterpreter) RulesByCategory(category string) []*DSLRule {
	di.mu.RLock()
	defer di.mu.RUnlock()
	if category == "" || category == "*" {
		res := make([]*DSLRule, len(di.rules))
		copy(res, di.rules)
		return res
	}
	var res []*DSLRule
	for _, r := range di.rules {
		if strings.EqualFold(r.Category, category) {
			res = append(res, r)
		}
	}
	return res
}

// ExportRulesJSON 导出所有规则为 JSON
func (di *DSLInterpreter) ExportRulesJSON() (string, error) {
	di.mu.RLock()
	defer di.mu.RUnlock()
	data, err := json.MarshalIndent(di.rules, "", "  ")
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// ImportRulesJSON 动态导入 DSL 规则，支持去重覆盖
func (di *DSLInterpreter) ImportRulesJSON(data []byte) (int, error) {
	var imported []DSLRule
	if err := json.Unmarshal(data, &imported); err != nil {
		logger.Warn("DSL", "-", "导入 DSL 规则 JSON 反序列化失败: %v", err)
		return 0, fmt.Errorf("解析 DSL 规则 JSON 失败: %w", err)
	}

	// 预先校验每条规则中的正则合法性，防止非法正则污染运行时
	for i := range imported {
		rule := &imported[i]
		if rule.Extract.BlockRegex != "" {
			if _, err := regexp.Compile("(?im)" + rule.Extract.BlockRegex); err != nil {
				logger.Warn("DSL", "-", "导入规则校验失败: checkNo=%s reason=分块正则非法 err=%v", rule.CheckNo, err)
				return 0, fmt.Errorf("规则 [%s] 分块正则非法: %w", rule.CheckNo, err)
			}
		}
		for _, f := range rule.Extract.Fields {
			if f.Pattern != "" {
				if _, err := regexp.Compile("(?im)" + f.Pattern); err != nil {
					logger.Warn("DSL", "-", "导入规则校验失败: checkNo=%s field=%s reason=字段正则非法 err=%v", rule.CheckNo, f.Name, err)
					return 0, fmt.Errorf("规则 [%s] 字段 [%s] 正则非法: %w", rule.CheckNo, f.Name, err)
				}
			}
		}
		if rule.Assert.Type == "regex" && rule.Assert.Expr != nil {
			if exprStr, ok := rule.Assert.Expr.(string); ok && exprStr != "" {
				if _, err := regexp.Compile(exprStr); err != nil {
					logger.Warn("DSL", "-", "导入规则校验失败: checkNo=%s reason=断言正则非法 err=%v", rule.CheckNo, err)
					return 0, fmt.Errorf("规则 [%s] 断言正则非法: %w", rule.CheckNo, err)
				}
			}
		}
		// P2-8：字段完整性校验（断言类型合法，且至少声明命令或断言）
		if rule.Assert.Type != "" && !validAssertTypes[strings.ToLower(rule.Assert.Type)] {
			logger.Warn("DSL", "-", "导入规则校验失败: checkNo=%s assertType=%q reason=断言类型不受支持", rule.CheckNo, rule.Assert.Type)
			return 0, fmt.Errorf("规则 [%s] 断言类型不受支持: %s", rule.CheckNo, rule.Assert.Type)
		}
		if len(rule.Commands) == 0 && rule.Assert.Type == "" {
			logger.Warn("DSL", "-", "导入规则校验失败: checkNo=%s reason=缺少 commands 与 assert", rule.CheckNo)
			return 0, fmt.Errorf("规则 [%s] 缺少 commands 与 assert，无法执行", rule.CheckNo)
		}
	}

	di.mu.Lock()
	defer di.mu.Unlock()

	count := 0
	for i := range imported {
		rule := imported[i]
		if rule.CheckNo == "" {
			logger.Warn("DSL", "-", "忽略缺少 checkno 的导入规则")
			continue
		}
		if di.builtins[rule.CheckNo] {
			// P2-8：允许覆盖内置规则，但必须留下明确告警（便于审计与回滚）
			logger.Warn("DSL", "-", "导入规则覆盖内置规则: %s", rule.CheckNo)
		}
		// 查找是否已存在，存在则更新，不存在则追加
		found := false
		for idx, existing := range di.rules {
			if existing.CheckNo == rule.CheckNo {
				di.rules[idx] = &rule
				found = true
				break
			}
		}
		if !found {
			di.rules = append(di.rules, &rule)
		}
		di.imported[rule.CheckNo] = true
		count++
	}
	logger.Info("DSL", "-", "导入 DSL 规则完成: imported=%d totalRules=%d", count, len(di.rules))
	return count, nil
}

// ExportImportedRulesJSON 导出"经导入的规则"为 JSON（用于持久化，重启后可恢复）
func (di *DSLInterpreter) ExportImportedRulesJSON() (string, error) {
	di.mu.RLock()
	defer di.mu.RUnlock()

	rules := make([]*DSLRule, 0, len(di.imported))
	for _, r := range di.rules {
		if di.imported[r.CheckNo] {
			rules = append(rules, r)
		}
	}
	data, err := json.MarshalIndent(rules, "", "  ")
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// ImportedRuleCount 返回当前生效的导入规则数量
func (di *DSLInterpreter) ImportedRuleCount() int {
	di.mu.RLock()
	defer di.mu.RUnlock()
	return len(di.imported)
}

// FindRule 根据 CheckNo 查找规则
func (di *DSLInterpreter) FindRule(checkNo string) *DSLRule {
	di.mu.RLock()
	defer di.mu.RUnlock()
	for _, r := range di.rules {
		if strings.EqualFold(r.CheckNo, checkNo) {
			return r
		}
	}
	return nil
}

// RulesForCommand 返回依赖指定命令的 DSL 规则（大小写不敏感，支持前缀匹配）。
// 用于按命令维度触发判定：内置规则编号与模板检查项编号不同，不能仅依赖 CheckNo 命中。
func (di *DSLInterpreter) RulesForCommand(command string) []*DSLRule {
	di.mu.RLock()
	defer di.mu.RUnlock()

	cmd := strings.ToLower(strings.TrimSpace(command))
	if cmd == "" {
		return nil
	}
	var res []*DSLRule
	for _, r := range di.rules {
		for _, c := range r.Commands {
			cLower := strings.ToLower(strings.TrimSpace(c))
			if cLower == "" {
				continue
			}
			if cLower == cmd || strings.HasPrefix(cLower, cmd) || strings.HasPrefix(cmd, cLower) {
				res = append(res, r)
				break
			}
		}
	}
	return res
}

// ExecutePreCollect 执行前置采集提取规约，返回存储键名与提取值
func (di *DSLInterpreter) ExecutePreCollect(item *PreCollectItem, rawEcho string) (string, string) {
	if item == nil || item.StoreAs == "" {
		return "", ""
	}
	for _, f := range item.Extract.Fields {
		re, err := regexp.Compile("(?im)" + f.Pattern)
		if err != nil {
			logger.Warn("DSL", "-", "前置采集字段正则非法: preCollect=%s field=%s pattern=%q err=%v", item.Name, f.Name, f.Pattern, err)
			continue
		}
		matches := re.FindStringSubmatch(rawEcho)
		if len(matches) > f.Group && f.Group >= 0 {
			return item.StoreAs, strings.TrimSpace(matches[f.Group])
		} else if len(matches) > 1 {
			return item.StoreAs, strings.TrimSpace(matches[1])
		} else if len(matches) > 0 {
			return item.StoreAs, strings.TrimSpace(matches[0])
		}
	}
	return item.StoreAs, ""
}

// MatchesScope 检查设备画像是否命中规则适用范围
func (r *DSLRule) MatchesScope(vendor, model, version string) bool {
	v := strings.ToLower(strings.TrimSpace(vendor))
	m := strings.ToLower(strings.TrimSpace(model))
	ver := strings.ToLower(strings.TrimSpace(version))

	// 1. 厂商校验
	if len(r.Scope.Vendors) > 0 {
		matched := false
		for _, reqV := range r.Scope.Vendors {
			reqVLower := strings.ToLower(strings.TrimSpace(reqV))
			if reqVLower == "*" || reqVLower == v {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}

	// 2. 款型正则校验
	if len(r.Scope.Models) > 0 {
		matched := false
		for _, pat := range r.Scope.Models {
			if pat == "*" || strings.Contains(m, strings.ToLower(pat)) {
				matched = true
				break
			}
			re, err := regexp.Compile("(?i)" + pat)
			if err != nil {
				logger.Warn("DSL", "-", "规则适用款型正则非法: checkNo=%s pattern=%q err=%v", r.CheckNo, pat, err)
				continue
			}
			if re.MatchString(m) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}

	// 3. 版本正则校验
	if len(r.Scope.Versions) > 0 {
		matched := false
		for _, pat := range r.Scope.Versions {
			if pat == "*" || strings.Contains(ver, strings.ToLower(pat)) {
				matched = true
				break
			}
			re, err := regexp.Compile("(?i)" + pat)
			if err != nil {
				logger.Warn("DSL", "-", "规则适用版本正则非法: checkNo=%s pattern=%q err=%v", r.CheckNo, pat, err)
				continue
			}
			if re.MatchString(ver) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}

	return true
}

// Evaluate 根据 DSL 规则评估回显数据
func (di *DSLInterpreter) Evaluate(rule *DSLRule, input *EvaluateInput) models.InspectionResult {
	if rule == nil || input == nil {
		logger.Warn("DSL", "-", "DSL 评估收到空规则或空输入")
		return models.InspectionResult{
			Status:  string(ResultExcept),
			Problem: "规则或输入为空",
		}
	}

	_, mappedSev := mapSeverityToResult(input.DeviceIP, rule.RiskLevel, true)
	result := models.InspectionResult{
		RunID:       input.RunID,
		DeviceIP:    input.DeviceIP,
		ItemCode:    rule.CheckNo,
		ItemName:    rule.Title.ZH,
		Category:    rule.Category,
		Severity:    string(mappedSev),
		Status:      string(ResultPass), // 默认通过
		Problem:     "",
		Advice:      rule.Advice.ZH,
		ActualValue: "",
	}

	// 0. 支持父规则继承 (B11)
	effectiveRule := *rule
	if effectiveRule.ParentCheckNo != "" {
		if parent := di.FindRule(effectiveRule.ParentCheckNo); parent != nil {
			if effectiveRule.Assert.Type == "" {
				effectiveRule.Assert = parent.Assert
			}
			if len(effectiveRule.Extract.Fields) == 0 {
				effectiveRule.Extract = parent.Extract
			}
			if len(effectiveRule.Scope.Vendors) == 0 {
				effectiveRule.Scope = parent.Scope
			}
		} else {
			logger.Warn("DSL", input.DeviceIP, "DSL 规则引用的父规则不存在: runID=%s checkNo=%s parentCheckNo=%s", input.RunID, rule.CheckNo, effectiveRule.ParentCheckNo)
		}
	}
	rule = &effectiveRule

	rawEcho := input.RawEcho
	if strings.TrimSpace(rawEcho) == "" && len(input.ParsedRows) == 0 && len(input.ContextVars) == 0 {
		result.Status = string(ResultExcept)
		result.Problem = fmt.Sprintf("未获取到检查项 [%s] 依赖的命令回显", rule.CheckNo)
		logger.Debug("DSL", input.DeviceIP, "DSL 规则缺少评估输入数据: runID=%s checkNo=%s", input.RunID, rule.CheckNo)
		return result
	}

	// 1. 多实例数据提取（扫描全部匹配行，避免多模块/多槽位场景仅提取首个正常实例导致后续故障漏判）
	extractedMulti := make(map[string][]string)
	evidenceLines := make([]string, 0)
	for _, f := range rule.Extract.Fields {
		re, err := regexp.Compile("(?im)" + f.Pattern)
		if err != nil {
			logger.Warn("DSL", input.DeviceIP, "DSL 规则提取正则非法: runID=%s checkNo=%s field=%s pattern=%q err=%v", input.RunID, rule.CheckNo, f.Name, f.Pattern, err)
			continue
		}
		allMatches := re.FindAllStringSubmatch(rawEcho, -1)
		for _, matches := range allMatches {
			var val string
			if len(matches) > f.Group && f.Group >= 0 {
				val = strings.TrimSpace(matches[f.Group])
			} else if len(matches) > 1 {
				val = strings.TrimSpace(matches[1])
			} else if len(matches) > 0 {
				val = strings.TrimSpace(matches[0])
			}
			if val != "" {
				extractedMulti[f.Name] = append(extractedMulti[f.Name], val)
			}
			if len(matches) > 0 && len(evidenceLines) < 20 {
				line := strings.TrimSpace(matches[0])
				if line != "" {
					evidenceLines = append(evidenceLines, line)
				}
			}
		}
	}

	// 2. 汇集目标字段全部候选值（正则多实例 > ParsedRows 全行 > ContextVars）
	targetField := rule.Assert.Field
	targetValues := extractedMulti[targetField]
	if len(targetValues) == 0 && targetField != "" && len(input.ParsedRows) > 0 {
		for _, row := range input.ParsedRows {
			if v, ok := row[targetField]; ok {
				s := strings.TrimSpace(fmt.Sprintf("%v", v))
				if s != "" {
					targetValues = append(targetValues, s)
				}
			}
		}
	}
	// B11: 从前置上下文变量中获取 (跨项复用)
	if len(targetValues) == 0 && targetField != "" && len(input.ContextVars) > 0 {
		if v, ok := input.ContextVars[targetField]; ok && strings.TrimSpace(v) != "" {
			targetValues = append(targetValues, strings.TrimSpace(v))
		}
	}

	actualVal := ""
	if len(targetValues) > 0 {
		actualVal = strings.Join(targetValues, ", ")
		if len(actualVal) > 128 {
			actualVal = truncateStr(actualVal, 128)
		}
	}
	result.ActualValue = actualVal

	assertType := strings.ToLower(strings.TrimSpace(rule.Assert.Type))
	switch assertType {
	case "must_not_contain":
		exprStr := fmt.Sprintf("%v", rule.Assert.Expr)
		if targetField != "" && len(targetValues) > 0 {
			for idx, v := range targetValues {
				if strings.Contains(v, exprStr) {
					result.Status = string(ResultFail)
					result.ActualValue = v
					result.Problem = fmt.Sprintf("第 %d 处匹配发现异常关键字 [%s] (实际: %q)", idx+1, exprStr, v)
					break
				}
			}
		} else if strings.Contains(rawEcho, exprStr) {
			result.Status = string(ResultFail)
			result.Problem = fmt.Sprintf("发现异常关键字 [%s]", exprStr)
		}
	case "must_contain":
		exprStr := fmt.Sprintf("%v", rule.Assert.Expr)
		if targetField != "" && len(targetValues) > 0 {
			for idx, v := range targetValues {
				if !strings.Contains(v, exprStr) {
					result.Status = string(ResultFail)
					result.ActualValue = v
					result.Problem = fmt.Sprintf("第 %d 处匹配未包含预期关键字 [%s] (实际: %q)", idx+1, exprStr, v)
					break
				}
			}
		} else if !strings.Contains(rawEcho, exprStr) {
			result.Status = string(ResultFail)
			result.Problem = fmt.Sprintf("未匹配到预期关键字 [%s]", exprStr)
		}
	case "regex":
		pat := fmt.Sprintf("%v", rule.Assert.Expr)
		re, err := regexp.Compile("(?im)" + pat)
		if err != nil {
			logger.Warn("DSL", input.DeviceIP, "DSL 断言正则语法非法: runID=%s checkNo=%s pattern=%q err=%v", input.RunID, rule.CheckNo, pat, err)
			result.Status = string(ResultExcept)
			result.Problem = fmt.Sprintf("断言正则语法非法: %v", err)
		} else if targetField != "" && len(targetValues) > 0 {
			for idx, v := range targetValues {
				if !re.MatchString(v) {
					result.Status = string(ResultFail)
					result.ActualValue = v
					result.Problem = fmt.Sprintf("第 %d 处匹配未满足正则预期: %s (实际: %q)", idx+1, pat, v)
					break
				}
			}
		} else if !re.MatchString(rawEcho) {
			result.Status = string(ResultFail)
			result.Problem = fmt.Sprintf("未满足正则预期: %s", pat)
		}
	case "threshold", "bound", "numeric":
		candidates := targetValues
		if len(candidates) == 0 {
			candidates = []string{actualVal}
		}
		op := strings.ToLower(strings.TrimSpace(rule.Assert.Operator))
		if op == "" {
			op = "<=" // 默认上限
		}
		for idx, cand := range candidates {
			numVal, err := strconv.ParseFloat(strings.TrimSpace(cand), 64)
			if err != nil {
				// 如果提取到的不是纯数字，按异常判定而非静默通过
				result.Status = string(ResultExcept)
				result.ActualValue = cand
				result.Problem = fmt.Sprintf("无法解析数值指标: %q", cand)
				break
			}
			if op == "between" {
				low, high, bErr := parseBetweenBounds(rule.Assert.Expr)
				if bErr != nil {
					logger.Warn("DSL", input.DeviceIP, "DSL 规则区间门限非法: runID=%s checkNo=%s expr=%v err=%v", input.RunID, rule.CheckNo, rule.Assert.Expr, bErr)
					result.Status = string(ResultExcept)
					result.Problem = fmt.Sprintf("无法解析区间门限: %v (%v)", rule.Assert.Expr, bErr)
					break
				}
				if numVal < low || numVal > high {
					result.Status = string(ResultFail)
					result.ActualValue = cand
					result.Problem = fmt.Sprintf("第 %d 处指标超出安全区间: 实际值 %v 不在 [%v, %v] 内", idx+1, numVal, low, high)
					break
				}
				continue
			}
			limit, lErr := strconv.ParseFloat(strings.TrimSpace(fmt.Sprintf("%v", rule.Assert.Expr)), 64)
			if lErr != nil {
				logger.Warn("DSL", input.DeviceIP, "DSL 规则阈值门限非法: runID=%s checkNo=%s expr=%v err=%v", input.RunID, rule.CheckNo, rule.Assert.Expr, lErr)
				result.Status = string(ResultExcept)
				result.Problem = fmt.Sprintf("无法解析阈值门限: %v", rule.Assert.Expr)
				break
			}
			exceeded := false
			switch op {
			case "<":
				exceeded = !(numVal < limit)
			case "<=":
				exceeded = !(numVal <= limit)
			case ">":
				exceeded = !(numVal > limit)
			case ">=":
				exceeded = !(numVal >= limit)
			case "==":
				exceeded = (numVal != limit)
			case "!=":
				exceeded = (numVal == limit)
			default:
				logger.Warn("DSL", input.DeviceIP, "DSL 规则阈值比较操作符不受支持: runID=%s checkNo=%s operator=%q", input.RunID, rule.CheckNo, op)
				result.Status = string(ResultExcept)
				result.Problem = fmt.Sprintf("不支持的阈值比较操作符: %q", op)
			}
			if result.Status == string(ResultExcept) {
				break
			}
			if exceeded {
				result.Status = string(ResultFail)
				result.ActualValue = cand
				result.Problem = fmt.Sprintf("第 %d 处指标超出安全阈值: 实际值 %v %s 门限 %v", idx+1, numVal, op, limit)
				break
			}
		}
	case "equals":
		expected := fmt.Sprintf("%v", rule.Assert.Expr)
		candidates := targetValues
		if len(candidates) == 0 {
			candidates = []string{actualVal}
		}
		for idx, cand := range candidates {
			if !strings.EqualFold(strings.TrimSpace(cand), strings.TrimSpace(expected)) {
				result.Status = string(ResultFail)
				result.ActualValue = cand
				result.Problem = fmt.Sprintf("第 %d 处状态不符: 实际 %q, 期望 %q", idx+1, cand, expected)
				break
			}
		}
	default:
		logger.Warn("DSL", input.DeviceIP, "DSL 规则断言类型不受支持: runID=%s checkNo=%s assertType=%q", input.RunID, rule.CheckNo, rule.Assert.Type)
		result.Status = string(ResultExcept)
		result.Problem = fmt.Sprintf("不支持的 DSL 断言类型: %q", rule.Assert.Type)
	}

	if len(evidenceLines) == 0 && len(targetValues) > 0 {
		evidenceLines = targetValues
	}
	if len(evidenceLines) > 0 {
		if data, err := json.Marshal(evidenceLines); err != nil {
			logger.Warn("DSL", input.DeviceIP, "序列化 DSL 评估举证失败: runID=%s checkNo=%s err=%v", input.RunID, rule.CheckNo, err)
		} else {
			result.EvidenceJSON = string(data)
		}
	}

	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("DSL", input.DeviceIP, "DSL 规则评估完成: runID=%s checkNo=%s assertType=%s status=%s severity=%s values=%d",
			input.RunID, rule.CheckNo, assertType, result.Status, result.Severity, len(targetValues))
	}

	return result
}

// parseBetweenBounds 解析 between 操作符的 [min, max] 区间门限
func parseBetweenBounds(expr interface{}) (float64, float64, error) {
	switch v := expr.(type) {
	case []interface{}:
		if len(v) != 2 {
			return 0, 0, fmt.Errorf("区间数组长度必须为 2")
		}
		low, err1 := strconv.ParseFloat(strings.TrimSpace(fmt.Sprintf("%v", v[0])), 64)
		high, err2 := strconv.ParseFloat(strings.TrimSpace(fmt.Sprintf("%v", v[1])), 64)
		if err1 != nil || err2 != nil {
			return 0, 0, fmt.Errorf("区间端点数值无效")
		}
		if low > high {
			return 0, 0, fmt.Errorf("区间下限 %v 大于上限 %v", low, high)
		}
		return low, high, nil
	case []float64:
		if len(v) != 2 {
			return 0, 0, fmt.Errorf("区间数组长度必须为 2")
		}
		if v[0] > v[1] {
			return 0, 0, fmt.Errorf("区间下限 %v 大于上限 %v", v[0], v[1])
		}
		return v[0], v[1], nil
	case []int:
		if len(v) != 2 {
			return 0, 0, fmt.Errorf("区间数组长度必须为 2")
		}
		if v[0] > v[1] {
			return 0, 0, fmt.Errorf("区间下限 %v 大于上限 %v", v[0], v[1])
		}
		return float64(v[0]), float64(v[1]), nil
	case []string:
		if len(v) != 2 {
			return 0, 0, fmt.Errorf("区间数组长度必须为 2")
		}
		low, err1 := strconv.ParseFloat(strings.TrimSpace(v[0]), 64)
		high, err2 := strconv.ParseFloat(strings.TrimSpace(v[1]), 64)
		if err1 != nil || err2 != nil {
			return 0, 0, fmt.Errorf("区间端点数值无效")
		}
		if low > high {
			return 0, 0, fmt.Errorf("区间下限 %v 大于上限 %v", low, high)
		}
		return low, high, nil
	case map[string]interface{}:
		var lowVal, highVal interface{}
		var hasLow, hasHigh bool
		for k, val := range v {
			switch strings.ToLower(strings.TrimSpace(k)) {
			case "min", "low":
				lowVal, hasLow = val, true
			case "max", "high":
				highVal, hasHigh = val, true
			}
		}
		if !hasLow || !hasHigh {
			return 0, 0, fmt.Errorf("区间对象缺少 min/max 字段")
		}
		low, err1 := strconv.ParseFloat(strings.TrimSpace(fmt.Sprintf("%v", lowVal)), 64)
		high, err2 := strconv.ParseFloat(strings.TrimSpace(fmt.Sprintf("%v", highVal)), 64)
		if err1 != nil || err2 != nil {
			return 0, 0, fmt.Errorf("区间端点数值无效")
		}
		if low > high {
			return 0, 0, fmt.Errorf("区间下限 %v 大于上限 %v", low, high)
		}
		return low, high, nil
	case string:
		s := strings.TrimSpace(v)
		s = strings.TrimPrefix(s, "[")
		s = strings.TrimSuffix(s, "]")
		var parts []string
		switch {
		case strings.Contains(s, ","):
			parts = strings.Split(s, ",")
		case strings.Contains(s, ".."):
			parts = strings.Split(s, "..")
		case strings.Contains(s, "~"):
			parts = strings.Split(s, "~")
		default:
			return 0, 0, fmt.Errorf("区间字符串格式不受支持")
		}
		if len(parts) != 2 {
			return 0, 0, fmt.Errorf("区间字符串必须包含两个端点")
		}
		low, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
		high, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
		if err1 != nil || err2 != nil {
			return 0, 0, fmt.Errorf("区间端点数值无效")
		}
		if low > high {
			return 0, 0, fmt.Errorf("区间下限 %v 大于上限 %v", low, high)
		}
		return low, high, nil
	default:
		return 0, 0, fmt.Errorf("不支持的区间门限类型")
	}
}
