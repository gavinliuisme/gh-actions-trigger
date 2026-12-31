// ==UserScript==
// @name         GitHub Workflow 定时触发管理（Cloudflare Worker）
// @namespace    https://github.com/gavinliuisme
// @version      1.3.1
// @description  在自己仓库的 .github/workflows/*.yml 页面面包屑旁添加按钮，一键把当前 workflow 加入/移出 Cloudflare Worker 的定时触发列表（配合「KV + 管理 API」版 Worker，Worker 代码无需改动）
// @author       gavinliuisme
// @match        https://github.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * 使用前：
 * 1. 首次请求 Worker 时，油猴会弹窗询问跨域权限，点「允许」（可选「总是允许该域名」）即可
 * 2. 打开任意 GitHub 页面会自动弹出设置框：Worker 地址、ADMIN_TOKEN、GitHub 用户名
 *    之后可通过油猴菜单「⚙️ 设置」随时修改
 * 3. 打开 自己用户名/仓库/blob/分支/.github/workflows/xxx.yml 页面，
 *    面包屑右侧即出现「➕ 添加定时」按钮；已添加时显示「✅ 已定时」和「🗑 删除」
 * 4. 油猴菜单「📋 显示全部任务」可查看 Worker 里的所有定时任务并删除
 */

(function () {
  'use strict';

  // ===================== 配置（存油猴本地） =====================
  let workerUrl = GM_getValue('workerUrl', '');          // 如 https://your-worker.workers.dev
  let adminToken = GM_getValue('adminToken', '');        // Worker 的 ADMIN_TOKEN secret
  let myUser = GM_getValue('myUser', 'gavinliuisme');    // 只在该账号的仓库显示按钮

  // 无任何历史任务时，时间面板展示的常用预设（UTC cron，对应北京时间每天 03:28 / 03:52）
  const PRESET_CRONS = ['28 19 * * *', '52 19 * * *'];

  GM_registerMenuCommand('⚙️ 设置（Worker 地址 / Token / 用户名）', () => openSettings());
  GM_registerMenuCommand('📋 显示全部任务', showAllTasks);
  if (!workerUrl || !adminToken) setTimeout(() => openSettings(), 800);

  // 设置面板（与「显示全部任务」同风格弹框）
  function openSettings(afterSave) {
    const after = typeof afterSave === 'function' ? afterSave : null;
    closePanel();

    panel = document.createElement('div');
    panel.style.cssText = [
      'position:fixed', 'top:30vh', 'left:50%', 'transform:translateX(-50%)',
      'z-index:99999', 'width:360px',
      'padding:12px', 'border-radius:8px',
      'box-shadow:0 8px 24px rgba(140,149,159,.25)',
      'background:var(--bgColor-default, #ffffff)',
      'color:var(--fgColor-default, #1f2328)',
      'border:1px solid var(--borderColor-default, #d0d7de)',
      'font-size:12px'
    ].join(';');

    const title = document.createElement('div');
    title.textContent = '⚙️ 设置';
    title.style.cssText = 'font-weight:600;margin-bottom:4px;';
    panel.appendChild(title);

    const fields = [
      { key: 'workerUrl', label: 'Worker 地址', type: 'text', value: workerUrl, placeholder: 'https://your-worker.workers.dev' },
      { key: 'adminToken', label: 'ADMIN_TOKEN（Worker 的 secret）', type: 'password', value: adminToken, placeholder: 'openssl rand -hex 32 生成的值' },
      { key: 'myUser', label: 'GitHub 用户名（只在该账号仓库的 workflow 页面显示按钮）', type: 'text', value: myUser, placeholder: 'gavinliuisme' }
    ];

    const inputs = {};
    for (const f of fields) {
      const label = document.createElement('div');
      label.textContent = f.label;
      label.style.cssText = 'margin:8px 0 4px;color:var(--fgColor-muted, #59636e);';
      const input = document.createElement('input');
      input.type = f.type;
      input.value = f.value || '';
      input.placeholder = f.placeholder;
      input.style.cssText = [
        'width:100%', 'box-sizing:border-box', 'font-size:12px', 'padding:5px 8px', 'border-radius:6px',
        'border:1px solid var(--borderColor-default, #d0d7de)',
        'background:var(--bgColor-default, #ffffff)',
        'color:var(--fgColor-default, #1f2328)'
      ].join(';');
      inputs[f.key] = input;
      panel.appendChild(label);
      panel.appendChild(input);
    }

    async function saveSettings() {
      let u = inputs.workerUrl.value.trim().replace(/\/+$/, '');
      if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u; // 没写协议时自动补 https://
      const t = inputs.adminToken.value.trim();
      const us = inputs.myUser.value.trim();
      if (!u || !t || !us) { alert('三项都需要填写'); return; }
      workerUrl = u;
      adminToken = t;
      myUser = us;
      GM_setValue('workerUrl', workerUrl);
      GM_setValue('adminToken', adminToken);
      GM_setValue('myUser', myUser);
      closePanel();
      reset();
      if (after) after(); // 例如从「显示全部任务」进来的，保存后直接展示任务列表
    }

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px;margin-top:12px;justify-content:flex-end;';
    btnRow.appendChild(makeBtn('取消', () => closePanel()));
    btnRow.appendChild(makeBtn('保存', saveSettings));
    panel.appendChild(btnRow);

    const hint = document.createElement('div');
    hint.textContent = '输入 Enter 快速保存，点击页面空白处关闭';
    hint.style.cssText = 'color:var(--fgColor-muted, #59636e);margin-top:8px;text-align:right;';
    panel.appendChild(hint);

    Object.values(inputs).forEach(inp => {
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') saveSettings(); });
    });

    document.body.appendChild(panel);
  }

  // ===================== Worker 管理 API =====================
  // 脚本通过 GM_xmlhttpRequest 跨域直连 Worker，无需给 Worker 加 CORS
  function api(method, path, body) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url: workerUrl + path,
        headers: {
          'X-Admin-Token': adminToken,
          'Accept': 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        data: body ? JSON.stringify(body) : undefined,
        timeout: 15000,
        onload: r => {
          let data = null;
          try { data = r.responseText ? JSON.parse(r.responseText) : null; } catch (_) { /* 非 JSON */ }
          if (r.status >= 200 && r.status < 300) {
            resolve(data);
          } else {
            const msg = (data && data.error) || (r.responseText || '').slice(0, 120) || r.status;
            reject(new Error(`HTTP ${r.status}: ${msg}`));
          }
        },
        onerror: () => reject(new Error('网络错误（若油猴弹过跨域询问请点允许，并确认 Worker 地址正确）')),
        ontimeout: () => reject(new Error('请求超时'))
      });
    });
  }

  // 任务列表内存缓存：切页面时 30 秒内复用，减少重复请求；变更后通过 invalidate 清掉
  const TASKS_CACHE_TTL = 30000;
  let tasksCache = { ts: 0, data: null };

  async function getTasks(ttl = TASKS_CACHE_TTL) {
    if (ttl > 0 && tasksCache.data && Date.now() - tasksCache.ts < ttl) {
      return tasksCache.data;
    }
    const tasks = await api('GET', '/tasks');
    tasksCache = { ts: Date.now(), data: tasks };
    return tasks;
  }

  function invalidateTasksCache() {
    tasksCache = { ts: 0, data: null };
  }

  // ===================== 页面解析 =====================
  // 匹配 /owner/repo/blob/分支/.github/workflows/xxx.yml（分支名可含斜杠）
  function parsePage() {
    let path = location.pathname;
    try { path = decodeURIComponent(path); } catch (_) { /* 保持原样 */ }
    const m = path.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+?)\/(\.github\/workflows\/[^/]+\.ya?ml)$/i);
    if (!m) return null;
    return { owner: m[1], repo: m[2], branch: m[3], file: m[4].split('/').pop() };
  }

  const taskName = ctx => `${ctx.repo}-${ctx.file}-${ctx.branch}`;
  const cronList = t => Array.isArray(t.cron) ? t.cron : [t.cron];
  const matchTask = ctx => t =>
    t.user === ctx.owner && t.repo === ctx.repo &&
    t.workflow === ctx.file && t.branch === ctx.branch;

  // UTC cron → 北京时间（仅处理纯数字的分/时，复杂的显示原文）
  function cronToBeijing(cron) {
    const p = cron.trim().split(/\s+/);
    if (p.length !== 5 || !/^\d+$/.test(p[0]) || !/^\d+$/.test(p[1])) return '';
    const bj = (Number(p[1]) + 8) % 24;
    return `${String(bj).padStart(2, '0')}:${String(p[0]).padStart(2, '0')}`;
  }

  function cronDesc(task) {
    return cronList(task).map(c => cronToBeijing(c) || c).join(' / ');
  }

  // ===================== 注入锚点 =====================
  function findAnchor() {
    // 新版代码视图：面包屑导航（红框位置）
    const bc = document.querySelector('nav[data-testid="breadcrumbs"]');
    if (bc) return bc;
    // 兜底：代码视图置顶标题条
    const sticky = document.querySelector('#repos-sticky-header');
    if (sticky) return sticky;
    return null;
  }

  // ===================== 注入与渲染 =====================
  const injected = { key: '', bar: null };
  let panel = null;

  function tryInject() {
    const ctx = parsePage();

    // 离开了自己仓库的 workflow 文件页：清掉残留控件
    // （GitHub SPA 导航会复用代码页头部 DOM，切到普通文件页时旧控件会留在面包屑旁）
    if (!ctx || ctx.owner !== myUser) {
      if (injected.bar) {
        injected.bar.remove();
        injected.bar = null;
        injected.key = '';
      }
      return;
    }

    if (!workerUrl || !adminToken) return;

    const key = `${ctx.owner}/${ctx.repo}/${ctx.branch}/${ctx.file}`;
    if (injected.key === key && injected.bar && document.contains(injected.bar)) return;

    const anchor = findAnchor();
    if (!anchor) return; // 头部还没渲染完，下个周期再试

    closePanel();
    if (injected.bar) injected.bar.remove(); // 切到别的文件时清掉旧控件

    const bar = document.createElement('span');
    bar.className = 'ghc-trigger-bar';
    bar.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin-left:8px;vertical-align:middle;';
    anchor.insertAdjacentElement('afterend', bar);
    injected.key = key;
    injected.bar = bar;

    renderLoading(bar);
    refreshBar(bar, ctx);
  }

  function renderLoading(bar) {
    bar.innerHTML = '';
    const s = document.createElement('span');
    s.textContent = '⏳ 定时任务…';
    s.style.cssText = 'font-size:12px;color:var(--fgColor-muted, #59636e);';
    bar.appendChild(s);
  }

  async function refreshBar(bar, ctx, tasks) {
    if (!tasks) {
      try {
        tasks = await getTasks();
      } catch (e) {
        bar.innerHTML = '';
        bar.appendChild(makeBtn(`❌ ${e.message}`, null, '点击油猴菜单「⚙️ 设置」检查配置'));
        return;
      }
    }

    const task = tasks.find(matchTask(ctx));
    bar.innerHTML = '';

    if (!task) {
      bar.appendChild(makeBtn('➕ 添加定时', e => {
        e.stopPropagation();
        openPanel(bar, ctx, null, tasks);
      }, '把当前 workflow 加入 Worker 定时触发'));
    } else {
      bar.appendChild(makeBtn(`✅ 已定时：${cronDesc(task)}`, e => {
        e.stopPropagation();
        openPanel(bar, ctx, task, tasks);
      }, '点击可追加执行时间'));
      bar.appendChild(makeBtn('🗑 删除', async () => {
        if (!confirm(`确定从定时任务中删除「${task.name}」？（将删除其全部执行时间）`)) return;
        try {
          await deleteTask(task.name);
          refreshBar(bar, ctx);
        } catch (e) {
          alert('删除失败：' + e.message);
        }
      }, '从 Worker 配置中删除该任务'));
    }
  }

  function makeBtn(text, onclick, title) {
    const b = document.createElement('button');
    b.textContent = text;
    b.className = 'btn btn-sm';
    if (title) b.title = title;
    b.style.cssText = [
      'font-size:12px', 'padding:3px 10px', 'border-radius:6px', 'cursor:pointer',
      'border:1px solid var(--borderColor-default, #d0d7de)',
      'background:var(--bgColor-default, #f6f8fa)',
      'color:var(--fgColor-default, #1f2328)'
    ].join(';');
    if (onclick) {
      b.addEventListener('click', onclick);
    } else {
      b.disabled = true;
      b.style.cursor = 'default';
    }
    return b;
  }

  // ===================== 时间选择面板 =====================
  function closePanel() {
    if (panel) { panel.remove(); panel = null; }
  }

  function outsideClose(e) {
    if (panel && !panel.contains(e.target)) closePanel();
  }
  document.addEventListener('click', outsideClose);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closePanel();
  });

  function openPanel(bar, ctx, task, tasks) {
    closePanel();
    const rect = bar.getBoundingClientRect();

    panel = document.createElement('div');
    panel.style.cssText = [
      'position:fixed',
      `top:${rect.bottom + 8}px`,
      `left:${Math.max(12, rect.left - 60)}px`,
      'z-index:99999', 'width:320px', 'padding:10px', 'border-radius:8px',
      'box-shadow:0 8px 24px rgba(140,149,159,.25)',
      'background:var(--bgColor-default, #ffffff)',
      'color:var(--fgColor-default, #1f2328)',
      'border:1px solid var(--borderColor-default, #d0d7de)',
      'font-size:12px'
    ].join(';');

    const title = document.createElement('div');
    title.textContent = `⏰ ${ctx.repo} / ${ctx.file}（${ctx.branch}）`;
    title.style.cssText = 'font-weight:600;margin-bottom:2px;';
    panel.appendChild(title);

    const hint = document.createElement('div');
    hint.textContent = '选择执行时间（UTC cron，北京时间 = UTC + 8）；已添加项点击即可移除';
    hint.style.cssText = 'color:var(--fgColor-muted, #59636e);margin-bottom:8px;';
    panel.appendChild(hint);

    // 配置里已经用过的时间（未添加的点击添加，已添加的点击移除）；无任何历史时展示常用预设
    const used = [...new Set(tasks.flatMap(cronList))];
    const options = used.length
      ? used.map(c => ({ cron: c, preset: false }))
      : PRESET_CRONS.map(c => ({ cron: c, preset: true }));
    for (const opt of options) {
      const c = opt.cron;
      const already = task && cronList(task).includes(c);
      const row = document.createElement('button');
      row.textContent = `🕐 ${c}${cronToBeijing(c) ? '（北京 ' + cronToBeijing(c) + '）' : ''}${already ? ' · 已添加（点击移除）' : (opt.preset ? ' · 常用预设' : '')}`;
      row.style.cssText = [
        'display:block', 'width:100%', 'text-align:left', 'margin-bottom:6px',
        'padding:5px 8px', 'border-radius:6px', 'cursor:pointer',
        'border:1px solid var(--borderColor-default, #d0d7de)',
        'background:var(--bgColor-muted, #f6f8fa)',
        'color:var(--fgColor-default, #1f2328)'
      ].join(';');
      row.addEventListener('click', async () => {
        row.disabled = true;
        try {
          if (already) {
            await removeCron(ctx, task, c); // 移除该时段；时段清空时整任务删除
          } else {
            await saveTask(ctx, task, cronsOfTask(task).concat(c));
          }
          await refreshAfterChange(bar, ctx);
        } catch (e) {
          alert((already ? '移除失败：' : '添加失败：') + e.message);
          row.disabled = false;
        }
      });
      panel.appendChild(row);
    }

    // 自定义 cron
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;gap:6px;margin-top:4px;border-top:1px solid var(--borderColor-muted, #d8dee4);padding-top:8px;';

    const input = document.createElement('input');
    input.placeholder = '自定义 cron，如 0 20 * * *';
    input.style.cssText = [
      'flex:1', 'font-size:12px', 'padding:4px 6px', 'border-radius:6px',
      'border:1px solid var(--borderColor-default, #d0d7de)',
      'background:var(--bgColor-default, #ffffff)',
      'color:var(--fgColor-default, #1f2328)'
    ].join(';');
    wrap.appendChild(input);

    const ok = document.createElement('button');
    ok.textContent = '添加';
    ok.style.cssText = 'font-size:12px;padding:3px 10px;border-radius:6px;cursor:pointer;border:1px solid var(--borderColor-default, #d0d7de);background:var(--bgColor-muted, #f6f8fa);color:var(--fgColor-default, #1f2328);';
    ok.addEventListener('click', async () => {
      const v = input.value.trim();
      const parts = v.split(/\s+/);
      if (parts.length !== 5 || !/^[\d*,\-\s\/]+$/.test(v)) {
        alert('cron 格式不对：需要 5 段（分 时 日 月 周），UTC 时间，例如 28 19 * * *');
        return;
      }
      ok.disabled = true;
      try {
        await saveTask(ctx, task, cronsOfTask(task).concat(v));
        await refreshAfterChange(bar, ctx);
      } catch (e) {
        alert('添加失败：' + e.message);
        ok.disabled = false;
      }
    });
    wrap.appendChild(ok);
    panel.appendChild(wrap);

    document.body.appendChild(panel);
  }

  const cronsOfTask = task => task ? cronList(task) : [];

  // 删除任务并清掉列表缓存
  async function deleteTask(name) {
    await api('DELETE', `/tasks?name=${encodeURIComponent(name)}`);
    invalidateTasksCache();
  }

  // 保存任务：Worker PUT 为 upsert（存在按 name 更新，不存在则新增），无需先删后加
  async function saveTask(ctx, task, crons) {
    const payload = {
      name: task ? task.name : taskName(ctx),
      cron: crons.length === 1 ? crons[0] : crons,
      user: task ? task.user : ctx.owner,
      repo: task ? task.repo : ctx.repo,
      workflow: task ? task.workflow : ctx.file,
      branch: task ? task.branch : ctx.branch
    };
    await api('PUT', '/tasks', payload);
    invalidateTasksCache();
  }

  // 移除一个时段；若任务再无任何时段，则整个任务删除
  async function removeCron(ctx, task, cron) {
    const remaining = cronList(task).filter(c => c !== cron);
    if (remaining.length === 0) {
      await deleteTask(task.name);
    } else {
      await saveTask(ctx, task, remaining);
    }
  }

  // 变更后刷新：任务还在则面板保持打开并更新状态，任务被删空则关闭面板；同时更新面包屑旁按钮
  async function refreshAfterChange(bar, ctx) {
    const fresh = await getTasks(0); // 强制取最新并刷新缓存
    refreshBar(bar, ctx, fresh);
    const freshTask = fresh.find(matchTask(ctx));
    if (freshTask && panel) {
      openPanel(bar, ctx, freshTask, fresh);
    } else if (!freshTask) {
      closePanel();
    }
  }

  // ===================== 全部任务面板（油猴菜单入口） =====================
  async function showAllTasks() {
    if (!workerUrl || !adminToken) { openSettings(showAllTasks); return; }

    closePanel();
    panel = document.createElement('div');
    panel.style.cssText = [
      'position:fixed', 'top:30vh', 'left:50%', 'transform:translateX(-50%)',
      'z-index:99999', 'width:360px', 'max-height:60vh', 'overflow-y:auto',
      'padding:12px', 'border-radius:8px',
      'box-shadow:0 8px 24px rgba(140,149,159,.25)',
      'background:var(--bgColor-default, #ffffff)',
      'color:var(--fgColor-default, #1f2328)',
      'border:1px solid var(--borderColor-default, #d0d7de)',
      'font-size:12px'
    ].join(';');

    const loading = document.createElement('div');
    loading.textContent = '⏳ 加载中…';
    loading.style.cssText = 'color:var(--fgColor-muted, #59636e);';
    panel.appendChild(loading);
    document.body.appendChild(panel);

    let tasks;
    try {
      tasks = await getTasks(0); // 菜单手动打开，强制取最新
    } catch (e) {
      loading.textContent = `❌ ${e.message}`;
      return;
    }
    renderAllTasks(tasks);
  }

  function renderAllTasks(tasks) {
    if (!panel) return;
    panel.innerHTML = '';

    const title = document.createElement('div');
    title.textContent = `📋 全部定时任务（${tasks.length}）`;
    title.style.cssText = 'font-weight:600;margin-bottom:8px;';
    panel.appendChild(title);

    if (tasks.length === 0) {
      const empty = document.createElement('div');
      empty.textContent = '暂无任务。到自己仓库的 workflow 文件页添加。';
      empty.style.cssText = 'color:var(--fgColor-muted, #59636e);padding:4px 0;';
      panel.appendChild(empty);
      return;
    }

    const rows = [];
    for (const t of tasks) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:flex-start;gap:8px;padding:6px 0;border-bottom:1px solid var(--borderColor-muted, #d8dee4);';

      const info = document.createElement('div');
      info.style.cssText = 'flex:1;min-width:0;';
      const name = document.createElement('div');
      name.textContent = `• ${t.name}`;
      name.style.cssText = 'font-weight:600;word-break:break-all;';
      const meta = document.createElement('div');
      meta.textContent = cronList(t).map(c => `${c}${cronToBeijing(c) ? '（北京 ' + cronToBeijing(c) + '）' : ''}`).join('、');
      meta.style.cssText = 'color:var(--fgColor-muted, #59636e);margin-top:2px;';
      info.appendChild(name);
      info.appendChild(meta);
      row.appendChild(info);
      row.appendChild(makeBtn('🗑', async () => {
        if (!confirm(`确定删除任务「${t.name}」？（将删除其全部执行时间）`)) return;
        try {
          await deleteTask(t.name);
          showAllTasks(); // 删除后重新拉取并刷新面板
        } catch (e) {
          alert('删除失败：' + e.message);
        }
      }, '删除该任务'));

      rows.push(row);
      panel.appendChild(row);
    }
    rows[rows.length - 1].style.borderBottom = 'none';

    const hint = document.createElement('div');
    hint.textContent = '点击页面空白处关闭';
    hint.style.cssText = 'color:var(--fgColor-muted, #59636e);margin-top:8px;text-align:right;';
    panel.appendChild(hint);
  }

  // ===================== 入口 =====================
  function reset() {
    closePanel();
    if (injected.bar) { injected.bar.remove(); injected.bar = null; }
    injected.key = '';
    setTimeout(tryInject, 200);
  }

  setInterval(tryInject, 800); // 兼容 GitHub SPA 路由切换
})();
