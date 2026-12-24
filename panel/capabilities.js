(() => {
  const root = document.getElementById('capabilitySection');
  if (!root || window.parent === window) return;
  const CHANNEL = 'openchamber.sdk';
  const pending = new Map();
  let seq = 0;
  let ready = false;
  let waitingReady = null;
  let busy = false;
  let lastState = null;

  const post = message => window.parent.postMessage(message, '*');
  post({ channel: CHANNEL, v: 1, type: 'hello' });

  window.addEventListener('message', event => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || data.v !== 1) return;
    if (data.type === 'ready' && !ready) {
      ready = true;
      waitingReady?.();
      waitingReady = null;
    }
    if (data.type !== 'result' || !pending.has(data.id)) return;
    const entry = pending.get(data.id);
    pending.delete(data.id);
    clearTimeout(entry.timer);
    if (data.ok) entry.resolve(data.payload);
    else entry.reject(new Error(data.error || data.code || '宿主拒绝了请求'));
  });

  async function ensureReady() {
    if (ready) return;
    await new Promise(resolve => {
      waitingReady = resolve;
      setTimeout(() => { if (!ready) resolve(); }, 1500);
    });
  }

  async function request(method, path, body) {
    await ensureReady();
    const id = `cap-${Date.now().toString(36)}-${++seq}`;
    const payload = { method, path };
    if (body !== undefined) payload.body = JSON.stringify(body);
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('等待同步扩展服务超时，请确认扩展服务已启动')); }, 18_000);
      pending.set(id, { resolve, reject, timer });
      post({ channel: CHANNEL, v: 1, type: 'service-request', id, payload });
    });
    let data = {};
    if (result?.body) { try { data = JSON.parse(result.body); } catch { data = {}; } }
    if (!result || result.status < 200 || result.status >= 300) throw new Error(data.error || `服务返回 ${result?.status || '空响应'}`);
    return data;
  }

  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const LABELS = {
    ok: ['一致', 'ok'], missing: ['待安装', 'warn'], 'missing-secret': ['缺密钥', 'warn'], 'missing-dependency': ['缺依赖', 'warn'],
    'pending-restart': ['待重启', 'warn'], 'pending-approval': ['待确认权限', 'warn'], 'pending-remove': ['待清理', 'warn'],
    drifted: ['本机被修改', 'bad'], failed: ['失败', 'bad'], conflict: ['冲突', 'bad'], excluded: ['已排除', ''],
  };
  const KIND = { skill: 'Skill', plugin: '插件', extension: '扩展', mcp: 'MCP' };

  function message(text, tone = '') {
    const el = $('capMessage');
    el.className = tone ? `${tone}box` : 'hint';
    el.textContent = text || '';
  }

  function render(state) {
    lastState = state;
    $('capState').textContent = state.locked ? '同步库未解锁' : (state.job?.running ? '处理中…' : '已读取');
    $('capState').className = `badge ${state.locked ? 'warn' : 'ok'}`;
    if (!state.locked) {
      if (document.activeElement !== $('capDevice')) $('capDevice').value = state.deviceLabel || '';
      $('capAuto').checked = state.auto !== false;
    }
    const list = $('capList');
    if (state.locked) { list.innerHTML = '<li class="empty">先在主面板解锁同步库，再使用能力同步。</li>'; return; }
    const rows = state.rows || [];
    list.innerHTML = rows.length ? rows.map(row => {
      const [label, tone] = LABELS[row.state] || [row.state, 'warn'];
      const extra = row.expected === false ? '' : `${KIND[row.kind] || row.kind}${row.version ? ` · v${esc(row.version)}` : ''}`;
      const actions = [];
      if (row.state === 'pending-approval') actions.push(`<button class="small" data-cap-approve="${esc(row.id)}">我已在宿主中授权</button>`);
      if (row.id !== 'extension:encrypted-sync') actions.push(`<button class="small danger" data-cap-remove="${esc(row.id)}">移除</button>`);
      return `<li class="item"><div class="top"><span class="name">${esc(row.id)}</span><span class="badge ${tone}">${esc(label)}</span><span class="hint">${extra}</span><span class="grow"></span>${actions.join('')}</div><div class="hint">${esc(row.detail || '')}</div></li>`;
    }).join('') : '<li class="empty">还没有受管能力。先在一台已装好的电脑上点“采集本机能力”。</li>';
    for (const button of list.querySelectorAll('[data-cap-approve]')) button.onclick = () => quick(() => request('POST', '/capabilities/approve', { id: button.dataset.capApprove }));
    for (const button of list.querySelectorAll('[data-cap-remove]')) button.onclick = () => {
      if (!confirm(`移除能力 ${button.dataset.capRemove}？只清理本机受管内容，不会删除本机自行修改或添加的东西。`)) return;
      runJob('POST', '/capabilities/remove', { id: button.dataset.capRemove });
    };
    const secret = state.secrets || {};
    $('capSecretStatus').textContent = secret.unlocked ? '已解锁' : secret.configured ? '已锁定' : '尚未创建';
    $('capSecretStatus').className = `badge ${secret.unlocked ? 'ok' : secret.configured ? 'warn' : ''}`;
    $('capSecretCreate').classList.toggle('hidden', Boolean(secret.configured));
    $('capSecretUnlock').classList.toggle('hidden', !secret.configured || Boolean(secret.unlocked));
    $('capSecretPut').disabled = !secret.unlocked;
  }

  async function refresh() {
    try { render(await request('GET', '/capabilities/state')); }
    catch (error) { $('capState').textContent = '不可用'; $('capState').className = 'badge bad'; message(error.message, 'error'); }
  }

  async function pollJob() {
    for (let i = 0; i < 1800; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const state = await request('GET', '/capabilities/state');
      render(state);
      const job = state.job;
      if (!job || !job.running) {
        if (job?.error) throw new Error(job.error);
        return job;
      }
      message(`后台处理中：${job.kind}…`, 'warn');
    }
    throw new Error('能力任务仍在后台进行，稍后刷新状态');
  }

  async function runJob(method, path, body) {
    if (busy) return;
    busy = true; syncDisabled(true); message('正在提交…', 'warn');
    try {
      const first = await request(method, path, body);
      if (first.started === false) message('已有能力任务在运行，等待它结束…', 'warn');
      const job = await pollJob();
      if (job?.error) throw new Error(job.error);
      await refresh();
      message(job?.kind === 'capture' ? '本机能力已写入共享账本，并刷新了应用结果。' : '能力状态已刷新。', 'ok');
    } catch (error) { message(error.message, 'error'); }
    finally { busy = false; syncDisabled(false); }
  }

  function syncDisabled(disabled) {
    for (const id of ['capCapture', 'capSync', 'capRefresh', 'capSaveDevice']) $(id).disabled = disabled;
  }

  async function quick(task) {
    try { await task(); await refresh(); message('已更新。', 'ok'); }
    catch (error) { message(error.message, 'error'); }
  }

  $('capCapture').onclick = () => runJob('POST', '/capabilities/capture');
  $('capSync').onclick = () => runJob('POST', '/capabilities/sync');
  $('capRefresh').onclick = () => quick(refresh);
  $('capSaveDevice').onclick = () => quick(() => request('POST', '/config', { deviceLabel: $('capDevice').value }));
  $('capAuto').onchange = () => quick(() => request('POST', '/config', { capabilities: { auto: $('capAuto').checked } }));
  $('capSecretCreate').onclick = () => quick(async () => {
    const password = $('capSecretPass').value;
    if (password.length < 12) throw new Error('密钥库口令至少 12 位');
    await request('POST', '/capabilities/secrets/setup', { password });
    $('capSecretPass').value = '';
  });
  $('capSecretUnlock').onclick = () => quick(async () => {
    await request('POST', '/capabilities/secrets/unlock', { password: $('capSecretPass').value });
    $('capSecretPass').value = '';
  });
  $('capSecretPut').onclick = () => quick(async () => {
    const ref = $('capSecretRef').value.trim();
    const value = $('capSecretValue').value;
    if (!ref || !value) throw new Error('请填写密钥引用名和值');
    await request('POST', '/capabilities/secrets/put', { ref, value });
    $('capSecretValue').value = '';
    message('密钥已保存到独立密钥库；点“拉取并应用”后写入本机 MCP 配置。', 'ok');
  });

  void refresh();
  const timer = setInterval(() => { if (!busy && document.visibilityState === 'visible') void refresh(); }, 8000);
  window.addEventListener('pagehide', () => clearInterval(timer));
})();
