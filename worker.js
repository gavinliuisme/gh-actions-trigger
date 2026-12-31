// GitHub Actions 定时触发管理器 —— Cloudflare Worker
// 绑定要求：
//   KV binding: CONFIG（存 key "tasks"，值为任务 JSON 数组）
//   Secrets:    GH_TOKEN（GitHub PAT，触发用）、ADMIN_TOKEN（/tasks 管理 API 鉴权）
//   Cron 触发器：与 KV 中任务 cron 一致（UTC）
export default {
  async scheduled(event, env, ctx) {
    const tasks = await loadTasks(env);
    const matched = tasks.filter(t => cronsOf(t).includes(event.cron));

    if (matched.length === 0) {
      console.log(`⚠️ cron="${event.cron}" 无匹配任务`);
      return;
    }
    console.log(`📋 cron="${event.cron}" 命中 ${matched.length} 个任务`);

    for (const task of matched) {
      ctx.waitUntil(triggerGitHubAction(env.GH_TOKEN, task, event.cron));
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/tasks') return new Response('Not Found', { status: 404 });
    if (request.headers.get('X-Admin-Token') !== env.ADMIN_TOKEN) {
      return Response.json({ error: 'unauthorized' }, { status: 403 });
    }

    switch (request.method) {
      case 'GET':  // 查看全部任务
        return Response.json(await loadTasks(env));

      case 'POST': {  // 新增任务（重名拒绝，修改请用 PUT）
        const task = await request.json();
        const err = validateTask(task);
        if (err) return Response.json({ error: err }, { status: 400 });
        const tasks = await loadTasks(env);
        if (tasks.some(t => t.name === task.name)) {
          return Response.json({ error: `任务已存在: ${task.name}（修改请用 PUT）` }, { status: 409 });
        }
        tasks.push(task);
        await saveTasks(env, tasks);
        return Response.json({ ok: true, total: tasks.length });
      }

      case 'PUT': {  // 修改任务：按 name 整体替换；不存在则新增（upsert）
        const task = await request.json();
        const err = validateTask(task);
        if (err) return Response.json({ error: err }, { status: 400 });
        const tasks = await loadTasks(env);
        const idx = tasks.findIndex(t => t.name === task.name);
        if (idx === -1) tasks.push(task);
        else tasks[idx] = task;
        await saveTasks(env, tasks);
        return Response.json({ ok: true, total: tasks.length, updated: idx !== -1 });
      }

      case 'DELETE': {  // 按名字删除
        const name = url.searchParams.get('name');
        if (!name) return Response.json({ error: '缺少 ?name=' }, { status: 400 });
        const tasks = (await loadTasks(env)).filter(t => t.name !== name);
        await saveTasks(env, tasks);
        return Response.json({ ok: true, total: tasks.length });
      }

      default:
        return new Response('Method Not Allowed', { status: 405 });
    }
  }
};

function cronsOf(task) {
  return Array.isArray(task.cron) ? task.cron : [task.cron];
}

function validateTask(task) {
  const required = ['name', 'user', 'repo', 'workflow', 'branch'];
  const missing = required.filter(k => !task[k]);
  if (missing.length) return `缺少字段: ${missing.join(', ')}`;
  const crons = cronsOf(task);
  if (!crons.length || !crons.every(c => typeof c === 'string' && c.trim())) {
    return 'cron 需为字符串或非空字符串数组';
  }
  return null;
}

async function loadTasks(env) {
  const raw = await env.CONFIG.get('tasks', { type: 'json' });
  return Array.isArray(raw) ? raw : [];
}

async function saveTasks(env, tasks) {
  await env.CONFIG.put('tasks', JSON.stringify(tasks, null, 2));
}

async function triggerGitHubAction(token, task, cron) {
  const url = `https://api.github.com/repos/${task.user}/${task.repo}/actions/workflows/${task.workflow}/dispatches`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'Cloudflare-Worker',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ ref: task.branch }),
      signal: AbortSignal.timeout(15000)
    });
    if (response.status === 204) {
      console.log(`✅ [${task.name}] 触发成功 (cron=${cron})`);
    } else {
      console.log(`❌ [${task.name}] 触发失败 status=${response.status}: ${await response.text()}`);
    }
  } catch (e) {
    console.log(`❌ [${task.name}] 请求异常: ${e.message}`);
  }
}
