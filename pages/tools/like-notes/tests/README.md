# 校验脚本

项目没有构建工具，这套脚本就是全部的自动化校验。全部用 Node 跑，不装任何依赖。

```bash
node tests/run.js            # 单元测试 + 静态检查（约 9 秒）
node tests/run.js push       # 只跑文件名里带 push 的用例
node tests/run.js --live     # 额外跑真实网络用例（会调用 GitHub，耗时数分钟）
node tests/run.js --verbose  # 打印每个用例的完整输出
```

退出码非 0 表示有用例失败，可以直接串进 CI 或 git hook：

```bash
node tests/run.js && echo "可以提交"
```

## 目录

```
tests/
├── run.js                      统一入口：逐个加载用例、汇总结果
├── unit/                       纯逻辑与模块级测试（不联网、不碰真实浏览器）
│   ├── github-client.test.js   HTTP 层：无 token 不发 Authorization、大文件 raw 回退、404 转 null
│   ├── git-batch.test.js       Git Data 批量提交：tree/commit/ref、非快进重试、单文件失败隔离、空仓库引导
│   ├── push-plan.test.js       推送计划纯函数：分批（chunk）、冲突判定、附件按数量+字节双上限分组
│   ├── search-plan.test.js     正文命中摘要：只取命中行、围绕命中词开窗、大小写不敏感、空白折叠
│   ├── syntax-plan.test.js     Markdown 高亮分词：围栏代码内不解析行内语法、转义、未闭合标记、HTML 转义
│   ├── markdown-outline.test.js 轻量大纲：跳过围栏代码、与完整渲染的 toc 一致、重复标题序号、CRLF
│   ├── undo-plan.test.js       撤销栈：连续输入合并、强制成步、步数/字符上限、重做失效、光标钳制
│   ├── shortcut-plan.test.js   快捷键：键位规范化、事件匹配、macOS 符号展示、覆盖与冲突检测
│   ├── tree-plan.test.js       目录树虚拟滚动：拍平顺序与深度、折叠跳过子树、视口窗口边界
│   ├── docs-store-list-cache.test.js  列表缓存失效（文档全空白那次事故的回归）
│   ├── docs-store-write-error.test.js 写盘失败要通知上层，且回调自己抛错不能拖垮写队列
│   ├── storage-quota.test.js   配额写满识别：IndexedDB 事务失败、localStorage 降级失败都带 quota 标记
│   ├── i18n.test.js            三语字典键集与占位符对齐、代码里引用的键都存在
│   ├── service-worker.test.js  SW 生命周期：预缓存、缓存优先+后台更新、离线回落、跨域与非 GET 不拦截
│   └── pwa.test.js             更新提示逻辑：无草稿自动刷新、有草稿先提示、刷新次数限流
├── static/                     源码级检查
│   ├── scope-check.js          词法级作用域检查，抓「引用了别的回调里的参数」这类运行时错误
│   └── ctx-contract.js         app.js 的 ctx 契约：features 用到的每个 ctx.xxx 都必须在字面量里导出
└── live/                       真实网络用例，默认不跑（--live 才执行）
    ├── github-read.js          匿名读 microsoft/TypeScript：大文件返回空 content、raw 回退、二进制读取
    └── github-gitdata.js       真实读取 head commit / 整树 sha 映射 / 单文件 stat
```

## 写新用例的约定

1. 放在 `tests/unit/`，文件名以 `.test.js` 结尾，`run.js` 会自动发现。
2. 用 `check(条件, '说明')` 打印 `PASS` / `FAIL`，最后输出一行 `==== N passed, M failed ====`（`run.js` 靠这行汇总）。
3. **结尾必须调用 `process.exit(失败的 ? 1 : 0)`**。`run.js` 是在同一个进程里用 `vm` 加载用例的（受限沙箱里 fork 子进程会被拒绝），它靠这次 exit 判断用例结束。
4. 被测脚本通常挂在 `window`/`global` 上（`global.App.X = ...`），沙箱里要同时提供 `window`、`self`、`global`、`document` 等别名。
5. 需要网络或真实浏览器的，放 `tests/live/`，并在文件头注明运行方式。

## 已知边界

- 浏览器相关行为（真的 IndexedDB、真的 Service Worker、真的 Canvas）只能用桩模拟；真机验证仍需在浏览器里点一遍。
- `tests/live/` 会打到真实 GitHub API，需要代理时自行设置 `HTTPS_PROXY`，并注意未认证请求的速率限制。
