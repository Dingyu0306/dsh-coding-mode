# dsh-coding-mode

用于 DeepSeek Harness 0.4 的编码模式 preset bundle：克隆 `standard` 的人设与工具面，把技能目录换成面向编程的 `skills/`，再挂一个常驻但很小的 `aoci` 源码查询工具。

这是从个人 preset 脱敏整理出的公开版：代码里的服务、Git、仓库路径都没有内置；安装前需要把 `cordis.patch.yml` 的两处占位路径改成本机绝对路径。

## 里面有什么

- `preset-coding`：id 为 `coding` 的 agent preset，包含常用的读写、shell、搜索、计划、压缩、子代理、待办、web、技能加载等工具。
- 模式人设目前是**并行提示合并实验**：原样合并 Anthropic 官方 parallel tool use 加强版、Claude Code 提示词镜像的 parallel tool call 段、以及 `liancha22/dsh-batch-tool-calls` 1.1.2 的中文提示段（仅把其中写死的 `bash` + `&&` 示例适配为本机 `pwsh` + `;`）。先用一段时间，再按实测效果删冗余。`persona.suffix` 另有一段针对 DeepSeek 的强制规则：发工具前逐项列清单、默认同轮 3–6 个、有可并行项却只发一个视为本步检查未通过。同段还要求：耗时任务按类型判定，不靠预估——构建、测试、类型检查、门禁、安装、扫描、仿真、网络操作等一律 `run_in_background: true`；不要把 `timeoutMs` 设成 300000/600000 在前台等，不确定时让它 30000 左右自动转后台。不要用 `job_output(wait:true)` 或长超时 `wait_agent` 阻塞，改为后台继续做事、结束本轮等完成通知。编码模式保持原生工具面，不挂 PTC 根；程序化大规模调用留给需要它的模式。
- `aoci-lite`：只暴露一个 `aoci` 查询工具。它按文件哈希增量编译本地源码的结构化索引，查询时自动同步；不是向量搜索，也不调用模型。
- `skills/`：31 个编码相关技能（工程、重构、测试、前端、审查、需求等）。技能目录通过 `skill-filesystem.config.customSkillDirs` 显式挂入。
- `cli.js` / `aoci-lite.cmd`：显式执行 sync / query 的入口，等价于 `aoci` 查询前的自动同步。

## 安装前改两处路径

编辑 `cordis.patch.yml`：

1. `aoci-lite` 的 `config.roots`：列要索引的仓库。每个根有唯一 `id`、显示名 `label` 和绝对路径 `root`，例如：

   ```yaml
   roots:
     - id: app
       label: 主程序
       root: C:/work/app
     - id: shared
       label: 公共库
       root: C:/work/shared
   ```

   单根也可以写成 `root: C:/work/app`。不需要这个工具时给该行加 `disabled: true`。`scope` 可填 `all` 或某个 `id`；多根查询按总 `limit` 分配结果，不会变成 N 倍。两个根不要指向同一个目录。

2. `skill-filesystem` 的 `customSkillDirs`：把 `C:/path/to/dsh-coding-mode/skills` 换成实际安装目录下的 `skills`。如果想保留自己的其他技能，DSH 的默认根仍会一起加载。

可选的旧 `aoci` MCP（`C:/aoci/bin/aoci.exe`）不在通用配置里；需要它的全量语义索引维护时自行按 `dsh-mcp-client` 文档添加。

把目录安装到 DSH profile（示例，按当前 DSH 的安装命令为准）：

```sh
dsh plugin --profile desktop add link:C:/path/to/dsh-coding-mode
```

重启 DSH 后，新建或切换会话到「编码模式」。它不覆盖内置 `standard`，升级 DSH 时不用 rebase 内置 preset。

## aoci 查询

- `query`：路径片段、符号名、标识符、调用点、接口或界面文字；空格分隔是 AND，`a|b` 是 OR。
- `scope`：多根时选择某个根；省略或 `all` 查全部。
- `limit`：合计上限，默认 5，最多 12；`context`：命中行前后附加几行源文本，0–3。

索引只保留确定性源码事实：路径、声明、每文件全部标识符、HTTP 调用点、导入、注释、字面量/界面文案。缓存落在各仓库的 `.aoci/lite-index.json`，已被 `.gitignore` 忽略。查询前按源文件哈希增量化：没变的文件复用，新增/变化的重新提取，删除的从索引移除。已存在的老 `aoci.code.txt` 语义笔记只有在 `.aoci/baseline.json` 记录的源码哈希仍一致时才附为「笔记」，失配的旧笔记隐藏。

显式入口：

```sh
node cli.js sync --root C:/work/app
node cli.js query "参数管理" --root C:/work/app --limit 5 --context 1
```

不传 `--root` 时用 `AOCI_LITE_ROOT` 或当前目录。`aoci-lite.cmd` 只是 `node "%~dp0cli.js" %*` 的 Windows 包装。

## 测试

```sh
npm test
```

使用 Node 内置测试运行器，全部在临时目录里生成 fixture，不修改真实仓库。

## 第三方技能

`skills/` 里一部分工程技能（如 `code-review`、`codebase-design`、`diagnosing-bugs`、`domain-modeling`、`grilling`、`implement`、`tdd`、`to-spec`、`to-tickets`、`triage`、`wayfinder` 及它们的 `mp-*` 同名译本）来自 [mattpocock/skills](https://github.com/mattpocock/skills)，按 MIT 许可使用；版权与许可全文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。`ponytail`、`popular-web-designs` 的 frontmatter 也各自声明了 MIT 许可。其余为本地整理或改写的技能；若你对外再分发，请自行确认对应条款。

`pi-refactor` 依赖个人本地模型和私有环境，没有包含在这个公开包中。

## 许可

本仓库以 **MITNC-1.0**（MIT + NO CLAUDE License）提供，全文见 [LICENSE](LICENSE)。这是 source-available 的自定义许可，不是 OSI 开源许可证。第三方技能的许可归原权利人（见上）。
