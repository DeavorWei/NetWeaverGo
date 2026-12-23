package archguard_test

import (
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestArchitectureBoundaries(t *testing.T) {
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("locate repository: %v", err)
	}
	fset := token.NewFileSet()
	err = filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			// Repository-local tool caches are not application source.
			if path == filepath.Join(root, "temp") {
				return filepath.SkipDir
			}
			switch entry.Name() {
			case ".git", "node_modules", "vendor", "dist":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		file, err := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}
		for _, imp := range file.Imports {
			pkg, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				return err
			}
			if within(pkg, "github.com/wailsapp/wails") && !allowsWails(rel) {
				t.Errorf("%s: Wails import %q violates desktop boundary", fset.Position(imp.Pos()), pkg)
			}
			if within(rel, "internal/config") && !allowsConfigImport(rel, pkg) {
				t.Errorf("%s: config must not depend on business package %q", fset.Position(imp.Pos()), pkg)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func within(path, dir string) bool {
	return path == dir || strings.HasPrefix(path, dir+"/")
}

func allowsWails(path string) bool {
	// Phase 1 removes internal/ui and the single fileserver exception.
	return within(path, "cmd/netweaver") || within(path, "internal/desktop") ||
		within(path, "internal/ui") || path == "internal/fileserver/server.go"
}

func allowsConfigImport(path, pkg string) bool {
	const internal = "github.com/NetWeaverGo/core/internal/"
	if !strings.HasPrefix(pkg, internal) {
		return true
	}
	for _, name := range []string{
		"config", "logger", "models", "security", // Shared foundations, not business services.
		"alarm", "ceas", "inspection", "optical", // Phase 1 migration allowlist.
	} {
		if within(pkg, internal+name) {
			return true
		}
	}
	// Existing profile identity dependency only; do not permit new consumers.
	return path == "internal/config/device_profile.go" && pkg == internal+"device"
}
