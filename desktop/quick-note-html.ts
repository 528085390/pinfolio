/** 沙盒随手记。数据只经本窗口的预加载桥接传给主进程。 */
export function getQuickNoteHtml(_targetUrl: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
  <title>随手记便签</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: #111315;
      color: #e6e6e6;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      user-select: none;
    }
    .container {
      display: flex;
      flex-direction: column;
      height: 100%;
      padding: 12px 14px;
      gap: 8px;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      line-height: 1;
    }
    .title {
      font-size: 13px;
      font-weight: 600;
      color: #f0f0f0;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .title .icon {
      color: #d97757;
      font-size: 14px;
    }
    .shortcut-tip {
      font-size: 11px;
      color: #7d8590;
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    }
    .input-wrapper {
      flex: 1;
      display: flex;
      flex-direction: column;
      position: relative;
    }
    textarea {
      flex: 1;
      width: 100%;
      background: #181b1e;
      border: 1px solid #2d3135;
      border-radius: 6px;
      padding: 8px 10px;
      color: #e6e6e6;
      font-size: 13px;
      line-height: 1.5;
      font-family: inherit;
      resize: none;
      outline: none;
      transition: border-color 0.15s;
    }
    textarea:focus {
      border-color: #d97757;
    }
    .tag-bar {
      min-height: 20px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
      padding: 2px 0;
    }
    .tag-bar { max-height: 22px; overflow: hidden; }
    .controls { display: flex; gap: 6px; }
    .controls > * {
      background: #202428; color: #ced5dc; border: 1px solid #393f45;
      border-radius: 5px; font: inherit; font-size: 12px; padding: 4px 7px;
    }
    .controls button { cursor: pointer; }
    #incident { width: 90px; }
    #queue { margin-left: auto; }
    dialog { width: 94%; border: 1px solid #393f45; background: #181b1e; color: inherit; border-radius: 8px; padding: 12px; }
    dialog::backdrop { background: #0009; }
    dialog textarea { height: 120px; margin-bottom: 6px; }
    #pendingTitle { margin-right: auto; }
    #removePending { color: #ffbc92; }
    #review, #discard { color: #ffbc92; }
    .tag-chip {
      font-size: 11px;
      background: rgba(217, 119, 87, 0.15);
      color: #d97757;
      padding: 1px 6px;
      border-radius: 4px;
      border: 1px solid rgba(217, 119, 87, 0.3);
      line-height: 1.4;
    }
    .footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-top: 2px;
    }
    .pin-label {
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      color: #8b949e;
      cursor: pointer;
    }
    .pin-label input[type="checkbox"] {
      accent-color: #d97757;
      cursor: pointer;
      margin: 0;
    }
    .status-feedback {
      font-size: 12px;
      color: #7d8590;
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .status-feedback.success {
      color: #3fb950;
      font-weight: 500;
    }
    .status-feedback.error {
      color: #f85149;
    }
    .save-btn {
      background: #d97757;
      color: #fff;
      border: none;
      border-radius: 5px;
      padding: 6px 16px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.15s;
    }
    .save-btn:hover:not(:disabled) {
      background: #e08365;
    }
    .save-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="title"><span class="icon">📌</span>随手记便签</div>
      <div class="shortcut-tip">Ctrl+Enter 保存 · Esc 关闭</div>
    </div>
    <div class="controls">
      <select id="mode" aria-label="便签类型"><option value="note">普通便签</option><option value="review">故障复盘</option></select>
      <input id="incident" aria-label="故障编号" inputmode="numeric" placeholder="故障编号" hidden>
      <button id="queue" title="立即检测并同步">检测中</button>
      <button id="pending" hidden>待发</button>
      <button id="review" hidden>待核对</button>
      <button id="later" hidden>稍后</button>
      <button id="discard" hidden>删除草稿</button>
    </div>
    <div class="input-wrapper">
      <textarea id="noteInput" autofocus placeholder="随时记一笔... 支持 #标签"></textarea>
    </div>
    <div id="tagPreview" class="tag-bar"></div>
    <div class="footer">
      <label class="pin-label">
        <input type="checkbox" id="pinnedCheckbox">
        <span>置顶</span>
      </label>
      <div id="statusFeedback" class="status-feedback"></div>
      <button id="saveBtn" class="save-btn">保存便签</button>
    </div>
  </div>

  <dialog id="preview" aria-labelledby="pendingTitle">
    <textarea readonly id="pendingText" aria-label="待发正文"></textarea>
    <div class="controls">
      <span id="pendingTitle"></span>
      <button id="nextPending">下一条</button>
      <button id="removePending">删除待发</button>
      <button id="closePreview">关闭</button>
    </div>
  </dialog>
  <script>
    const noteInput = document.getElementById('noteInput');
    const tagPreview = document.getElementById('tagPreview');
    const pinnedCheckbox = document.getElementById('pinnedCheckbox');
    const statusFeedback = document.getElementById('statusFeedback');
    const saveBtn = document.getElementById('saveBtn');

    // 标签解析正则：行首或空格标点前导的 #标签
    const TAG_RE = /(?:^|[\\s(（\\[【,，、。．！!？?；;：:>"'“”‘’《》「」『』])#([\\p{L}\\p{N}_\\-\\/]+)/gu;

    function extractTags(text) {
      const out = new Set();
      for (const m of text.matchAll(TAG_RE)) {
        const t = m[1].replace(/[.,;:!?]+$/, '');
        if (t) out.add(t);
      }
      return Array.from(out);
    }

    function updateTagPreview() {
      const tags = extractTags(noteInput.value);
      tagPreview.innerHTML = tags.map(t => '<span class="tag-chip">#' + escapeHtml(t) + '</span>').join('');
    }

    function escapeHtml(str) {
      return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    noteInput.addEventListener('input', () => {
      updateTagPreview();
      awaiting = false;
      if (!editing) message('');
    });

    window.addEventListener('focus', () => {
      noteInput.focus();
    });

    window.addEventListener('keydown', (e) => {
      if (preview.open) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        window.close();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        submitNote();
      }
    });

    saveBtn.addEventListener('click', () => {
      submitNote();
    });

    const mode = document.getElementById('mode');
    const incident = document.getElementById('incident');
    const queue = document.getElementById('queue');
    const pending = document.getElementById('pending');
    const preview = document.getElementById('preview');
    const pendingText = document.getElementById('pendingText');
    const pendingTitle = document.getElementById('pendingTitle');
    const removePending = document.getElementById('removePending');
    const nextPending = document.getElementById('nextPending');
    let viewed = '';
    async function showPending(cursor) {
      const data = await window.drafts.status(cursor);
      if (!data?.pending) {
        preview.close();
        return refresh();
      }
      const d = data.pending;
      viewed = d.id;
      pendingText.value = d.content;
      pendingTitle.textContent = d.incident ? '待发复盘 #' + d.incident : '待发便签' + (d.pinned ? ' · 置顶' : '');
      removePending.disabled = false;
      if (!preview.open) preview.showModal();
    }
    pending.onclick = () => showPending('');
    nextPending.onclick = () => showPending(viewed);
    document.getElementById('closePreview').onclick = () => preview.close();
    removePending.onclick = async () => {
      if (!confirm('删除这条待发草稿？')) return;
      removePending.disabled = nextPending.disabled = true;
      const ok = await window.drafts.removePending(viewed).catch(() => false);
      nextPending.disabled = false;
      preview.close();
      awaiting = false;
      message(ok ? '待发草稿已删除' : '删除失败，请核对同步状态', ok ? 'success' : 'error');
      await refresh();
    };
    const review = document.getElementById('review');
    const later = document.getElementById('later');
    const discard = document.getElementById('discard');
    const reasons = {
      uncertain: '请先核对服务端，重发可能重复',
      conflict: '已有不同复盘，请核对后处理',
      rejected: '服务拒绝，请检查编号并脱敏'
    };
    let current = null;
    let editing = '';
    let after = '';
    let awaiting = false;
    let isSubmitting = false;

    function message(text, style = '') {
      statusFeedback.className = 'status-feedback ' + style;
      statusFeedback.innerText = text;
    }

    function changeMode() {
      const isReview = mode.value === 'review';
      incident.hidden = !isReview;
      pinnedCheckbox.disabled = isReview;
      noteInput.placeholder = isReview ? '仅填复盘摘要，去除网址、原始消息和令牌（最多 4000 字）' : '随时记一笔... 支持 #标签';
    }

    async function refresh() {
      const previewId = preview.open ? viewed : '';
      const data = await window.drafts.status(previewId || after).catch(() => null);
      // 查询期间可能已切到下一条，旧结果不能关闭新预览或改变其删除权限。
      if (previewId !== (preview.open ? viewed : '')) return;
      if (!data) {
        queue.textContent = '本地存储不可用';
        return;
      }
      const labels = { limited: '限流等待', unknown: '未检测', online: '在线', offline: '离线或服务异常', login: '请登录非演示实例', storage: '本地写入异常' };
      queue.textContent = (data.sending ? '发送中' : labels[data.connection]) + ' · 本地 ' + data.count;
      pending.hidden = !data.pending || !!editing;
      if (preview.open && data.sending === viewed) {
        removePending.disabled = true;
        pendingTitle.textContent = '发送中';
      }
      if (preview.open && data.sending !== viewed) {
        if (!data.stillPending) preview.close();
        else if (pendingTitle.textContent === '发送中') {
          pendingTitle.textContent = '待发';
          removePending.disabled = false;
        }
      }
      if (awaiting && !data.count && !editing && !noteInput.value) {
        awaiting = false;
        message('✓ 便签已同步', 'success');
        setTimeout(() => {
          if (!isSubmitting && !editing && !noteInput.value && !incident.value && mode.value === 'note') window.close();
        }, 350);
      }
      current = data.review;
      review.hidden = !current || !!editing;
    }

    mode.onchange = changeMode;
    review.onclick = () => {
      if (!current || isSubmitting) return;
      if (noteInput.value && !confirm('替换当前未保存的输入？')) return;
      editing = current.id;
      mode.disabled = true;
      mode.value = current.incident ? 'review' : 'note';
      incident.value = current.incident;
      pinnedCheckbox.checked = current.pinned;
      noteInput.value = current.content;
      updateTagPreview();
      changeMode();
      pending.hidden = review.hidden = true;
      discard.hidden = later.hidden = false;
      message(reasons[current.state], 'error');
      saveBtn.textContent = '重新提交';
    };
    function resetForm() {
      noteInput.value = incident.value = editing = '';
      mode.value = 'note';
      mode.disabled = pinnedCheckbox.checked = false;
      discard.hidden = later.hidden = true;
      saveBtn.textContent = '保存便签';
      updateTagPreview();
      changeMode();
    }
    later.onclick = () => {
      if (!editing || isSubmitting || !confirm('保留原草稿，放弃本次修改？')) return;
      after = editing;
      resetForm();
      message('');
      noteInput.focus();
      refresh();
    };
    discard.onclick = () => {
      if (editing && confirm('删除这条本地草稿？服务端便签不受影响。')) submitNote(true);
    };
    queue.onclick = () => window.drafts.sync();
    window.addEventListener('online', () => window.drafts.sync());
    window.addEventListener('focus', () => window.drafts.sync());
    window.addEventListener('offline', () => window.drafts.sync());
    setInterval(() => { if (!document.hidden) refresh(); }, 1000);
    window.drafts.sync();
    refresh();

    async function submitNote(remove = false) {
      if (isSubmitting) return;
      const content = noteInput.value.trim();
      const id = mode.value === 'review' ? incident.value.trim() : '';
      if (!remove) {
        if (!content) return message('便签内容不能为空', 'error');
        if (mode.value === 'review' && (!/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id)) || content.length > 4000)) {
          return message('请检查故障编号和摘要长度', 'error');
        }
        if (editing && !confirm('已核对服务端，确认重新提交？普通便签可能重复。')) return;
      }
      isSubmitting = true;
      for (const field of [noteInput, saveBtn, mode, incident, pinnedCheckbox, discard]) field.disabled = true;
      try {
        const input = remove ? null : { content, incident: id, pinned: pinnedCheckbox.checked };
        if (!await window.drafts.save(input, editing)) throw Error();
        resetForm();
        awaiting = !remove;
        message(remove ? '本地草稿已删除' : '草稿已存本地', 'success');
        await refresh();
      } catch {
        message('未能写入本地，请保留输入', 'error');
      } finally {
        isSubmitting = false;
        for (const field of [noteInput, saveBtn, incident, discard]) field.disabled = false;
        mode.disabled = !!editing;
        changeMode();
        noteInput.focus();
      }
    }
  </script>
</body>
</html>`
}

export function getQuickNoteDataUrl(targetUrl: string): string {
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(getQuickNoteHtml(targetUrl))
}
