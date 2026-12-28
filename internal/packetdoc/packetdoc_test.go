package packetdoc

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"html"
	"math"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
)

// ───────────────────────── Store 测试 ─────────────────────────

// gzippedBundle 将 bundle 压缩为 gzip 字节。
func gzippedBundle(t *testing.T, bundle DocBundle) []byte {
	t.Helper()
	raw, err := json.Marshal(bundle)
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	if _, err := w.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// testStoreFS 构造包含两篇文档与两张配图的内嵌资产 FS。
func testStoreFS(t *testing.T) fstest.MapFS {
	t.Helper()
	bundle := DocBundle{
		Index: DocIndex{
			Version: "1", BuiltAt: "2026-01-01T00:00:00Z",
			DocCount: 2, FigureCount: 2,
			Nav: []DocNavNode{{ID: "n1", Title: "链路层", Key: "cd_feature_link", Children: []DocNavNode{{ID: "n2", Title: "Ethernet II以太帧", Key: "cd_feature_eth_II"}}}},
		},
		Docs: map[string]*ProtocolDoc{
			"cd_feature_eth_II": {
				Key: "cd_feature_eth_II", Title: "Ethernet II以太帧", Abstract: "最常见的以太帧。",
				IntroHTML:        "<p>Ethernet V2帧。</p>",
				Sections:         []DocSection{{ID: "sec-1", Title: "帧格式", HTML: "<table><tr><td>目的MAC</td></tr></table>"}},
				AnchorSectionMap: map[string]string{"tbl": "sec-1"},
			},
			"cd_feature_1588v2_format-Delay_Resp": {
				Key: "cd_feature_1588v2_format-Delay_Resp", Title: "Delay_Resp 报文", Abstract: "PTP 延迟响应。",
				Sections:         []DocSection{{ID: "sec-1", Title: "报文格式", HTML: "<p>Delay_Resp 字段。</p>"}},
				AnchorSectionMap: map[string]string{},
			},
		},
	}
	return fstest.MapFS{
		"assets/protocol_docs.json.gz":      &fstest.MapFile{Data: gzippedBundle(t, bundle)},
		"assets/figures/figure/diagram.png": &fstest.MapFile{Data: []byte("\x89PNG-TEST")},
		"assets/figures/image/photo.jpg":    &fstest.MapFile{Data: []byte("\xff\xd8JPG")},
		"assets/figures/figure/anim.gif":    &fstest.MapFile{Data: []byte("GIF89")},
		"assets/figures/figure/pic.webp":    &fstest.MapFile{Data: []byte("RIFF")},
	}
}

func TestPacketDocStoreLoadAndIndex(t *testing.T) {
	s := NewStore(testStoreFS(t))
	idx, err := s.GetIndex()
	if err != nil {
		t.Fatalf("GetIndex: %v", err)
	}
	if idx.DocCount != 2 || idx.FigureCount != 2 || len(idx.Nav) != 1 {
		t.Fatalf("索引内容错误: %+v", idx)
	}
	// 副本修改不应影响内部状态。
	idx.DocCount = 999
	idx2, _ := s.GetIndex()
	if idx2.DocCount != 2 {
		t.Fatal("GetIndex 返回的应是副本")
	}
}

func TestPacketDocStoreGetDocCaseInsensitive(t *testing.T) {
	s := NewStore(testStoreFS(t))
	doc, err := s.GetDoc("cd_feature_eth_II")
	if err != nil || doc.Title != "Ethernet II以太帧" {
		t.Fatalf("精确 key 获取失败: %v", err)
	}
	doc, err = s.GetDoc("CD_FEATURE_ETH_II")
	if err != nil || doc.Key != "cd_feature_eth_II" {
		t.Fatalf("大小写不敏感获取失败: %v", err)
	}
	doc, err = s.GetDoc("CD_FEATURE_1588V2_FORMAT-DELAY_RESP")
	if err != nil {
		t.Fatalf("混合大小写 key 获取失败: %v", err)
	}
	if _, err := s.GetDoc(""); err == nil {
		t.Fatal("空 key 应报错")
	}
	if _, err := s.GetDoc("not_exist"); err == nil {
		t.Fatal("未知 key 应报错")
	}
}

// GetDoc 必须返回深拷贝：调用方修改结果不得污染 Store 内部缓存。
func TestPacketDocStoreGetDocReturnsDeepCopy(t *testing.T) {
	s := NewStore(testStoreFS(t))
	doc, err := s.GetDoc("cd_feature_eth_II")
	if err != nil {
		t.Fatalf("GetDoc: %v", err)
	}
	if len(doc.Sections) != 1 || len(doc.AnchorSectionMap) != 1 {
		t.Fatalf("测试夹具状态异常: %+v", doc)
	}
	// 修改返回值的所有可变字段。
	doc.Title = "被篡改的标题"
	doc.IntroHTML = "<p>被篡改</p>"
	doc.Sections[0].Title = "被篡改的章节"
	doc.Sections[0].HTML = "<p>被篡改</p>"
	doc.Sections = append(doc.Sections, DocSection{ID: "sec-evil", Title: "注入章节", HTML: "x"})
	doc.AnchorSectionMap["tbl"] = "sec-evil"
	doc.AnchorSectionMap["injected"] = "sec-evil"
	delete(doc.AnchorSectionMap, "tbl")

	again, err := s.GetDoc("cd_feature_eth_II")
	if err != nil {
		t.Fatalf("再次 GetDoc: %v", err)
	}
	if again.Title != "Ethernet II以太帧" || again.IntroHTML != "<p>Ethernet V2帧。</p>" {
		t.Fatalf("缓存标题/intro 被调用方修改污染: %+v", again)
	}
	if len(again.Sections) != 1 || again.Sections[0].Title != "帧格式" || again.Sections[0].HTML != "<table><tr><td>目的MAC</td></tr></table>" {
		t.Fatalf("缓存 Sections 被子调用方修改污染: %+v", again.Sections)
	}
	if len(again.AnchorSectionMap) != 1 || again.AnchorSectionMap["tbl"] != "sec-1" {
		t.Fatalf("缓存 AnchorSectionMap 被调用方修改污染: %+v", again.AnchorSectionMap)
	}
	// 大小写不敏感回退返回的也是独立副本。
	lower, err := s.GetDoc("CD_FEATURE_ETH_II")
	if err != nil {
		t.Fatalf("大小写回退 GetDoc: %v", err)
	}
	lower.Sections[0].ID = "sec-hacked"
	lower.AnchorSectionMap["tbl"] = "hacked"
	third, _ := s.GetDoc("cd_feature_eth_II")
	if third.Sections[0].ID != "sec-1" || third.AnchorSectionMap["tbl"] != "sec-1" {
		t.Fatal("大小写回退路径未返回深拷贝")
	}
}

// 并发读取并修改 GetDoc 返回值时，缓存与检索结果必须保持稳定（可配合 -race 运行）。
func TestPacketDocStoreGetDocConcurrentMutationIsolation(t *testing.T) {
	s := NewStore(testStoreFS(t))
	const goroutines = 8
	const iterations = 150
	var wg sync.WaitGroup
	for g := 0; g < goroutines; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < iterations; i++ {
				doc, err := s.GetDoc("cd_feature_eth_II")
				if err != nil || doc == nil {
					t.Errorf("goroutine %d GetDoc 失败: %v", id, err)
					return
				}
				doc.Title = fmt.Sprintf("mutated-%d-%d", id, i)
				doc.Sections[0].Title = "mutated"
				doc.AnchorSectionMap["tbl"] = "mutated"
				doc.AnchorSectionMap[fmt.Sprintf("extra-%d", id)] = "sec-1"

				check, err := s.GetDoc("cd_feature_eth_II")
				if err != nil {
					t.Errorf("goroutine %d 二次 GetDoc 失败: %v", id, err)
					return
				}
				if check.Title != "Ethernet II以太帧" || check.Sections[0].Title != "帧格式" || check.AnchorSectionMap["tbl"] != "sec-1" {
					t.Errorf("goroutine %d 观察到被其他调用方污染的数据: %+v", id, check)
					return
				}
				results, err := s.Search("以太帧", 10)
				if err != nil || len(results) == 0 || results[0].Key != "cd_feature_eth_II" {
					t.Errorf("goroutine %d 检索结果异常: %v %+v", id, err, results)
					return
				}
			}
		}(g)
	}
	wg.Wait()
}

