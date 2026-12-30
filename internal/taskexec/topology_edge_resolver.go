package taskexec

import (
	"fmt"
	"strings"

	"github.com/NetWeaverGo/core/internal/logger"
)

// buildLLDPCandidates 构建 LLDP 候选边
func (b *TopologyBuilder) buildLLDPCandidates(n *NormalizedFacts) []*TopologyEdgeCandidate {
	candidates := make([]*TopologyEdgeCandidate, 0)
	candidateMap := make(map[string]*TopologyEdgeCandidate) // 用于合并双向 LLDP

	for _, lldp := range n.LLDPNeighbors {
		// 解析远端设备
		remoteDevice, resolutionSource := b.resolveLLDPPeer(lldp, n)

		// 解析逻辑接口
		localLogicalIf := b.resolveAggregateInterface(n, lldp.DeviceIP, lldp.LocalIf)
		remoteIf := lldp.NeighborPort
		if remoteIf == "" {
			remoteIf = "unknown"
		}
		remoteLogicalIf := b.resolveAggregateInterface(n, remoteDevice, remoteIf)

		// 构建候选键
		candidateKey := b.buildCandidateKey(lldp.DeviceIP, localLogicalIf, lldp.LocalIf, remoteDevice, remoteLogicalIf, remoteIf)

		// 计算评分
		score := b.scoreLLDPCandidate(lldp, remoteDevice, resolutionSource, localLogicalIf, remoteLogicalIf, n)

		sourceType := "lldp"
		if strings.Contains(strings.ToLower(lldp.CommandKey), "cdp") {
			sourceType = "cdp"
		}

		// 构建证据
		evidence := EdgeEvidence{
			Type:       sourceType,
			Source:     sourceType,
			DeviceID:   lldp.DeviceIP,
			Command:    chooseValue(lldp.CommandKey, sourceType+"_neighbor"),
			RawRefID:   lldp.RawRefID,
			LocalIf:    lldp.LocalIf,
			RemoteName: lldp.NeighborName,
			RemoteIf:   remoteIf,
			RemoteMAC:  lldp.NeighborChassis,
			RemoteIP:   lldp.NeighborIP,
			Summary:    fmt.Sprintf("%s %s -> %s(%s)", strings.ToUpper(sourceType), chooseValue(localLogicalIf, lldp.LocalIf), lldp.NeighborName, chooseValue(remoteLogicalIf, remoteIf)),
		}

		// 检查是否已有相同候选（双向 LLDP/CDP）
		if existing, ok := candidateMap[candidateKey]; ok {
			// 合并证据
			existing.EvidenceRefs = append(existing.EvidenceRefs, evidence)
			// 更新特征
			feat := sourceType + "_bidirectional"
			existing.Features = appendUniqueStrings(existing.Features, feat)
			if sourceType == "cdp" {
				existing.Features = appendUniqueStrings(existing.Features, "cdp")
			}
			// 更新评分 - 标记为双向
			existing.score.LLDPScore.Bidirectional = true
			existing.score.TotalScore = b.recalculateLLDPScore(existing.score)
			existing.TotalScore = existing.score.TotalScore
		} else {
			// 创建新候选
			feat := sourceType + "_single_side"
			features := []string{feat}
			if sourceType == "cdp" {
				features = appendUniqueStrings(features, "cdp")
			}
			if localLogicalIf != "" || remoteLogicalIf != "" {
				features = appendUniqueStrings(features, "aggregate_mapped")
			}

			localDevID := lldp.DeviceIP
			if dev := n.Devices[lldp.DeviceIP]; dev != nil && dev.DeviceIP != "" {
				localDevID = dev.DeviceIP
			}
			candidate := &TopologyEdgeCandidate{
				TaskRunID:    localDevID + "_" + lldp.LocalIf + "_" + remoteDevice, // 临时 ID
				CandidateID:  makeTaskEdgeID(),
				ADeviceID:    lldp.DeviceIP,
				AIf:          lldp.LocalIf,
				LogicalAIf:   localLogicalIf,
				BDeviceID:    remoteDevice,
				BIf:          remoteIf,
				LogicalBIf:   remoteLogicalIf,
				EdgeType:     "physical",
				Source:       "lldp",
				Status:       "pending",
				TotalScore:   score.TotalScore,
				Features:     features,
				EvidenceRefs: []EdgeEvidence{evidence},
				score:        score,
			}
			candidates = append(candidates, candidate)
			candidateMap[candidateKey] = candidate
		}
	}

	return candidates
}

