# Context Inspector 开发参考

## 从源码安装

将源码解压到打算长期保留的位置，然后在包含 `magpie-context-inspector` 文件夹的目录运行：

```sh
magpie plugin add ./magpie-context-inspector
```

也可以在 Magpie 的「插件 → 添加插件」中输入该文件夹的完整路径。Magpie 会从原位置加载文件。

## 配置与数据

- 首选端口为 `3478`。要更改端口，在插件 Options 中设置 `{"port": 3479}`。实际地址和启动错误会写入 `service.log`。页面服务启动失败时，网关仍可继续采集。
- 桌面入口页每 15 秒刷新一次摘要。支持 `magpie.openLocalService` 的桌面版可以直接打开系统浏览器。旧版可复制地址。
- `recordRaw` 偏好保存在 SQLite 中。插件 Options 中的 `recordRaw` 只初始化尚无偏好的数据库。关闭原文记录时，插件移除对应的原文字段，并将相关解析记录和 Diff 缩回摘要。
- 记录使用 SQLite WAL 持久化。默认保留 14 天，数据库超过目标上限 512 MiB 时优先删除最早的记录。
- 设置 `MAGPIE_TRACE_DATA_DIR` 可以指定测试数据目录。`MAGPIE_TRACE_PORT` 只用于独立预览，Magpie 加载插件时使用插件 Options 中的端口。
- 本地 API 只监听 `127.0.0.1`，并校验 Host 和 Origin。

## 如何解释记录

- 插件采集 Chat Completions 和 Responses 的流式与非流式请求。`confirmed` 表示请求中有明确信息，`inferred` 表示根据结构推断，`unknown` 表示信息不足。插件只标记 Responses 中明确的 compaction item。辅助请求不按模型名称推断。
- 请求行优先显示响应 `usage` 报告的输入 Token 数。用量缺失时，列表会按已记录的组件估算。详情里的实际输入仍显示「未知」。各个上下文组件的 Token 由本地估算。输入占用比例仅在模型 ID 与 Magpie `/v1/models` 精确匹配且模型有 `context_window` 时显示。历史请求也使用当前目录的窗口值。
- 轮次按新增的用户输入划分。重复历史会折叠，重复发送的新消息仍保留。工具结果按调用 ID 配对。搜索包含已加载但折叠的记录，尚未加载的记录需要先向前翻页。请求编号和已记录的累计 Token 包含尚未加载的上一页记录。
- 时间线有输入、模型、工具三轨，支持顺序、压缩空闲、时钟和实际时长四种视图。点击标记跳转，拖动筛选，滚轮缩放，右键拖动平移，右键单击清除筛选。耗时为网关 Hook 观测到的时长。待响应或没有时长的数据只显示为点。
- 对有原文的附件，可以在本地放大已记录的内嵌图片。界面不会加载远程图片地址。`run_code` 和 `cua_run_code` 支持按工具描述高亮 Python 或 TypeScript，显示行号、切换换行并复制已记录的源码或参数。
- Diff 按组件身份和内容哈希比较。新 Chat 记录不会把 system/developer 指令重复计入普通消息。新版 Responses 也不为缺失的 `instructions` 创建 `null` 组件。旧记录保持原样，页面会排除能明确识别的重复系统消息。两条记录的组件身份跨版本变化时，首次比较可能多显示一次新增或移除。
- Magpie Hook 不提供原始 Headers、Provider、Route ID、具体 Subagent ID 或完整 Usage。插件能看到本地 stdio MCP 的工具定义、调用和后续结果。工具内部执行、准确的首 Token 时间、生成速度、重试和工具执行时长不在采集范围。`onResponse` 丢失时，请求可能保留为待响应或中断。
- Skill 工具调用与 Skill 内容注入是两类信息。插件尚未完成真实 Claude Code 会话的最终验收。

## 本地 API

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/health` | 检查服务是否响应 |
| `GET` | `/api/status` | 获取实际地址、原文记录偏好和会话数 |
| `GET` | `/api/sessions` | 列出会话 |
| `GET` | `/api/session?key=...` | 读取会话请求，最多 500 条 |
| `GET` | `/api/trajectory?key=...&before=...` | 分页读取轨迹 |
| `GET` | `/api/model-windows` | 读取已知窗口大小的非路由组模型，模型目录不可用时返回空映射 |
| `GET` | `/api/requests` | 读取近期请求 |
| `GET` | `/api/trace?id=...` | 读取单条请求 |
| `GET` | `/api/diff?id=...` | 读取上下文变化 |
| `GET` | `/api/thoughts?session=...` | 读取独立采集的事件 |
| `POST` | `/api/thoughts` | 写入独立采集的事件 |
| `POST` | `/api/settings` | 更新原文记录偏好 |
| `POST` | `/api/demo` | 写入演示数据 |
| `DELETE` | `/api/traces` | 清空记录 |

读取 `/api/trajectory` 时，省略 `before` 会从最新一页开始。使用响应的 `older` 值读取上一页。`prefix` 包含本页之前的请求数和已记录的用量合计。游标已被清理或不属于指定会话时，接口返回 `409`。

### 独立事件（Thought Event）

已接入的采集器仍可通过本地 HTTP 或 `thoughts.jsonl` 写入独立事件。分析界面不展示思维链，插件也不会从模型响应推断这些事件。事件 Token 不计入模型上下文。

```sh
curl -X POST http://127.0.0.1:3478/api/thoughts \
  -H 'Content-Type: application/json' \
  -H 'Origin: null' \
  -d '{"id":"thought-001","source":"external-collector","event_type":"thought","content":"..."}'
```

使用文件写入时，在数据目录下的 `thoughts.jsonl` 每行追加一个 JSON 对象。可以用 `MAGPIE_THOUGHT_FILE` 指定文件路径。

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

- `id` 必填，用于去重。重复事件不会覆盖已结束的事件。
- 同时提供 `session_id` 和 `trace_id` 时，两者必须匹配。只有 `session_id` 时，事件关联到该会话已有的请求。无法关联的事件留在未关联列表。

## 测试与预览

```sh
bun test
node --test test/ui-check.cjs
BROWSER=webkit node --test test/ui-check.cjs
```

界面测试需要 Playwright 和 Chromium、WebKit。Playwright 安装在仓库外时，用 `NODE_PATH` 指向对应的 `node_modules` 目录。界面测试使用随机端口和临时数据库。

启动独立预览：

```sh
MAGPIE_TRACE_DATA_DIR=/tmp/magpie-inspector-preview MAGPIE_TRACE_PORT=3479 bun run src/hooks.ts
```

在浏览器打开命令输出的本机地址。
