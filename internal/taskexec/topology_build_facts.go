package taskexec

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/normalize"
	"gorm.io/gorm"
)

// NormalizedFacts 标准化的事实数据
type NormalizedFacts struct {
	Devices           map[string]*DeviceInfo // key: DeviceIP
	LLDPNeighbors     []NormalizedLLDPNeighbor
	FDBEntries        []NormalizedFDBEntry
	ARPEntries        []NormalizedARPEntry
	AggregateGroups   map[string]*AggregateGroupInfo // key: DeviceIP|AggregateName
	AggregateMembers  map[string]string              // key: DeviceIP|MemberPort -> AggregateName
	Interfaces        map[string]*InterfaceInfo      // key: DeviceIP|InterfaceName
	DeviceByName      map[string]string              // key: NormalizedName -> DeviceIP
	DeviceByMgmtIP    map[string]string              // key: MgmtIP -> DeviceIP
	DeviceByChassisID map[string]string              // key: ChassisID -> DeviceIP
	ARPMACToDevice    map[string]string              // key: MAC -> DeviceIP
	ARPMACToIP        map[string]string              // key: MAC -> IP
}

// DeviceInfo 设备信息
type DeviceInfo struct {
	DeviceIP       string
	NormalizedName string
	ChassisID      string
	MgmtIP         string
	Hostname       string
	Vendor         string
	Model          string
	Role           string
}

// NormalizedLLDPNeighbor 标准化的 LLDP 邻居
type NormalizedLLDPNeighbor struct {
	DeviceIP        string
	LocalIf         string
	LocalLogicalIf  string
	NeighborName    string
	NeighborChassis string
	NeighborPort    string
	NeighborIP      string
	NeighborDesc    string
	CommandKey      string
	RawRefID        string
}

// NormalizedFDBEntry 标准化的 FDB 条目
type NormalizedFDBEntry struct {
	DeviceIP   string
	MACAddress string
	VLAN       int
	Interface  string
	Type       string
	CommandKey string
	RawRefID   string
}

// NormalizedARPEntry 标准化的 ARP 条目
type NormalizedARPEntry struct {
	DeviceIP   string
	IPAddress  string
	MACAddress string
	Interface  string
	Type       string
	CommandKey string
	RawRefID   string
}

// AggregateGroupInfo 聚合组信息
type AggregateGroupInfo struct {
	DeviceIP      string
	AggregateName string
	Mode          string
}

// InterfaceInfo 接口信息
type InterfaceInfo struct {
	DeviceIP      string
	InterfaceName string
	Status        string
	IsAggregate   bool
	AggregateID   string
}

// collectBuildInputs 收集构建输入
// 使用 Session 保证在同一连接上读取所有数据，确保读一致性
func (b *TopologyBuilder) collectBuildInputs(runID string) (*TopologyBuildInput, error) {
	input := &TopologyBuildInput{
		RunID: runID,
	}

	db := b.db.Session(&gorm.Session{})

	// 收集设备
	if err := db.Where("task_run_id = ?", runID).Find(&input.Devices).Error; err != nil {
		return nil, fmt.Errorf("查询设备失败: %w", err)
	}

	// 收集 LLDP 邻居
	if err := db.Where("task_run_id = ?", runID).Find(&input.LLDPNeighbors).Error; err != nil {
		return nil, fmt.Errorf("查询 LLDP 邻居失败: %w", err)
	}

	// 收集 FDB 条目
	if err := db.Where("task_run_id = ?", runID).Find(&input.FDBEntries).Error; err != nil {
		return nil, fmt.Errorf("查询 FDB 条目失败: %w", err)
	}

	// 收集 ARP 条目
	if err := db.Where("task_run_id = ?", runID).Find(&input.ARPEntries).Error; err != nil {
		return nil, fmt.Errorf("查询 ARP 条目失败: %w", err)
	}

	// 收集聚合成员
	if err := db.Where("task_run_id = ?", runID).Find(&input.AggMembers).Error; err != nil {
		return nil, fmt.Errorf("查询聚合成员失败: %w", err)
	}

	// 收集聚合组
	if err := db.Where("task_run_id = ?", runID).Find(&input.AggGroups).Error; err != nil {
		return nil, fmt.Errorf("查询聚合组失败: %w", err)
	}

	// 收集接口
	if err := db.Where("task_run_id = ?", runID).Find(&input.Interfaces).Error; err != nil {
		return nil, fmt.Errorf("查询接口失败: %w", err)
	}

	return input, nil
}

