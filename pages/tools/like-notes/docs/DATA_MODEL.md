# 数据模型

## 0. 本地持久化总览（IndexedDB）

数据库 `docs-kb`，版本 4，十个对象仓库：

| 仓库 | keyPath | 内容 |
| --- | --- | --- |
| `docs` | `path` | 文档**元数据**（见 §3）：标题、标签、时间戳、sha/etag、冲突快照，**不含正文** |
| `docBodies` | `path` | 文档正文 `{ path, body, updatedAt }`，按需读取，内存只保留最近 40 篇（LRU） |
| `pending` | `path` | 待同步队列（见 §4） |
| `folders` | `path` | 文件夹占位记录 `{ path }` |
| `kv` | `key` | `settings` / `binding` / `folders` / `lastSync` / `tree` / `device` / `locale` / `pinnedTabs` 及迁移标记 |
| `apiCache` | `key` | GitHub GET 响应缓存（见 §10），上限 300 条 / 8MB，超限按 `fetchedAt` 淘汰 |
| `assets` | `path` | 图片**元数据** `{ path, mime, size, hasBlob? }`，不含二进制 |
| `assetBlobs` | `path` | 图片二进制 `{ path, bytes }` |
| `assetPending` | `path` | 待上传资源队列 |
| `assetDeletes` | `path` | 待删除资源队列 |

正文与二进制之所以从元数据表拆出去：`docs` 会在启动时整表载入内存（万级文档只占几 MB），正文按需从 `docBodies` 取，避免启动时把整库正文读进内存。

`App.Storage.init()` 负责打开数据库；首次启动会把旧版 `docs-kb:*` localStorage 键一次性迁入并清除。**从 v3 升级到 v4 时**，`onupgradeneeded` 会把旧 `docs.body` 搬到 `docBodies`、把旧 `assets.bytes`（或 `dataUrl` 解码后）搬到 `assetBlobs`，迁移在单个事务内完成。若浏览器禁用 IndexedDB，降级为 localStorage 的异步兼容层（前缀 `docs-kb:idb:`），业务代码无感知；该降级路径容量约 5MB，写满时会在控制台告警而不是静默丢弃。

## 1. 仓库路径约定

远端根目录由绑定中的 `rootDir` 决定，默认 `docs`；空串表示**仓库根目录**。应用内所有路径都是**相对 rootDir** 的 POSIX 风格路径。

| 类型 | 路径示例 | 说明 |
| --- | --- | --- |
| 文档 | `guide/readme.md` | 一篇文档对应一个 Markdown 文件 |
| 根文档 | `index.md` | 允许，不带文件夹前缀 |
| 空文件夹 | `projects/.gitkeep` | 目录占位；同步时按真实文件上传 |
| 图片资源 | `assets/20261127-123456-abc.png` | 由 `images.js` 自动生成文件名 |

`GitHubDocs.listTree()` 会扫描 rootDir 下所有 blob：

- `*.md` → `files[]`，元素为 `{ path, sha, size }`
- `*/ .gitkeep`（即任意目录下的 `.gitkeep`）→ `folders[]`，元素为目录相对路径
- 其他文件不进入文档树，但可通过 `getBinary` / `putBinary` 访问

## 2. Markdown 文件与 frontmatter

写入仓库的文件形如：

```markdown
---
title: 我的文档
tags: [指南, GitHub]
updatedAt: 1764230400000
deviceId: dev-a1b2c3d4
---

# 正文标题

正文内容...
```

字段说明：

| 字段 | 类型 | 来源 | 说明 |
| --- | --- | --- | --- |
| `title` | string | 编辑器标题输入 | 换行会被替换为空格；缺省为“未命名文档” |
| `tags` | string[] | 编辑器标签输入 | 序列化为 `[a, b]`；`[`、`]`、`,` 会被替换为空格 |
| `updatedAt` | number | `Date.now()` | LWW 主比较键 |
| `deviceId` | string | IndexedDB `kv` 的 `device` | LWW 决胜键；格式 `dev-<随机>` |

