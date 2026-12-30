package packetdoc

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/NetWeaverGo/core/internal/logger"
)

// 检索默认与上限配置。
const (
	defaultSearchLimit = 20
	maxSearchLimit     = 100
	maxSnippetRunes    = 160
)

// figureMimeByExt 图片扩展名 -> MIME 类型。
var figureMimeByExt = map[string]string{
	"png":  "image/png",
	"jpg":  "image/jpeg",
	"jpeg": "image/jpeg",
	"gif":  "image/gif",
	"webp": "image/webp",
}

// htmlTagPattern 用于检索文本提取的 HTML 标签匹配。
var htmlTagPattern = regexp.MustCompile(`(?s)<[^>]*>`)

// htmlEntitiesReplacer 单遍解码常见 HTML 实体（先匹配到的先替换，不重扫替换结果），
// 避免 &amp;lt; 之类输入被双重解码成 <。
var htmlEntitiesReplacer = strings.NewReplacer(
	"&lt;", "<",
	"&gt;", ">",
	"&quot;", "\"",
	"&#39;", "'",
	"&amp;", "&",
)

// Store 协议文档存储：懒加载内嵌资产，提供索引/正文/检索/图片访问。
type Store struct {
	fsys fs.FS

	once    sync.Once
	loadErr error

	index   DocIndex
	docs    map[string]*ProtocolDoc
	byLower map[string]*ProtocolDoc
	texts   map[string]string // key -> 纯文本（检索用）
}

var (
	defaultStoreOnce sync.Once
	defaultStore     *Store
)

// DefaultStore 返回基于内嵌资产的全局存储单例。
func DefaultStore() *Store {
	defaultStoreOnce.Do(func() {
		defaultStore = NewStore(embeddedAssets)
	})
	return defaultStore
}

// NewStore 以给定 fs.FS 构造存储（主要供测试注入）。
func NewStore(fsys fs.FS) *Store {
	return &Store{fsys: fsys}
}

// ensureLoaded 懒加载：首次访问时解压并解析 protocol_docs.json.gz。
func (s *Store) ensureLoaded() error {
	s.once.Do(func() {
		s.loadErr = s.load()
	})
	return s.loadErr
}

func (s *Store) load() error {
	start := time.Now()
	if s.fsys == nil {
		err := errors.New("packetdoc: 资产文件系统未初始化")
		logger.Error("PacketDoc", "-", "加载协议文档失败: %v", err)
		return err
	}
	raw, err := fs.ReadFile(s.fsys, path.Join(assetsDir, "protocol_docs.json.gz"))
	if err != nil {
		logger.Error("PacketDoc", "-", "读取协议文档资产失败: %v", err)
		return fmt.Errorf("packetdoc: 读取文档资产失败: %w", err)
	}
	zr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		logger.Error("PacketDoc", "-", "解压协议文档资产失败: %v", err)
		return fmt.Errorf("packetdoc: 解压文档资产失败: %w", err)
	}
	defer zr.Close()
	decoder := json.NewDecoder(zr)
	decoder.DisallowUnknownFields()
	var bundle DocBundle
	if err := decoder.Decode(&bundle); err != nil {
		logger.Error("PacketDoc", "-", "解析协议文档 JSON 失败: %v", err)
		return fmt.Errorf("packetdoc: 解析文档资产失败: %w", err)
	}
	if bundle.Docs == nil {
		bundle.Docs = map[string]*ProtocolDoc{}
	}
	s.index = bundle.Index
	s.docs = bundle.Docs
	s.byLower = make(map[string]*ProtocolDoc, len(bundle.Docs))
	s.texts = make(map[string]string, len(bundle.Docs))
	nilCount := 0
	collisionCount := 0
	for key, doc := range bundle.Docs {
		if doc == nil {
			nilCount++
			continue
		}
		lowerKey := strings.ToLower(key)
		if _, exists := s.byLower[lowerKey]; exists {
			collisionCount++
			logger.Warn("PacketDoc", "-", "协议文档 key 大小写冲突: key=%q lower=%q", key, lowerKey)
		}
		s.byLower[lowerKey] = doc
		s.texts[key] = docText(doc)
	}
	if nilCount > 0 {
		logger.Warn("PacketDoc", "-", "协议文档资产包含空条目: nilCount=%d", nilCount)
	}
	logger.Info("PacketDoc", "-", "协议文档资产加载完成: docs=%d navRoots=%d compressedBytes=%d nilCount=%d collisions=%d elapsedMs=%d",
		len(s.texts), len(s.index.Nav), len(raw), nilCount, collisionCount, time.Since(start).Milliseconds())
	return nil
}

