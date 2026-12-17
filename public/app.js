(() => {
  'use strict';

  const LOCAL_GLOSSARY_KEY = 'tw_zh_custom_glossary_v1';

  const state = {
    cloudMode: false,
    maxUploadSizeMb: 150,
    files: [],
    lastSuccessIds: [],
    builtinGlossary: [],
    customGlossary: {
      replacements: [],
      protectedWords: [],
      disabledBuiltins: [],
    },
    textDebounceTimer: null,
  };

  function loadLocalBrowserGlossary() {
    try {
      const raw = localStorage.getItem(LOCAL_GLOSSARY_KEY);
      if (!raw) return { replacements: [], protectedWords: [], disabledBuiltins: [] };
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

  function saveLocalBrowserGlossary(data) {
    try {
      localStorage.setItem(LOCAL_GLOSSARY_KEY, JSON.stringify(data));
    } catch (_err) {}
  }

  // DOM 參照
  const tabBtns = document.querySelectorAll('.tab-btn');
  const tabPanels = document.querySelectorAll('.tab-panel');
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('fileInput');
  const queueHeader = document.getElementById('queueHeader');
  const queueCount = document.getElementById('queueCount');
  const fileQueue = document.getElementById('fileQueue');
  const clearQueueBtn = document.getElementById('clearQueueBtn');
  const convertFilesBtn = document.getElementById('convertFilesBtn');

  const optTaiwanPhrases = document.getElementById('optTaiwanPhrases');
  const optBuiltinGlossary = document.getElementById('optBuiltinGlossary');
  const optCustomGlossary = document.getElementById('optCustomGlossary');
  const optConvertQuotes = document.getElementById('optConvertQuotes');
  const optConvertFilename = document.getElementById('optConvertFilename');
  const optAddBom = document.getElementById('optAddBom');
  const optSuffix = document.getElementById('optSuffix');

  const resultsCard = document.getElementById('resultsCard');
  const resultsSummary = document.getElementById('resultsSummary');
  const resultsList = document.getElementById('resultsList');
  const downloadZipBtn = document.getElementById('downloadZipBtn');

  const sourceText = document.getElementById('sourceText');
  const targetText = document.getElementById('targetText');
  const srcCharCount = document.getElementById('srcCharCount');
  const dstStatBadge = document.getElementById('dstStatBadge');
  const textHitsBox = document.getElementById('textHitsBox');
  const textHitsTags = document.getElementById('textHitsTags');
  const loadSampleBtn = document.getElementById('loadSampleBtn');
  const clearTextBtn = document.getElementById('clearTextBtn');
  const convertTextNowBtn = document.getElementById('convertTextNowBtn');
  const copyResultBtn = document.getElementById('copyResultBtn');

  const addRuleForm = document.getElementById('addRuleForm');
  const newRuleFrom = document.getElementById('newRuleFrom');
  const newRuleTo = document.getElementById('newRuleTo');
  const newRuleNote = document.getElementById('newRuleNote');
  const customRulesBody = document.getElementById('customRulesBody');

  const addProtectForm = document.getElementById('addProtectForm');
  const newProtectedWord = document.getElementById('newProtectedWord');
  const protectedWordsList = document.getElementById('protectedWordsList');

  const builtinCount = document.getElementById('builtinCount');
  const builtinCategoryFilter = document.getElementById('builtinCategoryFilter');
  const builtinSearch = document.getElementById('builtinSearch');
  const builtinGlossaryBody = document.getElementById('builtinGlossaryBody');
  const builtinMoreBar = document.getElementById('builtinMoreBar');
  const builtinLoadMoreBtn = document.getElementById('builtinLoadMoreBtn');
  const exportGlossaryBtn = document.getElementById('exportGlossaryBtn');
  const importGlossaryInput = document.getElementById('importGlossaryInput');
  let builtinDisplayLimit = 150;

  const toastEl = document.getElementById('toast');
  const serverStatus = document.getElementById('serverStatus');
  const shutdownBtn = document.getElementById('shutdownBtn');
  let toastTimer = null;

  if (shutdownBtn) {
    shutdownBtn.addEventListener('click', async () => {
      if (!confirm('確定要停止背景伺服器並關閉程式嗎？')) return;
      shutdownBtn.disabled = true;
      try {
        await fetch('/api/shutdown', { method: 'POST' });
        serverStatus.textContent = '背景程式已停止';
        serverStatus.classList.add('stopped');
        showToast('背景伺服器已停止，您現在可以關閉此瀏覽器分頁。');
      } catch (_err) {
        serverStatus.textContent = '背景程式已停止';
        serverStatus.classList.add('stopped');
        showToast('背景伺服器已停止。');
      }
    });
  }

  function showToast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function getOptions() {
    return {
      useTaiwanPhrases: optTaiwanPhrases.checked,
      useBuiltinGlossary: optBuiltinGlossary.checked,
      useCustomGlossary: optCustomGlossary.checked,
      convertQuotes: optConvertQuotes.checked,
      convertFilename: optConvertFilename.checked,
      addUtf8Bom: optAddBom.checked,
      filenameSuffix: optSuffix.value,
    };
  }

  // 分頁切換
  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      tabBtns.forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      tabPanels.forEach((panel) => {
        panel.classList.toggle('active', panel.id === `tab-${target}`);
      });
    });
  });

  // 關閉「台灣慣用語」時同步提示補充詞庫狀態
  optTaiwanPhrases.addEventListener('change', () => {
    optBuiltinGlossary.disabled = !optTaiwanPhrases.checked;
    if (sourceText.value.trim()) scheduleTextConvert();
  });

  [optBuiltinGlossary, optCustomGlossary, optConvertQuotes].forEach((el) => {
    el.addEventListener('change', () => {
      if (sourceText.value.trim()) scheduleTextConvert();
    });
  });

  // ====== 檔案佇列管理 ======
  function addFiles(fileList) {
    const incoming = Array.from(fileList || []);
    let added = 0;
    let skipped = 0;

    for (const file of incoming) {
      const lower = file.name.toLowerCase();
      if (!lower.endsWith('.txt') && !lower.endsWith('.epub')) {
        skipped += 1;
        continue;
      }
      const duplicate = state.files.some(
        (f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified
      );
      if (!duplicate) {
        state.files.push(file);
        added += 1;
      }
    }

    if (skipped > 0) {
      showToast(`已略過 ${skipped} 個不支援的檔案（僅接受 .txt 與 .epub）`);
    } else if (added > 0) {
      showToast(`已加入 ${added} 個檔案`);
    }
    renderFileQueue();
  }

  function renderFileQueue() {
    queueCount.textContent = String(state.files.length);
    queueHeader.hidden = state.files.length === 0;
    convertFilesBtn.disabled = state.files.length === 0;

    fileQueue.innerHTML = '';
    state.files.forEach((file, index) => {
      const isEpub = file.name.toLowerCase().endsWith('.epub');
      const li = document.createElement('li');
      li.className = 'file-item';
      li.innerHTML = `
        <div class="file-item-info">
          <span class="ext-badge ${isEpub ? 'epub' : 'txt'}">${isEpub ? 'EPUB' : 'TXT'}</span>
          <span class="file-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span>
          <span class="file-size">${formatSize(file.size)}</span>
        </div>
        <button type="button" class="btn btn-text" data-remove="${index}">移除</button>
      `;
      fileQueue.appendChild(li);
    });
  }

  fileQueue.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove]');
    if (!btn) return;
    const idx = Number(btn.dataset.remove);
    state.files.splice(idx, 1);
    renderFileQueue();
  });

  clearQueueBtn.addEventListener('click', () => {
    state.files = [];
    renderFileQueue();
  });

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener('change', () => {
    addFiles(fileInput.files);
    fileInput.value = '';
  });

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    addFiles(e.dataTransfer.files);
  });

  // ====== 執行檔案轉換 ======
  convertFilesBtn.addEventListener('click', async () => {
    if (state.files.length === 0) return;
    const opts = getOptions();
    const formData = new FormData();

    for (const file of state.files) {
      formData.append('files', file, file.name);
    }
    formData.append('useTaiwanPhrases', String(opts.useTaiwanPhrases));
    formData.append('useBuiltinGlossary', String(opts.useBuiltinGlossary));
    formData.append('useCustomGlossary', String(opts.useCustomGlossary));
    formData.append('convertQuotes', String(opts.convertQuotes));
    formData.append('convertFilename', String(opts.convertFilename));
    formData.append('addUtf8Bom', String(opts.addUtf8Bom));
    formData.append('filenameSuffix', opts.filenameSuffix);
    if (state.cloudMode) {
      formData.append('clientGlossary', JSON.stringify(state.customGlossary));
    }

    convertFilesBtn.disabled = true;
    const originalBtnText = convertFilesBtn.textContent;
    convertFilesBtn.textContent = '轉換處理中，請稍候...';

    try {
      const resp = await fetch('/api/convert-files', {
        method: 'POST',
        body: formData,
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || '檔案轉換失敗');
      }
      renderResults(data.results || []);
      showToast('檔案轉換完成！');
    } catch (err) {
      showToast(`轉換錯誤：${err.message}`);
    } finally {
      convertFilesBtn.disabled = state.files.length === 0;
      convertFilesBtn.textContent = originalBtnText;
    }
  });

  function renderResults(results) {
    resultsCard.hidden = false;
    resultsList.innerHTML = '';

    const successItems = results.filter((r) => r.ok);
    const failCount = results.length - successItems.length;
    state.lastSuccessIds = successItems.map((r) => r.id);

    resultsSummary.textContent = `共處理 ${results.length} 個檔案：成功 ${successItems.length} 個${failCount > 0 ? `，失敗 ${failCount} 個` : ''}`;
    const hasLargeTxt = successItems.some((r) => r.type === 'txt' && r.outputSize >= 2 * 1024 * 1024);
    downloadZipBtn.hidden = successItems.length < 2 && !hasLargeTxt;
    downloadZipBtn.textContent =
      successItems.length === 1 && hasLargeTxt ? '下載壓縮檔 (.zip 省流量)' : '全部打包下載 (.zip)';

    for (const item of results) {
      const div = document.createElement('div');
      div.className = `result-item ${item.ok ? '' : 'error'}`;

      if (!item.ok) {
        div.innerHTML = `
          <div class="result-top">
            <div class="result-names">${escapeHtml(item.originalFilename)}</div>
            <span style="color:var(--danger);font-weight:600;">轉換失敗</span>
          </div>
          <div class="result-meta" style="color:var(--danger);">${escapeHtml(item.error)}</div>
        `;
        resultsList.appendChild(div);
        continue;
      }

      const metaParts = [];
      if (item.type === 'txt') {
        metaParts.push(`偵測編碼：${escapeHtml(item.detectedEncoding)} → ${escapeHtml(item.outputEncoding)}`);
        metaParts.push(`總字數：${item.stats.charCount.toLocaleString()}`);
        metaParts.push(`異動字元：${item.stats.changedChars.toLocaleString()}`);
      } else {
        if (item.stats.originalTitle || item.stats.convertedTitle) {
          metaParts.push(
            `書名：《${escapeHtml(item.stats.originalTitle || '無')}》→《${escapeHtml(item.stats.convertedTitle || '無')}》`
          );
        }
        metaParts.push(`章節檔：${item.stats.processedHtmlFiles} 個`);
        metaParts.push(`保留資源檔：${item.stats.copiedAssetFiles} 個`);
        metaParts.push(`總字數：${item.stats.charCount.toLocaleString()}`);
      }
      metaParts.push(`輸出大小：${formatSize(item.outputSize)}`);

      const hitsHtml =
        item.stats.topGlossaryHits && item.stats.topGlossaryHits.length > 0
          ? `<div class="hits-box" style="margin-top:10px;padding:8px 10px;">
              <div class="hits-title" style="margin-bottom:6px;">補充／自訂台灣用語命中：</div>
              <div class="hits-tags">
                ${item.stats.topGlossaryHits
                  .map((h) => `<span class="hit-tag">${escapeHtml(h.pair)} ×${h.count}</span>`)
                  .join('')}
              </div>
            </div>`
          : '';

      div.innerHTML = `
        <div class="result-top">
          <div class="result-names">
            <span class="ext-badge ${item.type}">${item.type.toUpperCase()}</span>
            ${escapeHtml(item.originalFilename)}
            <span class="arrow">→</span>
            <strong>${escapeHtml(item.outputFilename)}</strong>
          </div>
          <a class="btn btn-primary btn-sm" href="${escapeHtml(item.downloadUrl)}">下載檔案</a>
        </div>
        <div class="result-meta">${metaParts.map((m) => `<span>${m}</span>`).join('')}</div>
        ${hitsHtml}
      `;
      resultsList.appendChild(div);
    }

    resultsCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  downloadZipBtn.addEventListener('click', async () => {
    if (state.lastSuccessIds.length === 0) return;
    try {
      const resp = await fetch('/api/download-zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: state.lastSuccessIds }),
      });
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.error || 'ZIP 打包失敗');
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = '繁體台灣用語轉換結果.zip';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      showToast(err.message);
    }
  });

  // ====== 文字即時試轉 ======
  async function convertLiveText() {
    const text = sourceText.value;
    srcCharCount.textContent = `${text.length.toLocaleString()} 字`;
    if (!text) {
      targetText.value = '';
      dstStatBadge.textContent = '等待輸入';
      textHitsBox.hidden = true;
      return;
    }

    const opts = getOptions();
    dstStatBadge.textContent = '轉換中...';

    try {
      const resp = await fetch('/api/convert-text', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          useTaiwanPhrases: opts.useTaiwanPhrases,
          useBuiltinGlossary: opts.useBuiltinGlossary,
          useCustomGlossary: opts.useCustomGlossary,
          convertQuotes: opts.convertQuotes,
          clientGlossary: state.cloudMode ? state.customGlossary : undefined,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || '轉換失敗');

      targetText.value = data.text;
      dstStatBadge.textContent = `已轉換 ${data.stats.changedChars.toLocaleString()} 字元`;

      const hits = Object.entries(data.stats.glossaryHits || {}).sort((a, b) => b[1] - a[1]);
      if (hits.length > 0) {
        textHitsBox.hidden = false;
        textHitsTags.innerHTML = hits
          .map(([pair, count]) => `<span class="hit-tag">${escapeHtml(pair)} ×${count}</span>`)
          .join('');
      } else {
        textHitsBox.hidden = true;
      }
    } catch (err) {
      dstStatBadge.textContent = '轉換失敗';
      showToast(err.message);
    }
  }

  function scheduleTextConvert() {
    clearTimeout(state.textDebounceTimer);
    state.textDebounceTimer = setTimeout(convertLiveText, 250);
  }

  sourceText.addEventListener('input', scheduleTextConvert);
  convertTextNowBtn.addEventListener('click', convertLiveText);

  clearTextBtn.addEventListener('click', () => {
    sourceText.value = '';
    targetText.value = '';
    srcCharCount.textContent = '0 字';
    dstStatBadge.textContent = '等待輸入';
    textHitsBox.hidden = true;
  });

  loadSampleBtn.addEventListener('click', () => {
    sourceText.value =
      '今天下午，这位著名的科技博主在短视频里分享道：“我的笔记本电脑内存不足，显卡也老了，连剪辑高清视频都会死机。好在我把项目文件都备份到了固态硬盘和U盘里。”\n\n' +
      '他还笑着补充说：“Don’t worry，周末我打算叫个外卖，吃份西红柿土豆炖牛腩，再去地铁站附近买个性价比高的充电宝，顺便给粉丝们在评论区点赞回复！”';
    convertLiveText();
  });

  copyResultBtn.addEventListener('click', async () => {
    if (!targetText.value) return;
    try {
      await navigator.clipboard.writeText(targetText.value);
      showToast('已複製轉換結果到剪貼簿');
    } catch (_err) {
      targetText.select();
      document.execCommand('copy');
      showToast('已複製轉換結果');
    }
  });

  // ====== 詞庫管理與環境偵測 ======
  async function detectServerMode() {
    try {
      const resp = await fetch('/api/health');
      const data = await resp.json();
      if (data && data.cloudMode) {
        state.cloudMode = true;
        state.maxUploadSizeMb = data.maxUploadSizeMb || 50;
        if (serverStatus) serverStatus.textContent = '雲端線上版';
        if (shutdownBtn) shutdownBtn.hidden = true;
        const dropHint = document.querySelector('.dropzone-hint');
        if (dropHint) {
          dropHint.textContent = `或點擊此區域瀏覽電腦檔案（支援多檔批次轉換，單檔最大 ${state.maxUploadSizeMb} MB）`;
        }
        const glossaryDesc = document.querySelector('#tab-glossary .muted-text');
        if (glossaryDesc) {
          glossaryDesc.textContent = '雲端模式：您的自訂詞彙與保護詞將儲存在目前瀏覽器本機，互不干擾，並可隨時匯出 JSON 備份。';
        }
      }
    } catch (_err) {}
  }

  async function loadGlossary() {
    try {
      const resp = await fetch('/api/glossary');
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || '讀取詞庫失敗');
      if (data.cloudMode) state.cloudMode = true;
      state.builtinGlossary = data.builtin || [];
      state.customGlossary = state.cloudMode
        ? loadLocalBrowserGlossary()
        : data.custom || { replacements: [], protectedWords: [], disabledBuiltins: [] };
      renderGlossaryUI();
    } catch (err) {
      showToast(`讀取詞庫失敗：${err.message}`);
    }
  }

  async function persistGlossary(successMsg = '詞庫設定已儲存') {
    if (state.cloudMode) {
      saveLocalBrowserGlossary(state.customGlossary);
      renderGlossaryUI();
      showToast(`${successMsg}（已存於瀏覽器）`);
      if (sourceText.value.trim()) convertLiveText();
      return;
    }
    try {
      const resp = await fetch('/api/glossary', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state.customGlossary),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || '儲存詞庫失敗');
      state.customGlossary = data.custom;
      renderGlossaryUI();
      showToast(successMsg);
      if (sourceText.value.trim()) convertLiveText();
    } catch (err) {
      showToast(`儲存失敗：${err.message}`);
    }
  }

  function renderGlossaryUI() {
    // 1. 自訂替換規則
    const rules = state.customGlossary.replacements || [];
    if (rules.length === 0) {
      customRulesBody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--muted);">尚未新增自訂詞彙規則</td></tr>';
    } else {
      customRulesBody.innerHTML = rules
        .map(
          (r, i) => `
          <tr>
            <td><strong>${escapeHtml(r.from)}</strong></td>
            <td>${escapeHtml(r.to)}</td>
            <td style="color:var(--muted);">${escapeHtml(r.note || '')}</td>
            <td><button type="button" class="btn btn-text" data-del-rule="${i}">刪除</button></td>
          </tr>`
        )
        .join('');
    }

    // 2. 保護詞
    const protectedWords = state.customGlossary.protectedWords || [];
    if (protectedWords.length === 0) {
      protectedWordsList.innerHTML = '<span class="muted-text">尚未加入保護詞</span>';
    } else {
      protectedWordsList.innerHTML = protectedWords
        .map(
          (w, i) => `
          <span class="chip">
            ${escapeHtml(w)}
            <button type="button" data-del-protect="${i}" title="移除">×</button>
          </span>`
        )
        .join('');
    }

    // 3. 內建補充詞庫分類下拉選單
    if (builtinCategoryFilter) {
      const prevVal = builtinCategoryFilter.value;
      const cats = [...new Set(state.builtinGlossary.map((i) => i.category || '其他'))];
      builtinCategoryFilter.innerHTML =
        '<option value="">全部分類</option>' +
        cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
      if (cats.includes(prevVal)) builtinCategoryFilter.value = prevVal;
    }
    renderBuiltinTable();
  }

  function renderBuiltinTable() {
    const q = (builtinSearch.value || '').trim().toLowerCase();
    const cat = builtinCategoryFilter ? builtinCategoryFilter.value : '';
    const disabledSet = new Set(state.customGlossary.disabledBuiltins || []);
    const filtered = state.builtinGlossary.filter((item) => {
      if (cat && (item.category || '其他') !== cat) return false;
      if (!q) return true;
      return (
        item.from.toLowerCase().includes(q) ||
        item.to.toLowerCase().includes(q) ||
        (item.category || '').toLowerCase().includes(q)
      );
    });

    builtinCount.textContent =
      filtered.length === state.builtinGlossary.length
        ? state.builtinGlossary.length.toLocaleString()
        : `${filtered.length.toLocaleString()} / ${state.builtinGlossary.length.toLocaleString()}`;

    const visible = filtered.slice(0, builtinDisplayLimit);
    builtinGlossaryBody.innerHTML = visible
      .map((item) => {
        const enabled = !disabledSet.has(item.from);
        return `
          <tr>
            <td>
              <input type="checkbox" data-toggle-builtin="${escapeHtml(item.from)}" ${enabled ? 'checked' : ''} />
            </td>
            <td><span class="meta-badge">${escapeHtml(item.category || '其他')}</span></td>
            <td>${escapeHtml(item.from)}</td>
            <td><strong>${escapeHtml(item.to)}</strong></td>
          </tr>`;
      })
      .join('');

    if (builtinMoreBar && builtinLoadMoreBtn) {
      const remaining = filtered.length - visible.length;
      builtinMoreBar.hidden = remaining <= 0;
      if (remaining > 0) {
        builtinLoadMoreBtn.textContent = `顯示更多詞條（尚有 ${remaining.toLocaleString()} 條）`;
      }
    }
  }

  addRuleForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const from = newRuleFrom.value.trim();
    const to = newRuleTo.value.trim();
    const note = newRuleNote.value.trim();
    if (!from || !to) return;

    const existingIdx = state.customGlossary.replacements.findIndex((r) => r.from === from);
    if (existingIdx >= 0) {
      state.customGlossary.replacements[existingIdx] = { from, to, note };
    } else {
      state.customGlossary.replacements.unshift({ from, to, note });
    }
    newRuleFrom.value = '';
    newRuleTo.value = '';
    newRuleNote.value = '';
    persistGlossary(`已新增規則：${from} → ${to}`);
  });

  customRulesBody.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-del-rule]');
    if (!btn) return;
    const idx = Number(btn.dataset.delRule);
    state.customGlossary.replacements.splice(idx, 1);
    persistGlossary('已刪除自訂規則');
  });

  addProtectForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const word = newProtectedWord.value.trim();
    if (!word) return;
    if (!state.customGlossary.protectedWords.includes(word)) {
      state.customGlossary.protectedWords.unshift(word);
    }
    newProtectedWord.value = '';
    persistGlossary(`已加入保護詞：${word}`);
  });

  protectedWordsList.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-del-protect]');
    if (!btn) return;
    const idx = Number(btn.dataset.delProtect);
    state.customGlossary.protectedWords.splice(idx, 1);
    persistGlossary('已移除保護詞');
  });

  builtinSearch.addEventListener('input', () => {
    builtinDisplayLimit = 150;
    renderBuiltinTable();
  });

  if (builtinCategoryFilter) {
    builtinCategoryFilter.addEventListener('change', () => {
      builtinDisplayLimit = 150;
      renderBuiltinTable();
    });
  }

  if (builtinLoadMoreBtn) {
    builtinLoadMoreBtn.addEventListener('click', () => {
      builtinDisplayLimit += 200;
      renderBuiltinTable();
    });
  }

  builtinGlossaryBody.addEventListener('change', (e) => {
    const checkbox = e.target.closest('[data-toggle-builtin]');
    if (!checkbox) return;
    const key = checkbox.dataset.toggleBuiltin;
    const set = new Set(state.customGlossary.disabledBuiltins || []);
    if (checkbox.checked) {
      set.delete(key);
    } else {
      set.add(key);
    }
    state.customGlossary.disabledBuiltins = [...set];
    persistGlossary(checkbox.checked ? `已啟用內建詞條：${key}` : `已停用內建詞條：${key}`);
  });

  exportGlossaryBtn.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state.customGlossary, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'custom-glossary-backup.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('已匯出詞庫 JSON 備份');
  });

  importGlossaryInput.addEventListener('change', async () => {
    const file = importGlossaryInput.files && importGlossaryInput.files[0];
    importGlossaryInput.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (typeof parsed !== 'object' || parsed === null) {
        throw new Error('JSON 格式不正確');
      }
      state.customGlossary = {
        replacements: Array.isArray(parsed.replacements) ? parsed.replacements : [],
        protectedWords: Array.isArray(parsed.protectedWords) ? parsed.protectedWords : [],
        disabledBuiltins: Array.isArray(parsed.disabledBuiltins) ? parsed.disabledBuiltins : [],
      };
      await persistGlossary('已成功匯入自訂詞庫！');
    } catch (err) {
      showToast(`匯入失敗：${err.message}`);
    }
  });

  // 初始化偵測環境模式並載入詞庫
  detectServerMode().then(loadGlossary);
})();
