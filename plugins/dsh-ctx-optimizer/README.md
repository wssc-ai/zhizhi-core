# dsh-ctx-optimizer

DeepSeek Harness（DSH）的上下文优化插件，做三件小事：

- **工具按需加载**：每轮默认只把一份核心工具暴露给模型，其余工具通过 `tool_search` 搜索后再加载。
- **用户输入特殊标记转义**：在进入模型前，把用户消息里形如 `<|...|>` 的标记插入零宽字符，避免被当作特殊标记。
- **输出引导**：往系统提示里加一段中文引导，要求正文只写结论或必要进度，不复述内部推理和工具调用过程。

插件跑在 DSH Host 侧，纯 ESM JavaScript，没有第三方依赖，不需要构建。编写与验证的目标版本是 DeepSeek Harness `0.3.0-rc.4`；其他版本未验证。

源码位于 [wssc-ai/zhizhi-core](https://github.com/wssc-ai/zhizhi-core) 仓库的 `plugins/dsh-ctx-optimizer` 子目录，也可以单独安装（见[安装](#安装)）。

## 工作原理

### 1. 工具按需加载

插件注册工具 `tool_search`，并在插件加载、新 agent 创建或首次搜索时，尝试通过 `agent.ctx.tools.restrict({ allow })` 把当前 agent 可见的工具限制在一份白名单内：

- 白名单来自 `CORE`，并且只加入该 agent 实际拥有的工具：
  `read`、`write`、`edit`、`apply_patch`、`glob`、`grep`、`pwsh`、`bash`、`job_list`、`job_output`、`job_kill`、`skill`、`tool_search`。
- `tool_search` 本身一定保留。
- 如果缺少 `read`，或者 `pwsh`/`bash` 一个都没有，插件会放弃对工具的限制，避免让 agent 失去读写文件或执行命令的能力。此时其余两项功能照常工作。

搜索在插件缓存的完整工具目录里进行，只匹配工具的 `name` 和 `description`，不索引参数 schema，也不调用模型：

1. `query` 按空白拆词并转小写。
2. 每个词会做一次中文别名扩展。`ALIASES` 表把常见中文词映射到工具名或描述里可能出现的英文片段，例如 `截图 → cua / screenshot / screen`、`记忆 → memory / recall / …`。
3. 打分：名字完全相等 +100，名字包含 +30，名字按 `-`/`_` 分词后命中 +10，描述包含 +8；别名扩展词命中名字 +12、命中名字或描述 +6。
4. 返回按得分排序的前 8 个候选（每条描述截到 160 字符）；自动加载前 4 个中得分不低于最高分一半的工具。

调用 `tool_search` 的接口：

| 方向 | 内容 |
| --- | --- |
| 输入 | `{ "query": string }`，`query` 必填，可为空串 |
| 输出 | `{ message: string, loaded: string[] }` |

- `query` 为空时只列出全部可用工具名，不加载任何工具。
- `message` 是给模型看的文本：匹配到的候选及描述，或者“没有匹配”的提示。
- `loaded` 是本次选中并尝试加载的工具名（最多 4 个），可能包含此前已经加载过的工具。

已加载的工具进入 `allow` 集合，下一次请求时模型就能直接调用。限制只会放开、不收回，直到 agent 销毁或插件卸载。插件卸载或热重载时，会释放所有由它创建的 restriction；`agent/disposed` 时释放对应 agent 的 restriction。旧版本遗留、没有 disposer 的 restriction 会在激活时被清理（通过 `agent.ctx.tools.layers.scoped` 识别允许集合里带 `tool_search` 的条目）。

### 2. 用户输入特殊标记转义

插件监听 `agent/pre-step` 这个 waterfall 钩子：先 `await next()` 拿到决策，再处理 `decision.messages` 里 `role === 'user'` 的消息。支持字符串正文和数组里的 `{ type: 'text', text }` 块。

匹配规则：

```js
/<\|([^|<>\n\u200b]{1,80})\|>/g
```

命中后把内部文本两侧各插一个 U+200B 零宽空格，例如 `<|begin|>` 变成 `<|\u200bbegin\u200b|>`。正则排除了零宽字符，所以重复经过不会再次转义；其他角色的消息和其他类型的块保持原样。转义出错时只记日志并返回原来的决策，不阻断对话。

这一步只改变消息文本的写法，不是内容过滤或安全边界。

### 3. 输出引导

通过 `ctx.systemPrompt.context` 注册名为 `ctxopt:guide`、`order: 4600` 的动态文本，内容包含两段中文提示：

- 工具按需加载的使用说明：默认只有核心工具，其他工具先搜索再调用；不要凭空猜未展示的工具名。
- 输出说明：正文只写给用户的结论或必要进度，不要把内部推理、工具调用过程复述进正文。

这是提示词层面的引导，模型不一定会严格遵守。文本对所有加载该插件的会话生效。

## 安装

前置：本机已安装并能正常启动 DeepSeek Harness；当前版本面向 `0.3.0-rc.4` 编写。插件会修改 profile 的插件列表与 agent 的工具可见性，需要 DSH 的完整权限或对应审批。

### 从 GitHub 安装

插件在 `wssc-ai/zhizhi-core` 仓库的 `plugins/dsh-ctx-optimizer` 子目录里，安装地址需要带上 `path:` 片段。在 DSH 的插件管理器里，用 `plugin_manager` 工具的 `install_bundle` 指定这个 Git 地址作为 `target`：

```json
{ "action": "install_bundle", "target": "github:wssc-ai/zhizhi-core#path:/plugins/dsh-ctx-optimizer" }
```

完整写法：

```text
git+https://github.com/wssc-ai/zhizhi-core.git#path:/plugins/dsh-ctx-optimizer
```

DSH 通过 pnpm 安装 Git 包，`#path:/...` 让 pnpm 只取仓库里的这个子目录作为包。安装完成后该 bundle 默认启用。

Web 的 Plugins 页面也走同一个安装入口：在添加插件处填入上面的地址即可。

### 从本地目录安装

```bash
git clone https://github.com/wssc-ai/zhizhi-core.git
```

然后在 DSH 的 Plugins 页面把 `zhizhi-core/plugins/dsh-ctx-optimizer` 这个子目录作为本地插件添加；有 `plugin_manager` 工具时，`install_bundle` 的 `target` 填该子目录的绝对路径。

### 确认生效

- Plugins 页面出现 `Context optimizer`（中文界面为“上下文优化”），状态为启用。
- 新开一个会话，模型默认只能看到核心工具；让它用 `tool_search` 搜索其他工具（例如 `{ "query": "截图 桌面" }`）后，对应工具会被加入后续请求。
- 停用或移除插件后，工具限制会被释放，核心工具之外的工具恢复可见。

## 使用

- 默认可用：读写文件、搜索、命令执行、后台任务、技能、`tool_search` 等核心工具。
- 其他工具先搜后用：`tool_search` 的 `query` 可以是中文或英文关键词。中文别名表覆盖了 DSH 常见工具（子代理、定时任务、记忆、桌面控制、浏览器、邮件等）；第三方工具请优先用它自己的英文名称或描述词搜。
- `query` 留空可以列出当前目录里的全部工具名，再挑关键词搜。
- 搜索结果只列出候选项，只有自动选中的少量工具会被实际加载；一次没搜到就换个更短、更通用的词。

## 配置

插件没有 `Config` schema，也不需要修改 `package.json`。行为通过两个环境变量调整（在启动 DSH 的进程环境里设置，重启或重新加载后生效）：

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `DSH_CTX_OPT_LOG_DIR` | 系统临时目录下的 `ctx-observe`（`os.tmpdir()/ctx-observe`） | 诊断日志目录，日志文件为其中的 `optimizer.log` |
| `DSH_CTX_OPT_LOG` | 开启 | 设为 `0`、`off` 或 `false`（不区分大小写）时完全不写日志 |

日志用于排查工具限制和转义是否生效，内容只包括 agent id、工具名、数量计数和错误摘要，**不记录对话正文**。日志超过 2 MiB 会轮转为 `optimizer.log.old`。日志里可能有运行环境细节，公开贴出前请自行检查。

中文别名表 `ALIASES` 当前硬编码在 `index.js` 里，想加词直接改源文件。

## 接口与源码结构

| 文件 | 说明 |
| --- | --- |
| `index.js` | 插件本体：注册 `tool_search`、限制工具、监听 `agent/pre-step`、注入系统提示文本 |
| `package.json` | 包名 `dsh-ctx-optimizer`，声明 `dsh.bundle.patch` 与导出资源；仓库字段指向 zhizhi-core 里的本子目录 |
| `cordis.patch.yml` | bundle 补丁：插入一个 id 为 `dsh-ctx-optimizer` 的插件行 |
| `locale/en.json`、`locale/zh.json` | 插件管理器里显示的标题与描述 |
| `icon.svg` | 插件图标 |

插件导出 `name = 'dsh-ctx-optimizer'`、`inject = ['tools', 'systemPrompt', 'agents']` 和 `apply(ctx)`。

## 已知限制

- 搜索是基于 `name`/`description` 的关键词打分，不是语义检索；不索引参数 schema，也不理解同义词之外的说法。别名表是有限的，第三方工具可能搜不到，此时可以用 `query` 留空的方式查看全部工具名后再搜。
- 只减少工具声明占用的上下文，不减少历史消息，也不保证每次都能省 token；效果取决于可用工具数量、搜索次数和模型是否遵守按需加载的提示。
- 依赖 DSH 的内部接口（`ctx.tools.getAll`、`ctx.tools.restrict`、`agent.ctx.tools.layers.scoped`、`agent/pre-step`、`systemPrompt.context`、`agent/created`、`agent/disposed`），DSH 升级后可能失效，需要按新版本适配。
- 核心工具名写死在 `CORE` 里；如果 DSH 改了工具名，或缺少 `read`/`pwsh`/`bash`，插件会跳过工具限制（安全回退），但不会自动学习新的核心工具名。
- 转义只覆盖 user 角色消息中的字符串和文本块，不处理 assistant、tool 结果、图片等块；只匹配 1–80 字符、不含换行与 `<|>` 的 `<|...|>` 形式。它不是通用的内容过滤、沙箱或提示注入防护。
- 输出引导是注入到系统提示里的中文文本，对所有加载该插件的会话生效，无法按会话关闭；它不能强制模型不提内部推理。
- 没有客户端 UI、没有按会话的开关；插件启用后对该 profile 的全部 agent 生效。
- 不安装或管理任何工具，只调整已注册工具的可见性。

## 许可

[MIT](LICENSE)。本目录自带许可证文本，与 zhizhi-core 仓库的 MIT 许可一致。
