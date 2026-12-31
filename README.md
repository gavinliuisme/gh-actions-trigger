# GitHub Actions 定时触发管理器

用 Cloudflare Worker 集中管理、按 UTC 时间（避开 GitHub Actions 整点高峰）通过 API 触发自己仓库的 workflow，配套油猴脚本在 GitHub 页面上可视化增删任务，全程无需命令行。

## 背景

GitHub 原生的 `schedule:` 定时经常延迟几分钟到几十分钟、偶尔直接跳过，而且分散在各个仓库里无法统一管理。本项目把这些定时触发收敛到一个 Cloudflare Worker：

- 时间可控：自定义到任意分钟，避开整点高峰
- 管理集中：所有任务一份配置（Cloudflare KV），一个面板增删改
- 操作可视化：在 GitHub workflow 文件页面上直接点按钮，不用 curl 不用改代码

## 架构

```
┌──────────────────┐   cron触发    ┌─────────────────────────┐  workflow_dispatch   ┌────────────────┐
│ Cloudflare Cron  │ ────────────▶│  Worker（读 KV 任务配置）│ ──────────────────▶  │ GitHub Actions │
└──────────────────┘　　           └─────────────────────────┘                      └────────────────┘
                                            ▲
                                   GET / POST / PUT / DELETE /tasks
                                   （X-Admin-Token 鉴权）
                                            │
                                 ┌──────────┴──────────────┐
                                 │　油猴脚本（GitHub 页面）　│
                                 └─────────────────────────┘
```

## 仓库结构

```
.
├── worker.js                          # Cloudflare Worker 主代码
├── wrangler.toml                      # 部署配置示例（cron 触发器、KV 绑定）
├── github-actions-trigger.user.js     # 油猴脚本
└── README.md
```

## Worker 功能

- 按 cron 触发器定时批量触发 GitHub Actions（`workflow_dispatch`）
- `/tasks` 管理 API：`GET`（列出）/ `POST`（新增，重名返回 409）/ `PUT`（按 name upsert 更新）/ `DELETE`（按 name 删除），全部要求 `X-Admin-Token` 请求头
- 写入前校验必填字段与 cron 格式，防止坏数据进 KV
- 一个任务支持多个执行时间（`cron` 传字符串或数组）

## 部署 Worker（Dashboard 方式）

1. **创建 Worker**：Cloudflare Dashboard → Workers & Pages → Create Worker，把 `worker.js` 全文粘贴进编辑器并部署
2. **创建 KV**：Storage & Databases → KV → 创建 namespace（如 `trigger-config`）
3. **绑定 KV**：Worker → Settings → Bindings → 添加 KV，变量名填 `CONFIG`，选择刚创建的 namespace
4. **配置 Secrets**：Worker → Settings → Variables and Secrets
   - `GH_TOKEN`：GitHub PAT。classic token 需要 `repo` scope；fine-grained token 只勾选目标仓库 + `Actions: Read and write`（推荐，影响面小）
   - `ADMIN_TOKEN`：管理 API 的鉴权令牌，可用 `openssl rand -hex 32` 生成
5. **注册 Cron 触发器**：Worker → Triggers → Cron Triggers，添加需要的 UTC 时间，例如 `28 19 * * *`（= 北京时间 03:28）。⚠️ KV 配置里的 cron 必须与这里注册的字符串完全一致才会触发
6. **写入初始配置**：KV → trigger-config → 创建 key `tasks`，粘贴任务 JSON（格式见下文）

CLI 部署方式见 `wrangler.toml`（`wrangler deploy`）。

## 任务配置格式（KV 中的 `tasks` 值）

```json
[
  {
    "cron": "28 19 * * *",
    "name": "Cloud189Checkin-run.yml-main",
    "user": "gavinliuisme",
    "repo": "Cloud189Checkin",
    "workflow": "run.yml",
    "branch": "main"
  },
  {
    "cron": ["28 19 * * *", "52 19 * * *"],
    "name": "docker_image_pusher-docker.yaml-main",
    "user": "gavinliuisme",
    "repo": "docker_image_pusher",
    "workflow": "docker.yaml",
    "branch": "main"
  }
]
```

