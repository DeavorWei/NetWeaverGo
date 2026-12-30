package inspection

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/NetWeaverGo/core/internal/logger"
)

// dslRuleFileName 导入 DSL 规则的持久化文件名（位于 storageRoot/inspection/ 下）
const dslRuleFileName = "dsl_rules_imported.json"

// DefaultImportedRulesPath 返回导入规则的默认持久化路径。
// 由调用方（ui / main）传入 storageRoot，避免 inspection 反向依赖 config 造成循环导入。
func DefaultImportedRulesPath(storageRoot string) string {
	if storageRoot == "" {
		return ""
	}
	return filepath.Join(storageRoot, "inspection", dslRuleFileName)
}

// SaveImportedRules 将当前生效的导入规则写入 JSON 文件（P2-8：重启后仍生效）
func SaveImportedRules(path string) error {
	if path == "" {
		logger.Warn("DSL", "-", "保存导入 DSL 规则失败: 持久化路径为空")
		return fmt.Errorf("导入规则持久化路径为空")
	}
	interp := GetGlobalDSLInterpreter()
	data, err := interp.ExportImportedRulesJSON()
	if err != nil {
		logger.Error("DSL", "-", "序列化导入 DSL 规则失败: path=%s err=%v", path, err)
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		logger.Error("DSL", "-", "创建导入 DSL 规则目录失败: path=%s err=%v", path, err)
		return err
	}
	if err := os.WriteFile(path, []byte(data), 0o644); err != nil {
		logger.Error("DSL", "-", "写入导入 DSL 规则文件失败: path=%s err=%v", path, err)
		return err
	}
	logger.Info("DSL", "-", "保存导入 DSL 规则完成: path=%s rules=%d bytes=%d", path, interp.ImportedRuleCount(), len(data))
	return nil
}

// LoadImportedRulesFromFile 从文件恢复导入规则，返回恢复条数；文件不存在时返回 0, nil
func LoadImportedRulesFromFile(path string) (int, error) {
	if path == "" {
		return 0, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			logger.Debug("DSL", "-", "导入 DSL 规则文件不存在，跳过恢复: path=%s", path)
			return 0, nil
		}
		logger.Error("DSL", "-", "读取导入 DSL 规则文件失败: path=%s err=%v", path, err)
		return 0, err
	}
	count, err := GetGlobalDSLInterpreter().ImportRulesJSON(data)
	if err != nil {
		logger.Error("DSL", "-", "解析导入 DSL 规则文件失败: path=%s err=%v", path, err)
		return 0, err
	}
	if count > 0 {
		logger.Info("DSL", "-", "已从 %s 恢复 %d 条导入规则", path, count)
	}
	return count, nil
}
