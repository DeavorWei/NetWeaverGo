import { describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { sanitizeDocHtml, extractFigurePaths } from '../utils/sanitizeDocHtml';
import { resolveDocKeyForLayer } from '../utils/docFallback';
import { SAMPLE_PACKETS, SAMPLE_CATEGORIES, getSampleByDocKey } from '../data/samples';
import type { ParsedLayer } from '../engine';
import PacketDecoder from '@/views/Tools/PacketDecoder.vue';

vi.mock('@/shared/api/packetDecoder', () => ({
  getDocIndex: vi.fn().mockResolvedValue({
    totalDocs: 1,
    tree: [
      {
        key: 'cd_feature_eth_II',
        id: 'cd_feature_eth_II',
        url: 'message/cd_feature_eth_II.html',
        title: 'Ethernet II',
        category: 'Link',
        parentTitle: '',
      },
    ],
    flatList: [
      {
        key: 'cd_feature_eth_II',
        id: 'cd_feature_eth_II',
        url: 'message/cd_feature_eth_II.html',
        title: 'Ethernet II',
        category: 'Link',
        parentTitle: '',
      },
    ],
  }),
  getProtocolDoc: vi.fn().mockResolvedValue({
    key: 'cd_feature_eth_II',
    id: 'cd_feature_eth_II',
    url: 'message/cd_feature_eth_II.html',
    title: 'Ethernet II',
    category: 'Link',
    parentTitle: '',
    description: 'Ethernet II frame format',
    introHtml: '<p>Ethernet II intro</p>',
    sections: [{ id: 'sec1', title: '格式', html: '<p>Frame format</p>' }],
    anchorSectionMap: {},
  }),
  searchProtocolDocs: vi.fn().mockResolvedValue([]),
  getDocFigure: vi.fn().mockResolvedValue(''),
  importPcapFile: vi.fn().mockResolvedValue({
    fileName: 'test.pcap',
    format: 'pcap',
    linkType: 1,
    linkTypeName: 'Ethernet',
    totalFrames: 0,
    truncated: false,
    frames: [],
  }),
}));

vi.mock('@/shared/api/os', () => ({
  selectFile: vi.fn().mockResolvedValue(''),
  openExternalURL: vi.fn().mockResolvedValue(undefined),
}));

describe('Phase 2 HTML sanitizer', () => {
  it('strips active content, event handlers, inline styles, and unsafe URLs', () => {
    const dirty = [
      '<div style="color:red" onclick="alert(1)">',
      '<script>evil()</script>',
      '<iframe src="https://evil.test"></iframe>',
      '<a href="javascript:alert(1)">bad</a>',
      '<a href="https://example.com" target="_blank">good</a>',
      '<a href="doc://cd_feature_eth_II#sec1">internal</a>',
      '<img src="data:image/svg+xml,<svg/>" onerror="alert(2)">',
      '<img src="packet-figure://figure/arch.png" usemap="#archmap" alt="Architecture">',
      '<map name="archmap"><area shape="rect" coords="0,0,10,10" href="doc://cd_feature_ip_message_format"></map>',
      '<template><img src="x" onerror="alert(3)"><script>alert(3)</script></template>',
      '<noscript><img src="x" onerror="alert(4)"></noscript>',
      '</div>',
    ].join('');

    const clean = sanitizeDocHtml(dirty);
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('<iframe');
    expect(clean).not.toContain('onclick');
    expect(clean).not.toContain('onerror');
    expect(clean).not.toContain('style=');
    expect(clean).not.toContain('javascript:');
    expect(clean).not.toContain('data:image');
    expect(clean).not.toContain('<template');
    expect(clean).not.toContain('<noscript');
    expect(clean).toContain('href="https://example.com"');
    expect(clean).toContain('href="doc://cd_feature_eth_II#sec1"');
    expect(clean).toContain('src="packet-figure://figure/arch.png"');
    expect(clean).toContain('usemap="#archmap"');
    expect(clean).toContain('<map name="archmap">');
    expect(clean).toContain('coords="0,0,10,10"');
  });

  it('extracts unique packet-figure paths', () => {
    const html = '<img src="packet-figure://figure/a.png"><img src="packet-figure://figure/a.png"><img src="packet-figure://image/b.jpg">';
    expect(extractFigurePaths(html)).toEqual(['figure/a.png', 'image/b.jpg']);
  });

  it('unwraps deeply nested formatting tags linearly and strips malformed doc: hrefs', () => {
    const nested = '<font>'.repeat(40) + '<a href="doc:missing-slashes">x</a><span>ok</span>' + '</font>'.repeat(40);
    const clean = sanitizeDocHtml(nested);
    expect(clean).toContain('<span>ok</span>');
    expect(clean).not.toContain('<font');
    expect(clean).not.toContain('doc:missing-slashes');
  });
});

describe('Phase 2 docFallback & curated sample library', () => {
  it('prefers explicit layer.docKey and uses exact fallback lookup', () => {
    const explicit: ParsedLayer = {
      id: '1', protocol: 'ICMP', layerCategory: 'Network', summary: '', headerLength: 8, offset: 0, length: 8, fields: [],
      docKey: 'cd_feature_icmp_message_echo',
    };
    expect(resolveDocKeyForLayer(explicit)).toBe('cd_feature_icmp_message_echo');

    const fallback: ParsedLayer = {
      id: '2', protocol: 'IPv4', layerCategory: 'Network', summary: '', headerLength: 20, offset: 0, length: 20, fields: [],
    };
    expect(resolveDocKeyForLayer(fallback)).toBe('cd_feature_ip_message_format');

    const unknown: ParsedLayer = {
      id: '3', protocol: 'CustomUnknownProto', layerCategory: 'Payload', summary: '', headerLength: 4, offset: 0, length: 4, fields: [],
    };
    expect(resolveDocKeyForLayer(unknown)).toBeNull();
  });

  it('contains 160 unique valid hex samples with docKey lookups', () => {
    expect(SAMPLE_PACKETS.length).toBeGreaterThanOrEqual(150);
    expect(SAMPLE_CATEGORIES.length).toBeGreaterThanOrEqual(5);
    const ids = new Set<string>();
    for (const s of SAMPLE_PACKETS) {
      expect(ids.has(s.id), `duplicate sample id ${s.id}`).toBe(false);
      ids.add(s.id);
      const clean = s.hex.replace(/\s+/g, '');
      expect(clean.length, `sample ${s.id} empty`).toBeGreaterThan(0);
      expect(clean.length % 2, `sample ${s.id} odd hex`).toBe(0);
      expect(/^[0-9a-fA-F]+$/.test(clean), `sample ${s.id} non-hex`).toBe(true);
    }
    expect(getSampleByDocKey('cd_feature_eth_II')).toBeDefined();
  });
});

describe('Phase 2 PacketDecoder view integration', () => {
  it('mounts cleanly and renders PageHeader with PacketDecoder title', async () => {
    const wrapper = mount(PacketDecoder);
    await flushPromises();
    expect(wrapper.text()).toContain('报文解码');
    wrapper.unmount();
  });

  it('opens a protocol doc from the catalog using the real DocIndex/ProtocolDoc shape', async () => {
    const wrapper = mount(PacketDecoder, {
      global: { stubs: { DialogPortal: { template: '<div><slot /></div>' } } },
    });
    await flushPromises();

    const catalogButton = wrapper.findAll('button').find((button) => button.text().trim() === '目录');
    expect(catalogButton, 'catalog button').toBeDefined();
    await catalogButton!.trigger('click');
    await flushPromises();

    const ethButton = wrapper.findAll('button').find((button) => button.text().trim() === 'Ethernet II');
    expect(ethButton, 'Ethernet II catalog entry').toBeDefined();
    await ethButton!.trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('Ethernet II intro');
    expect(wrapper.text()).toContain('Frame format');
    expect(wrapper.find('[data-testid="doc-load-error"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
