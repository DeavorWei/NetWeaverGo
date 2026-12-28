// Command build_packet_docs 将华为 HedEx 导出的《报文详细介绍》HTML 文档集
// （navi.xml + message/*.html + figure/image 图片）转换为可 go:embed 的
// internal/packetdoc/assets 资产：protocol_docs.json.gz + figures/<subdir>/<file>。
//
// 用法：
//
//	go run ./tools/build_packet_docs -src <HedEx resources 目录> -out internal/packetdoc/assets
package main

import (
	"bytes"
	"encoding/xml"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/NetWeaverGo/core/internal/packetdoc"
	"golang.org/x/net/html"
	"golang.org/x/text/encoding/simplifiedchinese"
)

const (
	// docFigureClass 重写后技术配图统一使用的 CSS 类。
	docFigureClass = "doc-figure-img"
	// figureURLScheme 前端内部图片协议。
	figureURLScheme = "packet-figure://"
	// defaultSectionTitle 无标题文档的兜底章节名。
	defaultSectionTitle = "报文解析"
	// introSectionKey 章节映射表中 intro 片段的键。
	introSectionKey = "intro"
	// huaweiCopyrightText HedEx 页脚版权文本特征，命中即整块剔除。
	huaweiCopyrightText = "华为技术有限公司"
	// copyrightMarkText 版权标记。
	copyrightMarkText = "版权所有"
)

