// 文章图片提取工具
// 用于从文章内容中解析图片引用并分类来源（远程 URL / 本地文件），
// 支持下载或复制到 source/images、重命名并替换正文中的引用。
//
// 支持的语法（尽量覆盖各家编辑器的导出格式）：
//   1. HTML 标签：<img src="..."> / <img src='...'> / <img src=...>
//      含属性顺序不限、跨行、同标签带其他属性（width/alt/class/...）
//   2. HTML 变体：<image src="..."> / <image href="..."> / <image xlink:href="...">
//   3. 懒加载属性回退：src 缺失或为空时，依次尝试
//      data-src / data-original / data-lazy-src / data-actualsrc / data-echo / srcset
//   4. Markdown 行内：![alt](url)、![alt](url "title")、![alt](<url with space>)
//      url 允许包含 Windows 路径中的空格与反斜杠
//   5. Markdown 引用式：![alt][id] 配合定义 [id]: url
//
// 忽略范围（避免误改示例代码）：
//   - 围栏代码块 ``` / ~~~
//   - 行内代码 `...`
//   - HTML 注释 <!-- ... -->

/** 匹配类型 */
export type ImageSourceKind = 'html' | 'markdown' | 'markdown-reference';

/** 图片来源：远程网络 / 本地文件 / 站内相对引用 */
export type ImageOrigin = 'remote' | 'local' | 'relative';

export interface ImageSourceMatch {
  /** 匹配到的原始文本片段（如整个 <img ...> 标签或 ![alt](url)） */
  raw: string;
  /** 图片地址（原始写法，未解码） */
  src: string;
  /** 匹配类型 */
  kind: ImageSourceKind;
  /** 来源分类 */
  origin: ImageOrigin;
  /** 在原文中的起始下标 */
  index: number;
}

// 支持的图片扩展名
const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'avif', 'ico', 'jfif', 'pjpeg', 'pjp'];

// src 属性优先级：标准 src 优先，其次常见懒加载属性
const SRC_ATTR_PRIORITY = [
  'src',
  'data-src',
  'data-original',
  'data-lazy-src',
  'data-actualsrc',
  'data-echo',
  'data-url',
  'href',
  'xlink:href',
];

// HTML 属性解析：name="v" | name='v' | name=v
const ATTR_REGEX = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

/**
 * 判断图片地址的来源类型。
 * - remote：http(s) 或协议相对（//host/path），需要下载
 * - local：file:// 或 Windows 绝对路径（C:\ / C:/ / UNC \\server\share），需要本地复制
 * - relative：站内相对路径、data:/blob: 内联数据等，无需提取
 */
