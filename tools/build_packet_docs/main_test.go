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
	"sync"
	"testing"

	"github.com/NetWeaverGo/core/internal/packetdoc"
	nethtml "golang.org/x/net/html"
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

// parseTestBody 解析 HTML 并返回 body 节点。
func parseTestBody(t *testing.T, src string) *nethtml.Node {
	t.Helper()
	doc, err := nethtml.Parse(strings.NewReader(src))
	if err != nil {
		t.Fatalf("解析 HTML 失败: %v", err)
	}
	body := findElement(doc, "body")
	if body == nil {
		t.Fatal("HTML 缺少 body")
	}
	return body
}

// renderTestNode 将节点序列化回 HTML（用于断言节点是否保留）。
func renderTestNode(t *testing.T, n *nethtml.Node) string {
	t.Helper()
	var sb strings.Builder
	if err := nethtml.Render(&sb, n); err != nil {
		t.Fatalf("序列化 HTML 失败: %v", err)
	}
	return sb.String()
}

// 嵌套 sectionTab（作为 sectionTitleTab 子节点）必须保留标题后的后续兄弟与直接文本。
func TestNestedSectionTabPreservesAllChildren(t *testing.T) {
	const nestedHTML = `<!DOCTYPE html><html><head><title>嵌套</title></head><body>
<div class="articleBoxWithoutHead"><h1 class="topicTitle-h1">嵌套</h1>
<div><p>导语</p>
<div class="sectionTitleTab"><ul><li>章节一</li></ul>
<div class="sectionTab"><h4 class="sectiontitle">章节一</h4>
<p id="np1">第一段</p><p id="np2">第二段</p>直接文本<span id="nspan">行内文本</span></div>
</div></div></div></body></html>`
	doc, _, err := convertDoc(docRef{Key: "nested_test", Title: "嵌套"}, gb18030Encode(t, nestedHTML), map[string]string{}, map[string]bool{})
	if err != nil {
		t.Fatalf("convertDoc: %v", err)
	}
	if len(doc.Sections) != 1 {
		t.Fatalf("嵌套变体应生成 1 个章节: %+v", doc.Sections)
	}
	sec := doc.Sections[0]
	if sec.Title != "章节一" {
		t.Fatalf("章节标题 = %q, 期望 %q", sec.Title, "章节一")
	}
	for _, want := range []string{`id="np1"`, `id="np2"`, "直接文本", `id="nspan"`, "行内文本"} {
		if !strings.Contains(sec.HTML, want) {
			t.Errorf("嵌套 sectionTab 内容丢失 %q: %s", want, sec.HTML)
		}
	}
}

// removeChrome 只按精确 class token 识别脚手架，不得误伤 feedback-diagram 等正文 class。
func TestRemoveChromeExactClassTokens(t *testing.T) {
	body := parseTestBody(t, `<html><body>
<div class="feedback-diagram" id="keep-diagram"><p>正文图示</p></div>
<div class="keep feedback-extra" id="keep-extra">保留</div>
<div class="feedback" id="drop-feedback">反馈</div>
<div class="footerNavBar" id="drop-footer">页脚</div>
<div class="copyrightBottomBar" id="drop-copy">版权所有 华为技术有限公司</div>
<div class="copyrightBottomBar_responsive" id="drop-copy-r">版权所有 华为技术有限公司</div>
<div class="bottomNavBtn" id="drop-bottom">上一节</div>
<div id="divHead">头部</div>
</body></html>`)
	removeChrome(body)
	out := renderTestNode(t, body)
	for _, id := range []string{"keep-diagram", "keep-extra"} {
		if !strings.Contains(out, `id="`+id+`"`) {
			t.Errorf("正文 class 节点被误删: %s", id)
		}
	}
	for _, id := range []string{"drop-feedback", "drop-footer", "drop-copy", "drop-copy-r", "drop-bottom", "divHead"} {
		if strings.Contains(out, `id="`+id+`"`) {
			t.Errorf("脚手架节点未删除: %s", id)
		}
	}
}

