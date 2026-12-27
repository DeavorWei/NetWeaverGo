package desktop

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOSBridgeRejectsEmptyAndInvalidPaths(t *testing.T) {
	called := false
	bridge := &OSBridge{
		openLocationFn: func(abs string, isDir bool) error {
			called = true
			return nil
		},
		openDefaultFn: func(abs string) error {
			called = true
			return nil
		},
	}

	invalidPaths := []string{
		"",
		"   ",
		"\t\n",
		"report.txt\x00.exe",
		"report\n.txt",
		"report\r.txt",
	}

	for _, p := range invalidPaths {
		if err := bridge.OpenFileLocation(p); err == nil {
			t.Errorf("OpenFileLocation(%q): expected error, got nil", p)
		}
		if err := bridge.OpenFileWithDefaultApp(p); err == nil {
			t.Errorf("OpenFileWithDefaultApp(%q): expected error, got nil", p)
		}
	}
	if called {
		t.Fatal("platform launcher must not be called for invalid paths")
	}
}

func TestOSBridgeRejectsUNCPaths(t *testing.T) {
	called := false
	bridge := &OSBridge{
		openLocationFn: func(abs string, isDir bool) error {
			called = true
			return nil
		},
		openDefaultFn: func(abs string) error {
			called = true
			return nil
		},
	}

	uncPaths := []string{
		`\\server\share\report.txt`,
		`//server/share/report.txt`,
		`\/server\share\report.txt`,
		`/\server/share/report.txt`,
		`\\?\UNC\server\share\report.txt`,
	}

	for _, p := range uncPaths {
		if err := bridge.OpenFileLocation(p); err == nil {
			t.Errorf("OpenFileLocation(%q): expected UNC rejection error, got nil", p)
		}
		if err := bridge.OpenFileWithDefaultApp(p); err == nil {
			t.Errorf("OpenFileWithDefaultApp(%q): expected UNC rejection error, got nil", p)
		}
		if _, err := buildExplorerSelectCmdLine(p); err == nil {
			t.Errorf("buildExplorerSelectCmdLine(%q): expected UNC rejection error, got nil", p)
		}
	}
	if called {
		t.Fatal("platform launcher must not be called for UNC paths")
	}
}

