package parser

import (
	"fmt"
	"strings"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/normalize"
)

func logMapperOutcome(mapper, method string, inCount, outCount, dropped, invalidVlan int) {
	if inCount > 0 && outCount == 0 {
		logger.Warn("ParserMapper", "-", "%s.%s 全部行被丢弃: in=%d out=%d dropped=%d invalidVlan=%d",
			mapper, method, inCount, outCount, dropped, invalidVlan)
		return
	}
	if (dropped > 0 || invalidVlan > 0) && (logger.IsDebugEnabled() || logger.IsVerboseEnabled()) {
		logger.Debug("ParserMapper", "-", "%s.%s 部分行丢弃或字段异常: in=%d out=%d dropped=%d invalidVlan=%d",
			mapper, method, inCount, outCount, dropped, invalidVlan)
	}
}

// HuaweiMapper 华为设备结果映射器
type HuaweiMapper struct{}

// NewHuaweiMapper 创建华为映射器
func NewHuaweiMapper() *HuaweiMapper {
	return &HuaweiMapper{}
}

// ToDeviceInfo 将version解析结果映射为设备身份信息
func (m *HuaweiMapper) ToDeviceInfo(rows []map[string]string) (*DeviceIdentity, error) {
	if len(rows) == 0 {
		return nil, fmt.Errorf("未找到版本数据")
	}

	// 合并所有行数据
	data := make(map[string]string)
	for _, row := range rows {
		for k, v := range row {
			if v != "" {
				data[k] = v
			}
		}
	}

	identity := &DeviceIdentity{
		Vendor:   "huawei",
		Model:    data["model"],
		Version:  data["version"],
		Hostname: data["hostname"],
	}

	return identity, nil
}

// ToInterfaces 将接口解析结果映射为接口信息
func (m *HuaweiMapper) ToInterfaces(rows []map[string]string) ([]InterfaceFact, error) {
	var interfaces []InterfaceFact
	droppedRows := 0

	for _, row := range rows {
		ifName := normalize.NormalizeInterfaceName(row["interface"])
		if ifName == "" {
			droppedRows++
			continue
		}

		iface := InterfaceFact{
			Name:     ifName,
			Status:   normalizeStatus(row["phy"]),
			Protocol: normalizeProtocol(row["protocol"]),
		}

		interfaces = append(interfaces, iface)
	}

	logMapperOutcome("HuaweiMapper", "ToInterfaces", len(rows), len(interfaces), droppedRows, 0)
	return interfaces, nil
}

// ToLLDP 将LLDP解析结果映射为邻居信息
func (m *HuaweiMapper) ToLLDP(rows []map[string]string) ([]LLDPFact, error) {
	var neighbors []LLDPFact

	// 临时存储，用于聚合同一接口的邻居信息
	type lldpInfo struct {
		LocalInterface  string
		NeighborName    string
		NeighborChassis string
		NeighborPort    string
		NeighborIP      string
		NeighborDesc    string
	}

	infoMap := make(map[string]*lldpInfo)
	var order []string
	currentIf := ""
	droppedRows := 0

	for _, row := range rows {
		if localIf := row["local_if"]; localIf != "" {
			normalizedIf := normalize.NormalizeInterfaceName(localIf)
			if _, ok := infoMap[normalizedIf]; !ok {
				infoMap[normalizedIf] = &lldpInfo{LocalInterface: normalizedIf}
				order = append(order, normalizedIf)
			}
			currentIf = normalizedIf
		}

		if currentIf == "" {
			droppedRows++
			continue
		}

		info := infoMap[currentIf]

		if v := row["neighbor_name"]; v != "" {
			info.NeighborName = normalize.NormalizeDeviceName(v)
		}
		if v := row["neighbor_port"]; v != "" {
			info.NeighborPort = normalize.NormalizeLLDPRemotePort(v)
		}
		if v := row["chassis_id"]; v != "" {
			info.NeighborChassis = v
		}
		if v := row["mgmt_ip"]; v != "" {
			info.NeighborIP = v
		}
	}

	// 转换为结果
	for _, ifName := range order {
		info := infoMap[ifName]
		if info.NeighborName == "" && info.NeighborChassis == "" {
			droppedRows++
			continue
		}
		neighbors = append(neighbors, LLDPFact{
			LocalInterface:  info.LocalInterface,
			NeighborName:    info.NeighborName,
			NeighborChassis: info.NeighborChassis,
			NeighborPort:    info.NeighborPort,
			NeighborIP:      info.NeighborIP,
			NeighborDesc:    info.NeighborDesc,
		})
	}

	logMapperOutcome("HuaweiMapper", "ToLLDP", len(rows), len(neighbors), droppedRows, 0)
	return neighbors, nil
}