func TestPacketDocStoreSearch(t *testing.T) {
	s := NewStore(testStoreFS(t))
	if got, err := s.Search("", 10); err != nil || len(got) != 0 {
		t.Fatalf("空查询应返回空结果且无错误: %v %v", got, err)
	}
	// 标题命中优先。
	results, err := s.Search("以太帧", 10)
	if err != nil {
		t.Fatalf("Search(以太帧): %v", err)
	}
	if len(results) == 0 || results[0].Key != "cd_feature_eth_II" {
		t.Fatalf("标题命中排序错误: %+v", results)
	}
	results, err = s.Search("delay_resp", 10)
	if err != nil {
		t.Fatalf("Search(delay_resp): %v", err)
	}
	if len(results) != 1 || results[0].Key != "cd_feature_1588v2_format-Delay_Resp" {
		t.Fatalf("正文命中失败: %+v", results)
	}
	if !strings.Contains(results[0].Snippet, "Delay_Resp") {
		t.Fatalf("摘要缺失: %q", results[0].Snippet)
	}
	// limit 截断。
	results, err = s.Search("报文", 1)
	if err != nil {
		t.Fatalf("Search(报文): %v", err)
	}
	if len(results) != 1 {
		t.Fatalf("limit 未生效: %d", len(results))
	}
}

// 检索摘要：Unicode 查询、长短边界、大小写折叠改变 UTF-8 字节长度时均不得越界/错位。
func TestPacketDocSnippetBoundsAndUnicode(t *testing.T) {
	// 常规中文查询：摘要需包含完整查询词，且带前后省略号。
	text := "前缀" + strings.Repeat("甲", 200) + "目标关键词" + strings.Repeat("乙", 200)
	snip := snippetAround(strings.ToLower(text), text, "目标关键词")
	if !strings.Contains(snip, "目标关键词") {
		t.Fatalf("摘要未包含中文查询词: %q", snip)
	}
	if !strings.HasPrefix(snip, "…") || !strings.HasSuffix(snip, "…") {
		t.Fatalf("摘要应带前后省略号: %q", snip)
	}

	// 查询在开头：不应有前省略号。
	head := "Delay_Resp" + strings.Repeat("尾", 200)
	snip = snippetAround(strings.ToLower(head), head, "delay_resp")
	if strings.HasPrefix(snip, "…") {
		t.Fatalf("查询位于开头时不应有前省略号: %q", snip)
	}
	if !strings.Contains(snip, "Delay_Resp") {
		t.Fatalf("摘要大小写折叠命中失败: %q", snip)
	}

	// 查询在末尾：不应有后省略号。
	tail := strings.Repeat("x", 400) + "TAIL"
	snip = snippetAround(strings.ToLower(tail), tail, "tail")
	if strings.HasSuffix(snip, "…") {
		t.Fatalf("查询位于末尾时不应有后省略号: %q", snip)
	}
	if !strings.Contains(snip, "TAIL") {
		t.Fatalf("尾部查询摘要缺失: %q", snip)
	}

	// 大小写折叠改变字节长度：U+023E(2B) -> U+2C66(3B)；前缀 60 个“Ⱦ”折叠后比原文多 60 字节，
	// 匹配位于末尾时旧实现用 lowerText 的字节偏移切 text，会得到 start=143 > len(text)=126 并越界 panic。
	foldText := strings.Repeat("Ⱦ", 60) + "XYZ" + "ⱥ"
	start, end := findFold(foldText, "ⱥ")
	if start != 123 || end != 126 {
		t.Fatalf("findFold 字节偏移错误: start=%d end=%d (len=%d)", start, end, len(foldText))
	}
	snip = snippetAround(strings.ToLower(foldText), foldText, "ⱥ")
	if snip == "" || !strings.Contains(snip, "Ⱦ") {
		t.Fatalf("折叠字符摘要异常: %q", snip)
	}

	// 文本短于上下文窗口。
	if got := snippetAround("short", "short", "sh"); got != "short" {
		t.Fatalf("短文本摘要错误: %q", got)
	}
	// query 不在 text 中时回退为截断文本。
	fallback := snippetAround("", "只有中文", "不存在")
	if fallback != "只有中文" {
		t.Fatalf("兜底摘要错误: %q", fallback)
	}
	// 空 query 不应 panic。
	_ = snippetAround("", "abc", "")
}

// htmlToText 必须单遍解码实体，避免 &amp;lt; 被二次解码成 <。
func TestPacketDocHTMLToTextSinglePass(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"", ""},
		{"<p>hello&nbsp;<b>world</b></p>", "hello&nbsp; world"},
		{"<p>&amp;lt;b&amp;gt; &amp;amp;</p>", "&lt;b&gt; &amp;"},
		{"<p>&lt;tag&gt; &quot;q&quot; &#39;s&#39; &amp;&amp;</p>", `<tag> "q" 's' &&`},
		{"<p>&amp;quot; &amp;#39; &amp;amp;</p>", "&quot; &#39; &amp;"},
		{"<pre>|  A  |  B  |</pre>", "| A | B |"},
	}
	for _, c := range cases {
		if got := htmlToText(c.in); got != c.want {
			t.Errorf("htmlToText(%q) = %q, 期望 %q", c.in, got, c.want)
		}
	}
}

func TestPacketDocStoreGetFigureDataURI(t *testing.T) {
	s := NewStore(testStoreFS(t))
	uri, err := s.GetFigureDataURI("figure/diagram.png")
	if err != nil {
		t.Fatalf("读取 png 失败: %v", err)
	}
	b64 := base64.StdEncoding.EncodeToString([]byte("\x89PNG-TEST"))
	if uri != "data:image/png;base64,"+b64 {
		t.Fatalf("data URI 错误: %q", uri)
	}
	uri, err = s.GetFigureDataURI("image/photo.jpg")
	if err != nil || !strings.HasPrefix(uri, "data:image/jpeg;base64,") {
		t.Fatalf("jpg MIME 错误: %v %q", err, uri)
	}
	uri, err = s.GetFigureDataURI("figure/anim.gif")
	if err != nil || !strings.HasPrefix(uri, "data:image/gif;base64,") {
		t.Fatalf("gif MIME 错误: %v", err)
	}
	uri, err = s.GetFigureDataURI("figure/pic.webp")
	if err != nil || !strings.HasPrefix(uri, "data:image/webp;base64,") {
		t.Fatalf("webp MIME 错误: %v", err)
	}
	// 未知文件。
	if _, err := s.GetFigureDataURI("figure/missing.png"); err == nil {
		t.Fatal("不存在的配图应报错")
	}
}

func TestPacketDocStoreFigurePathTraversalRejected(t *testing.T) {
	s := NewStore(testStoreFS(t))
	bad := []string{
		"",
		"   ",
		"../secret.png",
		"figure/../protocol_docs.json.gz",
		"figure/..%2fsecret.png",
		"figure\\diagram.png",
		"/abs/path/diagram.png",
		"figure/diagram.png:evil",
		"figure/diagram.txt",
		"figure/diagram",
		"figure/.png",
		"figure/diagram.png\x00.png",
		"figure//diagram.png",
		"figure/./diagram.png",
	}
	for _, p := range bad {
		if _, err := s.GetFigureDataURI(p); err == nil {
			t.Errorf("路径 %q 应被拒绝", p)
		}
	}
}

