'use strict';

const fs = require('fs');
const chardet = require('chardet');
const iconv = require('iconv-lite');
const { createConverter } = require('./converter');

/**
 * 嚴格驗證 Buffer 是否為合法 UTF-8（無 BOM 時用來優先確認是否為 UTF-8，避免 chardet 誤判短文）
 * @param {Buffer} buf
 * @returns {boolean}
 */
function isValidUtf8(buf) {
  let i = 0;
  const len = buf.length;
  while (i < len) {
    const b1 = buf[i];
    if (b1 <= 0x7f) {
      i += 1;
      continue;
    }
    if (b1 >= 0xc2 && b1 <= 0xdf) {
      if (i + 1 >= len) return false;
      const b2 = buf[i + 1];
      if ((b2 & 0xc0) !== 0x80) return false;
      i += 2;
      continue;
    }
    if (b1 >= 0xe0 && b1 <= 0xef) {
      if (i + 2 >= len) return false;
      const b2 = buf[i + 1];
      const b3 = buf[i + 2];
      if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return false;
      // 拒絕 overlong 與 UTF-16 surrogate 區段
      if (b1 === 0xe0 && b2 < 0xa0) return false;
      if (b1 === 0xed && b2 >= 0xa0) return false;
      i += 3;
      continue;
    }
    if (b1 >= 0xf0 && b1 <= 0xf4) {
      if (i + 3 >= len) return false;
      const b2 = buf[i + 1];
      const b3 = buf[i + 2];
      const b4 = buf[i + 3];
      if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80 || (b4 & 0xc0) !== 0x80) return false;
      if (b1 === 0xf0 && b2 < 0x90) return false;
      if (b1 === 0xf4 && b2 > 0x8f) return false;
      i += 4;
      continue;
    }
    return false;
  }
  return true;
}

/**
 * 自動偵測文字 Buffer 編碼並解碼為 JavaScript UTF-16 字串
 * 特別針對大陸簡體 TXT 常見的 GB18030 / GBK / GB2312 / UTF-16 進行最佳化
 *
 * @param {Buffer} buffer
 * @returns {{ text: string, encoding: string }}
 */
function decodeTextBuffer(buffer) {
  if (!buffer || buffer.length === 0) {
    return { text: '', encoding: 'UTF-8' };
  }

  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  // 1. 優先檢查 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.slice(3).toString('utf8'), encoding: 'UTF-8 (BOM)' };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: iconv.decode(buf.slice(2), 'utf16-le'), encoding: 'UTF-16LE' };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: iconv.decode(buf.slice(2), 'utf16-be'), encoding: 'UTF-16BE' };
  }

  // 2. 檢查是否包含高於 0x7F 的位元組
  let hasNonAscii = false;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] > 0x7f) {
      hasNonAscii = true;
      break;
    }
  }
  if (!hasNonAscii) {
    return { text: buf.toString('utf8'), encoding: 'UTF-8 / ASCII' };
  }

  // 3. 嚴格 UTF-8 檢查（比統計偵測更可靠，可避免短 UTF-8 檔案被誤判為 GBK）
  if (isValidUtf8(buf)) {
    return { text: buf.toString('utf8'), encoding: 'UTF-8' };
  }

  // 4. 透過 chardet 偵測非 UTF-8 編碼（取前 64KB 樣本加速大檔偵測）
  const sample = buf.length > 65536 ? buf.subarray(0, 65536) : buf;
  const detected = (chardet.detect(sample) || '').toUpperCase();

  // GB 系列或常被誤判為西歐編碼的中文位元組流，一律以涵蓋最廣的 GB18030 解碼
  if (
    !detected ||
    detected.includes('GB') ||
    detected.includes('ISO-8859') ||
    detected.includes('WINDOWS-125') ||
    detected === 'ASCII'
  ) {
    return {
      text: iconv.decode(buf, 'gb18030'),
      encoding: detected && detected.includes('GB') ? detected : 'GB18030 (自動回退)',
    };
  }

  // 極短的簡體 GBK/GB18030 文字容易被 chardet 誤判為 Shift_JIS / EUC-KR / KOI8 等；
  // 針對非明確 UTF-16/Big5 結果，交叉驗證 GB18030 解碼品質（高比例標準漢字且無亂碼替換字元）
  if (!detected.includes('UTF-16') && !detected.includes('BIG5')) {
    const gbCandidate = iconv.decode(sample, 'gb18030');
    const cjkCount = (gbCandidate.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uff5e]/g) || []).length;
    const badCount = (gbCandidate.match(/\uFFFD/g) || []).length;
    const nonAsciiLen = (gbCandidate.match(/[^\x00-\x7f]/g) || []).length;
    if (badCount === 0 && nonAsciiLen > 0 && cjkCount / nonAsciiLen >= 0.85) {
      return {
        text: iconv.decode(buf, 'gb18030'),
        encoding: 'GB18030',
      };
    }
  }

  // 其他 chardet 明確識別且 iconv-lite 支援的編碼（如 BIG5、UTF-16LE 等）
  const normalizedEnc = detected.replace(/^UTF-16LE$/, 'utf16-le').replace(/^UTF-16BE$/, 'utf16-be');
  if (iconv.encodingExists(normalizedEnc)) {
    return {
      text: iconv.decode(buf, normalizedEnc),
      encoding: detected,
    };
  }

  // 最終安全回退 GB18030
  return {
    text: iconv.decode(buf, 'gb18030'),
    encoding: 'GB18030 (回退)',
  };
}