func TestOSBridgeOpenFileWithDefaultAppRejectsExecutablesAndDirs(t *testing.T) {
	dir := t.TempDir()
	called := false
	bridge := &OSBridge{
		openDefaultFn: func(abs string) error {
			called = true
			return nil
		},
	}

	// Directory must be rejected by OpenFileWithDefaultApp.
	if err := bridge.OpenFileWithDefaultApp(dir); err == nil {
		t.Fatal("OpenFileWithDefaultApp(dir): expected error for directory, got nil")
	}

	forbiddenFiles := []string{
		"payload.exe",
		"PAYLOAD.EXE",
		"run.bat",
		"script.cmd",
		"legacy.com",
		"audit.ps1",
		"Audit.Ps1",
		"macro.vbs",
		"macro.vbe",
		"drop.js",
		"drop.jse",
		"task.wsf",
		"task.wsh",
		"setup.msi",
		"patch.msp",
		"saver.scr",
		"old.pif",
		"shortcut.lnk",
		"keys.reg",
		"app.hta",
		"panel.cpl",
		"lib.dll",
	}

	for _, name := range forbiddenFiles {
		fp := filepath.Join(dir, name)
		if err := os.WriteFile(fp, []byte("test"), 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
		if err := bridge.OpenFileWithDefaultApp(fp); err == nil {
			t.Errorf("OpenFileWithDefaultApp(%q): expected rejection error, got nil", fp)
		}
	}

	if called {
		t.Fatal("platform launcher must not be called for forbidden files or directories")
	}
}

func TestOSBridgeAllowsRegularTextAndReportFiles(t *testing.T) {
	dir := t.TempDir()
	subDir := filepath.Join(dir, "audit reports, 2026")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	allowedFiles := []string{
		"summary.txt",
		"device_detail.log",
		"inspection_report.html",
		"topology_export.csv",
		"result.json",
		"audit_report, final.xlsx",
		"report.pdf",
		"notes.md",
	}

	var openedDefault []string
	var openedLocation []string
	var openedDir bool
	bridge := &OSBridge{
		openDefaultFn: func(abs string) error {
			openedDefault = append(openedDefault, abs)
			return nil
		},
		openLocationFn: func(abs string, isDir bool) error {
			openedLocation = append(openedLocation, abs)
			if isDir {
				openedDir = true
			}
			return nil
		},
	}

	for _, name := range allowedFiles {
		fp := filepath.Join(subDir, name)
		if err := os.WriteFile(fp, []byte("report content"), 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
		if err := bridge.OpenFileWithDefaultApp(fp); err != nil {
			t.Errorf("OpenFileWithDefaultApp(%q): unexpected error: %v", fp, err)
		}
		if err := bridge.OpenFileLocation(fp); err != nil {
			t.Errorf("OpenFileLocation(%q): unexpected error: %v", fp, err)
		}
	}

	if len(openedDefault) != len(allowedFiles) {
		t.Fatalf("expected %d OpenFileWithDefaultApp launches, got %d", len(allowedFiles), len(openedDefault))
	}
	if len(openedLocation) != len(allowedFiles) {
		t.Fatalf("expected %d OpenFileLocation launches, got %d", len(allowedFiles), len(openedLocation))
	}

	// OpenFileLocation should also allow existing directories.
	if err := bridge.OpenFileLocation(subDir); err != nil {
		t.Fatalf("OpenFileLocation(dir): unexpected error: %v", err)
	}
	if !openedDir {
		t.Fatal("expected OpenFileLocation(dir) to pass isDir=true")
	}
}

func TestBuildExplorerSelectCmdLine(t *testing.T) {
	dir := t.TempDir()
	fp := filepath.Join(dir, "folder with spaces, and commas", "report, 01.txt")
	cmdLine, err := buildExplorerSelectCmdLine(fp)
	if err != nil {
		t.Fatalf("buildExplorerSelectCmdLine unexpected error: %v", err)
	}
	expectedPrefix := `explorer.exe /select,"`
	if !strings.HasPrefix(cmdLine, expectedPrefix) || !strings.HasSuffix(cmdLine, `"`) {
		t.Fatalf("unexpected explorer command line format: %s", cmdLine)
	}
	expectedInner := filepath.FromSlash(filepath.Clean(fp))
	if cmdLine != `explorer.exe /select,"`+expectedInner+`"` {
		t.Fatalf("expected %q, got %q", `explorer.exe /select,"`+expectedInner+`"`, cmdLine)
	}

	// Quote injection in path must be rejected.
	if _, err := buildExplorerSelectCmdLine(fp + `" /e`); err == nil {
		t.Fatal("expected error for path containing quote character")
	}
}

func TestOSBridgeOpenURLAllowsHTTPAndHTTPS(t *testing.T) {
	var opened []string
	bridge := &OSBridge{
		openURLFn: func(rawURL string) error {
			opened = append(opened, rawURL)
			return nil
		},
	}
	valid := map[string]string{
		"https://www.huawei.com":       "https://www.huawei.com",
		"http://example.com/a?b=1":     "http://example.com/a?b=1",
		"  https://Example.com/Path  ": "https://Example.com/Path",
		"HTTP://EXAMPLE.COM":           "http://EXAMPLE.COM",
	}
	for raw := range valid {
		if err := bridge.OpenURL(raw); err != nil {
			t.Errorf("OpenURL(%q) unexpected error: %v", raw, err)
			continue
		}
	}
	if len(opened) != len(valid) {
		t.Fatalf("expected %d opens, got %d", len(valid), len(opened))
	}
	seen := map[string]bool{}
	for _, u := range opened {
		seen[u] = true
	}
	for _, want := range valid {
		if !seen[want] {
			t.Errorf("expected normalized URL %q to be opened, opened=%v", want, opened)
		}
	}
}

func TestOSBridgeOpenURLRejectsUnsafeInputs(t *testing.T) {
	called := false
	bridge := &OSBridge{
		openURLFn: func(rawURL string) error {
			called = true
			return nil
		},
	}
	invalid := []string{
		"",
		"   ",
		"javascript:alert(1)",
		"JAVASCRIPT:alert(1)",
		"file:///C:/Windows/System32/config",
		"ftp://example.com/file",
		"data:text/html,<script>alert(1)</script>",
		"vbscript:msgbox",
		"https://",
		"http:",
		"https://example.com\u0000evil",
		"https://example.com\r\nHeader: injected",
		"https://example.com\tevil",
	}
	for _, raw := range invalid {
		if err := bridge.OpenURL(raw); err == nil {
			t.Errorf("OpenURL(%q): expected error, got nil", raw)
		}
	}
	if called {
		t.Fatal("platform opener must not be called for rejected URLs")
	}
}

func TestOSBridgeOpenURLWithoutAppReturnsError(t *testing.T) {
	// openURLFn 未注入且 application.Get() 为 nil（测试环境）时必须报错而不是 panic。
	bridge := &OSBridge{}
	if err := bridge.OpenURL("https://example.com"); err == nil {
		t.Fatal("expected error when desktop application is not initialized")
	}
}
