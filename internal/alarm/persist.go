package alarm

import (
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"gorm.io/gorm"
)

// PersistMergedPhenomena 将一批原始告警记录执行归并并持久化为故障现象（P0-6 统一入口），
// 同时回填 AlarmRecord.MergedPhenomenonID。重复执行时按 run_id + device_ip 幂等清理旧结果。
// 整体包裹在 db.Transaction 中确保删旧、建新、回填的原子性。
func PersistMergedPhenomena(db *gorm.DB, merger *AlarmMerger, records []models.AlarmRecord) ([]models.MergedPhenomenon, error) {
	if db == nil {
		logger.Warn("Alarm", "-", "跳过持久化告警归并现象: db 为 nil (records=%d)", len(records))
		return nil, nil
	}
	if len(records) == 0 {
		return nil, nil
	}
	if merger == nil {
		merger = NewAlarmMerger()
	}

	start := time.Now()
	runID := records[0].RunID
	deviceSet := make(map[string]struct{}, len(records))
	for _, r := range records {
		if ip := r.DeviceIP; ip != "" {
			deviceSet[ip] = struct{}{}
		}
	}

	phenomena := merger.Merge(records)

	err := db.Transaction(func(tx *gorm.DB) error {
		// 幂等：清理同 run、同设备集合下的历史归并结果，避免重复分析产生重复现象
		if runID != "" && len(deviceSet) > 0 {
			ips := make([]string, 0, len(deviceSet))
			for ip := range deviceSet {
				ips = append(ips, ip)
			}
			if err := tx.Where("run_id = ? AND device_ip IN ?", runID, ips).Delete(&models.MergedPhenomenon{}).Error; err != nil {
				return err
			}
		}

		for i := range phenomena {
			if err := tx.Create(&phenomena[i]).Error; err != nil {
				return err
			}
			// 回填 AlarmRecord 的 MergedPhenomenonID
			if len(phenomena[i].RecordIDs) > 0 {
				if err := tx.Model(&models.AlarmRecord{}).
					Where("id IN ?", phenomena[i].RecordIDs).
					Update("merged_phenomenon_id", phenomena[i].ID).Error; err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		logger.Error("Alarm", "-", "持久化告警归并现象事务失败已回滚: runID=%s devices=%d records=%d err=%v", runID, len(deviceSet), len(records), err)
		return nil, err
	}
	logger.Info("Alarm", "-", "持久化告警归并现象完成: runID=%s devices=%d records=%d phenomena=%d elapsed=%s", runID, len(deviceSet), len(records), len(phenomena), time.Since(start))
	return phenomena, nil
}
