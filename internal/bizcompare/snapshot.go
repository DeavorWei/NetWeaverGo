package bizcompare

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"gorm.io/gorm"
)

// SnapshotItem 单项快照数据
type SnapshotItem struct {
	Key      string `json:"key"`
	Category string `json:"category"`
	Value    string `json:"value"`
}

// 快照采集状态（P1-3：设备级失败标记，diff 时跳过，避免"失败 vs 成功"制造假差异）
const (
	SnapshotStatusOK     = "ok"
	SnapshotStatusFailed = "failed"
)

// DeviceSnapshot 设备业务快照
type DeviceSnapshot struct {
	RunID     string                  `json:"runId"`
	DeviceIP  string                  `json:"deviceIp"`
	Domain    string                  `json:"domain"`
	SceneID   string                  `json:"sceneId"`
	Phase     string                  `json:"phase"`  // before | after
	Status    string                  `json:"status"` // ok | failed
	Error     string                  `json:"error,omitempty"`
	Items     map[string]SnapshotItem `json:"items"` // key -> Item
	CreatedAt time.Time               `json:"createdAt"`
}

// NewDeviceSnapshot 创建新设备快照
func NewDeviceSnapshot(runID, deviceIP, domain, sceneID, phase string) *DeviceSnapshot {
	return &DeviceSnapshot{
		RunID:     runID,
		DeviceIP:  deviceIP,
		Domain:    domain,
		SceneID:   sceneID,
		Phase:     phase,
		Status:    SnapshotStatusOK,
		Items:     make(map[string]SnapshotItem),
		CreatedAt: time.Now(),
	}
}

// MarkFailed 标记该设备快照采集失败（携带可读原因）
func (s *DeviceSnapshot) MarkFailed(err error) {
	if s == nil {
		return
	}
	s.Status = SnapshotStatusFailed
	if err != nil {
		s.Error = err.Error()
	}
}

// Failed 返回该快照是否为采集失败状态
func (s *DeviceSnapshot) Failed() bool {
	return s != nil && s.Status == SnapshotStatusFailed
}

// AddItem 添加快照项
func (s *DeviceSnapshot) AddItem(key, category, value string) {
	if s.Items == nil {
		s.Items = make(map[string]SnapshotItem)
	}
	s.Items[key] = SnapshotItem{
		Key:      key,
		Category: category,
		Value:    value,
	}
}

// SnapshotStore 快照持久化与检索接口
type SnapshotStore interface {
	SaveSnapshot(snap *DeviceSnapshot) error
	GetSnapshot(runID, deviceIP string) (*DeviceSnapshot, error)
	ListSnapshots(runID string) ([]*DeviceSnapshot, error)
}

// DefaultSnapshotStore 默认快照存储实现（支持内存与 DB）
type DefaultSnapshotStore struct {
	db     *gorm.DB
	mu     sync.RWMutex
	memory map[string]*DeviceSnapshot // key: runID + "|" + deviceIP + "|" + phase
}

var (
	globalSnapshotStore *DefaultSnapshotStore
	storeMu             sync.Mutex
)

// NewSnapshotStore 使用显式数据库创建快照存储；nil 表示仅内存模式。
func NewSnapshotStore(db *gorm.DB) *DefaultSnapshotStore {
	return &DefaultSnapshotStore{db: db, memory: make(map[string]*DeviceSnapshot)}
}

// InitGlobalSnapshotStore 在启动阶段注入应用数据库。
func InitGlobalSnapshotStore(db *gorm.DB) {
	storeMu.Lock()
	defer storeMu.Unlock()
	globalSnapshotStore = NewSnapshotStore(db)
}

// GetGlobalSnapshotStore 获取全局快照存储单例
func GetGlobalSnapshotStore() *DefaultSnapshotStore {
	storeMu.Lock()
	defer storeMu.Unlock()
	if globalSnapshotStore == nil {
		globalSnapshotStore = NewSnapshotStore(nil)
	}
	return globalSnapshotStore
}

func snapshotKey(runID, deviceIP, phase string) string {
	return runID + "|" + deviceIP + "|" + strings.TrimSpace(phase)
}

