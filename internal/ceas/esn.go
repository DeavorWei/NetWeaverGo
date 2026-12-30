package ceas

import (
	"regexp"
	"strings"

	"github.com/NetWeaverGo/core/internal/logger"
)

var (
	// CLI display esn 常见回显正则
	reESNPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)ESN of (?:master|device|chassis|slot \d+)\s*:\s*([A-Za-z0-9_-]+)`),
		regexp.MustCompile(`(?i)(?:Equipment|Device|Chassis)\s+Serial\s+Number\s*:\s*([A-Za-z0-9_-]+)`),
		regexp.MustCompile(`(?i)(?:AP\s+)?(?:serial-?number|SN)\s*[:=]\s*([A-Za-z0-9_-]+)`),
		regexp.MustCompile(`(?i)ESN\s*:\s*([A-Za-z0-9_-]+)`),
		regexp.MustCompile(`(?i)SN\s*:\s*([A-Za-z0-9_-]+)`),
	}

	// elabel 回显中的 BarCode 快速抽取
	reElabelBarCode   = regexp.MustCompile(`(?i)BarCode\s*=\s*([A-Za-z0-9_-]+)`)
	reBackPlaneBlock  = regexp.MustCompile(`(?is)\[BackPlane_\d+\](.*?)(?:\[\S+\]|\z)`)
	reMainBoardBlock  = regexp.MustCompile(`(?is)\[(?:Main|Mother)_Board[^\d\r\n]*\d*\](.*?)(?:\[\S+\]|\z)`)
	reUnitOrMainBlock = regexp.MustCompile(`(?is)\[(?:Unit_\d+|Main_Board|BackPlane_\d+)\](.*?)(?:\[\S+\]|\z)`)
)

// ExtractESN 从 display esn 与 display elabel 联合提取设备主序列号
// 支持 CE / AR / WLAN / Route / FW 及通用多策略回退，并根据 vendor/series 自适应解析
func ExtractESN(vendor, series, rawElabel, rawESN string) string {
	upperVendor := strings.ToUpper(strings.TrimSpace(vendor))

	// 1. 优先从专用 display esn 命令回显中提取
	if strings.TrimSpace(rawESN) != "" {
		// 针对非华为厂商的针对性正则
		if strings.Contains(upperVendor, "H3C") {
			reH3CSN := regexp.MustCompile(`(?i)(?:Device\s+serial\s+number|sys_sn)\s*:\s*([A-Za-z0-9_-]+)`)
			if m := reH3CSN.FindStringSubmatch(rawESN); len(m) > 1 {
				esn := cleanESN(m[1])
				if isValidESN(esn) {
					if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
						logger.Debug("CEAS", "-", "ESN 提取命中: strategy=h3c_display_esn vendor=%s esn=%s", upperVendor, esn)
					}
					return esn
				}
				if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
					logger.Debug("CEAS", "-", "ESN 候选值校验被拒: strategy=h3c_display_esn candidate=%q", esn)
				}
			}
		} else if strings.Contains(upperVendor, "CISCO") {
			reCiscoSN := regexp.MustCompile(`(?i)(?:System\s+serial\s+number|SN)\s*:\s*([A-Za-z0-9_-]+)`)
			if m := reCiscoSN.FindStringSubmatch(rawESN); len(m) > 1 {
				esn := cleanESN(m[1])
				if isValidESN(esn) {
					if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
						logger.Debug("CEAS", "-", "ESN 提取命中: strategy=cisco_display_esn vendor=%s esn=%s", upperVendor, esn)
					}
					return esn
				}
				if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
					logger.Debug("CEAS", "-", "ESN 候选值校验被拒: strategy=cisco_display_esn candidate=%q", esn)
				}
			}
		}

		for i, re := range reESNPatterns {
			if m := re.FindStringSubmatch(rawESN); len(m) > 1 {
				esn := cleanESN(m[1])
				if isValidESN(esn) {
					if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
						logger.Debug("CEAS", "-", "ESN 提取命中: strategy=generic_display_esn[%d] esn=%s", i, esn)
					}
					return esn
				}
				if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
					logger.Debug("CEAS", "-", "ESN 候选值校验被拒: strategy=generic_display_esn[%d] candidate=%q", i, esn)
				}
			}
		}
	}

	// 2. 若专用命令未能提取，根据产品系列从 elabel 针对性提取
	upperSeries := strings.ToUpper(strings.TrimSpace(series))
	if strings.TrimSpace(rawElabel) != "" {
		// WLAN (AC/AP/AirEngine) 系列：优先从 Unit_1 / Main_Board / BackPlane 提取
		if strings.HasPrefix(upperSeries, "AC") || strings.HasPrefix(upperSeries, "AP") || strings.Contains(upperSeries, "WLAN") || strings.Contains(upperSeries, "AIRENGINE") {
			if m := reUnitOrMainBlock.FindStringSubmatch(rawElabel); len(m) > 1 {
				if bm := reElabelBarCode.FindStringSubmatch(m[1]); len(bm) > 1 {
					esn := cleanESN(bm[1])
					if isValidESN(esn) {
						if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
							logger.Debug("CEAS", "-", "ESN 提取命中: strategy=elabel_wlan series=%s esn=%s", upperSeries, esn)
						}
						return esn
					}
					if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
						logger.Debug("CEAS", "-", "ESN 候选值校验被拒: strategy=elabel_wlan candidate=%q", esn)
					}
				}
			}
		}

		// CE 数据中心系列与核心交换机：优先机框背板 BackPlane
		if strings.HasPrefix(upperSeries, "CE") || strings.HasPrefix(upperSeries, "S") {
			if m := reBackPlaneBlock.FindStringSubmatch(rawElabel); len(m) > 1 {
				if bm := reElabelBarCode.FindStringSubmatch(m[1]); len(bm) > 1 {
					esn := cleanESN(bm[1])
					if isValidESN(esn) {
						if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
							logger.Debug("CEAS", "-", "ESN 提取命中: strategy=elabel_ce_s_backplane series=%s esn=%s", upperSeries, esn)
						}
						return esn
					}
					if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
						logger.Debug("CEAS", "-", "ESN 候选值校验被拒: strategy=elabel_ce_s_backplane candidate=%q", esn)
					}
				}
			}
		}

		// AR/NE 路由器或盒式设备：优先主控板/主板
		if strings.HasPrefix(upperSeries, "AR") || strings.HasPrefix(upperSeries, "NE") || strings.HasPrefix(upperSeries, "USG") {
			if m := reMainBoardBlock.FindStringSubmatch(rawElabel); len(m) > 1 {
				if bm := reElabelBarCode.FindStringSubmatch(m[1]); len(bm) > 1 {
					esn := cleanESN(bm[1])
					if isValidESN(esn) {
						if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
							logger.Debug("CEAS", "-", "ESN 提取命中: strategy=elabel_ar_ne_mainboard series=%s esn=%s", upperSeries, esn)
						}
						return esn
					}
					if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
						logger.Debug("CEAS", "-", "ESN 候选值校验被拒: strategy=elabel_ar_ne_mainboard candidate=%q", esn)
					}
				}
			}
		}

		// 通用兜底：BackPlane -> MainBoard -> 首个有效 BarCode
		if m := reBackPlaneBlock.FindStringSubmatch(rawElabel); len(m) > 1 {
			if bm := reElabelBarCode.FindStringSubmatch(m[1]); len(bm) > 1 {
				esn := cleanESN(bm[1])
				if isValidESN(esn) {
					if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
						logger.Debug("CEAS", "-", "ESN 提取命中: strategy=elabel_fallback_backplane esn=%s", esn)
					}
					return esn
				}
				if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
					logger.Debug("CEAS", "-", "ESN 候选值校验被拒: strategy=elabel_fallback_backplane candidate=%q", esn)
				}
			}
		}
		if m := reMainBoardBlock.FindStringSubmatch(rawElabel); len(m) > 1 {
			if bm := reElabelBarCode.FindStringSubmatch(m[1]); len(bm) > 1 {
				esn := cleanESN(bm[1])
				if isValidESN(esn) {
					if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
						logger.Debug("CEAS", "-", "ESN 提取命中: strategy=elabel_fallback_mainboard esn=%s", esn)
					}
					return esn
				}
				if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
					logger.Debug("CEAS", "-", "ESN 候选值校验被拒: strategy=elabel_fallback_mainboard candidate=%q", esn)
				}
			}
		}

		// 终极遍历兜底
		allMatches := reElabelBarCode.FindAllStringSubmatch(rawElabel, -1)
		for _, bm := range allMatches {
			if len(bm) > 1 {
				esn := cleanESN(bm[1])
				if isValidESN(esn) {
					if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
						logger.Debug("CEAS", "-", "ESN 提取命中: strategy=elabel_fallback_any_barcode esn=%s", esn)
					}
					return esn
				}
				if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
					logger.Debug("CEAS", "-", "ESN 候选值校验被拒: strategy=elabel_fallback_any_barcode candidate=%q", esn)
				}
			}
		}
	}

	if strings.TrimSpace(rawESN) != "" || strings.TrimSpace(rawElabel) != "" {
		logger.Warn("CEAS", "-", "未能从回显中提取有效 ESN: vendor=%s series=%s rawESNBytes=%d rawElabelBytes=%d", upperVendor, upperSeries, len(rawESN), len(rawElabel))
	}
	return ""
}

func cleanESN(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.Trim(s, `"'`)
	return s
}

func isValidESN(esn string) bool {
	if len(esn) < 6 || len(esn) > 64 {
		return false
	}
	upper := strings.ToUpper(esn)
	if upper == "NULL" || upper == "NA" || upper == "NONE" || upper == "UNKNOWN" || strings.HasPrefix(upper, "000000") {
		return false
	}
	return true
}
