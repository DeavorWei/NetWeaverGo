package desktop

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// allowedDefaultAppExts is a safe extension allowlist for OpenFileWithDefaultApp.
// Only plain documents, reports, data files, and images may be handed to the OS
// default application. Executables, scripts (.exe/.bat/.ps1/.py/.pyw/.pl/.rb/.php/
// .sh/.js/...), installers, shortcuts, macro-enabled Office documents, containers,
// and unknown/no extensions are all rejected by omission.
var allowedDefaultAppExts = map[string]struct{}{
	// Text, logs, and report data.
	".txt":   {},
	".log":   {},
	".md":    {},
	".csv":   {},
	".tsv":   {},
	".json":  {},
	".jsonl": {},
	// Documents and office files (macro-enabled variants such as .docm/.xlsm are intentionally absent).
	".pdf":  {},
	".html": {},
	".htm":  {},
	".doc":  {},
	".docx": {},
	".xls":  {},
	".xlsx": {},
	".ppt":  {},
	".pptx": {},
	// Images (SVG is intentionally absent because it can carry active content).
	".png":  {},
	".jpg":  {},
	".jpeg": {},
	".gif":  {},
	".webp": {},
	".bmp":  {},
}

// OSBridge exposes native desktop operations without business-service coupling.
type OSBridge struct {
	openLocationFn func(abs string, isDir bool) error
	openDefaultFn  func(abs string) error
	openURLFn      func(rawURL string) error
}

func NewOSBridge() *OSBridge {
	return &OSBridge{
		openLocationFn: openFileLocationPlatform,
		openDefaultFn:  openDefaultPlatform,
	}
}

func isUNCPath(p string) bool {
	if len(p) < 2 {
		return false
	}
	first, second := p[0], p[1]
	return (first == '\\' || first == '/') && (second == '\\' || second == '/')
}

// isAllowedDefaultAppExt reports whether p has an allowlisted extension.
// Trailing dots/spaces are trimmed first because Windows ignores them in filenames.
func isAllowedDefaultAppExt(p string) bool {
	base := strings.TrimRight(filepath.Base(p), ". ")
	ext := strings.ToLower(filepath.Ext(base))
	if ext == "" {
		return false
	}
	_, allowed := allowedDefaultAppExts[ext]
	return allowed
}

// extensionLabel returns a readable extension label for error messages.
func extensionLabel(p string) string {
	base := strings.TrimRight(filepath.Base(p), ". ")
	if ext := strings.ToLower(filepath.Ext(base)); ext != "" {
		return ext
	}
	return "(no extension)"
}

func validateExistingPath(path string) (string, os.FileInfo, error) {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return "", nil, errors.New("path is empty")
	}
	if strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", nil, errors.New("path contains invalid control characters")
	}
	if isUNCPath(trimmed) {
		return "", nil, errors.New("UNC network paths are not allowed")
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", nil, err
	}
	if isUNCPath(abs) {
		return "", nil, errors.New("UNC network paths are not allowed")
	}
	if runtime.GOOS == "windows" {
		if strings.Contains(abs, `"`) {
			return "", nil, errors.New("path contains invalid quote character")
		}
		// Reject NTFS Alternate Data Streams (e.g., C:\dir\file.txt:evil.exe).
		if len(abs) > 2 && strings.Contains(abs[2:], ":") {
			return "", nil, errors.New("alternate data stream paths are not allowed")
		}
	}
	info, err := os.Stat(abs)
	if err != nil {
		return "", nil, err
	}
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		if isUNCPath(resolved) {
			return "", nil, errors.New("UNC network paths are not allowed")
		}
	}
	return abs, info, nil
}

func validateDefaultAppFile(path string) (string, error) {
	abs, info, err := validateExistingPath(path)
	if err != nil {
		return "", err
	}
	if info.IsDir() || !info.Mode().IsRegular() {
		return "", errors.New("target path must be a regular file")
	}
	if !isAllowedDefaultAppExt(abs) {
		return "", fmt.Errorf("opening this file type is not allowed: %s", extensionLabel(abs))
	}
	// 同时校验解析后的真实路径后缀，防止白名单后缀的符号链接指向脚本/可执行文件。
	if resolved, resolveErr := filepath.EvalSymlinks(abs); resolveErr == nil {
		if isUNCPath(resolved) {
			return "", errors.New("UNC network paths are not allowed")
		}
		if !isAllowedDefaultAppExt(resolved) {
			return "", fmt.Errorf("opening this file type is not allowed: %s", extensionLabel(resolved))
		}
	}
	return abs, nil
}

func buildExplorerSelectCmdLine(abs string) (string, error) {
	cleaned := strings.TrimSpace(abs)
	if cleaned == "" || isUNCPath(cleaned) {
		return "", errors.New("invalid path for explorer")
	}
	if strings.ContainsAny(cleaned, "\"\x00\r\n") {
		return "", errors.New("path contains forbidden characters for explorer command line")
	}
	cleaned = filepath.FromSlash(filepath.Clean(cleaned))
	if isUNCPath(cleaned) {
		return "", errors.New("UNC network paths are not allowed")
	}
	return fmt.Sprintf(`explorer.exe /select,"%s"`, cleaned), nil
}

