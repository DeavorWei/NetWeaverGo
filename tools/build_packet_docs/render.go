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

// pieceRegistry 记录片段归属，用于把元素 id / <a name> 映射到 intro 或 sec-N。
type pieceRegistry struct {
	roots      map[*html.Node]string
	containers map[*html.Node]string
}

// curRegistry 当前文档的片段归属表（构建器单线程执行）。
var curRegistry *pieceRegistry

func newPieceRegistry() *pieceRegistry {
	return &pieceRegistry{roots: map[*html.Node]string{}, containers: map[*html.Node]string{}}
}

func (r *pieceRegistry) addNodes(nodes []*html.Node, id string) {
	for _, n := range nodes {
		r.roots[n] = id
	}
}

func (r *pieceRegistry) addContainer(n *html.Node, id string) {
	if n != nil {
		r.containers[n] = id
	}
}

// registerPiece 将片段（含归属容器）登记到当前归属表。
func registerPiece(p *piece, id string) {
	if curRegistry == nil {
		return
	}
	curRegistry.addNodes(p.nodes, id)
	if p.extra != nil {
		for n := range p.extra {
			curRegistry.addContainer(n, id)
		}
	}
}

// resolveOwner 解析节点所属片段：自身或祖先命中片段根/容器即返回，
// 否则视为 intro（body 顶级空锚点、h1 等）。
func resolveOwner(n *html.Node) string {
	if curRegistry == nil {
		return introSectionKey
	}
	for x := n; x != nil; x = x.Parent {
		if id, ok := curRegistry.roots[x]; ok {
			return id
		}
		if id, ok := curRegistry.containers[x]; ok {
			return id
		}
	}
	return introSectionKey
}

// collectAnchors 遍历 body，把全部元素 id 与 <a name> 映射到所属片段。
func collectAnchors(body *html.Node, out *packetdoc.ProtocolDoc) {
	if curRegistry == nil || out == nil {
		return
	}
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode {
			if id, ok := attrValue(n, "id"); ok {
				if trimmed := strings.TrimSpace(id); trimmed != "" {
					out.AnchorSectionMap[trimmed] = resolveOwner(n)
				}
			}
			if strings.EqualFold(n.Data, "a") {
				if name, ok := attrValue(n, "name"); ok {
					if trimmed := strings.TrimSpace(name); trimmed != "" {
						out.AnchorSectionMap[trimmed] = resolveOwner(n)
					}
				}
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(body)
}