// ToFDB 将MAC表解析结果映射为FDB信息
func (m *HuaweiMapper) ToFDB(rows []map[string]string) ([]FDBFact, error) {
	var entries []FDBFact
	droppedRows := 0
	invalidVlanCount := 0

	for _, row := range rows {
		mac := normalize.NormalizeMAC(row["mac"])
		if mac == "" {
			droppedRows++
			continue
		}

		vlan := 0
		if v := row["vlan"]; v != "" {
			if n, err := fmt.Sscanf(v, "%d", &vlan); n != 1 || err != nil {
				invalidVlanCount++
				vlan = 0
			}
		}

		ifName := normalize.NormalizeInterfaceName(row["interface"])
		if ifName == "" {
			droppedRows++
			continue
		}

		entry := FDBFact{
			MACAddress: mac,
			VLAN:       vlan,
			Interface:  ifName,
			Type:       normalizeFDBType(row["type"]),
		}

		entries = append(entries, entry)
	}

	logMapperOutcome("HuaweiMapper", "ToFDB", len(rows), len(entries), droppedRows, invalidVlanCount)
	return entries, nil
}

// ToARP 将ARP解析结果映射为ARP信息
func (m *HuaweiMapper) ToARP(rows []map[string]string) ([]ARPFact, error) {
	var entries []ARPFact
	droppedRows := 0

	for _, row := range rows {
		ip := row["ip"]
		if ip == "" {
			droppedRows++
			continue
		}

		mac := normalize.NormalizeMAC(row["mac"])
		ifName := normalize.NormalizeInterfaceName(row["interface"])

		entry := ARPFact{
			IPAddress:  ip,
			MACAddress: mac,
			Interface:  ifName,
			Type:       row["type"],
		}

		entries = append(entries, entry)
	}

	logMapperOutcome("HuaweiMapper", "ToARP", len(rows), len(entries), droppedRows, 0)
	return entries, nil
}

// ToAggregate 将聚合口解析结果映射为聚合信息
func (m *HuaweiMapper) ToAggregate(rows []map[string]string) ([]AggregateFact, error) {
	var aggregates []AggregateFact

	// 临时存储聚合组
	aggMap := make(map[string]*AggregateFact)

	var currentAgg string

	for _, row := range rows {
		// 检查是否是聚合组定义行
		if trunkID := row["trunk_id"]; trunkID != "" {
			aggName := normalize.NormalizeAggregateName("Eth-Trunk" + trunkID)
			if _, ok := aggMap[aggName]; !ok {
				aggMap[aggName] = &AggregateFact{
					AggregateName: aggName,
					Mode:          "static", // 华为默认static
					MemberPorts:   []string{},
				}
			}
			currentAgg = aggName

			// 检查是否有逗号分隔的成员端口列表（来自新解析器的聚合模式）
			if ifType := row["if_type"]; ifType != "" {
				ifTypes := strings.Split(ifType, ",")
				ifNums := strings.Split(row["if_num"], ",")
				for i, t := range ifTypes {
					if i < len(ifNums) {
						memberPort := normalize.NormalizeInterfaceName(t + ifNums[i])
						aggMap[currentAgg].MemberPorts = append(aggMap[currentAgg].MemberPorts, memberPort)
					}
				}
			}
			continue
		}

		// 成员端口行（来自 TextFSM 的逐行模式）
		if ifType := row["if_type"]; ifType != "" && currentAgg != "" {
			ifNum := row["if_num"]
			memberPort := normalize.NormalizeInterfaceName(ifType + ifNum)
			aggMap[currentAgg].MemberPorts = append(aggMap[currentAgg].MemberPorts, memberPort)
		}
	}

	// 转换为结果
	for _, agg := range aggMap {
		aggregates = append(aggregates, *agg)
	}

	return aggregates, nil
}

