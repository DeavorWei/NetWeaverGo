package fileserver

import (
	"bytes"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/eventport"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/pkg/sftp"
	"github.com/spf13/afero"
)

func getFreeTCPPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("failed to allocate ephemeral tcp port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func TestWebDirectoryListingXSSEscape(t *testing.T) {
	mgr := NewServerManager()
	ws := NewWebServer(mgr)

	maliciousURLPath := `/dir"><script>alert(1)</script>'</script>/sub/`
	files := []fileInfoItem{
		{
			Name:    `bad'"><img src=x onerror=alert(1)>.txt`,
			Size:    42,
			IsDir:   false,
			ModTime: time.Now(),
		},
		{
			Name:    `dir</script><script>alert(2)</script>`,
			IsDir:   true,
			ModTime: time.Now(),
		},
	}

	cfg := &models.FileServerConfig{
		AllowGet: true,
		AllowPut: true,
		AllowDel: true,
	}

	rec := httptest.NewRecorder()
	ws.renderDirectoryListing(rec, maliciousURLPath, files, cfg)
	body := rec.Body.String()

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}

	// 1. 彻底移除内联 onclick="deleteItem(...)" 拼接
	if strings.Contains(body, `onclick="deleteItem(`) {
		t.Fatalf("rendered HTML still contains inline onclick deleteItem handler")
	}

	// 2. 删除按钮应使用 data-path 与 data-isdir 属性及事件委托
	if !strings.Contains(body, `data-path="`) || !strings.Contains(body, `data-isdir="true"`) || !strings.Contains(body, `data-isdir="false"`) {
		t.Fatalf("rendered HTML missing data-path / data-isdir attributes on delete buttons")
	}
	if !strings.Contains(body, `e.target.closest('.btn-delete[data-path]')`) {
		t.Fatalf("rendered HTML missing delegated click listener for delete buttons")
	}

	// 3. parentPath、文件名、标题中不得出现未转义的恶意标签
	if strings.Contains(body, `<script>alert(1)</script>`) {
		t.Fatalf("rendered HTML contains unescaped <script>alert(1)</script> injection")
	}
	if strings.Contains(body, `<img src=x onerror=alert(1)>`) {
		t.Fatalf("rendered HTML contains unescaped <img> XSS payload")
	}
	if strings.Contains(body, `<script>alert(2)</script>`) {
		t.Fatalf("rendered HTML contains unescaped dir name <script> injection")
	}

	// 4. currentPath 必须通过 json.Marshal 注入（对 < 和 > 转义为 \u003c / \u003e）
	if !strings.Contains(body, `const currentPath = "/dir\"\u003e\u003cscript\u003ealert(1)\u003c/script\u003e'\u003c/script\u003e/sub/";`) {
		t.Fatalf("currentPath is not safely JSON-encoded in script block")
	}
}

func TestWebDeleteRootForbidden(t *testing.T) {
	homeDir := t.TempDir()
	sentinel := filepath.Join(homeDir, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("keep"), 0644); err != nil {
		t.Fatal(err)
	}
	victim := filepath.Join(homeDir, "victim.txt")
	if err := os.WriteFile(victim, []byte("delete me"), 0644); err != nil {
		t.Fatal(err)
	}

	mgr := NewServerManager()
	ws := NewWebServer(mgr)
	ws.config = &models.FileServerConfig{
		HomeDir:  homeDir,
		AllowGet: true,
		AllowPut: true,
		AllowDel: true,
	}
	ws.running = true

	for _, target := range []string{"/", "//", "/."} {
		req := httptest.NewRequest(http.MethodDelete, target, nil)
		rec := httptest.NewRecorder()
		ws.handleRequest(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("DELETE %q status = %d, want 403", target, rec.Code)
		}
	}

	if _, err := os.Stat(sentinel); err != nil {
		t.Fatalf("root sentinel file should still exist after DELETE /: %v", err)
	}

	// 普通子文件仍可正常删除
	req := httptest.NewRequest(http.MethodDelete, "/victim.txt", nil)
	rec := httptest.NewRecorder()
	ws.handleRequest(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE /victim.txt status = %d, want 200", rec.Code)
	}
	if _, err := os.Stat(victim); !os.IsNotExist(err) {
		t.Fatalf("victim.txt should be deleted, stat err = %v", err)
	}
}

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) {
	return 0, errors.New("simulated network reset")
}

