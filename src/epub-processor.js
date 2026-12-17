'use strict';

const path = require('path');
const JSZip = require('jszip');
const cheerio = require('cheerio');
const { createConverter } = require('./converter');
const { decodeTextBuffer } = require('./txt-processor');

const CJK_REGEX = /[\u3400-\u9fff\uf900-\ufaff\u201c\u201d\u2018\u2019]/;
const SIMPLIFIED_LANG_REGEX = /^zh(?:-(?:cn|hans|hans-cn|sg|chs))?$/i;

// 需排除文字轉換的 HTML 標籤（避免破壞行內腳本與 CSS 樣式）
const SKIP_TAG_NAMES = new Set(['script', 'style']);

// 可安全轉換中文字串的 HTML 屬性
const TRANSLATABLE_ATTRS = ['alt', 'title', 'aria-label', 'placeholder'];

// 不應修改的 EPUB 3 <meta property="..."> 類型
const SKIP_META_PROPERTIES = new Set([
  'dcterms:modified',
  'dcterms:identifier',
  'identifier-type',
  'file-as',
  'role',
  'scheme',
  'display-seq',
  'group-position',
  'rendition:layout',
  'rendition:orientation',
  'rendition:spread',
  'rendition:flow',
  'page-progression-direction',
  'ibooks:specified-fonts',
  'schema:accessMode',
  'schema:accessibilityFeature',
  'schema:accessibilityHazard',
]);

function mergeHits(target, source) {
  if (!source) return;
  for (const [k, v] of Object.entries(source)) {
    target[k] = (target[k] || 0) + v;
  }
}

/**
 * 遞迴走訪 DOM 節點，僅轉換文字節點與指定安全屬性
 */
function walkAndConvertNodes($, nodes, converter, statsAccumulator) {
  if (!nodes || !nodes.length) return;

  for (const node of nodes) {
    if (node.type === 'text') {
      const original = node.data;
      if (original && CJK_REGEX.test(original)) {
        const res = converter.convertWithStats(original);
        node.data = res.text;
        statsAccumulator.charCount += res.charCount;
        statsAccumulator.changedChars += res.changedChars;
        mergeHits(statsAccumulator.glossaryHits, res.glossaryHits);
      } else if (original) {
        statsAccumulator.charCount += original.length;
      }
      continue;
    }

    if (node.type === 'tag' || node.type === 'root') {
      const tagName = (node.name || '').toLowerCase();
      if (SKIP_TAG_NAMES.has(tagName)) {
        continue;
      }

      // 更新 <html> 語言屬性為 zh-TW
      if (tagName === 'html' && node.attribs) {
        for (const attrName of ['lang', 'xml:lang']) {
          if (node.attribs[attrName] && SIMPLIFIED_LANG_REGEX.test(node.attribs[attrName].trim())) {
            node.attribs[attrName] = 'zh-TW';
          }
        }
      }

      // 轉換安全屬性（alt / title / aria-label 等）
      if (node.attribs) {
        for (const attr of TRANSLATABLE_ATTRS) {
          const val = node.attribs[attr];
          if (val && CJK_REGEX.test(val)) {
            const res = converter.convertWithStats(val);
            node.attribs[attr] = res.text;
            statsAccumulator.changedChars += res.changedChars;
            mergeHits(statsAccumulator.glossaryHits, res.glossaryHits);
          }
        }
      }

      if (node.children && node.children.length > 0) {
        walkAndConvertNodes($, node.children, converter, statsAccumulator);
      }
    }
  }
}

/**
 * 將 XML 宣告內的非 UTF-8 encoding 改為 utf-8，確保重打包後編碼一致
 */
function normalizeXmlEncodingDeclaration(content) {
  return content.replace(
    /(<\?xml\b[^>]*\bencoding\s*=\s*["'])([^"']+)(["'][^>]*\?>)/i,
    '$1utf-8$3'
  );
}

/**
 * 將 dom-serializer 在 xmlMode 下自動轉成的非 ASCII 十六進位字元實體（如 &#x8edf;）
 * 安全還原為原生 UTF-8 字元，同時保留 XML 保留字元（< > & " '）與控制字元的實體轉義。
 */
function unescapeNonAsciiXmlEntities(xmlStr) {
  return xmlStr.replace(/&#x([0-9a-fA-F]+);/g, (match, hex) => {
    const code = parseInt(hex, 16);
    if (code >= 0x80 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
      return String.fromCodePoint(code);
    }
    return match;
  });
}

/**
 * 處理 XHTML / HTML 內文檔
 */