func main() {
	var (
		src = flag.String("src", "", "HedEx 导出 resources 目录（含 navi.xml 与 message/）")
		out = flag.String("out", "internal/packetdoc/assets", "输出资产目录")
	)
	flag.Parse()
	if strings.TrimSpace(*src) == "" {
		fmt.Fprintln(os.Stderr, "必须通过 -src 指定 HedEx resources 目录")
		os.Exit(2)
	}
	report, err := build(*src, *out)
	if err != nil {
		fmt.Fprintf(os.Stderr, "构建失败: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("已生成 %s：文档 %d 篇，图片 %d 个，警告 %d 条\n", *out, report.Docs, report.Figures, len(report.Warnings))
	for _, w := range report.Warnings {
		fmt.Printf("  [warn] %s\n", w)
	}
}

// buildReport 构建结果统计。
type buildReport struct {
	Docs     int
	Figures  int
	Warnings []string
}

// naviTopic navi.xml 中递归的 <topic> 节点。
type naviTopic struct {
	Text   string      `xml:"txt,attr"`
	URL    string      `xml:"url,attr"`
	ID     string      `xml:"id,attr"`
	Topics []naviTopic `xml:"topic"`
}

type naviRoot struct {
	XMLName xml.Name    `xml:"topics"`
	Topics  []naviTopic `xml:"topic"`
}

// docRef 按导航顺序展开后的文档引用。
type docRef struct {
	Key    string
	NavID  string
	Title  string
	Parent string
}

// flattenNavi 将 navi 树按深度优先顺序展开为文档引用列表，并同步生成导航树。
func flattenNavi(root naviRoot) (docs []docRef, nav []packetdoc.DocNavNode, keys map[string]string, err error) {
	keys = map[string]string{} // 小写文件基名 -> 规范 doc key
	var walk func(topics []naviTopic, parent string) ([]packetdoc.DocNavNode, error)
	walk = func(topics []naviTopic, parent string) ([]packetdoc.DocNavNode, error) {
		nodes := make([]packetdoc.DocNavNode, 0, len(topics))
		for _, t := range topics {
			base := pathBase(t.URL)
			if base == "" {
				return nil, fmt.Errorf("navi.xml 中存在无 url 的 topic: %q", t.Text)
			}
			key := strings.TrimSuffix(base, ".html")
			if prev, dup := keys[strings.ToLower(base)]; dup && prev != key {
				return nil, fmt.Errorf("navi.xml 中存在大小写冲突的 topic url: %q", t.URL)
			}
			keys[strings.ToLower(base)] = key
			ref := docRef{Key: key, NavID: t.ID, Title: t.Text, Parent: parent}
			docs = append(docs, ref)
			children, err := walk(t.Topics, key)
			if err != nil {
				return nil, err
			}
			node := packetdoc.DocNavNode{ID: t.ID, Title: t.Text, Key: key}
			if len(children) > 0 {
				node.Children = children
			}
			nodes = append(nodes, node)
		}
		return nodes, nil
	}
	nav, err = walk(root.Topics, "")
	return docs, nav, keys, err
}

// pathBase 提取 url 的文件基名（兼容 message/xxx.html 与 ../message/xxx.html）。
func pathBase(u string) string {
	u = strings.TrimSpace(u)
	if i := strings.IndexAny(u, "#?"); i >= 0 {
		u = u[:i]
	}
	u = strings.ReplaceAll(u, "\\", "/")
	if i := strings.LastIndex(u, "/"); i >= 0 {
		u = u[i+1:]
	}
	return strings.TrimSpace(u)
}

// build 从 HedEx resources 目录生成完整资产目录。
func build(srcDir string, outDir string) (buildReport, error) {
	if strings.TrimSpace(outDir) == "" || outDir == "." {
		return buildReport{}, errors.New("输出目录非法")
	}
	absOut, err := filepath.Abs(outDir)
	if err != nil {
		return buildReport{}, err
	}
	if err := ensureSafeOutDir(absOut); err != nil {
		return buildReport{}, err
	}
	bundle, wanted, warnings, err := buildBundle(srcDir)
	if err != nil {
		return buildReport{}, err
	}
	// 先在目标父目录的临时暂存目录完整写入 figures 与 protocol_docs.json.gz，
	// 全部成功后再安全替换旧产物；任一步失败都保留原目录不损坏。
	parent := filepath.Dir(absOut)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return buildReport{}, err
	}
	stageDir, err := os.MkdirTemp(parent, ".packet-docs-stage-*")
	if err != nil {
		return buildReport{}, fmt.Errorf("创建暂存目录失败: %w", err)
	}
	defer os.RemoveAll(stageDir)
	figures, err := copyFigures(srcDir, stageDir, wanted)
	if err != nil {
		return buildReport{}, err
	}
	bundle.Index.FigureCount = figures
	if err := writeBundle(stageDir, bundle); err != nil {
		return buildReport{}, err
	}
	if err := publishStaged(stageDir, absOut); err != nil {
		return buildReport{}, err
	}
	return buildReport{Docs: len(bundle.Docs), Figures: figures, Warnings: warnings}, nil
}

// ensureSafeOutDir 防止误删非资产目录：目标目录内只允许出现资产清单内的条目。
func ensureSafeOutDir(absOut string) error {
	entries, err := os.ReadDir(absOut)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	allowed := map[string]bool{"figures": true, "protocol_docs.json.gz": true}
	for _, e := range entries {
		if !allowed[e.Name()] {
			return fmt.Errorf("输出目录 %s 含未知条目 %q，拒绝清空（请指定空的或专用资产目录）", absOut, e.Name())
		}
	}
	return nil
}

// buildBundle 解析全部文档并生成内存中的 DocBundle；wanted 返回需拷贝的图片集合。
func buildBundle(srcDir string) (*packetdoc.DocBundle, map[string]bool, []string, error) {
	naviData, err := os.ReadFile(filepath.Join(srcDir, "navi.xml"))
	if err != nil {
		return nil, nil, nil, fmt.Errorf("读取 navi.xml 失败: %w", err)
	}
	var root naviRoot
	if err := xml.Unmarshal(bytes.TrimSpace(naviData), &root); err != nil {
		return nil, nil, nil, fmt.Errorf("解析 navi.xml 失败: %w", err)
	}
	docs, nav, keys, err := flattenNavi(root)
	if err != nil {
		return nil, nil, nil, err
	}
	if len(docs) == 0 {
		return nil, nil, nil, errors.New("navi.xml 中没有任何 topic")
	}
	msgDir := filepath.Join(srcDir, "message")
	htmlFiles, err := listHTMLFiles(msgDir)
	if err != nil {
		return nil, nil, nil, err
	}
	figures, err := buildFigureIndex(msgDir)
	if err != nil {
		return nil, nil, nil, err
	}
	warnings := make([]string, 0, 8)
	wanted := map[string]bool{}
	bundle := &packetdoc.DocBundle{
		Index: packetdoc.DocIndex{
			Version:  "1",
			BuiltAt:  timeNowUTC(),
			Source:   filepath.Base(filepath.Clean(srcDir)),
			DocCount: len(docs),
			Nav:      nav,
		},
		Docs: make(map[string]*packetdoc.ProtocolDoc, len(docs)),
	}
	for _, ref := range docs {
		fname, ok := htmlFiles[strings.ToLower(ref.Key+".html")]
		if !ok {
			return nil, nil, nil, fmt.Errorf("文档 %s 在 message 目录中不存在（含大小写解析）", ref.Key)
		}
		raw, err := os.ReadFile(filepath.Join(msgDir, fname))
		if err != nil {
			return nil, nil, nil, fmt.Errorf("读取文档 %s 失败: %w", ref.Key, err)
		}
		doc, docWarns, err := convertDocWithFigures(ref, raw, keys, figures, wanted)
		if err != nil {
			return nil, nil, nil, fmt.Errorf("转换文档 %s 失败: %w", ref.Key, err)
		}
		for _, w := range docWarns {
			warnings = append(warnings, ref.Key+": "+w)
		}
		bundle.Docs[ref.Key] = &doc
	}
	return bundle, wanted, warnings, nil
}

// listHTMLFiles 构建 message 目录的小写文件名 -> 真实文件名映射（大小写不敏感解析）。
func listHTMLFiles(msgDir string) (map[string]string, error) {
	entries, err := os.ReadDir(msgDir)
	if err != nil {
		return nil, fmt.Errorf("读取 message 目录失败: %w", err)
	}
	files := map[string]string{}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if !strings.EqualFold(filepath.Ext(name), ".html") {
			continue
		}
		files[strings.ToLower(name)] = name
	}
	return files, nil
}