func TestWebUploadAtomicAndGetClientIP(t *testing.T) {
	homeDir := t.TempDir()
	mgr := NewServerManager()
	ws := NewWebServer(mgr)
	ws.config = &models.FileServerConfig{
		HomeDir:  homeDir,
		AllowGet: true,
		AllowPut: true,
	}
	ws.running = true

	// 验证 getClientIP 忽略伪造的 X-Forwarded-For / X-Real-Ip
	reqIP := httptest.NewRequest(http.MethodGet, "/", nil)
	reqIP.RemoteAddr = "198.51.100.25:43210"
	reqIP.Header.Set("X-Forwarded-For", "1.2.3.4")
	reqIP.Header.Set("X-Real-Ip", "5.6.7.8")
	if got := ws.getClientIP(reqIP); got != "198.51.100.25" {
		t.Fatalf("getClientIP = %q, want 198.51.100.25", got)
	}

	// 正常上传
	uploadReq := httptest.NewRequest(http.MethodPut, "/ok.txt", strings.NewReader("hello world"))
	uploadRec := httptest.NewRecorder()
	ws.handleRequest(uploadRec, uploadReq)
	if uploadRec.Code != http.StatusCreated {
		t.Fatalf("PUT /ok.txt status = %d, want 201", uploadRec.Code)
	}
	data, err := os.ReadFile(filepath.Join(homeDir, "ok.txt"))
	if err != nil || string(data) != "hello world" {
		t.Fatalf("uploaded content = %q, err = %v", string(data), err)
	}

	// 中途失败上传必须清理临时文件且不落盘目标文件
	failReq := httptest.NewRequest(http.MethodPut, "/broken.txt", failingReader{})
	failRec := httptest.NewRecorder()
	ws.handleRequest(failRec, failReq)
	if failRec.Code != http.StatusInternalServerError {
		t.Fatalf("failed PUT status = %d, want 500", failRec.Code)
	}
	if _, err := os.Stat(filepath.Join(homeDir, "broken.txt")); !os.IsNotExist(err) {
		t.Fatalf("broken.txt should not exist after failed upload")
	}
	entries, err := os.ReadDir(homeDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".upload-") {
			t.Fatalf("leftover temp upload file found: %s", e.Name())
		}
	}
}

