package sshutil

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"

	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
	"golang.org/x/text/transform"
)

func TestNewCharsetReader_AutoDetectGBK(t *testing.T) {
	gbkData, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("中文设备回显 GBK 编码"))
	if err != nil {
		t.Fatalf("构造 GBK 样本失败: %v", err)
	}
	reader := NewCharsetReader(bytes.NewReader(gbkData), "auto")
	got, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("读取失败: %v", err)
	}
	if string(got) != "中文设备回显 GBK 编码" {
		t.Fatalf("auto 探测 GBK 解码结果不正确: %q", string(got))
	}
}

func TestNewCharsetReader_AutoDetectUTF8(t *testing.T) {
	input := "UTF-8 中文回显 auto 探测"
	got, err := io.ReadAll(NewCharsetReader(strings.NewReader(input), "auto"))
	if err != nil {
		t.Fatalf("读取失败: %v", err)
	}
	if string(got) != input {
		t.Fatalf("auto 探测 UTF-8 解码结果不正确: %q", string(got))
	}
}

func TestCharsetDecoder_UTF8(t *testing.T) {
	d := NewCharsetDecoder("auto")
	input := []byte("华为技术有限公司 Huawei Technologies Co., Ltd.")
	detected := d.AutoDetect(input)
	if detected != "utf-8" {
		t.Errorf("AutoDetect = %s, want utf-8", detected)
	}

	output, err := d.Decode(input)
	if err != nil {
		t.Fatalf("Decode 错误: %v", err)
	}
	if output != string(input) {
		t.Errorf("Decode = %s, want %s", output, string(input))
	}
}

func TestCharsetDecoder_GBK(t *testing.T) {
	d := NewCharsetDecoder("auto")

	// 构造 GBK 编码数据: "接口物理状态正常"
	src := "接口物理状态正常"
	gbkData, err := io.ReadAll(transform.NewReader(bytes.NewReader([]byte(src)), simplifiedchinese.GBK.NewEncoder()))
	if err != nil {
		t.Fatalf("编码 GBK 失败: %v", err)
	}

	detected := d.AutoDetect(gbkData)
	if detected != "gbk" {
		t.Errorf("AutoDetect = %s, want gbk", detected)
	}

	decoded, err := d.Decode(gbkData)
	if err != nil {
		t.Fatalf("Decode 失败: %v", err)
	}
	if decoded != src {
		t.Errorf("Decode = %s, want %s", decoded, src)
	}
}

func TestNewCharsetReader_GBK(t *testing.T) {
	src := "思科系统设备状态检查"
	gbkData, err := io.ReadAll(transform.NewReader(bytes.NewReader([]byte(src)), simplifiedchinese.GBK.NewEncoder()))
	if err != nil {
		t.Fatalf("编码 GBK 失败: %v", err)
	}

	reader := NewCharsetReader(bytes.NewReader(gbkData), "gbk")
	out, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("ReadAll 失败: %v", err)
	}
	if string(out) != src {
		t.Errorf("转码结果 = %s, want %s", string(out), src)
	}
}

func TestNewCharsetReader_GB18030_And_Big5(t *testing.T) {
	// 1. GB18030 测试
	srcGB := "华三交换机测试"
	gbData, err := io.ReadAll(transform.NewReader(bytes.NewReader([]byte(srcGB)), simplifiedchinese.GB18030.NewEncoder()))
	if err != nil {
		t.Fatalf("编码 GB18030 失败: %v", err)
	}
	readerGB := NewCharsetReader(bytes.NewReader(gbData), "gb18030")
	outGB, err := io.ReadAll(readerGB)
	if err != nil || string(outGB) != srcGB {
		t.Fatalf("GB18030 转码失败: %v, got %s", err, string(outGB))
	}

	// 2. Big5 繁体测试
	srcBig5 := "網絡設備狀態"
	big5Data, err := io.ReadAll(transform.NewReader(bytes.NewReader([]byte(srcBig5)), traditionalchinese.Big5.NewEncoder()))
	if err != nil {
		t.Fatalf("编码 Big5 失败: %v", err)
	}
	readerBig5 := NewCharsetReader(bytes.NewReader(big5Data), "big5")
	outBig5, err := io.ReadAll(readerBig5)
	if err != nil || string(outBig5) != srcBig5 {
		t.Fatalf("Big5 转码失败: %v, got %s", err, string(outBig5))
	}
}