// recalculateLLDPScore 重新计算 LLDP 评分
func (b *TopologyBuilder) recalculateLLDPScore(score ScoreBreakdown) float64 {
	total := score.LLDPScore.BaseScore +
		score.LLDPScore.IPMatch +
		score.LLDPScore.NameMatch +
		score.LLDPScore.ChassisMatch +
		score.LLDPScore.RemoteIfPresent +
		score.AggregateScore.AggregateModeScore

	// 双向加分：使用常量计算双向确认加分值
	if score.LLDPScore.Bidirectional {
		total += wLLDPBidirectionalBonus
	}

	return total
}

// resolveLLDPPeer 解析 LLDP 对端设备
// 穿透式匹配：IP → ChassisID → Name，任一维度匹配失败不中断
func (b *TopologyBuilder) resolveLLDPPeer(lldp NormalizedLLDPNeighbor, n *NormalizedFacts) (string, string) {
	// 1. 优先尝试 NeighborIP 匹配（依赖 DeviceIP 已入库 DeviceByMgmtIP）
	if lldp.NeighborIP != "" {
		if deviceIP, ok := n.DeviceByMgmtIP[lldp.NeighborIP]; ok {
			logger.Verbose("TopologyBuilder", lldp.DeviceIP,
				"resolveLLDPPeer: localIf=%s, neighborIP=%s → matched via neighbor_ip → deviceIP=%s",
				lldp.LocalIf, lldp.NeighborIP, deviceIP)
			return deviceIP, "neighbor_ip"
		}
		// ⚠ 不要在这里 return！继续尝试其他维度
	}

	// 2. 其次尝试 ChassisID 匹配（硬件 MAC 比设备名更可靠）
	if lldp.NeighborChassis != "" {
		if deviceIP, ok := n.DeviceByChassisID[lldp.NeighborChassis]; ok {
			logger.Verbose("TopologyBuilder", lldp.DeviceIP,
				"resolveLLDPPeer: localIf=%s, neighborChassis=%s → matched via chassis_id → deviceIP=%s",
				lldp.LocalIf, lldp.NeighborChassis, deviceIP)
			return deviceIP, "chassis_id"
		}
	}

	// 3. 最后尝试 NeighborName 匹配
	if lldp.NeighborName != "" {
		normalizedName := strings.ToLower(strings.TrimSpace(lldp.NeighborName))
		if deviceIP, ok := n.DeviceByName[normalizedName]; ok {
			logger.Verbose("TopologyBuilder", lldp.DeviceIP,
				"resolveLLDPPeer: localIf=%s, neighborName=%s → matched via neighbor_name → deviceIP=%s",
				lldp.LocalIf, lldp.NeighborName, deviceIP)
			return deviceIP, "neighbor_name"
		}
	}

	// 4. 全部匹配失败 → 标记为未管设备 (Unmanaged Node)
	//    优先使用 IP 作为占位标识，其次 ChassisID，最后拼接 DeviceIP+LocalIf
	fallbackID := lldp.NeighborIP
	if fallbackID == "" {
		fallbackID = lldp.NeighborChassis
	}
	if fallbackID == "" {
		fallbackID = lldp.DeviceIP + ":" + lldp.LocalIf
	}
	logger.Verbose("TopologyBuilder", lldp.DeviceIP,
		"resolveLLDPPeer: localIf=%s, neighborIP=%s, neighborChassis=%s, neighborName=%s → no match → unmanaged:%s",
		lldp.LocalIf, lldp.NeighborIP, lldp.NeighborChassis, lldp.NeighborName, fallbackID)
	return "unmanaged:" + fallbackID, "unknown_peer"
}

