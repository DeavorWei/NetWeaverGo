package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"html"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/NetWeaverGo/core/internal/packetdoc"
	"golang.org/x/text/encoding/simplifiedchinese"
)

// gb18030Encode 将 UTF-8 字符串编码为 GB18030 字节（模拟 HedEx 源文件）。
func gb18030Encode(t *testing.T, s string) []byte {
	t.Helper()
	out, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(s))
	if err != nil {
		t.Fatalf("GB18030 编码失败: %v", err)
	}
	return out
}

// fixture 常量：模拟 HedEx 真实结构（含两套 tab 分组、游离章节、
// 前置 intro 的 ASCII 图与表格、大小写不一致的文件名与链接、内嵌图片）。
const fixtureNavi = `<?xml version="1.0" encoding="UTF-8"?>
<topics>
  <topic txt="协议地图" url="message/cd_feature_cover.html" id="ID_COVER">
    <topic txt="Ethernet II以太帧" url="message/cd_feature_eth_II.html" id="ID_ETH"/>
    <topic txt="STAMP" url="message/cd_feature_stamp_message.html" id="ID_STAMP"/>
    <topic txt="Delay Resp" url="message/cd_feature_1588v2_format-Delay_Resp.html" id="ID_DELAY"/>
    <topic txt="BGP OPEN" url="message/cd_feature_bgP_message_open.html" id="ID_BGP"/>
  </topic>
</topics>`

const fixtureEthII = `<!DOCTYPE html>
<html><head><meta name="description" content="Ethernet II帧，也称为Ethernet V2帧。">
<title>Ethernet II以太帧</title>
<script src="../public_sys-resources/browseVersion.js"></script>
<style>pre.screen { white-space: pre-wrap; }</style></head>
<body><a name="ID_ETH"></a>
<div class="articleBoxWithoutHead">
<h1 class="topicTitle-h1">Ethernet II以太帧</h1>
<div>
<p>Ethernet II帧是最常见的以太帧。</p>
<div class="sectionTitleTab"><ul class="clearfix"><li class="active"><a href="#">帧格式</a></li><li><a href="#">参考标准</a></li></ul></div>
<div class="sectionTab"><div class="section"><h4 class="sectiontitle">帧格式</h4>
<span class="imgResize"><img src="figure/zh-cn_image_fig1.png" border="0"></span>
<div class="tableBorder" id="tbl-eth"><table><tr><td>目的MAC</td><td>6字节</td></tr></table></div>
</div></div>
<div class="sectionTab"><div class="section"><h4 class="sectiontitle">参考标准</h4>
<p>参考 <a href="https://datatracker.ietf.org/doc/html/rfc894" target="_blank">RFC 894</a>，
另见 <a href="../message/CD_FEATURE_COVER.html">协议地图</a> 与 <a href="cd_feature_stamp_message.html#stamp-anchor">STAMP</a>。</p>
</div></div>
</div></div>
<div class="footerNavBar clearfix"><div class="copyrightBottomBar">版权所有 &copy; 华为技术有限公司</div></div>
</body></html>`

const fixtureStamp = `<!DOCTYPE html><html><head>
<meta name="abstract" content="STAMP是一种轻量化检测手段。">
<title>STAMP</title></head><body><a name="ID_STAMP"></a>
<div class="articleBoxWithoutHead"><h1 class="topicTitle-h1">STAMP</h1>
<div>
<p>STAMP基于TWAMP Light进一步简化。</p>
<div class="section"><h4 class="sectiontitle">Session-Sender报文格式</h4>
<pre class="screen">0                        15                      31
|                  Sequence Number                |</pre>
<div class="tableBorder"><table id="tbl-stamp"><tr><td>Sequence Number</td><td>4 byte</td></tr></table></div>
</div>
<div class="sectionTitleTab"><ul class="clearfix"><li class="active"><a href="#">参考标准</a></li></ul></div>
<div class="sectionTab"><div class="section"><h4 class="sectiontitle">参考标准</h4>
<p id="stamp-anchor">见 RFC 8762。</p></div></div>
</div></div></body></html>`