func TestPacketDocStoreLoadError(t *testing.T) {
	s := NewStore(fstest.MapFS{})
	if _, err := s.GetIndex(); err == nil {
		t.Fatal("缺少资产应报错")
	}
	if _, err := s.GetDoc("x"); err == nil {
		t.Fatal("缺少资产时 GetDoc 应报错")
	}
	if got, err := s.Search("x", 1); err == nil || len(got) != 0 {
		t.Fatalf("缺少资产时 Search 应返回错误: got=%v err=%v", got, err)
	}
	if _, err := s.GetFigureDataURI("figure/a.png"); err == nil {
		t.Fatal("缺少资产时 GetFigureDataURI 应报错")
	}
	// 损坏的 gzip。
	broken := fstest.MapFS{"assets/protocol_docs.json.gz": &fstest.MapFile{Data: []byte("not-gzip")}}
	s2 := NewStore(broken)
	if _, err := s2.GetIndex(); err == nil {
		t.Fatal("损坏的 gzip 应报错")
	}
	if got, err := s2.Search("x", 1); err == nil || len(got) != 0 {
		t.Fatalf("损坏资产时 Search 应返回错误: got=%v err=%v", got, err)
	}
}

// TestRealAssetsInvariants 在真实资产已生成时验证核心不变量；
// 占位资产（0 篇文档）时跳过。
func TestPacketDocRealAssetsInvariants(t *testing.T) {
	s := DefaultStore()
	idx, err := s.GetIndex()
	if err != nil {
		t.Skipf("内嵌资产不可用: %v", err)
	}
	if idx.DocCount == 0 {
		t.Skip("占位资产，跳过真实资产断言")
	}
	if idx.DocCount != 219 {
		t.Errorf("真实文档数应为 219，实际 %d", idx.DocCount)
	}
	if idx.FigureCount != 64 {
		t.Errorf("真实配图数应为 64，实际 %d", idx.FigureCount)
	}
	// 关键样例文档。
	for _, key := range []string{
		"cd_feature_cover", "cd_feature_eth_II", "cd_feature_stamp_message",
		"cd_feature_bgp_message_OPEN", "cd_feature_bierv6_2_message_format",
	} {
		doc, err := s.GetDoc(key)
		if err != nil {
			t.Errorf("关键文档 %s 缺失: %v", key, err)
			continue
		}
		if doc.Title == "" {
			t.Errorf("文档 %s 缺少标题", key)
		}
		if len(doc.Sections) == 0 && doc.IntroHTML == "" {
			t.Errorf("文档 %s 内容为空", key)
		}
	}
	// STAMP 型文档 introHtml 完整保留。
	stamp, _ := s.GetDoc("cd_feature_stamp_message")
	if stamp != nil && !strings.Contains(stamp.IntroHTML, "Sequence Number") {
		t.Error("STAMP introHtml 的 ASCII 图丢失")
	}
	// BGP OPEN 型文档两套 tab 分组都必须在。
	bgp, _ := s.GetDoc("cd_feature_bgp_message_OPEN")
	if bgp != nil {
		want := map[string]bool{"报文格式": false, "OPEN报文扩展": false, "报文示例": false, "参考标准": false}
		for _, sec := range bgp.Sections {
			if _, ok := want[sec.Title]; ok {
				want[sec.Title] = true
			}
		}
		for title, found := range want {
			if !found {
				t.Errorf("BGP OPEN 缺少章节 %q", title)
			}
		}
	}
	// 协议地图图片存在。
	if _, err := s.GetFigureDataURI("figure/zh-cn_image_0000002076320376.png"); err != nil {
		t.Errorf("协议地图配图缺失: %v", err)
	}
	// anchorSectionMap 不得包含死锚点：每个 key 都必须真实出现在渲染后的 HTML 中。
	for _, key := range docNavKeys(idx.Nav) {
		doc, err := s.GetDoc(key)
		if err != nil {
			t.Errorf("导航文档 %s 无法读取: %v", key, err)
			continue
		}
		live := renderedAnchors(doc)
		for anchor := range doc.AnchorSectionMap {
			if _, ok := live[anchor]; !ok {
				t.Errorf("文档 %s 的 anchorSectionMap 含死锚点 %q", key, anchor)
			}
		}
	}
}

var (
	renderedIDAttr   = regexp.MustCompile(`\sid="([^"]*)"`)
	renderedNameAttr = regexp.MustCompile(`(?i)<a\b[^>]*\sname="([^"]*)"`)
)

// renderedAnchors 提取渲染后 HTML 中真实存在的锚点（元素 id 与 <a name>），并做实体反转义。
func renderedAnchors(doc *ProtocolDoc) map[string]struct{} {
	live := make(map[string]struct{})
	collect := func(fragment string) {
		for _, m := range renderedIDAttr.FindAllStringSubmatch(fragment, -1) {
			live[html.UnescapeString(m[1])] = struct{}{}
		}
		for _, m := range renderedNameAttr.FindAllStringSubmatch(fragment, -1) {
			live[html.UnescapeString(m[1])] = struct{}{}
		}
	}
	collect(doc.IntroHTML)
	for _, sec := range doc.Sections {
		collect(sec.HTML)
	}
	return live
}

// docNavKeys 深度优先展开导航树中的全部文档 key。
func docNavKeys(nodes []DocNavNode) []string {
	var keys []string
	for _, n := range nodes {
		if n.Key != "" {
			keys = append(keys, n.Key)
		}
		keys = append(keys, docNavKeys(n.Children)...)
	}
	return keys
}

// ───────────────────────── PCAP/PCAPNG 测试 ─────────────────────────

type frameSpec struct {
	sec  uint32
	frac uint32
	data []byte
	orig uint32
}

// buildClassicPcap 构造经典 pcap 字节流。
func buildClassicPcap(t *testing.T, littleEndian bool, nanos bool, linkType uint32, frames []frameSpec) []byte {
	t.Helper()
	var magic []byte
	switch {
	case littleEndian && !nanos:
		magic = magicLEUS
	case !littleEndian && !nanos:
		magic = magicBEUS
	case littleEndian && nanos:
		magic = magicLENS
	default:
		magic = magicBENS
	}
	buf := &bytes.Buffer{}
	buf.Write(magic)
	order := binary.ByteOrder(binary.LittleEndian)
	if !littleEndian {
		order = binary.BigEndian
	}
	writeU16 := func(v uint16) { b := make([]byte, 2); order.PutUint16(b, v); buf.Write(b) }
	writeU32 := func(v uint32) { b := make([]byte, 4); order.PutUint32(b, v); buf.Write(b) }
	writeU16(2)
	writeU16(4)
	writeU32(0)
	writeU32(0)
	writeU32(65535)
	writeU32(linkType)
	for _, f := range frames {
		writeU32(f.sec)
		writeU32(f.frac)
		writeU32(uint32(len(f.data)))
		if f.orig == 0 {
			writeU32(uint32(len(f.data)))
		} else {
			writeU32(f.orig)
		}
		buf.Write(f.data)
	}
	return buf.Bytes()
}

func TestPacketPcapLittleEndianMicroseconds(t *testing.T) {
	data := buildClassicPcap(t, true, false, 1, []frameSpec{
		{sec: 1700000000, frac: 123456, data: []byte("frame-one")},
		{sec: 1700000001, frac: 999999, data: []byte("frame-two"), orig: 1500},
	})
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("ParsePcap: %v", err)
	}
	if res.LinkType != 1 {
		t.Fatalf("linkType = %d", res.LinkType)
	}
	if res.FrameCount != 2 || res.TotalFrames != 2 || res.Truncated {
		t.Fatalf("统计错误: %+v", res)
	}
	if res.Frames[0].Sec != 1700000000 || res.Frames[0].Nsec != 123456000 {
		t.Fatalf("时间戳换算错误: %+v", res.Frames[0])
	}
	if string(res.Frames[0].Data) != "frame-one" || res.Frames[0].CapLen != 9 {
		t.Fatalf("帧数据错误: %+v", res.Frames[0])
	}
	if res.Frames[1].OrigLen != 1500 || res.Frames[1].No != 2 {
		t.Fatalf("origLen/No 错误: %+v", res.Frames[1])
	}
}

