package main

import (
	"compress/gzip"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/NetWeaverGo/core/internal/packetdoc"
)

// timeNowUTC 构建时间戳（UTC RFC3339）。
func timeNowUTC() string {
	return time.Now().UTC().Format(time.RFC3339)
}

// copyFigures 将引用到的技术配图拷贝到 <out>/figures/<subdir>/<file>。
func copyFigures(srcDir string, absOut string, wanted map[string]bool) (int, error) {
	figRoot := filepath.Join(absOut, "figures")
	if err := os.RemoveAll(figRoot); err != nil {
		return 0, fmt.Errorf("清理 figures 目录失败: %w", err)
	}
	keys := make([]string, 0, len(wanted))
	for rel := range wanted {
		keys = append(keys, rel)
	}
	sort.Strings(keys)
	count := 0
	for _, rel := range keys {
		srcPath := filepath.Join(srcDir, "message", filepath.FromSlash(rel))
		data, err := os.ReadFile(srcPath)
		if err != nil {
			return 0, fmt.Errorf("读取图片 %s 失败: %w", rel, err)
		}
		dst := filepath.Join(figRoot, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return 0, fmt.Errorf("创建图片目录失败: %w", err)
		}
		if err := os.WriteFile(dst, data, 0o644); err != nil {
			return 0, fmt.Errorf("写入图片 %s 失败: %w", rel, err)
		}
		count++
	}
	return count, nil
}

// writeBundle 以 gzip 压缩写出 protocol_docs.json.gz。
func writeBundle(absOut string, bundle *packetdoc.DocBundle) error {
	raw, err := json.Marshal(bundle)
	if err != nil {
		return fmt.Errorf("序列化文档索引失败: %w", err)
	}
	if err := os.MkdirAll(absOut, 0o755); err != nil {
		return err
	}
	outPath := filepath.Join(absOut, "protocol_docs.json.gz")
	f, err := os.Create(outPath)
	if err != nil {
		return err
	}
	gw, err := gzip.NewWriterLevel(f, gzip.BestCompression)
	if err != nil {
		_ = f.Close()
		_ = os.Remove(outPath)
		return err
	}
	if _, err := gw.Write(raw); err != nil {
		_ = gw.Close()
		_ = f.Close()
		_ = os.Remove(outPath)
		return fmt.Errorf("写入 gzip 失败: %w", err)
	}
	if err := gw.Close(); err != nil {
		_ = f.Close()
		_ = os.Remove(outPath)
		return fmt.Errorf("关闭 gzip 失败: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(outPath)
		return err
	}
	return nil
}