/**
 * 僅透過前 64KB 樣本偵測編碼名稱與 BOM 位元組數（適合超大檔案串流解碼）
 */
function detectEncodingFromSample(sampleBuf) {
  if (!sampleBuf || sampleBuf.length === 0) {
    return { encodingLabel: 'UTF-8', iconvEncoding: 'utf8', bomLength: 0 };
  }
  const buf = Buffer.isBuffer(sampleBuf) ? sampleBuf : Buffer.from(sampleBuf);

  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { encodingLabel: 'UTF-8 (BOM)', iconvEncoding: 'utf8', bomLength: 3 };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { encodingLabel: 'UTF-16LE', iconvEncoding: 'utf16-le', bomLength: 2 };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { encodingLabel: 'UTF-16BE', iconvEncoding: 'utf16-be', bomLength: 2 };
  }

  let hasNonAscii = false;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] > 0x7f) {
      hasNonAscii = true;
      break;
    }
  }
  if (!hasNonAscii) {
    return { encodingLabel: 'UTF-8 / ASCII', iconvEncoding: 'utf8', bomLength: 0 };
  }

  // 檢查樣本截斷處：移除末尾最多 3 bytes 可能被截斷的 UTF-8 尾碼再驗證
  let checkLen = buf.length;
  for (let back = 1; back <= 3 && buf.length - back >= 0; back++) {
    const b = buf[buf.length - back];
    if ((b & 0xc0) === 0xc0) {
      checkLen = buf.length - back;
      break;
    }
    if ((b & 0x80) === 0) break;
  }
  if (isValidUtf8(buf.subarray(0, checkLen))) {
    return { encodingLabel: 'UTF-8', iconvEncoding: 'utf8', bomLength: 0 };
  }

  const detected = (chardet.detect(buf) || '').toUpperCase();
  if (
    !detected ||
    detected.includes('GB') ||
    detected.includes('ISO-8859') ||
    detected.includes('WINDOWS-125') ||
    detected === 'ASCII'
  ) {
    return {
      encodingLabel: detected && detected.includes('GB') ? detected : 'GB18030 (自動回退)',
      iconvEncoding: 'gb18030',
      bomLength: 0,
    };
  }

  if (!detected.includes('UTF-16') && !detected.includes('BIG5')) {
    const gbCandidate = iconv.decode(buf, 'gb18030');
    const cjkCount = (gbCandidate.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uff5e]/g) || []).length;
    const badCount = (gbCandidate.match(/\uFFFD/g) || []).length;
    const nonAsciiLen = (gbCandidate.match(/[^\x00-\x7f]/g) || []).length;
    if (badCount === 0 && nonAsciiLen > 0 && cjkCount / nonAsciiLen >= 0.85) {
      return { encodingLabel: 'GB18030', iconvEncoding: 'gb18030', bomLength: 0 };
    }
  }

  const normalizedEnc = detected.replace(/^UTF-16LE$/, 'utf16-le').replace(/^UTF-16BE$/, 'utf16-be');
  if (iconv.encodingExists(normalizedEnc)) {
    return { encodingLabel: detected, iconvEncoding: normalizedEnc, bomLength: 0 };
  }

  return { encodingLabel: 'GB18030 (回退)', iconvEncoding: 'gb18030', bomLength: 0 };
}

