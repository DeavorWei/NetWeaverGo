<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { createModuleLogger } from '@/utils/logger';

const log = createModuleLogger('PacketDocPanel');
import { Library, ListTree, LoaderCircle, Search, X } from '@lucide/vue';
import { Badge, Button, Dialog, EmptyState, Input, Tabs, Tooltip } from '@/shared/components/ui';
import {
  getDocFigure,
  getDocIndex,
  getProtocolDoc,
  searchProtocolDocs,
  type DocIndex,
  type DocNavNode,
  type DocSearchResult,
  type ProtocolDoc,
} from '@/shared/api/packetDecoder';
import { openExternalURL } from '@/shared/api/os';
import type { ParsedLayer } from '@/features/packet-decoder/engine';
import { resolveDocKeyForLayer } from '@/features/packet-decoder/utils/docFallback';
import { extractFigurePaths, sanitizeDocHtml } from '@/features/packet-decoder/utils/sanitizeDocHtml';
import { getSampleByDocKey } from '@/features/packet-decoder/data/samples';
import DocCatalogTree from './DocCatalogTree.vue';

const props = withDefaults(defineProps<{
  layers?: ParsedLayer[];
  requestDocKey?: string | null;
}>(), {
  layers: () => [],
  requestDocKey: null,
});

const emit = defineEmits<{ 'load-sample': [hex: string, startProtocol?: string] }>();

// ---------- on-demand caches (zero 4MB JSON in the frontend bundle) ----------
const indexCache = new Map<string, DocNavNode>();
const docCache = new Map<string, ProtocolDoc>();
const figureCache = new Map<string, string>();
const figureUrls = ref(new Map<string, string>());
const parentOf = new Map<string, string>();

const index = shallowRef<DocIndex | null>(null);
const indexLoading = ref(false);
const indexError = ref('');
const activeKey = ref<string | null>(null);
const activeDoc = shallowRef<ProtocolDoc | null>(null);
const docLoading = ref(false);
const docError = ref('');
const activeSectionId = ref('');
const catalogOpen = ref(false);
const zoomSrc = ref('');

// ---------- index ----------
onMounted(() => {
  void loadIndex();
});

async function loadIndex(): Promise<void> {
  if (indexLoading.value) return;
  indexLoading.value = true;
  indexError.value = '';
  try {
    const loaded = await getDocIndex();
    parentOf.clear();
    indexCache.clear();
    const walk = (nodes: readonly DocNavNode[], parent: string | null): void => {
      for (const node of nodes) {
        indexCache.set(node.key, node);
        if (parent !== null) parentOf.set(node.key, parent);
        if (node.children) walk(node.children, node.key);
      }
    };
    walk(loaded.tree ?? [], null);
    index.value = loaded;
  } catch {
    indexError.value = '协议文档索引加载失败';
  } finally {
    indexLoading.value = false;
  }
}

// ---------- doc loading ----------
let loadSeq = 0;

async function loadDoc(key: string, anchor?: string): Promise<void> {
  if (key === '') return;
  const seq = ++loadSeq;
  const cached = docCache.get(key);
  if (cached) {
    docError.value = '';
    docLoading.value = false;
    applyDoc(cached, anchor);
    return;
  }
  activeKey.value = key;
  docLoading.value = true;
  docError.value = '';
  try {
    const doc = await getProtocolDoc(key);
    docCache.set(key, doc);
    if (seq !== loadSeq) return;
    applyDoc(doc, anchor);
  } catch {
    if (seq !== loadSeq) return;
    docError.value = '协议文档加载失败：' + key;
    activeDoc.value = null;
    activeSectionId.value = '';
  } finally {
    if (seq === loadSeq) {
      docLoading.value = false;
    }
  }
}

function applyDoc(doc: ProtocolDoc, anchor?: string): void {
  docError.value = '';
  activeKey.value = doc.key;
  activeDoc.value = doc;
  const anchored = anchor === undefined ? undefined : doc.anchorSectionMap[anchor];
  // 'intro' is not a section id: intro HTML is always rendered above the tabs,
  // so an anchor mapped to 'intro' must not blank out the active section.
  if (anchored !== undefined && anchored !== 'intro' && hasSection(doc, anchored)) {
    activeSectionId.value = anchored;
  } else {
    activeSectionId.value = doc.sections[0]?.id ?? '';
  }
}