解析与序列化入口：

```js
DocsStore.parse(text)            // -> { title, tags, updatedAt, deviceId, body }
DocsStore.serialize(meta)        // meta 需含 title/tags/updatedAt/deviceId/body
```

没有 frontmatter 的 Markdown 文件也能读取：`title` 为空、`tags` 为空数组、`updatedAt` 为 0。

## 3. 本地文档记录（DocumentRecord）

持久化在 IndexedDB `docs` 仓库（keyPath = `path`）；内存中 `DocsStore.docs` 是以路径为 key 的对象。**记录本身不含正文**，正文在 `docBodies` 仓库里单独存：

```js
{
  "docs/guide/readme.md": {
    path: "docs/guide/readme.md",
    title: "指南",
    tags: ["入门"],
    updatedAt: 1764230400000,
    deviceId: "dev-a1b2c3d4",
    sha: "a1b2c3...",        // GitHub blob sha，乐观锁用
    etag: "W/\"xxx\"",       // 最近一次 GET 的 ETag
    syncedAt: 1764230405000,
    conflict: false,
    remote: null,            // 冲突时保存远端快照
    deleted: false           // 删除墓碑
  }
}
```

正文单独一张表（`docBodies`，keyPath = `path`）：

```js
{ path: "docs/guide/readme.md", body: "# 正文\n...", updatedAt: 1764230400000 }
```

读取正文一律走 `await store.getBody(path)`，只取缓存时用 `store.peekBody(path)`（未载入返回 `null`）。`DocsStore` 用 LRU 只保留最近 40 篇正文在内存，超出即淘汰，淘汰后 `getBody` 会重新读盘。需要正文的调用方（编辑器、导出、推送、冲突弹窗）都必须按需异步取，**不要直接读 `doc.body`**。

关键字段语义：

- `sha`：来自 GitHub contents API。PUT/DELETE 时带上它实现乐观锁；新建或远端已删除时为 `null`。
- `deleted`：`true` 表示本地已删除但尚未推送；`list()` 会过滤掉这些记录。
- `conflict` / `remote`：冲突态。`remote` 可能是完整远端文档，也可能是 `{ deleted: true, updatedAt: 0, deviceId: '' }` 或带 `message` 的错误快照。
- `syncedAt`：最近一次成功推送时间。

## 4. 待同步队列（pending）

持久化在 IndexedDB `pending` 仓库（keyPath = `path`）；内存中 `DocsStore.pending` 是：

```js
{
  "docs/guide/readme.md": {
    path: "docs/guide/readme.md",
    op: "upsert",            // 或 "delete"
    updatedAt: 1764230400000,
    deviceId: "dev-a1b2c3d4"
  }
}
```

规则：

- `upsert` / `remove` 会写入 pending。
- 新建后从未推送就删除：直接丢弃记录与 pending，**不发 DELETE**。
- 已存在文档删除：留墓碑 + `op: 'delete'`，等同步时发 DELETE。
- `rename` 实现为“新路径 upsert + 旧路径 remove”。
- 推送成功 → `markSynced()` 删除 pending；删除操作成功还会删除文档记录。

## 5. 冲突判定：LWW

```js
function remoteWins(local, remote) {
  var lt = local.updatedAt || 0;
  var rt = remote.updatedAt || 0;
  if (rt !== lt) return rt > lt;
  return String(remote.deviceId || '') > String(local.deviceId || '');
}
```

- 先比较 `updatedAt`，大者胜。
- 时间相同则比较 `deviceId` 字典序，大者胜。
- 本地有 pending 且远端胜出 → 标记 `conflict`，**不自动覆盖**。
- 本地有 pending 且本地胜出 → `applyRemote` 返回 `local-kept`，保留本地版本。