function buildOutputFilename(converter, originalFilename, options) {
  const shouldConvertName = options.convertFilename !== false;
  const suffix = options.filenameSuffix !== undefined ? options.filenameSuffix : '_繁中';
  if (shouldConvertName) {
    return converter.convertFilename(originalFilename, suffix);
  }
  const extIdx = originalFilename.lastIndexOf('.');
  if (extIdx === -1) return `${originalFilename}${suffix}`;
  return `${originalFilename.slice(0, extIdx)}${suffix}${originalFilename.slice(extIdx)}`;
}

function mergeHits(target, source) {
  for (const [k, v] of Object.entries(source)) {
    target[k] = (target[k] || 0) + v;
  }
}

/**
 * 以串流方式逐塊（按換行安全切分，每塊約 256KB）將大型 TXT 檔轉換並直接寫入目標檔案，
 * 避免一次將數十 MB 長篇小說全部載入記憶體造成 OOM（特別適用於 512MB RAM 雲端環境）。
 */
async function processTxtFileToFile(inputPath, outputPath, options = {}) {
  const converter = options.converter || createConverter(options);
  const originalFilename = options.filename || 'document.txt';

  // 1. 讀取前 64KB 樣本偵測來源編碼
  const fd = fs.openSync(inputPath, 'r');
  const sampleBuf = Buffer.alloc(65536);
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, sampleBuf, 0, sampleBuf.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const { encodingLabel, iconvEncoding, bomLength } = detectEncodingFromSample(sampleBuf.subarray(0, bytesRead));

  const stats = {
    charCount: 0,
    changedChars: 0,
    glossaryHits: {},
  };

  // 2. 建立串流讀取 → 解碼 → 按行分塊轉換 → 串流寫入 UTF-8
  const CHUNK_CHAR_THRESHOLD = 128 * 1024; // 約 128K 字元 (~256KB) 安全換行切塊
  const readStream = fs.createReadStream(inputPath, { start: bomLength, highWaterMark: 128 * 1024 });
  const decodeStream = iconv.decodeStream(iconvEncoding);
  const writeStream = fs.createWriteStream(outputPath);

  if (options.addUtf8Bom) {
    writeStream.write(Buffer.from([0xef, 0xbb, 0xbf]));
  }

  let pendingText = '';

  const flushChunk = async (chunkStr) => {
    if (!chunkStr) return;
    const res = converter.convertWithStats(chunkStr);
    stats.charCount += res.charCount;
    stats.changedChars += res.changedChars;
    mergeHits(stats.glossaryHits, res.glossaryHits);
    if (!writeStream.write(res.text, 'utf8')) {
      await new Promise((resolve) => writeStream.once('drain', resolve));
    }
  };

  readStream.pipe(decodeStream);

  for await (const piece of decodeStream) {
    pendingText += piece;
    if (pendingText.length >= CHUNK_CHAR_THRESHOLD) {
      const lastNewline = pendingText.lastIndexOf('\n');
      if (lastNewline >= 0) {
        const toProcess = pendingText.slice(0, lastNewline + 1);
        pendingText = pendingText.slice(lastNewline + 1);
        await flushChunk(toProcess);
      } else if (pendingText.length >= CHUNK_CHAR_THRESHOLD * 4) {
        // 極端情況：超過 512K 字元都完全沒有換行，於句號處切分避免無上限累積
        const lastPeriod = Math.max(pendingText.lastIndexOf('。'), pendingText.lastIndexOf('.'));
        const cutPos = lastPeriod > 0 ? lastPeriod + 1 : CHUNK_CHAR_THRESHOLD;
        const toProcess = pendingText.slice(0, cutPos);
        pendingText = pendingText.slice(cutPos);
        await flushChunk(toProcess);
      }
    }
  }

  if (pendingText.length > 0) {
    await flushChunk(pendingText);
    pendingText = '';
  }

  await new Promise((resolve, reject) => {
    writeStream.on('finish', resolve);
    writeStream.on('error', reject);
    writeStream.end();
  });

  const outputSize = fs.statSync(outputPath).size;
  const outputFilename = buildOutputFilename(converter, originalFilename, options);

  return {
    type: 'txt',
    originalFilename,
    outputFilename,
    detectedEncoding: encodingLabel,
    outputEncoding: options.addUtf8Bom ? 'UTF-8 (BOM)' : 'UTF-8',
    outputPath,
    outputSize,
    stats,
  };
}