function hasSection(doc: ProtocolDoc, sectionId: string): boolean {
  return doc.sections.some((section) => section.id === sectionId);
}

watch(() => props.requestDocKey, (key) => {
  if (key) void loadDoc(key);
}, { immediate: true });

// ---------- layer pills ----------
const layerPills = computed(() => {
  const seen = new Set<string>();
  const pills: { key: string; label: string }[] = [];
  for (const layer of props.layers) {
    const docKey = resolveDocKeyForLayer(layer);
    if (docKey === null || seen.has(docKey)) continue;
    seen.add(docKey);
    pills.push({ key: docKey, label: layer.protocol });
  }
  return pills;
});

// ---------- sibling subtopics (untruncated) ----------
const siblings = computed<DocNavNode[]>(() => {
  if (activeKey.value === null) return [];
  const parentKey = parentOf.get(activeKey.value);
  if (parentKey === undefined) {
    const roots = index.value?.tree ?? [];
    return roots;
  }
  const parent = indexCache.get(parentKey);
  return parent?.children ?? [];
});

// ---------- sections ----------
const sectionTabs = computed(() => {
  const doc = activeDoc.value;
  if (doc === null) return [];
  return doc.sections.map((section) => ({ value: section.id, label: section.title }));
});

const activeHtml = computed(() => {
  const doc = activeDoc.value;
  if (doc === null) return '';
  if (doc.sections.length === 0) return '';
  return doc.sections.find((section) => section.id === activeSectionId.value)?.html ?? '';
});

const sanitizedIntroHtml = computed(() => {
  const intro = activeDoc.value?.introHtml ?? '';
  return intro === '' ? '' : sanitizeDocHtml(intro);
});
const sanitizedHtml = computed(() => sanitizeDocHtml(activeHtml.value));

const SAFE_FIGURE_DATA_URL_RE = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i;
const PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

// ---------- lazy figures ----------
watch([sanitizedIntroHtml, sanitizedHtml, index], () => {
  void loadFigures(sanitizedIntroHtml.value + '\n' + sanitizedHtml.value);
});

async function loadFigures(html: string): Promise<void> {
  for (const path of extractFigurePaths(html)) {
    if (figureCache.has(path)) continue;
    figureCache.set(path, '');
    try {
      const dataUrl = (await getDocFigure(path)).trim();
      if (SAFE_FIGURE_DATA_URL_RE.test(dataUrl) && dataUrl !== PLACEHOLDER) {
        figureCache.set(path, dataUrl);
      } else {
        if (dataUrl !== '' && dataUrl !== PLACEHOLDER) {
          log.warn(`协议文档配图未通过安全 URL 校验，已替换为占位图: path=${path}`);
        }
        figureCache.set(path, PLACEHOLDER);
      }
    } catch {
      figureCache.set(path, PLACEHOLDER);
    }
    // Publish after each figure so resolved images never wait on a slow/failed sibling.
    figureUrls.value = new Map(figureCache);
  }
  figureUrls.value = new Map(figureCache);
}

interface FigureDocument { createElement(tagName: string): HTMLElement }
type MapImage = Element & {
  naturalWidth: number;
  naturalHeight: number;
  clientWidth: number;
  clientHeight: number;
};

/** Build the inline fallback entirely with DOM APIs so untrusted alt text can never become markup. */
function buildFigureFallback(doc: FigureDocument, img: Element): HTMLElement {
  const alt = (img.getAttribute('alt') ?? '').trim();
  const label = alt === '' ? '配图加载失败' : '配图加载失败：' + alt;
  const fallback = doc.createElement('span');
  fallback.setAttribute('class', 'doc-figure-fallback');
  fallback.setAttribute('role', 'img');
  fallback.setAttribute('aria-label', label);
  const placeholder = doc.createElement('img');
  placeholder.setAttribute('src', PLACEHOLDER);
  placeholder.setAttribute('alt', '');
  placeholder.setAttribute('aria-hidden', 'true');
  placeholder.setAttribute('data-figure-placeholder', 'true');
  const text = doc.createElement('span');
  text.setAttribute('class', 'doc-figure-fallback__text');
  text.textContent = label;
  fallback.appendChild(placeholder);
  fallback.appendChild(text);
  return fallback;
}