// scoreLLDPCandidate 计算 LLDP 候选评分
func (b *TopologyBuilder) scoreLLDPCandidate(lldp NormalizedLLDPNeighbor, remoteDevice, resolutionSource, localLogicalIf, remoteLogicalIf string, n *NormalizedFacts) ScoreBreakdown {
	score := ScoreBreakdown{Version: "1.0"}

	// 基础分
	if resolutionSource == "neighbor_ip" || resolutionSource == "neighbor_name" || resolutionSource == "chassis_id" {
		score.LLDPScore.BaseScore = wLLDPBaseSingleSide
	} else {
		score.LLDPScore.BaseScore = wLLDPBaseSingleSide * 0.8 // 未知对端降权
	}

	score.LLDPScore.ResolutionSource = resolutionSource

	// IP 匹配加分
	if lldp.NeighborIP != "" && resolutionSource == "neighbor_ip" {
		score.LLDPScore.IPMatch = wLLDPIPMatch
	}

	// 名称匹配加分
	if lldp.NeighborName != "" && resolutionSource == "neighbor_name" {
		score.LLDPScore.NameMatch = wLLDPNameMatch
	}

	// Chassis 匹配加分
	if lldp.NeighborChassis != "" {
		if _, ok := n.DeviceByChassisID[lldp.NeighborChassis]; ok {
			score.LLDPScore.ChassisMatch = wLLDPChassisMatch
		}
	}

	// 远端接口存在加分
	if lldp.NeighborPort != "" {
		score.LLDPScore.RemoteIfPresent = wLLDPRemoteIfPresent
	}

	// 聚合接口加分
	if localLogicalIf != "" || remoteLogicalIf != "" {
		score.AggregateScore.IsAggregateLink = true
		score.AggregateScore.AggregateModeScore = wAggLACPModeBonus
	}

	// 计算总分
	score.TotalScore = score.LLDPScore.BaseScore +
		score.LLDPScore.IPMatch +
		score.LLDPScore.NameMatch +
		score.LLDPScore.ChassisMatch +
		score.LLDPScore.RemoteIfPresent +
		score.AggregateScore.AggregateModeScore

	// 计算置信度
	score.Confidence = score.TotalScore / 100.0
	if score.Confidence > 1.0 {
		score.Confidence = 1.0
	}

	return score
}

