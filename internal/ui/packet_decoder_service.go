package ui

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/packetdoc"
)

// PacketDecoderService 报文解码器文档与抓包导入服务（Wails 绑定）。
type PacketDecoderService struct {
	store *packetdoc.Store
}

// NewPacketDecoderService 创建服务（默认使用内嵌资产全局存储）。
func NewPacketDecoderService() *PacketDecoderService {
	return &PacketDecoderService{store: packetdoc.DefaultStore()}
}

// NewPacketDecoderServiceWithStore 以指定存储构造（测试注入用）。
func NewPacketDecoderServiceWithStore(store *packetdoc.Store) *PacketDecoderService {
	return &PacketDecoderService{store: store}
}

// GetDocIndex 返回协议文档索引（导航树 + 统计）。
func (s *PacketDecoderService) GetDocIndex() (*packetdoc.DocIndex, error) {
	idx, err := s.store.GetIndex()
	if err != nil {
		logger.Error("PacketDecoderService", "-", "加载协议文档索引失败: %v", err)
		return nil, err
	}
	return idx, nil
}

// GetProtocolDoc 按 key 返回单篇协议文档（key 大小写不敏感）。
func (s *PacketDecoderService) GetProtocolDoc(key string) (*packetdoc.ProtocolDoc, error) {
	doc, err := s.store.GetDoc(key)
	if err != nil {
		if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
			logger.Debug("PacketDecoderService", "-", "读取协议文档未命中或失败: key=%s, err=%v", key, err)
		}
		return nil, err
	}
	return doc, nil
}

// SearchProtocolDocs 全文检索协议文档。
func (s *PacketDecoderService) SearchProtocolDocs(query string, limit int) ([]packetdoc.DocSearchResult, error) {
	results, err := s.store.Search(query, limit)
	if err != nil {
		logger.Error("PacketDecoderService", "-", "检索协议文档失败: limit=%d, err=%v", limit, err)
		return nil, err
	}
	if results == nil {
		results = []packetdoc.DocSearchResult{}
	}
	return results, nil
}

// GetDocFigure 返回内嵌配图的 data URI（relPath 形如 figure/xxx.png）。
func (s *PacketDecoderService) GetDocFigure(relPath string) (string, error) {
	uri, err := s.store.GetFigureDataURI(relPath)
	if err != nil {
		if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
			logger.Debug("PacketDecoderService", "-", "加载协议文档配图失败: relPath=%s, err=%v", relPath, err)
		}
		return "", err
	}
	return uri, nil
}

// ImportPcapFile 校验并导入本地抓包文件（PCAP/PCAPNG，有界解析）。
func (s *PacketDecoderService) ImportPcapFile(path string, maxFrames int) (*packetdoc.PcapImportResult, error) {
	abs, validatedInfo, err := validatePcapImportPath(path)
	if err != nil {
		logger.Warn("PacketDecoderService", "-", "导入抓包文件路径校验被拒绝: err=%v", err)
		return nil, err
	}
	// 打开后在同一文件句柄上用 os.SameFile 复核校验结果，缩小 stat/校验与读取之间的 TOCTOU 窗口。
	f, err := openValidatedPcapFile(abs, validatedInfo)
	if err != nil {
		logger.Warn("PacketDecoderService", "-", "打开抓包文件安全复核被拒绝: file=%s, err=%v", filepath.Base(abs), err)
		return nil, err
	}
	defer f.Close()
	// 有界读取：即使文件在打开后继续增长，也最多读取 MaxPcapFileBytes+1 字节；超限报错。
	data, err := io.ReadAll(io.LimitReader(f, packetdoc.MaxPcapFileBytes+1))
	if err != nil {
		logger.Error("PacketDecoderService", "-", "读取抓包文件失败: file=%s, err=%v", filepath.Base(abs), err)
		return nil, fmt.Errorf("读取抓包文件失败: %w", err)
	}
	if len(data) > packetdoc.MaxPcapFileBytes {
		logger.Warn("PacketDecoderService", "-", "导入抓包文件超过大小上限被拒绝: file=%s, maxBytes=%d", filepath.Base(abs), packetdoc.MaxPcapFileBytes)
		return nil, fmt.Errorf("抓包文件超过 %d 字节上限", packetdoc.MaxPcapFileBytes)
	}
	result, err := packetdoc.ParsePcap(data, maxFrames)
	if err != nil {
		logger.Error("PacketDecoderService", "-", "解析抓包文件失败: file=%s, bytes=%d, maxFrames=%d, err=%v", filepath.Base(abs), len(data), maxFrames, err)
		return nil, err
	}
	result.FileName = filepath.Base(abs)
	if result.Frames == nil {
		result.Frames = []packetdoc.PcapFrame{}
	}
	logger.Info("PacketDecoderService", "-", "导入抓包文件成功: file=%s, bytes=%d, frames=%d, truncated=%v", result.FileName, len(data), len(result.Frames), result.Truncated)
	return result, nil
}

