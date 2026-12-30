package sshutil

import (
	"bytes"
	"io"
	"strings"
	"unicode/utf8"

	"github.com/NetWeaverGo/core/internal/logger"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
	"golang.org/x/text/transform"
)

// CharsetDecoder 字符集自动探测与转码
type CharsetDecoder struct {
	defaultCharset string // "utf-8" | "gbk" | "gb18030" | "big5" | "auto"
}

// NewCharsetDecoder 创建字符集转码器
func NewCharsetDecoder(defaultCharset string) *CharsetDecoder {
	if defaultCharset == "" {
		defaultCharset = "auto"
	}
	return &CharsetDecoder{
		defaultCharset: defaultCharset,
	}
}

// AutoDetect 基于高字节分布启发式判断字符集
// 返回 "utf-8" 或 "gbk"
func (d *CharsetDecoder) AutoDetect(data []byte) string {
	if len(data) == 0 || utf8.Valid(data) {
		return "utf-8"
	}
	// 检查是否包含合法的 GBK 编码双字节序列
	// GBK 编码范围: 首字节 0x81-0xFE, 尾字节 0x40-0x7E 或 0x80-0xFE
	gbkValid := false
	for i := 0; i < len(data); {
		b := data[i]
		if b < 0x80 {
			i++
			continue
		}
		if b >= 0x81 && b <= 0xFE && i+1 < len(data) {
			b2 := data[i+1]
			if (b2 >= 0x40 && b2 <= 0x7E) || (b2 >= 0x80 && b2 <= 0xFE) {
				gbkValid = true
				i += 2
				continue
			}
		}
		i++
	}
	if gbkValid {
		return "gbk"
	}
	return "utf-8"
}

// Decode 尝试 UTF-8 解码，若指定为 GBK/GB18030/Big5 或自动探测判定为非 UTF-8 时转码为 UTF-8
func (d *CharsetDecoder) Decode(data []byte) (string, error) {
	if len(data) == 0 {
		return "", nil
	}

	charset := d.defaultCharset
	if charset == "auto" {
		charset = d.AutoDetect(data)
	}

	c := strings.ToLower(strings.TrimSpace(charset))
	switch c {
	case "gbk", "cp936":
		reader := transform.NewReader(bytes.NewReader(data), simplifiedchinese.GBK.NewDecoder())
		decoded, err := io.ReadAll(reader)
		if err != nil {
			return string(data), err
		}
		return string(decoded), nil
	case "gb18030":
		reader := transform.NewReader(bytes.NewReader(data), simplifiedchinese.GB18030.NewDecoder())
		decoded, err := io.ReadAll(reader)
		if err != nil {
			return string(data), err
		}
		return string(decoded), nil
	case "big5":
		reader := transform.NewReader(bytes.NewReader(data), traditionalchinese.Big5.NewDecoder())
		decoded, err := io.ReadAll(reader)
		if err != nil {
			return string(data), err
		}
		return string(decoded), nil
	case "hz-gb2312", "hzgb2312":
		reader := transform.NewReader(bytes.NewReader(data), simplifiedchinese.HZGB2312.NewDecoder())
		decoded, err := io.ReadAll(reader)
		if err != nil {
			return string(data), err
		}
		return string(decoded), nil
	case "utf-8", "utf8":
		return string(data), nil
	default:
		if utf8.Valid(data) {
			return string(data), nil
		}
		// 非合法 UTF-8 尝试以 GBK 兜底
		reader := transform.NewReader(bytes.NewReader(data), simplifiedchinese.GBK.NewDecoder())
		decoded, err := io.ReadAll(reader)
		if err == nil {
			return string(decoded), nil
		}
		return string(data), nil
	}
}

// charsetTransformer 根据字符集名返回解码 Transformer；utf-8/空 返回 nil 表示无需转码。
func charsetTransformer(charset string) transform.Transformer {
	switch strings.ToLower(strings.TrimSpace(charset)) {
	case "", "utf-8", "utf8":
		return nil
	case "gbk", "cp936":
		return simplifiedchinese.GBK.NewDecoder()
	case "gb18030":
		return simplifiedchinese.GB18030.NewDecoder()
	case "big5":
		return traditionalchinese.Big5.NewDecoder()
	case "hz-gb2312", "hzgb2312":
		return simplifiedchinese.HZGB2312.NewDecoder()
	default:
		// 未知字符集按 GBK 兜底，保证中文设备可读
		logger.Debug("SSH", "-", "未知字符集 %q，回退使用 GBK 解码", charset)
		return simplifiedchinese.GBK.NewDecoder()
	}
}

// autoDetectSampleSize 自动探测采样字节数（首块）
const autoDetectSampleSize = 4096

// hasHighByte 检查字节切片是否包含高位字节（>= 0x80）。
// 纯 ASCII 数据（全 < 0x80）在 UTF-8 与 GBK 下编码一致，不可据此提前锁死编码。
func hasHighByte(data []byte) bool {
	for _, b := range data {
		if b >= 0x80 {
			return true
		}
	}
	return false
}