远端删除冲突：本地存在 pending upsert 但远端文件已消失 → `applyRemoteDeletion` 返回 `conflict`，同样交用户决定。

## 6. 冲突生命周期

```text
本地编辑（pending upsert）
      │
远端 sha 变化或远端删除
      ▼
markConflictWithRemote / applyRemoteDeletion 打标
      ▼
showConflictDialog（并排展示，整批中止同步）
      ├─ 采用远端 → adoptRemote（清 pending，用远端内容）
      ├─ 保留本地 → keepLocal（重打时间戳，保留 pending，sha 视远端是否存在而定）
      └─ 稍后处理 → 保留 conflict/remote 快照，状态栏红色
```

`keepLocal` 的 sha 处理很重要：

- 远端文件仍存在：保留远端 sha，下次 PUT 用它覆盖，避免 409。
- 远端已删除：清空 sha，下次 PUT 不带 sha，从而重建文件。

## 7. 文件树快照（tree）

IndexedDB `kv` 仓库中的 `tree`：

```js
{
  map: {
    "docs/guide/readme.md": "a1b2c3..."   // path -> blob sha
  },
  fetchedAt: 1764230400000
}
```

- `setTree(map, fetchedAt)` 写入。
- `treeIsFresh(ttl)` 判断是否过期；控制器默认 TTL 为 60 秒。
- 拉取时优先使用 Tree 里的 sha 判断哪些文件需要下载，避免逐个 GET。

## 8. GitHub API 响应结构

contents API 返回的相关字段：

```js
{
  path: "docs/guide/readme.md",
  content: "base64...",        // 文本或二进制
  sha: "a1b2c3...",
  etag: "W/\"xxx\"",           // 响应头，用于条件请求
  fromCache: true              // 本工具附加字段，标记是否来自本地缓存
}
```

`listTree()` 返回：

```js
{
  files: [{ path, sha, size }],
  folders: ["guide", "projects"],
  truncated: false,           // true 时清单不完整，控制器跳过删除判定
  sha: "tree-sha",
  fromCache: false
}
```

`putFile()` / `putBinary()` 返回：

```js
{
  sha: "new-blob-sha",
  commit: { /* GitHub commit 对象 */ },
  dataUrl: "data:image/png;base64,..."  // 仅 putBinary
}
```

## 9. 提交信息约定

所有写操作使用 `docs:` 前缀，便于在提交历史中筛选：

| 操作 | 默认提交信息 |
| --- | --- |
| 上传/更新文档 | `docs: update` |
| 删除文档 | `docs: delete` |
| 上传图片 | `docs: upload asset` |

控制器实际调用时可传入更具体的 message，例如 `docs: upload image ...`。

## 10. 缓存与限流数据

IndexedDB `apiCache` 仓库由 `GitHubDocs` 维护，按 `'GET <path>'` 缓存（keyPath = `key`）：

```js
{
  "GET /repos/o/r/git/trees/main?recursive=1": {
    data: { /* 响应体 */ },
    etag: "W/\"xxx\"",
    fetchedAt: 1764230400000
  }
}
```

TTL 常量：

| 数据 | TTL |
| --- | --- |
| 通用 GET | 5 分钟 |
| Git Tree | 60 秒 |
| 仓库 / 分支列表 | 10 分钟 |
| 指定 `ref` 的历史版本 | 0（内容不可变，命中后永久缓存） |

限流状态由 `getLimits()` 暴露：`remaining`、`resetAt`、`pausedUntil`、`queued`、`inflight`。

缓存有硬上限，防止长年使用把内存与磁盘撑爆：**最多 300 条、合计 8MB**（`CACHE_MAX_ENTRIES` / `CACHE_MAX_BYTES`），超出时按 `fetchedAt` 从最旧开始淘汰，淘汰会同步删除 IndexedDB 记录。大文件正文走 raw 通道时**不写缓存**（`getFile` / `getBinary` 的 raw 回退路径带 `cache: false`），否则几 MB 的正文会把缓存撑满。

