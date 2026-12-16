# Nexo 本地测试版（Apple Silicon）

与上游 Electron 打包流程分开。使用 Swift 6、AppKit 和系统 WebKit 的独立窗口，在应用内附带项目指定版本的 Node.js、Web 及本地服务。要求 macOS 14 或更高版本。此包仅供本机验证，没有 Developer ID 签名、公证、自动更新或 Electron 专用桥接。各 Agent 的 CLI 和授权仍由用户在目标机配置。

在已安装项目依赖的 arm64 Mac 上使用项目规定的 Node 官方发行包（含 LICENSE）、Command Line Tools、Python 3 和 dmgbuild 1.6.7。将 dmgbuild 安装到临时 Python 虚拟环境并激活，在仓库根目录执行：

    pnpm exec bash packaging/macos/build.sh

如已单独生成 apps/server/dist、apps/web/dist，可以加 --built。输出为 release/Nexo-<版本>-arm64.dmg。不会覆盖同名文件。打包只读取构建产物、仓库依赖、许可证和打包资源，不读取本机 Nexo 的账户或数据目录。请勿把带有私有部署配置的构建产物用于分发。

验证：hdiutil verify 后只读挂载，复制 Nexo.app 到临时目录，卸载镜像，校验 codesign --verify --deep --strict，执行复制件 Contents/MacOS/Nexo --nexo-smoke。测试模式使用随机本机端口、一次性数据目录和非持久化 WebKit，不调用模型。正常启动仅监听 127.0.0.1:15773，与原启动器共用 ~/Library/Application Support/Nexo/daily；请先完全退掉旧版。旧浏览器中的界面偏好不会自动迁移到 WebKit。