func TestPacketPcapBigEndian(t *testing.T) {
	data := buildClassicPcap(t, false, false, 105, []frameSpec{
		{sec: 1700000000, frac: 1000, data: []byte("abc")},
	})
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatal(err)
	}
	if res.LinkType != 105 || res.FrameCount != 1 {
		t.Fatalf("结果错误: %+v", res)
	}
	if res.Frames[0].Nsec != 1000000 {
		t.Fatalf("大端微秒换算错误: %+v", res.Frames[0])
	}
}

func TestPacketPcapClassicTimestampNormalization(t *testing.T) {
	data := buildClassicPcap(t, true, false, 1, []frameSpec{
		{sec: 100, frac: 1000001, data: []byte("x")},
	})
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("ParsePcap: %v", err)
	}
	if res.Frames[0].Sec != 101 || res.Frames[0].Nsec != 1000 {
		t.Fatalf("经典 pcap 微秒归一化错误: sec=%d nsec=%d", res.Frames[0].Sec, res.Frames[0].Nsec)
	}
}

func TestPacketPcapngSplitTimestampExact(t *testing.T) {
	cases := []struct {
		ts       uint64
		resol    uint8
		wantSec  int64
		wantNsec int64
	}{
		{65, 6, 0, 65000},
		{129, 6, 0, 129000},
		{65000, 9, 0, 65000},
		{500000, 6, 0, 500000000},
		{1000001, 6, 1, 1000},
		{123456789, 9, 0, 123456789},
	}
	for _, c := range cases {
		sec, nsec := splitTimestamp(c.ts, c.resol)
		if sec != c.wantSec || nsec != c.wantNsec {
			t.Fatalf("splitTimestamp(%d, %d) = (%d, %d), want (%d, %d)", c.ts, c.resol, sec, nsec, c.wantSec, c.wantNsec)
		}
	}
}

func TestPacketPcapNanoseconds(t *testing.T) {
	for _, littleEndian := range []bool{true, false} {
		data := buildClassicPcap(t, littleEndian, true, 113, []frameSpec{
			{sec: 1, frac: 123456789, data: []byte("ns")},
		})
		res, err := ParsePcap(data, 0)
		if err != nil {
			t.Fatal(err)
		}
		if res.Frames[0].Nsec != 123456789 {
			t.Fatalf("纳秒保留错误（LE=%v）: %+v", littleEndian, res.Frames[0])
		}
	}
}

func TestPacketPcapTruncatedEOF(t *testing.T) {
	good := buildClassicPcap(t, true, false, 1, []frameSpec{
		{sec: 1, frac: 2, data: []byte("complete")},
	})
	// 追加一个不完整帧（只有 6 字节帧头）。
	truncated := append(append([]byte{}, good...), 0x01, 0x00, 0x00, 0x00, 0x02, 0x00)
	res, err := ParsePcap(truncated, 0)
	if err != nil {
		t.Fatalf("截断文件应优雅返回: %v", err)
	}
	if res.FrameCount != 1 || res.TotalFrames != 1 || !res.Truncated {
		t.Fatalf("截断标记错误: %+v", res)
	}
	// 帧头完整但帧数据被截断。
	data := buildClassicPcap(t, true, false, 1, []frameSpec{{sec: 1, frac: 2, data: []byte("complete")}})
	partial := append(append([]byte{}, data...), 0x01, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00)
	res, err = ParsePcap(partial, 0)
	if err != nil {
		t.Fatalf("截断数据应优雅返回: %v", err)
	}
	if res.FrameCount != 1 || !res.Truncated {
		t.Fatalf("截断标记错误: %+v", res)
	}
}

func TestPacketPcapMaxFramesCap(t *testing.T) {
	frames := make([]frameSpec, 10)
	for i := range frames {
		frames[i] = frameSpec{sec: uint32(i), frac: 1, data: []byte(fmt.Sprintf("f%d", i))}
	}
	data := buildClassicPcap(t, true, false, 1, frames)
	res, err := ParsePcap(data, 3)
	if err != nil {
		t.Fatal(err)
	}
	if res.FrameCount != 3 || res.TotalFrames != 10 || !res.Truncated {
		t.Fatalf("帧数上限未生效: %+v", res)
	}
	// maxFrames 非正 → 默认 500。
	res, err = ParsePcap(data, 0)
	if err != nil {
		t.Fatal(err)
	}
	if res.FrameCount != 10 {
		t.Fatalf("默认上限应为 500，实际截断在 %d", res.FrameCount)
	}
	if res.Truncated {
		t.Fatal("10 帧不应被默认上限截断")
	}
	// 超过硬上限 → 按 HardMaxPcapFrames 截断。
	many := make([]frameSpec, 3000)
	for i := range many {
		many[i] = frameSpec{sec: uint32(i), frac: 1, data: []byte("x")}
	}
	res, err = ParsePcap(buildClassicPcap(t, true, false, 1, many), HardMaxPcapFrames+1000)
	if err != nil {
		t.Fatal(err)
	}
	if res.FrameCount != HardMaxPcapFrames || res.TotalFrames != 3000 || !res.Truncated {
		t.Fatalf("硬上限未生效: frameCount=%d total=%d", res.FrameCount, res.TotalFrames)
	}
}

func TestPacketPcapOversizedFile(t *testing.T) {
	big := make([]byte, MaxPcapFileBytes+1)
	copy(big, magicLEUS)
	if _, err := ParsePcap(big, 0); err == nil {
		t.Fatal("超过 32MB 应报错")
	}
	// 无法识别的格式。
	if _, err := ParsePcap([]byte("garbage-that-is-not-pcap"), 0); err == nil {
		t.Fatal("未知格式应报错")
	}
	if _, err := ParsePcap([]byte{0x0a}, 0); err == nil {
		t.Fatal("过短数据应报错")
	}
}

// 经典 PCAP 单帧 inclLen 超限：按截断帧优雅处理，不让整份导入失败。
func TestPacketPcapClassicOversizeFrameGraceful(t *testing.T) {
	// 1) 记录本身不完整（声明 65537 字节但文件内没有数据）：优雅终止，不报错。
	base := buildClassicPcap(t, true, false, 1, []frameSpec{{sec: 1, frac: 1, data: []byte{}}})
	binary.LittleEndian.PutUint32(base[24+8:], uint32(MaxPcapFrameBytes+1))
	res, err := ParsePcap(base, 0)
	if err != nil {
		t.Fatalf("超限帧不应使整份导入失败: %v", err)
	}
	if !res.Truncated || res.FrameCount != 0 || res.TotalFrames != 0 || len(res.Frames) != 0 {
		t.Fatalf("不完整超限帧语义错误: %+v", res)
	}

	// 2) 超限记录在文件内完整存在：跳过该帧并继续解析后续帧，帧号保持文件顺序。
	huge := bytes.Repeat([]byte{0xAB}, MaxPcapFrameBytes+1)
	data := buildClassicPcap(t, true, false, 1, []frameSpec{
		{sec: 10, frac: 1, data: huge},
		{sec: 11, frac: 2, data: []byte("ok")},
	})
	res, err = ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("完整超限帧不应使整份导入失败: %v", err)
	}
	if !res.Truncated || res.FrameCount != 1 || res.TotalFrames != 2 {
		t.Fatalf("跳过超限帧统计错误: frame=%d total=%d truncated=%v", res.FrameCount, res.TotalFrames, res.Truncated)
	}
	if string(res.Frames[0].Data) != "ok" || res.Frames[0].No != 2 || res.Frames[0].Sec != 11 {
		t.Fatalf("超限帧后的正常帧解析错误: %+v", res.Frames[0])
	}

	// 3) 仅含完整超限帧：跳过并计数，不输出帧。
	onlyHuge := buildClassicPcap(t, true, false, 1, []frameSpec{{sec: 1, frac: 1, data: huge}})
	res, err = ParsePcap(onlyHuge, 0)
	if err != nil {
		t.Fatalf("仅含超限帧也不应报错: %v", err)
	}
	if !res.Truncated || res.FrameCount != 0 || res.TotalFrames != 1 {
		t.Fatalf("仅超限帧统计错误: %+v", res)
	}
}

