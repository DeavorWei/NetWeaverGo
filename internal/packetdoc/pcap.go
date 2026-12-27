package packetdoc

import (
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"math/bits"
)

// 解析安全边界：防止超大文件/超大帧/无上限帧数拖垮内存。
const (
	// MaxPcapFileBytes 允许导入的抓包文件最大字节数（32 MiB）。
	MaxPcapFileBytes = 32 << 20
	// DefaultMaxPcapFrames maxFrames 非正时的默认帧数上限。
	DefaultMaxPcapFrames = 500
	// HardMaxPcapFrames 硬性帧数上限。
	HardMaxPcapFrames = 2000
	// MaxPcapFrameBytes 单帧数据最大字节数。
	MaxPcapFrameBytes = 65536
)

// errPcapFrameTooLarge 表示单帧捕获数据长度超过 MaxPcapFrameBytes。
// 解析器把超限帧按截断帧优雅处理（置 Truncated=true 并跳过/终止），
// 而不是让整份抓包文件导入失败。
var errPcapFrameTooLarge = errors.New("pcap 单帧数据超过上限")

// ParsePcap 解析 PCAP/PCAPNG 字节数据（有界）。maxFrames 非正时取默认值，
// 超过硬上限时按硬上限截断。TotalFrames 始终统计完整文件帧数（包括因单帧捕获长度
// 超限而被跳过的完整帧记录）；单帧超限、截断帧或帧数超过 maxFrames 时 Truncated 置 true。
func ParsePcap(data []byte, maxFrames int) (*PcapImportResult, error) {
	if len(data) > MaxPcapFileBytes {
		return nil, fmt.Errorf("pcap 文件超过 %d 字节上限", MaxPcapFileBytes)
	}
	if maxFrames <= 0 {
		maxFrames = DefaultMaxPcapFrames
	}
	if maxFrames > HardMaxPcapFrames {
		maxFrames = HardMaxPcapFrames
	}
	if len(data) < 4 {
		return nil, errors.New("pcap 数据过短")
	}
	switch {
	case isPcapMagic(data):
		return parsePcapClassic(data, maxFrames)
	case isPcapngMagic(data):
		return parsePcapNG(data, maxFrames)
	default:
		return nil, errors.New("无法识别的抓包文件格式")
	}
}

// 常用链路类型（LINKTYPE_ 值，与 pcap/pcapng 全局头一致）。
const (
	linkTypeEthernet   = 1   // Ethernet
	linkTypePPP        = 9   // PPP
	linkTypeRawIP      = 12  // Raw IP
	linkTypeRaw101     = 101 // Raw IP（Linux pcap 变体）
	linkTypeCiscoHDLC  = 104 // Cisco HDLC
	linkTypeIEEE80211  = 105 // IEEE 802.11
	linkTypeFrameRelay = 107 // Frame Relay
	linkTypeLinuxSLL   = 113 // Linux cooked (SLL)
	linkTypeRawIPv4    = 228 // Raw IPv4
	linkTypeRawIPv6    = 229 // Raw IPv6
	linkTypeLinuxSLL2  = 276 // Linux cooked v2 (SLL2)
)

// LinkTypeName 返回链路类型的可读名称（未收录时返回 LINKTYPE_N 形式）。
func LinkTypeName(linkType int) string {
	switch linkType {
	case linkTypeEthernet:
		return "Ethernet"
	case linkTypePPP:
		return "PPP"
	case linkTypeRawIP, linkTypeRaw101:
		return "Raw IP"
	case linkTypeCiscoHDLC:
		return "Cisco HDLC"
	case linkTypeIEEE80211:
		return "IEEE 802.11"
	case linkTypeFrameRelay:
		return "Frame Relay"
	case linkTypeLinuxSLL:
		return "Linux SLL"
	case linkTypeRawIPv4:
		return "Raw IPv4"
	case linkTypeRawIPv6:
		return "Raw IPv6"
	case linkTypeLinuxSLL2:
		return "Linux SLL2"
	default:
		return fmt.Sprintf("LINKTYPE_%d", linkType)
	}
}

// PCAP 魔数。
var (
	magicLEUS = []byte{0xd4, 0xc3, 0xb2, 0xa1} // 小端，微秒
	magicBEUS = []byte{0xa1, 0xb2, 0xc3, 0xd4} // 大端，微秒
	magicLENS = []byte{0x4d, 0x3c, 0xb2, 0xa1} // 小端，纳秒
	magicBENS = []byte{0xa1, 0xb2, 0x3c, 0x4d} // 大端，纳秒
)