// H3CMapper H3C设备结果映射器
type H3CMapper struct {
	HuaweiMapper // 继承华为实现，大部分逻辑相同
}

// NewH3CMapper 创建H3C映射器
func NewH3CMapper() *H3CMapper {
	return &H3CMapper{
		HuaweiMapper: *NewHuaweiMapper(),
	}
}

// ToDeviceInfo 重写设备信息映射
func (m *H3CMapper) ToDeviceInfo(rows []map[string]string) (*DeviceIdentity, error) {
	identity, err := m.HuaweiMapper.ToDeviceInfo(rows)
	if err != nil {
		return nil, err
	}
	identity.Vendor = "h3c"
	return identity, nil
}

// CiscoMapper Cisco设备结果映射器
type CiscoMapper struct{}

// NewCiscoMapper 创建Cisco映射器
func NewCiscoMapper() *CiscoMapper {
	return &CiscoMapper{}
}

// ToDeviceInfo 将version解析结果映射为设备身份信息
func (m *CiscoMapper) ToDeviceInfo(rows []map[string]string) (*DeviceIdentity, error) {
	if len(rows) == 0 {
		return nil, fmt.Errorf("no version data found")
	}

	data := make(map[string]string)
	for _, row := range rows {
		for k, v := range row {
			if v != "" {
				data[k] = v
			}
		}
	}

	return &DeviceIdentity{
		Vendor:   "cisco",
		Model:    data["model"],
		Version:  data["version"],
		Hostname: data["hostname"],
	}, nil
}

// ToInterfaces 将接口解析结果映射为接口信息
func (m *CiscoMapper) ToInterfaces(rows []map[string]string) ([]InterfaceFact, error) {
	var interfaces []InterfaceFact
	droppedRows := 0

	for _, row := range rows {
		ifName := normalize.NormalizeInterfaceName(row["interface"])
		if ifName == "" {
			droppedRows++
			continue
		}

		iface := InterfaceFact{
			Name:    ifName,
			Status:  normalizeCiscoStatus(row["status"]),
			VLAN:    row["vlan"],
			IsTrunk: strings.Contains(row["vlan"], "trunk"),
		}

		interfaces = append(interfaces, iface)
	}

	logMapperOutcome("CiscoMapper", "ToInterfaces", len(rows), len(interfaces), droppedRows, 0)
	return interfaces, nil
}

// ToLLDP 将LLDP解析结果映射为邻居信息
func (m *CiscoMapper) ToLLDP(rows []map[string]string) ([]LLDPFact, error) {
	var neighbors []LLDPFact

	type lldpInfo struct {
		LocalInterface  string
		NeighborName    string
		NeighborChassis string
		NeighborPort    string
		NeighborIP      string
	}

	infoMap := make(map[string]*lldpInfo)
	var order []string
	currentIf := ""
	droppedRows := 0

	for _, row := range rows {
		if localIf := row["local_if"]; localIf != "" {
			normalizedIf := normalize.NormalizeInterfaceName(localIf)
			if _, ok := infoMap[normalizedIf]; !ok {
				infoMap[normalizedIf] = &lldpInfo{LocalInterface: normalizedIf}
				order = append(order, normalizedIf)
			}
			currentIf = normalizedIf
		}

		if currentIf == "" {
			droppedRows++
			continue
		}

		info := infoMap[currentIf]

		if v := row["neighbor_name"]; v != "" {
			info.NeighborName = normalize.NormalizeDeviceName(v)
		}
		if v := row["neighbor_port"]; v != "" {
			info.NeighborPort = normalize.NormalizeLLDPRemotePort(v)
		}
		if v := row["chassis_id"]; v != "" {
			info.NeighborChassis = v
		}
		if v := row["neighbor_ip"]; v != "" {
			info.NeighborIP = v
		}
	}

	for _, ifName := range order {
		info := infoMap[ifName]
		if info.NeighborName == "" && info.NeighborChassis == "" {
			droppedRows++
			continue
		}
		neighbors = append(neighbors, LLDPFact{
			LocalInterface:  info.LocalInterface,
			NeighborName:    info.NeighborName,
			NeighborChassis: info.NeighborChassis,
			NeighborPort:    info.NeighborPort,
			NeighborIP:      info.NeighborIP,
		})
	}

	logMapperOutcome("CiscoMapper", "ToLLDP", len(rows), len(neighbors), droppedRows, 0)
	return neighbors, nil
}

