package desktop

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// OSBridge exposes native desktop operations without business-service coupling.
type OSBridge struct{}

func NewOSBridge() *OSBridge { return &OSBridge{} }

func existingPath(path string) (string, os.FileInfo, error) {
	if strings.TrimSpace(path) == "" {
		return "", nil, errors.New("path is empty")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", nil, err
	}
	info, err := os.Stat(abs)
	return abs, info, err
}

func (b *OSBridge) OpenFileLocation(path string) error {
	abs, info, err := existingPath(path)
	if err != nil {
		return err
	}
	if info.IsDir() {
		return openDefault(abs)
	}
	switch runtime.GOOS {
	case "windows":
		return startCommand("explorer.exe", "/select,"+abs)
	case "darwin":
		return startCommand("open", "-R", abs)
	default:
		return openDefault(filepath.Dir(abs))
	}
}

func (b *OSBridge) OpenFileWithDefaultApp(path string) error {
	abs, _, err := existingPath(path)
	if err != nil {
		return err
	}
	return openDefault(abs)
}

func openDefault(path string) error {
	switch runtime.GOOS {
	case "windows":
		return startCommand("rundll32.exe", "url.dll,FileProtocolHandler", path)
	case "darwin":
		return startCommand("open", path)
	case "linux":
		return startCommand("xdg-open", path)
	default:
		return fmt.Errorf("unsupported desktop platform: %s", runtime.GOOS)
	}
}

func startCommand(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

func (b *OSBridge) SelectFile(title string, filterName string, pattern string) (string, error) {
	app := application.Get()
	if app == nil {
		return "", errors.New("desktop application is not initialized")
	}
	dialog := app.Dialog.OpenFile().SetTitle(title).CanChooseFiles(true).CanChooseDirectories(false)
	if pattern != "" {
		dialog.AddFilter(filterName, pattern)
	}
	return dialog.PromptForSingleSelection()
}

func (b *OSBridge) SelectDirectory(title string) (string, error) {
	app := application.Get()
	if app == nil {
		return "", errors.New("desktop application is not initialized")
	}
	return app.Dialog.OpenFile().SetTitle(title).CanChooseFiles(false).CanChooseDirectories(true).PromptForSingleSelection()
}

func (b *OSBridge) SaveFile(title string, defaultFilename string) (string, error) {
	app := application.Get()
	if app == nil {
		return "", errors.New("desktop application is not initialized")
	}
	return app.Dialog.SaveFile().SetMessage(title).SetFilename(defaultFilename).PromptForSingleSelection()
}
