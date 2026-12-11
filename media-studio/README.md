# Media studio

给 DeepSeek Harness 注册一个 `image_generate` 工具：按提示词调用阿里云百炼的 `qwen-image-3.0-pro` 出图，把结果下载成 PNG 存进用户下载目录下的 `media-studio` 文件夹（macOS/Windows 是 `~/Downloads/media-studio`，Linux 遵循 `XDG_DOWNLOAD_DIR`），并在模型支持图像输入时把图直接显示在会话里。同一套核心逻辑附带一个独立 CLI，不启动 DSH 也能出图。

插件名 `@dsh-plugins/media-studio`，行 id `media-studio`，中文标题「媒体生成」。v1 只做文生图；v2 计划在同一插件里加 `video_generate`（创建任务）和 `video_status`（查询/下载），配置按模态分组，已有配置不需要迁移。

## 能力

| 组成 | 说明 |
|---|---|
| `image_generate` 工具 | 一次调用生成 1–6 张图，带参数校验、超时、取消、原子落盘 |
| 文件落盘 | 默认写到 `<下载>/media-studio/`，命名 `20261210-2325-<提示词slug>-1.png`；重名自动加 `-2`，永不覆盖已有文件 |
| 会话内回显 | 当前模型路由声明了 `image` 输入时附图像块；文本模型只回路径 |
| CLI | `node scripts/generate.mjs "提示词"`，与工具共用 `lib/` |

## 安装

1. **图形界面**：DSH → 插件（Plugins）→ 添加插件（Add plugin）→ 选择本目录。
2. **让代理安装**：调用 `plugin_manager` 的 `install_bundle`，`target` 传本目录的绝对路径。
3. 安装后**新开会话**验证：工具列表出现 `image_generate`，插件列表出现「媒体生成」。

升级已安装插件的 JavaScript 后通常需要重启 DSH 才会加载新模块。

## 配置

配置写在插件行的 `config` 里，默认值已由 `cordis.patch.yml` 提供，只需覆盖想改的项：

| 键 | 默认值 | 说明 |
|---|---|---|
| `apiKeyEnv` | `QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY` | 凭证名，同时是环境变量名 |
| `baseURL` | `https://token-plan.cn-beijing.maas.aliyuncs.com` | 网关地址 |
| `outputDir` | `<下载>/media-studio` | 输出目录。省略时 macOS/Windows 用 `~/Downloads/media-studio`，Linux 先读 `XDG_DOWNLOAD_DIR` 再退回 `~/Downloads`，两者都带 `media-studio` 子目录；支持 `~` 展开，也可给绝对路径或相对工作区的路径 |
| `requestTimeoutMs` | `180000` | 单次 HTTP 请求超时 |
| `toolTimeoutMs` | `240000` | 工具总预算，写进工具定义的 `timeoutMs` |
| `image.model` | `qwen-image-3.0-pro` | 图像模型 id |
| `image.endpoint` | `/api/v1/services/aigc/multimodal-generation/generation` | 网关路径 |

未知键会在插件激活时报错并列出支持的键，避免拼写错误被静默忽略。

## 凭证

按顺序解析：

1. DSH 凭证服务里的同名凭证（`apiKeyEnv`）；
2. 进程环境变量 `apiKeyEnv`。

都找不到时工具返回可执行的错误，说明缺哪个名字、在哪里设置。CLI 只能读环境变量。

## 用法

工具参数：

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `prompt` | string，必填 | — | 画面描述，中英文均可 |
| `size` | string | 由模型决定 | `1024*1024` 格式；总像素 512²–2048²，宽高比 1:8–8:1 |
| `n` | integer | 1 | 1–6，每张单独计费 |
| `negative_prompt` | string | 无 | 不希望出现的内容，≤ 500 字 |
| `seed` | integer | 随机 | 0–2147483647，固定可复现 |
| `prompt_extend` | boolean | true | 服务端扩写提示词 |
| `watermark` | boolean | false | 加 AI 生成水印 |

返回：

```json
{
  "model": "qwen-image-3.0-pro",
  "images": [
    { "path": "/Users/you/Downloads/media-studio/20261210-2325-a-cat-1.png",
      "width": 1024, "height": 1024, "bytes": 1834210 }
  ]
}
```

`path` 是绝对路径；模型支持图像输入时该条还会带一个 `attachment` 引用，用于在会话里直接显示。

`attachment` 是 DSH attachment 服务生成的**归一化副本**，不是磁盘上的那个文件：网关返回的 PNG 带有文本块（iTXt）等元数据，服务为了保证跨提供商一致会重新编码，无 alpha 时输出 JPEG、有 alpha 时输出 WebP。因此 `attachment.mediaType` 常见为 `image/jpeg`，取值可能为 `image/png | image/jpeg | image/webp | image/gif`，而 `path` 指向的文件始终是原始 PNG。服务返回集合之外的类型时，插件会丢弃该引用、只保留文件路径，不会让整次调用失败。

CLI：

```bash
export QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY=sk-...
node scripts/generate.mjs "a cat sitting on a windowsill at dusk" --size 1024*1024 --n 2
node scripts/generate.mjs "..." --json --output-dir shots
node scripts/generate.mjs --help
```

## 限制

- **只存 PNG**：网关返回非 PNG 时报错，不会把 JPEG 存成 `.png`。
- **只做文生图**：图生图、局部编辑、批量任务、画廊 UI 不在 v1。
- **返回的是 24 小时过期的 URL**：插件立即下载，从不保存 URL。
- **计费**：每次调用按张计费，`n` 上限 6。
- **会写工作区之外**：默认写 `<下载>/media-studio`，缺少目录时自动创建；没有写权限时报错。这个工具直接用文件 API，不经过工作区沙箱，写入范围由操作系统权限决定。
- **文本模型看不到图**：路由不支持图像输入时只返回路径，这是刻意行为，避免请求被适配器拒绝。

## 开发

```bash
node scripts/run-tests.mjs
```

目录：

```
media-studio/
├── index.js            # apply：注册 image_generate
├── lib/config.js       # 默认值、校验、路径
├── lib/paths.js        # 跨平台下载目录（~/Downloads、XDG）
├── lib/request.js      # 参数校验、请求体、响应解析
├── lib/generate.js     # 调网关
├── lib/download.js     # 下载、PNG 校验、命名、原子写
├── lib/studio.js       # 端到端编排（工具与 CLI 共用）
├── scripts/generate.mjs
├── test/               # node:test
└── locale/{en,zh}.json
```

零运行时依赖：不 import `@deepseek-ai/*`，只用公开的 `ctx.tools.register` 与 `ctx.get(...)` 服务访问。

## 兼容性

针对 **DSH 0.2.2-rc.5** 验证：

- 单元测试 52 个用例，覆盖配置、跨平台路径、参数边界、请求体、响应解析、下载校验、命名冲突、工具注册与执行流程；工具返回值同时按其声明的 output schema 校验，避免"声明与服务真实返回不一致"漏到真机；
- 2026-12-11 用 CLI 实出一张 1024×1024 PNG，落盘路径与尺寸校验通过；
- 用临时 HOME + 打桩 fetch 验证过默认路径确实落在 `<home>/Downloads/media-studio`，且目录会自动创建；
- 装入 `desktop` profile 后插件行状态为 `active`。

注意：`plugin_manager` 的目录安装是**链接**到本目录，不是复制。删除或移动这个目录会让插件失效，届时重新安装即可。