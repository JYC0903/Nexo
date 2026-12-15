# 本地原生 Agent

2026-12-15 在 Windows 11、Node.js 22.20.0 上验证。实现位于 [server/native.mjs](../server/native.mjs)，接力逻辑位于 [server/context.mjs](../server/context.mjs) 和 [server/store.mjs](../server/store.mjs)。

## 运行前

1. 在本机 CLI 中完成登录和供应商配置。只对自己信任的目录发起原生任务，项目规则、插件、hooks 等可能由 CLI 自动加载。Codex 保留其 Git 目录检查，空白虚拟目录可能无法执行。
2. 从同一用户环境启动 Nexo。运行下列命令可以只检查 CLI 版本，无需调用模型。

```powershell
node --input-type=module -e "import {discover} from './server/native.mjs'; console.table(await discover())"
```

3. 新建本地项目，选择 Claude Code 分析。切到 Codex 后，在交接预览核对目标与记忆，仅在确需写入时为这次发送申请工作区写入。切回 Claude Code 审查。
4. 恢复失败或供应商不一致时，先核对工作区和已发生的外部操作。选择新会话后重新交接。原生调用可能产生费用，Nexo 不会在结果未知时自动重发。

发现成功仅表示 CLI 可以回答版本号。它不证明登录有效、网络可达、模型可用或沙箱已初始化。更换 PATH 或系统环境变量后请重新启动后台服务。

## 两个适配器的边界

| 项目 | Claude Code 2.1.346 | Codex CLI 0.177.4 |
| --- | --- | --- |
| 启动 | `--print --verbose --output-format stream-json` | `exec --json --cd <项目> --sandbox <模式> -` |
| 续聊 | `--resume <UUID>` | 在沙箱参数后使用 `resume <UUID> -` |
| 事件 | 从 `system/init` 和成功的 `result` 提取 `session_id` 及结果 | 从 `thread.started` 提取 `thread_id`，取最终 `agent_message`，要求收到 `turn.completed` |
| 默认权限 | 限定内置工具为 Read、Glob、Grep，使用 plan 和 strict-mcp-config，需要询问的操作由 permission-prompts none 拒绝 | 每次明确指定 read-only，获本轮授权时改用 workspace-write，并清空额外写入根、排除临时目录 |
| 未覆盖 | 交互式审批、MCP 复用、写入、管理插件 | 交互式审批、主动确认沙箱状态、统一管理 MCP 与 Skills |

每次发送创建新进程。只通过 stdin 传入提示，参数走独立数组，不拼接命令行。Windows 支持 PATH 中的原生 EXE、常规 npm 全局安装的 JS 或 EXE 入口，不执行自定义 cmd / PowerShell 包装器。进度仅传递固定文案，不返回完整 stderr、工具输出或推理过程。失败或续聊标识不匹配时停止，15 分钟后尝试终止进程树。终止无法撤回已写入的文件或远程请求。

权限由原生引擎最终执行。Claude 的工具限制不能替代操作系统隔离，尤其是已有 hooks 与插件。保留用户配置才能复用 CLI 登录和供应商，因此本版不启用会忽略用户设置的 Claude restricted 模式。Codex 工作区沙箱也不涵盖所有外部工具。Windows 空白环境的回环试验中，未初始化 Windows 沙箱时，传入 workspace-write 后模型仍收到了 read-only 权限说明。使用独立测试配置启用 Windows 沙箱后才观察到 workspace-write，下一轮续聊又恢复为 read-only。Nexo 不替用户更改系统沙箱配置。

## CC Switch 的复用范围

核对 [CC Switch 4.0.55 的源码](https://github.com/farion1231/cc-switch/tree/4da6f08a5d3f9cbdd4fd63936f5cc6898a72007d)，依赖的是 CLI 已有配置路径。

- [Claude 投影](https://github.com/farion1231/cc-switch/blob/4da6f08a5d3f9cbdd4fd63936f5cc6898a72007d/src-tauri/src/live/project/claude.rs#L116) 将用户选择映射到 settings.json。运行中的进程对新增、更新和删除环境变量的反应可能不同。
- [Codex 投影](https://github.com/farion1231/cc-switch/blob/4da6f08a5d3f9cbdd4fd63936f5cc6898a72007d/src-tauri/src/live/project/codex.rs#L1-L11) 区分第三方 provider 表和官方登录。已有会话可能关联原先的 provider ID，不能根据磁盘记录推断某次续聊使用的供应商。
- 切换后，新进程会重新经过原生配置加载。系统环境、会话记录、项目规则、代理可用性均可能影响结果。建议等待在途任务结束，再用新会话核对。Nexo 不解析或复制真实密钥，不操作 CC Switch 数据库，也未实测用户账号的在线热切换。

## 测试和复验

常规测试使用两个临时 CLI 替身，不依赖用户账号。真实 CLI 集成测试需要本地 Git 及上述两个 CLI。命令在项目根目录运行。

```powershell
node --test test/native.test.mjs
$env:NEXO_LOOPBACK_TEST='1'
try { node --test test/native.test.mjs } finally { Remove-Item Env:NEXO_LOOPBACK_TEST }
```

实测常规 7 项通过，开启回环后总计 8 项通过。回环测试启动临时本地服务，在新的临时用户和 Git 项目目录中分别提供模拟 Messages 与 Responses 协议。固定响应包括下列工具调用，未使用真实模型。临时目录会在测试结束时清理。

1. Claude Code 返回固定方案。Codex 在获得本轮工作区写授权后通过原生 apply_patch 新建 nexo-sample.txt。测试核对磁盘内容。
2. 关闭并重开 SQLite 存储，切回 Claude Code，用 Read 工具读取样例文件。测试核对工具确实回传了预期内容。最初的 dontAsk 模式在本机拒绝了 Read，因此改用 plan，保留只读工具限制且不授予目录外额外访问权。
3. 切回 Codex，只读轮次尝试创建 nexo-readonly.txt 被拒。测试确认第二个文件不存在，首个文件内容未变。

当前回环用例验证项目记忆随请求发出、下一位 Agent 收到前一位结果、两端恢复原生会话 UUID、Nexo 只补充增量且各 CLI 保留自身上下文。未验证真实供应商服务、付费账号、模型生成和审查质量，也未覆盖其他操作系统的权限行为。

## 来源和更新

- [Codex 0.177.4 JSONL 定义](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/exec/src/exec_events.rs)及[续聊与权限传递](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/exec/src/lib.rs#L1796)。本机 npm 包标记 Apache-2.0。
- [Claude Code CLI 参数](https://code.claude.com/docs/en/cli-reference)。本机包标记 SEE LICENSE IN README.md，遵守 Anthropic 适用条款，未捆绑二进制或复制其源码。
- [CC Switch MIT 许可](https://github.com/farion1231/cc-switch/blob/4da6f08a5d3f9cbdd4fd63936f5cc6898a72007d/LICENSE)。仅参考公开实现。

三者均不打包进 Nexo。由用户按原安装渠道升级，升级后先复查 `claude --help`、`codex exec --help`、`codex exec resume --help`，再运行回环测试。若事件格式变化，仅在适配器中调整协议解析。
