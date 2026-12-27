package packetdoc

import "embed"

// embeddedAssets 内嵌协议文档索引与配图资产。
// 由 tools/build_packet_docs 生成：
//   - assets/protocol_docs.json.gz 全部文档正文与导航索引
//   - assets/figures/<subdir>/<file> 技术配图（figure/ 与 image/ 子目录）
//
//go:embed assets/protocol_docs.json.gz assets/figures
var embeddedAssets embed.FS