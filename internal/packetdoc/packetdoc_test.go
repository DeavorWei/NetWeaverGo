package packetdoc

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"strings"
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

func TestPacketDocStoreSearch(t *testing.T) {
	s := NewStore(testStoreFS(t))
	if got := s.Search("", 10); len(got) != 0 {
		t.Fatal("空查询应返回空结果")
	}
	// 标题命中优先。
	results := s.Search("以太帧", 10)
	if len(results) == 0 || results[0].Key != "cd_feature_eth_II" {
		t.Fatalf("标题命中排序错误: %+v", results)
	}
	results = s.Search("delay_resp", 10)
	if len(results) != 1 || results[0].Key != "cd_feature_1588v2_format-Delay_Resp" {
		t.Fatalf("正文命中失败: %+v", results)
	}
	if !strings.Contains(results[0].Snippet, "Delay_Resp") {
		t.Fatalf("摘要缺失: %q", results[0].Snippet)
	}
	// limit 截断。
	results = s.Search("报文", 1)
	if len(results) != 1 {
		t.Fatalf("limit 未生效: %d", len(results))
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
	if got := s.Search("x", 1); got == nil || len(got) != 0 {
		t.Fatal("缺少资产时 Search 应返回空结果")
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
	// 单帧超大。
	large := make([]byte, MaxPcapFrameBytes+1)
	data := buildClassicPcap(t, true, false, 1, []frameSpec{{sec: 1, frac: 1, data: []byte{}}})
	// 手工改写 incl_len 为超大值。
	binary.LittleEndian.PutUint32(data[24+8:], uint32(len(large)))
	if _, err := ParsePcap(data, 0); err == nil {
		t.Fatal("超大帧应报错")
	}
	// 无法识别的格式。
	if _, err := ParsePcap([]byte("garbage-that-is-not-pcap"), 0); err == nil {
		t.Fatal("未知格式应报错")
	}
	if _, err := ParsePcap([]byte{0x0a}, 0); err == nil {
		t.Fatal("过短数据应报错")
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