function substituteFigures(html: string): string {
  if (html === '') return '';
  const doc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html');
  const images = Array.from(doc.body.querySelectorAll<Element>('img[src^="packet-figure://"]'));
  for (const img of images) {
    const src = img.getAttribute('src') ?? '';
    const path = src.slice('packet-figure://'.length);
    const url = figureUrls.value.get(path);
    if (url === undefined || url === '') continue;
    if (SAFE_FIGURE_DATA_URL_RE.test(url) && url !== PLACEHOLDER) {
      img.setAttribute('src', url);
      continue;
    }
    if (url === PLACEHOLDER) {
      const parent = img.parentNode;
      if (parent !== null) parent.replaceChild(buildFigureFallback(doc, img), img);
    }
  }
  return doc.body.innerHTML;
}

const renderedIntroHtml = computed(() => substituteFigures(sanitizedIntroHtml.value));
const renderedHtml = computed(() => substituteFigures(sanitizedHtml.value));

const docBodyContainer = ref<HTMLElement | null>(null);

// ---------- image-map hotspots (scale <area coords> with the rendered figure) ----------
interface AreaMapBinding { img: MapImage; onLoad: () => void }
let areaMapBindings: AreaMapBinding[] = [];
let areaMapObserver: ResizeObserver | null = null;

function parseAreaCoords(coords: string): number[] {
  if (coords.trim() === '') return [];
  return coords.split(/[\s,]+/).filter((part) => part !== '').map((part) => Number(part)).filter((value) => Number.isFinite(value));
}

function scaleAreaCoords(shape: string, original: readonly number[], scaleX: number, scaleY: number): string {
  const round = (value: number): number => Math.round(value);
  if (shape === 'circle') {
    const out: number[] = [];
    for (let i = 0; i + 2 < original.length; i += 3) {
      const cx = original[i];
      const cy = original[i + 1];
      const r = original[i + 2];
      if (cx === undefined || cy === undefined || r === undefined) break;
      out.push(round(cx * scaleX), round(cy * scaleY), round(r * ((scaleX + scaleY) / 2)));
    }
    return out.join(',');
  }
  const out: number[] = [];
  for (let i = 0; i + 1 < original.length; i += 2) {
    const x = original[i];
    const y = original[i + 1];
    if (x === undefined || y === undefined) break;
    out.push(round(x * scaleX), round(y * scaleY));
  }
  return out.join(',');
}

function syncAreaMap(img: MapImage, root: HTMLElement): void {
  const usemap = img.getAttribute('usemap');
  if (usemap === null || !usemap.startsWith('#') || usemap.length < 2) return;
  const mapName = usemap.slice(1);
  // The sanitizer restricts usemap names to [A-Za-z0-9_.:-], so embedding the
  // name in an attribute selector cannot break out of the quoted value.
  if (!/^[A-Za-z0-9_.:-]+$/.test(mapName)) return;
  const selector = 'map[name="' + mapName + '"]';
  const mapEl = root.querySelector(selector) ?? document.querySelector(selector);
  if (mapEl === null) return;
  const naturalWidth = img.naturalWidth;
  const naturalHeight = img.naturalHeight;
  const clientWidth = img.clientWidth;
  const clientHeight = img.clientHeight;
  const widthScale = naturalWidth > 0 && clientWidth > 0 ? clientWidth / naturalWidth : null;
  const heightScale = naturalHeight > 0 && clientHeight > 0 ? clientHeight / naturalHeight : null;
  const scalable = widthScale !== null || heightScale !== null;
  const scaleX = widthScale ?? heightScale ?? 1;
  const scaleY = heightScale ?? scaleX;
  for (const area of Array.from(mapEl.querySelectorAll('area'))) {
    const stored = area.getAttribute('data-orig-coords');
    const original = stored ?? area.getAttribute('coords') ?? '';
    if (stored === null) area.setAttribute('data-orig-coords', original);
    if (!scalable) {
      area.setAttribute('coords', original);
      continue;
    }
    const parsed = parseAreaCoords(original);
    if (parsed.length === 0) continue;
    const shape = (area.getAttribute('shape') ?? 'rect').toLowerCase();
    const scaled = scaleAreaCoords(shape, parsed, scaleX, scaleY);
    if (scaled !== '') area.setAttribute('coords', scaled);
  }
}