// figureDirs 技术配图所在子目录（保持相对引用的子目录名）。
var figureDirs = []string{"figure", "image"}

// convertDoc 将单篇 GB18030 HTML 文档转换为 ProtocolDoc。
// 保留旧签名兼容不解析图片索引的调用方；buildBundle 使用 convertDocWithFigures 显式传入图片索引。
func convertDoc(ref docRef, raw []byte, keys map[string]string, wanted map[string]bool) (packetdoc.ProtocolDoc, []string, error) {
	return convertDocWithFigures(ref, raw, keys, nil, wanted)
}

// convertDocWithFigures 是 convertDoc 的显式图片索引版本（无包级可变状态，可并发调用）。
func convertDocWithFigures(ref docRef, raw []byte, keys map[string]string, figures map[string]map[string]string, wanted map[string]bool) (packetdoc.ProtocolDoc, []string, error) {
	var warnings []string
	utf8Doc, err := decodeGB18030(raw)
	if err != nil {
		return packetdoc.ProtocolDoc{}, nil, err
	}
	if strings.Contains(utf8Doc, "\uFFFD") {
		warnings = append(warnings, "存在无法解码的 GB18030 字节（已替换为 U+FFFD）")
	}
	doc, err := html.Parse(strings.NewReader(utf8Doc))
	if err != nil {
		return packetdoc.ProtocolDoc{}, nil, err
	}
	body := findElement(doc, "body")
	if body == nil {
		return packetdoc.ProtocolDoc{}, nil, errors.New("HTML 缺少 body")
	}
	removeChrome(body)
	removeCopyrightBlocks(body)
	processImagesWithIndex(body, figures, wanted, &warnings)
	normalizeLinks(body, keys)

	title := extractTitle(doc, ref.Title)
	abstract := extractAbstract(doc)

	box := findArticleBox(body)
	if box == nil {
		return packetdoc.ProtocolDoc{}, nil, errors.New("HTML 缺少 articleBoxWithoutHead 且无 body 可用")
	}
	out := packetdoc.ProtocolDoc{
		Key:              ref.Key,
		NavID:            ref.NavID,
		Title:            title,
		Abstract:         abstract,
		Parent:           ref.Parent,
		Sections:         []packetdoc.DocSection{},
		AnchorSectionMap: map[string]string{},
	}
	if stt := findFirstSectionTitleTab(box); stt != nil {
		if err := splitTabbedDocWithWarnings(box, stt, &out, &warnings); err != nil {
			return packetdoc.ProtocolDoc{}, nil, err
		}
	} else {
		splitPlainDocWithWarnings(box, &out, &warnings)
	}
	collectRenderedAnchors(&out)
	return out, warnings, nil
}

