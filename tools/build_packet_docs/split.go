package main

import (
	"fmt"
	"strings"

	"github.com/NetWeaverGo/core/internal/packetdoc"
	"golang.org/x/net/html"
)

// piece 文档的一个连续片段（intro 或章节）的待渲染节点集合。
type piece struct {
	id    string
	nodes []*html.Node
	// extra 记录归属本片段的容器节点（如 div.section/sectionTab），
	// 用于把容器自身携带的 id 归入本片段。
	extra map[*html.Node]bool
}

// sectionDraft 章节草稿（尚未序列化）。
type sectionDraft struct {
	title string
	piece *piece
}

// firstElementChild 返回第一个元素子节点。
func firstElementChild(n *html.Node) *html.Node {
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if c.Type == html.ElementNode {
			return c
		}
	}
	return nil
}

// isHeading 判断元素是否为指定级别的标题标签。
func isHeading(n *html.Node, levels ...string) bool {
	if n.Type != html.ElementNode {
		return false
	}
	for _, l := range levels {
		if strings.EqualFold(n.Data, l) {
			return true
		}
	}
	return false
}

// splitHeadingOf 顶层分块标题：节点自身是 h2/h3/h4，或其首个元素子节点是。
func splitHeadingOf(n *html.Node) *html.Node {
	if isHeading(n, "h2", "h3", "h4") {
		return n
	}
	if n.Type == html.ElementNode {
		if fc := firstElementChild(n); fc != nil && isHeading(fc, "h2", "h3", "h4") {
			return fc
		}
	}
	return nil
}

// sectionHeadingOf 章节标题：节点自身是 h2..h6，或其首个元素子节点是。
func sectionHeadingOf(n *html.Node) *html.Node {
	if isHeading(n, "h2", "h3", "h4", "h5", "h6") {
		return n
	}
	if n.Type == html.ElementNode {
		if fc := firstElementChild(n); fc != nil && isHeading(fc, "h2", "h3", "h4", "h5", "h6") {
			return fc
		}
	}
	return nil
}

// isH1Title 判断节点是否为文档主标题 h1。
func isH1Title(n *html.Node) bool {
	return n.Type == html.ElementNode && strings.EqualFold(n.Data, "h1")
}

// isEmptyAnchor 判断是否为无文本内容的锚点元素（仅用于跳转定位）。
func isEmptyAnchor(n *html.Node) bool {
	if n.Type != html.ElementNode || !strings.EqualFold(n.Data, "a") {
		return false
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if c.Type == html.ElementNode {
			return false
		}
	}
	return strings.TrimSpace(textOf(n)) == ""
}

// introNodesFor 收集第一个 sectionTitleTab 之前的全部内容节点（按文档序，
// 含 h1 与空锚点，渲染时再过滤）。收集完成后由调用方统一从树上摘除。
func introNodesFor(stt *html.Node, box *html.Node) []*html.Node {
	// 链条：stt -> 其各层祖先（内层在前，最外层为 box 的直接子节点）。
	var chain []*html.Node
	for p := stt.Parent; p != nil && p != box; p = p.Parent {
		chain = append(chain, p)
	}
	var intro []*html.Node
	appendPrev := func(n *html.Node) {
		var rev []*html.Node
		for s := n.PrevSibling; s != nil; s = s.PrevSibling {
			rev = append(rev, s)
		}
		for j := len(rev) - 1; j >= 0; j-- {
			intro = append(intro, rev[j])
		}
	}
	// 从最外层祖先到 stt 本身，依次收集各链上节点之前的兄弟节点。
	for i := len(chain) - 1; i >= 0; i-- {
		appendPrev(chain[i])
	}
	appendPrev(stt)
	return intro
}

// filterIntroNodes 过滤 intro 渲染列表：剔除 h1 主标题。
func filterIntroNodes(nodes []*html.Node) []*html.Node {
	out := make([]*html.Node, 0, len(nodes))
	for _, n := range nodes {
		if isH1Title(n) {
			continue
		}
		out = append(out, n)
	}
	return out
}

// tabTitles 读取 sectionTitleTab 内 <ul><li> 的标签标题。
func tabTitles(stt *html.Node) []string {
	var titles []string
	var ul *html.Node
	for c := stt.FirstChild; c != nil; c = c.NextSibling {
		if c.Type == html.ElementNode && strings.EqualFold(c.Data, "ul") {
			ul = c
			break
		}
	}
	if ul == nil {
		return titles
	}
	for li := ul.FirstChild; li != nil; li = li.NextSibling {
		if li.Type != html.ElementNode || !strings.EqualFold(li.Data, "li") {
			continue
		}
		t := textOf(li)
		if t == "" {
			t = defaultSectionTitle
		}
		titles = append(titles, t)
	}
	return titles
}

