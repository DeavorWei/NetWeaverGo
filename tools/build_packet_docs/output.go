package main

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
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
	// 即使没有引用任何图片，也创建空的 figures 目录，保证暂存产物结构完整。
	if err := os.MkdirAll(figRoot, 0o755); err != nil {
		return 0, fmt.Errorf("创建图片目录失败: %w", err)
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

// outputArtifacts 构建产物名称清单（发布时按此顺序备份与替换）。
var outputArtifacts = []string{"figures", "protocol_docs.json.gz"}

// publishStaged 将暂存目录中已完整生成的产物替换到 absOut。
// 旧产物先移入同父目录的备份目录；任何一步失败都回滚，保证失败时原目录不损坏。
func publishStaged(stageDir, absOut string) error {
	return publishStagedWithRename(stageDir, absOut, os.Rename)
}

// publishStagedWithRename 是 publishStaged 的可注入 rename 实现版本（测试用）。
func publishStagedWithRename(stageDir, absOut string, rename func(oldpath, newpath string) error) error {
	parent := filepath.Dir(absOut)
	// 先确认暂存产物齐全，避免备份旧产物后才发现新产物缺失。
	for _, name := range outputArtifacts {
		if _, err := os.Lstat(filepath.Join(stageDir, name)); err != nil {
			return fmt.Errorf("暂存产物 %s 缺失: %w", name, err)
		}
	}
	backupDir, err := os.MkdirTemp(parent, ".packet-docs-backup-*")
	if err != nil {
		return fmt.Errorf("创建备份目录失败: %w", err)
	}
	createdDir := false
	if _, err := os.Stat(absOut); err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			_ = os.RemoveAll(backupDir)
			return err
		}
		createdDir = true
	}
	if err := os.MkdirAll(absOut, 0o755); err != nil {
		_ = os.RemoveAll(backupDir)
		return err
	}
	var backedUp []string
	var installed []string
	rollbackOK := true
	var rollbackErrs []string
	rollback := func() {
		for _, name := range installed {
			if err := os.RemoveAll(filepath.Join(absOut, name)); err != nil {
				rollbackOK = false
				rollbackErrs = append(rollbackErrs, fmt.Sprintf("移除新产物 %s 失败: %v", name, err))
			}
		}
		for i := len(backedUp) - 1; i >= 0; i-- {
			name := backedUp[i]
			if err := rename(filepath.Join(backupDir, name), filepath.Join(absOut, name)); err != nil {
				rollbackOK = false
				rollbackErrs = append(rollbackErrs, fmt.Sprintf("恢复旧产物 %s 失败: %v", name, err))
			}
		}
		if createdDir {
			if err := os.Remove(absOut); err != nil && !errors.Is(err, fs.ErrNotExist) {
				rollbackOK = false
				rollbackErrs = append(rollbackErrs, fmt.Sprintf("移除新建输出目录失败: %v", err))
			}
		}
	}
	fail := func(err error) error {
		rollback()
		if !rollbackOK {
			// 回滚失败时保留备份目录，避免旧产物永久丢失；错误中给出备份位置与原因。
			return fmt.Errorf("%w；回滚失败，备份目录保留在 %s: %s", err, backupDir, strings.Join(rollbackErrs, "; "))
		}
		_ = os.RemoveAll(backupDir)
		return err
	}
	// 先把旧产物移入备份目录。
	for _, name := range outputArtifacts {
		oldPath := filepath.Join(absOut, name)
		if _, err := os.Lstat(oldPath); err == nil {
			if err := rename(oldPath, filepath.Join(backupDir, name)); err != nil {
				return fail(fmt.Errorf("备份旧产物 %s 失败: %w", name, err))
			}
			backedUp = append(backedUp, name)
		} else if !errors.Is(err, fs.ErrNotExist) {
			return fail(fmt.Errorf("检查旧产物 %s 失败: %w", name, err))
		}
	}
	// 再把暂存产物移入目标目录。
	for _, name := range outputArtifacts {
		if err := rename(filepath.Join(stageDir, name), filepath.Join(absOut, name)); err != nil {
			return fail(fmt.Errorf("发布产物 %s 失败: %w", name, err))
		}
		installed = append(installed, name)
	}
	_ = os.RemoveAll(backupDir)
	return nil
}