export function classifyImageSrc(src: string): ImageOrigin {
  const value = (src || '').trim();
  if (!value) return 'relative';
  if (/^https?:\/\//i.test(value) || /^\/\//.test(value)) return 'remote';
  if (/^file:\/\//i.test(value)) return 'local';
  if (/^[a-zA-Z]:[\\/]/.test(value)) return 'local';
  if (/^\\\\/.test(value)) return 'local';
  return 'relative';
}

/**
 * 把本地图片地址还原成文件系统路径。
 * 支持 file:///C:/a.png、file://server/share/a.png、C:\a.png、C:/a.png、\\server\share\a.png
 * 会自动做 URL 解码（如 %20 -> 空格）。
 */
export function resolveLocalImagePath(src: string): string {
  let value = (src || '').trim();

  if (/^file:\/\//i.test(value)) {
    value = value.replace(/^file:\/\//i, '');
    // file://localhost/C:/x -> localhost/C:/x
    value = value.replace(/^localhost/i, '');
    try {
      value = decodeURIComponent(value);
    } catch {
      /* 原样保留 */
    }
    if (/^\/\/[^/]/.test(value)) {
      // file://server/share/a.png -> \\server\share\a.png
      value = '\\\\' + value.slice(2);
    } else {
      // file:///C:/a.png -> /C:/a.png -> C:/a.png
      value = value.replace(/^\/([a-zA-Z]:[\\/])/, '$1');
    }
    if (/^[a-zA-Z]:/.test(value)) return value.replace(/\//g, '\\');
    return value;
  }

  try {
    value = decodeURIComponent(value);
  } catch {
    /* 原样保留 */
  }
  return value;
}

/** 是否为可提取的来源（远程或本地） */
export function isExtractableImageSrc(src: string): boolean {
  return classifyImageSrc(src) !== 'relative';
}

interface Range {
  start: number;
  end: number;
}

/**
 * 计算需要跳过的文本区间（代码块 / 行内代码 / HTML 注释），
 * 避免把正文里作为示例出现的图片语法当成真实图片。
 */
function buildSkipRanges(content: string): Range[] {
  const ranges: Range[] = [];

  // 围栏代码块（按行扫描，兼容 ``` 与 ~~~，支持 3 个以上）
  const lines = content.split('\n');
  let offset = 0;
  let fenceChar = '';
  let fenceStart = -1;
  for (const line of lines) {
    const lineLength = line.length + 1; // 含换行符
    const trimmed = line.trimStart();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fenceChar) {
        fenceChar = marker;
        fenceStart = offset;
      } else if (marker === fenceChar) {
        ranges.push({ start: fenceStart, end: offset + lineLength });
        fenceChar = '';
        fenceStart = -1;
      }
    }
    offset += lineLength;
  }
  if (fenceChar && fenceStart >= 0) {
    ranges.push({ start: fenceStart, end: content.length });
  }

  // 行内代码 `...`
  const inlineCode = /`[^`\n]*`/g;
  let inlineMatch: RegExpExecArray | null;
  while ((inlineMatch = inlineCode.exec(content)) !== null) {
    ranges.push({ start: inlineMatch.index, end: inlineMatch.index + inlineMatch[0].length });
  }

  // HTML 注释
  const comment = /<!--[\s\S]*?-->/g;
  let commentMatch: RegExpExecArray | null;
  while ((commentMatch = comment.exec(content)) !== null) {
    ranges.push({ start: commentMatch.index, end: commentMatch.index + commentMatch[0].length });
  }

  return ranges;
}

function isInRanges(index: number, ranges: Range[]): boolean {
  for (const range of ranges) {
    if (index >= range.start && index < range.end) return true;
  }
  return false;
}

/** 从 HTML 标签文本中取出最合适的图片地址 */
function pickSrcFromTagAttributes(tagText: string): string {
  const attrs = new Map<string, string>();

  ATTR_REGEX.lastIndex = 0;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = ATTR_REGEX.exec(tagText)) !== null) {
    const name = attrMatch[1].toLowerCase();
    const value = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
    if (!attrs.has(name)) attrs.set(name, value);
  }

  for (const name of SRC_ATTR_PRIORITY) {
    const value = (attrs.get(name) || '').trim();
    if (value && value !== '#' && value !== 'about:blank') return value;
  }

  // srcset="url 1x, url2 2x"：取第一个候选 URL
  const srcset = (attrs.get('srcset') || '').trim();
  if (srcset) {
    const first = srcset.split(',')[0].trim().split(/\s+/)[0];
    if (first) return first;
  }

  return '';
}

/** 解析 Markdown 行内图片语法 ![alt](dest "title") */
function parseMarkdownInlineDestination(inner: string): string {
  let value = inner.trim();
  if (!value) return '';

  // ![alt](<http://a.com/a b.png> "title")
  if (value.startsWith('<')) {
    const close = value.indexOf('>');
    if (close > 0) return value.slice(1, close).trim();
  }

  // 去掉结尾的 title（"..." 或 '...'）
  const titleMatch = value.match(/^([\s\S]*?)\s+(?:"[^"]*"|'[^']*')$/);
  if (titleMatch) value = titleMatch[1].trim();

  // 去掉整体包裹的尖括号
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();

  return value;
}

/**
 * 从文章内容中解析出所有图片引用（含远程与本地），并做来源分类。
 * 同一来源会去重（保留第一次出现的原始片段）。
 */
export function findImageSources(content: string): ImageSourceMatch[] {
  const matches: ImageSourceMatch[] = [];
  const seenKeys = new Set<string>();
  const skipRanges = buildSkipRanges(content || '');
  const text = content || '';

  const pushMatch = (raw: string, src: string, kind: ImageSourceKind, index: number) => {
    const trimmedSrc = (src || '').trim();
    if (!trimmedSrc) return;

    const origin = classifyImageSrc(trimmedSrc);
    // 本地路径做归一化去重，避免 C:\a.png 与 file:///C:/a.png 重复提取
    const dedupeKey =
      origin === 'local' ? resolveLocalImagePath(trimmedSrc).toLowerCase() : trimmedSrc;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);

    matches.push({ raw, src: trimmedSrc, kind, origin, index });
  };

  // 1) HTML 标签：<img ...> 与 <image ...>
  const tagRegex = /<(img|image)\b[^>]*>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRegex.exec(text)) !== null) {
    if (isInRanges(tagMatch.index, skipRanges)) continue;
    const src = pickSrcFromTagAttributes(tagMatch[0]);

    // <image ...></image>：把成对的闭合标签一并吃掉，避免残留 </image>
    let raw = tagMatch[0];
    if (tagMatch[1].toLowerCase() === 'image') {
      const rest = text.slice(tagMatch.index + raw.length);
      const closeMatch = rest.match(/^\s*<\/image\s*>/i);
      if (closeMatch) {
        raw += closeMatch[0];
        tagRegex.lastIndex = tagMatch.index + raw.length;
      }
    }

    if (!src) continue;
    pushMatch(raw, src, 'html', tagMatch.index);
  }

  // 2) Markdown 行内：![alt](dest)（允许 URL 内一层括号）
  const inlineRegex = /!\[([^\]]*)\]\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g;
  let inlineMatch: RegExpExecArray | null;
  while ((inlineMatch = inlineRegex.exec(text)) !== null) {
    if (isInRanges(inlineMatch.index, skipRanges)) continue;
    const src = parseMarkdownInlineDestination(inlineMatch[2]);
    if (!src) continue;
    pushMatch(inlineMatch[0], src, 'markdown', inlineMatch.index);
  }

  // 3) Markdown 引用式：![alt][id] + 定义 [id]: url
  const definitions = new Map<string, { url: string; index: number }>();
  const defRegex = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*(\S+)/gm;
  let defMatch: RegExpExecArray | null;
  while ((defMatch = defRegex.exec(text)) !== null) {
    if (isInRanges(defMatch.index, skipRanges)) continue;
    const id = defMatch[1].trim().toLowerCase();
    if (!definitions.has(id)) {
      definitions.set(id, { url: defMatch[2].replace(/^<|>$/g, ''), index: defMatch.index });
    }
  }

  if (definitions.size > 0) {
    const refRegex = /!\[([^\]]*)\]\[([^\]]*)\]/g;
    let refMatch: RegExpExecArray | null;
    while ((refMatch = refRegex.exec(text)) !== null) {
      if (isInRanges(refMatch.index, skipRanges)) continue;
      const id = (refMatch[2] || refMatch[1] || '').trim().toLowerCase();
      const def = id ? definitions.get(id) : undefined;
      if (!def) continue;
      pushMatch(refMatch[0], def.url, 'markdown-reference', refMatch.index);
    }
  }

  // 按出现顺序返回，保证提取序号与正文顺序一致
  return matches.sort((a, b) => a.index - b.index);
}

/**
 * 根据 URL 路径或 Content-Type 推断图片扩展名。
 * 默认返回 png。
 */
export function inferImageExtension(src: string, contentType?: string | null): string {
  // 优先从 URL/路径推断（剥离查询参数和锚点，兼容 Windows 反斜杠路径）
  const cleanUrl = (src || '').split('?')[0].split('#')[0].replace(/\\/g, '/');
  const pathMatch = cleanUrl.match(/\.([a-zA-Z0-9]+)$/);
  if (pathMatch) {
    const ext = pathMatch[1].toLowerCase();
    if (IMAGE_EXTENSIONS.includes(ext)) {
      return ext === 'jpeg' ? 'jpg' : ext;
    }
  }

  // 其次从 Content-Type 推断
  if (contentType) {
    const mimeMatch = contentType.toLowerCase().match(/(?:image|application)\/([a-zA-Z0-9.+-]+)/);
    if (mimeMatch) {
      const mime = mimeMatch[1].toLowerCase();
      if (mime.includes('svg')) return 'svg';
      if (mime.includes('webp')) return 'webp';
      if (mime.includes('gif')) return 'gif';
      if (mime.includes('bmp')) return 'bmp';
      if (mime.includes('avif')) return 'avif';
      if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
      if (mime.includes('png')) return 'png';
    }
  }

  return 'png';
}

/**
 * 用新的图片引用替换正文中的原始引用。
 * 支持同一原始片段出现多次（全部替换）。
 */
export function replaceImageSources(
  content: string,
  replacements: Array<{ raw: string; replacement: string }>
): string {
  let result = content;
  for (const { raw, replacement } of replacements) {
    if (!raw) continue;
    result = result.split(raw).join(replacement);
  }
  return result;
}

// 匹配带 style 属性的 <font> 标签（语雀/富文本复制场景）
const FONT_STYLE_REGEX = /<font\s+style\s*=\s*["'][^"']*["'][^>]*>([\s\S]*?)<\/font\s*>/gi;

// 匹配任意带 style 属性的内联标签（span/a 等），保留标签本身但移除 style
const INLINE_STYLE_ATTR_REGEX = /(<(?:span|a|strong|em|b|i|u|mark|del|s)[^>]*?)\sstyle\s*=\s*["'][^"']*["']([^>]*>)/gi;

/**
 * 清理富文本粘贴内容：
 * 1. 删除语雀/富文本常见的 <font style="...">...</font> 标签，仅保留包裹的文字内容
 * 2. 移除 span/a 等内联标签上的 style 属性（保留标签结构）
 */
export function cleanRichTextHtml(content: string): string {
  let result = content;

  // 删除带 style 的 <font> 标签，保留内部内容
  result = result.replace(FONT_STYLE_REGEX, (_, inner: string) => inner);

  // 移除内联标签上的 style 属性（处理属性顺序：style 在开头或中间）
  result = result.replace(INLINE_STYLE_ATTR_REGEX, '$1$2');

  // 移除其他任何标签上的 style="..."（宽松兜底：单/双引号）
  result = result.replace(/\sstyle\s*=\s*(["'])[^"']*?\1/gi, '');

  return result;
}
