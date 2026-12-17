'use strict';

const fs = require('fs');
const path = require('path');
const OpenCC = require('opencc-js');
const { convertQuotesToTaiwan } = require('./punctuation');

const DEFAULT_GLOSSARY_PATH = path.join(__dirname, 'default-glossary.json');
const CUSTOM_GLOSSARY_PATH = path.join(__dirname, '..', 'custom-glossary.json');

// 延遲初始化的 OpenCC 轉換器快取
let cachedS2Twp = null;
let cachedS2Tw = null;

function getOpenCCConverters() {
  if (!cachedS2Twp) {
    cachedS2Twp = OpenCC.Converter({ from: 'cn', to: 'twp' });
  }
  if (!cachedS2Tw) {
    cachedS2Tw = OpenCC.Converter({ from: 'cn', to: 'tw' });
  }
  return { s2twp: cachedS2Twp, s2tw: cachedS2Tw };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function loadDefaultGlossary() {
  try {
    const raw = fs.readFileSync(DEFAULT_GLOSSARY_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    // 過濾掉實際上有實質差異的條目（或者保留全部方便檢視，但轉換引擎只編譯 from !== to）
    return entries.filter((e) => e && typeof e.from === 'string' && typeof e.to === 'string' && e.from.trim() !== '');
  } catch (_err) {
    return [];
  }
}

function loadCustomGlossary() {
  try {
    if (!fs.existsSync(CUSTOM_GLOSSARY_PATH)) {
      return { replacements: [], protectedWords: [], disabledBuiltins: [] };
    }
    const raw = fs.readFileSync(CUSTOM_GLOSSARY_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      replacements: Array.isArray(parsed.replacements) ? parsed.replacements : [],
      protectedWords: Array.isArray(parsed.protectedWords) ? parsed.protectedWords : [],
      disabledBuiltins: Array.isArray(parsed.disabledBuiltins) ? parsed.disabledBuiltins : [],
    };
  } catch (_err) {
    return { replacements: [], protectedWords: [], disabledBuiltins: [] };
  }
}

function saveCustomGlossary(data) {
  const normalized = {
    replacements: Array.isArray(data.replacements)
      ? data.replacements
          .filter((r) => r && typeof r.from === 'string' && typeof r.to === 'string' && r.from.trim() !== '')
          .map((r) => ({
            from: r.from.trim(),
            to: r.to.trim(),
            note: typeof r.note === 'string' ? r.note.trim() : '',
          }))
      : [],
    protectedWords: Array.isArray(data.protectedWords)
      ? [...new Set(data.protectedWords.filter((w) => typeof w === 'string' && w.trim() !== '').map((w) => w.trim()))]
      : [],
    disabledBuiltins: Array.isArray(data.disabledBuiltins)
      ? [...new Set(data.disabledBuiltins.filter((w) => typeof w === 'string' && w.trim() !== '').map((w) => w.trim()))]
      : [],
  };
  fs.writeFileSync(CUSTOM_GLOSSARY_PATH, JSON.stringify(normalized, null, 2), 'utf8');
  return normalized;
}

/**
 * 預設轉換選項
 */
const DEFAULT_OPTIONS = {
  useTaiwanPhrases: true,     // 使用 OpenCC s2twp 台灣慣用語（false 則僅簡轉台灣正體字形 s2tw）
  useBuiltinGlossary: true,   // 套用內建精選補充台灣用語詞彙表
  useCustomGlossary: true,    // 套用使用者自訂詞彙表與保護詞
  convertQuotes: true,        // 將中文彎引號 “”‘’ 轉為台灣直角引號 「」『』
  customReplacements: null,   // 可選：單次呼叫覆寫的自訂替換陣列 [{ from, to }]
  protectedWords: null,       // 可選：單次呼叫覆寫的保護詞陣列 [string]
};

/**
 * 建立編譯好的轉換實例（適合同一批檔案／多章節重複高速呼叫）
 */
function createConverter(userOptions = {}) {
  const options = { ...DEFAULT_OPTIONS, ...userOptions };
  const { s2twp, s2tw } = getOpenCCConverters();
  const baseConvert = options.useTaiwanPhrases ? s2twp : s2tw;

  const customData = options.useCustomGlossary ? loadCustomGlossary() : { replacements: [], protectedWords: [], disabledBuiltins: [] };
  const disabledSet = new Set([
    ...(customData.disabledBuiltins || []),
    ...(Array.isArray(options.disabledBuiltins) ? options.disabledBuiltins : []),
  ]);

  // 保護詞清單（最長詞優先）
  const protectedList = [
    ...(options.useCustomGlossary ? (customData.protectedWords || []) : []),
    ...(Array.isArray(options.protectedWords) ? options.protectedWords : []),
  ]
    .filter((w) => typeof w === 'string' && w.trim() !== '')
    .map((w) => w.trim());
  const uniqueProtected = [...new Set(protectedList)].sort((a, b) => b.length - a.length);
  const protectedRegex = uniqueProtected.length > 0
    ? new RegExp(uniqueProtected.map(escapeRegExp).join('|'), 'g')
    : null;

  // 建立後處理詞彙對照表（在 OpenCC 之後套用；自動將來源詞也映射為 OpenCC 轉換後形式）
  // 優先順序：使用者單次覆寫 > 使用者持久化自訂詞彙 > 內建補充詞庫
  const mergedEntries = [];

  if (options.useBuiltinGlossary && options.useTaiwanPhrases) {
    const builtins = loadDefaultGlossary();
    for (const entry of builtins) {
      if (!disabledSet.has(entry.from)) {
        mergedEntries.push({ from: entry.from, to: entry.to, source: 'builtin' });
      }
    }
  }

  if (options.useCustomGlossary && Array.isArray(customData.replacements)) {
    for (const entry of customData.replacements) {
      mergedEntries.push({ from: entry.from, to: entry.to, source: 'custom' });
    }
  }

  if (Array.isArray(options.customReplacements)) {
    for (const entry of options.customReplacements) {
      if (entry && entry.from && typeof entry.to === 'string') {
        mergedEntries.push({ from: entry.from, to: entry.to, source: 'override' });
      }
    }
  }

  // 將每條規則展開為「原始鍵 + 純繁體字形鍵(s2tw) + OpenCC 轉換後鍵」，後寫入者覆蓋先寫入者（確保自訂詞庫優先權最高）
  // 加入 s2tw 鍵可補救 OpenCC s2twp 因相鄰字組切詞而漏轉的情況（例如「U盘里→U盤裡」、「提高性价比→提高性價比」）
  const postMap = new Map();
  for (const item of mergedEntries) {
    const rawFrom = item.from.trim();
    const toVal = item.to;
    if (!rawFrom) continue;

    const twCharKey = s2tw(rawFrom);
    if (twCharKey && twCharKey !== toVal) {
      postMap.set(twCharKey, toVal);
    }

    const convertedKey = baseConvert(rawFrom);
    if (convertedKey && convertedKey !== toVal) {
      postMap.set(convertedKey, toVal);
    }

    // 同時保留原始鍵（以防某些字詞包含英文或未被 OpenCC 改動）
    if (rawFrom !== toVal) {
      postMap.set(rawFrom, toVal);
    }
  }

  // 建立首字分桶索引（每個桶內依最長詞優先排序），單趟掃描替換，避免大詞庫 RegExp 效能衰退與連鎖覆寫
  const bucketMap = new Map();
  for (const [key, val] of postMap.entries()) {
    if (!key) continue;
    const firstChar = key[0];
    let list = bucketMap.get(firstChar);
    if (!list) {
      list = [];
      bucketMap.set(firstChar, list);
    }
    list.push({ key, val });
  }
  for (const list of bucketMap.values()) {
    list.sort((a, b) => b.key.length - a.key.length);
  }

  function applyPostDictionary(inputText, glossaryHits) {
    if (bucketMap.size === 0 || !inputText) return inputText;
    const len = inputText.length;
    let out = '';
    let lastFlush = 0;
    let i = 0;

    while (i < len) {
      const candidates = bucketMap.get(inputText[i]);
      if (candidates) {
        let matched = null;
        for (let c = 0; c < candidates.length; c++) {
          const item = candidates[c];
          if (inputText.startsWith(item.key, i)) {
            matched = item;
            break;
          }
        }
        if (matched && matched.val !== matched.key) {
          if (i > lastFlush) {
            out += inputText.slice(lastFlush, i);
          }
          out += matched.val;
          const hitKey = `${matched.key} → ${matched.val}`;
          glossaryHits[hitKey] = (glossaryHits[hitKey] || 0) + 1;
          i += matched.key.length;
          lastFlush = i;
          continue;
        }
      }
      i += 1;
    }

    if (lastFlush === 0) return inputText;
    if (lastFlush < len) {
      out += inputText.slice(lastFlush);
    }
    return out;
  }

  /**
   * 轉換純文字並回傳結果與統計
   */
  function convertWithStats(text) {
    if (!text || typeof text !== 'string') {
      return {
        text: text || '',
        charCount: 0,
        changedChars: 0,
        glossaryHits: {},
      };
    }

    let working = text;

    // 步驟 1：暫時抽離保護詞
    const savedProtected = [];
    if (protectedRegex) {
      working = working.replace(protectedRegex, (match) => {
        const token = `\uE000P${savedProtected.length}\uE001`;
        savedProtected.push(match);
        return token;
      });
    }

    // 步驟 2：執行 OpenCC 轉換
    working = baseConvert(working);

    // 步驟 3：套用補充與自訂台灣用語詞彙表（首字分桶最長詞優先）
    const glossaryHits = {};
    working = applyPostDictionary(working, glossaryHits);

    // 步驟 4：標點符號（引號）台灣化
    if (options.convertQuotes) {
      working = convertQuotesToTaiwan(working);
    }

    // 步驟 5：還原保護詞
    if (savedProtected.length > 0) {
      working = working.replace(/\uE000P(\d+)\uE001/g, (_m, idx) => savedProtected[Number(idx)]);
    }

    // 粗略計算有異動的字元數（針對等長情況精準比對，不等長則估算差異）
    let changedChars = 0;
    const minLen = Math.min(text.length, working.length);
    for (let i = 0; i < minLen; i++) {
      if (text[i] !== working[i]) changedChars++;
    }
    changedChars += Math.abs(text.length - working.length);

    return {
      text: working,
      charCount: text.length,
      changedChars,
      glossaryHits,
    };
  }

  function convert(text) {
    return convertWithStats(text).text;
  }

  /**
   * 轉換檔名（不含副檔名），自動替換不可用於檔名的特殊字元
   */
  function convertFilename(filename, suffix = '_繁中') {
    const ext = path.extname(filename);
    const base = path.basename(filename, ext);
    const convertedBase = convert(base).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
    const finalSuffix = suffix && !convertedBase.endsWith(suffix) ? suffix : '';
    return `${convertedBase}${finalSuffix}${ext}`;
  }

  return {
    options,
    convert,
    convertWithStats,
    convertFilename,
  };
}

function convertText(text, options = {}) {
  return createConverter(options).convert(text);
}

function convertTextWithStats(text, options = {}) {
  return createConverter(options).convertWithStats(text);
}

module.exports = {
  DEFAULT_OPTIONS,
  DEFAULT_GLOSSARY_PATH,
  CUSTOM_GLOSSARY_PATH,
  loadDefaultGlossary,
  loadCustomGlossary,
  saveCustomGlossary,
  createConverter,
  convertText,
  convertTextWithStats,
};
