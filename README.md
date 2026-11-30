# dsh-weknora-admin

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）的 [WeKnora](https://github.com/Tencent/WeKnora) 知识库入库与管理插件（v0.3.0），同时内置零依赖 **stdio MCP Server**（`dsh-weknora-admin-mcp`），作为只读检索插件 `dsh-weknora-search` 的配套写端包。

## 安装

```sh
# 1) 作为 DSH 插件安装
dsh plugin --profile web add dsh-weknora-admin
# 或从本地检出目录安装
dsh plugin --profile web add .

# 2) 或全局安装后把 `dsh-weknora-admin-mcp` 挂进任意 MCP 客户端
npm install -g dsh-weknora-admin
```

## 环境变量与配置

```sh
export WEKNORA_BASE_URL=https://weknora.example.com
export WEKNORA_ADMIN_API_KEY=sk-...                    # 常规入库/分块只需 retrieve + ingest；管知识库需 manage_kbs
export WEKNORA_ADMIN_DEFAULT_KB_ID=kb-123              # 可选：省略 knowledge_base_id 时的默认目标库
export WEKNORA_ADMIN_ALLOWED_KB_IDS=kb-123,kb-456      # 可选：写入白名单
export WEKNORA_ADMIN_ALLOWED_UPLOAD_ROOTS=/path/to/docs # 可选：本地上传允许根目录，默认当前工作目录
```

仅 MCP / CLI 额外支持的快捷开关环境变量（默认全部关闭）：

```sh
export WEKNORA_ADMIN_ENABLE_DESTRUCTIVE=true     # 开启 delete_document / delete_chunk / delete_tag
export WEKNORA_ADMIN_ENABLE_KB_MANAGEMENT=true   # 开启 create_knowledge_base / update_knowledge_base
export WEKNORA_ADMIN_ENABLE_DELETE_KB=true       # 开启 delete_knowledge_base
```

在 DSH profile 的 `cordis.patch.yml`（`$DSH_HOME/profiles/<name>/cordis.patch.yml`）中可按需覆盖：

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
    maxUploadBytes: 52428800
    requestTimeoutMs: 30000
    uploadTimeoutMs: 120000
    pollIntervalMs: 2000
    pollTimeoutMs: 120000
    toolPrefix: weknora_admin
    tools:
      # 默认开启（14 个）
      listDocuments: true
      getDocument: true
      uploadFile: true
      importUrl: true
      saveMarkdown: true
      reparseDocument: true
      listTags: true
      createTag: true
      updateTag: true
      setDocumentTags: true
      listChunks: true
      getChunk: true
      updateChunk: true
      getKnowledgeBase: true
      # 默认关闭（需显式开启，6 个）
      deleteDocument: false
      deleteChunk: false
      deleteTag: false
      createKnowledgeBase: false
      updateKnowledgeBase: false
      deleteKnowledgeBase: false
```

## 工具清单（20 个）

### v0.1：文档入库、解析与标签（默认开启）

| 工具 | WeKnora 接口 | 说明 |
|---|---|---|
| `weknora_admin_list_documents` | `GET /knowledge-bases/:id/knowledge` | 列出知识库下文档，支持按 `parse_status`、`tag_ids`、`keyword`、`folder_path` 筛选 |
| `weknora_admin_get_document` | `GET /knowledge/:id` | 查询文档元数据与解析进度，支持 `wait: true` 轮询至终态 |
| `weknora_admin_upload_file` | `POST /knowledge-bases/:id/knowledge/file` | 上传本地文件（校验 `allowedUploadRoots` 与 `maxUploadBytes`），409 重复返回已有文档 |
| `weknora_admin_import_url` | `POST /knowledge-bases/:id/knowledge/url` | 抓取公开网页或文件 URL 入库，409 重复返回已有文档 |
| `weknora_admin_save_markdown` | `POST /knowledge-bases/:id/knowledge/manual` / `PUT /knowledge/manual/:id` | 新建或整篇替换手工 Markdown 知识（默认 `status: "publish"` 直接建索引） |
| `weknora_admin_reparse_document` | `POST /knowledge/:id/reparse` | 对解析失败或需重切的文档重新触发解析 |
| `weknora_admin_list_tags` | `GET /knowledge-bases/:id/tags` | 列出知识库下标签与引用文档数 |
| `weknora_admin_create_tag` | `POST /knowledge-bases/:id/tags` | 在知识库下创建新标签 |
| `weknora_admin_set_document_tags` | `PUT /knowledge/tags` | 支持 `add` / `remove` / `replace`；`add`/`remove` 自动先读再改，避免覆盖已有标签 |

### v0.2：分块维护、标签改删、文档删除与知识库管理

| 工具 | WeKnora 接口 | 默认开启 | 说明 |
|---|---|---|---|
| `weknora_admin_update_tag` | `PUT /knowledge-bases/:id/tags/:tag_id` | 是 | 重命名或修改标签颜色/排序 |
| `weknora_admin_list_chunks` | `GET /chunks/:knowledge_id` | 是 | 列出文档的分块、修订号与启用状态 |
| `weknora_admin_get_chunk` | `GET /chunks/by-id/:id` | 是 | 读取单个分块完整内容与 `content_revision` |
| `weknora_admin_update_chunk` | `PUT /chunks/:knowledge_id/:id` | 是 | 编辑分块正文或启停 `is_enabled`（带 `expected_revision` 乐观锁） |
| `weknora_admin_get_knowledge_base` | `GET /knowledge-bases/:id` | 是 | 查看知识库设置与文档/分块计数 |
| `weknora_admin_delete_document` | `DELETE /knowledge/:id` / `POST /knowledge/batch-delete` | **否** | 异步删除 1～20 篇同库文档，需显式 `confirm: true` |
| `weknora_admin_delete_chunk` | `DELETE /chunks/:knowledge_id/:id` | **否** | 删除单个分块，需显式 `confirm: true` |
| `weknora_admin_delete_tag` | `DELETE /knowledge-bases/:id/tags/:tag_id` | **否** | 删除标签（可选 `force: true`），需显式 `confirm: true` |
| `weknora_admin_create_knowledge_base` | `POST /knowledge-bases` | **否** | 新建文档 / FAQ / Wiki 知识库（需 `manage_kbs` 权限） |
| `weknora_admin_update_knowledge_base` | `PATCH /knowledge-bases/:id` | **否** | 更新知识库名称、描述、摘要模型或分块配置（需 `manage_kbs` 权限） |
| `weknora_admin_delete_knowledge_base` | `DELETE /knowledge-bases/:id` | **否** | 永久删除整库，禁止回退默认库且要求 `confirm_name` 精确匹配库名 |

## v0.3：作为 stdio MCP Server 使用

适用于 Cursor、Claude Desktop、Antigravity 或通过 MCP 接入的客户端：

```json
{
  "mcpServers": {
    "weknora-admin": {
      "command": "node",
      "args": ["G:/dsh-custom/dsh-weknora-admin/dist/mcp-bin.js"],
      "env": {
        "WEKNORA_BASE_URL": "https://weknora.example.com",
        "WEKNORA_ADMIN_API_KEY": "sk-...",
        "WEKNORA_ADMIN_ALLOWED_KB_IDS": "kb-123",
        "WEKNORA_ADMIN_ALLOWED_UPLOAD_ROOTS": "G:/my-docs"
      }
    }
  }
}
```

也支持传 `--config <path.json>` 读取配置文件并由环境变量覆盖。查看全部命令行参数与环境变量：

```sh
node dist/mcp-bin.js --help
```

## 安全护栏

- **与只读检索物理隔离**：独立密钥 `WEKNORA_ADMIN_API_KEY`、独立前缀 `weknora_admin_*`；日常只需 `retrieve + ingest` 权限。
- **写白名单 (`allowedKnowledgeBaseIds`)**：配置后，包括 `get_chunk`、`update_chunk`、`delete_*` 在内的所有操作都会先校验目标所属知识库。
- **上传路径边界 (`allowedUploadRoots`)**：通过 `realpath` 解析真实路径后再检查边界与大小上限，防止符号链接越界或超大文件上传。
- **高危操作二次保险**：删除与建/删库默认全部关闭；开启后仍要求 `confirm: true`（删库还要求 `confirm_name` 精确匹配且不允许省略 `knowledge_base_id`）。

## 开发与测试

```sh
npm install
npm run typecheck
npm test
```
