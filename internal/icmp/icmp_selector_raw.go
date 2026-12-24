//go:build !windows || rawicmp

package icmp

import (
	"github.com/NetWeaverGo/core/internal/logger"
)

func init() {
	backend, err := initRawSocketBackend()
	if err != nil {
		logger.Error("ICMP", "-", "Raw Socket 后端初始化失败: %v", err)
		currentBackend = &errorBackend{err: "ICMP Raw Socket 需要管理员/root 权限: " + err.Error()}
		backendType = BackendRawSocket
		return
	}
	currentBackend = backend
	backendType = BackendRawSocket
	logger.Info("ICMP", "-", "ICMP 后端初始化: %s", currentBackend.name())
}
