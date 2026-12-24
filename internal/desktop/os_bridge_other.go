//go:build !windows

package desktop

import (
	"fmt"
	"path/filepath"
	"runtime"
)

func openFileLocationPlatform(abs string, isDir bool) error {
	if isDir {
		return openDefaultPlatform(abs)
	}
	switch runtime.GOOS {
	case "darwin":
		return startCommand("open", "-R", abs)
	default:
		return openDefaultPlatform(filepath.Dir(abs))
	}
}

func openDefaultPlatform(abs string) error {
	switch runtime.GOOS {
	case "darwin":
		return startCommand("open", abs)
	case "linux":
		return startCommand("xdg-open", abs)
	default:
		return fmt.Errorf("unsupported desktop platform: %s", runtime.GOOS)
	}
}