/**
 * 轉換 TXT Buffer 內容為台灣繁體用語 UTF-8 Buffer
 *
 * @param {Buffer} inputBuffer
 * @param {object} options
 * @param {string} [options.filename='output.txt']
 * @param {boolean} [options.addUtf8Bom=false]
 * @param {boolean} [options.convertFilename=true]
 * @param {string} [options.filenameSuffix='_繁中']
 * @param {object} [options.converter] 可傳入預先建立的 converter 實例
 */
function processTxtBuffer(inputBuffer, options = {}) {
  const converter = options.converter || createConverter(options);
  const originalFilename = options.filename || 'document.txt';

  const { text: originalText, encoding: detectedEncoding } = decodeTextBuffer(inputBuffer);

  // 若文字超過 256K 字元，分塊按行轉換以降低瞬間記憶體峰值
  const CHUNK_SIZE = 128 * 1024;
  let outputText = '';
  const stats = {
    charCount: 0,
    changedChars: 0,
    glossaryHits: {},
  };

  if (originalText.length <= CHUNK_SIZE * 2) {
    const result = converter.convertWithStats(originalText);
    outputText = result.text;
    stats.charCount = result.charCount;
    stats.changedChars = result.changedChars;
    stats.glossaryHits = result.glossaryHits;
  } else {
    const outParts = [];
    let pos = 0;
    const total = originalText.length;
    while (pos < total) {
      let end = Math.min(pos + CHUNK_SIZE, total);
      if (end < total) {
        const nl = originalText.indexOf('\n', end);
        if (nl !== -1 && nl - end < 65536) {
          end = nl + 1;
        }
      }
      const res = converter.convertWithStats(originalText.slice(pos, end));
      outParts.push(res.text);
      stats.charCount += res.charCount;
      stats.changedChars += res.changedChars;
      mergeHits(stats.glossaryHits, res.glossaryHits);
      pos = end;
    }
    outputText = outParts.join('');
  }

  const utf8Buffer = Buffer.from(outputText, 'utf8');
  const finalBuffer = options.addUtf8Bom
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8Buffer])
    : utf8Buffer;

  const outputFilename = buildOutputFilename(converter, originalFilename, options);

  return {
    type: 'txt',
    originalFilename,
    outputFilename,
    detectedEncoding,
    outputEncoding: options.addUtf8Bom ? 'UTF-8 (BOM)' : 'UTF-8',
    buffer: finalBuffer,
    text: outputText,
    stats,
  };
}

module.exports = {
  isValidUtf8,
  detectEncodingFromSample,
  decodeTextBuffer,
  processTxtFileToFile,
  processTxtBuffer,
};
