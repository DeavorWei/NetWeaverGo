import * as PacketDecoderService from '@/bindings/github.com/NetWeaverGo/core/internal/ui/packetdecoderservice'
import type {
  DocIndex as RawDocIndex,
  DocNavNode as RawDocNavNode,
  DocSearchResult as RawDocSearchResult,
  PcapImportResult as RawPcapImportResult,
  ProtocolDoc as RawProtocolDoc,
} from '@/bindings/github.com/NetWeaverGo/core/internal/packetdoc/models'
import { invoke, type InvokeOptions } from './invoke'
import logger from '@/utils/logger'

export interface DocSection {
  id: string
  title: string
  html: string
}

export interface DocNavNode {
  key: string
  id: string
  url: string
  title: string
  category: string
  parentTitle: string
  children?: DocNavNode[]
}

export interface DocIndex {
  totalDocs: number
  tree: DocNavNode[]
  flatList: DocNavNode[]
}

export interface ProtocolDoc {
  key: string
  id: string
  url: string
  title: string
  category: string
  parentTitle: string
  description: string
  introHtml: string
  sections: DocSection[]
  anchorSectionMap: Record<string, string>
  sampleHex?: string
}

export interface DocSearchResult {
  key: string
  title: string
  category: string
  parentTitle: string
  description: string
  snippet: string
  score: number
}

export interface PcapFrame {
  index: number
  timestampUs: number
  /** Whole seconds part of the capture timestamp. Optional for older callers/fixtures. */
  timestampSec?: number
  /** Nanoseconds part of the capture timestamp (0-999999999). Optional for older callers/fixtures. */
  timestampNsec?: number
  capturedLen: number
  originalLen: number
  linkType: number
  linkTypeName: string
  hex: string
}

export interface PcapImportResult {
  fileName: string
  format: string
  linkType: number
  linkTypeName: string
  totalFrames: number
  truncated: boolean
  frames: PcapFrame[]
}

interface NavMeta {
  category: string
  parentTitle: string
}

let cachedIndex: DocIndex | null = null
let pendingIndexPromise: Promise<DocIndex> | null = null
const navMetaMap = new Map<string, NavMeta>()

function normalizeNavTree(
  nodes: RawDocNavNode[],
  topCategory = '',
  parentTitle = '',
  flatOut: DocNavNode[] = [],
): DocNavNode[] {
  return nodes.map((raw) => {
    const category = topCategory || raw.title
    const node: DocNavNode = {
      key: raw.key,
      id: raw.id || raw.key,
      url: `message/${raw.key}.html`,
      title: raw.title,
      category,
      parentTitle,
    }
    navMetaMap.set(raw.key.toLowerCase(), { category, parentTitle })
    flatOut.push(node)
    if (raw.children && raw.children.length > 0) {
      node.children = normalizeNavTree(raw.children, category, raw.title, flatOut)
    }
    return node
  })
}

function adaptIndex(raw: RawDocIndex): DocIndex {
  navMetaMap.clear()
  const flatList: DocNavNode[] = []
  const tree = normalizeNavTree(raw.nav ?? [], '', '', flatList)
  return {
    totalDocs: raw.docCount || flatList.length,
    tree,
    flatList,
  }
}

async function ensureMetaLoaded(): Promise<void> {
  if (cachedIndex) return
  try {
    await getDocIndex({ notify: false })
  } catch (err) {
    logger.warn('协议文档元数据加载失败，回退为空元数据', 'PacketDecoder', err)
  }
}

export async function getDocIndex(options: InvokeOptions = {}): Promise<DocIndex> {
  if (cachedIndex) return cachedIndex
  if (pendingIndexPromise) return pendingIndexPromise
  pendingIndexPromise = (async () => {
    try {
      const raw = await invoke(() => PacketDecoderService.GetDocIndex(), {
        operation: 'PacketDecoder.GetDocIndex',
        ...options,
      })
      if (!raw) {
        return { totalDocs: 0, tree: [], flatList: [] }
      }
      cachedIndex = adaptIndex(raw)
      return cachedIndex
    } finally {
      pendingIndexPromise = null
    }
  })()
  return pendingIndexPromise
}

export async function getProtocolDoc(key: string): Promise<ProtocolDoc> {
  await ensureMetaLoaded()
  const raw: RawProtocolDoc | null = await invoke(
    () => PacketDecoderService.GetProtocolDoc(key),
    { operation: 'PacketDecoder.GetProtocolDoc', notify: false },
  )
  if (!raw) {
    throw new Error(`未找到协议文档: ${key}`)
  }
  const meta = navMetaMap.get(raw.key.toLowerCase())
  const anchorMap: Record<string, string> = {}
  if (raw.anchorSectionMap) {
    for (const [k, v] of Object.entries(raw.anchorSectionMap)) {
      if (typeof v === 'string') {
        anchorMap[k] = v
      }
    }
  }
  return {
    key: raw.key,
    id: raw.navId || raw.key,
    url: `message/${raw.key}.html`,
    title: raw.title,
    category: meta?.category ?? '',
    parentTitle: meta?.parentTitle ?? raw.parent ?? '',
    description: raw.abstract ?? '',
    introHtml: raw.introHtml ?? '',
    sections: (raw.sections ?? []).map((sec) => ({
      id: sec.id,
      title: sec.title,
      html: sec.html,
    })),
    anchorSectionMap: anchorMap,
  }
}

export async function searchProtocolDocs(
  query: string,
  limit = 30,
): Promise<DocSearchResult[]> {
  await ensureMetaLoaded()
  const rawList: RawDocSearchResult[] = await invoke(
    () => PacketDecoderService.SearchProtocolDocs(query, limit),
    { operation: 'PacketDecoder.SearchProtocolDocs', notify: false },
  )
  return (rawList ?? []).map((item, idx) => {
    const meta = navMetaMap.get(item.key.toLowerCase())
    return {
      key: item.key,
      title: item.title,
      category: meta?.category ?? '',
      parentTitle: meta?.parentTitle ?? '',
      description: item.abstract || item.snippet || '',
      snippet: item.snippet ?? '',
      score: Math.max(1, 100 - idx),
    }
  })
}

export function getDocFigure(relPath: string): Promise<string> {
  return invoke(() => PacketDecoderService.GetDocFigure(relPath), {
    operation: 'PacketDecoder.GetDocFigure',
    notify: false,
  })
}

export async function importPcapFile(
  path: string,
  maxFrames = 500,
  options: InvokeOptions = {},
): Promise<PcapImportResult> {
  const raw: RawPcapImportResult | null = await invoke(
    () => PacketDecoderService.ImportPcapFile(path, maxFrames),
    // Callers that show their own contextual toast pass { notify: false } to
    // avoid invoke() raising a second, generic error toast.
    { operation: 'PacketDecoder.ImportPcapFile', notify: options.notify !== false },
  )
  if (!raw) {
    throw new Error('抓包文件导入返回空结果')
  }
  return {
    fileName: raw.fileName || path.split(/[\\/]/).pop() || path,
    format: raw.format || 'pcap',
    linkType: raw.linkType,
    linkTypeName: raw.linkTypeName,
    totalFrames: raw.totalFrames,
    truncated: raw.truncated,
    frames: (raw.frames ?? []).map((f) => ({
      index: f.no,
      timestampUs: f.sec * 1_000_000 + Math.floor(f.nsec / 1000),
      timestampSec: f.sec,
      timestampNsec: f.nsec,
      capturedLen: f.capLen,
      originalLen: f.origLen,
      linkType: f.linkType,
      linkTypeName: f.linkTypeName,
      hex: f.hex,
    })),
  }
}
