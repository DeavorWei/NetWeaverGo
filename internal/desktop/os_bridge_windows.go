//go:build windows

package desktop

import (
	"os/exec"
	"path/filepath"
	"syscall"

	"github.com/NetWeaverGo/core/internal/logger"
)

func openFileLocationPlatform(abs string, isDir bool) error {
	if isDir {
		return openDefaultPlatform(abs)
	}
	cmdLine, err := buildExplorerSelectCmdLine(abs)
	if err != nil {
		return err
	}
	cmd := exec.Command("explorer.exe")
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CmdLine: cmdLine,
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() {
		if err := cmd.Wait(); err != nil && logger.IsVerboseEnabled() {
			logger.Verbose("Desktop", "-", "explorer.exe 退出状态: path=%q, err=%v", abs, err)
		}
	}()
	return nil
}

func openDefaultPlatform(abs string) error {
	cleaned := filepath.FromSlash(filepath.Clean(abs))
	return startCommand("rundll32.exe", "url.dll,FileProtocolHandler", cleaned)
}