// removeCopyrightBlocks 仅删除短小、无正文结构的最内层版权声明节点，
// 不误删长正文段落、含 table/标题的容器或混有其他正文的容器。
func TestRemoveCopyrightBlocksPrecision(t *testing.T) {
	longText := "版权所有 华为技术有限公司 " + strings.Repeat("正文说明", 80)
	body := parseTestBody(t, fmt.Sprintf(`<html><body>
<div id="container">
<p id="copy-leaf">版权所有 &copy; 华为技术有限公司</p>
<p id="copy-long">%s</p>
<div id="copy-struct">版权所有 华为技术有限公司<table><tr><td>正文</td></tr></table><h4>小标题</h4></div>
<div id="copy-inline"><span>版权所有</span><span>华为技术有限公司</span></div>
<div id="mixed"><p id="inner-copy">版权所有 华为技术有限公司</p><p id="body-text">正文说明</p></div>
</div></body></html>`, longText))
	removeCopyrightBlocks(body)
	out := renderTestNode(t, body)
	for _, id := range []string{"container", "copy-long", "copy-struct", "mixed", "body-text"} {
		if !strings.Contains(out, `id="`+id+`"`) {
			t.Errorf("正文节点被误删: %s", id)
		}
	}
	for _, id := range []string{"copy-leaf", "copy-inline", "inner-copy"} {
		if strings.Contains(out, `id="`+id+`"`) {
			t.Errorf("叶级版权声明节点未删除: %s", id)
		}
	}
	if !strings.Contains(out, "<table") || !strings.Contains(out, "<h4") {
		t.Error("含正文结构的版权容器内正文被误删")
	}
}

// 白名单外媒体标签 svg/math 降级时保留安全文本并产生 warning，但不影响普通未知标签。
func TestRenderMediaTagsEmitWarnings(t *testing.T) {
	const mediaHTML = `<!DOCTYPE html><html><head><title>媒体</title></head><body>
<div class="articleBoxWithoutHead"><h1 class="topicTitle-h1">媒体</h1>
<div><p>前文</p><svg viewBox="0 0 10 10"><text>矢量文字</text></svg>
<math><mi>x</mi></math><font>普通字体</font></div></div></body></html>`
	doc, warns, err := convertDoc(docRef{Key: "media_test", Title: "媒体"}, gb18030Encode(t, mediaHTML), map[string]string{}, map[string]bool{})
	if err != nil {
		t.Fatalf("convertDoc: %v", err)
	}
	all := doc.IntroHTML
	for _, sec := range doc.Sections {
		all += "\n" + sec.HTML
	}
	for _, bad := range []string{"<svg", "<math"} {
		if strings.Contains(all, bad) {
			t.Errorf("媒体标签未从输出移除: %s", bad)
		}
	}
	if !strings.Contains(all, "矢量文字") || !strings.Contains(all, "x") {
		t.Errorf("媒体标签内文本未安全保留: %s", all)
	}
	hasSVG, hasMath := false, false
	for _, w := range warns {
		if strings.Contains(w, "<svg>") {
			hasSVG = true
		}
		if strings.Contains(w, "<math>") {
			hasMath = true
		}
		if strings.Contains(w, "<font>") {
			t.Errorf("普通未知标签不应产生媒体降级 warning: %q", w)
		}
	}
	if !hasSVG || !hasMath {
		t.Fatalf("svg/math 降级未产生 warning: %v", warns)
	}
}