function teardownAreaMaps(): void {
  for (const binding of areaMapBindings) {
    binding.img.removeEventListener('load', binding.onLoad);
  }
  areaMapBindings = [];
  if (areaMapObserver !== null) {
    areaMapObserver.disconnect();
    areaMapObserver = null;
  }
}

function setupAreaMaps(): void {
  teardownAreaMaps();
  const root = docBodyContainer.value;
  if (root === null) return;
  const images = Array.from(root.querySelectorAll<MapImage>('img[usemap]'));
  if (images.length === 0) return;
  const observer = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver((entries) => {
      for (const entry of entries) {
        const target = entry.target;
        if (target.tagName === 'IMG') syncAreaMap(target as unknown as MapImage, root);
      }
    })
    : null;
  areaMapObserver = observer;
  for (const img of images) {
    const onLoad = (): void => { syncAreaMap(img, root); };
    img.addEventListener('load', onLoad);
    areaMapBindings.push({ img, onLoad });
    observer?.observe(img);
    syncAreaMap(img, root);
  }
}

// Re-bind after v-html updates so figures/maps rendered in either intro or a section get scaled.
// While another doc is loading the body DOM is replaced by the loading panel, so tear the
// observers down; reopening a cached doc then rebinds them as soon as docLoading turns false.
watch([activeDoc, activeSectionId, renderedIntroHtml, renderedHtml, docLoading], () => {
  if (docLoading.value) {
    teardownAreaMaps();
    return;
  }
  void nextTick(setupAreaMaps);
}, { flush: 'post' });

// ---------- smart click handling ----------
async function onContentClick(event: MouseEvent): Promise<void> {
  const target = event.target as Element | null;
  if (target === null) return;
  // 1) links & image-map <area> hotspots take priority before image lightbox
  const anchorEl = target.closest('a, area');
  if (anchorEl !== null) {
    const href = anchorEl.getAttribute('href')?.trim() ?? '';
    if (href === '') return;
    // external links always go to the system browser
    if (/^https?:\/\//i.test(href)) {
      event.preventDefault();
      try {
        await openExternalURL(href);
      } catch {
        // IPC failures are already surfaced by invoke()'s toast; never let the
        // click handler reject (it is invoked via `void onContentClick`).
      }
      return;
    }
    // cross-document links doc://key[#anchor]
    if (/^doc:\/\//i.test(href)) {
      event.preventDefault();
      const rest = href.slice('doc://'.length);
      const hashIndex = rest.indexOf('#');
      const key = hashIndex >= 0 ? rest.slice(0, hashIndex) : rest;
      const anchor = hashIndex >= 0 ? rest.slice(hashIndex + 1) : undefined;
      await loadDoc(key, anchor);
      if (anchor !== undefined) await scrollToAnchor(anchor);
      return;
    }
    // in-document anchors
    if (href.startsWith('#')) {
      event.preventDefault();
      const anchor = href.slice(1);
      const doc = activeDoc.value;
      const sectionId = doc === null ? undefined : doc.anchorSectionMap[anchor];
      if (doc !== null && sectionId !== undefined && sectionId !== 'intro' && hasSection(doc, sectionId)) {
        activeSectionId.value = sectionId;
      }
      await scrollToAnchor(anchor);
      return;
    }
    // block any other unexpected navigation inside the WebView
    event.preventDefault();
    return;
  }
  // 2) lightbox for resolved figures
  const img = target.closest('img');
  if (img !== null) {
    const src = img.getAttribute('src') ?? '';
    if (SAFE_FIGURE_DATA_URL_RE.test(src) && src !== PLACEHOLDER) {
      zoomSrc.value = src;
    }
  }
}

async function scrollToAnchor(anchor: string): Promise<void> {
  await nextTick();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const root = docBodyContainer.value;
  if (root === null) return;
  try {
    const el = root.querySelector('[id="' + CSS.escape(anchor) + '"], [name="' + CSS.escape(anchor) + '"]');
    el?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  } catch {
    // Malformed anchors must not reject the delegated content click handler.
  }
}

// Switching documents (including cached ones) or non-anchor section tabs keeps
// the previous scroll offset on the persistent container; reset it. Anchor
// jumps are the exception: scrollToAnchor() owns the final position.
watch([activeDoc, activeSectionId], () => {
  const container = docBodyContainer.value;
  if (container !== null) container.scrollTop = 0;
}, { flush: 'post' });