| 字段 | 说明 |
|---|---|
| `cron` | **UTC** 时间（北京时间 = UTC + 8），5 段式「分 时 日 月 周」；字符串或数组（一个任务多个时间） |
| `name` | 任务唯一标识，脚本自动生成为 `仓库名-workflow文件名-分支`，修改/删除都靠它 |
| `user` / `repo` / `workflow` / `branch` | 目标仓库、workflow 文件名、分支 |

## 管理 API

所有请求需带请求头 `X-Admin-Token: <ADMIN_TOKEN>`：

| 方法 | 路径 | 说明 | 成功返回 |
|---|---|---|---|
| GET | `/tasks` | 全部任务 | 任务数组 |
| POST | `/tasks` | 新增任务 | `{"ok":true,"total":n}` |
| PUT | `/tasks` | 按 `name` upsert（存在则整体替换，不存在则新增） | `{"ok":true,"total":n,"updated":bool}` |
| DELETE | `/tasks?name=xxx` | 按 `name` 删除 | `{"ok":true,"total":n}` |

示例（新增）：

```bash
curl -X POST "https://<你的worker>.workers.dev/tasks" \
  -H "X-Admin-Token: $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cron":"28 19 * * *","name":"demo","user":"gavinliuisme","repo":"demo-repo","workflow":"build.yml","branch":"main"}'
```

日常管理不需要 curl——用下面的油猴脚本即可。

## 安装油猴脚本

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/)（Chrome / Edge / Firefox 均可）
2. 新建脚本，粘贴 `github-actions-trigger.user.js` 全文；或直接把 `.user.js` 文件拖进浏览器安装
3. 打开任意 GitHub 页面会自动弹出设置框：填 Worker 地址、`ADMIN_TOKEN`、你的 GitHub 用户名（之后可从油猴菜单「⚙️ 设置」修改）
4. 打开 `你的用户名/仓库/blob/分支/.github/workflows/xxx.yml` 页面，面包屑旁即出现「➕ 添加定时」按钮
5. 首次请求 Worker 时油猴会弹窗询问跨域权限，点「允许」（可选「总是允许该域名」）

### 脚本功能

- workflow 文件页面包屑旁一键添加/删除定时任务
- 时间选择面板：未添加的时段点击添加、已添加的点击移除；时段全部移除后自动删除整个任务；没有任何历史时间时展示常用预设
- 已添加的任务显示当前时间，点击可继续追加新时间
- 油猴菜单「📋 显示全部任务」：查看所有任务（含北京时间换算）并支持删除
- 「⚙️ 设置」为弹框面板，支持 Enter 快速保存
- 兼容 GitHub SPA 页面切换（离开 workflow 页自动清理按钮）、暗色主题、30 秒请求缓存

## workflow 文件要求

目标 workflow 必须包含 `workflow_dispatch` 触发器（否则触发接口返回 404）：

```yaml
on:
  workflow_dispatch:
```

不需要写 `schedule:` 段——定时由 Worker 负责。fork 仓库里如带有上游的 `schedule:`，建议删除该段并确认未在 Actions 页手动启用定时，以免双重触发。

## 常见问题

- **触发成功返回 204 且无响应体**：这是正常的，静默成功
- **404**：通常是 workflow 文件名写错，或文件里没有 `workflow_dispatch` 触发器
- **任务没在预期时间跑**：检查 KV 里的 cron 与 Worker 注册的 Cron Triggers 是否逐字符一致（两者都是 UTC）
- **改完配置马上触发没生效**：KV 有最长约 60 秒的最终一致性延迟，稍等即可
- **在 Actions 内用默认 `GITHUB_TOKEN` 触发不会启动新的运行**（防递归机制），链式触发请改用 PAT

## Roadmap

- [ ] 任务启停开关（`enabled` 字段 + 面板切换）
- [ ] ▶ 立即运行按钮（`POST /tasks/:name/run`）
- [ ] 触发结果记录到 KV，全部任务面板展示最近一次触发状态；失败推送通知（飞书 / Bark webhook）
- [ ] 配置自动同步到 GitHub 私有仓库（版本历史，可回滚）
- [ ] 脚本 `@updateURL` 指向本仓库 raw 地址，实现自动更新

## License

MIT
