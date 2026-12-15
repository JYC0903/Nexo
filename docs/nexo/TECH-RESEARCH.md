# 技术调研与复用建议

2026-12-15 · 针对 [PRD v0.3](PRD.md)。本页区分实测、源码观察和建议。GitHub 链接固定到调研时默认分支的提交，版本号取该提交中的包清单。下文的 OpenSpec 结果来自独立运行实验，Orca、HAPI 及其他候选来自源码核对。T3 Code 和本机 CLI 的验证另见 [运行底座评估](T3-VALIDATION.md) 和 [原生适配](NATIVE.md)。

## 首版取舍

建议采用方案 C，让 Nexo 管理需求、对话时间线、各引擎的恢复位置和用户确认的记忆。原生 CLI 执行任务。方案 B 保留为后续适配器，待证实 T3 可以在版本升级、引擎往返、恢复失败和权限交互时维持相同的用户体验。方案 A 的维护面覆盖整套桌面应用，当前没有相应需求。

评估集成时，先用同一份可重放案例检验各适配器。Claude 记录一个约束，Codex 修改文件并报告一次测试失败，Claude 回来检查。查看两次交接的数据、原生会话标识、恢复方式和副作用次数。凡是恢复失败后可能重复写入的路径，都需停下核验。下面的建议不代表 Nexo 已交付这些集成。

## OpenSpec 2.4.1 · 已实测

**可直接展示已有规划和任务。** 对已使用 OpenSpec 的项目，推荐从其 CLI 读取 JSON，保留原始路径和行号。Nexo 只记录绑定关系与用户确认的额外信息。这样同一个任务只需要在原文件中更新。