// ---------- search dropdown ----------
const searchQuery = ref('');
const searchResults = ref<DocSearchResult[]>([]);
const searchOpen = ref(false);
const searchBusy = ref(false);
const searchError = ref('');
const searchBox = ref<HTMLElement | null>(null);
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchSeq = 0;

function onDocumentPointerDown(event: PointerEvent): void {
  if (!searchOpen.value) return;
  const target = event.target;
  if (target instanceof Node && searchBox.value?.contains(target) === true) return;
  searchOpen.value = false;
}

onUnmounted(() => {
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  teardownAreaMaps();
  document.removeEventListener('pointerdown', onDocumentPointerDown, true);
});

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
});

watch(searchQuery, (value) => {
  if (searchTimer !== null) clearTimeout(searchTimer);
  const q = value.trim();
  searchError.value = '';
  if (q === '') {
    searchSeq++;
    searchBusy.value = false;
    searchResults.value = [];
    searchOpen.value = false;
    return;
  }
  searchTimer = setTimeout(() => {
    searchTimer = null;
    void runSearch(q);
  }, 250);
});

async function runSearch(q: string): Promise<void> {
  const seq = ++searchSeq;
  searchBusy.value = true;
  searchError.value = '';
  try {
    const results = await searchProtocolDocs(q, 30);
    if (seq !== searchSeq || searchQuery.value.trim() !== q) return;
    searchResults.value = results;
    searchOpen.value = true;
  } catch {
    if (seq !== searchSeq || searchQuery.value.trim() !== q) return;
    searchResults.value = [];
    searchError.value = '搜索协议文档失败，请稍后重试';
    searchOpen.value = true;
  } finally {
    if (seq === searchSeq) searchBusy.value = false;
  }
}

function selectResult(key: string): void {
  searchOpen.value = false;
  searchError.value = '';
  searchQuery.value = '';
  void loadDoc(key);
}

// ---------- sample loading ----------
const hasSample = computed(() => {
  const doc = activeDoc.value;
  if (doc === null) return false;
  return getSampleByDocKey(doc.key) !== undefined || (doc.sampleHex ?? '') !== '';
});

function loadSample(): void {
  const doc = activeDoc.value;
  if (doc === null) return;
  const sample = getSampleByDocKey(doc.key);
  if (sample !== undefined) {
    emit('load-sample', sample.hex, sample.startProtocol);
    return;
  }
  const docSample = doc.sampleHex ?? '';
  if (docSample !== '') emit('load-sample', docSample);
}

function openCatalog(): void {
  catalogOpen.value = true;
  // A failed initial index load must not leave the catalog stuck on "loading";
  // opening it retries automatically and still offers the explicit retry button.
  if (index.value === null && !indexLoading.value) void loadIndex();
}

function retryDoc(): void {
  if (activeKey.value !== null) void loadDoc(activeKey.value);
}

function onCatalogOpen(key: string): void {
  catalogOpen.value = false;
  void loadDoc(key);
}

function clearDoc(): void {
  // Invalidate any in-flight load so a late response cannot reopen the closed doc.
  loadSeq++;
  docLoading.value = false;
  docError.value = '';
  activeKey.value = null;
  activeDoc.value = null;
  activeSectionId.value = '';
}

defineExpose({
  openDoc: (key: string): void => {
    void loadDoc(key);
  },
});
</script>