// openValidatedPcapFile 在打开前再次做有界重解析检查，打开后通过 os.SameFile 确认
// 打开的文件与 validatePcapImportPath 校验时看到的是同一个文件，防止校验后被替换。
func openValidatedPcapFile(resolved string, validatedInfo os.FileInfo) (*os.File, error) {
	if validatedInfo == nil {
		return nil, errors.New("抓包文件校验信息缺失")
	}
	// 校验与打开之间路径上的目录仍可能被替换为重解析点，打开前再做一次有界检查。
	if err := rejectReparseToUNC(resolved); err != nil {
		return nil, err
	}
	f, err := os.Open(resolved) //nolint:gosec // 路径已通过 validatePcapImportPath 解析与校验
	if err != nil {
		return nil, fmt.Errorf("读取抓包文件失败: %w", err)
	}
	openedInfo, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("读取抓包文件失败: %w", err)
	}
	if !os.SameFile(validatedInfo, openedInfo) {
		_ = f.Close()
		return nil, errors.New("抓包文件在校验后被替换")
	}
	if !openedInfo.Mode().IsRegular() {
		_ = f.Close()
		return nil, errors.New("目标必须是常规文件")
	}
	if openedInfo.Size() > packetdoc.MaxPcapFileBytes {
		_ = f.Close()
		return nil, fmt.Errorf("抓包文件超过 %d 字节上限", packetdoc.MaxPcapFileBytes)
	}
	return f, nil
}

// validatePcapImportPath 校验抓包文件路径：非空、无控制字符、无 UNC、
// 无 Windows ADS 冒号、必须为已存在的常规文件且不超过 32MB。
// 先解析符号链接/联接点，再对解析后的路径做 UNC/ADS/常规文件/size 校验；
// 解析失败直接拒绝（不再静默回退到未解析路径）。返回解析后的路径与校验时的 os.FileInfo，
// 供打开文件后用 os.SameFile 复核是否被替换。
func validatePcapImportPath(path string) (string, os.FileInfo, error) {
	abs, err := preparePcapImportPath(path)
	if err != nil {
		return "", nil, err
	}
	// 先在本地检查路径上的重解析点目标是否为 UNC，命中即拒绝，
	// 避免后续 EvalSymlinks 解析目标时先触发 SMB 访问。
	if err := rejectReparseToUNC(abs); err != nil {
		return "", nil, err
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", nil, fmt.Errorf("抓包文件不可访问: %w", err)
	}
	if err := validatePcapPathForm(resolved); err != nil {
		return "", nil, err
	}
	if err := rejectReparseToUNC(resolved); err != nil {
		return "", nil, err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", nil, fmt.Errorf("抓包文件不可访问: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", nil, errors.New("目标必须是常规文件")
	}
	if info.Size() > packetdoc.MaxPcapFileBytes {
		return "", nil, fmt.Errorf("抓包文件超过 %d 字节上限", packetdoc.MaxPcapFileBytes)
	}
	return resolved, info, nil
}

// preparePcapImportPath 完成路径的字符串形态校验并转为绝对路径。
func preparePcapImportPath(path string) (string, error) {
	trimmed := strings.TrimSpace(path)
	if err := validatePcapPathForm(trimmed); err != nil {
		return "", err
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", err
	}
	if err := validatePcapPathForm(abs); err != nil {
		return "", err
	}
	return abs, nil
}

// validatePcapPathForm 校验路径字符串形态：空、控制字符、UNC、Windows 引号与 ADS 冒号。
func validatePcapPathForm(p string) error {
	if strings.TrimSpace(p) == "" {
		return errors.New("抓包文件路径为空")
	}
	for _, r := range p {
		if r < 0x20 || r == 0x7f {
			return errors.New("抓包文件路径包含非法控制字符")
		}
	}
	if isUNCPathString(p) {
		return errors.New("不允许 UNC 网络路径")
	}
	if runtime.GOOS == "windows" {
		if strings.Contains(p, `"`) {
			return errors.New("路径包含非法引号字符")
		}
		// 拒绝 NTFS 备用数据流（如 C:\dir\cap.pcap:evil.exe）。
		if len(p) > 2 && strings.Contains(p[2:], ":") {
			return errors.New("不允许备用数据流路径")
		}
	}
	return nil
}

// maxReparseHops 是符号链接/目录联接解析的最大跳数，用于防止环路与恶意超长链接链。
const maxReparseHops = 40

// rejectReparseToUNC 逐级检查绝对路径上的符号链接/目录联接（重解析点），
// 以有界多跳方式解析链接链。os.Readlink 只读取重解析点本身、不访问目标，
// 因此可在 EvalSymlinks/Stat 之前拦截指向 UNC 或设备命名空间的链接，避免先触发 SMB 访问。
// 链接目标为相对路径时基于当前段父目录规范化后继续检查目标链的每一段；
// 超过 maxReparseHops 跳（含环路）直接报错。
func rejectReparseToUNC(abs string) error {
	return rejectReparseToUNCWith(abs, os.Readlink)
}