func TestResolveSafePathSymlinkEscape(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	outsideDir := filepath.Join(base, "outside")
	if err := os.MkdirAll(filepath.Join(homeDir, "sub"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0755); err != nil {
		t.Fatal(err)
	}
	secretFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(secretFile, []byte("top-secret"), 0644); err != nil {
		t.Fatal(err)
	}
	insideFile := filepath.Join(homeDir, "sub", "ok.txt")
	if err := os.WriteFile(insideFile, []byte("ok"), 0644); err != nil {
		t.Fatal(err)
	}

	// 常规 .. 逃逸拦截
	for _, p := range []string{"../outside/secret.txt", "/../outside/secret.txt", `..\outside\secret.txt`, "sub/../../outside/secret.txt"} {
		if _, err := resolveSafePath(homeDir, p); err == nil {
			t.Fatalf("resolveSafePath(%q) unexpectedly succeeded", p)
		}
	}

	// 正常不存在的嵌套路径应允许（用于上传/新建目录）
	if _, err := resolveSafePath(homeDir, "/newdir/nested/file.txt"); err != nil {
		t.Fatalf("resolveSafePath valid nested new path failed: %v", err)
	}

	// 创建指向外部目录的符号链接（Windows 非管理员环境降级使用无需特权的目录联接 mklink /J，同样受 filepath.EvalSymlinks 解析）
	escapeDirLink := filepath.Join(homeDir, "escape_dir")
	hasFullSymlink := true
	if err := os.Symlink(outsideDir, escapeDirLink); err != nil {
		hasFullSymlink = false
		if runtime.GOOS == "windows" {
			if out, jerr := exec.Command("cmd", "/c", "mklink", "/J", escapeDirLink, outsideDir).CombinedOutput(); jerr != nil {
				t.Skipf("neither symlink nor directory junction available: symlink=%v, junction=%v (%s)", err, jerr, string(out))
			}
		} else {
			t.Skipf("symlink creation not permitted in current environment: %v", err)
		}
	}

	escapePaths := []string{
		"/escape_dir",
		"/escape_dir/secret.txt",
		"/escape_dir/newsubdir/payload.txt",
	}

	if hasFullSymlink {
		escapeFileLink := filepath.Join(homeDir, "escape_file")
		if err := os.Symlink(secretFile, escapeFileLink); err != nil {
			t.Fatalf("create file symlink failed: %v", err)
		}
		danglingEscapeLink := filepath.Join(homeDir, "dangling_escape")
		if err := os.Symlink(filepath.Join(outsideDir, "future.txt"), danglingEscapeLink); err != nil {
			t.Fatalf("create dangling symlink failed: %v", err)
		}
		escapePaths = append(escapePaths, "/escape_file", "/dangling_escape")

		insideLink := filepath.Join(homeDir, "inside_link")
		if err := os.Symlink(insideFile, insideLink); err != nil {
			t.Fatalf("create inside symlink failed: %v", err)
		}
		if _, err := resolveSafePath(homeDir, "/inside_link"); err != nil {
			t.Fatalf("valid in-root symlink rejected: %v", err)
		}
	} else if runtime.GOOS == "windows" {
		insideDirLink := filepath.Join(homeDir, "inside_sub_link")
		if out, jerr := exec.Command("cmd", "/c", "mklink", "/J", insideDirLink, filepath.Join(homeDir, "sub")).CombinedOutput(); jerr != nil {
			t.Fatalf("create in-root junction failed: %v (%s)", jerr, string(out))
		}
		if _, err := resolveSafePath(homeDir, "/inside_sub_link/ok.txt"); err != nil {
			t.Fatalf("valid in-root directory junction rejected: %v", err)
		}
	}

	mgr := NewServerManager()
	ws := NewWebServer(mgr)
	ts := NewTFTPServer(mgr)
	sh := &sftpHandler{homeDir: homeDir, clientIP: "127.0.0.1", manager: mgr, config: &models.FileServerConfig{AllowGet: true, AllowPut: true}}

	for _, p := range escapePaths {
		if got, err := ws.safePath(homeDir, p); err == nil {
			t.Fatalf("HTTP safePath(%q) allowed escape to %q", p, got)
		}
		if got, err := ts.safePath(homeDir, p); err == nil {
			t.Fatalf("TFTP safePath(%q) allowed escape to %q", p, got)
		}
		if got, err := sh.safePath(p); err == nil {
			t.Fatalf("SFTP safePath(%q) allowed escape to %q", p, got)
		}
	}
}

type mockReaderFrom struct {
	buf bytes.Buffer
}

func (m *mockReaderFrom) ReadFrom(r io.Reader) (int64, error) {
	return io.Copy(&m.buf, r)
}

type mockWriterTo struct {
	data []byte
}

func (m *mockWriterTo) WriteTo(w io.Writer) (int64, error) {
	n, err := w.Write(m.data)
	return int64(n), err
}

func TestTFTPPermissionsAndDirReadSafety(t *testing.T) {
	homeDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(homeDir, "sample.txt"), []byte("tftp-data"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(homeDir, "subdir"), 0755); err != nil {
		t.Fatal(err)
	}

	mgr := NewServerManager()
	ts := NewTFTPServer(mgr)
	ts.running = true
	ts.config = &models.FileServerConfig{
		HomeDir:  homeDir,
		AllowGet: false,
		AllowPut: false,
	}

	// AllowGet=false 时拒绝读取
	rf := &mockReaderFrom{}
	if err := ts.handleRead("sample.txt", rf); err == nil {
		t.Fatalf("handleRead succeeded when AllowGet=false")
	}

	// AllowPut=false 时拒绝写入
	wt := &mockWriterTo{data: []byte("upload-data")}
	if err := ts.handleWrite("uploaded.txt", wt); err == nil {
		t.Fatalf("handleWrite succeeded when AllowPut=false")
	}
	if _, err := os.Stat(filepath.Join(homeDir, "uploaded.txt")); !os.IsNotExist(err) {
		t.Fatalf("uploaded.txt should not be created when AllowPut=false")
	}

	// AllowGet=true 时允许读文件，且读目录返回错误不 panic
	ts.config.AllowGet = true
	rf = &mockReaderFrom{}
	if err := ts.handleRead("sample.txt", rf); err != nil {
		t.Fatalf("handleRead failed when AllowGet=true: %v", err)
	}
	if rf.buf.String() != "tftp-data" {
		t.Fatalf("handleRead content = %q, want tftp-data", rf.buf.String())
	}
	if err := ts.handleRead("subdir", &mockReaderFrom{}); err == nil {
		t.Fatalf("handleRead on directory should return error")
	}

	// AllowPut=true 时允许写入
	ts.config.AllowPut = true
	if err := ts.handleWrite("uploaded.txt", wt); err != nil {
		t.Fatalf("handleWrite failed when AllowPut=true: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(homeDir, "uploaded.txt"))
	if err != nil || string(got) != "upload-data" {
		t.Fatalf("uploaded content = %q, err = %v", string(got), err)
	}
}

func TestFTPPermissionsAndSFTPPflags(t *testing.T) {
	homeDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(homeDir, "test.txt"), []byte("1234567890"), 0644); err != nil {
		t.Fatal(err)
	}

	mgr := NewServerManager()
	driver := &ftpDriver{
		config: &models.FileServerConfig{
			HomeDir:  homeDir,
			Username: "admin",
			Password: "secret",
			AllowGet: false,
			AllowPut: false,
		},
		manager: mgr,
		fs:      afero.NewBasePathFs(afero.NewOsFs(), homeDir),
	}
	client := &ftpClientDriver{driver: driver, clientIP: "127.0.0.1"}

	if err := client.Mkdir("/d1", 0755); err == nil {
		t.Fatalf("FTP Mkdir should fail when AllowPut=false")
	}
	if err := client.MkdirAll("/d2/d3", 0755); err == nil {
		t.Fatalf("FTP MkdirAll should fail when AllowPut=false")
	}
	if err := client.Chmod("/test.txt", 0600); err == nil {
		t.Fatalf("FTP Chmod should fail when AllowPut=false")
	}
	if err := client.Chown("/test.txt", 0, 0); err == nil {
		t.Fatalf("FTP Chown should fail when AllowPut=false")
	}
	if err := client.Chtimes("/test.txt", time.Now(), time.Now()); err == nil {
		t.Fatalf("FTP Chtimes should fail when AllowPut=false")
	}
	if f, err := client.OpenFile("/test.txt", os.O_RDONLY, 0); err == nil {
		_ = f.Close()
		t.Fatalf("FTP OpenFile(O_RDONLY) should fail when AllowGet=false")
	}

	// SFTP 权限校验与 O_TRUNC 支持
	sftpReadDenied := &sftpHandler{
		homeDir:  homeDir,
		clientIP: "127.0.0.1",
		manager:  mgr,
		config:   &models.FileServerConfig{HomeDir: homeDir, AllowGet: false, AllowPut: false},
	}
	if _, err := sftpReadDenied.Filelist(&sftp.Request{Filepath: "/"}); err != sftp.ErrSSHFxPermissionDenied {
		t.Fatalf("SFTP Filelist err = %v, want ErrSSHFxPermissionDenied", err)
	}
	if _, err := sftpReadDenied.Stat(&sftp.Request{Filepath: "/test.txt"}); err != sftp.ErrSSHFxPermissionDenied {
		t.Fatalf("SFTP Stat err = %v, want ErrSSHFxPermissionDenied", err)
	}
	if _, err := sftpReadDenied.Readlink(&sftp.Request{Filepath: "/test.txt"}); err != sftp.ErrSSHFxPermissionDenied {
		t.Fatalf("SFTP Readlink err = %v, want ErrSSHFxPermissionDenied", err)
	}
	if err := sftpReadDenied.Filecmd(&sftp.Request{Method: "Symlink", Filepath: "/link", Target: "/test.txt"}); err != sftp.ErrSSHFxPermissionDenied {
		t.Fatalf("SFTP Symlink err = %v, want ErrSSHFxPermissionDenied", err)
	}

	// 验证 SFTP Filewrite 遵循 O_TRUNC
	sftpWriter := &sftpHandler{
		homeDir:  homeDir,
		clientIP: "127.0.0.1",
		manager:  mgr,
		config:   &models.FileServerConfig{HomeDir: homeDir, AllowGet: true, AllowPut: true},
	}
	// SSH_FXF_WRITE(0x2) | SSH_FXF_CREAT(0x8) | SSH_FXF_TRUNC(0x10) = 0x1a
	writeReq := &sftp.Request{Method: "Put", Filepath: "/test.txt", Flags: 0x00000002 | 0x00000008 | 0x00000010}
	w, err := sftpWriter.Filewrite(writeReq)
	if err != nil {
		t.Fatalf("SFTP Filewrite failed: %v", err)
	}
	if _, err := w.WriteAt([]byte("abc"), 0); err != nil {
		t.Fatalf("SFTP WriteAt failed: %v", err)
	}
	if closer, ok := w.(io.Closer); ok {
		_ = closer.Close()
	}
	got, err := os.ReadFile(filepath.Join(homeDir, "test.txt"))
	if err != nil || string(got) != "abc" {
		t.Fatalf("SFTP O_TRUNC file content = %q, want abc (err=%v)", string(got), err)
	}

	// 验证 .sftp_host_key 存放于应用 SSH 目录，而非 homeDir
	keyDir := resolveSFTPHostKeyDir()
	if isSamePath(homeDir, keyDir) {
		t.Fatalf("SFTP host key dir should not equal homeDir: %s", keyDir)
	}
}

func TestWebServerAndFTPServerStartStopNoDeadlock(t *testing.T) {
	homeDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(homeDir, "hello.txt"), []byte("hi"), 0644); err != nil {
		t.Fatal(err)
	}

	mgr := NewServerManager()

	// 1. WebServer 启停与超时配置、活跃请求并发 Stop 无死锁
	webPort := getFreeTCPPort(t)
	ws := NewWebServer(mgr)
	ws.bindHost = "127.0.0.1"
	if err := ws.Start(&models.FileServerConfig{
		Port:     webPort,
		HomeDir:  homeDir,
		AllowGet: true,
	}); err != nil {
		t.Fatalf("WebServer.Start failed: %v", err)
	}

	if ws.httpServer.ReadHeaderTimeout != 10*time.Second {
		t.Fatalf("ReadHeaderTimeout = %v, want 10s", ws.httpServer.ReadHeaderTimeout)
	}
	if ws.httpServer.IdleTimeout != 60*time.Second {
		t.Fatalf("IdleTimeout = %v, want 60s", ws.httpServer.IdleTimeout)
	}

	resp, err := http.Get("http://127.0.0.1:" + itoa(webPort) + "/hello.txt")
	if err != nil {
		t.Fatalf("HTTP GET failed: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	stopDone := make(chan error, 1)
	go func() {
		stopDone <- ws.Stop()
	}()
	select {
	case err := <-stopDone:
		if err != nil {
			t.Fatalf("WebServer.Stop failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("WebServer.Stop deadlocked")
	}

	// 2. FTPServer 启停与 DisconnectAll 无死锁
	ftpPort := getFreeTCPPort(t)
	fs := NewFTPServer(mgr)
	fs.bindHost = "127.0.0.1"
	if err := fs.Start(&models.FileServerConfig{
		Port:     ftpPort,
		HomeDir:  homeDir,
		Username: "admin",
		Password: "secret",
		AllowGet: true,
		AllowPut: true,
	}); err != nil {
		t.Fatalf("FTPServer.Start failed: %v", err)
	}

	discDone := make(chan error, 1)
	go func() {
		discDone <- fs.DisconnectAll()
	}()
	select {
	case err := <-discDone:
		if err != nil {
			t.Fatalf("FTPServer.DisconnectAll failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("FTPServer.DisconnectAll deadlocked")
	}

	if !fs.IsRunning() {
		t.Fatalf("FTPServer should remain running after DisconnectAll")
	}

	ftpStopDone := make(chan error, 1)
	go func() {
		ftpStopDone <- fs.Stop()
	}()
	select {
	case err := <-ftpStopDone:
		if err != nil {
			t.Fatalf("FTPServer.Stop failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("FTPServer.Stop deadlocked")
	}

	// 3. SFTPServer 存在活跃连接时 Stop 无死锁
	sftpPort := getFreeTCPPort(t)
	ss := NewSFTPServer(mgr)
	ss.bindHost = "127.0.0.1"
	if err := ss.Start(&models.FileServerConfig{
		Port:     sftpPort,
		HomeDir:  homeDir,
		Username: "admin",
		Password: "secret",
		AllowGet: true,
	}); err != nil {
		t.Fatalf("SFTPServer.Start failed: %v", err)
	}
	rawConn, dialErr := net.DialTimeout("tcp", "127.0.0.1:"+itoa(sftpPort), time.Second)
	if dialErr == nil {
		defer rawConn.Close()
		time.Sleep(50 * time.Millisecond)
	}
	sftpStopDone := make(chan error, 1)
	go func() {
		sftpStopDone <- ss.Stop()
	}()
	select {
	case err := <-sftpStopDone:
		if err != nil {
			t.Fatalf("SFTPServer.Stop failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("SFTPServer.Stop deadlocked")
	}
}

func TestSafeGoReportsActualProtocolOnPanic(t *testing.T) {
	mgr := NewServerManager()
	var mu sync.Mutex
	var got []LogEvent
	done := make(chan struct{}, 1)
	mgr.SetLogPublisher(eventport.FuncPublisher(func(_ string, payload any) {
		if ev, ok := payload.(LogEvent); ok {
			mu.Lock()
			got = append(got, ev)
			mu.Unlock()
			select {
			case done <- struct{}{}:
			default:
			}
		}
	}))

	safeGo(ProtocolTFTP, "TFTP-PanicTest", func() {
		panic("boom")
	})

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for panic log event")
	}

	mu.Lock()
	defer mu.Unlock()
	if len(got) == 0 || got[0].Protocol != ProtocolTFTP {
		t.Fatalf("panic event protocol = %+v, want %q", got, ProtocolTFTP)
	}
}

func TestFTPSecurityPathAndRootProtection(t *testing.T) {
	homeDir := t.TempDir()
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("top-secret"), 0644); err != nil {
		t.Fatal(err)
	}
	insideFile := filepath.Join(homeDir, "safe.txt")
	if err := os.WriteFile(insideFile, []byte("safe"), 0644); err != nil {
		t.Fatal(err)
	}

	mgr := NewServerManager()
	drv := &ftpDriver{
		config: &models.FileServerConfig{
			HomeDir:     homeDir,
			Username:    "u",
			Password:    "p",
			AllowGet:    true,
			AllowPut:    true,
			AllowDel:    true,
			AllowRename: true,
		},
		manager: mgr,
		fs:      afero.NewOsFs(),
	}
	client := &ftpClientDriver{driver: drv, clientIP: "127.0.0.1"}

	// 1. 禁止删除或重命名根目录
	for _, rootPath := range []string{"/", ".", "", "//"} {
		if err := client.RemoveAll(rootPath); err == nil {
			t.Fatalf("RemoveAll(%q) should reject root directory", rootPath)
		}
		if err := client.Remove(rootPath); err == nil {
			t.Fatalf("Remove(%q) should reject root directory", rootPath)
		}
		if err := client.Rename(rootPath, "/renamed"); err == nil {
			t.Fatalf("Rename(%q, /renamed) should reject root directory", rootPath)
		}
	}
	if _, err := os.Stat(insideFile); err != nil {
		t.Fatalf("inside sentinel file was deleted: %v", err)
	}

	// 2. 目录遍历拦截
	if _, err := client.Open("/../secret.txt"); err == nil {
		t.Fatalf("Open traversal path should fail")
	}

	// 3. 符号链接/目录联接逃逸拦截
	linkPath := filepath.Join(homeDir, "escape_link")
	var linkErr error
	if runtime.GOOS == "windows" {
		linkErr = exec.Command("cmd", "/C", "mklink", "/J", linkPath, outsideDir).Run()
	} else {
		linkErr = os.Symlink(outsideDir, linkPath)
	}
	if linkErr == nil {
		if _, err := client.Open("/escape_link/secret.txt"); err == nil {
			t.Fatalf("Open via symlink/junction outside homeDir should fail")
		}
		if err := client.Remove("/escape_link/secret.txt"); err == nil {
			t.Fatalf("Remove via symlink/junction outside homeDir should fail")
		}
		if err := client.RemoveAll("/escape_link"); err == nil {
			t.Fatalf("RemoveAll via symlink/junction outside homeDir should fail")
		}
	}

	// 4. 默认 bindHost 绝不回落为空串（全网卡 0.0.0.0）
	if got := resolveBindHost("", ""); got != "127.0.0.1" {
		t.Fatalf("resolveBindHost(\"\", \"\") = %q, want 127.0.0.1", got)
	}
	if got := resolveBindHost("0.0.0.0", "127.0.0.1"); got != "0.0.0.0" {
		t.Fatalf("resolveBindHost explicit config = %q, want 0.0.0.0", got)
	}

	// 5. FTP / SFTP 空凭据必须被 validateConfig 拒绝
	fs := NewFTPServer(mgr)
	if err := fs.Start(&models.FileServerConfig{Port: getFreeTCPPort(t), HomeDir: homeDir}); err == nil {
		_ = fs.Stop()
		t.Fatalf("FTPServer.Start with empty credentials should fail")
	}
	ss := NewSFTPServer(mgr)
	if err := ss.Start(&models.FileServerConfig{Port: getFreeTCPPort(t), HomeDir: homeDir}); err == nil {
		_ = ss.Stop()
		t.Fatalf("SFTPServer.Start with empty credentials should fail")
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var digits [20]byte
	i := len(digits)
	for n > 0 {
		i--
		digits[i] = byte('0' + n%10)
		n /= 10
	}
	return string(digits[i:])
}
