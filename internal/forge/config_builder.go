package forge

import (
	"errors"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
)

// BuildRequest 构建请求
type BuildRequest struct {
	Template  string     `json:"template"`  // 模板文本
	Variables []VarInput `json:"variables"` // 变量列表
}

// VarInput 变量输入
type VarInput struct {
	Name        string `json:"name"`        // 变量名，如 "[A]", "[B]"
	ValueString string `json:"valueString"` // 值字符串（逗号/换行分隔）
}

// BuildResult 构建结果
type BuildResult struct {
	Blocks   []string `json:"blocks"`   // 生成的配置块
	Total    int      `json:"total"`    // 总数量
	Warnings []string `json:"warnings"` // 警告信息
}

// ConfigBuilder 配置构建器
type ConfigBuilder struct{}

// NewConfigBuilder 创建配置构建器
func NewConfigBuilder() *ConfigBuilder {
	return &ConfigBuilder{}
}

// Build 执行配置构建
// 核心逻辑：
//  1. 解析变量值（逗号/换行分隔）
//  2. 展开语法糖（1-10 -> 1,2,3,...,10）
//  3. 推断等差数列补全
//  4. 按变量名长度降序排列，防止短变量误匹配长变量内部子串（如 [A] 匹配 [AB]）
//  5. 使用 strings.NewReplacer 预编译所有替换对，单次遍历完成全部替换
//  6. 返回构建结果
func (b *ConfigBuilder) Build(req *BuildRequest) (*BuildResult, error) {
	start := time.Now()
	if req == nil {
		logger.Warn("Forge", "-", "配置构建请求为空")
		return nil, errors.New("构建请求不能为空")
	}

	result := &BuildResult{
		Blocks:   []string{},
		Warnings: []string{},
	}

	// 1. 转换变量输入格式（跳过空变量名，防止 strings.NewReplacer 字符间插值污染）
	variables := make([]Variable, 0, len(req.Variables))
	blankNames := 0
	for _, v := range req.Variables {
		if strings.TrimSpace(v.Name) == "" {
			blankNames++
			continue
		}
		variables = append(variables, Variable{
			Name:        v.Name,
			ValueString: v.ValueString,
		})
	}
	if blankNames > 0 {
		logger.Warn("Forge", "-", "配置构建跳过空变量名: skipped=%d totalInputVars=%d", blankNames, len(req.Variables))
	}

	// 2. 解析变量并展开语法糖
	parsedVars, err := ParseVariables(variables)
	if err != nil {
		logger.Error("Forge", "-", "配置构建解析变量失败: varCount=%d templateBytes=%d err=%v", len(variables), len(req.Template), err)
		return nil, err
	}

	// 3. 过滤掉完全没有输入值的变量
	activeVars := make([]Variable, 0)
	inactiveCount := 0
	for _, v := range parsedVars {
		if len(v.Values) > 0 {
			activeVars = append(activeVars, v)
		} else {
			inactiveCount++
		}
	}
	if inactiveCount > 0 {
		logger.Warn("Forge", "-", "配置构建过滤无值变量: inactive=%d active=%d", inactiveCount, len(activeVars))
	}

	// 如果没有活跃变量或模板为空，返回空结果
	if len(activeVars) == 0 || strings.TrimSpace(req.Template) == "" {
		logger.Warn("Forge", "-", "配置构建返回空结果: activeVars=%d templateEmpty=%v templateBytes=%d",
			len(activeVars), strings.TrimSpace(req.Template) == "", len(req.Template))
		return result, nil
	}

	// 4. 确定生成批次（取最大值数量）
	maxLen := 0
	for _, v := range activeVars {
		if len(v.Values) > maxLen {
			maxLen = len(v.Values)
		}
	}

	// 5. 按变量名长度降序排列，防止短变量优先匹配导致覆盖
	//    例如 [A] 和 [AB] 两个变量，[AB] 必须先替换，否则 [A] 会错误匹配 [AB] 中的 A
	sortedVars := SortVariablesByLength(activeVars)

	// 6. 精确替换循环（使用 strings.NewReplacer 单次遍历优化）
	blocks := make([]string, 0, maxLen)
	for i := 0; i < maxLen; i++ {
		// 为当前批次预编译所有变量替换对
		replArgs := make([]string, 0, len(sortedVars)*2)
		for _, v := range sortedVars {
			if strings.TrimSpace(v.Name) == "" {
				continue
			}
			valIndex := i
			if valIndex >= len(v.Values) {
				valIndex = len(v.Values) - 1
			}
			replArgs = append(replArgs, v.Name, v.Values[valIndex])
		}
		replacer := strings.NewReplacer(replArgs...)

		// 单次遍历完成全部变量替换
		currentBlock := replacer.Replace(req.Template)

		// 清除头部及尾部可能导致多余空行的空白字符
		blocks = append(blocks, strings.TrimSpace(currentBlock))
	}

	result.Blocks = blocks
	result.Total = len(blocks)

	logger.Info("Forge", "-", "配置构建完成: templateBytes=%d activeVars=%d totalBlocks=%d elapsedMs=%d",
		len(req.Template), len(activeVars), result.Total, time.Since(start).Milliseconds())

	return result, nil
}