// GetIndex 返回文档索引（深拷贝 Nav 树，防止调用方修改内部状态）。
func (s *Store) GetIndex() (*DocIndex, error) {
	if err := s.ensureLoaded(); err != nil {
		return nil, err
	}
	idx := s.index
	idx.Nav = cloneNavNodes(s.index.Nav)
	return &idx, nil
}

func cloneNavNodes(nodes []DocNavNode) []DocNavNode {
	if len(nodes) == 0 {
		return []DocNavNode{}
	}
	out := make([]DocNavNode, len(nodes))
	for i, n := range nodes {
		out[i] = n
		if len(n.Children) > 0 {
			out[i].Children = cloneNavNodes(n.Children)
		}
	}
	return out
}

// GetDoc 按精确 key 获取文档；大小写不敏感回退。
// 返回深拷贝，调用方修改不会污染 Store 内部缓存。
func (s *Store) GetDoc(key string) (*ProtocolDoc, error) {
	if err := s.ensureLoaded(); err != nil {
		return nil, err
	}
	key = strings.TrimSpace(key)
	if key == "" {
		return nil, errors.New("packetdoc: 文档 key 为空")
	}
	if doc, ok := s.docs[key]; ok && doc != nil {
		return cloneProtocolDoc(doc), nil
	}
	if doc, ok := s.byLower[strings.ToLower(key)]; ok && doc != nil {
		if logger.IsVerboseEnabled() {
			logger.Verbose("PacketDoc", "-", "协议文档大小写不敏感命中: key=%q", key)
		}
		return cloneProtocolDoc(doc), nil
	}
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("PacketDoc", "-", "未找到协议文档: key=%q", key)
	}
	return nil, fmt.Errorf("packetdoc: 未找到文档 %q", key)
}

// cloneProtocolDoc 深拷贝文档（含 Sections 切片与 AnchorSectionMap 映射）。
func cloneProtocolDoc(doc *ProtocolDoc) *ProtocolDoc {
	if doc == nil {
		return nil
	}
	out := *doc
	if doc.Sections != nil {
		out.Sections = make([]DocSection, len(doc.Sections))
		copy(out.Sections, doc.Sections)
	}
	if doc.AnchorSectionMap != nil {
		out.AnchorSectionMap = make(map[string]string, len(doc.AnchorSectionMap))
		for k, v := range doc.AnchorSectionMap {
			out.AnchorSectionMap[k] = v
		}
	}
	return &out
}