// ToFDB 将MAC表解析结果映射为FDB信息
func (m *CiscoMapper) ToFDB(rows []map[string]string) ([]FDBFact, error) {
	var entries []FDBFact
	droppedRows := 0
	invalidVlanCount := 0

	for _, row := range rows {
		mac := normalize.NormalizeMAC(row["mac"])
		if mac == "" {
			droppedRows++
			continue
		}

		vlan := 0
		if v := row["vlan"]; v != "" && v != "All" {
			if n, err := fmt.Sscanf(v, "%d", &vlan); n != 1 || err != nil {
				invalidVlanCount++
				vlan = 0
			}
		}

		ifName := normalize.NormalizeInterfaceName(row["interface"])

		entry := FDBFact{
			MACAddress: mac,
			VLAN:       vlan,
			Interface:  ifName,
			Type:       normalizeFDBType(row["type"]),
		}

		entries = append(entries, entry)
	}

	logMapperOutcome("CiscoMapper", "ToFDB", len(rows), len(entries), droppedRows, invalidVlanCount)
	return entries, nil
}

// ToARP 将ARP解析结果映射为ARP信息
func (m *CiscoMapper) ToARP(rows []map[string]string) ([]ARPFact, error) {
	// Cisco ARP格式与华为类似
	var entries []ARPFact
	droppedRows := 0

	for _, row := range rows {
		ip := row["ip"]
		if ip == "" {
			droppedRows++
			continue
		}

		mac := normalize.NormalizeMAC(row["mac"])
		ifName := normalize.NormalizeInterfaceName(row["interface"])

		entry := ARPFact{
			IPAddress:  ip,
			MACAddress: mac,
			Interface:  ifName,
			Type:       row["type"],
		}

		entries = append(entries, entry)
	}

	logMapperOutcome("CiscoMapper", "ToARP", len(rows), len(entries), droppedRows, 0)
	return entries, nil
}

// ToAggregate 将聚合口解析结果映射为聚合信息
func (m *CiscoMapper) ToAggregate(rows []map[string]string) ([]AggregateFact, error) {
	var aggregates []AggregateFact

	// 兼容 cisco.json（aggregate_id/members/mode）与历史字段（port_channel/member/protocol）
	aggMap := make(map[string]*AggregateFact)
	var order []string

	for _, row := range rows {
		po := strings.TrimSpace(row["aggregate_id"])
		if po == "" {
			po = strings.TrimSpace(row["port_channel"])
		}
		if po == "" {
			continue
		}

		aggName := normalize.NormalizeAggregateName(po)
		if !strings.HasPrefix(aggName, "Po") {
			aggName = normalize.NormalizeAggregateName("Port-channel" + po)
		}

		mode := strings.TrimSpace(row["mode"])
		if mode == "" {
			mode = strings.TrimSpace(row["protocol"])
		}

		if _, ok := aggMap[aggName]; !ok {
			aggMap[aggName] = &AggregateFact{
				AggregateName: aggName,
				Mode:          mode, // PAgP, LACP, ON, Active, Passive 等
				MemberPorts:   []string{},
			}
			order = append(order, aggName)
		} else if aggMap[aggName].Mode == "" && mode != "" {
			aggMap[aggName].Mode = mode
		}

		addMember := func(raw string) {
			raw = strings.TrimSpace(raw)
			if raw == "" {
				return
			}
			// 兼容 Cisco EtherChannel 端口状态标记如 Gi0/1(P)
			if idx := strings.Index(raw, "("); idx > 0 {
				raw = strings.TrimSpace(raw[:idx])
			}
			memberPort := normalize.NormalizeInterfaceName(raw)
			if memberPort == "" {
				return
			}
			for _, existing := range aggMap[aggName].MemberPorts {
				if existing == memberPort {
					return
				}
			}
			aggMap[aggName].MemberPorts = append(aggMap[aggName].MemberPorts, memberPort)
		}

		if members := strings.TrimSpace(row["members"]); members != "" {
			tokens := strings.FieldsFunc(members, func(r rune) bool {
				return r == ',' || r == ';' || r == ' ' || r == '\t'
			})
			for _, tok := range tokens {
				addMember(tok)
			}
		}

		if member := strings.TrimSpace(row["member"]); member != "" {
			addMember(member)
		}
	}

	for _, name := range order {
		aggregates = append(aggregates, *aggMap[name])
	}

	return aggregates, nil
}

