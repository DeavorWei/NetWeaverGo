package ui

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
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
				IntroHTML:        "<p>Ethernet V2帧。</p>",
				Sections:         []packetdoc.DocSection{{ID: "sec-1", Title: "帧格式", HTML: "<table><tr><td>目的MAC</td></tr></table>"}},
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
		"assets/protocol_docs.json.gz":      &fstest.MapFile{Data: buf.Bytes()},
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

// 文档资产加载失败时，SearchProtocolDocs 必须透传错误而不是返回空结果 nil error。
func TestPacketDecoderServiceSearchPropagatesLoadError(t *testing.T) {
	// 缺少资产文件。
	svc := NewPacketDecoderServiceWithStore(packetdoc.NewStore(fstest.MapFS{}))
	results, err := svc.SearchProtocolDocs("以太帧", 10)
	if err == nil {
		t.Fatal("Store 加载失败时 SearchProtocolDocs 应返回错误")
	}
	if len(results) != 0 {
		t.Fatalf("出错时不应返回检索结果: %+v", results)
	}
	// 资产 gzip 损坏。
	broken := packetdoc.NewStore(fstest.MapFS{
		"assets/protocol_docs.json.gz": &fstest.MapFile{Data: []byte("not-gzip")},
	})
	if _, err := NewPacketDecoderServiceWithStore(broken).SearchProtocolDocs("x", 1); err == nil {
		t.Fatal("资产损坏时 SearchProtocolDocs 应返回错误")
	}
	// 空查询仍需返回非 nil 空数组且无错误。
	empty, err := NewPacketDecoderServiceWithStore(buildServiceStore(t)).SearchProtocolDocs("   ", 10)
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("空查询结果错误: %v %v", empty, err)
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

// 符号链接解析：合法链接按目标导入；悬空/目录/UNC 链接一律拒绝。
// 非管理员且未开启开发者模式的 Windows 无法创建符号链接，此时跳过。
func TestPacketDecoderServiceImportPcapSymlinkResolution(t *testing.T) {
	svc := NewPacketDecoderService()
	dir := t.TempDir()
	target := writeTestPcap(t, dir, "target.pcap", 2)

	link := filepath.Join(dir, "link.pcap")
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("当前环境无法创建符号链接（需要管理员权限或开发者模式），跳过符号链接用例: %v", err)
	}
	res, err := svc.ImportPcapFile(link, 0)
	if err != nil {
		t.Fatalf("指向常规文件的符号链接应可导入: %v", err)
	}
	if res.FileName != "target.pcap" || res.FrameCount != 2 {
		t.Fatalf("符号链接解析结果错误: %+v", res)
	}

	// 悬空符号链接：EvalSymlinks 失败必须直接拒绝，不再回退到未解析路径。
	dangling := filepath.Join(dir, "dangling.pcap")
	if err := os.Symlink(filepath.Join(dir, "missing-target.pcap"), dangling); err != nil {
		t.Skipf("创建悬空符号链接失败: %v", err)
	}
	if _, err := svc.ImportPcapFile(dangling, 0); err == nil {
		t.Fatal("悬空符号链接应被拒绝")
	}

	// 指向目录的符号链接：解析后必须是常规文件。
	dirLink := filepath.Join(dir, "dir-link.pcap")
	if err := os.Symlink(dir, dirLink); err != nil {
		t.Skipf("创建目录符号链接失败: %v", err)
	}
	if _, err := svc.ImportPcapFile(dirLink, 0); err == nil {
		t.Fatal("指向目录的符号链接应被拒绝")
	}

	// 指向 UNC 的符号链接：应在 EvalSymlinks/Stat 访问目标之前被本地拒绝（不触发 SMB）。
	uncLink := filepath.Join(dir, "unc-link.pcap")
	if err := os.Symlink(`\\server\share\capture.pcap`, uncLink); err != nil {
		t.Skipf("创建 UNC 符号链接失败: %v", err)
	}
	if _, err := svc.ImportPcapFile(uncLink, 0); err == nil {
		t.Fatal("指向 UNC 的符号链接应被拒绝")
	}
}

// Windows 下路径经过 NTFS 联接点（junction）时 filepath.EvalSymlinks 会失败。
// 旧实现静默忽略该失败并继续使用未解析路径；新实现必须 fail-closed 直接拒绝。
func TestPacketDecoderServiceImportPcapRejectsUnresolvableJunction(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("junction 用例仅在 Windows 运行")
	}
	svc := NewPacketDecoderService()
	root := t.TempDir()
	realDir := filepath.Join(root, "real")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestPcap(t, realDir, "capture.pcap", 1)
	juncDir := filepath.Join(root, "junc")
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", juncDir, realDir).CombinedOutput(); err != nil {
		t.Skipf("无法创建 junction（%v）: %s", err, out)
	}
	juncPcap := filepath.Join(juncDir, "capture.pcap")
	// 先确认文件经 junction 确实可访问（os.Stat 成功），确保拒绝来自 EvalSymlinks 校验而非路径不存在。
	if _, err := os.Stat(juncPcap); err != nil {
		t.Fatalf("junction 路径文件不可访问: %v", err)
	}
	if _, err := svc.ImportPcapFile(juncPcap, 0); err == nil {
		t.Fatal("EvalSymlinks 无法解析的 junction 路径必须拒绝（不得静默回退到未解析路径）")
	}
}

