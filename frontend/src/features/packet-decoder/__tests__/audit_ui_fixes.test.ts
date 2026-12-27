// frontend/src/features/packet-decoder/__tests__/audit_ui_fixes.test.ts
// Regression coverage for the Phase 2 UI audit fixes:
//   P2-13 index/doc error split + retries     P2-14 hex scroll reset
//   P2-15 empty-PCAP / sample stale state     P2-16 doc scroll reset
//   P2-17 figure failure placeholder          P2-18 single toast + link rejection
//   P2-21 ByteInspector preview cap           P2-22 single decode scheduler
//   P2-24 router catch-all + requestDocKey    search error surfacing
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createMemoryHistory, createRouter, type RouteRecordRaw } from 'vue-router';
import ByteInspectorBar from '@/features/packet-decoder/components/ByteInspectorBar.vue';
import PacketDocPanel from '@/features/packet-decoder/components/PacketDocPanel.vue';
import PcapFrameStrip from '@/features/packet-decoder/components/PcapFrameStrip.vue';
import SampleLibraryDialog from '@/features/packet-decoder/components/SampleLibraryDialog.vue';
import VirtualHexViewer from '@/features/packet-decoder/components/VirtualHexViewer.vue';
import PacketInputBar from '@/features/packet-decoder/components/PacketInputBar.vue';
import PacketDecoder from '@/views/Tools/PacketDecoder.vue';
import { decodePacket } from '@/features/packet-decoder/engine';
import type { DecodeOptions } from '@/features/packet-decoder/engine';
import { SAMPLE_PACKETS } from '@/features/packet-decoder/data/samples';
import { toast } from '@/shared/composables/useToast';
import { routes } from '@/router';
import type {
  DocIndex,
  DocNavNode,
  DocSearchResult,
  PcapFrame,
  PcapImportResult,
  ProtocolDoc,
} from '@/shared/api/packetDecoder';

enableAutoUnmount(afterEach);

const apiMocks = vi.hoisted(() => ({
  getDocIndex: vi.fn(),
  getProtocolDoc: vi.fn(),
  searchProtocolDocs: vi.fn(),
  getDocFigure: vi.fn(),
  importPcapFile: vi.fn(),
}));

const osMocks = vi.hoisted(() => ({
  selectFile: vi.fn(),
  openExternalURL: vi.fn(),
}));

vi.mock('@/shared/api/packetDecoder', () => ({
  getDocIndex: apiMocks.getDocIndex,
  getProtocolDoc: apiMocks.getProtocolDoc,
  searchProtocolDocs: apiMocks.searchProtocolDocs,
  getDocFigure: apiMocks.getDocFigure,
  importPcapFile: apiMocks.importPcapFile,
}));

vi.mock('@/shared/api/os', () => ({
  selectFile: osMocks.selectFile,
  openExternalURL: osMocks.openExternalURL,
}));

vi.mock('@/features/packet-decoder/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/packet-decoder/engine')>();
  return {
    ...actual,
    decodePacket: vi.fn(actual.decodePacket),
  };
});

// ---------------------------------------------------------------------------
// Fixtures (real DocIndex / ProtocolDoc / PcapImportResult shapes)
// ---------------------------------------------------------------------------

const ETH_KEY = 'cd_feature_eth_II';
const IP_KEY = 'cd_feature_ip_message_format';
const FIG_KEY = 'cd_feature_fig_demo';

function navNode(key: string, title: string, category: string, parentTitle: string, children?: DocNavNode[]): DocNavNode {
  return {
    key,
    id: key,
    url: 'message/' + key + '.html',
    title,
    category,
    parentTitle,
    ...(children === undefined ? {} : { children }),
  };
}

const ETH_NODE = navNode(ETH_KEY, 'Ethernet II', '链路层', '链路层');
const IP_NODE = navNode(IP_KEY, 'IPv4 报文格式', '网络层', '网络层');
const FIG_NODE = navNode(FIG_KEY, '配图示例', '其他', '其他');
const LINK_CATEGORY = navNode('cat-link', '链路层', '链路层', '', [ETH_NODE]);
const NET_CATEGORY = navNode('cat-network', '网络层', '网络层', '', [IP_NODE]);
const MISC_CATEGORY = navNode('cat-misc', '其他', '其他', '', [FIG_NODE]);

