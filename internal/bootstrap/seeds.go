package bootstrap

import (
	"github.com/NetWeaverGo/core/internal/alarm"
	"github.com/NetWeaverGo/core/internal/ceas"
	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/inspection"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/optical"
	"gorm.io/gorm"
)

// SeedAll 集中加载业务种子，保留单项失败告警且继续启动的兼容行为。
func SeedAll(db *gorm.DB) {
	steps := []struct {
		name string
		run  func(*gorm.DB) error
	}{
		{"风险命令种子规则", models.EnsureRiskCommandSeeds},
		{"BOM 观察清单种子", ceas.EnsureBOMWatchlistSeeds},
		{"巡检模板与检查项种子", inspection.EnsureInspectionSeeds},
		{"巡检多语言文案种子", inspection.EnsureInspectionItemTextSeeds},
		{"设备画像 DB 覆盖记录", config.LoadDeviceProfileOverrides},
		{"设备能力种子", models.EnsureDeviceCapabilitySeeds},
		{"告警规则种子", alarm.EnsureAlarmSeeds},
		{"弱光检测规则种子", optical.EnsureOpticalCheckSeeds},
	}
	for _, step := range steps {
		if err := step.run(db); err != nil {
			logger.Warn("Bootstrap", "-", "初始化%s失败: %v", step.name, err)
		}
	}
}