// decodeGB18030 将 HedEx 的 GB18030 字节流解码为 UTF-8。
func decodeGB18030(raw []byte) (string, error) {
	out, err := simplifiedchinese.GB18030.NewDecoder().Bytes(raw)
	if err != nil {
		return "", fmt.Errorf("GB18030 解码失败: %w", err)
	}
	return string(out), nil
}

// findElement 在文档树中查找第一个指定标签的元素。
func findElement(n *html.Node, tag string) *html.Node {
	if n == nil {
		return nil
	}
	if n.Type == html.ElementNode && n.Data == tag {
		return n
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if found := findElement(c, tag); found != nil {
			return found
		}
	}
	return nil
}

// attrValue 读取元素属性；不存在时返回空串与 false。
func attrValue(n *html.Node, key string) (string, bool) {
	for _, a := range n.Attr {
		if strings.EqualFold(a.Key, key) {
			return a.Val, true
		}
	}
	return "", false
}

// setAttr 覆盖或新增元素属性。
func setAttr(n *html.Node, key string, val string) {
	for i := range n.Attr {
		if strings.EqualFold(n.Attr[i].Key, key) {
			n.Attr[i].Val = val
			return
		}
	}
	n.Attr = append(n.Attr, html.Attribute{Key: key, Val: val})
}

// removeAttr 删除元素属性。
func removeAttr(n *html.Node, key string) {
	kept := n.Attr[:0]
	for _, a := range n.Attr {
		if !strings.EqualFold(a.Key, key) {
			kept = append(kept, a)
		}
	}
	n.Attr = kept
}

// classList 将元素的 class 拆分为小写 token 列表。
func classList(n *html.Node) []string {
	cls, ok := attrValue(n, "class")
	if !ok || strings.TrimSpace(cls) == "" {
		return nil
	}
	parts := strings.Fields(cls)
	for i := range parts {
		parts[i] = strings.ToLower(parts[i])
	}
	return parts
}

// hasClassToken 判断元素 class 是否包含指定 token。
func hasClassToken(n *html.Node, token string) bool {
	tok := strings.ToLower(token)
	for _, c := range classList(n) {
		if c == tok {
			return true
		}
	}
	return false
}

// textOf 提取元素可见文本并压缩空白。
func textOf(n *html.Node) string {
	var sb strings.Builder
	var walk func(*html.Node)
	walk = func(x *html.Node) {
		if x.Type == html.TextNode {
			sb.WriteString(x.Data)
		}
		for c := x.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(n)
	return strings.Join(strings.Fields(sb.String()), " ")
}

// removeChrome 删除 HedEx 页面脚手架：脚本、样式、页脚导航、反馈表单等。
func removeChrome(root *html.Node) {
	var removals []*html.Node
	var unwraps []*html.Node
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
		if n.Type != html.ElementNode {
			return
		}
		switch strings.ToLower(n.Data) {
		case "script", "style", "iframe", "object", "embed", "form", "input", "link":
			removals = append(removals, n)
			return
		}
		// 仅按精确 class token 或明确的 id 识别脚手架，避免 containsAny 误伤正文 class
		// （例如 feedback-diagram 这类正文图示容器）。
		if hasChromeClass(n) {
			removals = append(removals, n)
			return
		}
		id, _ := attrValue(n, "id")
		if strings.EqualFold(id, "divHead") {
			removals = append(removals, n)
			return
		}
		// imgResize 只解除包裹元素（span/div）；img 自身携带该 class 时保留图片。
		if hasClassToken(n, "imgResize") && !isVoidElement(n) {
			unwraps = append(unwraps, n)
		}
	}
	walk(root)
	for _, n := range removals {
		if n.Parent != nil {
			n.Parent.RemoveChild(n)
		}
	}
	for _, n := range unwraps {
		if n.Parent != nil {
			unwrapNode(n)
		}
	}
}