// createFactSnapshot 创建事实快照
func (b *TopologyBuilder) createFactSnapshot(input *TopologyBuildInput) TopologyFactSnapshot {
	snapshot := TopologyFactSnapshot{
		TaskRunID:   input.RunID,
		SnapshotAt:  time.Now(),
		DeviceCount: len(input.Devices),
		LLDPCount:   len(input.LLDPNeighbors),
		FDBCount:    len(input.FDBEntries),
		ARPCount:    len(input.ARPEntries),
		AggCount:    len(input.AggMembers),
		IfCount:     len(input.Interfaces),
	}

	// 计算事实哈希（排序后计算，保证稳定性；覆盖所有数据源）
	hash := sha256.New()

	// 设备排序后哈希
	deviceIPs := make([]string, 0, len(input.Devices))
	for _, d := range input.Devices {
		deviceIPs = append(deviceIPs, d.DeviceIP)
	}
	sort.Strings(deviceIPs)
	for _, ip := range deviceIPs {
		hash.Write([]byte("D:" + ip))
	}

	// LLDP排序后哈希
	lldpKeys := make([]string, 0, len(input.LLDPNeighbors))
	for _, l := range input.LLDPNeighbors {
		lldpKeys = append(lldpKeys, l.DeviceIP+"|"+l.LocalInterface+"|"+l.NeighborName)
	}
	sort.Strings(lldpKeys)
	for _, k := range lldpKeys {
		hash.Write([]byte("L:" + k))
	}

	// FDB排序后哈希
	fdbKeys := make([]string, 0, len(input.FDBEntries))
	for _, f := range input.FDBEntries {
		fdbKeys = append(fdbKeys, f.DeviceIP+"|"+f.Interface+"|"+f.MACAddress)
	}
	sort.Strings(fdbKeys)
	for _, k := range fdbKeys {
		hash.Write([]byte("F:" + k))
	}

	// ARP排序后哈希
	arpKeys := make([]string, 0, len(input.ARPEntries))
	for _, a := range input.ARPEntries {
		arpKeys = append(arpKeys, a.DeviceIP+"|"+a.IPAddress+"|"+a.MACAddress)
	}
	sort.Strings(arpKeys)
	for _, k := range arpKeys {
		hash.Write([]byte("A:" + k))
	}

	snapshot.FactHash = hex.EncodeToString(hash.Sum(nil))

	// 序列化构建配置
	if cfgBytes, err := json.Marshal(input.BuildConfig); err != nil {
		logger.Warn("TopologyBuilder", input.RunID, "序列化构建配置快照失败: %v", err)
	} else {
		snapshot.BuildConfigSnapshot = string(cfgBytes)
	}

	return snapshot
}