function convertHtmlOrXhtml(rawText, ext, converter, statsAccumulator) {
  const normalized = normalizeXmlEncodingDeclaration(rawText);
  const isXmlLike =
    ext === '.xhtml' ||
    /^\s*<\?xml\b/i.test(normalized) ||
    /xmlns\s*=\s*["']http:\/\/www\.w3\.org\/1999\/xhtml["']/i.test(normalized);

  if (isXmlLike) {
    const $ = cheerio.load(normalized, {
      xml: {
        xmlMode: true,
        decodeEntities: true,
      },
    });
    walkAndConvertNodes($, $.root().contents().toArray(), converter, statsAccumulator);
    return unescapeNonAsciiXmlEntities($.xml());
  }

  // 非 XML 格式的傳統 .html / .htm 檔
  const $ = cheerio.load(normalized, {
    xml: false,
    decodeEntities: true,
  });
  walkAndConvertNodes($, $.root().contents().toArray(), converter, statsAccumulator);
  // 將 charset meta 更新為 utf-8（若原檔標記為 gb2312/gbk）
  $('meta[charset]').each((_i, el) => {
    const cs = $(el).attr('charset') || '';
    if (/gb/i.test(cs)) {
      $(el).attr('charset', 'utf-8');
    }
  });
  $('meta[http-equiv]').each((_i, el) => {
    const eq = ($(el).attr('http-equiv') || '').toLowerCase();
    if (eq === 'content-type') {
      const val = $(el).attr('content') || '';
      if (/gb(2312|k|18030)/i.test(val)) {
        $(el).attr('content', val.replace(/charset\s*=\s*gb(2312|k|18030)/i, 'charset=utf-8'));
      }
    }
  });
  return unescapeNonAsciiXmlEntities($.html({ xmlMode: false, decodeEntities: false, encodeEntities: 'utf8' }));
}

/**
 * 處理 EPUB .opf Metadata 檔案
 */
function convertOpf(rawText, converter, statsAccumulator) {
  const normalized = normalizeXmlEncodingDeclaration(rawText);
  const $ = cheerio.load(normalized, {
    xml: {
      xmlMode: true,
      decodeEntities: true,
    },
  });

  let originalTitle = '';
  let convertedTitle = '';

  // 需轉換的 Dublin Core 文字欄位（涵蓋 dc:前綴與無前綴）
  const dcTextTags = new Set([
    'dc:title', 'title',
    'dc:creator', 'creator',
    'dc:description', 'description',
    'dc:publisher', 'publisher',
    'dc:subject', 'subject',
    'dc:contributor', 'contributor',
    'dc:rights', 'rights',
    'dc:coverage', 'coverage',
  ]);

  const langTags = new Set(['dc:language', 'language']);

  $('metadata').find('*').each((_i, el) => {
    const tagName = (el.name || '').toLowerCase();

    if (langTags.has(tagName)) {
      const langVal = $(el).text().trim();
      if (SIMPLIFIED_LANG_REGEX.test(langVal)) {
        $(el).text('zh-TW');
      }
      return;
    }

    if (dcTextTags.has(tagName)) {
      const orig = $(el).text();
      if (orig) {
        if ((tagName === 'dc:title' || tagName === 'title') && !originalTitle) {
          originalTitle = orig.trim();
        }
        if (CJK_REGEX.test(orig)) {
          const res = converter.convertWithStats(orig);
          $(el).text(res.text);
          statsAccumulator.charCount += res.charCount;
          statsAccumulator.changedChars += res.changedChars;
          mergeHits(statsAccumulator.glossaryHits, res.glossaryHits);
          if ((tagName === 'dc:title' || tagName === 'title') && !convertedTitle) {
            convertedTitle = res.text.trim();
          }
        } else if ((tagName === 'dc:title' || tagName === 'title') && !convertedTitle) {
          convertedTitle = orig.trim();
        }
      }
      return;
    }

    // EPUB 3 文字型 <meta property="...">（排除程式/排版屬性）
    if (tagName === 'meta') {
      const prop = ($(el).attr('property') || '').toLowerCase();
      if (prop && !SKIP_META_PROPERTIES.has(prop)) {
        const orig = $(el).text();
        if (orig && CJK_REGEX.test(orig)) {
          const res = converter.convertWithStats(orig);
          $(el).text(res.text);
          statsAccumulator.changedChars += res.changedChars;
          mergeHits(statsAccumulator.glossaryHits, res.glossaryHits);
        }
      }
    }
  });

  return {
    xml: unescapeNonAsciiXmlEntities($.xml()),
    originalTitle,
    convertedTitle,
  };
}

/**
 * 處理 EPUB 2 .ncx 目錄檔案
 */
function convertNcx(rawText, converter, statsAccumulator) {
  const normalized = normalizeXmlEncodingDeclaration(rawText);
  const $ = cheerio.load(normalized, {
    xml: {
      xmlMode: true,
      decodeEntities: true,
    },
  });

  $('text').each((_i, el) => {
    const orig = $(el).text();
    if (orig && CJK_REGEX.test(orig)) {
      const res = converter.convertWithStats(orig);
      $(el).text(res.text);
      statsAccumulator.charCount += res.charCount;
      statsAccumulator.changedChars += res.changedChars;
      mergeHits(statsAccumulator.glossaryHits, res.glossaryHits);
    }
  });

  return unescapeNonAsciiXmlEntities($.xml());
}

/**
 * 處理 EPUB Buffer 並輸出合規的新 EPUB Buffer
 *
 * @param {Buffer} inputBuffer
 * @param {object} options
 * @param {string} [options.filename='book.epub']
 * @param {boolean} [options.convertFilename=true]
 * @param {string} [options.filenameSuffix='_繁中']
 * @param {object} [options.converter]
 */
async function processEpubBuffer(inputBuffer, options = {}) {
  const converter = options.converter || createConverter(options);
  const originalFilename = options.filename || 'book.epub';

  let inZip;
  try {
    inZip = await JSZip.loadAsync(inputBuffer);
  } catch (err) {
    throw new Error(`無法解析 EPUB 檔案「${originalFilename}」，請確認檔案未損毀且為有效的 EPUB 格式（${err.message}）`);
  }

  const entryNames = Object.keys(inZip.files);
  const hasEpubMarker = entryNames.some((name) => {
    const lower = name.toLowerCase();
    return (
      lower === 'mimetype' ||
      lower === 'meta-inf/container.xml' ||
      lower.endsWith('.opf') ||
      lower.endsWith('.xhtml') ||
      lower.endsWith('.html')
    );
  });

  if (!hasEpubMarker) {
    throw new Error(`檔案「${originalFilename}」缺少 EPUB 必要結構（找不到 mimetype、container.xml 或章節內容）。`);
  }

  const outZip = new JSZip();

  // EPUB OCF 規範：第一個檔案必須為未壓縮（STORE）的 mimetype
  const mimetypeEntry = inZip.file('mimetype');
  const mimetypeContent = mimetypeEntry
    ? (await mimetypeEntry.async('string')).trim() || 'application/epub+zip'
    : 'application/epub+zip';
  outZip.file('mimetype', mimetypeContent, { compression: 'STORE' });

  const stats = {
    charCount: 0,
    changedChars: 0,
    glossaryHits: {},
    processedHtmlFiles: 0,
    processedOpfFiles: 0,
    processedNcxFiles: 0,
    copiedAssetFiles: 0,
    originalTitle: '',
    convertedTitle: '',
  };

  for (const name of entryNames) {
    const entry = inZip.files[name];
    if (name === 'mimetype') continue;

    if (entry.dir) {
      outZip.folder(name);
      continue;
    }

    const ext = path.extname(name).toLowerCase();

    if (ext === '.xhtml' || ext === '.html' || ext === '.htm') {
      const rawBuf = await entry.async('nodebuffer');
      const { text } = decodeTextBuffer(rawBuf);
      const converted = convertHtmlOrXhtml(text, ext, converter, stats);
      outZip.file(name, Buffer.from(converted, 'utf8'), { compression: 'DEFLATE' });
      stats.processedHtmlFiles += 1;
      continue;
    }

    if (ext === '.opf') {
      const rawBuf = await entry.async('nodebuffer');
      const { text } = decodeTextBuffer(rawBuf);
      const opfRes = convertOpf(text, converter, stats);
      if (opfRes.originalTitle && !stats.originalTitle) {
        stats.originalTitle = opfRes.originalTitle;
      }
      if (opfRes.convertedTitle && !stats.convertedTitle) {
        stats.convertedTitle = opfRes.convertedTitle;
      }
      outZip.file(name, Buffer.from(opfRes.xml, 'utf8'), { compression: 'DEFLATE' });
      stats.processedOpfFiles += 1;
      continue;
    }

    if (ext === '.ncx') {
      const rawBuf = await entry.async('nodebuffer');
      const { text } = decodeTextBuffer(rawBuf);
      const converted = convertNcx(text, converter, stats);
      outZip.file(name, Buffer.from(converted, 'utf8'), { compression: 'DEFLATE' });
      stats.processedNcxFiles += 1;
      continue;
    }

    // 其餘靜態資源（圖片、字型、CSS、META-INF/container.xml 等）原樣保留
    const binaryData = await entry.async('nodebuffer');
    outZip.file(name, binaryData, { compression: 'DEFLATE' });
    stats.copiedAssetFiles += 1;
  }

  const outputBuffer = await outZip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
    mimeType: 'application/epub+zip',
  });

  const shouldConvertName = options.convertFilename !== false;
  const suffix = options.filenameSuffix !== undefined ? options.filenameSuffix : '_繁中';
  const outputFilename = shouldConvertName
    ? converter.convertFilename(originalFilename, suffix)
    : (() => {
        const extIdx = originalFilename.lastIndexOf('.');
        if (extIdx === -1) return `${originalFilename}${suffix}`;
        return `${originalFilename.slice(0, extIdx)}${suffix}${originalFilename.slice(extIdx)}`;
      })();

  return {
    type: 'epub',
    originalFilename,
    outputFilename,
    buffer: outputBuffer,
    stats,
  };
}

module.exports = {
  processEpubBuffer,
};