// PCAPNG 构造工具。bom 非 nil 时（SHB）写入 4 字节字节序魔数并计入块长。
func pcapngBlock(order binary.ByteOrder, blockType uint32, body []byte, bom []byte) []byte {
	payload := body
	if bom != nil {
		payload = append(append([]byte{}, bom...), body...)
	}
	total := 12 + len(payload)
	buf := &bytes.Buffer{}
	b4 := make([]byte, 4)
	order.PutUint32(b4, blockType)
	buf.Write(b4)
	order.PutUint32(b4, uint32(total))
	buf.Write(b4)
	buf.Write(payload)
	order.PutUint32(b4, uint32(total))
	buf.Write(b4)
	return buf.Bytes()
}

func TestPacketPcapngEPB(t *testing.T) {
	le := binary.LittleEndian
	// 小端节头魔数 0x1A2B3C4D 在小端字节序上为 4D 3C 2B 1A
	shb := pcapngBlock(le, blockSHB, nil, []byte{0x4d, 0x3c, 0x2b, 0x1a})
	idbBody := make([]byte, 8)
	le.PutUint16(idbBody[0:], 228) // Raw IPv4
	idb := pcapngBlock(le, blockIDB, idbBody, nil)
	// EPB：interface 0，ts 高/低 (1000000 * 1700000000 + 500000 us)，caplen=4，origlen=1500，数据 "DATA"。
	const tsVal uint64 = 1700000000*1000000 + 500000
	epbBody := make([]byte, 20+4)
	le.PutUint32(epbBody[0:], 0)
	le.PutUint32(epbBody[4:], uint32(tsVal>>32))
	le.PutUint32(epbBody[8:], uint32(tsVal&0xffffffff))
	le.PutUint32(epbBody[12:], 4)    // caplen
	le.PutUint32(epbBody[16:], 1500) // origlen
	copy(epbBody[20:], "DATA")
	epb := pcapngBlock(le, blockEPB, epbBody, nil)
	data := append(append(append([]byte{}, shb...), idb...), epb...)
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("ParsePcapNG: %v", err)
	}
	if res.LinkType != 228 || res.Format != "pcapng" {
		t.Fatalf("IDB linkType/format 未生效: %+v", res)
	}
	if res.FrameCount != 1 || res.TotalFrames != 1 {
		t.Fatalf("统计错误: %+v", res)
	}
	f := res.Frames[0]
	if string(f.Data) != "DATA" || f.Hex != "44415441" || f.CapLen != 4 || f.OrigLen != 1500 {
		t.Fatalf("EPB 帧数据错误: %+v", f)
	}
	if f.Sec != 1700000000 || f.Nsec != 500000000 {
		t.Fatalf("EPB 时间戳换算错误: sec=%d nsec=%d", f.Sec, f.Nsec)
	}
}

func TestPacketPcapngSPBAndBigEndian(t *testing.T) {
	be := binary.BigEndian
	// 大端节头魔数 0x1A2B3C4D 在大端字节序上为 1A 2B 3C 4D
	shb := pcapngBlock(be, blockSHB, nil, []byte{0x1a, 0x2b, 0x3c, 0x4d})
	idbBody := make([]byte, 8)
	be.PutUint16(idbBody[0:], 1)
	idb := pcapngBlock(be, blockIDB, idbBody, nil)
	// SPB：origlen=5，数据 5 字节 + 3 字节填充。
	spbBody := make([]byte, 12)
	be.PutUint32(spbBody[0:], 5)
	copy(spbBody[4:], "HELLO")
	spb := pcapngBlock(be, blockSPB, spbBody, nil)
	data := append(append([]byte{}, shb...), idb...)
	data = append(data, spb...)
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("大端 PCAPNG: %v", err)
	}
	if res.LinkType != 1 || res.FrameCount != 1 {
		t.Fatalf("结果错误: %+v", res)
	}
	if string(res.Frames[0].Data) != "HELLO" || res.Frames[0].CapLen != 5 {
		t.Fatalf("SPB 帧数据错误: %+v", res.Frames[0])
	}
}

func TestPacketPcapngTruncatedBlock(t *testing.T) {
	le := binary.LittleEndian
	shb := pcapngBlock(le, blockSHB, nil, []byte{0x4d, 0x3c, 0x2b, 0x1a})
	// EPB 声明的 blockLen 超出实际数据。
	epbBody := make([]byte, 24)
	le.PutUint32(epbBody[12:], 4) // caplen
	broken := pcapngBlock(le, blockEPB, epbBody, nil)
	// 把 blockLen 改大到 100（实际块只有 36 字节）。
	le.PutUint32(broken[4:8], 100)
	data := append(append([]byte{}, shb...), broken...)
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("截断块应优雅返回: %v", err)
	}
	if !res.Truncated || res.FrameCount != 0 {
		t.Fatalf("截断标记错误: %+v", res)
	}
}

func TestPacketPcapngMaxFramesCap(t *testing.T) {
	le := binary.LittleEndian
	shb := pcapngBlock(le, blockSHB, nil, []byte{0x4d, 0x3c, 0x2b, 0x1a})
	idb := pcapngBlock(le, blockIDB, make([]byte, 8), nil)
	data := append(append([]byte{}, shb...), idb...)
	for i := 0; i < 5; i++ {
		epbBody := make([]byte, 24)
		copy(epbBody[20:], "ABCD")
		le.PutUint32(epbBody[12:], 4)
		le.PutUint32(epbBody[16:], 4)
		data = append(data, pcapngBlock(le, blockEPB, epbBody, nil)...)
	}
	res, err := ParsePcap(data, 2)
	if err != nil {
		t.Fatal(err)
	}
	if res.FrameCount != 2 || res.TotalFrames != 5 || !res.Truncated {
		t.Fatalf("PCAPNG 帧数上限未生效: %+v", res)
	}
}

// pcapngEPBBlock 构造小端/大端通用的 EPB 块（payload 应为已含块内数据的完整载荷）。
func pcapngEPBBlock(order binary.ByteOrder, tsVal uint64, capLen uint32, origLen uint32, payload []byte) []byte {
	epbBody := make([]byte, 20+len(payload))
	order.PutUint32(epbBody[0:], 0) // interface 0
	order.PutUint32(epbBody[4:], uint32(tsVal>>32))
	order.PutUint32(epbBody[8:], uint32(tsVal&0xffffffff))
	order.PutUint32(epbBody[12:], capLen)
	order.PutUint32(epbBody[16:], origLen)
	copy(epbBody[20:], payload)
	return pcapngBlock(order, blockEPB, epbBody, nil)
}

// pcapngSPBBlock 构造 SPB 块（payload 为原样写入块内的数据，调用方自行处理 4 字节填充）。
func pcapngSPBBlock(order binary.ByteOrder, origLen uint32, payload []byte) []byte {
	body := make([]byte, 4+len(payload))
	order.PutUint32(body[0:], origLen)
	copy(body[4:], payload)
	return pcapngBlock(order, blockSPB, body, nil)
}

