# Nexo 桌面打包

[工作流](../../.github/workflows/nexo-desktop.yml) 仅打包，不发布正式版本、不启动模型、不连接用户的 OSS。两个系统的任务互不阻塞，单端失败时仍可下载另一端已上传的产物。旧 T3 流程保存在 `.github/upstream-workflows/` 供对照，不在 Nexo 运行。

## 触发与下载

- 推送到 `main` 会自动打包，新提交会取消同一分支进行中的旧构建。也可在 [Nexo Desktop](https://github.com/JYC0903/Nexo/actions/workflows/nexo-desktop.yml) 选择 **Run workflow**。普通构建的版本号取自 `apps/desktop/package.json`，按提交 SHA 区分同版本的不同构建。
- 推送形如 `v1.2.3` 的版本标签，CI 在临时检出中对齐桌面、服务端、Web 和 contracts 版本，不回写仓库。无需创建标签来测试流程。
- 登录 GitHub，在对应运行的 **Artifacts** 下载压缩包，保留 7 天。解压后，macOS 在该目录运行 `shasum -a 256 -c Nexo-*-arm64.dmg.sha256`；Windows 用 PowerShell 运行 `Get-FileHash .\Nexo-*-x64.exe -Algorithm SHA256`，与同目录的校验文件比对。确认提交来源，校验和不代替发行者签名。

## 构建与验收

两端复用仓库 Vite+、Node、pnpm 版本和冻结锁文件。GitHub Actions 固定依赖提交，升级时对照各 action 的官方版本、检查运行器架构，先在两个平台重跑。不要把本机配置、密钥、用户数据或安装包提交到 Git。

- **macOS**：在原生 arm64 上执行 [Swift / WebKit 打包脚本](../../packaging/macos/README.md)，安装包使用临时签名。脚本校验镜像，挂载只读副本，复制、卸载后验签并在一次性数据目录进行启动检查。
- **Windows**：在 Windows x64 使用 Rust MSVC 目标构建资源监视器，复用 [Electron 打包器](../../scripts/build-desktop-artifact.ts) 和 NSIS，使用 Nexo 应用标识和独立默认数据目录，不带 WSL 后端。安装程序引导器的位数不代表内部应用的架构。执行打包器的原生模块检查后，工作流另检查 EXE 文件头。需在 Windows 实机验证安装、启动、重启后数据保留、退出和卸载。
- 两端使用项目品牌资源，附带项目许可与第三方声明。测试包不使用 Apple Developer ID、Apple 公证或 Windows 代码签名；系统可能提示来源未验证。分发正式版前仍需核对许可、签名和升级路径。