const fixtureBgpOpen = `<!DOCTYPE html><html><head><title>BGP OPEN</title>
<meta name="description" content="如果BGP报文头中的TYPE为1，则该报文为OPEN报文。">
<script>var evil = "<img src=x onerror=alert(1)>";</script></head>
<body><a name="ID_BGP"></a><a name="ID_BGP"></a>
<div class="articleBoxWithoutHead"><h1 class="topicTitle-h1">BGP OPEN</h1>
<div>
<p style="color:red" onclick="evil()">如果BGP报文头中的TYPE为1，则该报文为OPEN报文。</p>
<div class="sectionTitleTab"><ul class="clearfix"><li class="active"><a href="#">报文格式</a></li></ul></div>
<div class="sectionTab"><div class="section"><h4 class="sectiontitle">报文格式</h4>
<p id="bgp-format">OPEN报文格式说明。</p>
<iframe src="https://evil.example"></iframe></div></div>
<div class="section"><h4 class="sectiontitle">OPEN报文扩展</h4>
<p>OPEN报文长度可能超过255字节。</p></div>
<div class="sectionTitleTab"><ul class="clearfix"><li class="active"><a href="#">报文示例</a></li><li><a href="#">参考标准</a></li></ul></div>
<div class="sectionTab"><div class="section"><h4 class="sectiontitle">报文示例</h4>
<pre class="screen">Frame 84: 99 bytes on wire</pre></div></div>
<div class="sectionTab"><div class="section"><h4 class="sectiontitle">参考标准</h4>
<p>见 <a href="javascript:alert(1)">非法链接</a> 与 <a href="#ID_BGP__bgp-format">格式锚点</a>。</p></div></div>
</div></div>
<div id="divHead">头部导航</div><div class="feedback">反馈</div>
<div class="bottomNavBtn"><a href="../message/cd_feature_eth_II.html">上一节</a></div>
</body></html>`

const fixtureDelayResp = `<!DOCTYPE html><html><head><title>Delay_Resp</title></head>
<body><a name="ID_DELAY"></a><div class="articleBoxWithoutHead">
<h1 class="topicTitle-h1">Delay_Resp</h1>
<div><p>Delay_Resp报文。</p>
<div class="sectionTitleTab"><ul class="clearfix"><li><a href="#">报文格式</a></li></ul></div>
<div class="sectionTab"><div class="section"><h4 class="sectiontitle">报文格式</h4>
<p><img src="image/aal5_procedure.jpg"></p></div></div>
</div></div></body></html>`

const fixtureCover = `<!DOCTYPE html><html><head><title>协议地图</title></head>
<body><a name="ID_COVER"></a><div class="articleBoxWithoutHead">
<h1 class="topicTitle-h1">协议地图</h1>
<div><div>
<img usemap="#map-cover" border="0" src="figure/zh-cn_image_cover.png">
<map name="map-cover" id="map-cover">
<area href="cd_feature_eth_II.html" alt="以太帧" shape="rect" coords="1,15,100,60">
<area href="https://www.huawei.com" alt="官网" shape="rect" coords="2,64,99,110">
<area href="not_exist_doc.html" alt="缺失" shape="rect" coords="3,190,96,235">
</map>
<p>点击协议地图中的协议跳转。</p>
</div></div></div></body></html>`

