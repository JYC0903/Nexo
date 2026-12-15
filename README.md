# Nexo

让 Claude Code 分析需求，切换到 Codex 实现，再切回 Claude Code 审查。项目和可见对话留在本机。两个 CLI 各自维护原生会话。

**0.1.0 · 本地预览版**　初始工作区为演示数据。可进入真实项目调用原生 CLI，支持本地存储与接力。真实手机远程连接、自动多 Agent 委派、选择性文件回滚仍在规划。详情见 [进度与验收](docs/PROGRESS.md)。

## 启动

需要 Node.js 22.13+、npm 和 Git。推荐本次实测的 Node.js 22.20.0。该版本可能显示内置 SQLite 实验性警告。Windows 可双击 `start-nexo.cmd`。首次安装前端依赖需要网络。也可以在仓库根目录运行以下命令。

```powershell
npm ci
npm start
```

访问 [本地工作台](http://127.0.0.1:4317/)。关闭浏览器不会终止后台任务。使用 Ctrl+C 结束 Node 服务，结束前先检查任务中心。开发修改后重新构建并启动。已构建的源码包可直接执行 `node server/main.mjs`，不需要安装构建依赖。

## 两分钟体验

1. 从演示对话的「查看变更」打开示例差异。点击底部的 Codex，选 Claude Code，核对交接预览，切换后可撤销。
2. 在「共享记忆」里保存一条项目记忆，再点项目旁的「+」新建对话，检查交接预览。
3. 打开任务中心，处理标有「演示」的待审批任务。演示操作不调用外部模型，也不会修改业务文件。
4. 点击侧栏「打开文件夹」，选择本机的可信目录即可开始聊天。也可点旁边的路径按钮粘贴绝对路径。再次打开同一目录会回到最近更新的对话。先在设置中检查两个 CLI 的版本。真实调用前，核对工作目录、上下文与费用提示。**真实调用会按本机配置向对应供应商发送内容，可能产生费用。**
5. 选择 Claude Code 做分析，点 Agent 菜单切换到 Codex。如果确需写入，仅本次勾选请求工作区写入。切回 Claude Code 检查。重开页面后打开原对话继续。未初始化的 Windows 沙箱可能只允许读取。

仅在可信设备和可信项目运行。现有 hooks、插件和配置可能生效。建议在试验仓库先评估原生工具的实际权限。遇到中断，核对结果后再决定是否新建原生会话。Nexo 不自动重发。详见 [原生接入说明](docs/NATIVE.md)。

## 数据与测试

- Windows 默认目录为 `%LOCALAPPDATA%\Nexo\local-v1`。SQLite 保存历史和运行状态，`memory.md` 是自动生成的可读副本。请通过界面编辑记忆。数据未额外加密，避免粘贴敏感内容。
- 从旧格式首次启动时，服务会先把原 SQLite 快照存到数据目录内的 `before-folders-*/nexo.sqlite`。原有目标、决策、任务和组内记忆转为原对话各自的会话记忆，不自动共享到整个项目。
- 用 `NEXO_HOME` 指定独立数据目录，`NEXO_PORT` 指定本机端口。不要让多个进程共用同一数据目录。备份时先停服务，再复制整个数据目录。原生 CLI 会话仍由原工具管理。
- `npm test` 运行隔离测试，`npm run build` 构建页面。可选真实 CLI 回环测试见 [验证步骤](docs/NATIVE.md)。不需要模型密钥。
- 仓库中的 [PRD](docs/PRD.md) 为 v0.4。当前项目自身的发布许可尚待仓库所有者确认。依赖和许可原文见 [第三方说明](docs/THIRD-PARTY.md)。

## 接力开发

先读 [AGENTS.md](AGENTS.md) 和 [进度](docs/PROGRESS.md)。继续阅读 [架构](docs/ARCHITECTURE.md)、[决策](docs/DECISIONS.md)、[路线图](docs/ROADMAP.md)、[界面评审](docs/UI-DESIGN.md)、[开源调研](docs/TECH-RESEARCH.md) 与 [T3 验证](docs/T3-VALIDATION.md)。
