'use strict';

const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const {
  createConverter,
  loadDefaultGlossary,
  loadCustomGlossary,
  saveCustomGlossary,
} = require('./src/converter');
const { processTxtFileToFile } = require('./src/txt-processor');
const { processEpubBuffer } = require('./src/epub-processor');

const IS_CLOUD = Boolean(process.env.RENDER || process.env.CLOUD_MODE === '1');
const HOST = process.env.HOST || (IS_CLOUD ? '0.0.0.0' : '127.0.0.1');
const BASE_PORT = Number(process.env.PORT || 3456);
const PUBLIC_DIR = path.resolve(__dirname, 'public');

// 使用系統臨時目錄 (/tmp) 儲存上傳與轉換結果，大幅降低 512MB RAM 雲端環境記憶體壓力
const WORK_TMP_DIR = path.join(os.tmpdir(), 'tw-zh-converter-tmp');
const UPLOAD_TMP_DIR = path.join(WORK_TMP_DIR, 'uploads');
const OUTPUT_TMP_DIR = path.join(WORK_TMP_DIR, 'outputs');
fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_TMP_DIR, { recursive: true });

const RESULT_TTL_MS = IS_CLOUD ? 10 * 60 * 1000 : 30 * 60 * 1000;
const MAX_CACHED_RESULTS = IS_CLOUD ? 20 : 100;
const convertedStore = new Map();

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (_err) {}
}

function cleanupExpiredResults() {
  const now = Date.now();
  for (const [id, item] of convertedStore.entries()) {
    if (now - item.createdAt > RESULT_TTL_MS) {
      safeUnlink(item.filePath);
      convertedStore.delete(id);
    }
  }
  while (convertedStore.size > MAX_CACHED_RESULTS) {
    const oldestKey = convertedStore.keys().next().value;
    const oldest = convertedStore.get(oldestKey);
    if (oldest) safeUnlink(oldest.filePath);
    convertedStore.delete(oldestKey);
  }
}

setInterval(cleanupExpiredResults, 5 * 60 * 1000).unref();

/**
 * 修正 Multer 在某些瀏覽器／環境下以 latin1 解碼 UTF-8 檔名造成的亂碼問題
 */
function decodeUploadedFilename(rawName) {
  if (!rawName) return 'untitled';
  try {
    // 若字串全在 latin1 範圍但轉成 UTF-8 後包含有效中文且不含替換字元，視為 UTF-8 bytes 被誤當 latin1
    if (/^[\x00-\xff]+$/.test(rawName)) {
      const candidate = Buffer.from(rawName, 'latin1').toString('utf8');
      if (!candidate.includes('\uFFFD') && /[\u4e00-\u9fff]/.test(candidate)) {
        return candidate;
      }
    }
  } catch (_err) {
    // 忽略並回傳原名稱
  }
  return rawName;
}

function parseBool(val, defaultVal) {
  if (val === undefined || val === null || val === '') return defaultVal;
  if (typeof val === 'boolean') return val;
  const s = String(val).toLowerCase().trim();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  return defaultVal;
}