<template>
  <section class="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
    <!-- top bar -->
    <header class="relative flex shrink-0 flex-wrap items-center gap-2 border-b border-border/80 px-3 py-2">
      <div ref="searchBox" class="relative min-w-0 flex-1 sm:max-w-sm" @keydown.esc="searchOpen = false">
        <Input v-model="searchQuery" size="sm" clearable placeholder="搜索协议文档…" aria-label="搜索协议文档">
          <template #prefix><LoaderCircle v-if="searchBusy" class="size-3.5 animate-spin" aria-hidden="true" /><Search v-else class="size-3.5" aria-hidden="true" /></template>
        </Input>
        <div
          v-if="searchOpen && (searchResults.length > 0 || searchError !== '')"
          class="scrollbar-custom absolute left-0 right-0 top-full z-30 mt-1 max-h-64 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-md"
        >
          <p v-if="searchError !== ''" role="alert" data-testid="doc-search-error" class="px-2 py-1.5 text-xs text-destructive">{{ searchError }}</p>
          <button
            v-for="result in searchResults"
            :key="result.key"
            type="button"
            class="flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-bg-hover focus-visible:bg-bg-hover"
            @click="selectResult(result.key)"
          >
            <span class="flex w-full items-center gap-2">
              <span class="truncate text-[13px] text-foreground">{{ result.title }}</span>
              <Badge variant="outline" size="sm">{{ result.category }}</Badge>
            </span>
            <span v-if="result.parentTitle" class="truncate text-[11px] text-muted-foreground">{{ result.parentTitle }}</span>
          </button>
        </div>
      </div>
      <Button variant="outline" size="sm" title="文档目录树" @click="openCatalog">
        <ListTree aria-hidden="true" />目录
      </Button>
      <Tooltip :content="hasSample ? '载入该协议的样例报文' : '该文档没有关联样例'">
        <Button variant="outline" size="sm" :disabled="!hasSample" @click="loadSample">
          <Library aria-hidden="true" />载入示例
        </Button>
      </Tooltip>
      <Button v-if="activeDoc !== null" variant="ghost" size="icon" title="关闭文档" aria-label="关闭文档" @click="clearDoc">
        <X aria-hidden="true" />
      </Button>
    </header>

    <!-- index failure: kept separate from doc load errors and never blocks search/doc rendering -->
    <div
      v-if="indexError !== '' && index === null"
      role="alert"
      data-testid="doc-index-error"
      class="flex shrink-0 items-center gap-2 border-b border-border/80 bg-destructive/5 px-3 py-1.5 text-xs text-destructive"
    >
      <span class="min-w-0 flex-1 truncate">{{ indexError }}</span>
      <Button variant="ghost" size="sm" :loading="indexLoading" @click="void loadIndex()">重试</Button>
    </div>

    <!-- layer pills -->
    <div v-if="layerPills.length > 0" class="scrollbar-custom flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/80 px-3 py-1.5">
      <span class="shrink-0 text-[11px] text-muted-foreground">解码层：</span>
      <button
        v-for="pill in layerPills"
        :key="pill.key"
        type="button"
        class="shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40"
        :class="activeKey === pill.key ? 'border-accent bg-accent-bg text-accent' : 'border-border text-text-secondary hover:bg-bg-hover'"
        @click="void loadDoc(pill.key)"
      >{{ pill.label }}</button>
    </div>

    <!-- sibling subtopics -->
    <div v-if="siblings.length > 1" class="scrollbar-custom flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/80 px-3 py-1.5">
      <span class="shrink-0 text-[11px] text-muted-foreground">同章节：</span>
      <button
        v-for="sibling in siblings"
        :key="sibling.key"
        type="button"
        class="shrink-0 rounded-md px-2 py-0.5 text-[11px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40"
        :class="activeKey === sibling.key ? 'bg-accent-bg font-medium text-accent' : 'text-text-secondary hover:bg-bg-hover'"
        @click="void loadDoc(sibling.key)"
      >{{ sibling.title }}</button>
    </div>

    <!-- body -->
    <div v-if="docLoading" class="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
      <LoaderCircle class="size-4 animate-spin" aria-hidden="true" />加载文档中…
    </div>
    <div
      v-else-if="docError !== ''"
      role="alert"
      data-testid="doc-load-error"
      class="flex flex-1 flex-col items-center justify-center gap-2 text-sm text-destructive"
    >
      <span>{{ docError }}</span>
      <Button variant="outline" size="sm" :disabled="activeKey === null" @click="retryDoc">重试</Button>
    </div>
    <EmptyState
      v-else-if="activeDoc === null"
      title="协议文档"
      description="解码后点击协议层的「文档」入口，或使用上方搜索与目录浏览全量协议文档"
    />
    <template v-else>
      <div ref="docBodyContainer" data-testid="doc-scroll" class="scrollbar-custom min-h-0 flex-1 overflow-y-auto px-4 py-3">
        <!-- intro rendered above section tabs -->
        <div
          v-if="renderedIntroHtml !== ''"
          class="doc-body mb-3"
          @click="void onContentClick($event)"
        >
          <div class="doc-panel__intro" v-html="renderedIntroHtml" />
        </div>
        <Tabs
          v-if="sectionTabs.length > 1"
          :model-value="activeSectionId"
          variant="segmented"
          :tabs="sectionTabs"
          class="mb-3"
          @update:model-value="activeSectionId = $event"
        />
        <div class="doc-body" @click="void onContentClick($event)">
          <div class="doc-panel__content" v-html="renderedHtml" />
        </div>
      </div>
    </template>

    <!-- catalog dialog -->
    <Dialog
      :open="catalogOpen"
      title="协议文档目录"
      description="全部层级协议文档导航"
      size="lg"
      @update:open="catalogOpen = $event"
    >
      <div class="scrollbar-custom max-h-[60vh] overflow-y-auto">
        <div
          v-if="index === null && indexError !== ''"
          role="alert"
          data-testid="doc-catalog-index-error"
          class="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center"
        >
          <p class="text-sm text-destructive">{{ indexError }}</p>
          <Button variant="outline" size="sm" :loading="indexLoading" @click="void loadIndex()">重试</Button>
        </div>
        <EmptyState v-else-if="index === null" title="索引加载中…" />
        <DocCatalogTree v-else :nodes="index?.tree ?? []" :depth="0" :active-key="activeKey" @open="onCatalogOpen" />
      </div>
    </Dialog>

    <!-- figure lightbox -->
    <Dialog :open="zoomSrc !== ''" title="报文配图" size="2xl" @update:open="zoomSrc = ''">
      <div class="flex items-center justify-center">
        <img :src="zoomSrc" alt="协议报文配图" class="max-h-[70vh] max-w-full object-contain" />
      </div>
    </Dialog>
  </section>