## 11. 设置对象

IndexedDB `kv` 仓库中 `settings` 的默认值（`js/app.js:18-28`）：

```js
{
  theme: 'light',
  locale: 'zh-CN',
  fontSize: 14,
  tabSize: 2,
  autoSave: true,
  defaultMode: 'split',
  showToolbar: true,
  showOutline: true,
  autoCloseBrackets: true,
  smartList: true,
  maxFetch: 40,
  maxRetries: 2
}
```

- `defaultMode`：`source` / `split` / `preview`，对应编辑器右上角三种视图。
- `autoCloseBrackets`：括号/引号自动配对，默认开启。
- `smartList`：Markdown 智能键（列表/引用/任务续写、空项退出、表格续行、代码围栏补齐），默认开启；关掉后退回普通换行。
- `smartKeysVersion`：内部兼容标记，旧版本升级后据此把 `autoCloseBrackets` 迁移为开启一次，之后尊重用户选择。
- `maxFetch`：单次拉取最多下载多少篇变化文档。
- `maxRetries`：网络错误/限流重试次数，范围 0–5，会传入 `GitHubDocs`。

## 12. ZIP 归档格式

导出 ZIP 使用仓库相对路径，并附 `manifest.json`：

```js
{
  version: 1,
  type: 'docs-kb',
  root: 'guide',                       // 导出时的根文件夹，空串表示整库
  exportedAt: 1764230400000,
  docs: ['guide/readme.md', ...],      // 相对 rootDir 的文档路径
  folders: ['guide/sub', ...],
  assets: ['assets/x.png', ...]        // 文档正文引用的图片
}
```

- 文档内容就是 `DocsStore.serialize()` 的输出（含 frontmatter）。
- 压缩方式优先 `deflate-raw`（method 8），不支持时用 STORE（method 0）；解压支持两者，遇到其他方式报错。
- 导入到目标文件夹时，把 `manifest.root` 前缀替换为目标路径，并按新旧目录深度重写 Markdown 图片相对链接；无 manifest 的纯 `.md` ZIP 也会按相对路径导入。
- 同名文档先在弹窗中让用户逐项选择“覆盖 / 跳过”，未列出的直接导入。

## 13. 二维码同步载荷

「设置 → GitHub → 二维码同步」里的二维码文本由 `js/features/qr-sync.js` 生成（`App.Features.QrSync.encodePayload`），格式：

```text
LQ1.<base64url(nonce[12] + ciphertext)>
```

- `nonce`：12 字节随机数，每次生成都不同。
- `ciphertext`：明文与 SHA-256 计数器模式密钥流异或的结果；密钥为内置常量字符串的 SHA-256（`'like-notes-qr-sync:v1'`）。
- 明文：`LN1` + JSON：

```js
{ token: 'ghp_xxx', owner: 'alice', repo: 'notes', branch: 'main', rootDir: 'docs' }
```

- `branch` 缺失时默认 `main`，`rootDir` 缺失时默认 `docs`；`token` / `owner` / `repo` 缺失视为非法载荷。
- `rootDir` 为空串表示仓库根目录，会原样往返，不会被归一化成 `docs`（早期版本会，现已修复）。
- 二维码按**已生效绑定**（`ctx.binding`）生成，而不是设置表单里的草稿；处于「更换」编辑态时二维码会禁用并提示先绑定。
- 这是**混淆式**保护（防止二维码被普通扫码器直接读出 token），不是强加密；能运行本应用的人都能解码，因此仍应避免把二维码截图公开分享。导入时一律以 `remember: true` 写入绑定，即 token 会持久化到 IndexedDB。
- 摄像头实时扫码需要安全上下文（`https://` 或 `localhost`）；`file://`、局域网 `http://` 或无摄像头时，扫码弹窗回退到「从相册选择 / 拍照」的图片识别路径。