// Search 按标题/摘要/章节标题/正文进行大小写无关检索。
// 文档资产加载失败时返回错误，调用方不再把失败误当作空结果。
func (s *Store) Search(query string, limit int) ([]DocSearchResult, error) {
	start := time.Now()
	if err := s.ensureLoaded(); err != nil {
		return nil, err
	}
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return []DocSearchResult{}, nil
	}
	if limit <= 0 {
		limit = defaultSearchLimit
	}
	if limit > maxSearchLimit {
		limit = maxSearchLimit
	}
	keys := make([]string, 0, len(s.docs))
	for key := range s.docs {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	type scored struct {
		key     string
		score   int
		snippet string
	}
	var hits []scored
	for _, key := range keys {
		doc := s.docs[key]
		if doc == nil {
			continue
		}
		text := s.texts[key]
		lowerText := strings.ToLower(text)
		found := strings.Contains(lowerText, q)
		score := 0
		title := strings.ToLower(doc.Title)
		switch {
		case title == q:
			score += 4
		case strings.Contains(title, q):
			score += 3
		}
		abstract := strings.ToLower(doc.Abstract)
		if abstract != "" && strings.Contains(abstract, q) {
			score += 2
			found = true
		}
		for _, sec := range doc.Sections {
			if strings.Contains(strings.ToLower(sec.Title), q) {
				score += 2
				found = true
				break
			}
		}
		snippet := ""
		if found {
			score++
			snippet = snippetAround(lowerText, text, q)
		}
		if found && score > 0 {
			hits = append(hits, scored{key: key, score: score, snippet: snippet})
		}
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score > hits[j].score
		}
		return hits[i].key < hits[j].key
	})
	totalHits := len(hits)
	if len(hits) > limit {
		hits = hits[:limit]
	}
	results := make([]DocSearchResult, 0, len(hits))
	for _, h := range hits {
		doc := s.docs[h.key]
		results = append(results, DocSearchResult{
			Key:      h.key,
			Title:    doc.Title,
			Abstract: doc.Abstract,
			Snippet:  h.snippet,
		})
	}
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("PacketDoc", "-", "协议文档检索完成: queryLen=%d limit=%d totalHits=%d returned=%d elapsedMs=%d",
			len(q), limit, totalHits, len(results), time.Since(start).Milliseconds())
	}
	return results, nil
}

// GetFigureDataURI 读取内嵌配图并返回 data URI（严格路径校验）。
func (s *Store) GetFigureDataURI(relPath string) (string, error) {
	if err := s.ensureLoaded(); err != nil {
		return "", err
	}
	clean, err := validateFigureRelPath(relPath)
	if err != nil {
		logger.Warn("PacketDoc", "-", "拒绝非法配图路径: path=%q err=%v", relPath, err)
		return "", err
	}
	data, err := fs.ReadFile(s.fsys, path.Join(assetsDir, figuresDirName, clean))
	if err != nil {
		logger.Warn("PacketDoc", "-", "读取内嵌配图失败: path=%q err=%v", clean, err)
		return "", fmt.Errorf("packetdoc: 读取配图失败: %w", err)
	}
	mime, err := figureMime(clean)
	if err != nil {
		logger.Warn("PacketDoc", "-", "不支持的配图 MIME 类型: path=%q err=%v", clean, err)
		return "", err
	}
	return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}

const (
	assetsDir      = "assets"
	figuresDirName = "figures"
)

// validateFigureRelPath 严格校验相对路径：拒绝目录穿越、反斜杠、绝对路径、
// 非图片扩展名与控制字符。
func validateFigureRelPath(relPath string) (string, error) {
	p := strings.TrimSpace(relPath)
	if p == "" {
		return "", errors.New("packetdoc: 配图路径为空")
	}
	if strings.ContainsAny(p, "\\") {
		return "", errors.New("packetdoc: 配图路径不允许反斜杠")
	}
	if strings.HasPrefix(p, "/") || strings.Contains(p, ":") {
		return "", errors.New("packetdoc: 配图路径不允许绝对路径")
	}
	for _, r := range p {
		if r < 0x20 || r == 0x7f {
			return "", errors.New("packetdoc: 配图路径包含控制字符")
		}
	}
	if !utf8.ValidString(p) {
		return "", errors.New("packetdoc: 配图路径不是有效 UTF-8")
	}
	segments := strings.Split(p, "/")
	for _, seg := range segments {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("packetdoc: 配图路径包含非法路径段 %q", seg)
		}
	}
	_, err := url.PathUnescape(p)
	if err != nil {
		return "", errors.New("packetdoc: 配图路径包含非法转义")
	}
	ext := strings.TrimPrefix(strings.ToLower(path.Ext(p)), ".")
	if _, ok := figureMimeByExt[ext]; !ok {
		return "", fmt.Errorf("packetdoc: 不支持的图片类型 %q", ext)
	}
	return p, nil
}

