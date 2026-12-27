// Package packetdoc 提供 NetWeaver 内置的华为《报文详细介绍》协议文档浏览器能力，
// 包括嵌入文档索引/正文/图片资源、全文检索以及有界 PCAP/PCAPNG 导入解析。
package packetdoc

// DocSection 协议文档内的一个章节。
type DocSection struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	HTML  string `json:"html"`
}

// ProtocolDoc 单篇协议文档（对应 navi.xml 中的一个 topic）。
type ProtocolDoc struct {
	Key              string            `json:"key"`
	NavID            string            `json:"navId,omitempty"`
	Title            string            `json:"title"`
	Abstract         string            `json:"abstract,omitempty"`
	Parent           string            `json:"parent,omitempty"`
	IntroHTML        string            `json:"introHtml"`
	Sections         []DocSection      `json:"sections"`
	AnchorSectionMap map[string]string `json:"anchorSectionMap"`
}

// DocNavNode 文档导航树节点（与 navi.xml 的层级一致）。
type DocNavNode struct {
	ID       string       `json:"id"`
	Title    string       `json:"title"`
	Key      string       `json:"key"`
	Children []DocNavNode `json:"children,omitempty"`
}

// DocIndex 文档集索引（不含正文，前端首屏使用）。
type DocIndex struct {
	Version     string       `json:"version"`
	BuiltAt     string       `json:"builtAt"`
	Source      string       `json:"source,omitempty"`
	DocCount    int          `json:"docCount"`
	FigureCount int          `json:"figureCount"`
	Nav         []DocNavNode `json:"nav"`
}

// DocBundle protocol_docs.json.gz 的落盘结构：索引 + 全部正文。
type DocBundle struct {
	Index DocIndex                `json:"index"`
	Docs  map[string]*ProtocolDoc `json:"docs"`
}

// DocSearchResult 全文检索命中项。
type DocSearchResult struct {
	Key      string `json:"key"`
	Title    string `json:"title"`
	Abstract string `json:"abstract"`
	Snippet  string `json:"snippet"`
}

// PcapFrame 单个捕获帧。
type PcapFrame struct {
	No           int    `json:"no"`
	Sec          int64  `json:"sec"`
	Nsec         int64  `json:"nsec"`
	CapLen       int    `json:"capLen"`
	OrigLen      int    `json:"origLen"`
	LinkType     int    `json:"linkType"`
	LinkTypeName string `json:"linkTypeName"`
	Hex          string `json:"hex"`
	Data         []byte `json:"-"`
}

// PcapImportResult PCAP/PCAPNG 导入结果。
type PcapImportResult struct {
	FileName     string      `json:"fileName,omitempty"`
	Format       string      `json:"format"`
	LinkType     int         `json:"linkType"`
	LinkTypeName string      `json:"linkTypeName"`
	Frames       []PcapFrame `json:"frames"`
	FrameCount   int         `json:"frameCount"`
	TotalFrames  int         `json:"totalFrames"`
	Truncated    bool        `json:"truncated"`
}