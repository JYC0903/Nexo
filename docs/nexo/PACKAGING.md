# Nexo 桌面打包

[工作流](../../.github/workflows/nexo-desktop.yml) 不启动模型、不连接用户的 OSS。两个系统独立构建，构建任务只读。仅 `main` 推送的两个任务都成功后，独立的发布任务获得写权限，更新 [rolling 滚动预发布](https://github.com/JYC0903/Nexo/releases/tag/rolling)。旧 T3 流程保存在 `.github/upstream-workflows/` 供对照，不在 Nexo 运行。

## 触发与下载

- 每次推送到 `main` 自动构建，补丁版本号取 `apps/desktop/package.json` 的基础补丁号加工作流运行序号，允许跳号；重跑同一次构建不递增。仅在临时检出中对齐桌面、服务端、Web 和 contracts 版本，不回写仓库。
- 发布任务串行运行，检查提交仍是主分支最新提交。先验证两端 SHA-256，上传两个安装包和汇总校验文件，核对 GitHub 返回的摘要，再更新 `rolling` 标签和发布说明，删除此预发布内上一轮的同类产物。只有工作流维护的这条预发布会被更新，不清理其他 Release。中途失败时旧版仍可下载；如有多组文件，以发布说明中的版本为准。
- 从固定的滚动预发布页面直接下载，无 Actions 过期时间。macOS 用 `shasum -a 256 Nexo-*-arm64.dmg`，Windows 用 PowerShell 运行 `Get-FileHash .\Nexo-*-x64.exe -Algorithm SHA256`，对照同版本的 SHA256SUMS 文件。校验和不代替发行者签名。
- 推送 `vX.Y.Z` 标签或在 [Nexo Desktop](https://github.com/JYC0903/Nexo/actions/workflows/nexo-desktop.yml) 手动运行仅打包，不替换预发布。标签构建使用指定版本。每次构建的 Actions 临时压缩包保留 7 天，单端构建失败时另一端的成功产物仍可下载。

## 构建与验收

两端复用仓库 Vite+、Node、pnpm 版本和冻结锁文件。GitHub Actions 固定依赖提交，升级时对照各 action 的官方版本、检查运行器架构，先在两个平台重跑。不要把本机配置、密钥、用户数据或安装包提交到 Git。

- **macOS**：在原生 arm64 上执行 [Swift / WebKit 打包脚本](../../packaging/macos/README.md)，安装包使用临时签名。脚本校验镜像，挂载只读副本，复制、卸载后验签并在一次性数据目录进行启动检查。
- **Windows**：在 Windows x64 使用 Rust MSVC 目标构建资源监视器，复用 [Electron 打包器](../../scripts/build-desktop-artifact.ts) 和 NSIS，使用 Nexo 应用标识和独立默认数据目录，不带 WSL 后端。安装程序引导器的位数不代表内部应用的架构。执行打包器的原生模块检查后，工作流另检查 EXE 文件头。需在 Windows 实机验证安装、启动、重启后数据保留、退出和卸载。
- 两端使用项目品牌资源，附带项目许可与第三方声明。测试包不使用 Apple Developer ID、Apple 公证或 Windows 代码签名；系统可能提示来源未验证。分发正式版前仍需核对许可、签名和升级路径。