// figureMime 按扩展名返回 MIME 类型。
func figureMime(p string) (string, error) {
	ext := strings.TrimPrefix(strings.ToLower(path.Ext(p)), ".")
	mime, ok := figureMimeByExt[ext]
	if !ok {
		return "", fmt.Errorf("packetdoc: 不支持的图片类型 %q", ext)
	}
	return mime, nil
}

// docText 拼接文档纯文本（intro + 各章节），供检索使用。
func docText(doc *ProtocolDoc) string {
	var sb strings.Builder
	sb.WriteString(doc.Title)
	sb.WriteString("\n")
	if doc.Abstract != "" {
		sb.WriteString(doc.Abstract)
		sb.WriteString("\n")
	}
	sb.WriteString(htmlToText(doc.IntroHTML))
	for _, sec := range doc.Sections {
		sb.WriteString(sec.Title)
		sb.WriteString("\n")
		sb.WriteString(htmlToText(sec.HTML))
	}
	return sb.String()
}

// htmlToText 剥离 HTML 标签得到纯文本。
func htmlToText(h string) string {
	if h == "" {
		return ""
	}
	text := htmlTagPattern.ReplaceAllString(h, " ")
	text = htmlEntitiesReplacer.Replace(text)
	return strings.Join(strings.Fields(text), " ")
}

// snippetAround 在文本中定位 query（大小写不敏感）并截取上下文片段。
// lowerText 为调用方已计算的小写文本（保留参数以兼容调用约定）；定位直接以 text 为准，
// 避免 strings.ToLower 改变 UTF-8 字节长度时用 lowerText 的字节偏移切割 text 造成错位/越界。
func snippetAround(_ string, text string, query string) string {
	start, end := findFold(text, query)
	if start < 0 {
		// 摘要兜底。
		return truncateRunes(strings.TrimSpace(text), maxSnippetRunes)
	}
	s := start - 40
	if s < 0 {
		s = 0
	}
	// 上下文按字节扩展：匹配片段在 text 中的实际结束偏移（end）+ 120 字节。
	e := end + 120
	if e > len(text) {
		e = len(text)
	}
	if s > len(text) {
		s = len(text)
	}
	if e < s {
		e = s
	}
	// 按字符边界收缩。
	for s > 0 && s < len(text) && !utf8.RuneStart(text[s]) {
		s--
	}
	for e < len(text) && !utf8.RuneStart(text[e]) {
		e++
	}
	snippet := strings.Join(strings.Fields(text[s:e]), " ")
	if s > 0 {
		snippet = "…" + snippet
	}
	if e < len(text) {
		snippet += "…"
	}
	return truncateRunes(snippet, maxSnippetRunes)
}

// findFold 在 text 中按大小写不敏感（与 strings.ToLower 一致的逐 rune 小写比较）
// 查找 query 的首次出现，返回匹配片段在 text 中的字节起止偏移；未找到返回 (-1, -1)。
// 不依赖大小写转换后的字节偏移，因此对大小写映射会改变 UTF-8 字节长度的字符仍然安全。
func findFold(text string, query string) (int, int) {
	if query == "" {
		return 0, 0
	}
	for i := 0; i < len(text); {
		if n, ok := matchFoldPrefix(text[i:], query); ok {
			return i, i + n
		}
		_, size := utf8.DecodeRuneInString(text[i:])
		if size <= 0 {
			break
		}
		i += size
	}
	return -1, -1
}

// matchFoldPrefix 判断 s 是否以 query 的大小写折叠形式开头，返回匹配消耗的 s 字节数。
func matchFoldPrefix(s string, query string) (int, bool) {
	si := 0
	for qi := 0; qi < len(query); {
		qr, qsize := utf8.DecodeRuneInString(query[qi:])
		if qsize <= 0 {
			break
		}
		if si >= len(s) {
			return 0, false
		}
		sr, ssize := utf8.DecodeRuneInString(s[si:])
		if ssize <= 0 {
			return 0, false
		}
		if unicode.ToLower(sr) != unicode.ToLower(qr) {
			return 0, false
		}
		si += ssize
		qi += qsize
	}
	return si, true
}

// truncateRunes 按 rune 数截断。
func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}
