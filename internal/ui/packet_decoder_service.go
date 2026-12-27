package ui

import (
	"errors"
	"fmt"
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
	results := s.store.Search(query, limit)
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
	data, err := os.ReadFile(abs) //nolint:gosec // 路径已通过 validatePcapImportPath 校验
	if err != nil {
		return nil, fmt.Errorf("读取抓包文件失败: %w", err)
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
func validatePcapImportPath(path string) (string, error) {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return "", errors.New("抓包文件路径为空")
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", errors.New("抓包文件路径包含非法控制字符")
		}
	}
	if isUNCPathString(trimmed) {
		return "", errors.New("不允许 UNC 网络路径")
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", err
	}
	if isUNCPathString(abs) {
		return "", errors.New("不允许 UNC 网络路径")
	}
	if runtime.GOOS == "windows" {
		if strings.Contains(abs, "\"") {
			return "", errors.New("路径包含非法引号字符")
		}
		// 拒绝 NTFS 备用数据流（如 C:\dir\cap.pcap:evil.exe）。
		if len(abs) > 2 && strings.Contains(abs[2:], ":") {
			return "", errors.New("不允许备用数据流路径")
		}
	}
	info, err := os.Stat(abs)
	if err != nil {
		return "", fmt.Errorf("抓包文件不可访问: %w", err)
	}
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		if isUNCPathString(resolved) {
			return "", errors.New("不允许指向 UNC 网络路径的符号链接")
		}
		if rInfo, statErr := os.Stat(resolved); statErr == nil {
			info = rInfo
			abs = resolved
		}
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("目标必须是常规文件")
	}
	if info.Size() > packetdoc.MaxPcapFileBytes {
		return "", fmt.Errorf("抓包文件超过 %d 字节上限", packetdoc.MaxPcapFileBytes)
	}
	return abs, nil
}

// isUNCPathString 判断是否为 UNC 路径（\\ 或 // 开头）。
func isUNCPathString(p string) bool {
	if len(p) < 2 {
		return false
	}
	first, second := p[0], p[1]
	return (first == '\\' || first == '/') && (second == '\\' || second == '/')
}