// chromeClassTokens 页面脚手架 class 的精确 token 集合（小写）。
// 覆盖页脚导航、反馈、版权条与底部导航按钮等 HedEx 模板容器。
var chromeClassTokens = map[string]bool{
	"footernavbar":                              true,
	"feedback":                                  true,
	"copyrightbottombar":                        true,
	"copyrightbottombar_responsive":             true,
	"copyrightbottombarnoparentlink":            true,
	"copyrightbottombarnoparentlink_responsive": true,
	"bottomnavbtn":                              true,
}

// hasChromeClass 判断元素是否带有精确匹配的脚手架 class token。
func hasChromeClass(n *html.Node) bool {
	for _, c := range classList(n) {
		if chromeClassTokens[c] {
			return true
		}
	}
	return false
}

func containsAny(s string, subs ...string) bool {
	for _, sub := range subs {
		if strings.Contains(s, sub) {
			return true
		}
	}
	return false
}

// maxCopyrightBlockRunes 版权声明节点允许的最大文本长度（按 rune 计）。
const maxCopyrightBlockRunes = 200

// copyrightStructuralTags 版权声明块内不得包含的正文结构标签（出现即视为正文容器，不整块删除）。
var copyrightStructuralTags = map[string]bool{
	"table": true, "pre": true,
	"h1": true, "h2": true, "h3": true, "h4": true, "h5": true, "h6": true,
	"ul": true, "ol": true, "dl": true, "blockquote": true,
	"div": true, "p": true, "section": true, "article": true,
	"header": true, "footer": true, "nav": true, "main": true, "form": true,
	"body": true, "html": true,
}

// hasCopyrightStructuralDescendant 判断节点内是否含正文结构标签（不含节点自身）。
func hasCopyrightStructuralDescendant(n *html.Node) bool {
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if c.Type != html.ElementNode {
			continue
		}
		if copyrightStructuralTags[strings.ToLower(c.Data)] {
			return true
		}
		if hasCopyrightStructuralDescendant(c) {
			return true
		}
	}
	return false
}

// removeCopyrightBlocks 兜底删除内嵌“版权所有…华为技术有限公司”文本的最内层叶级版权声明块。
// 仅匹配不含正文结构（table/pre/h2–h6/div/p 等）且文本较短（<=200 runes）的节点，
// 避免误删包含版权声明的正文说明段落或大容器。
func removeCopyrightBlocks(root *html.Node) {
	var matches []*html.Node
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
		if n.Type != html.ElementNode || n == root {
			return
		}
		text := textOf(n)
		if !strings.Contains(text, copyrightMarkText) || !strings.Contains(text, huaweiCopyrightText) {
			return
		}
		if utf8.RuneCountInString(text) > maxCopyrightBlockRunes {
			return
		}
		if hasCopyrightStructuralDescendant(n) {
			return
		}
		matches = append(matches, n)
	}
	walk(root)
	// 仅删除最内层命中块，避免误删包含正文的大容器。
	var innermost []*html.Node
	for _, n := range matches {
		nested := false
		for _, m := range matches {
			if m != n && contains(n, m) {
				nested = true
				break
			}
		}
		if !nested {
			innermost = append(innermost, n)
		}
	}
	for _, n := range innermost {
		if n.Parent != nil {
			n.Parent.RemoveChild(n)
		}
	}
}

// contains 判断祖先 a 是否包含节点 b（严格包含，不含相等）。
func contains(a *html.Node, b *html.Node) bool {
	for p := b.Parent; p != nil; p = p.Parent {
		if p == a {
			return true
		}
	}
	return false
}

// voidElements 无需闭合的自闭合元素（小写）。
var voidElements = map[string]bool{
	"br": true, "hr": true, "img": true, "col": true, "area": true,
	"input": true, "embed": true, "link": true, "meta": true,
}

// isVoidElement 判断是否为自闭合元素。
func isVoidElement(n *html.Node) bool {
	if n.Type != html.ElementNode {
		return false
	}
	return voidElements[strings.ToLower(n.Data)]
}

// unwrapNode 用子节点替换节点本身。
func unwrapNode(n *html.Node) {
	parent := n.Parent
	if parent == nil {
		return
	}
	// html 包要求插入的子节点处于游离状态，先摘除再插入。
	for c := n.FirstChild; c != nil; {
		next := c.NextSibling
		n.RemoveChild(c)
		parent.InsertBefore(c, n)
		c = next
	}
	parent.RemoveChild(n)
}

