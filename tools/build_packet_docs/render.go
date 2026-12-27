package main

import (
	"strings"

	"github.com/NetWeaverGo/core/internal/packetdoc"
	"golang.org/x/net/html"
)

// safeTags 输出 HTML 白名单标签（小写）。
var safeTags = map[string]bool{
	"div": true, "p": true, "span": true, "br": true, "hr": true,
	"h2": true, "h3": true, "h4": true, "h5": true, "h6": true,
	"ul": true, "ol": true, "li": true,
	"dl": true, "dt": true, "dd": true,
	"table": true, "thead": true, "tbody": true, "tfoot": true,
	"tr": true, "th": true, "td": true, "caption": true,
	"colgroup": true, "col": true,
	"pre": true, "code": true,
	"strong": true, "b": true, "em": true, "i": true, "u": true,
	"sub": true, "sup": true, "blockquote": true,
	"a": true, "img": true, "map": true, "area": true,
}

// voidTags 无需闭合标签的元素。
var voidTags = map[string]bool{
	"br": true, "hr": true, "img": true, "col": true, "area": true,
}

// safeAttrs 输出属性白名单（小写）。
var safeAttrs = map[string]bool{
	"id": true, "name": true, "class": true,
	"href": true, "src": true, "alt": true, "title": true,
	"colspan": true, "rowspan": true, "scope": true,
	"usemap": true, "shape": true, "coords": true, "loading": true,
}

// escText 转义文本节点（& < >）。
func escText(s string) string {
	var sb strings.Builder
	for _, r := range s {
		switch r {
		case '&':
			sb.WriteString("&amp;")
		case '<':
			sb.WriteString("&lt;")
		case '>':
			sb.WriteString("&gt;")
		default:
			sb.WriteRune(r)
		}
	}
	return sb.String()
}

// escAttr 转义属性值（& < > "）。
func escAttr(s string) string {
	return strings.ReplaceAll(strings.ReplaceAll(strings.ReplaceAll(
		strings.ReplaceAll(s, "&", "&amp;"), "<", "&lt;"), ">", "&gt;"), "\"", "&quot;")
}

// renderNodes 严格白名单序列化一组顶层节点（各节点之间以换行分隔）。
func renderNodes(nodes []*html.Node) string {
	var sb strings.Builder
	for _, n := range nodes {
		if sb.Len() > 0 {
			sb.WriteString("\n")
		}
		renderNode(&sb, n)
	}
	return strings.TrimSpace(sb.String())
}

// renderNode 递归序列化单个节点：未知标签退化为纯子内容（unwrap），
// 空锚点不输出（其定位信息已收入 anchorSectionMap）。
func renderNode(sb *strings.Builder, n *html.Node) {
	switch n.Type {
	case html.TextNode:
		sb.WriteString(escText(n.Data))
		return
	case html.ElementNode:
	default:
		return
	}
	tag := strings.ToLower(n.Data)
	if !safeTags[tag] {
		// 未知标签：丢弃标签本身，保留子内容，避免文本丢失。
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			renderNode(sb, c)
		}
		return
	}
	if isEmptyAnchor(n) {
		return
	}
	sb.WriteString("<" + tag)
	for _, a := range n.Attr {
		key := strings.ToLower(a.Key)
		if !safeAttrs[key] || strings.HasPrefix(key, "on") || key == "style" {
			continue
		}
		sb.WriteString(" " + key + "=\"" + escAttr(a.Val) + "\"")
	}
	if voidTags[tag] {
		sb.WriteString(">")
		return
	}
	sb.WriteString(">")
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		renderNode(sb, c)
	}
	sb.WriteString("</" + tag + ">")
}

// collectRenderedAnchors 从最终渲染出的 intro/章节 HTML 中收集锚点映射。
// 只有真实输出到前端的 id 与 <a name> 才会进入 anchorSectionMap，因此不会收录
// 渲染时被移除的 h1、空锚点、未渲染的章节容器，以及被剥除标签的未知元素 id，
// 从根源上避免 anchorSectionMap 出现死锚点。
func collectRenderedAnchors(out *packetdoc.ProtocolDoc) {
	if out == nil {
		return
	}
	out.AnchorSectionMap = map[string]string{}
	collectRenderedAnchorsIn(out.IntroHTML, introSectionKey, out.AnchorSectionMap)
	for _, sec := range out.Sections {
		collectRenderedAnchorsIn(sec.HTML, sec.ID, out.AnchorSectionMap)
	}
}

// collectRenderedAnchorsIn 解析单段渲染后的 HTML，按文档序收集 id 与 <a name>。
func collectRenderedAnchorsIn(rendered, sectionID string, anchors map[string]string) {
	if strings.TrimSpace(rendered) == "" {
		return
	}
	doc, err := html.Parse(strings.NewReader(rendered))
	if err != nil {
		return
	}
	body := findElement(doc, "body")
	if body == nil {
		return
	}
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode {
			if id, ok := attrValue(n, "id"); ok {
				if trimmed := strings.TrimSpace(id); trimmed != "" {
					anchors[trimmed] = sectionID
				}
			}
			if strings.EqualFold(n.Data, "a") {
				if name, ok := attrValue(n, "name"); ok {
					if trimmed := strings.TrimSpace(name); trimmed != "" {
						anchors[trimmed] = sectionID
					}
				}
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	for c := body.FirstChild; c != nil; c = c.NextSibling {
		walk(c)
	}
}