// 文件大小恰好等于 32MiB 上限时允许导入（校验使用 > 而非 >=），并验证有界读取路径。
func TestPacketDecoderServiceImportPcapExactSizeLimit(t *testing.T) {
	svc := NewPacketDecoderService()
	path := filepath.Join(t.TempDir(), "exact-limit.pcap")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	head := make([]byte, 24)
	copy(head, []byte{0xd4, 0xc3, 0xb2, 0xa1})
	binary.LittleEndian.PutUint16(head[4:], 2)
	binary.LittleEndian.PutUint16(head[6:], 4)
	binary.LittleEndian.PutUint32(head[20:], 1)
	if _, err := f.Write(head); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Truncate(int64(packetdoc.MaxPcapFileBytes)); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	res, err := svc.ImportPcapFile(path, 3)
	if err != nil {
		t.Fatalf("恰好等于大小上限的文件应允许导入: %v", err)
	}
	if res.FrameCount != 3 || !res.Truncated || res.TotalFrames <= 3 {
		t.Fatalf("恰好等于上限文件解析结果错误: frame=%d total=%d truncated=%v", res.FrameCount, res.TotalFrames, res.Truncated)
	}
}

// fakeReadlinkFromMap 构造按路径查表的重解析点读取函数，并记录访问过的路径。
func fakeReadlinkFromMap(t *testing.T, links map[string]string) (func(string) (string, error), map[string]bool) {
	t.Helper()
	normalized := make(map[string]string, len(links))
	for p, target := range links {
		normalized[filepath.Clean(p)] = target
	}
	visited := map[string]bool{}
	fn := func(p string) (string, error) {
		clean := filepath.Clean(p)
		visited[clean] = true
		if target, ok := normalized[clean]; ok {
			return target, nil
		}
		return "", os.ErrNotExist
	}
	return fn, visited
}

// 多跳重解析检查：UNC、前向斜杠 UNC 与设备命名空间前缀一律拒绝；
// 本地绝对目标允许放行；检查过程只调用 readlink，不访问 UNC 路径本身。
func TestRejectReparseToUNCDirectTargets(t *testing.T) {
	base := t.TempDir()
	cases := []struct {
		name    string
		target  string
		wantErr bool
	}{
		{"unc-backslash", `\\server\share\capture.pcap`, true},
		{"unc-forward", "//server/share/capture.pcap", true},
		{"device-extended", `\\?\C:\capture\a.pcap`, true},
		{"device-nt", `\??\C:\capture\a.pcap`, true},
		{"device-dos", `\\.\PhysicalDrive0`, true},
		{"mixed-unc-backslash-slash", `\/server\share\cap.pcap`, true},
		{"mixed-unc-slash-backslash", `/\server\share\cap.pcap`, true},
		{"mixed-device-nt", `\??/C:\foo`, true},
		{"mixed-device-dos", "//./pipe/x", true},
		{"drive-relative", "C:foo.pcap", true},
		{"local-absolute", filepath.Join(base, "target.pcap"), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			link := filepath.Join(base, "a", "link.pcap")
			readlink, visited := fakeReadlinkFromMap(t, map[string]string{link: tc.target})
			err := rejectReparseToUNCWith(filepath.Join(link, "child.pcap"), readlink)
			if (err != nil) != tc.wantErr {
				t.Fatalf("rejectReparseToUNCWith(%q) err=%v, wantErr=%v", tc.target, err, tc.wantErr)
			}
			for p := range visited {
				if isUNCPathString(p) {
					t.Errorf("检查过程不应访问 UNC 路径: %q", p)
				}
			}
		})
	}
}

// 相对目标多跳：每一跳都基于当前段父目录规范化，并继续检查目标链的每一段；
// 链尾指向 UNC 时必须拒绝。
func TestRejectReparseToUNCMultiHopRelativeChain(t *testing.T) {
	base := t.TempDir()
	link1 := filepath.Join(base, "root", "a", "link1")
	link2 := filepath.Join(base, "root", "b", "link2")
	link3 := filepath.Join(base, "root", "b", "sub", "link3")
	readlink, visited := fakeReadlinkFromMap(t, map[string]string{
		link1: filepath.Join("..", "b", "link2"),
		link2: filepath.Join("sub", "link3"),
		link3: `\\server\share\final.pcap`,
	})
	err := rejectReparseToUNCWith(filepath.Join(link1, "leaf.pcap"), readlink)
	if err == nil {
		t.Fatal("多跳相对链接最终指向 UNC 时必须拒绝")
	}
	if !visited[filepath.Clean(link1)] || !visited[filepath.Clean(link2)] || !visited[filepath.Clean(link3)] {
		t.Fatalf("应逐跳检查链接链上的每个目标: %v", visited)
	}
	for p := range visited {
		if isUNCPathString(p) {
			t.Errorf("检查过程不应访问 UNC 路径: %q", p)
		}
	}
}