// buildFDBARPCandidates 构建 FDB/ARP 推断候选
func (b *TopologyBuilder) buildFDBARPCandidates(n *NormalizedFacts) []*TopologyEdgeCandidate {
	candidates := make([]*TopologyEdgeCandidate, 0)
	candidateMap := make(map[string]*TopologyEdgeCandidate)

	// 按 (DeviceIP, Interface) 分组 FDB 条目
	type fdbGroup struct {
		macs       []string
		vlans      map[int]bool
		types      map[string]bool
		rawRefIDs  []string
		commandKey string
	}
	fdbGroups := make(map[string]*fdbGroup)

	for _, fdb := range n.FDBEntries {
		key := fdb.DeviceIP + "|" + fdb.Interface
		if _, ok := fdbGroups[key]; !ok {
			fdbGroups[key] = &fdbGroup{
				vlans: make(map[int]bool),
				types: make(map[string]bool),
			}
		}
		g := fdbGroups[key]
		g.macs = appendUniqueStrings(g.macs, fdb.MACAddress)
		g.vlans[fdb.VLAN] = true
		g.types[fdb.Type] = true
		g.rawRefIDs = append(g.rawRefIDs, fdb.RawRefID)
		g.commandKey = fdb.CommandKey
	}

	// 为每个 FDB 组生成候选
	for endpointKey, g := range fdbGroups {
		parts := strings.SplitN(endpointKey, "|", 2)
		if len(parts) != 2 {
			continue
		}
		deviceIP, localIf := parts[0], parts[1]

		// 解析逻辑接口
		localLogicalIf := b.resolveAggregateInterface(n, deviceIP, localIf)

		// 统计候选对端（同时收集MAC信息）
		candidatePeers := make(map[string]int)         // remoteDevice -> count
		candidatePeerMACs := make(map[string][]string) // remoteDevice -> []mac
		for _, mac := range g.macs {
			remoteDevice, _, _, resolvedMAC := b.resolveFDBRemoteEndpoint(deviceIP, mac, n)
			if remoteDevice != "" && remoteDevice != deviceIP {
				candidatePeers[remoteDevice]++
				if resolvedMAC != "" {
					candidatePeerMACs[remoteDevice] = append(candidatePeerMACs[remoteDevice], resolvedMAC)
				}
			}
		}

		// 如果候选对端过多，跳过
		if len(candidatePeers) > b.config.MaxInferenceCandidates {
			if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
				logger.Debug("TopologyBuilder", deviceIP, "端口 FDB/ARP 候选对端超过上限，跳过推断: if=%s, candidates=%d, limit=%d",
					localIf, len(candidatePeers), b.config.MaxInferenceCandidates)
			}
			continue
		}

		// 为每个候选对端生成候选边
		for remoteDevice, macCount := range candidatePeers {
			remoteKind := b.classifyEndpoint(remoteDevice, n)
			remoteIP := ""
			for _, mac := range g.macs {
				if ip, ok := n.ARPMACToIP[mac]; ok {
					remoteIP = ip
					break
				}
			}

			remoteIf := "unknown"
			if strings.HasPrefix(remoteDevice, "endpoint:") || strings.HasPrefix(remoteDevice, "server:") || strings.HasPrefix(remoteDevice, "terminal:") {
				remoteIf = "access"
			}

			// 计算评分
			score := b.scoreFDBARPCandidate(remoteKind, macCount, localLogicalIf != "", remoteIP != "", g.vlans, g.types)

			// 构建候选键
			candidateKey := b.buildCandidateKey(deviceIP, localLogicalIf, localIf, remoteDevice, "", remoteIf)

			// 构建证据（保留MAC信息）
			macList := candidatePeerMACs[remoteDevice]
			evidence := EdgeEvidence{
				Type:       "fdb_arp",
				Source:     "fdb",
				DeviceID:   deviceIP,
				Command:    chooseValue(g.commandKey, "arp_all"),
				RawRefID:   strings.Join(g.rawRefIDs, ","),
				LocalIf:    localIf,
				RemoteName: remoteDevice,
				RemoteIf:   remoteIf,
				RemoteMAC:  strings.Join(macList, ","), // 保留所有MAC
				RemoteIP:   remoteIP,
				Summary:    fmt.Sprintf("FDB/ARP 推断 %s -> %s via %s, macs=%d, kind=%s", deviceIP, remoteDevice, chooseValue(localLogicalIf, localIf), macCount, remoteKind),
			}

			// 检查是否已有相同候选
			if existing, ok := candidateMap[candidateKey]; ok {
				existing.EvidenceRefs = append(existing.EvidenceRefs, evidence)
				// 更新评分
				existing.score.FDBARPScore.MACCount += macCount
				existing.score.FDBARPScore.MACCountScore = float64(existing.score.FDBARPScore.MACCount) * wFDBMACCountFactor
				existing.score.TotalScore = b.recalculateFDBARPScore(existing.score)
				existing.TotalScore = existing.score.TotalScore
			} else {
				features := []string{"fdb_arp_inference"}
				if localLogicalIf != "" {
					features = appendUniqueStrings(features, "aggregate_mapped")
				}

				candidate := &TopologyEdgeCandidate{
					CandidateID:  makeTaskEdgeID(),
					ADeviceID:    deviceIP,
					AIf:          localIf,
					LogicalAIf:   localLogicalIf,
					BDeviceID:    remoteDevice,
					BIf:          remoteIf,
					LogicalBIf:   "",
					EdgeType:     "physical",
					Source:       "fdb_arp",
					Status:       "pending",
					TotalScore:   score.TotalScore,
					Features:     features,
					EvidenceRefs: []EdgeEvidence{evidence},
					BDeviceMACs:  macList,
					score:        score,
				}
				candidates = append(candidates, candidate)
				candidateMap[candidateKey] = candidate
			}
		}
	}

	return candidates
}