// normalizeFacts 标准化事实
func (b *TopologyBuilder) normalizeFacts(input *TopologyBuildInput) *NormalizedFacts {
	n := &NormalizedFacts{
		Devices:           make(map[string]*DeviceInfo),
		LLDPNeighbors:     make([]NormalizedLLDPNeighbor, 0, len(input.LLDPNeighbors)),
		FDBEntries:        make([]NormalizedFDBEntry, 0, len(input.FDBEntries)),
		ARPEntries:        make([]NormalizedARPEntry, 0, len(input.ARPEntries)),
		AggregateGroups:   make(map[string]*AggregateGroupInfo),
		AggregateMembers:  make(map[string]string),
		Interfaces:        make(map[string]*InterfaceInfo),
		DeviceByName:      make(map[string]string),
		DeviceByMgmtIP:    make(map[string]string),
		DeviceByChassisID: make(map[string]string),
		ARPMACToDevice:    make(map[string]string),
		ARPMACToIP:        make(map[string]string),
	}

	// 标准化设备
	for _, d := range input.Devices {
		info := &DeviceInfo{
			DeviceIP:       d.DeviceIP,
			NormalizedName: strings.ToLower(strings.TrimSpace(d.NormalizedName)),
			ChassisID:      strings.TrimSpace(d.ChassisID),
			MgmtIP:         strings.TrimSpace(d.MgmtIP),
			Hostname:       d.Hostname,
			Vendor:         d.Vendor,
			Model:          d.Model,
			Role:           d.Role,
		}
		n.Devices[d.DeviceIP] = info

		// 建立名称索引
		if info.NormalizedName != "" {
			n.DeviceByName[info.NormalizedName] = d.DeviceIP
		}
		// 建立 IP 映射（DeviceIP + MgmtIP）
		if d.DeviceIP != "" {
			n.DeviceByMgmtIP[d.DeviceIP] = d.DeviceIP
		}
		if info.MgmtIP != "" && info.MgmtIP != d.DeviceIP {
			n.DeviceByMgmtIP[info.MgmtIP] = d.DeviceIP
		}
		// 建立 ChassisID 索引
		if info.ChassisID != "" {
			n.DeviceByChassisID[info.ChassisID] = d.DeviceIP
		}
	}

	var droppedLLDP, droppedFDB, droppedARP, droppedIf int

	// 标准化 LLDP 邻居
	for _, l := range input.LLDPNeighbors {
		localIf := normalize.NormalizeInterfaceName(l.LocalInterface)
		if localIf == "" {
			droppedLLDP++
			continue
		}
		n.LLDPNeighbors = append(n.LLDPNeighbors, NormalizedLLDPNeighbor{
			DeviceIP:        l.DeviceIP,
			LocalIf:         localIf,
			NeighborName:    strings.TrimSpace(l.NeighborName),
			NeighborChassis: strings.TrimSpace(l.NeighborChassis),
			NeighborPort:    normalize.NormalizeInterfaceName(l.NeighborPort),
			NeighborIP:      strings.TrimSpace(l.NeighborIP),
			NeighborDesc:    strings.TrimSpace(l.NeighborDesc),
			CommandKey:      l.CommandKey,
			RawRefID:        l.RawRefID,
		})
	}

	// 标准化 FDB 条目
	for _, f := range input.FDBEntries {
		mac := normalizeMACAddress(f.MACAddress)
		if mac == "" {
			droppedFDB++
			continue
		}
		ifName := normalize.NormalizeInterfaceName(f.Interface)
		if ifName == "" {
			droppedFDB++
			continue
		}
		n.FDBEntries = append(n.FDBEntries, NormalizedFDBEntry{
			DeviceIP:   f.DeviceIP,
			MACAddress: mac,
			VLAN:       f.VLAN,
			Interface:  ifName,
			Type:       f.Type,
			CommandKey: f.CommandKey,
			RawRefID:   f.RawRefID,
		})
	}

	// 标准化 ARP 条目
	for _, a := range input.ARPEntries {
		mac := normalizeMACAddress(a.MACAddress)
		if mac == "" {
			droppedARP++
			continue
		}
		n.ARPEntries = append(n.ARPEntries, NormalizedARPEntry{
			DeviceIP:   a.DeviceIP,
			IPAddress:  strings.TrimSpace(a.IPAddress),
			MACAddress: mac,
			Interface:  normalize.NormalizeInterfaceName(a.Interface),
			Type:       a.Type,
			CommandKey: a.CommandKey,
			RawRefID:   a.RawRefID,
		})
	}

	// 建立聚合组索引
	for _, g := range input.AggGroups {
		key := g.DeviceIP + "|" + g.AggregateName
		n.AggregateGroups[key] = &AggregateGroupInfo{
			DeviceIP:      g.DeviceIP,
			AggregateName: g.AggregateName,
			Mode:          g.Mode,
		}
	}

	// 建立聚合成员索引
	for _, m := range input.AggMembers {
		key := m.DeviceIP + "|" + normalize.NormalizeInterfaceName(m.MemberPort)
		n.AggregateMembers[key] = m.AggregateName
	}

	// 建立接口索引
	for _, i := range input.Interfaces {
		ifName := normalize.NormalizeInterfaceName(i.InterfaceName)
		if ifName == "" {
			droppedIf++
			continue
		}
		key := i.DeviceIP + "|" + ifName
		n.Interfaces[key] = &InterfaceInfo{
			DeviceIP:      i.DeviceIP,
			InterfaceName: ifName,
			Status:        i.Status,
			IsAggregate:   i.IsAggregate,
			AggregateID:   i.AggregateID,
		}
	}

	if droppedLLDP > 0 || droppedFDB > 0 || droppedARP > 0 || droppedIf > 0 {
		logger.Warn("TopologyBuilder", input.RunID, "事实标准化丢弃无效记录: lldp=%d, fdb=%d, arp=%d, if=%d",
			droppedLLDP, droppedFDB, droppedARP, droppedIf)
	}

	// 建立 ARP MAC -> Device 映射（使用预计算索引，O(N) 复杂度）
	// 预计算: ChassisID 标准化 MAC -> DeviceIP 索引
	chassisMACIndex := make(map[string]string, len(n.Devices))
	for deviceIP, dev := range n.Devices {
		if mac := normalizeMACAddress(dev.ChassisID); mac != "" {
			chassisMACIndex[mac] = deviceIP
		}
	}

	for _, a := range n.ARPEntries {
		// 方式一: 通过 ChassisID MAC 匹配已知设备
		if deviceIP, ok := chassisMACIndex[a.MACAddress]; ok {
			n.ARPMACToDevice[a.MACAddress] = deviceIP
		}
		// 方式二: 通过 ARP IP 交叉匹配已知设备（补充 ChassisID 无法覆盖的场景）
		if _, alreadyMapped := n.ARPMACToDevice[a.MACAddress]; !alreadyMapped {
			if deviceIP, ok := n.DeviceByMgmtIP[a.IPAddress]; ok {
				n.ARPMACToDevice[a.MACAddress] = deviceIP
			}
		}
		n.ARPMACToIP[a.MACAddress] = a.IPAddress
	}

	return n
}