// buildFigureIndex 返回显式索引（不再依赖包级全局变量），不同目录的索引互不污染且可并发使用。
func TestFigureIndexExplicitAndConcurrent(t *testing.T) {
	makeSrc := func(name, fileName string) string {
		src := t.TempDir()
		figDir := filepath.Join(src, "message", "figure")
		if err := os.MkdirAll(figDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(figDir, fileName), []byte(name), 0o644); err != nil {
			t.Fatal(err)
		}
		return src
	}
	srcA := makeSrc("A", "CaseA.png")
	srcB := makeSrc("B", "CaseB.png")
	idxA, err := buildFigureIndex(filepath.Join(srcA, "message"))
	if err != nil {
		t.Fatal(err)
	}
	idxB, err := buildFigureIndex(filepath.Join(srcB, "message"))
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := resolveFigureFile(idxA, "figure", "casea.png"); !ok || got != "CaseA.png" {
		t.Fatalf("srcA 索引污染/解析错误: %q %v", got, ok)
	}
	if got, ok := resolveFigureFile(idxB, "figure", "caseb.png"); !ok || got != "CaseB.png" {
		t.Fatalf("srcB 索引解析错误: %q %v", got, ok)
	}
	if _, ok := resolveFigureFile(idxA, "figure", "caseb.png"); ok {
		t.Fatal("idxA 不应包含 srcB 的图片")
	}
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				src, fileName, want := srcA, "casea.png", "CaseA.png"
				if (id+i)%2 == 1 {
					src, fileName, want = srcB, "caseb.png", "CaseB.png"
				}
				idx, err := buildFigureIndex(filepath.Join(src, "message"))
				if err != nil {
					t.Errorf("并发 buildFigureIndex: %v", err)
					return
				}
				if got, ok := resolveFigureFile(idx, "figure", fileName); !ok || got != want {
					t.Errorf("并发 resolveFigureFile: got=%q ok=%v want=%q", got, ok, want)
					return
				}
			}
		}(g)
	}
	wg.Wait()
}

