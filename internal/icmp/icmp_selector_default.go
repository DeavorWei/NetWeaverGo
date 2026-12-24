//go:build windows && !rawicmp

package icmp

import (
	"github.com/NetWeaverGo/core/internal/logger"
)

func init() {
	// Windows 默认采用免管理员提权的 iphlpapi.dll (IcmpSendEcho) 后端，
	// 避免启动阶段触发 UAC 弹窗或调用 os.Exit(0) 强制重启进程。
	// 如确需原始套接字后端，请使用 -tags rawicmp 构建。
	currentBackend = initWindowsBackend()
	backendType = BackendWindowsAPI
	logger.Info("ICMP", "-", "ICMP 后端初始化: %s", currentBackend.name())
}
