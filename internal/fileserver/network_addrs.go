package fileserver

import (
	"fmt"
	"net"
	"sort"
	"strconv"
	"strings"
)

// DefaultBindHost 文件服务器默认监听地址（全网卡 0.0.0.0）。
const DefaultBindHost = defaultBindHost

// LocalNetworkAddress 表示本机一个可连接的 IPv4 网络接口地址。
type LocalNetworkAddress struct {
	InterfaceName string `json:"interfaceName"` // 网卡名称（如 "以太网"、"WLAN"、"本机回环"）
	IP            string `json:"ip"`            // IPv4 地址
	IsLoopback    bool   `json:"isLoopback"`    // 是否为本机回环地址
}

type rawInterfaceAddr struct {
	interfaceName string
	flags         net.Flags
	ip            net.IP
}

// ListLocalIPv4Addresses 枚举本机所有已启用的可连接 IPv4 地址（局域网地址在前，本机回环 127.0.0.1 在后）。
func ListLocalIPv4Addresses() []LocalNetworkAddress {
	ifaces, err := net.Interfaces()
	if err != nil {
		return []LocalNetworkAddress{
			{
				InterfaceName: "本机回环",
				IP:            "127.0.0.1",
				IsLoopback:    true,
			},
		}
	}

	var raw []rawInterfaceAddr
	for _, iface := range ifaces {
		addrs, addrErr := iface.Addrs()
		if addrErr != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil {
				continue
			}
			raw = append(raw, rawInterfaceAddr{
				interfaceName: iface.Name,
				flags:         iface.Flags,
				ip:            ip,
			})
		}
	}

	return collectLocalIPv4Addresses(raw)
}

func collectLocalIPv4Addresses(raw []rawInterfaceAddr) []LocalNetworkAddress {
	seen := make(map[string]struct{})
	result := make([]LocalNetworkAddress, 0, len(raw)+1)

	for _, item := range raw {
		if item.flags&net.FlagUp == 0 {
			continue
		}
		if item.ip == nil {
			continue
		}
		ipv4 := item.ip.To4()
		if ipv4 == nil {
			continue
		}
		if ipv4.IsUnspecified() || ipv4.IsMulticast() || ipv4.IsLinkLocalMulticast() || ipv4.IsLinkLocalUnicast() {
			continue
		}

		ipStr := ipv4.String()
		if _, exists := seen[ipStr]; exists {
			continue
		}
		seen[ipStr] = struct{}{}

		isLoopback := ipv4.IsLoopback() || (item.flags&net.FlagLoopback != 0)
		name := strings.TrimSpace(item.interfaceName)
		if isLoopback {
			name = "本机回环"
		} else if name == "" {
			name = "本地网卡"
		}

		result = append(result, LocalNetworkAddress{
			InterfaceName: name,
			IP:            ipStr,
			IsLoopback:    isLoopback,
		})
	}

	if _, hasLoopback := seen["127.0.0.1"]; !hasLoopback {
		result = append(result, LocalNetworkAddress{
			InterfaceName: "本机回环",
			IP:            "127.0.0.1",
			IsLoopback:    true,
		})
	}

	sort.Slice(result, func(i, j int) bool {
		if result[i].IsLoopback != result[j].IsLoopback {
			return !result[i].IsLoopback
		}
		if result[i].InterfaceName != result[j].InterfaceName {
			return result[i].InterfaceName < result[j].InterfaceName
		}
		return result[i].IP < result[j].IP
	})

	return result
}

// resolveProbeAddr 将监听地址转换为本机可拨号探测的目标地址。
// Windows 上直接 Dial 0.0.0.0:<port> 或 [::]:<port> 会报 WSAEADDRNOTAVAIL，
// 因此通配监听地址需转换为回环地址进行端口就绪探测。
func resolveProbeAddr(bindHost string, port int) string {
	portStr := strconv.Itoa(port)
	host := strings.TrimSpace(bindHost)
	switch host {
	case "", "0.0.0.0":
		return net.JoinHostPort("127.0.0.1", portStr)
	case "::", "[::]":
		return net.JoinHostPort("::1", portStr)
	default:
		return net.JoinHostPort(host, portStr)
	}
}

// formatProtocolEndpoint 格式化单个协议的可连接地址。
func formatProtocolEndpoint(protocol Protocol, ip string, port int) string {
	hostPort := net.JoinHostPort(ip, strconv.Itoa(port))
	switch protocol {
	case ProtocolSFTP:
		return "sftp://" + hostPort
	case ProtocolFTP:
		return "ftp://" + hostPort
	case ProtocolTFTP:
		return "tftp://" + hostPort
	case ProtocolHTTP:
		return "http://" + hostPort
	default:
		return hostPort
	}
}

// formatServerStartedMessage 生成包含监听地址与可连接地址列表的启动日志消息。
func formatServerStartedMessage(serverLabel string, protocol Protocol, bindHost string, port int) string {
	listenAddr := net.JoinHostPort(bindHost, strconv.Itoa(port))
	trimmed := strings.TrimSpace(bindHost)
	if trimmed != "" && trimmed != "0.0.0.0" {
		return fmt.Sprintf("%s 服务器已启动，监听 %s", serverLabel, listenAddr)
	}

	localAddrs := ListLocalIPv4Addresses()
	if len(localAddrs) == 0 {
		return fmt.Sprintf("%s 服务器已启动，监听 %s", serverLabel, listenAddr)
	}

	endpoints := make([]string, 0, len(localAddrs))
	for _, item := range localAddrs {
		endpoints = append(endpoints, formatProtocolEndpoint(protocol, item.IP, port))
	}
	return fmt.Sprintf("%s 服务器已启动，监听 %s，可连接地址: %s", serverLabel, listenAddr, strings.Join(endpoints, ", "))
}