function buildContentDisposition(filename) {
  const encoded = encodeURIComponent(filename).replace(/['()]/g, escape).replace(/\*/g, '%2A');
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function parseClientGlossary(raw) {
  if (!raw) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch (_err) {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;
  return {
    replacements: Array.isArray(obj.replacements)
      ? obj.replacements
          .filter((r) => r && typeof r.from === 'string' && typeof r.to === 'string' && r.from.trim() !== '')
          .slice(0, 500)
          .map((r) => ({ from: r.from.trim(), to: r.to.trim() }))
      : [],
    protectedWords: Array.isArray(obj.protectedWords)
      ? obj.protectedWords
          .filter((w) => typeof w === 'string' && w.trim() !== '')
          .slice(0, 500)
          .map((w) => w.trim())
      : [],
    disabledBuiltins: Array.isArray(obj.disabledBuiltins)
      ? obj.disabledBuiltins.filter((w) => typeof w === 'string' && w.trim() !== '').slice(0, 2000)
      : [],
  };
}

function createApp(appConfig = {}) {
  const isCloudMode = appConfig.cloudMode !== undefined ? Boolean(appConfig.cloudMode) : IS_CLOUD;
  const maxUploadSizeMb = isCloudMode ? 50 : 150;
  const maxUploadFiles = isCloudMode ? 20 : 50;

  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use(express.static(PUBLIC_DIR));

  const upload = multer({
    dest: UPLOAD_TMP_DIR,
    limits: {
      fileSize: maxUploadSizeMb * 1024 * 1024,
      files: maxUploadFiles,
    },
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      name: 'tw-zh-converter',
      version: '1.0.0',
      offline: !isCloudMode,
      cloudMode: isCloudMode,
      maxUploadSizeMb,
      maxUploadFiles,
      pid: isCloudMode ? undefined : process.pid,
    });
  });

  // 供本機網頁介面安全關閉背景伺服器（雲端公開模式停用此功能，避免遭外部訪客關閉）
  app.post('/api/shutdown', (_req, res) => {
    if (isCloudMode) {
      return res.status(403).json({ ok: false, error: '雲端公開模式不支援遠端關閉伺服器。' });
    }
    res.json({ ok: true, message: '背景伺服器即將停止。' });
    setTimeout(() => {
      process.exit(0);
    }, 250);
  });

  // 即時純文字轉換 API
  app.post('/api/convert-text', (req, res) => {
    try {
      const body = req.body || {};
      const text = typeof body.text === 'string' ? body.text : '';
      const clientGlossary = isCloudMode ? parseClientGlossary(body.clientGlossary) : null;
      const useCustom = parseBool(body.useCustomGlossary, true);
      const options = {
        useTaiwanPhrases: parseBool(body.useTaiwanPhrases, true),
        useBuiltinGlossary: parseBool(body.useBuiltinGlossary, true),
        useCustomGlossary: isCloudMode ? false : useCustom,
        convertQuotes: parseBool(body.convertQuotes, true),
        customReplacements: isCloudMode && useCustom && clientGlossary ? clientGlossary.replacements : null,
        protectedWords: isCloudMode && useCustom && clientGlossary ? clientGlossary.protectedWords : null,
        disabledBuiltins: isCloudMode && clientGlossary ? clientGlossary.disabledBuiltins : null,
      };

      const converter = createConverter(options);
      const result = converter.convertWithStats(text);

      res.json({
        ok: true,
        text: result.text,
        stats: {
          charCount: result.charCount,
          changedChars: result.changedChars,
          glossaryHits: result.glossaryHits,
        },
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || '文字轉換發生未知錯誤' });
    }
  });

  // 批次檔案轉換 API（支援 .txt 與 .epub）
  app.post('/api/convert-files', upload.array('files', maxUploadFiles), async (req, res) => {
    try {
      cleanupExpiredResults();
      const files = req.files || [];
      if (files.length === 0) {
        return res.status(400).json({ ok: false, error: '請至少選擇一個 .txt 或 .epub 檔案。' });
      }

      const body = req.body || {};
      const clientGlossary = isCloudMode ? parseClientGlossary(body.clientGlossary) : null;
      const useCustom = parseBool(body.useCustomGlossary, true);
      const convOptions = {
        useTaiwanPhrases: parseBool(body.useTaiwanPhrases, true),
        useBuiltinGlossary: parseBool(body.useBuiltinGlossary, true),
        useCustomGlossary: isCloudMode ? false : useCustom,
        convertQuotes: parseBool(body.convertQuotes, true),
        customReplacements: isCloudMode && useCustom && clientGlossary ? clientGlossary.replacements : null,
        protectedWords: isCloudMode && useCustom && clientGlossary ? clientGlossary.protectedWords : null,
        disabledBuiltins: isCloudMode && clientGlossary ? clientGlossary.disabledBuiltins : null,
      };
      const addUtf8Bom = parseBool(body.addUtf8Bom, false);
      const convertFilename = parseBool(body.convertFilename, true);
      const filenameSuffix = body.filenameSuffix !== undefined ? String(body.filenameSuffix) : '_繁中';

      const converter = createConverter(convOptions);
      const results = [];

      for (const file of files) {
        const originalName = decodeUploadedFilename(file.originalname);
        const ext = path.extname(originalName).toLowerCase();
        const id = crypto.randomBytes(12).toString('hex');
        const outTmpPath = path.join(OUTPUT_TMP_DIR, `${id}${ext || '.out'}`);

        try {
          let processed;
          let outputSize = 0;

          if (ext === '.txt') {
            processed = await processTxtFileToFile(file.path, outTmpPath, {
              filename: originalName,
              addUtf8Bom,
              convertFilename,
              filenameSuffix,
              converter,
            });
            outputSize = processed.outputSize;
          } else if (ext === '.epub') {
            const epubInputBuf = fs.readFileSync(file.path);
            processed = await processEpubBuffer(epubInputBuf, {
              filename: originalName,
              convertFilename,
              filenameSuffix,
              converter,
            });
            fs.writeFileSync(outTmpPath, processed.buffer);
            outputSize = processed.buffer.length;
          } else {
            results.push({
              ok: false,
              originalFilename: originalName,
              error: `不支援的檔案格式「${ext || '無副檔名'}」，僅支援 .txt 與 .epub。`,
            });
            continue;
          }

          convertedStore.set(id, {
            id,
            filename: processed.outputFilename,
            mimeType: ext === '.epub' ? 'application/epub+zip' : 'text/plain; charset=utf-8',
            filePath: outTmpPath,
            size: outputSize,
            createdAt: Date.now(),
          });

          // 排序前 30 個高頻詞彙命中紀錄供前端顯示
          const topGlossaryHits = Object.entries(processed.stats.glossaryHits || {})
            .sort((a, b) => b[1] - a[1])
            .slice(0, 30)
            .map(([pair, count]) => ({ pair, count }));

          results.push({
            ok: true,
            id,
            type: processed.type,
            originalFilename: processed.originalFilename,
            outputFilename: processed.outputFilename,
            originalSize: file.size,
            outputSize,
            detectedEncoding: processed.detectedEncoding || 'UTF-8',
            outputEncoding: processed.outputEncoding || 'UTF-8',
            stats: {
              charCount: processed.stats.charCount,
              changedChars: processed.stats.changedChars,
              processedHtmlFiles: processed.stats.processedHtmlFiles,
              processedOpfFiles: processed.stats.processedOpfFiles,
              processedNcxFiles: processed.stats.processedNcxFiles,
              copiedAssetFiles: processed.stats.copiedAssetFiles,
              originalTitle: processed.stats.originalTitle,
              convertedTitle: processed.stats.convertedTitle,
              topGlossaryHits,
            },
            downloadUrl: `/api/download/${id}`,
          });
        } catch (fileErr) {
          safeUnlink(outTmpPath);
          results.push({
            ok: false,
            originalFilename: originalName,
            error: fileErr.message || '檔案轉換失敗',
          });
        } finally {
          // 處理完成立即刪除上傳暫存檔，釋放空間
          safeUnlink(file.path);
        }
      }

      res.json({ ok: true, results });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || '伺服器處理檔案時發生錯誤' });
    }
  });

  // 單檔串流下載（不將整個大檔一次讀進記憶體）
  app.get('/api/download/:id', (req, res) => {
    const item = convertedStore.get(req.params.id);
    if (!item || !fs.existsSync(item.filePath)) {
      return res.status(404).json({ ok: false, error: '找不到該轉換檔案（可能已逾時清除），請重新轉換。' });
    }
    res.setHeader('Content-Type', item.mimeType);
    res.setHeader('Content-Disposition', buildContentDisposition(item.filename));
    res.setHeader('Content-Length', item.size);
    const stream = fs.createReadStream(item.filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
    });
    stream.pipe(res);
  });

  // 批次（或單一大檔省流量）ZIP 串流打包下載
  app.post('/api/download-zip', (req, res) => {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
    const items = ids.map((id) => convertedStore.get(id)).filter((item) => item && fs.existsSync(item.filePath));

    if (items.length === 0) {
      return res.status(404).json({ ok: false, error: '找不到可打包下載的檔案，請重新轉換。' });
    }

    const zipName = items.length === 1 ? `${path.basename(items[0].filename, path.extname(items[0].filename))}.zip` : '繁體台灣用語轉換結果.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', buildContentDisposition(zipName));

    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.on('error', (err) => {
      if (!res.headersSent) {
        res.status(500).json({ ok: false, error: err.message });
      } else {
        res.end();
      }
    });
    archive.pipe(res);

    // 避免同批次內檔名重複
    const usedNames = new Map();
    for (const item of items) {
      let entryName = item.filename;
      const count = usedNames.get(entryName) || 0;
      usedNames.set(entryName, count + 1);
      if (count > 0) {
        const ext = path.extname(entryName);
        const base = path.basename(entryName, ext);
        entryName = `${base}_${count + 1}${ext}`;
      }
      archive.file(item.filePath, { name: entryName });
    }

    archive.finalize();
  });

  // 詞彙表讀取 API
  app.get('/api/glossary', (_req, res) => {
    try {
      const builtin = loadDefaultGlossary();
      const custom = isCloudMode
        ? { replacements: [], protectedWords: [], disabledBuiltins: [] }
        : loadCustomGlossary();
      res.json({
        ok: true,
        cloudMode: isCloudMode,
        builtin,
        custom,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 詞彙表更新 API（雲端模式下個人詞庫由瀏覽器 localStorage 保存，不修改伺服器共檔）
  app.put('/api/glossary', (req, res) => {
    if (isCloudMode) {
      return res.status(403).json({
        ok: false,
        error: '雲端模式下個人詞庫自動儲存在您的瀏覽器本機，不寫入伺服器硬碟。',
      });
    }
    try {
      const saved = saveCustomGlossary(req.body || {});
      res.json({ ok: true, custom: saved });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Multer 錯誤處理
  app.use((err, _req, res, _next) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ ok: false, error: `單一檔案大小超過 ${maxUploadSizeMb}MB 上限。` });
    }
    if (err) {
      return res.status(400).json({ ok: false, error: err.message || '請求格式錯誤' });
    }
  });

  return app;
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

function startServer(port = BASE_PORT, maxAttempts = 20, appConfig = {}) {
  return new Promise((resolve, reject) => {
    const isCloud = appConfig.cloudMode !== undefined ? Boolean(appConfig.cloudMode) : IS_CLOUD;
    const app = createApp(appConfig);
    let attempt = 0;

    function tryListen(currentPort) {
      const server = app.listen(currentPort, HOST, () => {
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : currentPort;
        const url = `http://${HOST}:${actualPort}`;
        console.log(`簡繁台灣用語轉換工具已啟動：${url}（模式：${isCloud ? '雲端線上版' : '本機離線版'}）`);
        if (!isCloud && process.env.AUTO_OPEN === '1') {
          openBrowser(url);
        }
        resolve({ server, app, port: actualPort, url });
      });

      server.on('error', (err) => {
        if (err.code === 'EADDRINUSE' && attempt < maxAttempts) {
          attempt += 1;
          tryListen(currentPort + 1);
        } else {
          reject(err);
        }
      });
    }

    tryListen(port);
  });
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('[錯誤] 伺服器啟動失敗：', err.message);
    process.exit(1);
  });
}

module.exports = {
  createApp,
  startServer,
};