const INDEX: DocIndex = {
  totalDocs: 3,
  tree: [LINK_CATEGORY, NET_CATEGORY, MISC_CATEGORY],
  flatList: [LINK_CATEGORY, ETH_NODE, NET_CATEGORY, IP_NODE, MISC_CATEGORY, FIG_NODE],
};

const ETH_DOC: ProtocolDoc = {
  key: ETH_KEY,
  id: ETH_KEY,
  url: 'message/' + ETH_KEY + '.html',
  title: 'Ethernet II',
  category: '链路层',
  parentTitle: '链路层',
  description: 'Ethernet II 帧格式',
  introHtml: '<p>Ethernet II intro</p><p><a href="#intro">回到简介</a> <a href="https://example.com/spec">外部规范</a></p>',
  sections: [
    { id: 'sec1', title: '格式', html: '<p>Frame format</p><p><a href="#details">查看字段</a></p>' },
    { id: 'sec2', title: '字段', html: '<p>Field details</p><p><a href="doc://' + IP_KEY + '#details">IPv4 文档</a></p>' },
  ],
  anchorSectionMap: { intro: 'intro', details: 'sec2' },
};

const IP_DOC: ProtocolDoc = {
  key: IP_KEY,
  id: IP_KEY,
  url: 'message/' + IP_KEY + '.html',
  title: 'IPv4 报文格式',
  category: '网络层',
  parentTitle: '网络层',
  description: 'IPv4 报文格式说明',
  introHtml: '<p>IPv4 intro</p>',
  sections: [
    { id: 'sec1', title: '格式', html: '<p>IPv4 format</p>' },
    { id: 'sec2', title: '字段', html: '<h2 id="details">字段</h2><p>IPv4 field details</p>' },
  ],
  anchorSectionMap: { details: 'sec2', intro: 'intro' },
};

const FIG_DOC: ProtocolDoc = {
  key: FIG_KEY,
  id: FIG_KEY,
  url: 'message/' + FIG_KEY + '.html',
  title: '配图示例',
  category: '其他',
  parentTitle: '其他',
  description: '配图加载测试',
  introHtml: '<figure><img src="packet-figure://figure/arch.png" alt="架构图"></figure>',
  sections: [
    {
      id: 'sec1',
      title: '示例',
      html: '<p>图示</p><figure><img src="packet-figure://figure/missing.png" alt="拓扑图"></figure>',
    },
  ],
  anchorSectionMap: {},
};

const SEARCH_RESULT: DocSearchResult = {
  key: IP_KEY,
  title: 'IPv4 报文格式',
  category: '网络层',
  parentTitle: '网络层',
  description: 'IPv4 报文格式说明',
  snippet: 'IPv4 format',
  score: 100,
};

const PLACEHOLDER_GIF = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const PNG_DATA_URL = 'data:image/png;base64,AAAA';
const FRAME_1_HEX = SAMPLE_PACKETS[0]!.hex.toUpperCase();
const FRAME_2_HEX = SAMPLE_PACKETS[1]!.hex.toUpperCase();

function pcapFrame(index: number, hex: string, linkType = 1, linkTypeName = 'Ethernet'): PcapFrame {
  return {
    index,
    timestampUs: index * 1000,
    capturedLen: hex.length / 2,
    originalLen: hex.length / 2,
    linkType,
    linkTypeName,
    hex,
  };
}