// EPB 单帧 capLen 超限：按截断帧优雅跳过，后续帧仍可解析。
func TestPacketPcapngEPBOversizeFrameSkipped(t *testing.T) {
	le := binary.LittleEndian
	shb := pcapngBlock(le, blockSHB, nil, []byte{0x4d, 0x3c, 0x2b, 0x1a})
	idb := pcapngBlock(le, blockIDB, make([]byte, 8), nil)
	// 超限 EPB（声明 capLen=65537，块本身结构合法），后跟一个正常 EPB。
	oversize := pcapngEPBBlock(le, 100, MaxPcapFrameBytes+1, 1500, []byte("HUGE"))
	normal := pcapngEPBBlock(le, 2_000_000, 4, 4, []byte("DATA"))
	data := append(append(append(append([]byte{}, shb...), idb...), oversize...), normal...)
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("EPB 超限帧不应使整份导入失败: %v", err)
	}
	if !res.Truncated || res.FrameCount != 1 || res.TotalFrames != 2 {
		t.Fatalf("超限 EPB 统计错误: frame=%d total=%d truncated=%v", res.FrameCount, res.TotalFrames, res.Truncated)
	}
	f := res.Frames[0]
	if string(f.Data) != "DATA" || f.Hex != "44415441" || f.No != 2 || f.Sec != 2 {
		t.Fatalf("超限 EPB 后的正常帧解析错误: %+v", f)
	}
	// 仅含超限 EPB：跳过并计数，不输出帧。
	onlyOversize := append(append(append([]byte{}, shb...), idb...), oversize...)
	res, err = ParsePcap(onlyOversize, 0)
	if err != nil {
		t.Fatalf("仅含超限 EPB 不应报错: %v", err)
	}
	if !res.Truncated || res.FrameCount != 0 || res.TotalFrames != 1 {
		t.Fatalf("仅超限 EPB 统计错误: %+v", res)
	}
}

// SPB 的 origLen 是线上原始长度，可合法大于 64KiB，不应报错；实际捕获长度按 snaplen/块长截取。
func TestPacketPcapngSPBLargeOrigLen(t *testing.T) {
	le := binary.LittleEndian
	shb := pcapngBlock(le, blockSHB, nil, []byte{0x4d, 0x3c, 0x2b, 0x1a})
	idbNoSnap := pcapngBlock(le, blockIDB, make([]byte, 8), nil) // snaplen=0（不限）
	// 1) origLen=100000，块内捕获 8 字节（4 字节对齐，无填充歧义）。
	spb := pcapngSPBBlock(le, 100000, []byte("HELLO123"))
	data := append(append(append([]byte{}, shb...), idbNoSnap...), spb...)
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("SPB 大 origLen 不应报错: %v", err)
	}
	if res.FrameCount != 1 || res.TotalFrames != 1 || res.Truncated {
		t.Fatalf("SPB 大 origLen 统计错误: %+v", res)
	}
	f := res.Frames[0]
	if f.OrigLen != 100000 || f.CapLen != 8 || string(f.Data) != "HELLO123" || f.Hex != "48454c4c4f313233" {
		t.Fatalf("SPB 大 origLen 帧错误: %+v", f)
	}

	// 2) uint32 最大 origLen 也不应报错/溢出。
	maxSpb := pcapngSPBBlock(le, 0xffffffff, []byte("ABCD"))
	data = append(append(append([]byte{}, shb...), idbNoSnap...), maxSpb...)
	res, err = ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("SPB uint32 最大 origLen 不应报错: %v", err)
	}
	if res.FrameCount != 1 || res.Frames[0].OrigLen != int(0xffffffff) || res.Frames[0].CapLen != 4 || string(res.Frames[0].Data) != "ABCD" {
		t.Fatalf("SPB 最大 origLen 帧错误: %+v", res.Frames)
	}

	// 3) IDB 指定 snaplen=5 时，origLen=100000 的 SPB 捕获长度应为 5（排除 3 字节填充）。
	idbBody := make([]byte, 8)
	le.PutUint32(idbBody[4:], 5) // snapLen
	idbSnap := pcapngBlock(le, blockIDB, idbBody, nil)
	spbPadded := pcapngSPBBlock(le, 100000, []byte("HELLO\x00\x00\x00"))
	data = append(append(append([]byte{}, shb...), idbSnap...), spbPadded...)
	res, err = ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("带 snaplen 的 SPB 大 origLen 不应报错: %v", err)
	}
	if res.FrameCount != 1 || res.Frames[0].OrigLen != 100000 || res.Frames[0].CapLen != 5 || string(res.Frames[0].Data) != "HELLO" {
		t.Fatalf("SPB snaplen 截取错误: %+v", res.Frames)
	}
}

// SPB 块内实际捕获数据仍超过单帧上限时，按超限帧优雅跳过；恰好等于上限时正常收录。
func TestPacketPcapngSPBOversizeCapturedData(t *testing.T) {
	le := binary.LittleEndian
	shb := pcapngBlock(le, blockSHB, nil, []byte{0x4d, 0x3c, 0x2b, 0x1a})
	idb := pcapngBlock(le, blockIDB, make([]byte, 8), nil)

	// 刚好 65536 字节：允许收录，OrigLen 仍显示原长。
	exactPayload := bytes.Repeat([]byte{0x5A}, MaxPcapFrameBytes)
	spbExact := pcapngSPBBlock(le, 70000, exactPayload)
	data := append(append(append([]byte{}, shb...), idb...), spbExact...)
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("SPB 捕获长度等于上限应允许: %v", err)
	}
	if res.FrameCount != 1 || res.TotalFrames != 1 || res.Truncated {
		t.Fatalf("SPB 上限边界统计错误: %+v", res)
	}
	if res.Frames[0].CapLen != MaxPcapFrameBytes || res.Frames[0].OrigLen != 70000 || len(res.Frames[0].Data) != MaxPcapFrameBytes {
		t.Fatalf("SPB 上限边界帧错误: cap=%d orig=%d", res.Frames[0].CapLen, res.Frames[0].OrigLen)
	}

	// 65540 字节（> 上限）：跳过并置 Truncated，不使导入失败。
	bigPayload := bytes.Repeat([]byte{0x5A}, MaxPcapFrameBytes+4)
	spbBig := pcapngSPBBlock(le, 70000, bigPayload)
	data = append(append(append([]byte{}, shb...), idb...), spbBig...)
	res, err = ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("SPB 实际捕获超限不应使整份导入失败: %v", err)
	}
	if !res.Truncated || res.FrameCount != 0 || res.TotalFrames != 1 {
		t.Fatalf("SPB 捕获超限统计错误: %+v", res)
	}
}

