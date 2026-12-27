package ui

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/NetWeaverGo/core/internal/packetdoc"
)

// runtimeIsWindows 判断当前是否为 Windows（非 Windows 跳过 ADS 用例）。
func runtimeIsWindows() bool {
	return runtime.GOOS == "windows"
}

// buildServiceStore 构造带占位文档与配图的注入存储。
func buildServiceStore(t *testing.T) *packetdoc.Store {
	t.Helper()
	bundle := packetdoc.DocBundle{
		Index: packetdoc.DocIndex{Version: "1", DocCount: 1, FigureCount: 1,
			Nav: []packetdoc.DocNavNode{{ID: "n1", Title: "Ethernet II以太帧", Key: "cd_feature_eth_II"}}},
		Docs: map[string]*packetdoc.ProtocolDoc{
			"cd_feature_eth_II": {
				Key: "cd_feature_eth_II", Title: "Ethernet II以太帧", Abstract: "最常见的以太帧。",
				IntroHTML: "<p>Ethernet V2帧。</p>",
				Sections: []packetdoc.DocSection{{ID: "sec-1", Title: "帧格式", HTML: "<table><tr><td>目的MAC</td></tr></table>"}},
				AnchorSectionMap: map[string]string{},
			},
		},
	}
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
	return packetdoc.NewStore(fstest.MapFS{
		"assets/protocol_docs.json.gz": &fstest.MapFile{Data: buf.Bytes()},
		"assets/figures/figure/diagram.png": &fstest.MapFile{Data: []byte("\x89PNG")},
	})
}

func TestPacketDecoderServiceDocAPI(t *testing.T) {
	svc := NewPacketDecoderServiceWithStore(buildServiceStore(t))
	idx, err := svc.GetDocIndex()
	if err != nil {
		t.Fatalf("GetDocIndex: %v", err)
	}
	if idx.DocCount != 1 || len(idx.Nav) != 1 {
		t.Fatalf("索引错误: %+v", idx)
	}
	doc, err := svc.GetProtocolDoc("CD_FEATURE_ETH_II")
	if err != nil || doc.Key != "cd_feature_eth_II" {
		t.Fatalf("GetProtocolDoc 大小写不敏感失败: %v", err)
	}
	if _, err := svc.GetProtocolDoc("missing"); err == nil {
		t.Fatal("未知文档应报错")
	}
	results, err := svc.SearchProtocolDocs("以太帧", 10)
	if err != nil {
		t.Fatalf("SearchProtocolDocs: %v", err)
	}
	if len(results) != 1 || results[0].Key != "cd_feature_eth_II" {
		t.Fatalf("检索结果错误: %+v", results)
	}
	empty, err := svc.SearchProtocolDocs("", 10)
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("空查询应返回空数组: %v %v", empty, err)
	}
	uri, err := svc.GetDocFigure("figure/diagram.png")
	if err != nil || !strings.HasPrefix(uri, "data:image/png;base64,") {
		t.Fatalf("GetDocFigure 失败: %v", err)
	}
	if _, err := svc.GetDocFigure("../evil.png"); err == nil {
		t.Fatal("路径穿越应被拒绝")
	}
}

// 写一个最小的合法 pcap 文件用于导入测试。
func writeTestPcap(t *testing.T, dir string, name string, frameCount int) string {
	t.Helper()
	path := filepath.Join(dir, name)
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	head := make([]byte, 24)
	copy(head, []byte{0xd4, 0xc3, 0xb2, 0xa1})
	binary.LittleEndian.PutUint16(head[4:], 2)
	binary.LittleEndian.PutUint16(head[6:], 4)
	binary.LittleEndian.PutUint32(head[20:], 1)
	if _, err := f.Write(head); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < frameCount; i++ {
		rec := make([]byte, 16)
		binary.LittleEndian.PutUint32(rec[0:], uint32(1700000000+i))
		binary.LittleEndian.PutUint32(rec[4:], 1000)
		binary.LittleEndian.PutUint32(rec[8:], 4)
		binary.LittleEndian.PutUint32(rec[12:], 4)
		if _, err := f.Write(rec); err != nil {
			t.Fatal(err)
		}
		if _, err := f.Write([]byte("DATA")); err != nil {
			t.Fatal(err)
		}
	}
	return path
}

func TestPacketDecoderServiceImportPcap(t *testing.T) {
	svc := NewPacketDecoderService()
	pcapPath := writeTestPcap(t, t.TempDir(), "capture.pcap", 3)
	res, err := svc.ImportPcapFile(pcapPath, 0)
	if err != nil {
		t.Fatalf("ImportPcapFile: %v", err)
	}
	if res.LinkType != 1 || res.FrameCount != 3 || res.TotalFrames != 3 || res.Truncated {
		t.Fatalf("导入结果错误: %+v", res)
	}
	if len(res.Frames) != 3 || string(res.Frames[0].Data) != "DATA" {
		t.Fatalf("帧数据错误: %+v", res.Frames)
	}
	// maxFrames 截断。
	res, err = svc.ImportPcapFile(pcapPath, 1)
	if err != nil {
		t.Fatal(err)
	}
	if res.FrameCount != 1 || res.TotalFrames != 3 || !res.Truncated {
		t.Fatalf("maxFrames 未生效: %+v", res)
	}
	// 相对路径也可用。
	wd, _ := os.Getwd()
	defer os.Chdir(wd)
	tt := t.TempDir()
	writeTestPcap(t, tt, "relative.pcap", 1)
	if err := os.Chdir(tt); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ImportPcapFile("relative.pcap", 0); err != nil {
		t.Fatalf("相对路径导入失败: %v", err)
	}
}

func TestPacketDecoderServiceImportPcapRejectsBadPaths(t *testing.T) {
	svc := NewPacketDecoderService()
	dir := t.TempDir()
	pcapPath := writeTestPcap(t, dir, "ok.pcap", 1)
	// 大文件拒绝。
	big := filepath.Join(dir, "big.pcap")
	if err := os.WriteFile(big, make([]byte, packetdoc.MaxPcapFileBytes+1), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ImportPcapFile(big, 0); err == nil {
		t.Fatal("超过 32MB 应拒绝")
	}
	// 目录拒绝。
	if _, err := svc.ImportPcapFile(dir, 0); err == nil {
		t.Fatal("目录应拒绝")
	}
	cases := map[string]string{
		"empty":   "",
		"space":   "   ",
		"control": "ok.pcap\x00.png",
		"newline": "ok\n.pcap",
		"unc1":    "\\\\server\\share\\cap.pcap",
		"unc2":    "//server/share/cap.pcap",
		"missing": filepath.Join(dir, "not_exist.pcap"),
	}
	for name, p := range cases {
		if _, err := svc.ImportPcapFile(p, 0); err == nil {
			t.Errorf("%s 路径应被拒绝: %q", name, p)
		}
	}
	if runtimeIsWindows() {
		if _, err := svc.ImportPcapFile(pcapPath+":ads", 0); err == nil {
			t.Error("ADS 路径应被拒绝")
		}
	}
}