package fileserver

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const maxSymlinkDepth = 40

// defaultBindHost 文件服务器默认监听回环地址，防止未显式配置时意外暴露在全网卡 0.0.0.0。
const defaultBindHost = "127.0.0.1"

// resolveBindHost 解析最终监听地址：优先使用配置项 BindHost，其次使用实例覆盖项，缺省回落至 127.0.0.1。
func resolveBindHost(configBindHost, serverBindHost string) string {
	if h := strings.TrimSpace(configBindHost); h != "" {
		return h
	}
	if h := strings.TrimSpace(serverBindHost); h != "" {
		return h
	}
	return defaultBindHost
}

// resolveCanonicalRoot 解析根目录的规范绝对路径（包含符号链接与 Windows 目录联接展开）。
func resolveCanonicalRoot(homeDir string) (string, error) {
	if strings.TrimSpace(homeDir) == "" {
		return "", fmt.Errorf("根目录不能为空")
	}
	homeAbs, err := filepath.Abs(homeDir)
	if err != nil {
		return "", fmt.Errorf("无法解析根目录: %w", err)
	}
	resolvedHome, err := evalSymlinksWithDepth(homeAbs, 0)
	if err != nil {
		return "", fmt.Errorf("无法解析根目录符号链接: %w", err)
	}
	return filepath.Clean(resolvedHome), nil
}

// resolveSafePath 将客户端请求的相对/虚拟路径安全解析到 homeDir 内。
// 先规范化根目录与目标最近存在祖先目录的符号链接（含 Windows 目录联接/悬空链接），再用 filepath.Rel 拦截任何越界逃逸。
func resolveSafePath(homeDir, reqPath string) (string, error) {
	resolvedHome, err := resolveCanonicalRoot(homeDir)
	if err != nil {
		return "", err
	}

	if strings.ContainsRune(reqPath, 0) {
		return "", fmt.Errorf("路径包含非法空字节")
	}
	if filepath.VolumeName(reqPath) != "" {
		return "", fmt.Errorf("路径不允许包含卷标")
	}

	normalized := strings.ReplaceAll(reqPath, "\\", "/")
	trimmed := strings.TrimLeft(normalized, "/")
	if filepath.VolumeName(filepath.FromSlash(trimmed)) != "" {
		return "", fmt.Errorf("路径不允许包含卷标")
	}

	if trimmed != "" {
		cleaned := path.Clean(trimmed)
		if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
			return "", fmt.Errorf("路径超出根目录范围")
		}
		if cleaned == "." {
			trimmed = ""
		} else {
			trimmed = cleaned
		}
	}

	candidate := resolvedHome
	if trimmed != "" {
		candidate = filepath.Join(resolvedHome, filepath.FromSlash(trimmed))
	}

	resolvedTarget, err := evalSymlinksWithDepth(candidate, 0)
	if err != nil {
		return "", fmt.Errorf("无法解析目标路径: %w", err)
	}

	rel, err := filepath.Rel(resolvedHome, resolvedTarget)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("路径超出根目录范围")
	}

	return resolvedTarget, nil
}

// isSamePath 判断两个规范路径是否指向同一位置（兼容 Windows 大小写）。
func isSamePath(base, target string) bool {
	rel, err := filepath.Rel(base, target)
	return err == nil && rel == "."
}

// evalSymlinksWithDepth 对目标路径或其最近存在祖先目录执行符号链接解析，
// 同时处理悬空符号链接与 Windows NTFS 目录联接（junction / mount point）。
func evalSymlinksWithDepth(target string, depth int) (string, error) {
	if depth > maxSymlinkDepth {
		return "", fmt.Errorf("符号链接层级过深")
	}

	absTarget, err := filepath.Abs(target)
	if err != nil {
		return "", err
	}
	absTarget = filepath.Clean(absTarget)

	cur := absTarget
	var missing []string
	for {
		resolved, evalErr := filepath.EvalSymlinks(cur)
		if evalErr == nil {
			resolved, reparseErr := expandReparsePoints(resolved, depth)
			if reparseErr != nil {
				return "", reparseErr
			}
			for i := len(missing) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, missing[i])
			}
			return filepath.Clean(resolved), nil
		}
		if !os.IsNotExist(evalErr) {
			return "", evalErr
		}

		// 若当前路径本身是悬空符号链接或重解析点，继续解析其目标，避免后续创建文件时逃逸到根目录外。
		if linkTarget, isLink, rerr := readLinkIfReparse(cur); rerr != nil {
			return "", rerr
		} else if isLink {
			if !filepath.IsAbs(linkTarget) {
				linkTarget = filepath.Join(filepath.Dir(cur), linkTarget)
			}
			resolvedLink, rerr := evalSymlinksWithDepth(linkTarget, depth+1)
			if rerr != nil {
				return "", rerr
			}
			for i := len(missing) - 1; i >= 0; i-- {
				resolvedLink = filepath.Join(resolvedLink, missing[i])
			}
			return filepath.Clean(resolvedLink), nil
		}

		parent := filepath.Dir(cur)
		if parent == cur {
			return "", evalErr
		}
		missing = append(missing, filepath.Base(cur))
		cur = parent
	}
}

// expandReparsePoints 逐级检查路径段中是否包含 Windows 目录联接/挂载点等重解析点，
// 因为 Go 1.23+ 在 Windows 上 filepath.EvalSymlinks 不再展开目录联接，但 os.Readlink 可解析其真实目标。
func expandReparsePoints(p string, depth int) (string, error) {
	if depth > maxSymlinkDepth {
		return "", fmt.Errorf("符号链接层级过深")
	}
	clean := filepath.Clean(p)
	vol := filepath.VolumeName(clean)
	rest := strings.TrimPrefix(clean, vol)
	hasLeadingSep := strings.HasPrefix(rest, string(filepath.Separator))
	rest = strings.TrimPrefix(rest, string(filepath.Separator))

	prefix := vol
	if hasLeadingSep {
		prefix += string(filepath.Separator)
	}
	if rest == "" {
		return clean, nil
	}

	parts := strings.Split(rest, string(filepath.Separator))
	for i, part := range parts {
		if part == "" {
			continue
		}
		prefix = filepath.Join(prefix, part)
		linkTarget, isLink, err := readLinkIfReparse(prefix)
		if err != nil {
			return "", err
		}
		if isLink {
			if !filepath.IsAbs(linkTarget) {
				linkTarget = filepath.Join(filepath.Dir(prefix), linkTarget)
			}
			nextPath := linkTarget
			if i+1 < len(parts) {
				nextPath = filepath.Join(append([]string{linkTarget}, parts[i+1:]...)...)
			}
			return evalSymlinksWithDepth(nextPath, depth+1)
		}
	}
	return clean, nil
}

func readLinkIfReparse(p string) (string, bool, error) {
	linfo, err := os.Lstat(p)
	if err != nil {
		if os.IsNotExist(err) {
			return "", false, nil
		}
		return "", false, nil
	}
	if linfo.Mode()&(os.ModeSymlink|os.ModeIrregular) == 0 {
		return "", false, nil
	}
	linkTarget, err := os.Readlink(p)
	if err != nil {
		return "", false, nil
	}
	return linkTarget, true, nil
}