// 超过 maxFrames 的 pcapng 帧只计数，不编码 Hex（避免大抓包内存/IPC 放大）。
func TestPacketPcapngFramesBeyondCapNotHexEncoded(t *testing.T) {
	le := binary.LittleEndian
	shb := pcapngBlock(le, blockSHB, nil, []byte{0x4d, 0x3c, 0x2b, 0x1a})
	idb := pcapngBlock(le, blockIDB, make([]byte, 8), nil)
	const payloadLen = 8192
	const frameCount = 1900 // 1900 * 8KiB ≈ 15.6MiB，低于 32MiB 文件上限。
	payload := bytes.Repeat([]byte{0xAB}, payloadLen)
	epb := pcapngEPBBlock(le, 0, payloadLen, payloadLen, payload)
	data := make([]byte, 0, len(shb)+len(idb)+frameCount*len(epb))
	data = append(data, shb...)
	data = append(data, idb...)
	for i := 0; i < frameCount; i++ {
		data = append(data, epb...)
	}
	// 若超上限帧也编码 Hex，仅字符串就会额外分配 1900*8KiB*2 ≈ 31MiB。
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	res, err := ParsePcap(data, 1)
	runtime.ReadMemStats(&after)
	if err != nil {
		t.Fatalf("ParsePcap: %v", err)
	}
	if res.FrameCount != 1 || res.TotalFrames != frameCount || !res.Truncated {
		t.Fatalf("超上限帧统计错误: frame=%d total=%d truncated=%v", res.FrameCount, res.TotalFrames, res.Truncated)
	}
	if len(res.Frames) != 1 || len(res.Frames[0].Hex) != payloadLen*2 {
		t.Fatalf("上限内首帧 Hex 缺失: frames=%d", len(res.Frames))
	}
	if delta := after.TotalAlloc - before.TotalAlloc; delta > 8<<20 {
		t.Fatalf("超上限帧仍被编码 Hex：解析额外分配 %d 字节（上限 8MiB）", delta)
	}

	// 白盒验证：EPB/SPB 解码辅助函数本身不再编码 Hex，Hex 只在进入上限内 Frames 时生成。
	epbBlock := pcapngEPBBlock(le, 0, 4, 4, []byte("DATA"))
	ef, err := epbFrame(epbBlock, le, 6, 1, 0)
	if err != nil {
		t.Fatalf("epbFrame: %v", err)
	}
	if ef.Hex != "" || string(ef.Data) != "DATA" {
		t.Fatalf("epbFrame 不应编码 Hex: hex=%q data=%q", ef.Hex, ef.Data)
	}
	spbBlock := pcapngSPBBlock(le, 4, []byte("DATA"))
	sf, err := spbFrame(spbBlock, le, 1, 0)
	if err != nil {
		t.Fatalf("spbFrame: %v", err)
	}
	if sf.Hex != "" || string(sf.Data) != "DATA" {
		t.Fatalf("spbFrame 不应编码 Hex: hex=%q data=%q", sf.Hex, sf.Data)
	}
}

func TestPacketLinkTypeName(t *testing.T) {
	cases := map[int]string{
		1: "Ethernet", 9: "PPP", 12: "Raw IP", 101: "Raw IP",
		104: "Cisco HDLC", 105: "IEEE 802.11", 107: "Frame Relay",
		113: "Linux SLL", 228: "Raw IPv4", 229: "Raw IPv6", 276: "Linux SLL2",
		999: "LINKTYPE_999",
	}
	for lt, want := range cases {
		if got := LinkTypeName(lt); got != want {
			t.Errorf("LinkTypeName(%d) = %q, 期望 %q", lt, got, want)
		}
	}
}

// pcapngOption 构造单个 IDB 选项（含 4 字节对齐填充）。
func pcapngOption(order binary.ByteOrder, code uint16, data []byte) []byte {
	b := make([]byte, 4, 4+len(data)+3)
	order.PutUint16(b[0:], code)
	order.PutUint16(b[2:], uint16(len(data)))
	b = append(b, data...)
	for len(b)%4 != 0 {
		b = append(b, 0)
	}
	return b
}

// pcapngIDBWithOptions 构造带可选 IDB 选项的接口描述块。
func pcapngIDBWithOptions(order binary.ByteOrder, linkType uint16, opts ...[]byte) []byte {
	body := make([]byte, 8)
	order.PutUint16(body[0:], linkType)
	for _, opt := range opts {
		body = append(body, opt...)
	}
	return pcapngBlock(order, blockIDB, body, nil)
}

// pcapngOffsetOption 构造 if_tsoffset（option code 14）选项。
func pcapngOffsetOption(order binary.ByteOrder, offset int64) []byte {
	b := make([]byte, 8)
	order.PutUint64(b, uint64(offset))
	return pcapngOption(order, 14, b)
}

// pcapngResolOption 构造 if_tsresol（option code 9）选项。
func pcapngResolOption(order binary.ByteOrder, resol uint8) []byte {
	return pcapngOption(order, 9, []byte{resol})
}

// pcapngEPBBlockWithIface 构造指定 interface_id 的 EPB。
func pcapngEPBBlockWithIface(order binary.ByteOrder, ifaceID uint32, tsVal uint64, capLen uint32, origLen uint32, payload []byte) []byte {
	epPB := make([]byte, 20+len(payload))
	order.PutUint32(epPB[0:], ifaceID)
	order.PutUint32(epPB[4:], uint32(tsVal>>32))
	order.PutUint32(epPB[8:], uint32(tsVal&0xffffffff))
	order.PutUint32(epPB[12:], capLen)
	order.PutUint32(epPB[16:], origLen)
	copy(epPB[20:], payload)
	return pcapngBlock(order, blockEPB, epPB, nil)
}

// IDB if_tsoffset：按块字节序读取 8 字节有符号秒偏移并加到 EPB 时间戳秒上。
func TestPacketPcapngTimestampOffset(t *testing.T) {
	le := binary.LittleEndian
	shbLE := pcapngBlock(le, blockSHB, nil, []byte{0x4d, 0x3c, 0x2b, 0x1a})
	// 小端、负偏移 -3 秒：ts=10.25s -> 7.25s。
	idbNeg := pcapngIDBWithOptions(le, 1, pcapngOffsetOption(le, -3), pcapngResolOption(le, 6))
	epNeg := pcapngEPBBlockWithIface(le, 0, 10_250_000, 4, 4, []byte("DATA"))
	data := append(append(append([]byte{}, shbLE...), idbNeg...), epNeg...)
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("ParsePcapNG: %v", err)
	}
	if res.FrameCount != 1 {
		t.Fatalf("帧数错误: %+v", res)
	}
	if f := res.Frames[0]; f.Sec != 7 || f.Nsec != 250_000_000 {
		t.Fatalf("负 if_tsoffset 未生效: sec=%d nsec=%d", f.Sec, f.Nsec)
	}

	// 大端、正偏移 +5 秒：ts=1.5s -> 6.5s。
	be := binary.BigEndian
	shbBE := pcapngBlock(be, blockSHB, nil, []byte{0x1a, 0x2b, 0x3c, 0x4d})
	idbPos := pcapngIDBWithOptions(be, 228, pcapngOffsetOption(be, 5), pcapngResolOption(be, 6))
	epPos := pcapngEPBBlockWithIface(be, 0, 1_500_000, 4, 4, []byte("DATA"))
	data = append(append(append([]byte{}, shbBE...), idbPos...), epPos...)
	res, err = ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("ParsePcapNG(大端): %v", err)
	}
	if res.LinkType != 228 || res.FrameCount != 1 {
		t.Fatalf("大端结果错误: %+v", res)
	}
	if f := res.Frames[0]; f.Sec != 6 || f.Nsec != 500_000_000 {
		t.Fatalf("正 if_tsoffset 未按块字节序生效: sec=%d nsec=%d", f.Sec, f.Nsec)
	}
}

// if_tsoffset 与秒数相加必须饱和保护，防止 int64 上下溢。
func TestPacketPcapngTimestampOffsetOverflow(t *testing.T) {
	le := binary.LittleEndian
	block := pcapngEPBBlockWithIface(le, 0, 5_000_000, 4, 4, []byte("DATA"))
	f, err := epbFrame(block, le, 6, 1, math.MaxInt64)
	if err != nil {
		t.Fatalf("epbFrame: %v", err)
	}
	if f.Sec != math.MaxInt64 || f.Nsec != 0 {
		t.Fatalf("正偏移溢出未饱和: sec=%d nsec=%d", f.Sec, f.Nsec)
	}
	f, err = epbFrame(block, le, 6, 1, -10)
	if err != nil {
		t.Fatalf("epbFrame: %v", err)
	}
	if f.Sec != -5 {
		t.Fatalf("负偏移应得到 -5 秒: sec=%d", f.Sec)
	}
	cases := []struct{ a, b, want int64 }{
		{math.MaxInt64, 1, math.MaxInt64},
		{math.MinInt64, -1, math.MinInt64},
		{5, 3, 8},
		{-5, 3, -2},
	}
	for _, c := range cases {
		if got := addInt64Sat(c.a, c.b); got != c.want {
			t.Errorf("addInt64Sat(%d, %d) = %d, 期望 %d", c.a, c.b, got, c.want)
		}
	}
}