// processImages 处理文档中的 <img>：技术配图改写为 packet-figure://，
// UI 装饰图（public_sys-resources / hedex）整节点删除。
// 保留旧签名用于不提供图片索引的调用方。
func processImages(body *html.Node, wanted map[string]bool, warnings *[]string) {
	processImagesWithIndex(body, nil, wanted, warnings)
}

// processImagesWithIndex 使用显式图片索引处理文档中的 <img>（无包级可变状态）。
func processImagesWithIndex(body *html.Node, figures map[string]map[string]string, wanted map[string]bool, warnings *[]string) {
	var imgs []*html.Node
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode && strings.EqualFold(n.Data, "img") {
			imgs = append(imgs, n)
			return
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(body)
	for _, img := range imgs {
		src, ok := attrValue(img, "src")
		if !ok || strings.TrimSpace(src) == "" {
			removeNode(img)
			continue
		}
		if i := strings.IndexAny(src, "#?"); i >= 0 {
			src = src[:i]
		}
		lower := strings.ToLower(src)
		if containsAny(lower, "public_sys-resources", "hedex") {
			removeNode(img)
			continue
		}
		sep := strings.Index(lower, "/")
		if sep <= 0 {
			removeNode(img)
			*warnings = append(*warnings, "无法识别的图片引用已移除: "+src)
			continue
		}
		sub := lower[:sep]
		rel := lower[sep+1:]
		if !isFigureSubdir(sub) || rel == "" {
			removeNode(img)
			*warnings = append(*warnings, "无法识别的图片引用已移除: "+src)
			continue
		}
		// 大小写不敏感解析磁盘上的真实文件名。
		actual, ok := resolveFigureFile(figures, sub, rel)
		if !ok {
			removeNode(img)
			*warnings = append(*warnings, fmt.Sprintf("引用的图片不存在: %s/%s", sub, rel))
			continue
		}
		wanted[sub+"/"+actual] = true
		setAttr(img, "src", figureURLScheme+sub+"/"+actual)
		setAttr(img, "class", docFigureClass)
		setAttr(img, "loading", "lazy")
		removeAttr(img, "border")
	}
}

func isFigureSubdir(sub string) bool {
	for _, d := range figureDirs {
		if d == sub {
			return true
		}
	}
	return false
}

// resolveFigureFile 在显式传入的图片索引中按子目录与小写文件名查找真实文件名。
func resolveFigureFile(figures map[string]map[string]string, sub string, rel string) (string, bool) {
	if figures == nil {
		return "", false
	}
	idx, ok := figures[sub]
	if !ok {
		return "", false
	}
	actual, ok := idx[strings.ToLower(rel)]
	return actual, ok
}

// buildFigureIndex 扫描 message/figure 与 message/image 子目录，
// 返回大小写不敏感的图片文件索引（子目录 -> 小写文件名 -> 真实文件名）。
// 索引通过返回值显式传递，不使用包级可变状态，多个构建可并发执行。
func buildFigureIndex(msgDir string) (map[string]map[string]string, error) {
	figures := make(map[string]map[string]string, len(figureDirs))
	for _, sub := range figureDirs {
		entries, err := os.ReadDir(filepath.Join(msgDir, sub))
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				figures[sub] = map[string]string{}
				continue
			}
			return nil, fmt.Errorf("读取图片目录 %s 失败: %w", sub, err)
		}
		idx := map[string]string{}
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			idx[strings.ToLower(e.Name())] = e.Name()
		}
		figures[sub] = idx
	}
	return figures, nil
}

