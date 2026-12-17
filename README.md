<p align="center">
  <img src="assets/prod/nexo-web-icon-192x192.png" width="88" height="88" alt="Nexo" />
</p>

# Nexo

Nexo 是一个以项目和对话为中心的开源多 Agent 客户端。你可以让 Claude Code 分析问题，切换到 Codex 实现修改，再回到原对话审查结果。项目约定保存在本地，换一条对话也能查阅。

[快速开始](#快速开始) · [跨设备同步](docs/nexo/SYNC.md) · [记忆中心](docs/nexo/MEMORY.md) · [开发进度](docs/nexo/PROGRESS.md) · [路线图](docs/nexo/ROADMAP.md)

## 可以用它做什么

| 场景                  | 操作                                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------ |
| 接着以前的工作        | 从侧栏的文件夹菜单选择「导入项目及其会话」，按时间范围导入本机 CLI 历史。                                    |
| 在同一项目换 Agent    | 保留可见对话，通过[上下文交接](docs/user/portable-handoffs.md)继续工作。模型实际收到的历史受上下文预算限制。 |
| 记住项目约定          | 打开对话顶部的记忆中心，审核建议、手动添加记忆或预览召回结果。建议和自动召回按项目独立开启，默认关闭。       |
| 原生 Codex 会话被占用 | 选择「复制续聊」，在同一项目创建独立对话。副本与原对话共用项目文件。                                         |
| 换一台电脑继续        | 在「设置 → 跨设备同步」选择要同步的会话、记忆和资料。两台电脑无需同时在线。                                  |

## 快速开始

先按[开发环境说明](docs/operations/00_development.md)安装 Vite+，然后在终端运行以下命令。

```sh
git clone https://gitee.com/jingyuanchao/nexo.git
cd nexo
vp i
vp run dev --no-seed
```

打开终端输出的配对链接。首次体验可选择 `Replay (dev)`，用录制的响应试用对话流程，无需调用付费模型。使用真实 Agent 时，需在本机安装相应的 CLI 并完成授权。

**macOS 测试版**支持 Apple Silicon 和 macOS 14 及以上版本。可按[打包说明](packaging/macos/README.md)在本机构建 DMG。当前测试包仅做本地签名，尚未公证。升级前请等运行中的任务结束，再完全退出旧版。

## 从办公室到家里继续工作

**跨设备同步处于测试阶段。** 已通过模拟对象存储的双机往返测试，真实阿里云 OSS 和双机续聊仍待验证。日常本地使用无需配置 OSS。

1. **首次配置**　在两台电脑的「设置 → 跨设备同步」填入同一个私有 Bucket、地域和专用前缀。每台电脑使用各自的受限 RAM 凭据。只在第一台生成恢复密钥，离线备份后在第二台导入。
2. **办公室**　用 Git 推送代码。选择空闲会话，按需勾选已确认的记忆、指定文档或表格路径。预览并上传，确认成功后再关机。
3. **家里**　用 Git 拉取代码。在 Nexo 选择本地项目，刷新云端会话，预览后导入。用本机的 Agent 继续对话，完成后再同步。
4. **回到办公室**　对已绑定的原会话点「立即同步」，获取新增消息。也可开启自动同步，本地服务运行时每两分钟检查一次。

会话和资料在本地加密后上传。代码由 Git 管理，登录态和运行中的任务留在原设备。**请妥善保管恢复密钥**，丢失全部密钥后无法解密云端数据。首次试用建议使用临时项目，先阅读 [OSS 权限、费用、冲突处理和同步限制](docs/nexo/SYNC.md)。

## 源码与文档

- **客户端与服务**　[Web](apps/web/) · [桌面端](apps/desktop/) · [移动端](apps/mobile/) · [服务端](apps/server/) · [共享包](packages/)
- **产品与设计**　[产品需求与验收场景](docs/nexo/PRD.md) · [界面评审稿](docs/nexo/UI-DESIGN.md) · [技术决策](docs/nexo/DECISIONS.md)
- **调研与验证**　[上游复用方案](docs/nexo/T3-VALIDATION.md) · [技术调研](docs/nexo/TECH-RESEARCH.md) · [原生 Agent 验证](docs/nexo/NATIVE.md) · [文档索引](docs/README.md)

## 项目来源与许可

Nexo 是基于 T3 Code 源码的非官方独立项目，与 T3 Tools, Inc. 无隶属关系，未获其背书，也不由其维护。当前主线基于上游提交 `5836201b7b` 独立开发。旧单机原型保留在历史提交 `a10da1e`，详见[原型架构](docs/nexo/ARCHITECTURE.md)。

请遵守[源码许可](LICENSE)、[商标政策](TRADEMARK.md)和[第三方组件许可](docs/nexo/THIRD-PARTY.md)。
