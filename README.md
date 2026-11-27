# Magpie Context Inspector

一个用于 context engineering 的 Magpie 社区插件，帮助分析每次模型请求的上下文组成与相邻请求的变化。采集过程不修改请求。第一版支持：

- Chat Completions（`/v1/chat/completions`）
- Responses（`/v1/responses`）
- 流式与非流式响应
- Tool、MCP、Skill、Subagent、Tool Follow-up、纯 Prompt
- 明确的 Responses compaction item
- 独立 Thought Event（HTTP 或 JSONL）
- SQLite WAL 持久化、重启恢复、保留期和容量限制
- 上下文组成估算和后台 Diff

## 分析界面

按 [DeepSeek Harness 的轨迹实现](https://github.com/deepseek-ai/deepseek-harness/tree/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/client/ui-trajectory) 改编为插件现有的原生 DOM 页面，保留 MIT 署名，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

- **轮次与请求**：请求行显示输入上下文长度。优先用响应报告的输入 Token；未收到用量时按已记录的输入组件估算（`≈`）；两者都没有则显示“未知”。若请求模型 ID 与 Magpie 的 `/v1/models` 精确匹配且有窗口值，括号内显示输入占当前 `context_window` 的百分比，悬停可看窗口大小。历史请求也使用当前目录，不用路由组的窗口来猜实际模型的上限。按新增的用户输入分轮，轮次和工具调用可单独或批量折叠。搜索也匹配已加载但折叠的记录。只在指令和工具变化时显示更新；重复历史不重画，新增的相同消息仍保留。工具结果按调用 ID 配对，明确的压缩项单独显示。
- **长会话**：从最新 50 条请求打开，按需向前加载，每次 50 条；滚动时只渲染可见行和附近行。新请求默认跟随尾部，向上滚动暂停。“跟随”回到最新请求。请求编号和已记录累计 Token 包含还没加载的早期请求。
- **时间轴**：输入、模型、工具三轨，支持顺序、压缩空闲、时钟和实际时长四个模式。悬停查看时间；点击标记定位记录；拖动筛选范围；滚轮缩放；右键拖动平移，右键单击清除筛选。请求以网关 Hook 观察到的时长绘制，待响应和没有持续时间的数据只画点。
- **事件详情**：概述、输入、输出或工具结果、计时，以及有数据才显示的原文。请求集中展示实际 usage、上下文组件及相邻 Diff。模型输出和工具结果可从相关请求定位，完整 JSON 可展开，失败文本保持原样。`run_code` / `cua_run_code` 支持行号、按记录的工具描述高亮 Python 或 TypeScript、换行，以及复制已记录源码或参数。
- **附件**：保留记录中的图片和文件顺序、数量和可用元数据。保存原文后，可本地放大记录中的内嵌图片；不会请求远程图片地址。独立 Thought Event 采集 API 保持兼容，分析界面不新增独立思维链页。
- Magpie 入口页跟随宿主主题，显示近 24 小时已采集请求数、最近一次采集时间和当前内容存储模式。入口每 15 秒刷新，读取失败时可重试。

新 Chat 采集不再把 system/developer 指令重复计入普通消息；多条指令使用不同组件身份，确保 Diff 能区分它们。Responses 缺失 instructions 时不再产生文本为 `null` 的假组件。旧记录保持原样，界面会排除旧 Chat 中可明确识别的重复系统消息；修正前后组件身份不同时，首次跨版本 Diff 可能显示一次新增/移除。

## 安装

安装 Magpie 桌面版后，在终端运行以下命令安装插件。

```sh
magpie plugin add github:CHZarles/magpie-context-inspector
```

也可以在 Magpie 的「插件 → 发现 → 非官方插件 · GitHub」中找到 Context Inspector。添加后在「插件」页确认已启用，再从侧边栏打开插件页。

如果你下载了源码压缩包，将它解压到打算长期保留的位置，然后在包含 `magpie-context-inspector` 文件夹的目录运行以下命令。

```sh
magpie plugin add ./magpie-context-inspector
```

也可以在 Magpie 的「插件 → 添加插件」中输入该文件夹的完整路径。Magpie 会从原位置加载文件。

插件页显示本机完整检查器地址。支持 `magpie.openLocalService` 的 Magpie 桌面版提供「在浏览器打开」，直接交给系统默认浏览器。旧版仍可「复制地址」后在本机浏览器打开。入口指标来自本地 SQLite 的摘要快照，打开完整页面后可查看每条轨迹。

检查器优先使用 `3478`。如果端口被占用，系统会分配一个空闲端口，Magpie 入口页显示实际地址。也可在插件 Options 中设置首选端口：

```json
{"port": 3479}
```

## 数据与隐私

- 默认只保存结构、哈希和截断摘要，不保存完整请求或响应正文。
- 开启 `recordRaw` 后保存后续请求和响应原文；关闭时移除原文字段，并把对应的解析记录和 Diff 缩回摘要。不是对 SQLite 文件的安全擦除。
- 检查器网页的「保存原文」设置保存在 SQLite 中，重启后继续生效。插件 Options 的 `recordRaw` 只用于初始化尚无设置的数据库。
- 写库前递归遮盖结构化凭据字段，包括 `authorization`、`cookie`、`api_key`、`token` 等，也检查 JSON 编码的工具参数。不要把凭据写进自由文本。
- 数据只写本机，不上传任何服务。
- 本地 API 只监听 `127.0.0.1`，并校验 Host 和 Origin。
- 页面提供一键清空。

默认数据目录：

```text
~/.config/magpie/plugins/context-inspector/
```

Windows 使用 `%APPDATA%/magpie/plugins/context-inspector/`。设置了 `XDG_CONFIG_HOME` 时使用其下的 `magpie/`。

端口切换后的实际地址和启动失败的原因会写入数据目录的 `service.log`。即使检查器页面服务启动失败，网关仍会继续采集。

可用环境变量 `MAGPIE_TRACE_DATA_DIR` 覆盖数据目录。这只用于隔离测试，不建议日常修改。
独立启动预览服务时可用 `MAGPIE_TRACE_PORT` 指定端口；正常由 Magpie 加载时不使用该变量。
独立启动时，完整检查器直接位于服务根地址，例如 `http://127.0.0.1:3478/`，不再需要预览代理。

默认保留 14 天，数据库目标上限 512 MiB。超过上限时优先删除最旧 Trace。

## 证据边界

- 插件展示的是 **Magpie 在异步 Hook 中收到的客户端请求**，不保证是供应商最终收到的完整字节。后续 middleware、隐私替换、协议转换、图片裁剪和重试可能改变请求。
- Hook 不提供原始 Headers、Provider、Route ID、具体 Subagent ID 或完整 Usage。
- `confirmed` 表示请求中明确存在；`inferred` 表示根据结构推断；`unknown` 表示证据不足。
- Token 组成均为本地估算，不是供应商计费数据。实际用量取自响应 `usage`，缺失时详情里的实际输入显示“未知”。
- 不能仅因上下文变小就标记压缩；第一版只识别 Responses 中明确的 compaction item。
- 不根据模型名称猜测辅助请求。
- 无 Session 的请求进入 `unbound` 分组，不按时间或 Prompt 猜归属。
- 本地 stdio MCP 的执行过程不经过 Magpie。插件只能看到工具定义、Tool Use 和后续 Tool Result。
- Harness 的运行时子工具树、原生实时工具值、准确 TTFT、生成速度、内部重试和工具执行时长依赖其 Session 事件。Magpie Hook 不提供这些事件，插件不会猜测。待响应不等于工具正在执行，已完成也只指模型请求。
- Skill 工具调用与 Skill 内容注入是两类证据，不能互相替代。

## Thought Event

独立事件采集接口继续保留，供已有采集器使用；分析界面不展示思维链。插件不会从模型响应中推断独立事件，事件 Token 不计入上下文。

独立采集器可通过本地 HTTP 投递：

```sh
curl -X POST http://127.0.0.1:3478/api/thoughts \
  -H 'Content-Type: application/json' \
  -H 'Origin: null' \
  -d '{"id":"thought-001","source":"external-collector","event_type":"thought","content":"..."}'
```

或向数据目录下的 `thoughts.jsonl` 每行追加一个 JSON 对象。`MAGPIE_THOUGHT_FILE` 可覆盖文件路径。

字段：

```json
{
  "id": "thought-001",
  "source": "external-collector",
  "session_id": "可选，客户端 Session ID",
  "trace_id": "可选，Inspector Trace ID",
  "parent_thought_event_id": "可选",
  "sequence": 1,
  "event_type": "thought",
  "content": "独立采集内容",
  "started_at": "2026-11-27T10:00:00Z",
  "ended_at": "2026-11-27T10:00:01Z"
}
```

- `id` 必填，用于去重。
- 重复事件不会覆盖已结束事件。
- 同时提供 `session_id` 和 `trace_id` 时必须匹配，否则不关联到 Session。
- 只有 Session ID 时，关联到该 Session 已存在的一条 Trace。
- 无法关联的事件保留在未关联列表。
- Thought Token 不计入模型上下文。

## API

- `GET /api/health`
- `GET /api/sessions`
- `GET /api/session?key=...`
- `GET /api/trajectory?key=...&before=...`：省略 `before` 从尾部读取；用响应的 `older` 读取上一页。`prefix` 是本页之前的请求数和已记录 usage 合计。游标已清理或不属于该会话时返回 `409`。
- `GET /api/model-windows`：从 Magpie 模型目录读取模型 ID 到上下文窗口的映射，只返回已知窗口的非路由组模型；目录不可用时返回空映射。
- `GET /api/requests`
- `GET /api/trace?id=...`
- `GET /api/diff?id=...`
- `GET /api/thoughts?session=...`
- `POST /api/thoughts`
- `POST /api/settings`
- `POST /api/demo`
- `DELETE /api/traces`

## 开发与验证

```sh
bun test
# 使用环境中已有的 Playwright（需安装 Chromium / WebKit）
node --test test/ui-check.cjs
BROWSER=webkit node --test test/ui-check.cjs
```

本地独立预览：

```sh
MAGPIE_TRACE_DATA_DIR=/tmp/magpie-inspector-preview MAGPIE_TRACE_PORT=3479 bun run src/hooks.ts
```

打开命令输出的本机地址。UI 检查自行启动随机端口服务，使用临时数据库，不读取已安装插件的数据。Playwright 位于外部运行环境时，可通过 `NODE_PATH` 指向包含它的 `node_modules` 目录。

## 卸载

```sh
magpie plugin remove magpie-context-inspector
```

卸载不会自动删除 Trace 数据库。需要手动删除默认数据目录或自定义 `MAGPIE_TRACE_DATA_DIR`。

## 已知限制

- Magpie 0.1.4839 的桌面插件页使用 `connect-src 'none'`，iframe 不能直接访问 `127.0.0.1`。完整检查器因此由独立浏览器页面提供，插件页只作为地址入口。
- 第一版只详细解析 OpenAI Chat Completions 和 Responses。
- Anthropic、Gemini 等协议不阻止 Magpie 转发，但 Inspector 不保存详细解析轨迹。
- `onResponse` 是尽力而为通知；响应丢失时请求仍保留为 pending/interrupted。
- 第一版 Diff 按组件身份和内容哈希计算，不提供完整字符级 LCS。
- 旧版 `/api/session` 仍最多返回 500 条请求；轨迹页面改用可继续向前加载的 `/api/trajectory`。轨迹搜索不查询尚未加载的页面。
- 正常插件模式用插件选项 `port` 指定首选端口，默认 `3478`。`MAGPIE_TRACE_PORT` 仅供独立启动预览使用。
- 尚未使用真实 Claude Code Session 做最终验收。