// PCAPNG 块类型。
const (
	blockSHB = 0x0a0d0d0a
	blockIDB = 0x00000001
	blockSPB = 0x00000003
	blockEPB = 0x00000006
)

func isPcapMagic(data []byte) bool {
	if len(data) < 4 {
		return false
	}
	head := data[:4]
	for _, m := range [][]byte{magicLEUS, magicBEUS, magicLENS, magicBENS} {
		if string(head) == string(m) {
			return true
		}
	}
	return false
}

func isPcapngMagic(data []byte) bool {
	return len(data) >= 4 && data[0] == 0x0a && data[1] == 0x0d && data[2] == 0x0d && data[3] == 0x0a
}

func isSHBTypeBytes(head []byte) bool {
	return len(head) >= 4 && head[0] == 0x0a && head[1] == 0x0d && head[2] == 0x0d && head[3] == 0x0a
}

// parsePcapClassic 经典 PCAP：支持大小端与微秒/纳秒时间戳。
func parsePcapClassic(data []byte, maxFrames int) (*PcapImportResult, error) {
	littleEndian := string(data[:4]) == string(magicLEUS) || string(data[:4]) == string(magicLENS)
	nanoseconds := string(data[:4]) == string(magicLENS) || string(data[:4]) == string(magicBENS)
	const headerLen = 24
	if len(data) < headerLen {
		return nil, errors.New("pcap 全局头不完整")
	}
	var order binary.ByteOrder = binary.LittleEndian
	if !littleEndian {
		order = binary.BigEndian
	}
	linkType := int(order.Uint32(data[20:24]))
	ltName := LinkTypeName(linkType)
	result := &PcapImportResult{
		Format:       "pcap",
		LinkType:     linkType,
		LinkTypeName: ltName,
		Frames:       []PcapFrame{},
	}
	off := headerLen
	for off+16 <= len(data) {
		tsSec := int64(order.Uint32(data[off : off+4]))
		tsFrac := int64(order.Uint32(data[off+4 : off+8]))
		inclLen := int(order.Uint32(data[off+8 : off+12]))
		origLen := int(order.Uint32(data[off+12 : off+16]))
		if inclLen < 0 || inclLen > MaxPcapFrameBytes {
			// 单帧捕获长度超限：按截断帧优雅处理，不让整份文件失败。
			// 记录在文件内完整存在时跳过并继续解析后续帧（仍计入 TotalFrames），否则终止。
			result.Truncated = true
			if inclLen < 0 || inclLen > len(data)-off-16 {
				break
			}
			result.TotalFrames++
			off += 16 + inclLen
			continue
		}
		if off+16+inclLen > len(data) {
			// 帧数据被截断：优雅终止并标记 truncated。
			result.Truncated = true
			break
		}
		result.TotalFrames++
		if len(result.Frames) < maxFrames {
			// Normalize malformed fractional values (writers may emit >= 1e6 µs
			// or >= 1e9 ns) so Nsec always stays in [0, 1e9).
			var nsec int64
			if nanoseconds {
				tsSec += tsFrac / 1_000_000_000
				nsec = (tsFrac % 1_000_000_000)
			} else {
				tsSec += tsFrac / 1_000_000
				nsec = (tsFrac % 1_000_000) * 1000
			}
			frameBytes := data[off+16 : off+16+inclLen]
			result.Frames = append(result.Frames, PcapFrame{
				No:           result.TotalFrames,
				Sec:          tsSec,
				Nsec:         nsec,
				CapLen:       inclLen,
				OrigLen:      origLen,
				LinkType:     linkType,
				LinkTypeName: ltName,
				Hex:          hex.EncodeToString(frameBytes),
				Data:         frameBytes,
			})
		}
		off += 16 + inclLen
	}
	// 尾部不足一个完整帧头：同样视为截断。
	if off < len(data) && off+16 > len(data) {
		result.Truncated = true
	}
	if result.TotalFrames > maxFrames {
		result.Truncated = true
	}
	result.FrameCount = len(result.Frames)
	return result, nil
}