// writeTestSrc 在临时目录构建完整的 HedEx resources 结构。
func writeTestSrc(t *testing.T) string {
	t.Helper()
	src := t.TempDir()
	msgDir := filepath.Join(src, "message")
	if err := os.MkdirAll(filepath.Join(msgDir, "figure"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(msgDir, "image"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "navi.xml"), []byte(fixtureNavi), 0o644); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{
		"cd_feature_cover.html":                    fixtureCover,
		"cd_feature_eth_ii.html":                   fixtureEthII,
		"cd_feature_stamp_message.html":            fixtureStamp,
		"cd_feature_1588v2_format-delay_resp.html": fixtureDelayResp,
		"cd_feature_bgP_message_open.html":         fixtureBgpOpen,
	}
	for name, content := range files {
		// navi.xml 中的大小写与磁盘不一致：eth_II/cover 为精确匹配，其余为大小写差异。
		if err := os.WriteFile(filepath.Join(msgDir, name), gb18030Encode(t, content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(msgDir, "figure", "zh-cn_image_fig1.png"), []byte("PNG-FIG1-BYTES"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(msgDir, "figure", "zh-cn_image_cover.png"), []byte("PNG-COVER-BYTES"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(msgDir, "image", "aal5_procedure.jpg"), []byte("JPG-BYTES"), 0o644); err != nil {
		t.Fatal(err)
	}
	return src
}

// buildTestBundle 构建测试 bundle。
func buildTestBundle(t *testing.T) (*packetdoc.DocBundle, map[string]bool) {
	t.Helper()
	src := writeTestSrc(t)
	bundle, wanted, _, err := buildBundle(src)
	if err != nil {
		t.Fatalf("buildBundle: %v", err)
	}
	return bundle, wanted
}

func TestBuildBundleDocCountAndNav(t *testing.T) {
	bundle, _ := buildTestBundle(t)
	if len(bundle.Docs) != 5 {
		t.Fatalf("期望 5 篇文档，实际 %d", len(bundle.Docs))
	}
	if bundle.Index.DocCount != 5 || len(bundle.Index.Nav) != 1 {
		t.Fatalf("索引统计错误: %+v", bundle.Index)
	}
	if len(bundle.Index.Nav[0].Children) != 4 {
		t.Fatalf("导航子节点数错误: %d", len(bundle.Index.Nav[0].Children))
	}
	if _, ok := bundle.Docs["cd_feature_1588v2_format-Delay_Resp"]; !ok {
		t.Fatal("navi.xml 中的大小写 key 必须原样保留")
	}
}

// 多 tab 分组文档（BGP OPEN 型）必须提取全部分组与组间游离章节，绝不丢组。
func TestMultiTabGroupsExtracted(t *testing.T) {
	bundle, _ := buildTestBundle(t)
	doc := bundle.Docs["cd_feature_bgP_message_open"]
	if doc == nil {
		t.Fatal("缺少 BGP OPEN 文档")
	}
	wantTitles := []string{"报文格式", "OPEN报文扩展", "报文示例", "参考标准"}
	if len(doc.Sections) != len(wantTitles) {
		t.Fatalf("期望 %d 个章节，实际 %d: %+v", len(wantTitles), len(doc.Sections), doc.Sections)
	}
	for i, want := range wantTitles {
		if doc.Sections[i].Title != want {
			t.Errorf("章节 %d 标题 = %q, 期望 %q", i, doc.Sections[i].Title, want)
		}
		if doc.Sections[i].ID != fmt.Sprintf("sec-%d", i+1) {
			t.Errorf("章节 %d ID = %q, 期望 sec-%d", i, doc.Sections[i].ID, i+1)
		}
	}
	if !strings.Contains(doc.Sections[2].HTML, "Frame 84: 99 bytes on wire") {
		t.Fatal("第二组 tab 的报文示例内容丢失")
	}
	if doc.Sections[3].Title != "参考标准" {
		t.Fatal("第二组 tab 的参考标准标题错误")
	}
	if strings.Contains(doc.Sections[3].HTML, "javascript:") {
		t.Fatal("参考标准中 javascript 链接未净化")
	}
	if !strings.Contains(doc.Sections[3].HTML, "格式锚点") {
		t.Fatal("参考标准正文丢失")
	}
	if !strings.Contains(doc.IntroHTML, "如果BGP报文头中的TYPE为1") {
		t.Fatal("introHtml 丢失")
	}
	if strings.Contains(doc.IntroHTML, "BGP OPEN") && strings.Contains(doc.IntroHTML, "<h1") {
		t.Fatal("introHtml 不应包含 h1 标题")
	}
	if strings.Contains(doc.IntroHTML, "onclick") || strings.Contains(doc.IntroHTML, "style=") {
		t.Fatal("introHtml 存在未净化的 on*/style 属性")
	}
}

// 单 tab + 前置 intro（ASCII 图 + 字段表）的 STAMP 型文档必须完整保留 introHtml。
func TestIntroHTMLPreserved(t *testing.T) {
	bundle, _ := buildTestBundle(t)
	doc := bundle.Docs["cd_feature_stamp_message"]
	if doc == nil {
		t.Fatal("缺少 STAMP 文档")
	}
	if !strings.Contains(doc.IntroHTML, "|                  Sequence Number                |") {
		t.Fatal("introHtml 的 ASCII 报文图丢失")
	}
	if !strings.Contains(doc.IntroHTML, "Sequence Number") || !strings.Contains(doc.IntroHTML, "4 byte") {
		t.Fatal("introHtml 的字段表丢失")
	}
	if len(doc.Sections) != 1 || doc.Sections[0].Title != "参考标准" {
		t.Fatalf("STAMP 应只有参考标准一个章节: %+v", doc.Sections)
	}
	if got, ok := doc.AnchorSectionMap["tbl-stamp"]; !ok || got != "intro" {
		t.Fatalf("intro 内元素 id 应映射到 intro，实际 %q", got)
	}
	if got, ok := doc.AnchorSectionMap["stamp-anchor"]; !ok || got != "sec-1" {
		t.Fatalf("章节内 id 应映射到 sec-1，实际 %q", got)
	}
	// body 级空锚点在渲染时被移除，不得作为死锚点收入 anchorSectionMap。
	if _, ok := doc.AnchorSectionMap["ID_STAMP"]; ok {
		t.Fatal("body 级空锚点 ID_STAMP 不应收入 anchorSectionMap")
	}
}

// 图片改写：技术配图 packet-figure:// + 拷贝；装饰图删除；imgResize 解包。
func TestFigureRewriteAndCopy(t *testing.T) {
	src := writeTestSrc(t)
	bundle, wanted, _, err := buildBundle(src)
	if err != nil {
		t.Fatal(err)
	}
	eth := bundle.Docs["cd_feature_eth_II"]
	if !strings.Contains(eth.Sections[0].HTML, `src="packet-figure://figure/zh-cn_image_fig1.png"`) {
		t.Fatal("图片未改写为 packet-figure://")
	}
	if !strings.Contains(eth.Sections[0].HTML, `class="doc-figure-img"`) || !strings.Contains(eth.Sections[0].HTML, `loading="lazy"`) {
		t.Fatal("图片缺少 doc-figure-img/lazy 属性")
	}
	if strings.Contains(eth.Sections[0].HTML, "imgResize") || strings.Contains(eth.Sections[0].HTML, "border=") {
		t.Fatal("imgResize 包裹或 border 属性未移除")
	}
	if strings.Contains(eth.IntroHTML+eth.Sections[0].HTML, "public_sys-resources") {
		t.Fatal("装饰图未删除")
	}
	delay := bundle.Docs["cd_feature_1588v2_format-Delay_Resp"]
	if !strings.Contains(delay.Sections[0].HTML, `src="packet-figure://image/aal5_procedure.jpg"`) {
		t.Fatal("image/ 子目录图片未改写")
	}
	if !wanted["figure/zh-cn_image_fig1.png"] || !wanted["figure/zh-cn_image_cover.png"] || !wanted["image/aal5_procedure.jpg"] {
		t.Fatalf("待拷贝图片集合错误: %v", wanted)
	}
	if wanted["figure/not_referenced.png"] {
		t.Fatal("未引用图片不应被拷贝")
	}
	// 全量构建：验证文件真正落盘。
	out := t.TempDir()
	report, err := build(src, out)
	if err != nil {
		t.Fatal(err)
	}
	if report.Figures != 3 || report.Docs != 5 {
		t.Fatalf("构建统计错误: %+v", report)
	}
	for _, rel := range []string{"figure/zh-cn_image_fig1.png", "figure/zh-cn_image_cover.png", "image/aal5_procedure.jpg"} {
		data, err := os.ReadFile(filepath.Join(out, "figures", filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("图片未拷贝: %v", err)
		}
		if len(data) == 0 {
			t.Fatalf("图片内容为空: %s", rel)
		}
	}
	// 生成的资产文件本身可解压。
	raw, err := os.ReadFile(filepath.Join(out, "protocol_docs.json.gz"))
	if err != nil {
		t.Fatal(err)
	}
	zr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	var bundle2 packetdoc.DocBundle
	if err := json.NewDecoder(zr).Decode(&bundle2); err != nil {
		t.Fatal(err)
	}
	_ = zr.Close()
	if len(bundle2.Docs) != 5 || bundle2.Index.FigureCount != 3 {
		t.Fatalf("落盘资产内容错误: docs=%d figures=%d", len(bundle2.Docs), bundle2.Index.FigureCount)
	}
}

// 大小写不敏感解析：文件名、doc key 与链接目标统一到 navi.xml 规范 key。
func TestCaseInsensitiveResolution(t *testing.T) {
	bundle, _ := buildTestBundle(t)
	// navi key 保留原始大小写，磁盘文件为小写。
	if bundle.Docs["cd_feature_1588v2_format-Delay_Resp"] == nil {
		t.Fatal("大小写不一致的文件未解析")
	}
	if bundle.Docs["cd_feature_bgP_message_open"] == nil {
		t.Fatal("大小写不一致的文件未解析（bgP）")
	}
	eth := bundle.Docs["cd_feature_eth_II"]
	if !strings.Contains(eth.Sections[1].HTML, `href="doc://cd_feature_stamp_message#stamp-anchor"`) {
		t.Fatalf("相对链接未规范到 doc://: %s", eth.Sections[1].HTML)
	}
	if !strings.Contains(eth.Sections[1].HTML, `href="doc://cd_feature_cover"`) {
		t.Fatal("大写链接目标未规范到规范 key")
	}
	if !strings.Contains(eth.Sections[1].HTML, `href="https://datatracker.ietf.org/doc/html/rfc894"`) {
		t.Fatal("外链不应被改写")
	}
	cover := bundle.Docs["cd_feature_cover"]
	if !strings.Contains(cover.Sections[0].HTML, `href="doc://cd_feature_eth_II"`) {
		t.Fatal("area href 未规范")
	}
	if strings.Contains(cover.Sections[0].HTML, "not_exist_doc") || strings.Contains(cover.Sections[0].HTML, `href=""`) {
		t.Fatal("无法解析的链接应删除 href")
	}
	bgp := bundle.Docs["cd_feature_bgP_message_open"]
	if strings.Contains(bgp.Sections[3].HTML, "javascript:") {
		t.Fatal("javascript: 链接未删除")
	}
	if !strings.Contains(bgp.Sections[3].HTML, `href="#ID_BGP__bgp-format"`) {
		t.Fatal("纯锚点链接应保留")
	}
}

// 锚点映射：intro / sec-N 归属正确，id 与 <a name> 均收录。
func TestAnchorSectionMap(t *testing.T) {
	bundle, _ := buildTestBundle(t)
	bgp := bundle.Docs["cd_feature_bgP_message_open"]
	// body 级空锚点在渲染时被移除，不应收入（死锚点）。
	if _, ok := bgp.AnchorSectionMap["ID_BGP"]; ok {
		t.Fatal("body 级空锚点 ID_BGP 不应收入 anchorSectionMap")
	}
	if got := bgp.AnchorSectionMap["bgp-format"]; got != "sec-1" {
		t.Fatalf("报文格式章节 id 应映射 sec-1，实际 %q", got)
	}
	eth := bundle.Docs["cd_feature_eth_II"]
	if got := eth.AnchorSectionMap["tbl-eth"]; got != "sec-1" {
		t.Fatalf("章节表格 id 应映射 sec-1，实际 %q", got)
	}
	// 全部文档的 anchorSectionMap 只应包含真实存在于渲染 HTML 中的锚点。
	for key, doc := range bundle.Docs {
		live := testRenderedAnchors(doc)
		for anchor := range doc.AnchorSectionMap {
			if _, ok := live[anchor]; !ok {
				t.Errorf("文档 %s 的 anchorSectionMap 含死锚点 %q", key, anchor)
			}
		}
	}
}

// 构建器只收录真实渲染到 intro/sections HTML 中的 id 与 <a name>：
// h1、空锚点、被剥除标签的未知元素 id、未渲染的章节容器/标题 id 全部不得进入映射。
func TestAnchorSectionMapOnlyContainsRenderedAnchors(t *testing.T) {
	const anchorHTML = `<!DOCTYPE html><html><head><title>锚点测试</title></head>
<body><a name="BODY_EMPTY"></a>
<div class="articleBoxWithoutHead">
<h1 class="topicTitle-h1" id="h1-id"><a name="H1_CHILD">锚点测试</a></h1>
<div>
<p id="intro-live">导语</p><a id="intro-empty"></a>
<font id="intro-font"><a name="intro-font-anchor">可见</a></font>
<div class="sectionTitleTab"><ul><li class="active"><a href="#">章节一</a></li></ul></div>
<div class="sectionTab"><div class="section" id="sec-container-id"><h4 class="sectiontitle" id="sec-heading-id">章节一</h4>
<p id="sec-live">正文</p><a name="sec-empty"></a>
<table id="sec-table"><tr><td><a name="sec-table-anchor">x</a></td></tr></table>
</div></div>
</div></div></body></html>`
	doc, _, err := convertDoc(docRef{Key: "anchor_test", Title: "锚点测试"}, gb18030Encode(t, anchorHTML), map[string]string{}, map[string]bool{})
	if err != nil {
		t.Fatalf("convertDoc: %v", err)
	}
	want := map[string]string{
		"intro-live":        "intro",
		"intro-font-anchor": "intro",
		"sec-live":          "sec-1",
		"sec-table":         "sec-1",
		"sec-table-anchor":  "sec-1",
	}
	for anchor, section := range want {
		if got, ok := doc.AnchorSectionMap[anchor]; !ok || got != section {
			t.Errorf("锚点 %q 应映射到 %q，实际 %q (存在=%v)", anchor, section, got, ok)
		}
	}
	dead := []string{
		"BODY_EMPTY", "h1-id", "H1_CHILD", "intro-empty", "intro-font",
		"sec-container-id", "sec-heading-id", "sec-empty",
	}
	allHTML := doc.IntroHTML
	for _, sec := range doc.Sections {
		allHTML += "\n" + sec.HTML
	}
	for _, anchor := range dead {
		if _, ok := doc.AnchorSectionMap[anchor]; ok {
			t.Errorf("未渲染锚点 %q 不应收入 anchorSectionMap", anchor)
		}
		if strings.Contains(allHTML, `id="`+anchor+`"`) || strings.Contains(allHTML, `name="`+anchor+`"`) {
			t.Errorf("未渲染锚点 %q 不应出现在输出 HTML 中", anchor)
		}
	}
	// 映射中的每个 key 都必须能在输出 HTML 中找到。
	live := testRenderedAnchors(&doc)
	for anchor := range doc.AnchorSectionMap {
		if _, ok := live[anchor]; !ok {
			t.Errorf("anchorSectionMap 含死锚点 %q", anchor)
		}
	}
	if len(doc.Sections) != 1 || doc.Sections[0].Title != "章节一" {
		t.Fatalf("章节解析异常: %+v", doc.Sections)
	}
}

var (
	testRenderedIDAttr   = regexp.MustCompile(`\sid="([^"]*)"`)
	testRenderedNameAttr = regexp.MustCompile(`(?i)<a\b[^>]*\sname="([^"]*)"`)
)

// testRenderedAnchors 提取渲染后 HTML 中真实存在的锚点（元素 id 与 <a name>）。
func testRenderedAnchors(doc *packetdoc.ProtocolDoc) map[string]struct{} {
	live := make(map[string]struct{})
	collect := func(fragment string) {
		for _, m := range testRenderedIDAttr.FindAllStringSubmatch(fragment, -1) {
			live[html.UnescapeString(m[1])] = struct{}{}
		}
		for _, m := range testRenderedNameAttr.FindAllStringSubmatch(fragment, -1) {
			live[html.UnescapeString(m[1])] = struct{}{}
		}
	}
	collect(doc.IntroHTML)
	for _, sec := range doc.Sections {
		collect(sec.HTML)
	}
	return live
}

// 严格净化：script/style/iframe 等全部剔除，on*/style 属性剥除。
func TestSanitization(t *testing.T) {
	bundle, _ := buildTestBundle(t)
	for key, doc := range bundle.Docs {
		all := doc.IntroHTML
		for _, sec := range doc.Sections {
			all += sec.HTML
		}
		for _, bad := range []string{"<script", "<style", "<iframe", "onclick=", "style=", "onerror="} {
			if strings.Contains(all, bad) {
				t.Errorf("文档 %s 输出包含未净化内容 %q", key, bad)
			}
		}
	}
	bgp := bundle.Docs["cd_feature_bgP_message_open"]
	if strings.Contains(bgp.Sections[0].HTML, "<iframe") {
		t.Fatal("iframe 未剔除")
	}
	if !strings.Contains(bgp.Sections[0].HTML, "OPEN报文格式说明") {
		t.Fatal("剔除脚本时不应误删正文")
	}
}

// 无 tab 文档：>=2 个顶层标题按标题分块；否则单章节“报文解析”。
func TestPlainDocSplit(t *testing.T) {
	bundle, _ := buildTestBundle(t)
	cover := bundle.Docs["cd_feature_cover"]
	if len(cover.Sections) != 1 || cover.Sections[0].Title != "报文解析" {
		t.Fatalf("无标题文档应单章节报文解析: %+v", cover.Sections)
	}
	if !strings.Contains(cover.Sections[0].HTML, "<map name=\"map-cover\"") {
		t.Fatal("map 元素必须保留")
	}
	if !strings.Contains(cover.Sections[0].HTML, `usemap="#map-cover"`) {
		t.Fatal("img usemap 必须保留")
	}
	if !strings.Contains(cover.Sections[0].HTML, "coords=\"1,15,100,60\"") {
		t.Fatal("area coords 必须保留")
	}
}

// 缺失文档报错（fail-fast）。
func TestMissingDocFails(t *testing.T) {
	src := t.TempDir()
	msg := filepath.Join(src, "message")
	if err := os.MkdirAll(msg, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "navi.xml"), []byte(fixtureNavi), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := buildBundle(src); err == nil {
		t.Fatal("缺少 message 文件时必须报错")
	}
}