// if_tsresol 高精度/大分辨率：不再把 n>19 或 shift>63 钳位导致秒数放大。
func TestPacketPcapngSplitTimestampPrecision(t *testing.T) {
	cases := []struct {
		ts       uint64
		resol    uint8
		wantSec  int64
		wantNsec int64
	}{
		{10_000_000_000_000_000_000, 19, 1, 0},
		{12_345_678_901_234_567_899, 19, 1, 234_567_890},
		{math.MaxUint64, 19, 1, 844_674_407},
		{math.MaxUint64, 20, 0, 184_467_440},
		{math.MaxUint64, 25, 0, 1_844},
		{math.MaxUint64, 30, 0, 0},
		{1 << 63, 0x80 | 63, 1, 0},
		{(1 << 63) + (1 << 62), 0x80 | 63, 1, 500_000_000},
		{(1 << 63) - 1, 0x80 | 63, 0, 999_999_999},
		{1 << 63, 0x80 | 64, 0, 500_000_000},
		{1 << 63, 0x80 | 65, 0, 250_000_000},
		{math.MaxUint64, 0x80 | 64, 0, 999_999_999},
		{math.MaxUint64, 0, math.MaxInt64, 0},
		{math.MaxUint64, 0x80, math.MaxInt64, 0},
	}
	for _, c := range cases {
		sec, nsec := splitTimestamp(c.ts, c.resol)
		if sec != c.wantSec || nsec != c.wantNsec {
			t.Errorf("splitTimestamp(%d, %d) = (%d, %d), 期望 (%d, %d)", c.ts, c.resol, sec, nsec, c.wantSec, c.wantNsec)
		}
	}
}

// 多 SHB 节：顶层 LinkType 只取首个 IDB，不随后续节覆盖；各节帧使用本节接口。
func TestPacketPcapngMultiSectionPrimaryLinkType(t *testing.T) {
	le := binary.LittleEndian
	shb := pcapngBlock(le, blockSHB, nil, []byte{0x4d, 0x3c, 0x2b, 0x1a})
	sec1 := append(append([]byte{}, shb...), pcapngIDBWithOptions(le, 228)...)
	sec1 = append(sec1, pcapngEPBBlockWithIface(le, 0, 1_000_000, 4, 4, []byte("ONE!"))...)
	sec2 := append(append([]byte{}, shb...), pcapngIDBWithOptions(le, 1)...)
	sec2 = append(sec2, pcapngEPBBlockWithIface(le, 0, 2_000_000, 4, 4, []byte("TWO!"))...)
	data := append(append([]byte{}, sec1...), sec2...)
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("ParsePcapNG: %v", err)
	}
	if res.LinkType != 228 || res.LinkTypeName != "Raw IPv4" {
		t.Fatalf("顶层 LinkType 被后续 SHB 节覆盖: link=%d name=%q", res.LinkType, res.LinkTypeName)
	}
	if res.FrameCount != 2 || res.TotalFrames != 2 || res.Truncated {
		t.Fatalf("多节帧统计错误: %+v", res)
	}
	if res.Frames[0].LinkType != 228 || res.Frames[1].LinkType != 1 {
		t.Fatalf("各节帧应使用本节 IDB 链路类型: %d, %d", res.Frames[0].LinkType, res.Frames[1].LinkType)
	}
	if string(res.Frames[1].Data) != "TWO!" || res.Frames[1].LinkTypeName != "Ethernet" {
		t.Fatalf("第二节帧数据错误: %+v", res.Frames[1])
	}
}

// EPB 引用越界 interface_id（含无 IDB 节）时跳过并标记截断，不静默回退 ifaces[0]。
func TestPacketPcapngEPBOutOfRangeInterface(t *testing.T) {
	le := binary.LittleEndian
	shb := pcapngBlock(le, blockSHB, nil, []byte{0x4d, 0x3c, 0x2b, 0x1a})
	// 第一节声明 2 个接口；第二节只声明 1 个接口，EPB 引用 iface 1 越界。
	sec1 := append(append([]byte{}, shb...), pcapngIDBWithOptions(le, 228)...)
	sec1 = append(sec1, pcapngIDBWithOptions(le, 1)...)
	sec1 = append(sec1, pcapngEPBBlockWithIface(le, 0, 1_000_000, 4, 4, []byte("OKAY"))...)
	sec2 := append(append([]byte{}, shb...), pcapngIDBWithOptions(le, 1)...)
	sec2 = append(sec2, pcapngEPBBlockWithIface(le, 1, 2_000_000, 4, 4, []byte("BAD!"))...)
	data := append(append([]byte{}, sec1...), sec2...)
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("越界 interface_id 不应使整份导入失败: %v", err)
	}
	if !res.Truncated || res.FrameCount != 1 || res.TotalFrames != 2 {
		t.Fatalf("越界 EPB 跳过统计错误: frame=%d total=%d truncated=%v", res.FrameCount, res.TotalFrames, res.Truncated)
	}
	if string(res.Frames[0].Data) != "OKAY" || res.Frames[0].LinkType != 228 {
		t.Fatalf("合法帧解析错误: %+v", res.Frames[0])
	}
	// 无 IDB 的节里 EPB 的 interface_id=0 同样视为越界。
	noIDB := append(append([]byte{}, shb...), pcapngEPBBlockWithIface(le, 0, 3_000_000, 4, 4, []byte("NOPE"))...)
	res, err = ParsePcap(noIDB, 0)
	if err != nil {
		t.Fatalf("无 IDB 节的 EPB 不应使导入失败: %v", err)
	}
	if !res.Truncated || res.FrameCount != 0 || res.TotalFrames != 1 {
		t.Fatalf("无 IDB 节异常 EPB 处理错误: frame=%d total=%d truncated=%v", res.FrameCount, res.TotalFrames, res.Truncated)
	}
}

// 当前节没有声明 IDB 时，SPB 隐式引用的 interface 0 不存在：
// 必须跳过该块、计入总帧数并标记截断，不得沿用上一节过期的 LinkType。
func TestPacketPcapngSPBWithoutInterface(t *testing.T) {
	le := binary.LittleEndian
	shb := pcapngBlock(le, blockSHB, nil, []byte{0x4d, 0x3c, 0x2b, 0x1a})
	spb := pcapngSPBBlock(le, 5, []byte("HELLO\x00\x00\x00"))

	// 1) 从未声明 IDB 的节中直接出现 SPB。
	data := append(append([]byte{}, shb...), spb...)
	res, err := ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("无 IDB 节的 SPB 不应使导入失败: %v", err)
	}
	if !res.Truncated || res.FrameCount != 0 || res.TotalFrames != 1 {
		t.Fatalf("无 IDB 节 SPB 处理错误: frame=%d total=%d truncated=%v", res.FrameCount, res.TotalFrames, res.Truncated)
	}

	// 2) 第一节声明 IDB 并解析 SPB 后，第二个 SHB 重置接口表；
	//    后续无 IDB 节的 SPB 同样必须跳过，不能沿用第一节的 LinkType。
	sec1 := append(append([]byte{}, shb...), pcapngIDBWithOptions(le, 1)...)
	sec1 = append(sec1, spb...)
	sec2 := append(append([]byte{}, shb...), spb...)
	data = append(append([]byte{}, sec1...), sec2...)
	res, err = ParsePcap(data, 0)
	if err != nil {
		t.Fatalf("第二节无 IDB 的 SPB 不应使导入失败: %v", err)
	}
	if !res.Truncated || res.FrameCount != 1 || res.TotalFrames != 2 {
		t.Fatalf("跨节 SPB 跳过统计错误: frame=%d total=%d truncated=%v", res.FrameCount, res.TotalFrames, res.Truncated)
	}
	if string(res.Frames[0].Data) != "HELLO" {
		t.Fatalf("第一节合法 SPB 解析错误: %+v", res.Frames[0])
	}
}
