package report

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
)

const defaultSummaryTailCapacity = 100

// SummaryLogger 记录执行进度、关键事件与用户决策。
type SummaryLogger struct {
	mu      sync.Mutex
	file    *os.File
	writer  *bufio.Writer
	path    string
	lines   int
	tail    []string
	tailCap int
}

// NewSummaryLogger 创建简略日志。
func NewSummaryLogger(filePath string) (*SummaryLogger, error) {
	if err := os.MkdirAll(filepath.Dir(filePath), 0755); err != nil {
		return nil, err
	}

	file, err := os.Create(filePath)
	if err != nil {
		return nil, err
	}

	return &SummaryLogger{
		file:    file,
		writer:  bufio.NewWriterSize(file, 32*1024),
		path:    filePath,
		tail:    make([]string, 0, defaultSummaryTailCapacity),
		tailCap: defaultSummaryTailCapacity,
	}, nil
}

// newSummaryLoggerAppend 以追加模式重开已有简略日志（L-25：多阶段复用同设备时不截断前序日志）。
func newSummaryLoggerAppend(filePath string, priorLines int, priorTail []string) (*SummaryLogger, error) {
	if err := os.MkdirAll(filepath.Dir(filePath), 0755); err != nil {
		return nil, err
	}

	file, err := os.OpenFile(filePath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		return nil, err
	}

	tail := make([]string, 0, defaultSummaryTailCapacity)
	if len(priorTail) > defaultSummaryTailCapacity {
		priorTail = priorTail[len(priorTail)-defaultSummaryTailCapacity:]
	}
	tail = append(tail, priorTail...)

	return &SummaryLogger{
		file:    file,
		writer:  bufio.NewWriterSize(file, 32*1024),
		path:    filePath,
		lines:   priorLines,
		tail:    tail,
		tailCap: defaultSummaryTailCapacity,
	}, nil
}

// WriteLine 写入单行简略日志。
func (l *SummaryLogger) WriteLine(message string) error {
	if l == nil {
		return os.ErrClosed
	}

	l.mu.Lock()
	defer l.mu.Unlock()
	if l.writer == nil {
		return os.ErrClosed
	}

	// 统一脱敏处理：摘要日志中的敏感信息脱敏
	message = logger.Sanitize(message)
	formatted := fmt.Sprintf("[%s] %s", time.Now().Format("15:04:05"), message)

	if _, err := l.writer.WriteString(formatted + "\n"); err != nil {
		return err
	}
	l.lines++
	if l.tailCap > 0 {
		if len(l.tail) >= l.tailCap {
			copy(l.tail, l.tail[1:])
			l.tail[len(l.tail)-1] = formatted
		} else {
			l.tail = append(l.tail, formatted)
		}
	}
	return l.writer.Flush()
}

// TailLines 返回内存中缓存的最近 n 条摘要日志（避免热路径反复打开磁盘文件扫描）。
// 若请求条数超过内存缓冲上限且总行数大于当前缓冲条数，第二个返回值返回 false 提示调用方回退读盘。
func (l *SummaryLogger) TailLines(n int) ([]string, bool) {
	if l == nil || n <= 0 {
		return []string{}, true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if n > len(l.tail) && l.lines > len(l.tail) {
		return nil, false
	}
	if len(l.tail) == 0 {
		return []string{}, true
	}
	start := 0
	if len(l.tail) > n {
		start = len(l.tail) - n
	}
	out := make([]string, len(l.tail)-start)
	copy(out, l.tail[start:])
	return out, true
}

// LineCount 返回简略日志行数。
func (l *SummaryLogger) LineCount() int {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.lines
}

// Path 返回日志路径。
func (l *SummaryLogger) Path() string {
	if l == nil {
		return ""
	}
	return l.path
}

// Close 关闭句柄。
func (l *SummaryLogger) Close() error {
	if l == nil {
		return nil
	}

	l.mu.Lock()
	defer l.mu.Unlock()

	if l.writer != nil {
		if err := l.writer.Flush(); err != nil {
			_ = l.file.Close()
			l.writer = nil
			l.file = nil
			return err
		}
		l.writer = nil
	}
	if l.file != nil {
		err := l.file.Close()
		l.file = nil
		return err
	}
	return nil
}