type chunkedReader struct {
	chunks []struct {
		data []byte
		err  error
	}
	idx int
}

func (c *chunkedReader) Read(p []byte) (int, error) {
	if c.idx >= len(c.chunks) {
		return 0, io.EOF
	}
	ch := c.chunks[c.idx]
	c.idx++
	n := copy(p, ch.data)
	return n, ch.err
}

func TestAutoDetectCharsetReader_ASCIIPrefixThenGBK(t *testing.T) {
	gbkBytes, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("接口物理状态正常"))
	if err != nil {
		t.Fatalf("构造 GBK 数据失败: %v", err)
	}

	src := &chunkedReader{
		chunks: []struct {
			data []byte
			err  error
		}{
			{data: []byte("<Huawei> display interface\n"), err: nil},
			{data: []byte("GigabitEthernet0/0/1 "), err: nil},
			{data: gbkBytes, err: io.EOF},
		},
	}

	reader := NewCharsetReader(src, "auto")
	got, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("读取失败: %v", err)
	}
	want := "<Huawei> display interface\nGigabitEthernet0/0/1 接口物理状态正常"
	if string(got) != want {
		t.Fatalf("纯 ASCII 首块不应锁死 UTF-8: got=%q, want=%q", string(got), want)
	}
}

func TestAutoDetectCharsetReader_PreservesDataAndError(t *testing.T) {
	sentinelErr := errors.New("stream broken")

	// 1. 纯 ASCII 数据伴随非 EOF 错误
	asciiSrc := &chunkedReader{
		chunks: []struct {
			data []byte
			err  error
		}{
			{data: []byte("ascii-header"), err: sentinelErr},
		},
	}
	r1 := NewCharsetReader(asciiSrc, "auto")
	buf := make([]byte, 64)
	n, err := r1.Read(buf)
	if string(buf[:n]) != "ascii-header" || !errors.Is(err, sentinelErr) {
		t.Fatalf("ASCII 伴随错误被吞掉: data=%q, err=%v", string(buf[:n]), err)
	}

	// 2. GBK 数据伴随非 EOF 错误
	gbkBytes, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("告警信息"))
	if err != nil {
		t.Fatalf("构造 GBK 失败: %v", err)
	}
	gbkSrc := &chunkedReader{
		chunks: []struct {
			data []byte
			err  error
		}{
			{data: gbkBytes, err: sentinelErr},
		},
	}
	r2 := NewCharsetReader(gbkSrc, "auto")
	gotBytes, gotErr := io.ReadAll(r2)
	if !errors.Is(gotErr, sentinelErr) {
		t.Fatalf("GBK 伴随错误被吞掉: gotErr=%v, want=%v", gotErr, sentinelErr)
	}
	if string(gotBytes) != "告警信息" {
		t.Fatalf("GBK 数据解码不正确: got=%q", string(gotBytes))
	}

	// 3. UTF-8 数据伴随非 EOF 错误
	utf8Src := &chunkedReader{
		chunks: []struct {
			data []byte
			err  error
		}{
			{data: []byte("中文UTF8"), err: sentinelErr},
		},
	}
	r3 := NewCharsetReader(utf8Src, "auto")
	gotBytes3, gotErr3 := io.ReadAll(r3)
	if !errors.Is(gotErr3, sentinelErr) {
		t.Fatalf("UTF-8 伴随错误被吞掉: gotErr=%v, want=%v", gotErr3, sentinelErr)
	}
	if string(gotBytes3) != "中文UTF8" {
		t.Fatalf("UTF-8 数据不正确: got=%q", string(gotBytes3))
	}
}