// collectAnchorsIn 扫描（可能已从树上摘除的）片段节点，
// 将其中的元素 id 与 <a name> 全部映射到指定片段键。
func collectAnchorsIn(nodes []*html.Node, out *packetdoc.ProtocolDoc, id string) {
	if out == nil {
		return
	}
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode {
			if v, ok := attrValue(n, "id"); ok {
				if trimmed := strings.TrimSpace(v); trimmed != "" {
					out.AnchorSectionMap[trimmed] = id
				}
			}
			if strings.EqualFold(n.Data, "a") {
				if v, ok := attrValue(n, "name"); ok {
					if trimmed := strings.TrimSpace(v); trimmed != "" {
						out.AnchorSectionMap[trimmed] = id
					}
				}
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	for _, n := range nodes {
		walk(n)
	}
}

// isSkippableNode 判断是否为可跳过的结构性空白节点（纯空白文本/注释）。
func isSkippableNode(n *html.Node) bool {
	switch n.Type {
	case html.CommentNode, html.DoctypeNode:
		return true
	case html.TextNode:
		return strings.TrimSpace(n.Data) == ""
	default:
		return false
	}
}

// newPiece 构造片段；extra 非空时登记为归属容器。
func newPiece(nodes []*html.Node, extra *html.Node) *piece {
	p := &piece{nodes: nodes}
	if extra != nil {
		p.extra = map[*html.Node]bool{extra: true}
	}
	return p
}

// splitTabbedDoc 处理带 sectionTitleTab 分组的文档：
// 首个分组之前的内容整体保留为 introHtml，其余按分组拆分为章节。
// 支持一篇文档内出现多个分组（BGP OPEN 等 4 篇为两组），绝不丢弃后续分组。
func splitTabbedDoc(box *html.Node, stt *html.Node, out *packetdoc.ProtocolDoc) error {
	introRaw := introNodesFor(stt, box)
	for _, n := range introRaw {
		removeNode(n)
	}
	intro := filterIntroNodes(introRaw)
	flat := topContentNodes(box)
	var drafts []sectionDraft
	for i := 0; i < len(flat); {
		n := flat[i]
		if isSkippableNode(n) {
			i++
			continue
		}
		if hasClassToken(n, "sectionTitleTab") {
			tabs := tabTitles(n)
			i++
			tabIdx := 0
			// 跳过空白节点后逐个消费 sectionTab 兄弟（允许中间夹空白/注释）。
			for i < len(flat) {
				for i < len(flat) && isSkippableNode(flat[i]) {
					i++
				}
				if i >= len(flat) || !hasClassToken(flat[i], "sectionTab") {
					break
				}
				stab := flat[i]
				i++
				childIdx := 0
				for c := stab.FirstChild; c != nil; c = c.NextSibling {
					if c.Type != html.ElementNode {
						continue
					}
					title, content := sectionContentFromContainer(c)
					if title == "" {
						title = fallbackTabTitle(tabs, childIdx)
					}
					childIdx++
					drafts = append(drafts, sectionDraft{title: title, piece: newPiece(content, c)})
				}
				tabIdx++
			}
			// 兼容 sectionTab 作为 sectionTitleTab 子节点的变体。
			if tabIdx == 0 {
				for c := n.FirstChild; c != nil; c = c.NextSibling {
					if c.Type == html.ElementNode && hasClassToken(c, "sectionTab") {
						title, content := sectionContentFromContainer(firstElementChild(c))
						if title == "" {
							title = defaultSectionTitle
						}
						drafts = append(drafts, sectionDraft{title: title, piece: newPiece(content, c)})
					}
				}
			}
			continue
		}
		// 分组之间的游离章节（如 BGP OPEN 的“OPEN报文扩展”）。
		// 注意：上方 continue 已处理 STT 分支，此处必然是游离节点。
		if heading := sectionHeadingOf(n); heading != nil {
			if isHeading(n, "h2", "h3", "h4", "h5", "h6") {
				// 裸标题节点本身即标题，无独立内容。
				drafts = append(drafts, sectionDraft{title: textOf(heading), piece: newPiece(nil, nil)})
			} else {
				title, content := sectionContentFromContainer(n)
				drafts = append(drafts, sectionDraft{title: title, piece: newPiece(content, n)})
			}
			i++
			continue
		}
		// 游离的非标题节点：并入上一章节，尚未有章节时并入 intro。
		if len(drafts) > 0 {
			last := drafts[len(drafts)-1]
			last.piece.nodes = append(last.piece.nodes, n)
			drafts[len(drafts)-1] = last
		} else {
			intro = append(intro, n)
		}
		i++
	}
	out.IntroHTML = renderNodes(intro)
	if curRegistry != nil {
		curRegistry.addNodes(intro, introSectionKey)
	}
	// intro 节点已从树上摘除（含被过滤的 h1 与空锚点），需单独扫描其 id/name。
	collectAnchorsIn(introRaw, out, introSectionKey)
	finalizeSections(drafts, out)
	return nil
}

func fallbackTabTitle(tabs []string, idx int) string {
	switch {
	case idx < len(tabs):
		return tabs[idx]
	case len(tabs) > 0:
		return tabs[len(tabs)-1]
	default:
		return defaultSectionTitle
	}
}

// sectionContentFromContainer 从章节容器（div.section 等）提取标题与内容节点。
func sectionContentFromContainer(container *html.Node) (string, []*html.Node) {
	if container == nil {
		return "", nil
	}
	var content []*html.Node
	title := ""
	for c := container.FirstChild; c != nil; c = c.NextSibling {
		if title == "" && isHeading(c, "h2", "h3", "h4", "h5", "h6") {
			title = textOf(c)
			continue
		}
		content = append(content, c)
	}
	return strings.TrimSpace(title), content
}

// splitPlainDoc 处理无 sectionTitleTab 的文档：顶层标题 >= 2 时按标题分块，
// 否则整体作为单一章节“报文解析”。
func splitPlainDoc(box *html.Node, out *packetdoc.ProtocolDoc) {
	flat := topContentNodes(box)
	// 剔除主标题 h1。
	var nodes []*html.Node
	for _, n := range flat {
		if isH1Title(n) {
			continue
		}
		nodes = append(nodes, n)
	}
	headingCount := 0
	for _, n := range nodes {
		if splitHeadingOf(n) != nil {
			headingCount++
		}
	}
	if headingCount < 2 {
		finalizeSections([]sectionDraft{{title: defaultSectionTitle, piece: newPiece(nodes, nil)}}, out)
		return
	}
	var drafts []sectionDraft
	var intro []*html.Node
	var current *sectionDraft
	for _, n := range nodes {
		if heading := splitHeadingOf(n); heading != nil {
			d := sectionDraft{title: textOf(heading), piece: newPiece(nil, nil)}
			if n.Type == html.ElementNode && !isHeading(n, "h2", "h3", "h4") {
				// 标题位于容器（div.section）内：容器归属本章节，内容为其子节点（去掉标题）。
				d.piece.nodes = sectionContentNodes(n, heading)
				d.piece.extra = map[*html.Node]bool{n: true}
			}
			drafts = append(drafts, d)
			current = &drafts[len(drafts)-1]
			continue
		}
		if current != nil {
			current.piece.nodes = append(current.piece.nodes, n)
		} else {
			intro = append(intro, n)
		}
	}
	finalizeSections(drafts, out)
	if len(intro) > 0 {
		out.IntroHTML = renderNodes(intro)
		if curRegistry != nil {
			curRegistry.addNodes(intro, introSectionKey)
		}
	}
}

// sectionContentNodes 收集容器内除标题外的全部子节点。
func sectionContentNodes(container *html.Node, heading *html.Node) []*html.Node {
	var content []*html.Node
	for c := container.FirstChild; c != nil; c = c.NextSibling {
		if c == heading {
			continue
		}
		content = append(content, c)
	}
	return content
}

// finalizeSections 为章节草稿分配 sec-N 编号并序列化 HTML。
func finalizeSections(drafts []sectionDraft, out *packetdoc.ProtocolDoc) {
	for i, d := range drafts {
		sec := packetdoc.DocSection{
			ID:    fmt.Sprintf("sec-%d", i+1),
			Title: d.title,
			HTML:  renderNodes(d.piece.nodes),
		}
		out.Sections = append(out.Sections, sec)
		registerPiece(d.piece, sec.ID)
	}
	if out.Sections == nil {
		out.Sections = []packetdoc.DocSection{}
	}
}