func snapshotFromRecord(record models.BizSnapshot) *DeviceSnapshot {
	snap := NewDeviceSnapshot(record.RunID, record.DeviceIP, record.Domain, record.SceneID, record.Phase)
	snap.CreatedAt = record.CreatedAt
	if record.Status != "" {
		snap.Status = record.Status
	}
	snap.Error = record.Error
	var items map[string]SnapshotItem
	if err := json.Unmarshal([]byte(record.DataJSON), &items); err != nil {
		logger.Error("BizCompare", record.DeviceIP, "反序列化业务快照 DataJSON 失败: id=%d runID=%s phase=%s err=%v", record.ID, record.RunID, record.Phase, err)
	} else if items != nil {
		snap.Items = items
	}
	return snap
}

// SaveSnapshot 保存快照（透传 json.Marshal 与 DB 写入错误；内存键纳入 phase 避免 before/after 互相覆盖）
func (s *DefaultSnapshotStore) SaveSnapshot(snap *DeviceSnapshot) error {
	if snap == nil {
		logger.Warn("BizCompare", "-", "保存业务快照失败: 快照对象为空")
		return errors.New("快照不能为空")
	}

	dataBytes, err := json.Marshal(snap.Items)
	if err != nil {
		logger.Error("BizCompare", snap.DeviceIP, "序列化业务快照数据失败: runID=%s phase=%s items=%d err=%v", snap.RunID, snap.Phase, len(snap.Items), err)
		return fmt.Errorf("序列化快照数据失败: %w", err)
	}

	if db := s.db; db != nil {
		record := models.BizSnapshot{
			RunID:     snap.RunID,
			DeviceIP:  snap.DeviceIP,
			Domain:    snap.Domain,
			SceneID:   snap.SceneID,
			Phase:     snap.Phase,
			Status:    snap.Status,
			Error:     snap.Error,
			DataJSON:  string(dataBytes),
			CreatedAt: snap.CreatedAt,
		}
		if err := db.Create(&record).Error; err != nil {
			logger.Error("BizCompare", snap.DeviceIP, "持久化业务快照失败: runID=%s phase=%s items=%d err=%v", snap.RunID, snap.Phase, len(snap.Items), err)
			return fmt.Errorf("持久化快照失败: %w", err)
		}
	}

	s.mu.Lock()
	s.memory[snapshotKey(snap.RunID, snap.DeviceIP, snap.Phase)] = snap
	s.mu.Unlock()

	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("BizCompare", snap.DeviceIP, "保存业务快照完成: runID=%s phase=%s status=%s items=%d bytes=%d persisted=%t", snap.RunID, snap.Phase, snap.Status, len(snap.Items), len(dataBytes), s.db != nil)
	}
	return nil
}

// GetSnapshotByPhase 获取指定运行、设备与阶段的快照
func (s *DefaultSnapshotStore) GetSnapshotByPhase(runID, deviceIP, phase string) (*DeviceSnapshot, error) {
	phase = strings.TrimSpace(phase)
	key := snapshotKey(runID, deviceIP, phase)

	s.mu.RLock()
	snap, ok := s.memory[key]
	s.mu.RUnlock()
	if ok {
		return snap, nil
	}

	if db := s.db; db != nil {
		var record models.BizSnapshot
		err := db.Where("run_id = ? AND device_ip = ? AND phase = ?", runID, deviceIP, phase).
			Order("id DESC").First(&record).Error
		if err == nil {
			snap := snapshotFromRecord(record)
			s.mu.Lock()
			s.memory[snapshotKey(record.RunID, record.DeviceIP, record.Phase)] = snap
			s.mu.Unlock()
			return snap, nil
		}
		if errors.Is(err, gorm.ErrRecordNotFound) {
			if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
				logger.Debug("BizCompare", deviceIP, "按阶段查询业务快照未命中: runID=%s phase=%s", runID, phase)
			}
		} else {
			logger.Error("BizCompare", deviceIP, "按阶段查询业务快照 DB 失败: runID=%s phase=%s err=%v", runID, phase, err)
			return nil, fmt.Errorf("查询阶段快照失败: %w", err)
		}
	}

	return nil, errors.New("快照不存在")
}