// parsePcapNG PCAPNG：SHB（大小端）+ IDB（链路类型/if_tsresol）+ EPB/SPB。
func parsePcapNG(data []byte, maxFrames int) (*PcapImportResult, error) {
	result := &PcapImportResult{
		Format:       "pcapng",
		LinkType:     linkTypeEthernet,
		LinkTypeName: LinkTypeName(linkTypeEthernet),
		Frames:       []PcapFrame{},
	}
	type pcapngIface struct {
		linkType int
		tsResol  uint8
		snapLen  int
	}
	var ifaces []pcapngIface
	littleEndian := true
	off := 0
	for off < len(data) {
		if off+12 > len(data) {
			result.Truncated = true
			break
		}
		// SHB 的块长按节字节序写入：先由 BOM (0x1A2B3C4D) 确定字节序，再读取块长。
		// 小端写 0x1A2B3C4D 为 4D 3C 2B 1A；大端写 0x1A2B3C4D 为 1A 2B 3C 4D。
		if isSHBTypeBytes(data[off : off+4]) {
			bom := data[off+8 : off+12]
			switch {
			case bom[0] == 0x4d && bom[1] == 0x3c && bom[2] == 0x2b && bom[3] == 0x1a:
				littleEndian = true
			case bom[0] == 0x1a && bom[1] == 0x2b && bom[2] == 0x3c && bom[3] == 0x4d:
				littleEndian = false
			default:
				return nil, errors.New("pcapng SHB 字节序魔数非法")
			}
		}
		order := binary.ByteOrder(binary.LittleEndian)
		if !littleEndian {
			order = binary.BigEndian
		}
		blockType := order.Uint32(data[off : off+4])
		blockLen := int(order.Uint32(data[off+4 : off+8]))
		if blockLen < 12 {
			return nil, fmt.Errorf("pcapng 块长度非法: %d", blockLen)
		}
		if blockLen > len(data)-off || int(order.Uint32(data[off+blockLen-4:off+blockLen])) != blockLen {
			result.Truncated = true
			break
		}
		switch blockType {
		case blockSHB:
			// 新节重置接口表。
			ifaces = ifaces[:0]
		case blockIDB:
			if blockLen >= 20 {
				lt := int(order.Uint16(data[off+8 : off+10]))
				snapLen := int(order.Uint32(data[off+12 : off+16]))
				resol := uint8(6) // 默认微秒 (10^-6)
				optEnd := off + blockLen - 4
				optOff := off + 16
				for optOff+4 <= optEnd {
					code := order.Uint16(data[optOff : optOff+2])
					optLen := int(order.Uint16(data[optOff+2 : optOff+4]))
					if code == 0 {
						break
					}
					if code == 9 && optLen >= 1 && optOff+4+optLen <= optEnd {
						resol = data[optOff+4]
					}
					optOff += 4 + ((optLen + 3) &^ 3)
				}
				ifaces = append(ifaces, pcapngIface{linkType: lt, tsResol: resol, snapLen: snapLen})
				if len(ifaces) == 1 {
					result.LinkType = lt
					result.LinkTypeName = LinkTypeName(lt)
				}
			}
		case blockEPB:
			ifaceID := int(order.Uint32(data[off+8 : off+12]))
			lt := result.LinkType
			resol := uint8(6)
			if ifaceID >= 0 && ifaceID < len(ifaces) {
				lt = ifaces[ifaceID].linkType
				resol = ifaces[ifaceID].tsResol
			} else if len(ifaces) > 0 {
				lt = ifaces[0].linkType
				resol = ifaces[0].tsResol
			}
			frame, err := epbFrame(data[off:off+blockLen], order, resol, lt)
			if err != nil {
				if errors.Is(err, errPcapFrameTooLarge) {
					// 单帧捕获长度超限：按截断帧优雅跳过，保留帧数统计。
					result.Truncated = true
					result.TotalFrames++
					break
				}
				return nil, err
			}
			result.TotalFrames++
			frame.No = result.TotalFrames
			if len(result.Frames) < maxFrames {
				frame.Hex = hex.EncodeToString(frame.Data)
				result.Frames = append(result.Frames, frame)
			}
		case blockSPB:
			lt := result.LinkType
			snapLen := 0
			if len(ifaces) > 0 {
				lt = ifaces[0].linkType
				snapLen = ifaces[0].snapLen
			}
			frame, err := spbFrame(data[off:off+blockLen], order, lt, snapLen)
			if err != nil {
				if errors.Is(err, errPcapFrameTooLarge) {
					// 实际捕获数据超过单帧上限：按截断帧优雅跳过，保留帧数统计。
					result.Truncated = true
					result.TotalFrames++
					break
				}
				return nil, err
			}
			result.TotalFrames++
			frame.No = result.TotalFrames
			if len(result.Frames) < maxFrames {
				frame.Hex = hex.EncodeToString(frame.Data)
				result.Frames = append(result.Frames, frame)
			}
		}
		off += blockLen
	}
	result.FrameCount = len(result.Frames)
	if result.TotalFrames > maxFrames {
		result.Truncated = true
	}
	return result, nil
}

