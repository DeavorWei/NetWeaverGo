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
	"unicode/utf8"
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

// Store 协议文档存储：懒加载内嵌资产，提供索引/正文/检索/图片访问。
type Store struct {
	fsys fs.FS

	once sync.Once
	loadErr error

	index  DocIndex
	docs   map[string]*ProtocolDoc
	byLower map[string]*ProtocolDoc
	texts  map[string]string // key -> 纯文本（检索用）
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
	if s.fsys == nil {
		return errors.New("packetdoc: 资产文件系统未初始化")
	}
	raw, err := fs.ReadFile(s.fsys, path.Join(assetsDir, "protocol_docs.json.gz"))
	if err != nil {
		return fmt.Errorf("packetdoc: 读取文档资产失败: %w", err)
	}
	zr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return fmt.Errorf("packetdoc: 解压文档资产失败: %w", err)
	}
	defer zr.Close()
	decoder := json.NewDecoder(zr)
	decoder.DisallowUnknownFields()
	var bundle DocBundle
	if err := decoder.Decode(&bundle); err != nil {
		return fmt.Errorf("packetdoc: 解析文档资产失败: %w", err)
	}
	if bundle.Docs == nil {
		bundle.Docs = map[string]*ProtocolDoc{}
	}
	s.index = bundle.Index
	s.docs = bundle.Docs
	s.byLower = make(map[string]*ProtocolDoc, len(bundle.Docs))
	s.texts = make(map[string]string, len(bundle.Docs))
	for key, doc := range bundle.Docs {
		if doc == nil {
			continue
		}
		s.byLower[strings.ToLower(key)] = doc
		s.texts[key] = docText(doc)
	}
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
func (s *Store) GetDoc(key string) (*ProtocolDoc, error) {
	if err := s.ensureLoaded(); err != nil {
		return nil, err
	}
	key = strings.TrimSpace(key)
	if key == "" {
		return nil, errors.New("packetdoc: 文档 key 为空")
	}
	if doc, ok := s.docs[key]; ok && doc != nil {
		return doc, nil
	}
	if doc, ok := s.byLower[strings.ToLower(key)]; ok && doc != nil {
		return doc, nil
	}
	return nil, fmt.Errorf("packetdoc: 未找到文档 %q", key)
}

// Search 按标题/摘要/章节标题/正文进行大小写无关检索。
func (s *Store) Search(query string, limit int) []DocSearchResult {
	if err := s.ensureLoaded(); err != nil {
		return []DocSearchResult{}
	}
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return []DocSearchResult{}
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
	return results
}

// GetFigureDataURI 读取内嵌配图并返回 data URI（严格路径校验）。
func (s *Store) GetFigureDataURI(relPath string) (string, error) {
	if err := s.ensureLoaded(); err != nil {
		return "", err
	}
	clean, err := validateFigureRelPath(relPath)
	if err != nil {
		return "", err
	}
	data, err := fs.ReadFile(s.fsys, path.Join(assetsDir, figuresDirName, clean))
	if err != nil {
		return "", fmt.Errorf("packetdoc: 读取配图失败: %w", err)
	}
	mime, err := figureMime(clean)
	if err != nil {
		return "", err
	}
	return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}

const (
	assetsDir       = "assets"
	figuresDirName  = "figures"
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
	text = strings.ReplaceAll(text, "&amp;", "&")
	text = strings.ReplaceAll(text, "&lt;", "<")
	text = strings.ReplaceAll(text, "&gt;", ">")
	text = strings.ReplaceAll(text, "&quot;", "\"")
	text = strings.ReplaceAll(text, "&#39;", "'")
	return strings.Join(strings.Fields(text), " ")
}

// snippetAround 在文本中定位 query 并截取上下文片段。
func snippetAround(lowerText string, text string, query string) string {
	idx := strings.Index(lowerText, query)
	if idx < 0 {
		// 摘要兜底。
		return truncateRunes(strings.TrimSpace(text), maxSnippetRunes)
	}
	start := idx - 40
	if start < 0 {
		start = 0
	}
	end := idx + len([]rune(query)) + 120
	if end > len(text) {
		end = len(text)
	}
	// 按字符边界收缩。
	for start > 0 && !utf8.RuneStart(text[start]) {
		start--
	}
	for end < len(text) && !utf8.RuneStart(text[end]) {
		end++
	}
	snippet := strings.Join(strings.Fields(text[start:end]), " ")
	if start > 0 {
		snippet = "…" + snippet
	}
	if end < len(text) {
		snippet += "…"
	}
	return truncateRunes(snippet, maxSnippetRunes)
}

// truncateRunes 按 rune 数截断。
func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}
