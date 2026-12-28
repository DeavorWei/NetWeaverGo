/**
 * Strict allowlist HTML sanitizer for Huawei HedEx protocol documentation.
 *
 * Pure browser implementation (DOMParser) - no external dependency.
 * Strips active content: <script>/<style>/<iframe>/<object>/<embed>/<form>,
 * every `on*` handler, every `style` attribute and any dangerous URL
 * scheme (`javascript:` / `vbscript:` / `data:`) except the internal
 * `packet-figure://` scheme used by the doc backend for technical figures.
 */

/** Elements removed together with their subtree. */
const DROP_TAGS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'form',
  'input',
  'button',
  'select',
  'option',
  'textarea',
  'link',
  'meta',
  'base',
  'video',
  'audio',
  'source',
  'track',
  'svg',
  'math',
  'canvas',
  'frame',
  'frameset',
  'applet',
  'template',
  'noscript',
  'plaintext',
  'xmp',
  'noembed',
  'noframes',
  'title',
]);

/**
 * Strict positive tag allowlist: only these inert formatting/document tags
 * are kept. Every other tag (except DROP_TAGS, removed with their subtree)
 * is unwrapped so its text children survive without the unknown wrapper.
 */
const ALLOWED_TAGS: ReadonlySet<string> = new Set([
  'a',
  'abbr',
  'area',
  'b',
  'blockquote',
  'br',
  'caption',
  'cite',
  'code',
  'col',
  'colgroup',
  'dd',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'kbd',
  'li',
  'map',
  'mark',
  'ol',
  'p',
  'pre',
  'q',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'time',
  'tr',
  'u',
  'ul',
  'var',
  'wbr',
]);

/** Attributes kept on sanitized elements. */
const ALLOWED_ATTRS: ReadonlySet<string> = new Set([
  'id',
  'name',
  'href',
  'src',
  'alt',
  'title',
  'class',
  'colspan',
  'rowspan',
  'align',
  'valign',
  'width',
  'height',
  'shape',
  'coords',
  'usemap',
  'type',
  'start',
  'datetime',
  'lang',
  'dir',
]);

/** Safe URL schemes per attribute. */
const SAFE_HREF_RE = /^(https?:|doc:\/\/|#)/i;
const SAFE_SRC_RE = /^(packet-figure:\/\/)/i;
const DANGEROUS_URL_RE = /^\s*(javascript|vbscript|data|about|blob|filesystem):/i;

function isAllowedAttr(tag: string, attr: string): boolean {
  const lower = attr.toLowerCase();
  if (lower.startsWith('on')) return false;
  if (lower === 'style') return false;
  if (lower === 'srcdoc' || lower === 'formaction' || lower === 'xlink:href' || lower === 'background' || lower === 'dynsrc' || lower === 'action' || lower === 'ping' || lower === 'poster') return false;
  if (lower === 'target') return false;
  if (lower === 'href' || lower === 'src') {
    // Value checked separately below; keep the attribute only when safe.
    return true;
  }
  if (tag === 'map' && lower === 'name') return true;
  return ALLOWED_ATTRS.has(lower);
}

function sanitizeUrl(value: string, isSrc: boolean): string | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (isSrc) {
    if (SAFE_SRC_RE.test(trimmed)) return trimmed;
    return null;
  }
  if (DANGEROUS_URL_RE.test(trimmed)) return null;
  if (SAFE_HREF_RE.test(trimmed)) return trimmed;
  // Relative URLs are not resolvable in the sandboxed doc viewer - drop them.
  return null;
}

function walk(element: Element): void {
  let i = 0;
  while (i < element.children.length) {
    const child = element.children[i];
    if (child === undefined) break;
    const tag = child.tagName.toLowerCase();
    if (DROP_TAGS.has(tag)) {
      child.remove();
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) {
      const parent = child.parentElement;
      while (child.firstChild !== null) {
        parent?.insertBefore(child.firstChild, child);
      }
      child.remove();
      // Continue at the same index `i` so unwrapped children are visited in O(N) without re-walking earlier siblings.
      continue;
    }
    // Attribute pass.
    const attrs = Array.from(child.attributes);
    for (const attr of attrs) {
      const name = attr.name.toLowerCase();
      if (name === 'href' || name === 'src') {
        const safe = sanitizeUrl(attr.value, name === 'src');
        if (safe === null) {
          child.removeAttribute(attr.name);
        } else {
          child.setAttribute(attr.name, safe);
        }
        continue;
      }
      if (name === 'usemap') {
        if (tag === 'img' && /^#[A-Za-z0-9_.:-]+$/.test(attr.value.trim())) {
          child.setAttribute('usemap', attr.value.trim());
        } else {
          child.removeAttribute(attr.name);
        }
        continue;
      }
      if (!isAllowedAttr(tag, name)) {
        child.removeAttribute(attr.name);
      }
    }
    walk(child);
    i++;
  }
}

/** Sanitize an untrusted HTML fragment and return safe markup. */
export function sanitizeDocHtml(html: string): string {
  if (html.trim() === '') return '';
  const doc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html');
  walk(doc.body);
  // Serialize only the body children, never the wrapper.
  const wrapper = doc.createElement('div');
  while (doc.body.firstChild !== null) {
    wrapper.appendChild(doc.body.firstChild);
  }
  return wrapper.innerHTML;
}

/**
 * Collect all internal figure references (`packet-figure://...`) in an
 * HTML fragment so the doc panel can lazily resolve them into data URLs.
 */
export function extractFigurePaths(html: string): string[] {
  if (html.trim() === '') return [];
  const seen = new Set<string>();
  const paths: string[] = [];
  const re = /packet-figure:\/\/([^"'<>\s\\]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const path = match[1] ?? '';
    if (path !== '' && !seen.has(path)) {
      seen.add(path);
      paths.push(path);
    }
  }
  return paths;
}