// recalculateFDBARPScore 重新计算 FDB/ARP 评分
func (b *TopologyBuilder) recalculateFDBARPScore(score ScoreBreakdown) float64 {
	return score.FDBARPScore.BaseScore +
		score.FDBARPScore.MACCountScore +
		score.FDBARPScore.EndpointScore +
		score.FDBARPScore.VLANScore +
		score.FDBARPScore.LogicalIfScore +
		score.FDBARPScore.RemoteIPScore
}

// resolveFDBRemoteEndpoint 解析 FDB 远端端点
// 返回值: (节点标识, 节点类型, IP地址, MAC地址)
// 混合标识方案：使用IP作为节点标识，同时返回MAC用于追溯
func (b *TopologyBuilder) resolveFDBRemoteEndpoint(deviceIP, mac string, n *NormalizedFacts) (nodeID, kind, ip, resolvedMAC string) {
	// 检查 MAC 是否属于已知设备
	if deviceIP, ok := n.ARPMACToDevice[mac]; ok {
		return deviceIP, "device", "", mac
	}

	// 检查 MAC 是否有 ARP 记录（有IP的端点统一标记为 endpoint）
	if ip, ok := n.ARPMACToIP[mac]; ok {
		// 使用IP作为标识，统一归类为 endpoint（不再根据IP前缀猜测类型）
		return "endpoint:" + ip, "endpoint", ip, mac
	}

	// 未知 MAC - 仍使用MAC作为标识（因为没有IP）
	return "unknown:" + mac, "unknown", "", mac
}

// classifyEndpoint 分类端点类型
func (b *TopologyBuilder) classifyEndpoint(remoteDevice string, n *NormalizedFacts) string {
	if _, ok := n.Devices[remoteDevice]; ok {
		return "device"
	}
	if strings.HasPrefix(remoteDevice, "endpoint:") {
		return "endpoint"
	}
	// 兼容旧格式 server:/terminal: 前缀
	if strings.HasPrefix(remoteDevice, "server:") || strings.HasPrefix(remoteDevice, "terminal:") {
		return "endpoint"
	}
	return "unknown"
}

// scoreFDBARPCandidate 计算 FDB/ARP 候选评分
func (b *TopologyBuilder) scoreFDBARPCandidate(remoteKind string, macCount int, hasLogicalIf, hasRemoteIP bool, vlans map[int]bool, types map[string]bool) ScoreBreakdown {
	score := ScoreBreakdown{Version: "1.0"}

	// 基础分
	score.FDBARPScore.BaseScore = wFDBBaseScore

	// MAC 数量评分
	score.FDBARPScore.MACCount = macCount
	score.FDBARPScore.MACCountScore = float64(macCount) * wFDBMACCountFactor

	// 端点类型评分
	score.FDBARPScore.EndpointKind = remoteKind
	switch remoteKind {
	case "device":
		score.FDBARPScore.EndpointScore = wFDBDeviceBonus
	case "endpoint":
		score.FDBARPScore.EndpointScore = wFDBEndpointBonus
	default: // unknown
		score.FDBARPScore.EndpointScore = wFDBUnknownBonus
	}

	// VLAN 一致性
	if len(vlans) == 1 {
		score.FDBARPScore.VLANConsistent = true
		score.FDBARPScore.VLANScore = wFDBVLANBonus
	}

	// 聚合接口加分
	if hasLogicalIf {
		score.FDBARPScore.HasLogicalIf = true
		score.FDBARPScore.LogicalIfScore = wFDBLogicalIfBonus
	}

	// 远端 IP 加分
	if hasRemoteIP {
		score.FDBARPScore.HasRemoteIP = true
		score.FDBARPScore.RemoteIPScore = wFDBRemoteIPBonus
	}

	// 计算总分
	score.TotalScore = score.FDBARPScore.BaseScore +
		score.FDBARPScore.MACCountScore +
		score.FDBARPScore.EndpointScore +
		score.FDBARPScore.VLANScore +
		score.FDBARPScore.LogicalIfScore +
		score.FDBARPScore.RemoteIPScore

	// 计算置信度
	score.Confidence = score.TotalScore / 100.0
	if score.Confidence > 0.95 {
		score.Confidence = 0.95
	}
	if score.Confidence < 0.35 {
		score.Confidence = 0.35
	}

	return score
}
