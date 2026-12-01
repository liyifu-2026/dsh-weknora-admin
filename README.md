# dsh-weknora-admin

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）的 [WeKnora](https://github.com/Tencent/WeKnora) 知识库入库与管理插件，内置 stdio MCP Server（`dsh-weknora-admin-mcp`），支持知识库盘点、召回验收、入库和日常维护。

## 安装

当前仓库需先从源码构建 `dist/` 再挂载到 DSH：

```sh
git clone https://github.com/liyifu-2026/dsh-weknora-admin.git
cd dsh-weknora-admin
npm install   # prepare 会自动执行 npm run build 生成 dist/
```

### 方式一：DSH Desktop（桌面端）

1. 打开 DSH Desktop 的 **Settings → 插件**（或通过内置 `plugin_manager` / `install_bundle`），选择本地克隆后的目录 `dsh-weknora-admin`。
2. 在插件配置卡片中填写 `apiKey`（必填）、`baseUrl` 与 `defaultKnowledgeBaseId` / `allowedKnowledgeBaseIds`。

> [!IMPORTANT]
> - **不要**在桌面端使用 `dsh plugin --profile desktop ...`：`desktop` profile 由 Electron 主进程独占管理，该 CLI 命令会直接报错退出。
> - 更新已安装的本地插件时，DSH 对**替换已安装 bundle 需要重启才会重新加载模块代码**（仅首次新装支持 HMR）。

### 方式二：DSH Web / CLI

将本地构建好的目录安装到 `web` profile：

```sh
dsh plugin --profile web add /path/to/dsh-weknora-admin
```

> 注：包发布到 npm 后，也可直接使用 `dsh plugin --profile web add dsh-weknora-admin` 与 `npm install -g dsh-weknora-admin`。

### 方式三：作为 stdio MCP Server 使用

适用于 Cursor、Claude Desktop、Antigravity 或任意 MCP 客户端：

```json
{
  "mcpServers": {
    "weknora-admin": {
      "command": "node",
      "args": ["/path/to/dsh-weknora-admin/dist/mcp-bin.js"],
      "env": {
        "WEKNORA_BASE_URL": "https://weknora.example.com",
        "WEKNORA_ADMIN_API_KEY": "sk-...",
        "WEKNORA_ADMIN_ALLOWED_KB_IDS": "kb-123",
        "WEKNORA_ADMIN_ALLOWED_UPLOAD_ROOTS": "/path/to/my-docs"
      }
    }
  }
}
```

也支持传 `--config <path.json>` 读取配置文件并由环境变量覆盖。查看全部命令行参数与环境变量：

```sh
node dist/mcp-bin.js --help
```

## 配置与环境变量

- **加载期必填 `apiKey`**：插件会在加载阶段（`resolveConfig`）校验配置，若未配置 `apiKey` 且未设置 `WEKNORA_ADMIN_API_KEY`，启动时直接抛出 `ConfigError` 失败提示，避免在会话中才因 401 报错。
- **插件与环境变量统一兜底**：无论通过 DSH Settings 表单、`cordis.patch.yml` 还是 MCP 启动，`resolveConfig` 都会把环境变量作为未填字段的兜底值，并在发现未知 `tools.*` 开关拼写错误时在加载期拒绝。
- **上传路径兜底顺序**：`upload_file` 会优先使用显式配置的 `allowedUploadRoots`；未配置时优先回退到**当前 DSH 会话工作区**（`agent.session.header.cwd`），在无会话环境（如独立 CLI/MCP）下才回退到进程 `process.cwd()`。

常用环境变量：

```sh
export WEKNORA_BASE_URL=https://weknora.example.com
export WEKNORA_ADMIN_API_KEY=sk-...                    # 必填：日常入库/分块只需 retrieve + ingest；管知识库需 manage_kbs
export WEKNORA_ADMIN_TENANT_ID=7                       # 可选：仅平台级 API Key 需要
export WEKNORA_ADMIN_DEFAULT_KB_ID=kb-123              # 可选：省略 knowledge_base_id 时的默认目标库
export WEKNORA_ADMIN_ALLOWED_KB_IDS=kb-123,kb-456      # 可选：写入白名单
export WEKNORA_ADMIN_ALLOWED_UPLOAD_ROOTS=/path/to/docs # 可选：本地上传允许根目录，留空优先用当前会话工作区
export WEKNORA_ADMIN_ALLOW_PRIVATE_URLS=true           # 可选：允许 import_url 访问内网/回环地址（默认 false）
```

工具分组快捷开关（默认全部 `false`，文档删除和重解析在 DSH 中可用）：

```sh
export WEKNORA_ADMIN_ENABLE_TAGS=true            # 开启 list_tags / create_tag / update_tag / set_document_tags
export WEKNORA_ADMIN_ENABLE_MAINTENANCE=true     # 开启 reparse_document / update_chunk / get_knowledge_base
export WEKNORA_ADMIN_ENABLE_DESTRUCTIVE=true     # 开启 delete_document / delete_chunk / delete_tag
export WEKNORA_ADMIN_ENABLE_KB_MANAGEMENT=true   # 开启 get_knowledge_base / create_knowledge_base / update_knowledge_base
export WEKNORA_ADMIN_ENABLE_DELETE_KB=true       # 开启 delete_knowledge_base
export WEKNORA_ADMIN_TOOLS_JSON='{"updateChunk":true}' # 精细覆盖单个开关
```

在 DSH profile 的 `cordis.patch.yml`（`$DSH_HOME/profiles/<name>/cordis.patch.yml`）或桌面端配置表单中，可按需覆盖任意字段（支持 Schemastery 自动渲染表单）：

```yaml
- id: weknora-admin
  config:
    baseUrl: https://weknora.example.com
    apiKey: !!js process.env.WEKNORA_ADMIN_API_KEY
    tenantId: !!js process.env.WEKNORA_ADMIN_TENANT_ID
    defaultKnowledgeBaseId: kb-123
    allowedKnowledgeBaseIds:
      - kb-123
    allowedUploadRoots:
      - /workspace/docs
    allowPrivateImportUrls: false
    maxUploadBytes: 52428800
    requestTimeoutMs: 30000
    uploadTimeoutMs: 120000
    pollIntervalMs: 2000
    pollTimeoutMs: 120000
    toolPrefix: weknora_admin
    tools:
      # 默认开启（9 个核心工具）
      listKnowledgeBases: true
      search: true
      listDocuments: true
      getDocument: true
      uploadFile: true
      importUrl: true
      saveMarkdown: true
      listChunks: true
      getChunk: true
      # 默认关闭，按需开启
      reparseDocument: false
      listTags: false
      createTag: false
      updateTag: false
      setDocumentTags: false
      updateChunk: false
      getKnowledgeBase: false
      deleteDocument: false
      deleteChunk: false
      deleteTag: false
      createKnowledgeBase: false
      updateKnowledgeBase: false
      deleteKnowledgeBase: false
      getDocumentStages: false
      chunkerPreview: false
      moveDocuments: false
      downloadDocuments: false
      faqRead: false
      faqWrite: false
      listFolders: false
      moveDocumentsToFolder: false
```

## 工具清单

默认注册 **9 个核心工具**，其余按需在设置表单、`cordis.patch.yml` 或 `WEKNORA_ADMIN_TOOLS_JSON` 开启。

### 默认开启（9 个核心工具）

| 工具 | WeKnora 接口 | 说明 |
|---|---|---|
| `weknora_admin_list_knowledge_bases` | `GET /knowledge-bases` | 列出当前凭据可见的知识库 ID、类型、分块参数、模型与计数（受 `allowedKnowledgeBaseIds` 过滤） |
| `weknora_admin_search` | `POST /knowledge-search` | 返回检索片段、得分和服务端提供的 `meta.rerank`。用 `tag_ids` 按 OR 匹配文档标签时，显式传一个 `knowledge_base_ids`，省略 `knowledge_ids`。 |
| `weknora_admin_list_documents` | `GET /knowledge-bases/:id/knowledge` | 列出知识库下文档，支持按 `parse_status`、`tag_ids`、`keyword`、`folder_path` 筛选 |
| `weknora_admin_get_document` | `GET /knowledge/:id` | 查询文档元数据与解析进度，支持 `wait: true` 轮询至终态 |
| `weknora_admin_upload_file` | `POST /knowledge-bases/:id/knowledge/file` | 上传本地文件（校验 `allowedUploadRoots`/会话工作区 与 `maxUploadBytes`），409 重复返回已有文档 |
| `weknora_admin_import_url` | `POST /knowledge-bases/:id/knowledge/url` | 抓取公开 `http/https` URL 入库（默认拒绝回环/内网 IP），409 重复返回已有文档 |
| `weknora_admin_save_markdown` | `POST /knowledge-bases/:id/knowledge/manual` / `PUT /knowledge/manual/:id` | 新建手工 Markdown（默认 `status: "publish"` 直接索引）。传 `knowledge_id` 整篇覆盖时须经 DSH 人工批准 |
| `weknora_admin_list_chunks` | `GET /chunks/:knowledge_id` | 列出文档的分块、修订号与启用状态 |
| `weknora_admin_get_chunk` | `GET /chunks/by-id/:id` | 读取单个分块完整内容与 `content_revision` |

### 按需开启的维护工具

| 工具 | WeKnora 接口 | 风险 / 确认要求 | 说明 |
|---|---|---|---|
| `weknora_admin_reparse_document` | `POST /knowledge/:id/reparse` | DSH 人工批准 | 重新解析切分文档，会清空人工编辑过的 chunk 修改 |
| `weknora_admin_list_tags` | `GET /knowledge-bases/:id/tags` | 只读 | 列出知识库下标签与引用文档数 |
| `weknora_admin_create_tag` | `POST /knowledge-bases/:id/tags` | 新增 | 在知识库下创建新标签 |
| `weknora_admin_update_tag` | `PUT /knowledge-bases/:id/tags/:tag_id` | 幂等修改 | 重命名或修改标签颜色/排序 |
| `weknora_admin_set_document_tags` | `PUT /knowledge/tags` | 修改文档关联 | 支持 `add` / `remove` / `replace`；`add`/`remove` 自动先读再改，避免覆盖已有标签 |
| `weknora_admin_update_chunk` | `PUT /chunks/:knowledge_id/:id` | 乐观锁 | 编辑分块正文或启停 `is_enabled`（必须传 `expected_revision`） |
| `weknora_admin_get_knowledge_base` | `GET /knowledge-bases/:id` | 只读 | 查看知识库设置（`chunk_size`、`chunk_overlap`、`multimodal`、模型、分隔符、描述）与计数；注：KB 级 `chunk_count` 可能滞后或返回 0，精确计数请以 `list_chunks` 为准 |
| `weknora_admin_delete_document` | `DELETE /knowledge/:id` / `POST /knowledge/batch-delete` | DSH 人工批准 | 异步删除 1～20 篇同库文档 |
| `weknora_admin_delete_chunk` | `DELETE /chunks/:knowledge_id/:id` | `DESTRUCTIVE` + `confirm: true` | 删除单个分块 |
| `weknora_admin_delete_tag` | `DELETE /knowledge-bases/:id/tags/:tag_id` | `DESTRUCTIVE` + `confirm: true` | 仅删除无引用的标签 |
| `weknora_admin_create_knowledge_base` | `POST /knowledge-bases` | 需 `manage_kbs` | 新建文档 / FAQ / Wiki 知识库 |
| `weknora_admin_update_knowledge_base` | `PATCH /knowledge-bases/:id` | 需 `manage_kbs` | 仅更新请求提交的字段。旧服务端缺少 `PATCH` 时报告兼容性错误。 |
| `weknora_admin_delete_knowledge_base` | `DELETE /knowledge-bases/:id` | `DESTRUCTIVE` + 精确 `confirm_name` | 永久删除整库，禁止回退默认库且必须显式传 `knowledge_base_id` |

### 诊断、迁移、下载和 FAQ

下表使用工具短名。各项需要部署支持相应 API。

| 配置项 | 工具 | 操作说明 |
|---|---|---|
| `getDocumentStages` | `get_document_stages` | 只读查看解析阶段、错误和历史尝试。 |
| `chunkerPreview` | `chunker_preview` | 用文本样本预览分块，支持策略和父子分块选项。分隔符按原值发送。 |
| `moveDocuments` | `list_move_targets`、`move_documents`、`get_move_progress` | 移动须经 DSH 单次人工批准，仅复用向量。提交后保留任务 ID，结束后按原文档 ID 核验归属。再次查询时可附原 `knowledge_ids`。 |
| `downloadDocuments` | `download_document`、`download_documents` | 下载至会话工作区中的现有目录，重名时停止。批量同库 1～200 篇，原件合计最多 512 MiB，分别返回下载和无原件的文档 ID。 |
| `faqRead` | `list_faq_entries`、`get_faq_entry`、`search_faq`、`export_faq_entries` | 查阅 FAQ 和导出到工作区。 |
| `faqWrite` | `create_faq_entry`、`update_faq_entry`、`delete_faq_entry`、`import_faq_entries` | 单条新增直接执行。更新、删除和正式批量追加须经 DSH 人工批准。批量导入默认只校验，支持查看进度。 |
| `faqRead` 或 `faqWrite` | `get_faq_import_progress` | 查看校验或导入任务的进度和诊断。 |
| `listFolders` / `moveDocumentsToFolder` | `list_folders` / `move_documents_to_folder` | 查看目录树或调整文档在同库内的归类。 |

## 安全护栏

- **与只读检索物理隔离**：独立密钥 `WEKNORA_ADMIN_API_KEY`、独立前缀 `weknora_admin_*`；日常只需 `retrieve + ingest` 权限。
- **写白名单 (`allowedKnowledgeBaseIds`)**：配置后，包括 `get_chunk`、`update_chunk`、`delete_*` 在内的所有操作都会先校验目标所属知识库。
- **上传路径边界 (`allowedUploadRoots`)**：通过 `realpath` 解析真实路径后再检查目录边界与大小上限（`maxUploadBytes`），未配置时优先约束在当前会话工作区内。说明：`realpath -> stat -> readFile` 顺序执行，在存在本地并发写权限的极限场景下理论上仍存在 TOCTOU 竞态窗口。
- **URL 抓取防护 (`assertSafeImportUrl`)**：拒绝非 `http/https` 协议，并在未开启 `allowPrivateImportUrls` 时拦截 `localhost`、`.local`、链路本地地址（含云元数据 `169.254.169.254`）、RFC1918 私网 IP 及 IPv4-mapped IPv6（DNS 重绑定 SSRF 仍由 WeKnora 服务端兜底）。
- **文档操作审批**。文档删除、重解析和 Markdown 整篇覆盖先在 DSH 请求一次性批准，显示知识库、每篇文档和操作影响。拒绝、取消或缺少审批通道时，插件会停止。批准后再次检查目标文档。启用删除或重解析时，分别设置 `tools.deleteDocument` 或 `tools.reparseDocument`。独立 stdio MCP 支持新建 Markdown，其余三种文档操作需要在装有审批服务的 DSH 会话中执行。
- **其他可选删除工具**。单分块删除、无引用标签删除和删库仍使用各自的显式确认参数，默认关闭。

从 0.5.x 升级时，删文档、重解析及整篇覆盖应移除调用参数中的 `confirm`，改由 DSH 会话审批。直接使用 JavaScript 客户端时，删标签使用 `deleteTag(kbId, tagId, signal)`，批量设置标签使用 `{ kb_id, updates }`。

## 开发与桌面端更新流程

```sh
npm install
npm run typecheck
npm test
```

修改源码后更新本地 DSH Desktop 测试环境：

1. 运行 `npm run build` 重新生成 `dist/`；
2. 在 DSH Desktop 中移除旧 bundle 再重新安装目录（或调用 `remove_bundle` → `install_bundle`）；
3. **重启 DSH Desktop**，使宿主重新加载替换后的模块代码。