// publishStaged：暂存产物缺失时必须在改动旧产物前失败；成功后完整替换旧产物。
func TestPublishStagedReplacesAndPreservesOnFailure(t *testing.T) {
	parent := t.TempDir()
	out := filepath.Join(parent, "out")
	mustWrite := func(p, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite(filepath.Join(out, "figures", "old.png"), "OLD-FIG")
	mustWrite(filepath.Join(out, "protocol_docs.json.gz"), "OLD-BUNDLE")
	// 暂存目录缺少 protocol_docs.json.gz：发布必须失败且旧产物不变。
	badStage := filepath.Join(parent, "bad-stage")
	mustWrite(filepath.Join(badStage, "figures", "new.png"), "NEW-FIG")
	if err := publishStaged(badStage, out); err == nil {
		t.Fatal("暂存产物缺失时应失败")
	}
	if data, err := os.ReadFile(filepath.Join(out, "protocol_docs.json.gz")); err != nil || string(data) != "OLD-BUNDLE" {
		t.Fatalf("失败后旧 bundle 被破坏: %q %v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(out, "figures", "old.png")); err != nil || string(data) != "OLD-FIG" {
		t.Fatalf("失败后旧 figures 被破坏: %q %v", data, err)
	}
	// 完整暂存：成功替换旧产物。
	stage := filepath.Join(parent, "stage")
	mustWrite(filepath.Join(stage, "figures", "new.png"), "NEW-FIG")
	mustWrite(filepath.Join(stage, "protocol_docs.json.gz"), "NEW-BUNDLE")
	if err := publishStaged(stage, out); err != nil {
		t.Fatalf("publishStaged: %v", err)
	}
	if data, _ := os.ReadFile(filepath.Join(out, "protocol_docs.json.gz")); string(data) != "NEW-BUNDLE" {
		t.Fatalf("新 bundle 未发布: %q", data)
	}
	if _, err := os.Stat(filepath.Join(out, "figures", "old.png")); !os.IsNotExist(err) {
		t.Fatalf("旧 figures 未清理: %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(out, "figures", "new.png")); err != nil || string(data) != "NEW-FIG" {
		t.Fatalf("新 figures 未发布: %q %v", data, err)
	}
}

// 端到端构建：替换已有旧产物；构建失败时旧产物保持原样。
func TestBuildReplacesOldArtifactsAndFailurePreservesThem(t *testing.T) {
	out := t.TempDir()
	if err := os.MkdirAll(filepath.Join(out, "figures"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(out, "figures", "stale.png"), []byte("STALE"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(out, "protocol_docs.json.gz"), []byte("STALE"), 0o644); err != nil {
		t.Fatal(err)
	}
	report, err := build(writeTestSrc(t), out)
	if err != nil {
		t.Fatalf("build: %v", err)
	}
	if report.Docs != 5 || report.Figures != 3 || len(report.Warnings) != 0 {
		t.Fatalf("构建统计错误: %+v", report)
	}
	if _, err := os.Stat(filepath.Join(out, "figures", "stale.png")); !os.IsNotExist(err) {
		t.Fatal("旧 figures 产物未替换")
	}
	// 失败构建（缺少文档）不得破坏已有产物。
	if err := os.WriteFile(filepath.Join(out, "figures", "sentinel.png"), []byte("SENTINEL"), 0o644); err != nil {
		t.Fatal(err)
	}
	src := t.TempDir()
	if err := os.MkdirAll(filepath.Join(src, "message"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "navi.xml"), []byte(fixtureNavi), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := build(src, out); err == nil {
		t.Fatal("缺少文档的构建应失败")
	}
	if data, err := os.ReadFile(filepath.Join(out, "figures", "sentinel.png")); err != nil || string(data) != "SENTINEL" {
		t.Fatalf("失败构建破坏了旧 figures: %q %v", data, err)
	}
	if _, err := os.Stat(filepath.Join(out, "protocol_docs.json.gz")); err != nil {
		t.Fatalf("失败构建删除了旧 bundle: %v", err)
	}
}

// 无配图文档也能完成暂存发布：figures 目录存在但为空。
func TestBuildWithNoFiguresPublishes(t *testing.T) {
	src := t.TempDir()
	msgDir := filepath.Join(src, "message")
	if err := os.MkdirAll(msgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "navi.xml"), []byte(`<topics><topic txt="纯文本" url="message/plain.html" id="ID_PLAIN"/></topics>`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(msgDir, "plain.html"), gb18030Encode(t, `<!DOCTYPE html><html><head><title>纯文本</title></head><body><div class="articleBoxWithoutHead"><h1 class="topicTitle-h1">纯文本</h1><p>没有配图。</p></div></body></html>`), 0o644); err != nil {
		t.Fatal(err)
	}
	out := t.TempDir()
	report, err := build(src, out)
	if err != nil {
		t.Fatalf("无配图构建失败: %v", err)
	}
	if report.Docs != 1 || report.Figures != 0 || len(report.Warnings) != 0 {
		t.Fatalf("无配图构建统计错误: %+v", report)
	}
	info, err := os.Stat(filepath.Join(out, "figures"))
	if err != nil || !info.IsDir() {
		t.Fatalf("无配图时 figures 目录应存在: %v", err)
	}
	if _, err := os.Stat(filepath.Join(out, "protocol_docs.json.gz")); err != nil {
		t.Fatalf("bundle 未发布: %v", err)
	}
}

// 只有最内层版权节点被删除，外层行内容器中的正文保留。
func TestRemoveCopyrightBlocksNestedInlineSpan(t *testing.T) {
	body := parseTestBody(t, `<html><body><span id="outer">正文 <span id="inner">版权所有 华为技术有限公司</span> 尾注</span></body></html>`)
	removeCopyrightBlocks(body)
	out := renderTestNode(t, body)
	if strings.Contains(out, `id="inner"`) {
		t.Errorf("最内层版权节点未删除: %s", out)
	}
	for _, want := range []string{"正文", "尾注"} {
		if !strings.Contains(out, want) {
			t.Errorf("外层正文 %q 被误删: %s", want, out)
		}
	}
}

// 仅含行内内容的 body 即使包含版权文本也不得被整块删除。
func TestRemoveCopyrightBlocksInlineOnlyBody(t *testing.T) {
	body := parseTestBody(t, `<html><body>版权所有 华为技术有限公司<span id="trail"> 尾注</span></body></html>`)
	removeCopyrightBlocks(body)
	if body.Parent == nil {
		t.Fatal("仅含行内内容的 body 被整块删除")
	}
	out := renderTestNode(t, body)
	for _, want := range []string{"版权所有", "华为技术有限公司", "尾注"} {
		if !strings.Contains(out, want) {
			t.Errorf("body 内容 %q 被误删: %s", want, out)
		}
	}
}

// sectionTitleTab 嵌套在带 class/id 的包装容器内时仍须拆分为章节，
// 不得把整组 tab 并进 IntroHTML 导致零章节。
func TestSplitTabbedNestedInClassedWrapper(t *testing.T) {
	const wrappedHTML = `<!DOCTYPE html><html><head><title>包装</title></head><body>
<div class="articleBoxWithoutHead"><h1 class="topicTitle-h1">包装</h1>
<div class="wrapper-box" id="wrap"><p>导语文本</p>
<div class="sectionTitleTab"><ul><li>章节一</li><li>章节二</li></ul></div>
<div class="sectionTab"><div class="section"><h4>章节一</h4><p id="wrap1">内容一</p></div></div>
<div class="sectionTab"><div class="section"><h4>章节二</h4><p id="wrap2">内容二</p></div></div>
</div></div></body></html>`
	doc, _, err := convertDoc(docRef{Key: "wrap_test", Title: "包装"}, gb18030Encode(t, wrappedHTML), map[string]string{}, map[string]bool{})
	if err != nil {
		t.Fatalf("convertDoc: %v", err)
	}
	if len(doc.Sections) != 2 {
		t.Fatalf("包装容器内 tab 应拆出 2 个章节: %+v", doc.Sections)
	}
	if doc.Sections[0].Title != "章节一" || doc.Sections[1].Title != "章节二" {
		t.Fatalf("章节标题错误: %+v", doc.Sections)
	}
	if !strings.Contains(doc.Sections[0].HTML, "内容一") || !strings.Contains(doc.Sections[1].HTML, "内容二") {
		t.Fatalf("章节内容丢失: %+v", doc.Sections)
	}
	if strings.Contains(doc.IntroHTML, "sectionTitleTab") || strings.Contains(doc.IntroHTML, "内容一") {
		t.Fatalf("tab 组被错误并入 IntroHTML: %s", doc.IntroHTML)
	}
	if !strings.Contains(doc.IntroHTML, "导语文本") {
		t.Fatalf("包装容器内 intro 丢失: %s", doc.IntroHTML)
	}
}

// sectionTab 直接持有 h4 标题与内容兄弟时必须作为单个章节提取，
// 保留直接文本节点，不能按每个元素子节点拆成多个章节。
func TestSplitTabbedDirectHeadingSectionTab(t *testing.T) {
	const directHTML = `<!DOCTYPE html><html><head><title>直标题</title></head><body>
<div class="articleBoxWithoutHead"><h1 class="topicTitle-h1">直标题</h1>
<div>
<div class="sectionTitleTab"><ul><li>第一节</li><li>第二节</li></ul></div>
<div class="sectionTab"><h4>第一节</h4><p id="d1">直接内容一</p>直接文本一</div>
<div class="sectionTab"><h4>第二节</h4><p id="d2">直接内容二</p>直接文本二</div>
</div></div></body></html>`
	doc, _, err := convertDoc(docRef{Key: "direct_test", Title: "直标题"}, gb18030Encode(t, directHTML), map[string]string{}, map[string]bool{})
	if err != nil {
		t.Fatalf("convertDoc: %v", err)
	}
	if len(doc.Sections) != 2 {
		t.Fatalf("直接标题 sectionTab 应生成 2 个章节，实际 %d: %+v", len(doc.Sections), doc.Sections)
	}
	if doc.Sections[0].Title != "第一节" || doc.Sections[1].Title != "第二节" {
		t.Fatalf("章节标题错误: %+v", doc.Sections)
	}
	for _, want := range []string{"直接内容一", "直接文本一"} {
		if !strings.Contains(doc.Sections[0].HTML, want) {
			t.Errorf("第一节内容丢失 %q: %s", want, doc.Sections[0].HTML)
		}
	}
	if !strings.Contains(doc.Sections[1].HTML, "直接内容二") || !strings.Contains(doc.Sections[1].HTML, "直接文本二") {
		t.Errorf("第二节内容丢失: %s", doc.Sections[1].HTML)
	}
}

// 回滚失败时必须保留备份目录，并在错误中给出备份位置与回滚原因，避免旧产物丢失。
func TestPublishStagedKeepsBackupWhenRollbackFails(t *testing.T) {
	parent := t.TempDir()
	out := filepath.Join(parent, "out")
	mustWrite := func(p, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite(filepath.Join(out, "figures", "old.png"), "OLD-FIG")
	mustWrite(filepath.Join(out, "protocol_docs.json.gz"), "OLD-BUNDLE")
	stage := filepath.Join(parent, "stage")
	mustWrite(filepath.Join(stage, "figures", "new.png"), "NEW-FIG")
	mustWrite(filepath.Join(stage, "protocol_docs.json.gz"), "NEW-BUNDLE")

	// 调用顺序：1/2 备份旧产物，3 发布 figures，4 发布 bundle（注入失败），
	// 5 恢复 bundle，6 恢复 figures（注入失败）→ 回滚失败，必须保留备份目录。
	call := 0
	rename := func(oldpath, newpath string) error {
		call++
		switch call {
		case 4:
			return fmt.Errorf("注入发布失败")
		case 6:
			return fmt.Errorf("注入恢复失败")
		}
		return os.Rename(oldpath, newpath)
	}
	err := publishStagedWithRename(stage, out, rename)
	if err == nil {
		t.Fatal("发布失败必须返回错误")
	}
	if !strings.Contains(err.Error(), "注入发布失败") || !strings.Contains(err.Error(), "注入恢复失败") {
		t.Fatalf("错误未包含发布/回滚失败原因: %v", err)
	}
	matches, globErr := filepath.Glob(filepath.Join(parent, ".packet-docs-backup-*"))
	if globErr != nil {
		t.Fatal(globErr)
	}
	if len(matches) != 1 {
		t.Fatalf("回滚失败时必须保留备份目录，实际: %v", matches)
	}
	if !strings.Contains(err.Error(), matches[0]) {
		t.Fatalf("错误应包含保留的备份目录路径 %q: %v", matches[0], err)
	}
	if data, rerr := os.ReadFile(filepath.Join(matches[0], "figures", "old.png")); rerr != nil || string(data) != "OLD-FIG" {
		t.Fatalf("备份目录未保留旧 figures: %q %v", data, rerr)
	}
}

// 锚点映射跳过空白 id，并原样保留带前后空白的 id/name 作为键，与渲染 HTML 精确一致。
func TestCollectRenderedAnchorsWhitespaceID(t *testing.T) {
	anchors := map[string]string{}
	rendered := `<p id="  spaced-id  ">a</p><a name="  spaced-name  ">b</a><p id="   ">c</p><a name=" "></a><p id="exact">d</p>`
	collectRenderedAnchorsIn(rendered, "sec-1", anchors)
	if got, ok := anchors["  spaced-id  "]; !ok || got != "sec-1" {
		t.Errorf("带空白的 id 应以原样键收录，实际 %q (%v)", got, ok)
	}
	if _, ok := anchors["spaced-id"]; ok {
		t.Error("不应收录 trim 后的 id 键")
	}
	if got, ok := anchors["  spaced-name  "]; !ok || got != "sec-1" {
		t.Errorf("带空白的 name 应以原样键收录，实际 %q (%v)", got, ok)
	}
	if got, ok := anchors["exact"]; !ok || got != "sec-1" {
		t.Errorf("普通 id 收录错误: %q (%v)", got, ok)
	}
	if len(anchors) != 3 {
		t.Errorf("空白 id/name 不应收录，期望 3 个锚点，实际 %d: %v", len(anchors), anchors)
	}
}
