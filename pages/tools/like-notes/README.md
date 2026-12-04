# GitHub 文档知识库（前端 Demo）

一个纯前端的文档知识库：浏览器直接通过 GitHub REST API 把仓库里的 Markdown 文件当作文档管理，支持 IndexedDB 本地存储、文件夹 ZIP 导出/导入、冲突处理、文件夹分类、标签、版本历史和 i18n 多语言。

## 特性

- 每篇文档对应仓库中的一个 `.md` 文件，frontmatter 保存标题、标签、时间戳与设备号。
- 文件树、标签筛选、全文搜索、右键菜单、拖放移动文档。全文搜索采用流式扫描，不把正文载入内存。
- Markdown 预览、自动生成大纲、Obsidian 风格双链与任务列表。
- 图片粘贴/拖放上传至 `docs/assets/`，同时缓存进 IndexedDB，断网刷新后预览仍可用。
- 所有本地数据（文档、待同步队列、文件夹、设置、API 缓存、图片）存于 IndexedDB；首次启动自动迁移旧 localStorage 数据。**正文与图片二进制单独存放**，启动只加载元数据，万级文档也只占几 MB 内存。
- 支持大文件：超过 1MB 的文档/图片走 GitHub raw 通道读写，不会被 contents API 的 1MB 限制静默截断。
- 文件夹与整库可导出 ZIP（含文档、引用的图片和 manifest），也可从 ZIP 导入；同名文档由用户选择覆盖或跳过。
- 本地缓存优先，Git Tree 增量同步，ETag 条件请求，节流队列与限流退避。
- 手动同步强制绕过缓存，保证拉取远端最新内容；日志汇总「清单 / 拉取 / 删除 / 上传」计数，目录配置异常或 `maxFetch` 截断会明确提示而不是静默成功。
- 冲突时整批中止拉取/上传，弹窗并排展示本地与远端内容，绝不自动覆盖用户数据。
- 三语界面：简体中文 / English / 日本語。
- IDEA 风格右上角视图切换：仅编辑 / 同步预览 / 仅预览。
- IDEA 风格 Markdown 智能键：列表/引用/任务自动续写、空项回车退出列表、Tab 整行缩进、括号与引号自动配对、表格回车续行、代码围栏自动补齐。
- 设置里的 GitHub 二维码同步：把 token、仓库与分支加密成二维码，另一台设备扫码（或从相册选图）即可导入绑定，避免手输长 token。

## 快速开始

直接打开 `index.html` 即可（支持 `file://`）。推荐用本地静态服务器：

```bash
python -m http.server 8000
# 访问 http://localhost:8000/
```

首次打开处于本地模式，不会发起任何 GitHub 请求。进入设置 → GitHub，填入 PAT，加载仓库与分支后绑定即可开始同步。

PAT 权限：推荐 Fine-grained PAT，Repository access 选 Only select repositories 并只勾选本知识库的仓库，Repository permissions 给 `Contents: Read and write` 即可。勾选“记住令牌”才会把 token 持久化到 IndexedDB。

令牌类型提示：输入或粘贴令牌后，输入框下方会常驻显示识别结果（Fine-grained PAT / 经典令牌 / 无法识别），并在粘贴或离开输入框时弹窗说明。Fine-grained PAT 会提醒确认它只授权给本知识库使用的仓库；经典令牌则提示更换为 Fine-grained PAT，并提供“权限说明”按钮查看最小权限配置。

## 开发文档

| 文档 | 内容 |
| --- | --- |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 环境与启动、加载顺序、IndexedDB 仓库与迁移、验证方式、调试入口 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 分层、模块职责、`ctx` 契约、同步/冲突/图片数据流、不变量 |
| [docs/DATA_MODEL.md](docs/DATA_MODEL.md) | 路径约定、frontmatter、DocumentRecord、pending、LWW、缓存结构 |
| [docs/API_REFERENCE.md](docs/API_REFERENCE.md) | `GitHubDocs` / `DocsStore` / `App.Storage` / `App.Zip` / `Markdown` / `I18n` / `UI` / Features 公开 API |
| [docs/EXTENSION_GUIDE.md](docs/EXTENSION_GUIDE.md) | 新增面板、设置项、语言、Markdown 语法、GitHub 能力、命令、视图的步骤 |

## 验证

```bash
node --check js/*.js js/features/*.js
```

无构建步骤、无 CDN 依赖：`js/vendor/` 内置了二维码生成（qrcode-generator，MIT）与识别（jsQR，Apache-2.0）两个经典脚本，其余全部是自研代码。所有脚本都按 `index.html` 中的顺序加载。

## 协作规则

改动文件/配置、执行命令、创建或删除内容前，先给出简短计划并等待明确批准；每完成一项用自然语言汇报。详情见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) 与 [docs/EXTENSION_GUIDE.md](docs/EXTENSION_GUIDE.md)。