// ExpandRequest 语法糖展开请求
type ExpandRequest struct {
	ValueString string `json:"valueString"` // 值字符串
	MaxLen      int    `json:"maxLen"`      // 目标最大长度（用于等差数列补全）
}

// ExpandResult 语法糖展开结果
type ExpandResult struct {
	Values      []string `json:"values"`      // 展开后的值数组
	OriginalLen int      `json:"originalLen"` // 原始长度
	ExpandedLen int      `json:"expandedLen"` // 展开后长度
	HasExpanded bool     `json:"hasExpanded"` // 是否发生了展开
	HasInferred bool     `json:"hasInferred"` // 是否进行了等差推断补全
	Warnings    []string `json:"warnings"`    // 警告信息
}

// ExpandValues 展开变量值（单独调用）
// 用于前端实时预览展开结果
func (b *ConfigBuilder) ExpandValues(req *ExpandRequest) (*ExpandResult, error) {
	if req == nil {
		logger.Warn("Forge", "-", "变量值展开请求为空")
		return nil, errors.New("展开请求不能为空")
	}

	result := &ExpandResult{
		Warnings: []string{},
	}

	// 先计算原始值的数量（展开前），用于判断是否发生展开
	originalParts := splitByCommaOrNewline(req.ValueString)
	result.OriginalLen = len(originalParts)

	// 解析并展开语法糖
	values, err := ParseVariableValues(req.ValueString)
	if err != nil {
		logger.Warn("Forge", "-", "变量值展开失败: inputBytes=%d originalLen=%d err=%v", len(req.ValueString), result.OriginalLen, err)
		return nil, err
	}

	result.HasExpanded = len(values) > result.OriginalLen

	// 如果指定了目标长度且当前值数量不足，尝试等差数列补全
	if req.MaxLen > 0 && len(values) < req.MaxLen && len(values) >= 2 {
		completed, err := InferArithmeticSequence(values, req.MaxLen)
		if err != nil {
			logger.Warn("Forge", "-", "变量值等差推断失败: currentLen=%d targetMaxLen=%d err=%v", len(values), req.MaxLen, err)
		} else if len(completed) > len(values) {
			values = completed
			result.HasInferred = true
		}
	}

	result.Values = values
	result.ExpandedLen = len(values)

	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("Forge", "-", "变量值展开完成: inputBytes=%d originalLen=%d expandedLen=%d maxLen=%d hasExpanded=%v hasInferred=%v",
			len(req.ValueString), result.OriginalLen, result.ExpandedLen, req.MaxLen, result.HasExpanded, result.HasInferred)
	}

	return result, nil
}

// PreviewRequest 预览请求
type PreviewRequest struct {
	Template     string   `json:"template"`     // 模板文本
	VariableName string   `json:"variableName"` // 变量名
	Values       []string `json:"values"`       // 变量值
	Index        int      `json:"index"`        // 预览索引
}

// PreviewResult 预览结果
type PreviewResult struct {
	Block string `json:"block"` // 预览的配置块
}

// PreviewBlock 预览单个配置块
func (b *ConfigBuilder) PreviewBlock(req *PreviewRequest) (*PreviewResult, error) {
	if req == nil {
		logger.Warn("Forge", "-", "配置块预览请求为空")
		return nil, errors.New("预览请求不能为空")
	}

	block := req.Template

	// 精确替换
	valIndex := req.Index
	if valIndex >= len(req.Values) {
		valIndex = len(req.Values) - 1
	}
	if valIndex < 0 {
		valIndex = 0
	}

	if len(req.Values) > 0 && strings.TrimSpace(req.VariableName) != "" {
		val := req.Values[valIndex]
		block = strings.ReplaceAll(block, req.VariableName, val)
	}

	out := strings.TrimSpace(block)
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("Forge", "-", "配置块预览完成: varName=%q valueCount=%d requestedIdx=%d effectiveIdx=%d templateBytes=%d outputBytes=%d",
			req.VariableName, len(req.Values), req.Index, valIndex, len(req.Template), len(out))
	}

	return &PreviewResult{
		Block: out,
	}, nil
}