func (b *OSBridge) OpenFileLocation(path string) error {
	abs, info, err := validateExistingPath(path)
	if err != nil {
		logger.Warn("Desktop", "-", "OpenFileLocation 安全校验拒绝: path=%q, err=%v", path, err)
		return err
	}
	fn := b.openLocationFn
	if fn == nil {
		fn = openFileLocationPlatform
	}
	if err := fn(abs, info.IsDir()); err != nil {
		logger.Error("Desktop", "-", "OpenFileLocation 启动失败: path=%q, isDir=%t, err=%v", abs, info.IsDir(), err)
		return err
	}
	logger.Debug("Desktop", "-", "OpenFileLocation 启动成功: path=%q, isDir=%t", abs, info.IsDir())
	return nil
}

func (b *OSBridge) OpenFileWithDefaultApp(path string) error {
	abs, err := validateDefaultAppFile(path)
	if err != nil {
		logger.Warn("Desktop", "-", "OpenFileWithDefaultApp 安全校验拒绝: path=%q, err=%v", path, err)
		return err
	}
	fn := b.openDefaultFn
	if fn == nil {
		fn = openDefaultPlatform
	}
	if err := fn(abs); err != nil {
		logger.Error("Desktop", "-", "OpenFileWithDefaultApp 启动失败: path=%q, err=%v", abs, err)
		return err
	}
	logger.Debug("Desktop", "-", "OpenFileWithDefaultApp 启动成功: path=%q", abs)
	return nil
}

// OpenURL 使用系统默认浏览器打开外部 URL。
// 仅允许 http/https 且带非空 host 的链接，拒绝 javascript:、file://、
// 空链接与含控制字符的输入，防止注入与任意协议唤起。
func (b *OSBridge) OpenURL(rawURL string) error {
	cleaned, err := validateOpenURL(rawURL)
	if err != nil {
		logger.Warn("Desktop", "-", "OpenURL 安全校验拒绝: url=%q, err=%v", rawURL, err)
		return err
	}
	if fn := b.openURLFn; fn != nil {
		if err := fn(cleaned); err != nil {
			logger.Error("Desktop", "-", "OpenURL 调用失败: url=%q, err=%v", cleaned, err)
			return err
		}
		logger.Debug("Desktop", "-", "OpenURL 启动成功: url=%q", cleaned)
		return nil
	}
	app := application.Get()
	if app == nil || app.Browser == nil {
		logger.Error("Desktop", "-", "OpenURL 失败: desktop application is not initialized")
		return errors.New("desktop application is not initialized")
	}
	if err := app.Browser.OpenURL(cleaned); err != nil {
		logger.Error("Desktop", "-", "OpenURL 调用浏览器失败: url=%q, err=%v", cleaned, err)
		return err
	}
	logger.Debug("Desktop", "-", "OpenURL 启动成功: url=%q", cleaned)
	return nil
}

// validateOpenURL 校验并规范化外部 URL；返回规范化后的 http/https URL。
func validateOpenURL(rawURL string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", errors.New("URL 为空")
	}
	if strings.ContainsFunc(trimmed, func(r rune) bool {
		return r < 0x20 || r == 0x7f
	}) {
		return "", errors.New("URL 包含非法控制字符")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("URL 解析失败: %w", err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("不支持的 URL 协议: %q", parsed.Scheme)
	}
	if parsed.Host == "" {
		return "", errors.New("URL 缺少主机名")
	}
	return parsed.String(), nil
}

func startCommand(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	if err := cmd.Start(); err != nil {
		logger.Error("Desktop", "-", "启动外部命令失败: cmd=%s, err=%v", name, err)
		return err
	}
	go func() {
		if err := cmd.Wait(); err != nil {
			logger.Debug("Desktop", "-", "外部命令退出异常: cmd=%s, err=%v", name, err)
		}
	}()
	return nil
}

func (b *OSBridge) SelectFile(title string, filterName string, pattern string) (string, error) {
	app := application.Get()
	if app == nil {
		logger.Error("Desktop", "-", "SelectFile 失败: desktop application is not initialized")
		return "", errors.New("desktop application is not initialized")
	}
	dialog := app.Dialog.OpenFile().SetTitle(title).CanChooseFiles(true).CanChooseDirectories(false)
	if pattern != "" {
		dialog.AddFilter(filterName, pattern)
	}
	selected, err := dialog.PromptForSingleSelection()
	if err != nil {
		logger.Error("Desktop", "-", "SelectFile 对话框失败: title=%q, err=%v", title, err)
		return "", err
	}
	return selected, nil
}

func (b *OSBridge) SelectDirectory(title string) (string, error) {
	app := application.Get()
	if app == nil {
		logger.Error("Desktop", "-", "SelectDirectory 失败: desktop application is not initialized")
		return "", errors.New("desktop application is not initialized")
	}
	selected, err := app.Dialog.OpenFile().SetTitle(title).CanChooseFiles(false).CanChooseDirectories(true).PromptForSingleSelection()
	if err != nil {
		logger.Error("Desktop", "-", "SelectDirectory 对话框失败: title=%q, err=%v", title, err)
		return "", err
	}
	return selected, nil
}

func (b *OSBridge) SaveFile(title string, defaultFilename string) (string, error) {
	app := application.Get()
	if app == nil {
		logger.Error("Desktop", "-", "SaveFile 失败: desktop application is not initialized")
		return "", errors.New("desktop application is not initialized")
	}
	selected, err := app.Dialog.SaveFile().SetMessage(title).SetFilename(defaultFilename).PromptForSingleSelection()
	if err != nil {
		logger.Error("Desktop", "-", "SaveFile 对话框失败: title=%q, err=%v", title, err)
		return "", err
	}
	return selected, nil
}