// 相对目标解析到本地文件时放行（无安全告警）。
func TestRejectReparseToUNCAllowsLocalRelativeChain(t *testing.T) {
	base := t.TempDir()
	link1 := filepath.Join(base, "a", "link1")
	link2 := filepath.Join(base, "b", "link2")
	readlink, visited := fakeReadlinkFromMap(t, map[string]string{
		link1: filepath.Join("..", "b", "link2"),
		link2: "real.pcap",
	})
	if err := rejectReparseToUNCWith(filepath.Join(link1, "leaf.pcap"), readlink); err != nil {
		t.Fatalf("本地相对链接不应被拒绝: %v", err)
	}
	if !visited[filepath.Clean(link2)] {
		t.Fatal("应继续检查相对目标链上的后续链接")
	}
}

// 链接环/超长链在达到 maxReparseHops 后报错，不得无限循环。
func TestRejectReparseToUNCRejectsLoopAndExcessHops(t *testing.T) {
	base := t.TempDir()
	loop := filepath.Join(base, "loop")
	readlink, _ := fakeReadlinkFromMap(t, map[string]string{loop: "loop"})
	err := rejectReparseToUNCWith(filepath.Join(loop, "leaf.pcap"), readlink)
	if err == nil || !strings.Contains(err.Error(), "最大深度") {
		t.Fatalf("链接环应在最大深度处报错，实际: %v", err)
	}
	// 恰好 40 跳的正常链应放行，第 41 跳报错。
	start := filepath.Join(base, "hop0")
	links := map[string]string{}
	for i := 0; i < maxReparseHops; i++ {
		links[filepath.Join(base, fmt.Sprintf("hop%d", i))] = filepath.Join(base, fmt.Sprintf("hop%d", i+1))
	}
	readlink, _ = fakeReadlinkFromMap(t, links)
	if err := rejectReparseToUNCWith(start, readlink); err != nil {
		t.Fatalf("%d 跳链应允许: %v", maxReparseHops, err)
	}
	links[filepath.Join(base, fmt.Sprintf("hop%d", maxReparseHops))] = filepath.Join(base, fmt.Sprintf("hop%d", maxReparseHops+1))
	readlink, _ = fakeReadlinkFromMap(t, links)
	if err := rejectReparseToUNCWith(start, readlink); err == nil || !strings.Contains(err.Error(), "最大深度") {
		t.Fatalf("%d 跳链应报错，实际: %v", maxReparseHops+1, err)
	}
}

// 校验与打开之间文件被替换为另一个文件时，os.SameFile 必须拒绝打开。
func TestOpenValidatedPcapFileRejectsReplacedFile(t *testing.T) {
	dir := t.TempDir()
	original := writeTestPcap(t, dir, "original.pcap", 1)
	replacement := writeTestPcap(t, dir, "replacement.pcap", 2)
	info, err := os.Stat(original)
	if err != nil {
		t.Fatal(err)
	}
	f, err := openValidatedPcapFile(replacement, info)
	if err == nil {
		_ = f.Close()
		t.Fatal("校验后文件被替换时必须拒绝")
	}
	if !strings.Contains(err.Error(), "替换") {
		t.Fatalf("替换错误信息不明确: %v", err)
	}
	if _, err := openValidatedPcapFile(original, nil); err == nil {
		t.Fatal("缺少校验 FileInfo 时必须拒绝")
	}
	// 一致时正常返回可读文件句柄。
	f, err = openValidatedPcapFile(original, info)
	if err != nil {
		t.Fatalf("同一文件应允许打开: %v", err)
	}
	_ = f.Close()
}

// validatePcapImportPath 必须返回校验时的 FileInfo 且与解析路径一致。
func TestValidatePcapImportPathReturnsValidatedInfo(t *testing.T) {
	dir := t.TempDir()
	path := writeTestPcap(t, dir, "validated.pcap", 1)
	resolved, info, err := validatePcapImportPath(path)
	if err != nil {
		t.Fatalf("validatePcapImportPath: %v", err)
	}
	if info == nil {
		t.Fatal("必须返回校验时的 FileInfo")
	}
	stat, err := os.Stat(resolved)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(info, stat) {
		t.Fatal("返回的 FileInfo 必须对应解析后的文件")
	}
}

// isWindowsDriveRelative 跨平台识别盘符相对路径（C:foo），绝对路径与相对路径不误判。
func TestIsWindowsDriveRelative(t *testing.T) {
	cases := []struct {
		target string
		want   bool
	}{
		{"C:foo.pcap", true},
		{"c:foo", true},
		{"C:", true},
		{`C:\foo.pcap`, false},
		{"C:/foo.pcap", false},
		{"CC:foo", false},
		{"1:foo", false},
		{`foo:bar`, false},
		{`\\server\share`, false},
	}
	for _, tc := range cases {
		if got := isWindowsDriveRelative(tc.target); got != tc.want {
			t.Errorf("isWindowsDriveRelative(%q) = %v, want %v", tc.target, got, tc.want)
		}
	}
}