// 辅助函数

func normalizeStatus(status string) string {
	status = strings.ToLower(strings.TrimSpace(status))
	switch status {
	case "up", "up(up)":
		return "up"
	case "down", "down(down)", "down(*)":
		return "down"
	case "administratively down", "*down":
		return "admin_down"
	default:
		return status
	}
}

func normalizeProtocol(protocol string) string {
	protocol = strings.ToLower(strings.TrimSpace(protocol))
	switch protocol {
	case "up", "up(up)":
		return "up"
	case "down", "down(down)":
		return "down"
	default:
		return protocol
	}
}

func normalizeFDBType(t string) string {
	t = strings.ToLower(strings.TrimSpace(t))
	switch t {
	case "dynamic", "learned", "d":
		return "dynamic"
	case "static", "s":
		return "static"
	default:
		return t
	}
}

func normalizeCiscoStatus(status string) string {
	status = strings.ToLower(strings.TrimSpace(status))
	switch status {
	case "connected", "up":
		return "up"
	case "notconnect", "down":
		return "down"
	case "disabled", "err-disabled":
		return "admin_down"
	default:
		return status
	}
}

// DefaultMapper 通用/未知厂商结果映射器（保留原始传入的 vendor，不篡改为 huawei）
type DefaultMapper struct {
	vendor string
}

// NewDefaultMapper 创建通用映射器
func NewDefaultMapper(vendor string) *DefaultMapper {
	return &DefaultMapper{vendor: vendor}
}

// ToDeviceInfo 将 version 解析结果映射为设备身份信息
func (m *DefaultMapper) ToDeviceInfo(rows []map[string]string) (*DeviceIdentity, error) {
	if len(rows) == 0 {
		return &DeviceIdentity{Vendor: m.vendor}, nil
	}
	data := make(map[string]string)
	for _, row := range rows {
		for k, v := range row {
			if v != "" {
				data[k] = v
			}
		}
	}
	identity := &DeviceIdentity{
		Vendor:   m.vendor,
		Model:    data["model"],
		Version:  data["version"],
		Hostname: data["hostname"],
	}
	return identity, nil
}

// ToInterfaces 映射接口
func (m *DefaultMapper) ToInterfaces(rows []map[string]string) ([]InterfaceFact, error) {
	return NewHuaweiMapper().ToInterfaces(rows)
}

// ToLLDP 映射LLDP
func (m *DefaultMapper) ToLLDP(rows []map[string]string) ([]LLDPFact, error) {
	return NewHuaweiMapper().ToLLDP(rows)
}

// ToARP 映射ARP
func (m *DefaultMapper) ToARP(rows []map[string]string) ([]ARPFact, error) {
	return NewHuaweiMapper().ToARP(rows)
}

// ToFDB 映射FDB
func (m *DefaultMapper) ToFDB(rows []map[string]string) ([]FDBFact, error) {
	return NewHuaweiMapper().ToFDB(rows)
}

// ToAggregate 映射聚合
func (m *DefaultMapper) ToAggregate(rows []map[string]string) ([]AggregateFact, error) {
	return NewHuaweiMapper().ToAggregate(rows)
}

// GetMapper 根据厂商获取对应的映射器
func GetMapper(vendor string) ResultMapper {
	v := strings.ToLower(strings.TrimSpace(vendor))
	switch v {
	case "h3c":
		return NewH3CMapper()
	case "cisco":
		return NewCiscoMapper()
	case "huawei":
		return NewHuaweiMapper()
	default:
		if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
			logger.Debug("ParserMapper", "-", "未识别厂商，回退至 DefaultMapper: vendor=%q", vendor)
		}
		return NewDefaultMapper(vendor)
	}
}
