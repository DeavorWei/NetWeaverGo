package ui

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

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
	return s.store.GetIndex()
}

// GetProtocolDoc 按 key 返回单篇协议文档（key 大小写不敏感）。
func (s *PacketDecoderService) GetProtocolDoc(key string) (*packetdoc.ProtocolDoc, error) {
	return s.store.GetDoc(key)
}

// SearchProtocolDocs 全文检索协议文档。
func (s *PacketDecoderService) SearchProtocolDocs(query string, limit int) ([]packetdoc.DocSearchResult, error) {
	results, err := s.store.Search(query, limit)
	if err != nil {
		return nil, err
	}
	if results == nil {
		results = []packetdoc.DocSearchResult{}
	}
	return results, nil
}

// GetDocFigure 返回内嵌配图的 data URI（relPath 形如 figure/xxx.png）。
func (s *PacketDecoderService) GetDocFigure(relPath string) (string, error) {
	return s.store.GetFigureDataURI(relPath)
}

// ImportPcapFile 校验并导入本地抓包文件（PCAP/PCAPNG，有界解析）。
func (s *PacketDecoderService) ImportPcapFile(path string, maxFrames int) (*packetdoc.PcapImportResult, error) {
	abs, err := validatePcapImportPath(path)
	if err != nil {
		return nil, err
	}
	// 用同一文件句柄完成类型/大小复核与有界读取，缩小 stat 与读取之间的 TOCTOU 窗口。
	f, err := os.Open(abs) //nolint:gosec // 路径已通过 validatePcapImportPath 解析与校验
	if err != nil {
		return nil, fmt.Errorf("读取抓包文件失败: %w", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("读取抓包文件失败: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("目标必须是常规文件")
	}
	if info.Size() > packetdoc.MaxPcapFileBytes {
		return nil, fmt.Errorf("抓包文件超过 %d 字节上限", packetdoc.MaxPcapFileBytes)
	}
	// 有界读取：即使文件在打开后继续增长，也最多读取 MaxPcapFileBytes+1 字节；超限报错。
	data, err := io.ReadAll(io.LimitReader(f, packetdoc.MaxPcapFileBytes+1))
	if err != nil {
		return nil, fmt.Errorf("读取抓包文件失败: %w", err)
	}
	if len(data) > packetdoc.MaxPcapFileBytes {
		return nil, fmt.Errorf("抓包文件超过 %d 字节上限", packetdoc.MaxPcapFileBytes)
	}
	result, err := packetdoc.ParsePcap(data, maxFrames)
	if err != nil {
		return nil, err
	}
	result.FileName = filepath.Base(abs)
	if result.Frames == nil {
		result.Frames = []packetdoc.PcapFrame{}
	}
	return result, nil
}

// validatePcapImportPath 校验抓包文件路径：非空、无控制字符、无 UNC、
// 无 Windows ADS 冒号、必须为已存在的常规文件且不超过 32MB。
// 先解析符号链接/联接点，再对解析后的路径做 UNC/ADS/常规文件/size 校验；
// 解析失败直接拒绝（不再静默回退到未解析路径）。
func validatePcapImportPath(path string) (string, error) {
	abs, err := preparePcapImportPath(path)
	if err != nil {
		return "", err
	}
	// 先在本地检查路径上的重解析点目标是否为 UNC，命中即拒绝，
	// 避免后续 EvalSymlinks 解析目标时先触发 SMB 访问。
	if err := rejectReparseToUNC(abs); err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", fmt.Errorf("抓包文件不可访问: %w", err)
	}
	if err := validatePcapPathForm(resolved); err != nil {
		return "", err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", fmt.Errorf("抓包文件不可访问: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("目标必须是常规文件")
	}
	if info.Size() > packetdoc.MaxPcapFileBytes {
		return "", fmt.Errorf("抓包文件超过 %d 字节上限", packetdoc.MaxPcapFileBytes)
	}
	return resolved, nil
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
		if strings.Contains(p, "\"") {
			return errors.New("路径包含非法引号字符")
		}
		// 拒绝 NTFS 备用数据流（如 C:\dir\cap.pcap:evil.exe）。
		if len(p) > 2 && strings.Contains(p[2:], ":") {
			return errors.New("不允许备用数据流路径")
		}
	}
	return nil
}

// rejectReparseToUNC 逐级检查绝对路径上已存在的符号链接/联接点（重解析点），
// 若目标为 UNC 路径则直接拒绝。os.Readlink 只读取重解析点本身、不访问目标，
// 因此可在 EvalSymlinks/Stat 之前拦截指向 UNC 的链接，避免先触发 SMB 访问。
func rejectReparseToUNC(abs string) error {
	p := filepath.Clean(abs)
	vol := filepath.VolumeName(p)
	rest := strings.TrimLeft(p[len(vol):], "\\/")
	if rest == "" {
		return nil
	}
	prefix := vol
	if prefix == "" && strings.HasPrefix(p, string(filepath.Separator)) {
		prefix = string(filepath.Separator)
	}
	for _, part := range strings.FieldsFunc(rest, func(r rune) bool { return r == '\\' || r == '/' }) {
		if prefix != "" && !strings.HasSuffix(prefix, string(filepath.Separator)) && !strings.HasSuffix(prefix, "/") {
			prefix += string(filepath.Separator)
		}
		prefix += part
		target, err := os.Readlink(prefix)
		if err != nil {
			continue
		}
		if isUNCPathString(target) {
			return errors.New("不允许指向 UNC 网络路径的符号链接")
		}
	}
	return nil
}

// isUNCPathString 判断是否为 UNC 路径（\\ 或 // 开头）。
func isUNCPathString(p string) bool {
	if len(p) < 2 {
		return false
	}
	first, second := p[0], p[1]
	return (first == '\\' || first == '/') && (second == '\\' || second == '/')
}