// normalizeLinks 将 <a>/<area> 的 href 规范化为 doc://、纯锚点或保留外链。
func normalizeLinks(root *html.Node, keys map[string]string) {
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode {
			tag := strings.ToLower(n.Data)
			if tag == "a" || tag == "area" {
				if href, ok := attrValue(n, "href"); ok {
					if normalized, keep := normalizeHref(href, keys); keep {
						setAttr(n, "href", normalized)
					} else {
						removeAttr(n, "href")
					}
				}
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(root)
}

// normalizeHref 归一化单个链接目标；keep=false 表示应删除 href。
func normalizeHref(href string, keys map[string]string) (string, bool) {
	v := strings.TrimSpace(href)
	if v == "" {
		return "", false
	}
	lower := strings.ToLower(v)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		return v, true
	}
	if strings.HasPrefix(v, "#") {
		return v, true
	}
	if containsAny(lower, "javascript:", "data:") {
		return "", false
	}
	frag := ""
	if i := strings.Index(v, "#"); i >= 0 {
		frag = v[i:]
		v = v[:i]
	}
	if i := strings.IndexAny(v, "?"); i >= 0 {
		v = v[:i]
	}
	base := strings.ToLower(pathBase(v))
	if !strings.HasSuffix(base, ".html") {
		return "", false
	}
	key, ok := keys[base]
	if !ok {
		return "", false
	}
	return "doc://" + key + frag, true
}

// extractTitle 提取文档标题：优先 h1.topicTitle-h1，其次 <title>，最后 navi 标题。
func extractTitle(doc *html.Node, fallback string) string {
	if h1 := findH1TopicTitle(doc); h1 != nil {
		if t := textOf(h1); t != "" {
			return t
		}
	}
	if title := findElement(doc, "title"); title != nil {
		if t := textOf(title); t != "" {
			return t
		}
	}
	return fallback
}

func findH1TopicTitle(doc *html.Node) *html.Node {
	var found *html.Node
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if found != nil {
			return
		}
		if n.Type == html.ElementNode && strings.EqualFold(n.Data, "h1") && hasClassToken(n, "topicTitle-h1") {
			found = n
			return
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(doc)
	return found
}

// extractAbstract 提取 <meta name=description|abstract> 的 content。
func extractAbstract(doc *html.Node) string {
	for _, name := range []string{"description", "abstract"} {
		var found string
		var walk func(*html.Node)
		walk = func(n *html.Node) {
			if found != "" {
				return
			}
			if n.Type == html.ElementNode && strings.EqualFold(n.Data, "meta") {
				if metaName, ok := attrValue(n, "name"); ok && strings.EqualFold(metaName, name) {
					if content, ok := attrValue(n, "content"); ok && strings.TrimSpace(content) != "" {
						found = strings.TrimSpace(content)
						return
					}
				}
			}
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				walk(c)
			}
		}
		walk(doc)
		if found != "" {
			return found
		}
	}
	return ""
}

// findArticleBox 定位 articleBoxWithoutHead 容器，缺失时回退 body。
func findArticleBox(body *html.Node) *html.Node {
	var found *html.Node
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if found != nil {
			return
		}
		if n.Type == html.ElementNode && hasClassToken(n, "articleBoxWithoutHead") {
			found = n
			return
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(body)
	if found != nil {
		return found
	}
	return body
}

// findFirstSectionTitleTab 在文档序中查找第一个 sectionTitleTab。
func findFirstSectionTitleTab(box *html.Node) *html.Node {
	var found *html.Node
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if found != nil {
			return
		}
		if n != box && n.Type == html.ElementNode && hasClassToken(n, "sectionTitleTab") {
			found = n
			return
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(box)
	return found
}

// isPlainDiv 判断是否为无 class/id 的布局包裹 div（可安全穿透收集）。
func isPlainDiv(n *html.Node) bool {
	if n.Type != html.ElementNode || !strings.EqualFold(n.Data, "div") {
		return false
	}
	if _, ok := attrValue(n, "id"); ok {
		return false
	}
	cls, ok := attrValue(n, "class")
	if ok && strings.TrimSpace(cls) != "" {
		return false
	}
	return true
}

// topContentNodes 沿文档序穿透无样式包裹 div，收集顶层内容节点。
func topContentNodes(box *html.Node) []*html.Node {
	var out []*html.Node
	var collect func(*html.Node)
	collect = func(n *html.Node) {
		if isPlainDiv(n) {
			for c := n.FirstChild; c != nil; c = c.NextSibling {
				collect(c)
			}
			return
		}
		out = append(out, n)
	}
	for c := box.FirstChild; c != nil; c = c.NextSibling {
		collect(c)
	}
	return out
}

// removeNode 从树中摘除节点。
func removeNode(n *html.Node) {
	if n.Parent != nil {
		n.Parent.RemoveChild(n)
	}
}