function pcapResult(overrides: Partial<PcapImportResult> = {}): PcapImportResult {
  return {
    fileName: 'demo.pcap',
    format: 'pcap',
    linkType: 1,
    linkTypeName: 'Ethernet',
    totalFrames: 0,
    truncated: false,
    frames: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Clickable {
  text(): string;
  trigger(event: string): Promise<void>;
}

interface ButtonScope {
  findAll(selector: string): Clickable[];
}

async function settle(ms = 0): Promise<void> {
  await flushPromises();
  if (ms > 0) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  }
  await flushPromises();
}

async function clickButton(wrapper: ButtonScope, label: string): Promise<void> {
  const button = wrapper.findAll('button').find((candidate) => candidate.text().trim() === label);
  if (button === undefined) throw new Error('button not found: ' + label);
  await button.trigger('click');
}

function findButton(wrapper: ButtonScope, text: string): Clickable | undefined {
  return wrapper.findAll('button').find((candidate) => candidate.text().includes(text));
}

async function clickButtonContaining(wrapper: ButtonScope, text: string): Promise<void> {
  const button = findButton(wrapper, text);
  if (button === undefined) throw new Error('button not found containing: ' + text);
  await button.trigger('click');
}

function mountPanel(requestDocKey?: string | null) {
  return mount(PacketDocPanel, {
    ...(requestDocKey === undefined ? {} : { props: { requestDocKey } }),
    global: { stubs: { DialogPortal: { template: '<div><slot /></div>' } } },
  });
}

function mountDecoder() {
  return mount(PacketDecoder, {
    global: { stubs: { DialogPortal: { template: '<div><slot /></div>' } } },
  });
}

async function openDocFromCatalog(wrapper: ButtonScope, title: string): Promise<void> {
  await clickButton(wrapper, '目录');
  await flushPromises();
  await clickButton(wrapper, title);
  await flushPromises();
}

function decodeCount(): number {
  return vi.mocked(decodePacket).mock.calls.length;
}

function lastDecodeCall(): { hex: string; options: DecodeOptions | undefined } {
  const calls = vi.mocked(decodePacket).mock.calls;
  const call = calls[calls.length - 1];
  if (call === undefined) throw new Error('decodePacket was not called');
  return { hex: call[0], options: call[1] };
}

// ---------------------------------------------------------------------------
// Shared setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  toast.clear();
  apiMocks.getDocIndex.mockReset().mockResolvedValue(INDEX);
  apiMocks.getProtocolDoc.mockReset().mockImplementation(async (key: string) => {
    if (key === ETH_KEY) return ETH_DOC;
    if (key === IP_KEY) return IP_DOC;
    if (key === FIG_KEY) return FIG_DOC;
    throw new Error('未找到协议文档: ' + key);
  });
  apiMocks.searchProtocolDocs.mockReset().mockResolvedValue([]);
  apiMocks.getDocFigure.mockReset().mockRejectedValue(new Error('figure missing'));
  apiMocks.importPcapFile.mockReset().mockResolvedValue(pcapResult());
  osMocks.selectFile.mockReset().mockResolvedValue('');
  osMocks.openExternalURL.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  toast.clear();
});

// ---------------------------------------------------------------------------
// P2-13 / P2-16 / P2-17 / P2-18 / search: PacketDocPanel
// ---------------------------------------------------------------------------