// oneshotErrReader 返回一次指定错误，随后返回 io.EOF（用于保留与数据同次返回的非 EOF 错误）
type oneshotErrReader struct {
	err error
}

func (e *oneshotErrReader) Read([]byte) (int, error) {
	if e.err != nil {
		err := e.err
		e.err = nil
		return 0, err
	}
	return 0, io.EOF
}

// autoDetectCharsetReader 支持 Charset="auto" 的流式自动探测 Reader。
// 遇到纯 ASCII 数据块时透传而不提前锁死 ready=true；待首个包含高位字节（>= 0x80）的
// 数据块到达时再判定 UTF-8/GBK 并锁定解码流，同时完整保留上游返回的 n > 0 && err != nil。
type autoDetectCharsetReader struct {
	src        io.Reader
	decoded    io.Reader
	ready      bool
	asciiBuf   []byte
	pendingErr error
}

// Read 实现 io.Reader
func (a *autoDetectCharsetReader) Read(p []byte) (int, error) {
	if a.ready {
		return a.decoded.Read(p)
	}

	if len(a.asciiBuf) > 0 {
		n := copy(p, a.asciiBuf)
		a.asciiBuf = a.asciiBuf[n:]
		if len(a.asciiBuf) == 0 && a.pendingErr != nil {
			err := a.pendingErr
			a.pendingErr = nil
			return n, err
		}
		return n, nil
	}

	if a.pendingErr != nil {
		err := a.pendingErr
		a.pendingErr = nil
		return 0, err
	}

	if len(p) == 0 {
		return a.src.Read(p)
	}

	// 若调用方缓冲足够大则直接读入 p，否则读入采样缓冲以避免小缓冲截断多字节字符导致误判
	var buf []byte
	readIntoP := len(p) >= autoDetectSampleSize
	if readIntoP {
		buf = p
	} else {
		buf = make([]byte, autoDetectSampleSize)
	}

	n, err := a.src.Read(buf)
	if n == 0 {
		return 0, err
	}
	chunk := buf[:n]

	// 纯 ASCII 数据：直接透传，保持 ready=false，保留 err 不吞掉
	if !hasHighByte(chunk) {
		if readIntoP {
			return n, err
		}
		copied := copy(p, chunk)
		if copied < len(chunk) {
			a.asciiBuf = append([]byte(nil), chunk[copied:]...)
			a.pendingErr = err
			return copied, nil
		}
		return copied, err
	}

	// 首个含高位字节数据块：执行 UTF-8 / GBK 探测并锁定解码流
	charset := NewCharsetDecoder("auto").AutoDetect(chunk)
	transformer := charsetTransformer(charset)

	if transformer == nil {
		// 判定为 UTF-8，无需转码
		a.ready = true
		if readIntoP {
			if err == io.EOF {
				a.decoded = bytes.NewReader(nil)
			} else {
				a.decoded = a.src
			}
			return n, err
		}
		copied := copy(p, chunk)
		if copied == len(chunk) {
			if err == io.EOF {
				a.decoded = bytes.NewReader(nil)
			} else {
				a.decoded = a.src
			}
			return copied, err
		}
		rest := append([]byte(nil), chunk[copied:]...)
		switch err {
		case nil:
			a.decoded = io.MultiReader(bytes.NewReader(rest), a.src)
		case io.EOF:
			a.decoded = bytes.NewReader(rest)
		default:
			a.decoded = io.MultiReader(bytes.NewReader(rest), &oneshotErrReader{err: err}, a.src)
		}
		return copied, nil
	}

	// 判定为 GBK 等需转码字符集：拼接已读样本 + 保留的错误 + 后续流
	logger.Debug("SSH", "-", "自动字符集探测锁定非 UTF-8 编码: charset=%s sampleBytes=%d", charset, len(chunk))
	sampleCopy := append([]byte(nil), chunk...)
	var merged io.Reader
	switch err {
	case nil:
		merged = io.MultiReader(bytes.NewReader(sampleCopy), a.src)
	case io.EOF:
		merged = bytes.NewReader(sampleCopy)
	default:
		merged = io.MultiReader(bytes.NewReader(sampleCopy), &oneshotErrReader{err: err}, a.src)
	}
	a.decoded = transform.NewReader(merged, transformer)
	a.ready = true
	return a.decoded.Read(p)
}

// NewCharsetReader 创建带转码的 Reader；charset="auto" 时按首块字节自动探测。
func NewCharsetReader(r io.Reader, charset string) io.Reader {
	if strings.EqualFold(strings.TrimSpace(charset), "auto") {
		return &autoDetectCharsetReader{src: r}
	}
	transformer := charsetTransformer(charset)
	if transformer == nil {
		return r
	}
	return transform.NewReader(r, transformer)
}