// epbFrame 解析增强分组块（Enhanced Packet Block）。
func epbFrame(block []byte, order binary.ByteOrder, tsResol uint8, linkType int) (PcapFrame, error) {
	const fixedLen = 28
	if len(block) < fixedLen {
		return PcapFrame{}, errors.New("pcapng EPB 过短")
	}
	tsHigh := uint64(order.Uint32(block[12:16]))
	tsLow := uint64(order.Uint32(block[16:20]))
	capLen := int(order.Uint32(block[20:24]))
	origLen := int(order.Uint32(block[24:28]))
	if capLen < 0 || capLen > MaxPcapFrameBytes {
		return PcapFrame{}, errPcapFrameTooLarge
	}
	if fixedLen+capLen > len(block)-4 {
		return PcapFrame{}, errors.New("pcapng EPB 帧数据不完整")
	}
	ts := tsHigh<<32 | tsLow
	sec, nsec := splitTimestamp(ts, tsResol)
	frameBytes := block[fixedLen : fixedLen+capLen]
	return PcapFrame{
		Sec:          sec,
		Nsec:         nsec,
		CapLen:       capLen,
		OrigLen:      origLen,
		LinkType:     linkType,
		LinkTypeName: LinkTypeName(linkType),
		Data:         frameBytes,
	}, nil
}

// spbFrame 解析简单分组块（Simple Packet Block）。
// 按 PCAPNG 规范，origLen 是线上原始报文长度（可合法大于 MaxPcapFrameBytes），
// 块内实际捕获长度受 IDB snaplen（0 表示不限）与块长限制，可能小于 origLen。
// snapLen 为 IDB 的 snaplen（0 表示未限制/未知）。
func spbFrame(block []byte, order binary.ByteOrder, linkType int, snapLen int) (PcapFrame, error) {
	const fixedLen = 12
	if len(block) < fixedLen+4 {
		return PcapFrame{}, errors.New("pcapng SPB 过短")
	}
	origLen := int(order.Uint32(block[8:12]))
	if origLen < 0 {
		// 32 位平台上超长原长会溢出为负数，按可表示最大值保守展示。
		origLen = int(^uint(0) >> 1)
	}
	avail := len(block) - 4 - fixedLen
	if avail < 0 {
		return PcapFrame{}, errors.New("pcapng SPB 帧数据不完整")
	}
	// 规范：捕获长度 = min(原始长度, snaplen)；snaplen 未知时按块内可用数据截取。
	capLen := origLen
	if snapLen > 0 && capLen > snapLen {
		capLen = snapLen
	}
	if capLen > avail {
		capLen = avail
	}
	if capLen > MaxPcapFrameBytes {
		// origLen 本身不受上限约束，但实际捕获数据仍超过单帧上限时按超限帧跳过。
		return PcapFrame{}, errPcapFrameTooLarge
	}
	frameBytes := block[fixedLen : fixedLen+capLen]
	return PcapFrame{
		CapLen:       capLen,
		OrigLen:      origLen,
		LinkType:     linkType,
		LinkTypeName: LinkTypeName(linkType),
		Data:         frameBytes,
	}, nil
}

// splitTimestamp 按 PCAPNG if_tsresol（MSB=0 为 10^-n，MSB=1 为 2^-n）拆分秒+纳秒。
func splitTimestamp(ts uint64, resol uint8) (int64, int64) {
	div := uint64(1000000) // 默认微秒 (resol=6)
	if resol&0x80 == 0 {
		n := int(resol & 0x7f)
		if n > 18 {
			n = 18
		}
		div = uint64(math.Pow(10, float64(n)))
	} else {
		shift := resol & 0x7f
		if shift > 62 {
			shift = 62
		}
		div = uint64(1) << shift
	}
	if div == 0 {
		div = 1000000
	}
	sec := ts / div
	frac := ts % div
	// Integer-exact nanosecond conversion: avoid float64 truncation (e.g.
	// 65 µs via float64 used to yield 64999 ns instead of 65000 ns).
	hi, lo := bits.Mul64(frac, 1_000_000_000)
	nsec, _ := bits.Div64(hi, lo, div)
	if nsec >= 1000000000 {
		nsec = 999999999
	}
	return int64(sec), int64(nsec)
}