// rejectReparseToUNCWith 是 rejectReparseToUNC 的可注入实现（测试用）。
func rejectReparseToUNCWith(abs string, readlink func(string) (string, error)) error {
	if readlink == nil {
		return errors.New("重解析检查缺少 readlink 实现")
	}
	root, segs, _ := splitReparsePath(abs)
	current := make([]string, 0, len(segs))
	pending := append([]string(nil), segs...)
	hops := 0
	for len(pending) > 0 {
		seg := pending[0]
		pending = pending[1:]
		switch seg {
		case "", ".":
			continue
		case "..":
			if len(current) > 0 {
				current = current[:len(current)-1]
			}
			continue
		}
		current = append(current, seg)
		prefix := joinReparsePath(root, current)
		target, err := readlink(prefix)
		if err != nil {
			continue
		}
		if isWindowsDriveRelative(target) {
			return fmt.Errorf("不允许盘符相对的符号链接/目录联接目标: %q", target)
		}
		hops++
		if hops > maxReparseHops {
			return fmt.Errorf("符号链接/目录联接解析超过最大深度 %d", maxReparseHops)
		}
		if isDangerousReparseTarget(target) {
			return errors.New("不允许指向 UNC 网络路径或设备命名空间的符号链接")
		}
		// 当前段是链接本身，先用其目标替换该段，再继续解析目标链的每一段。
		current = current[:len(current)-1]
		targetRoot, targetSegs, targetAbs := splitReparsePath(target)
		if targetAbs {
			if runtime.GOOS == "windows" && filepath.VolumeName(strings.TrimSpace(target)) == "" {
				// Windows 根相对目标（如 \foo）：沿用当前卷。
				if vol := filepath.VolumeName(root); vol != "" {
					targetRoot = vol + string(filepath.Separator)
				}
			}
			root = targetRoot
			current = current[:0]
		}
		// 相对目标保留链接所在父目录；绝对目标已重置 root，current 清空。
		pending = append(append([]string(nil), targetSegs...), pending...)
	}
	return nil
}

// isWindowsDriveRelative 判断路径是否为 Windows 盘符相对形式（如 C:foo.pcap），
// 即 ASCII 字母 + ':' 后不跟目录分隔符；与宿主平台无关，便于跨平台校验。
func isWindowsDriveRelative(target string) bool {
	t := strings.TrimSpace(target)
	if len(t) < 2 || t[1] != ':' {
		return false
	}
	c := t[0]
	if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
		return false
	}
	return len(t) == 2 || (t[2] != '\\' && t[2] != '/')
}

// splitReparsePath 将路径拆分为根前缀（含卷/前导分隔符）与路径段。
// absolute 表示路径带根或卷；Windows 盘符相对路径（C:foo）由调用方提前拒绝。
func splitReparsePath(p string) (root string, segs []string, absolute bool) {
	p = filepath.Clean(p)
	vol := filepath.VolumeName(p)
	rest := p[len(vol):]
	root = vol
	if strings.HasPrefix(rest, `\`) || strings.HasPrefix(rest, "/") {
		root += rest[:1]
		rest = rest[1:]
		absolute = true
	} else if vol != "" {
		root = ""
		rest = p
	}
	segs = strings.FieldsFunc(rest, func(r rune) bool { return r == '\\' || r == '/' })
	return root, segs, absolute
}

// joinReparsePath 按宿主系统分隔符拼接根前缀与路径段。
func joinReparsePath(root string, segs []string) string {
	if len(segs) == 0 {
		return root
	}
	sep := string(filepath.Separator)
	trimmed := strings.TrimRight(root, `\/`)
	if trimmed != "" {
		return trimmed + sep + strings.Join(segs, sep)
	}
	if root != "" {
		return string(root[0]) + strings.Join(segs, sep)
	}
	return strings.Join(segs, sep)
}

// isDangerousReparseTarget 判断链接目标是否包含 UNC 路径（\\ 或 //）或
// 设备命名空间前缀（\\?\、\??\、\\.\）；命中即拒绝，且不访问目标。
// 先统一替换混合分隔符（\/、/\、\??/ 等）再检查，避免混合写法绕过。
func isDangerousReparseTarget(target string) bool {
	norm := strings.ReplaceAll(strings.TrimSpace(target), "/", "\\")
	if isUNCPathString(target) {
		return true
	}
	if strings.Contains(norm, `\\`) ||
		strings.Contains(norm, `\??\`) ||
		strings.HasPrefix(norm, `\\?\`) ||
		strings.HasPrefix(norm, `\\.\`) {
		return true
	}
	return false
}

// isUNCPathString 判断是否为 UNC 路径（\\ 或 // 开头）。
func isUNCPathString(p string) bool {
	if len(p) < 2 {
		return false
	}
	first, second := p[0], p[1]
	return (first == '\\' || first == '/') && (second == '\\' || second == '/')
}