</template>

<style scoped>
.doc-body :deep(h1),
.doc-body :deep(h2),
.doc-body :deep(h3),
.doc-body :deep(h4),
.doc-body :deep(h5),
.doc-body :deep(h6) {
  margin: 1em 0 0.5em;
  font-weight: 600;
  color: var(--color-foreground, #1f2937);
  line-height: 1.4;
}
.doc-body :deep(h1) { font-size: 1.05rem; }
.doc-body :deep(h2) { font-size: 1rem; }
.doc-body :deep(h3),
.doc-body :deep(h4) { font-size: 0.925rem; }
.doc-body :deep(p) { margin: 0.5em 0; line-height: 1.7; }
.doc-body :deep(ul),
.doc-body :deep(ol) { margin: 0.5em 0; padding-left: 1.5em; line-height: 1.7; }
.doc-body :deep(table) {
  margin: 0.75em 0;
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.doc-body :deep(th),
.doc-body :deep(td) {
  border: 1px solid var(--color-border, #e5e7eb);
  padding: 4px 8px;
  text-align: left;
  vertical-align: top;
}
.doc-body :deep(th) {
  background: var(--color-muted, #f3f4f6);
  font-weight: 600;
}
.doc-body :deep(pre) {
  margin: 0.75em 0;
  padding: 10px 12px;
  overflow-x: auto;
  border-radius: 8px;
  background: var(--color-muted, #f3f4f6);
  font-size: 12px;
  line-height: 1.6;
}
.doc-body :deep(code) {
  font-family: var(--font-mono, monospace);
  font-size: 12px;
}
.doc-body :deep(img) {
  max-width: 100%;
  height: auto;
  border-radius: 6px;
  cursor: zoom-in;
}
.doc-body :deep(a) {
  color: var(--color-accent, #2563eb);
  text-decoration: none;
}
.doc-body :deep(a:hover) { text-decoration: underline; }
.doc-body :deep(figure) { margin: 0.75em 0; text-align: center; }
.doc-body :deep(figcaption) { margin-top: 4px; font-size: 11px; color: var(--color-muted-foreground, #6b7280); }
.doc-body :deep(.doc-figure-fallback) {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  margin: 0.25em 0;
  padding: 10px 14px;
  border: 1px dashed var(--color-border, #e5e7eb);
  border-radius: 8px;
  background: var(--color-muted, #f3f4f6);
  color: var(--color-muted-foreground, #6b7280);
  font-size: 12px;
  line-height: 1.4;
}
.doc-body :deep(.doc-figure-fallback img) {
  width: 24px;
  height: 24px;
  cursor: default;
  opacity: 0.55;
}
</style>