在 Windows、Node 22.20.0 下，把 `@fission-ai/openspec@2.4.1` 装入一次性目录，禁用安装脚本与遥测，隔离用户目录。没有执行 `init`、安装 Agent 技能或改动业务项目。用默认 [spec-driven schema](https://github.com/Fission-AI/OpenSpec/blob/f0c26a9584064f615d520e5589d070adaaaafc78/schemas/spec-driven/schema.yaml) 构造最小样本，存在的规划文件仅含标题，用于测试发现与计数，不代表通过规范校验。

- `openspec/config.yaml` 写入 `schema: spec-driven`。
- 在 `openspec/changes/switch-agent/` 创建 `proposal.md`、`design.md`、`specs/workflow/spec.md` 和以下 `tasks.md`。

```md
- [x] 1.1 Plan
  - [ ] 1.1.1 Confirm
1. [X] 1.2 Implement
+ [~] 1.3 Review
```

| 从样本项目根目录运行 | 观察结果 | 建议用途 |
| --- | --- | --- |
| [列表实现](https://github.com/Fission-AI/OpenSpec/blob/f0c26a9584064f615d520e5589d070adaaaafc78/src/core/list.ts) · `openspec list --json` | `completedTasks=2`、`totalTasks=4`、`in-progress` | 侧栏概览 |
| [规划状态](https://github.com/Fission-AI/OpenSpec/blob/f0c26a9584064f615d520e5589d070adaaaafc78/src/commands/workflow/status.ts) · `openspec status --change switch-agent --json` | `isComplete=true` 且 `isPlanningComplete=true`，四类文件均已找到 | 规划材料齐备。不能据此认定实施完成 |
| [执行清单](https://github.com/Fission-AI/OpenSpec/blob/f0c26a9584064f615d520e5589d070adaaaafc78/src/commands/workflow/instructions.ts) · `openspec instructions apply --change switch-agent --json` | `state=ready`，总数 4、完成 2、剩余 2，四行均带源路径和行号 | 需求详情、来源回查 |
| 清空任务文件后，重新运行列表和执行清单 | `no-tasks` 和 `blocked`，均为 0/0 | 保留空状态，隐藏百分比 |

前三次查询前后，样本文件的 SHA-256 一致。上游 [计数逻辑](https://github.com/Fission-AI/OpenSpec/blob/f0c26a9584064f615d520e5589d070adaaaafc78/src/utils/task-progress.ts) 识别嵌套和有序列表，仅 x/X 表示完成。自定义 schema 可改写任务文件位置。适配器应检查解析后的项目根和每个来源文件是否位于用户选择的范围，过滤目录外引用。外部返回的 `instruction` 仅作资料，不能自动授权执行。

若 CLI 不存在、版本不兼容或结构解析失败，可提供原始 Markdown 预览，显示进度未知。当前版本 [要求 Node ≥22.20.0](https://github.com/Fission-AI/OpenSpec/blob/f0c26a9584064f615d520e5589d070adaaaafc78/package.json)，故不宜让这个可选工具提高 Nexo 核心运行时要求。

## Orca 1.4.214 · 工作区与任务恢复

| 上游机制 | 对应风险 | Nexo 可采取的措施 |
| --- | --- | --- |
| [创建请求的重放](https://github.com/stablyai/orca/blob/56b32bc673e67011cb679cc052d3a3fb19255c3b/src/cli/workspaces/worktree-create-idempotency.ts) 以请求 ID 关联首次创建和结果查询 | 通信断开时原操作可能已成功 | 发起写操作前保存任务 ID，先核对已有工作树，再决定是否重试 |
| [工作树归属](https://github.com/stablyai/orca/blob/56b32bc673e67011cb679cc052d3a3fb19255c3b/src/main/runtime/orchestration/db/worker-dispatch/worker-created-worktrees.ts) 记录创建者、启动时间和使用者释放状态 | 用户后来可能在同一路径创建另一个工作区 | 不凭路径自动清理。核对归属、未提交改动和所有使用者 |
| [重启恢复](https://github.com/stablyai/orca/blob/56b32bc673e67011cb679cc052d3a3fb19255c3b/src/main/runtime/orchestration/db/worker-dispatch/worker-restart-resume.ts) 在启动前持久化恢复标记，限制重复恢复 | 主机反复崩溃会导致重复执行或计费 | 保留中断和待核验状态，结果未知时由用户确认 |

首版优先串行写入。并行阶段可为独立任务建立独立 Git 工作树，记录起始提交，合入前检查同文件变动。工作树只隔离文件版本，仍共享 Git 对象和外部服务，也不会自动继承主目录未提交的修改。验收需检查两项任务同时改同一文件时能否停下，以及主目录原有修改是否完好。Orca 恢复和归属逻辑依赖其编排数据库与终端生命周期，单独抽取需要替换多个边界，宜借鉴测试场景。

## HAPI CLI 0.37.3 · 手机访问与审批

- [共享 Codex 会话](https://github.com/tiann/hapi/blob/4e171e54c6828e4aac9b8e6bcfea080f2c285fc8/docs/guide/codex-shared-sessions.md) 说明同一 app-server 允许终端与客户端共同操作，要求 Codex ≥0.154.0。同一原生引擎多端访问，仍需另行实现 Claude 和 Codex 之间的交接。
- [配对契约](https://github.com/tiann/hapi/blob/4e171e54c6828e4aac9b8e6bcfea080f2c285fc8/docs/api/client-contract/auth.md) 区分 Web 与原生入口。[事件契约](https://github.com/tiann/hapi/blob/4e171e54c6828e4aac9b8e6bcfea080f2c285fc8/docs/api/client-contract/sse.md) 按订阅范围记录游标，能够补齐时重放事件，无法补齐时需重新获取状态。可采用「客户端重连后，以主机任务记录为准」的方式。
- [审批路由](https://github.com/tiann/hapi/blob/4e171e54c6828e4aac9b8e6bcfea080f2c285fc8/hub/src/web/routes/permissions.ts) 核对活跃会话和请求是否存在，按引擎校验模式。[过期请求处理](https://github.com/tiann/hapi/blob/4e171e54c6828e4aac9b8e6bcfea080f2c285fc8/cli/src/modules/common/permission/settleStaleRequests.ts) 在绑定后端时取消旧进程遗留的请求。后续应验证两个设备同时批准时只结算一次，撤权后无法继续操作，原生进程退出后旧请求失效。

建议保持远程访问默认关闭。将来在私有网络上验证独立设备授权、撤销、加密传输和过期审批，使用沙盒任务测试断线重连。手机宽度的本地预览只验证布局。此次没有配对真实设备、开启公网服务或移植 HAPI 代码。

## 其他候选与替换边界

| 方向 | 源码观察 | 复用建议与验证条件 |
| --- | --- | --- |
| 跨机续聊 | Happier 按提供方 [导出](https://github.com/happier-dev/happier/blob/baba9cbf5ef9d80514f08512894a3bc05fe2067c/apps/cli/src/session/handoff/exportSessionHandoffProviderBundle.ts) 和 [导入](https://github.com/happier-dev/happier/blob/baba9cbf5ef9d80514f08512894a3bc05fe2067c/apps/cli/src/session/handoff/importSessionHandoffProviderBundle.ts) 会话包 | 同引擎迁移可参考。跨引擎先传经筛选的需求和增量，不搬运用户原生历史文件 |
| 会话重绑定 | Cindy 独立维护 [Claude 配置下的会话](https://github.com/makecindy/cindy/blob/5b3640bb3ebe5beb2c1c0209c63096895f1b5135/packages/maker-core/src/agents/claude-code/profile-session-store.ts)，[Codex 线程改绑](https://github.com/makecindy/cindy/blob/5b3640bb3ebe5beb2c1c0209c63096895f1b5135/apps/desktop/src/main/maker-ipc/codexProviderThreadRelink.ts) 先核对来源快照 | 外部配置变化时核对原生会话映射，防止旧请求覆盖新绑定 |
| 记忆提取 | [Mem0](https://github.com/mem0ai/mem0/blob/50d6f4435b39a94fcc410fc25b45e237849d3bc5/mem0/memory/main.py) 封装作用域、向量存储和记忆写入 | 有检索评测集之后再选择引擎，先验证项目隔离、冲突确认、删除和外发范围 |
| 记忆目录 | [Letta 入口仓库](https://github.com/letta-ai/letta/blob/8816d3a8516893bfdc0fa14bfb1235226012e295/README.md) 指向活跃项目 Letta Code，其中有 [文件扫描](https://github.com/letta-ai/letta-code/blob/855c28e19db13ed04f3e78c0f8f16c4fa8fac6cd/src/agent/memory-scanner.ts) 和 [记忆工作树](https://github.com/letta-ai/letta-code/blob/855c28e19db13ed04f3e78c0f8f16c4fa8fac6cd/src/agent/memory-worktree.ts) | 优先保留独立可读目录。可选同步应先评审冲突和凭据边界 |
| 知识查找 | [QMD](https://github.com/tobi/qmd/blob/335195b753096a232a6a0171ec9c1e11f0d51719/src/store.ts) 包含 FTS5、向量检索及结果融合 | 使用自身的检索接口。先测中文分词、索引删除、磁盘占用和首查延迟，再决定是否增加模型 |
| 工作流 | [LangGraph](https://github.com/langchain-ai/langgraph/blob/c129de8fb64a6020ee5b52fd30d308a433089e1e/libs/langgraph/langgraph/graph/state.py) 的 StateGraph 支持保存检查点和节点前后中断 | 先用有限状态和明确审批点。复杂步骤增加后，评估 Python 服务的运行成本和故障恢复 |
| 变更恢复 | [Cline SDK](https://github.com/cline/cline/blob/df56020eed56a6f375e39f04746968d41d0b4df6/sdk/packages/core/src/session/checkpoint-restore.ts) 区分会话截断、工作树快照和回滚，专门处理未跟踪文件 | 先预览差异，恢复前检查基线与并发编辑。快照不能撤回外部请求 |
| 成本 | [ccusage](https://github.com/ryoppippi/ccusage/blob/206b6e2beba5a53bf6558de0d406218049b42bb0/rust/adapters/codex/src/report/cost.rs) 区分 Codex 的不同计费档 | 观察可获取用量，按可信定价估算。中转费率或用量缺失时保留未知 |

上述候选的版本、许可与实际分发范围见 [第三方清单](THIRD-PARTY.md)。引入任一候选时，先以固定版本重跑相关样本，再将通过和失败的用例写入进度记录。