describe('PacketDocPanel document loading, errors and retries', () => {
  it('loads the index and renders a document opened from the catalog', async () => {
    const wrapper = mountPanel();
    await flushPromises();
    expect(apiMocks.getDocIndex).toHaveBeenCalledTimes(1);

    await openDocFromCatalog(wrapper, 'Ethernet II');

    expect(apiMocks.getProtocolDoc).toHaveBeenCalledWith(ETH_KEY);
    expect(wrapper.text()).toContain('Ethernet II intro');
    expect(wrapper.text()).toContain('Frame format');
    expect(wrapper.findAll('[role="tab"]')).toHaveLength(2);
    expect(wrapper.find('[data-testid="doc-load-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="doc-index-error"]').exists()).toBe(false);
  });

  it('maps anchors to sections while an anchor mapped to intro never blanks the active section', async () => {
    const wrapper = mountPanel();
    await flushPromises();
    await openDocFromCatalog(wrapper, 'Ethernet II');

    expect(wrapper.get('[role="tab"][data-state="active"]').text()).toBe('格式');

    // Anchor mapped to a real section switches the tab and renders that section.
    await wrapper.get('a[href="#details"]').trigger('click');
    await settle(30);
    expect(wrapper.text()).toContain('Field details');
    expect(wrapper.text()).not.toContain('Frame format');
    expect(wrapper.get('[role="tab"][data-state="active"]').text()).toBe('字段');

    // Anchor mapped to 'intro' (not a section id) must not blank the body.
    await wrapper.get('a[href="#intro"]').trigger('click');
    await settle(30);
    expect(wrapper.text()).toContain('Field details');
    expect(wrapper.text()).not.toContain('Frame format');
    expect(wrapper.get('[role="tab"][data-state="active"]').text()).toBe('字段');

    // Cross-document doc://key#anchor link loads the other doc and maps its anchor.
    await wrapper.get('a[href^="doc://"]').trigger('click');
    await settle(40);
    expect(apiMocks.getProtocolDoc).toHaveBeenCalledWith(IP_KEY);
    expect(wrapper.text()).toContain('IPv4 intro');
    expect(wrapper.text()).toContain('IPv4 field details');
    expect(wrapper.text()).not.toContain('IPv4 format');
    expect(wrapper.get('[role="tab"][data-state="active"]').text()).toBe('字段');
  });

  it('resets the doc body scroll to the top on section switches and cached document switches', async () => {
    const wrapper = mountPanel();
    await flushPromises();
    await openDocFromCatalog(wrapper, 'Ethernet II');

    const scroller = wrapper.get('[data-testid="doc-scroll"]').element as HTMLElement;
    scroller.scrollTop = 120;

    // Non-anchor section tab switch keeps the container mounted; scroll must reset.
    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[1]!.trigger('mousedown');
    await flushPromises();
    expect(wrapper.text()).toContain('Field details');
    expect(wrapper.get('[data-testid="doc-scroll"]').element).toBe(scroller);
    expect(scroller.scrollTop).toBe(0);

    // Load a second (uncached) doc, then switch back to the cached first doc.
    await openDocFromCatalog(wrapper, 'IPv4 报文格式');
    expect(wrapper.text()).toContain('IPv4 format');
    const secondScroller = wrapper.get('[data-testid="doc-scroll"]').element as HTMLElement;
    secondScroller.scrollTop = 80;

    await openDocFromCatalog(wrapper, 'Ethernet II');
    expect(wrapper.text()).toContain('Ethernet II intro');
    expect(wrapper.text()).toContain('Frame format');
    expect(apiMocks.getProtocolDoc).toHaveBeenCalledTimes(2);
    // Cached path: the same scroll container instance must be reused and reset.
    expect(wrapper.get('[data-testid="doc-scroll"]').element).toBe(secondScroller);
    expect(secondScroller.scrollTop).toBe(0);
  });

  it('shows a doc load error with a working retry and does not touch the index error state', async () => {
    apiMocks.getProtocolDoc.mockRejectedValueOnce(new Error('doc missing'));
    const wrapper = mountPanel();
    await flushPromises();
    await openDocFromCatalog(wrapper, 'Ethernet II');

    const errorBox = wrapper.get('[data-testid="doc-load-error"]');
    expect(errorBox.text()).toContain('协议文档加载失败：' + ETH_KEY);
    expect(wrapper.find('[data-testid="doc-index-error"]').exists()).toBe(false);

    await errorBox.get('button').trigger('click');
    await flushPromises();

    expect(apiMocks.getProtocolDoc).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain('Ethernet II intro');
    expect(wrapper.find('[data-testid="doc-load-error"]').exists()).toBe(false);
  });

  it('keeps search usable when the index failed and retries the index from the error banner', async () => {
    apiMocks.getDocIndex.mockRejectedValueOnce(new Error('index down'));
    apiMocks.searchProtocolDocs.mockResolvedValue([SEARCH_RESULT]);
    const wrapper = mountPanel();
    await flushPromises();

    const banner = wrapper.get('[data-testid="doc-index-error"]');
    expect(banner.text()).toContain('协议文档索引加载失败');
    // The index failure must not leak into docError and block the body.
    expect(wrapper.find('[data-testid="doc-load-error"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('协议文档');

    // Search still works while the local index is unavailable.
    await wrapper.get('input[aria-label="搜索协议文档"]').setValue('ipv4');
    await settle(300);
    await clickButtonContaining(wrapper, 'IPv4 报文格式');
    await flushPromises();
    expect(wrapper.text()).toContain('IPv4 format');

    // Explicit retry of the index from the banner.
    apiMocks.getDocIndex.mockResolvedValueOnce(INDEX);
    await wrapper.get('[data-testid="doc-index-error"] button').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="doc-index-error"]').exists()).toBe(false);

    await clickButton(wrapper, '目录');
    await flushPromises();
    expect(wrapper.text()).toContain('Ethernet II');
  });

  it('retries the index when the catalog opens and offers an explicit retry after another failure', async () => {
    apiMocks.getDocIndex.mockRejectedValue(new Error('index down'));
    const wrapper = mountPanel();
    await flushPromises();
    expect(wrapper.find('[data-testid="doc-index-error"]').exists()).toBe(true);

    await clickButton(wrapper, '目录');
    await flushPromises();
    // Opening the catalog retried automatically; the second failure is shown inline.
    expect(apiMocks.getDocIndex).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[data-testid="doc-catalog-index-error"]').text()).toContain('协议文档索引加载失败');

    apiMocks.getDocIndex.mockResolvedValue(INDEX);
    await wrapper.get('[data-testid="doc-catalog-index-error"] button').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="doc-catalog-index-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="doc-index-error"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Ethernet II');
  });

  it('loads an initial requestDocKey immediately and skips loading when it is absent', async () => {
    const withKey = mountPanel(ETH_KEY);
    await flushPromises();
    expect(apiMocks.getProtocolDoc).toHaveBeenCalledWith(ETH_KEY);
    expect(withKey.text()).toContain('Ethernet II intro');
    withKey.unmount();

    apiMocks.getProtocolDoc.mockClear();
    const withoutKey = mountPanel();
    await flushPromises();
    expect(apiMocks.getProtocolDoc).not.toHaveBeenCalled();
    expect(withoutKey.text()).toContain('协议文档');
  });
});

describe('PacketDocPanel search error handling', () => {
  it('opens a result, then surfaces a search failure and recovers on the next query', async () => {
    const wrapper = mountPanel();
    await flushPromises();

    apiMocks.searchProtocolDocs.mockResolvedValueOnce([SEARCH_RESULT]);
    const input = wrapper.get('input[aria-label="搜索协议文档"]');
    await input.setValue('ipv4');
    await settle(300);
    await clickButtonContaining(wrapper, 'IPv4 报文格式');
    await flushPromises();
    expect(wrapper.text()).toContain('IPv4 format');
    expect((wrapper.get('input[aria-label="搜索协议文档"]').element as HTMLInputElement).value).toBe('');

    apiMocks.searchProtocolDocs.mockRejectedValueOnce(new Error('search backend down'));
    await input.setValue('dns');
    await settle(300);

    const error = wrapper.get('[data-testid="doc-search-error"]');
    expect(error.text()).toContain('搜索协议文档失败');
    expect(findButton(wrapper, 'IPv4 报文格式')).toBeUndefined();

    // A new query clears the old error and results render again.
    apiMocks.searchProtocolDocs.mockResolvedValueOnce([SEARCH_RESULT]);
    await input.setValue('ipv4 again');
    await settle(300);
    expect(wrapper.find('[data-testid="doc-search-error"]').exists()).toBe(false);
    expect(findButton(wrapper, 'IPv4 报文格式')).toBeDefined();
  });

  it('clears the search error when the query is emptied', async () => {
    apiMocks.searchProtocolDocs.mockRejectedValueOnce(new Error('search backend down'));
    const wrapper = mountPanel();
    await flushPromises();

    const input = wrapper.get('input[aria-label="搜索协议文档"]');
    await input.setValue('dns');
    await settle(300);
    expect(wrapper.find('[data-testid="doc-search-error"]').exists()).toBe(true);

    await input.setValue('');
    await nextTick();
    expect(wrapper.find('[data-testid="doc-search-error"]').exists()).toBe(false);
  });
});

describe('PacketDocPanel figures and external links', () => {
  it('replaces a failed figure with a placeholder hint that cannot open the lightbox, while loaded figures still zoom', async () => {
    apiMocks.getDocFigure.mockImplementation(async (path: string) => {
      if (path === 'figure/arch.png') return PNG_DATA_URL;
      throw new Error('figure missing');
    });
    const wrapper = mountPanel();
    await flushPromises();
    await openDocFromCatalog(wrapper, '配图示例');
    await settle(30);

    expect(apiMocks.getDocFigure).toHaveBeenCalledWith('figure/arch.png');
    expect(apiMocks.getDocFigure).toHaveBeenCalledWith('figure/missing.png');

    // The failed figure never keeps a broken packet-figure:// URL in the DOM.
    const brokenImages = wrapper.findAll('img').filter((img) => (img.attributes('src') ?? '').startsWith('packet-figure://'));
    expect(brokenImages).toHaveLength(0);

    const fallback = wrapper.get('.doc-figure-fallback');
    expect(fallback.text()).toContain('配图加载失败：拓扑图');
    const placeholder = wrapper.get('[data-figure-placeholder]');
    expect(placeholder.attributes('src')).toBe(PLACEHOLDER_GIF);

    // Neither the hint text nor the placeholder image may open the zoom dialog.
    await wrapper.get('.doc-figure-fallback__text').trigger('click');
    await flushPromises();
    expect(wrapper.text()).not.toContain('报文配图');
    await placeholder.trigger('click');
    await flushPromises();
    expect(wrapper.text()).not.toContain('报文配图');

    // The successfully resolved figure is substituted and still opens the lightbox.
    const loaded = wrapper.get('img[alt="架构图"]');
    expect(loaded.attributes('src')).toBe(PNG_DATA_URL);
    await loaded.trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('报文配图');
    expect(wrapper.get('img[alt="协议报文配图"]').attributes('src')).toBe(PNG_DATA_URL);
  });

  it('swallows external-link IPC failures instead of leaving an unhandled rejection', async () => {
    osMocks.openExternalURL.mockRejectedValueOnce(new Error('browser unavailable'));
    const wrapper = mountPanel();
    await flushPromises();
    await openDocFromCatalog(wrapper, 'Ethernet II');

    await wrapper.get('a[href="https://example.com/spec"]').trigger('click');
    await settle(30);

    expect(osMocks.openExternalURL).toHaveBeenCalledWith('https://example.com/spec');
    // Handler survived: the document is still rendered and no rejection escaped.
    expect(wrapper.text()).toContain('Ethernet II intro');
  });
});

// ---------------------------------------------------------------------------
// P2-14: VirtualHexViewer returns to the top when rawHex changes
// ---------------------------------------------------------------------------

describe('VirtualHexViewer scroll reset', () => {
  it('scrolls back to the top when a new rawHex is displayed', async () => {
    const wrapper = mount(VirtualHexViewer, { props: { rawHex: 'AB'.repeat(64) } });
    await nextTick();

    const scroller = wrapper.get('[aria-label="十六进制字节视图"]').element as HTMLElement;
    scroller.scrollTop = 240;
    expect(scroller.scrollTop).toBe(240);

    await wrapper.setProps({ rawHex: 'CD'.repeat(64) });
    await nextTick();
    expect(scroller.scrollTop).toBe(0);
    expect(wrapper.text()).toContain('64 字节');
  });
});

// ---------------------------------------------------------------------------
// P2-21: ByteInspectorBar preview cap
// ---------------------------------------------------------------------------

describe('ByteInspectorBar preview limit', () => {
  it('caps the hex preview at 32 bytes while keeping the original length', () => {
    const rawHex = Array.from({ length: 100 }, (_, index) => index.toString(16).padStart(2, '0').toUpperCase()).join('');
    const wrapper = mount(ByteInspectorBar, { props: { rawHex, range: { offset: 0, length: 100 } } });

    const preview = wrapper.get('[data-testid="byte-inspector-hex"]').text();
    const tokens = preview.replace(' …', '').split(' ');
    expect(tokens).toHaveLength(32);
    expect(tokens[0]).toBe('00');
    expect(tokens[31]).toBe('1F');
    expect(preview.endsWith('…')).toBe(true);
    expect(preview).not.toContain('20');
    expect(preview).not.toContain('21');

    expect(wrapper.text()).toContain('长度 100');
    expect(wrapper.get('[data-testid="byte-inspector-truncated"]').text()).toContain('仅预览前 32 字节');
  });

  it('shows the full preview for short ranges without truncation hints', () => {
    const wrapper = mount(ByteInspectorBar, {
      props: { rawHex: '00A1B2C3D4E5F607', range: { offset: 1, length: 4 } },
    });

    expect(wrapper.get('[data-testid="byte-inspector-hex"]').text()).toBe('A1 B2 C3 D4');
    expect(wrapper.find('[data-testid="byte-inspector-truncated"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('长度 4');
    expect(wrapper.text()).not.toContain('…');
  });
});

// ---------------------------------------------------------------------------
// P2-15 / P2-18 / P2-22: PacketDecoder view behaviour
// ---------------------------------------------------------------------------

describe('PacketDecoder decode scheduler and PCAP/sample state', () => {
  it('debounces typed hex into a single decode', async () => {
    const wrapper = mountDecoder();
    await flushPromises();
    const textarea = wrapper.get('textarea[aria-label="报文十六进制输入"]');

    await textarea.setValue('00112233');
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(decodeCount()).toBe(0);

    await textarea.setValue(FRAME_1_HEX);
    await settle(150);

    expect(decodeCount()).toBe(1);
    expect(lastDecodeCall().hex).toBe(FRAME_1_HEX);
  });

  it('formatting hex cancels the pending debounce and decodes exactly once', async () => {
    const wrapper = mountDecoder();
    await flushPromises();
    const textarea = wrapper.get('textarea[aria-label="报文十六进制输入"]');

    await textarea.setValue('00 11 22 33');
    expect(decodeCount()).toBe(0);

    await clickButton(wrapper, '格式化');
    await settle(150);

    expect(decodeCount()).toBe(1);
    expect(lastDecodeCall().hex).toBe('00112233');
    expect((wrapper.get('textarea[aria-label="报文十六进制输入"]').element as HTMLTextAreaElement).value).toBe('00112233');
  });

  it('decodes the first imported PCAP frame once and each explicitly selected frame once', async () => {
    const frames = [pcapFrame(1, FRAME_1_HEX), pcapFrame(2, FRAME_2_HEX)];
    osMocks.selectFile.mockResolvedValue('C:\\captures\\demo.pcap');
    apiMocks.importPcapFile.mockResolvedValue(pcapResult({ totalFrames: 2, linkType: 1, frames }));

    const wrapper = mountDecoder();
    await flushPromises();

    await clickButton(wrapper, '导入 PCAP');
    await settle(120);

    expect(apiMocks.importPcapFile).toHaveBeenCalledWith('C:\\captures\\demo.pcap', 500, { notify: false });
    expect(decodeCount()).toBe(1);
    expect(lastDecodeCall().hex).toBe(FRAME_1_HEX);
    expect(lastDecodeCall().options).toEqual({ linkType: 1 });

    const strip = wrapper.findComponent(PcapFrameStrip);
    expect(strip.exists()).toBe(true);
    expect(strip.props('activeIndex')).toBe(1);

    strip.vm.$emit('select-frame', frames[1]!);
    await settle(150);

    expect(decodeCount()).toBe(2);
    expect(lastDecodeCall().hex).toBe(FRAME_2_HEX);
    expect(lastDecodeCall().options).toEqual({ linkType: 1 });
    expect(wrapper.findComponent(PcapFrameStrip).props('activeIndex')).toBe(2);
  });

  it('loading a sample decodes once and clears stale frame highlight and link type', async () => {
    const sample = SAMPLE_PACKETS.find((candidate) => candidate.startProtocol !== undefined);
    if (sample === undefined) throw new Error('expected a sample with an explicit startProtocol');
    const frame = pcapFrame(1, FRAME_1_HEX);
    osMocks.selectFile.mockResolvedValue('C:\\captures\\demo.pcap');
    apiMocks.importPcapFile.mockResolvedValue(pcapResult({ totalFrames: 1, frames: [frame] }));

    const wrapper = mountDecoder();
    await flushPromises();
    await clickButton(wrapper, '导入 PCAP');
    await settle(120);
    expect(decodeCount()).toBe(1);
    expect(wrapper.findComponent(PcapFrameStrip).props('activeIndex')).toBe(1);

    wrapper.findComponent(SampleLibraryDialog).vm.$emit('load', sample);
    await settle(150);

    expect(decodeCount()).toBe(2);
    const call = lastDecodeCall();
    expect(call.hex).toBe(sample.hex.toUpperCase());
    expect(call.options).toEqual({ startProtocol: sample.startProtocol });
    // Old PCAP frame must no longer be highlighted and its link type must be gone.
    expect(wrapper.findComponent(PcapFrameStrip).props('activeIndex')).toBeNull();
    expect(call.options?.linkType).toBeUndefined();
    expect(toast.items.value.some((item) => item.message.includes('已载入样例'))).toBe(true);
  });

  it('importing an empty PCAP clears frame highlight and link type without decoding', async () => {
    const sample = SAMPLE_PACKETS.find((candidate) => candidate.startProtocol !== undefined);
    if (sample === undefined) throw new Error('expected a sample with an explicit startProtocol');
    osMocks.selectFile
      .mockResolvedValueOnce('C:\\captures\\one.pcap')
      .mockResolvedValueOnce('C:\\captures\\empty.pcap');
    apiMocks.importPcapFile
      .mockResolvedValueOnce(pcapResult({ fileName: 'one.pcap', totalFrames: 1, frames: [pcapFrame(1, FRAME_1_HEX)] }))
      .mockResolvedValueOnce(pcapResult({ fileName: 'empty.pcap', totalFrames: 0, frames: [] }));

    const wrapper = mountDecoder();
    await flushPromises();
    await clickButton(wrapper, '导入 PCAP');
    await settle(120);
    expect(decodeCount()).toBe(1);

    // Sample load marks a frame-independent state; then the empty import must clear it.
    wrapper.findComponent(SampleLibraryDialog).vm.$emit('load', sample);
    await settle(150);
    expect(decodeCount()).toBe(2);

    await clickButton(wrapper, '导入 PCAP');
    await settle(120);
    expect(decodeCount()).toBe(2); // an empty capture must not decode anything
    expect(wrapper.findComponent(PcapFrameStrip).props('activeIndex')).toBeNull();
    expect(wrapper.text()).toContain('无帧数据');

    // Editing hex after the empty import must not resurrect the old link type or implicit protocol.
    await wrapper.get('textarea[aria-label="报文十六进制输入"]').setValue(FRAME_2_HEX);
    await settle(150);
    expect(decodeCount()).toBe(3);
    expect(lastDecodeCall().hex).toBe(FRAME_2_HEX);
    expect(lastDecodeCall().options).toEqual({});
  });

  it('closing a PCAP clears the link type for later decodes', async () => {
    osMocks.selectFile.mockResolvedValue('C:\\captures\\demo.pcap');
    apiMocks.importPcapFile.mockResolvedValue(pcapResult({ totalFrames: 1, frames: [pcapFrame(1, FRAME_1_HEX)] }));

    const wrapper = mountDecoder();
    await flushPromises();
    await clickButton(wrapper, '导入 PCAP');
    await settle(120);
    expect(lastDecodeCall().options).toEqual({ linkType: 1 });

    wrapper.findComponent(PcapFrameStrip).vm.$emit('close');
    await flushPromises();
    expect(wrapper.findComponent(PcapFrameStrip).exists()).toBe(false);

    // Changing Decode-As on the retained raw hex must decode without the stale link type.
    wrapper.findComponent(PacketInputBar).vm.$emit('update:startProtocol', 'ipv4');
    await settle(120);

    expect(decodeCount()).toBe(2);
    expect(lastDecodeCall().options).toEqual({ startProtocol: 'ipv4' });
    expect(lastDecodeCall().options?.linkType).toBeUndefined();
  });

  it('shows exactly one error toast when PCAP import fails, and none for a failed file picker', async () => {
    osMocks.selectFile.mockResolvedValue('C:\\captures\\bad.pcap');
    apiMocks.importPcapFile.mockRejectedValue(new Error('解析失败'));

    const wrapper = mountDecoder();
    await flushPromises();
    await clickButton(wrapper, '导入 PCAP');
    await settle(30);

    const errors = toast.items.value.filter((item) => item.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('PCAP 导入失败：解析失败');
    expect(apiMocks.importPcapFile).toHaveBeenCalledWith('C:\\captures\\bad.pcap', 500, { notify: false });

    // selectFile() rejects through invoke() in the real app (which toasts); the
    // view must not add a second toast or call the importer.
    toast.clear();
    apiMocks.importPcapFile.mockClear();
    osMocks.selectFile.mockRejectedValueOnce(new Error('dialog failed'));
    await clickButton(wrapper, '导入 PCAP');
    await settle(30);

    expect(apiMocks.importPcapFile).not.toHaveBeenCalled();
    expect(toast.items.value.filter((item) => item.type === 'error')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// P2-24: router catch-all
// ---------------------------------------------------------------------------

describe('router catch-all', () => {
  it('registers a catch-all redirect to the default page as the final route', () => {
    const catchAll = routes.find((route) => route.path === '/:pathMatch(.*)*');
    expect(catchAll).toBeDefined();
    expect(catchAll?.redirect).toBe('/devices');
    expect(routes[routes.length - 1]).toBe(catchAll);
  });

  it('redirects an unknown path to the Devices route so the sidebar stays consistent', async () => {
    const testRoutes: RouteRecordRaw[] = routes.map((route) => {
      if (route.path !== '/devices') return route;
      return { path: route.path, name: 'Devices', component: { template: '<div />' } };
    });
    const testRouter = createRouter({ history: createMemoryHistory(), routes: testRoutes });
    await testRouter.push('/definitely/not/a/real/page');
    expect(testRouter.currentRoute.value.path).toBe('/devices');
    expect(testRouter.currentRoute.value.name).toBe('Devices');
  });
});
