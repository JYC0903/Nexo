# T3 Code 运行验证与复用边界

2026-12-15 查询 [上游 main 快照](https://github.com/pingdotgg/t3code/tree/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb)，最新正式发布为 [v0.1.16](https://github.com/pingdotgg/t3code/releases/tag/v0.1.16)。以下区分主线源码、发行版测试与 Nexo 设计建议。两者不能视为同一构建。

## 结论

首版建议走 C。Nexo 持有需求、记忆、消息、交接位置与本机进程状态，以可替换接口接入原生工具。B 保留为候选，优先验证官方 CLI 或 MCP，可以将一条 Nexo 对话关联到一个 T3 线程。内部 RPC 深度集成需要第二轮验证。

| 方案 | 能借用什么 | 新增维护成本 | 首版判断 |
| --- | --- | --- | --- |
| A，维护 T3 分支 | 完整桌面、服务、配对、任务、工具审批 | 每次升级合并前端和桌面桥改动，跟进产品范围、签名、品牌和发布链 | 若目标改成完整的 T3 桌面发行版再选 |
| B，独立界面接 T3 服务 | 原生工具管理、可持久化线程、命令和事件 | 维护兼容矩阵、权限映射、双层状态一致性和服务安装。接内部包还需跟进 Effect RPC | 先实测命令行或 MCP 窄接口，暂不承诺完整 UI 等价 |
| C，独立轻服务 | 沿用原生 CLI、SQLite 和现有组件，控制消息与需求映射 | 自己处理恢复、进程托管、审批、异常、隐私和远程配对 | 首先交付单机双引擎接力，推迟远程与自动委派 |

## 源码证据

以下链接固定在上述主线提交上。

- [服务边界](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/docs/internals/01_architecture.md) 与 [桌面自定义前端](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/docs/user/custom-frontends.md)。服务掌管环境、进程、文件与持久化。桌面壳允许载入兼容构建目录，开发 URL 依赖专用 Vite 插件，需兼容桌面桥、路由和已安装版本。自定义前端具备桌面权限，不能加载不受信任的页面。
- [通信契约](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/packages/contracts/package.json) 和 [客户端运行时](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/packages/client-runtime/package.json) 均声明 `private: true`。[连接实现](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/packages/client-runtime/src/rpc/protocol.ts) 使用 Effect RPC，[服务契约](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/packages/contracts/src/rpc.ts) 由共享类型定义。源码可用，尚无依据把它们当作稳定且独立发布的 SDK。
- [CLI 与 MCP](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/docs/user/outside-agents.md) 支持线程创建、发消息、配置、查询和事件。宿主机可用 `t3 thread configure` 在两轮之间切换供应商和模型，执行中无法更换供应商。`--wait` 返回 2 表示等待用户。外部 MCP 的授权范围和内部工具集有差异，不能仅凭线程列表认定支持全部审批。[命令源码](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/apps/server/src/cli/thread.ts) 中列表过滤了子代理，任务中心还需单独验证子任务查询。
- [可携带历史](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/docs/user/portable-handoffs.md) 按预算选取历史，不重放附件、原始工具调用状态或推理过程。[交接投递](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/apps/server/src/orchestration-v2/ContextHandoffDelivery.ts) 按原生线程标识、消息 ID 和投递状态去重，支持原生历史注入与正文传递。存在投递不确定的错误分支。仍需两次切换实测原生会话 ID 是否复用、离开期间内容是否仅投递一次。
- [Claude](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/docs/user/providers-claude.md) 与 [Codex](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/docs/user/providers-codex.md) 沿用 CLI 安装及登录，支持配置目录覆盖。核对 CC Switch 时应比较新旧进程实际选用的设置，不复制凭据。本轮未更改供应商或调用模型。
- [手机访问](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/docs/user/remote-access.md) 依赖运行中的主机，支持配对和私有网络。托管 Web 需要 HTTPS。独立服务适合关闭桌面后继续工作。Nexo 不自动开启远程访问，也不继承 T3 的授权状态。[权限模式](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/docs/user/permission-modes.md) 与 Nexo 四档不一一对应，尤其上游文档标明新线程默认 Full access。不能直接沿用该默认值。
- [MIT](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/LICENSE)，版权归 2026 T3 Tools Inc.。若后续分发实质代码须随附完整版权与许可文本，另审依赖、商标及外部服务条款。本轮仅在独立临时目录验证，没有将上游代码或二进制复制到 Nexo。

## 实测一 · 交接历史预算

Windows x64、Node.js 22.20.0。获取 [handoffBudget.ts](https://github.com/pingdotgg/t3code/blob/cda13fe77a6fbc1c4833ccaeecd66c98cda29fdb/packages/provider-core/src/server/handoffBudget.ts)，核对文件 SHA-256 为 `1234c70721adcd5fb3a0d79b2a3008e452fbc4af0876afb489d4c0e490fcb2c7`。用 `node:module.stripTypeScriptTypes` 运行独立纯函数。去掉配置与外部 import 初始化，保留原值 64,000 的字节上限。输入为构造的历史条目，不覆盖配置解析、供应商网络请求或实际模型的分词。

| 样例 | 实际结果 |
| --- | --- |
| 2,048 字节预算，按顺序输入首个用户约束、超长命令日志、文件变更、助手结论、最近用户目标 | 保留第 1、3、4、5 项，省略第 2 项并返回其 ID，估算编码成本 1,363 字节 |
| 把选中内容转换为历史消息 | 用户、助手、助手、用户顺序保持，类型为 input、output、output、input 对应文本 |
| 3,000 个 x 后接 PASS 的命令输出 | 附加截断标记，保留末尾 2,000 字符，包括 PASS |
| 16,000 token 上限、无附件、未报告窗口、原生占用估算分别为 0 和 100,000 | 可交接字节预算分别为 64,000 和 0 |

六项断言通过。需注意这套筛选会保留命令结果，截断不能替代脱敏，需求约束仍须单独存放。

## 实测二 · 独立服务、CLI 查询与重启

官方 [v0.1.16 Release 元数据](https://api.github.com/repos/pingdotgg/t3code/releases/tags/v0.1.16) 的 Windows x64 压缩包大小为 197,975,387 字节。下载后对照 SHA-256 `44af39d648fccec3ae5a5c9163d527432052812bd8025c774202f0db70012219` 通过，运行 `t3 --version` 返回 `t3 v0.1.16`。

在独立临时目录重定向用户主目录、应用数据、临时目录及两个 CLI 的配置目录。子进程仅传系统必要环境变量、最小 PATH，设置 `DO_NOT_TRACK=1` 和 `T3CODE_TELEMETRY_ENABLED=false`。不安装系统服务，不启用 LAN、外部账号、配对或模型。以下为复测命令模板，每次选择未占用回环端口，state 与 fixture 均为独立测试目录，两个控制台使用同一隔离环境。

```text
t3 serve --host 127.0.0.1 --port <port> --base-dir <state>
t3 project add <fixture> --base-dir <state>
t3 thread list --project <project-id> --json --base-dir <state>
```

1. 本机请求根路径得到 HTTP 200 与 HTML。项目创建退出码 0，返回项目 ID。按测试路径或项目 ID 查询线程列表均得到 `[]`，退出码 0。
2. 结束进程，换用另一个回环端口、保留同一个 state 重启。未重复执行 add。使用原项目 ID 再查得到 `[]`，退出码 0。换成全零 UUID 的对照组退出码 1。验证了项目登记持久化。
3. 已停止测试服务。此验证覆盖已发布 CLI 与真实后台间的查询路径。没有启动任何付费推理，也没有验证执行中任务的进程恢复、双引擎原生会话恢复、第三方前端直接调用 RPC 或真机远程审批。

## 下一轮 B 方案准入条件

1. 固定版本补测持续订阅事件、审批与撤销、连接中断后从已知位置重放。升级时再以相同用例测试新旧服务与客户端组合。
2. 在获准的测试账号和隔离仓库中让 Claude 记录约束，再由 Codex 修改文件并保留故意失败的测试。切回 Claude 核对原生会话标识、增量条目、失败与恢复提示，确认不会重复执行。
3. 在授权的私有网络验证移动端审批、权限撤销、过期操作拒绝与主机停止后的离线提示。验收前仅把移动布局称为界面原型。