// GetSnapshot 获取指定设备和运行的快照（兼容不指定 phase 的历史调用）
func (s *DefaultSnapshotStore) GetSnapshot(runID, deviceIP string) (*DeviceSnapshot, error) {
	s.mu.RLock()
	var matched *DeviceSnapshot
	for _, snap := range s.memory {
		if snap.RunID == runID && snap.DeviceIP == deviceIP {
			if matched == nil || snap.CreatedAt.After(matched.CreatedAt) {
				matched = snap
			}
		}
	}
	s.mu.RUnlock()
	if matched != nil {
		return matched, nil
	}

	if db := s.db; db != nil {
		var record models.BizSnapshot
		err := db.Where("run_id = ? AND device_ip = ?", runID, deviceIP).
			Order("id DESC").First(&record).Error
		if err == nil {
			snap := snapshotFromRecord(record)
			s.mu.Lock()
			s.memory[snapshotKey(record.RunID, record.DeviceIP, record.Phase)] = snap
			s.mu.Unlock()
			return snap, nil
		}
		if errors.Is(err, gorm.ErrRecordNotFound) {
			if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
				logger.Debug("BizCompare", deviceIP, "查询业务快照未命中: runID=%s", runID)
			}
		} else {
			logger.Error("BizCompare", deviceIP, "查询业务快照 DB 失败: runID=%s err=%v", runID, err)
			return nil, fmt.Errorf("查询快照失败: %w", err)
		}
	}

	return nil, errors.New("快照不存在")
}

// ListSnapshots 获取指定 runID 的全部设备快照（s.db != nil 时与 DB 合并并以 DB 为准，避免内存缓存截断其余设备）
func (s *DefaultSnapshotStore) ListSnapshots(runID string) ([]*DeviceSnapshot, error) {
	merged := make(map[string]*DeviceSnapshot)

	s.mu.RLock()
	for k, snap := range s.memory {
		if snap.RunID == runID {
			merged[k] = snap
		}
	}
	s.mu.RUnlock()

	if db := s.db; db != nil {
		var records []models.BizSnapshot
		if err := db.Where("run_id = ?", runID).Order("id ASC").Find(&records).Error; err != nil {
			logger.Error("BizCompare", "-", "查询业务快照列表 DB 失败: runID=%s err=%v", runID, err)
			return nil, fmt.Errorf("查询快照列表失败: %w", err)
		}
		s.mu.Lock()
		for _, record := range records {
			snap := snapshotFromRecord(record)
			key := snapshotKey(snap.RunID, snap.DeviceIP, snap.Phase)
			merged[key] = snap
			s.memory[key] = snap
		}
		s.mu.Unlock()
	}

	results := make([]*DeviceSnapshot, 0, len(merged))
	for _, snap := range merged {
		results = append(results, snap)
	}
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("BizCompare", "-", "查询业务快照列表完成: runID=%s count=%d", runID, len(results))
	}
	return results, nil
}

// ListSnapshotsByPhase 获取指定 runID 与 phase 的全部设备快照
func (s *DefaultSnapshotStore) ListSnapshotsByPhase(runID, phase string) ([]*DeviceSnapshot, error) {
	phase = strings.TrimSpace(phase)
	merged := make(map[string]*DeviceSnapshot)

	s.mu.RLock()
	for k, snap := range s.memory {
		if snap.RunID == runID && strings.TrimSpace(snap.Phase) == phase {
			merged[k] = snap
		}
	}
	s.mu.RUnlock()

	if db := s.db; db != nil {
		var records []models.BizSnapshot
		if err := db.Where("run_id = ? AND phase = ?", runID, phase).Order("id ASC").Find(&records).Error; err != nil {
			logger.Error("BizCompare", "-", "查询阶段业务快照列表 DB 失败: runID=%s phase=%s err=%v", runID, phase, err)
			return nil, fmt.Errorf("查询阶段快照列表失败: %w", err)
		}
		s.mu.Lock()
		for _, record := range records {
			snap := snapshotFromRecord(record)
			key := snapshotKey(snap.RunID, snap.DeviceIP, snap.Phase)
			merged[key] = snap
			s.memory[key] = snap
		}
		s.mu.Unlock()
	}

	results := make([]*DeviceSnapshot, 0, len(merged))
	for _, snap := range merged {
		results = append(results, snap)
	}
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("BizCompare", "-", "查询阶段业务快照列表完成: runID=%s phase=%s count=%d", runID, phase, len(results))
	}
	return results, nil
}
