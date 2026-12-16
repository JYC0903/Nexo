# Nexo 图标

以本机 Nexo 启动器的白色 N 和青绿色节点为原型，矢量母版为 `prod/logo.svg`。背景色、圆角及各平台留白见 `scripts/lib/nexo-icons.ts`。正式版为深蓝色，开发版偏青，预览版偏紫，三者使用同一字形。

在仓库根目录使用项目内的 sharp 及 ICO 编码器，无需安装 Xcode 即可生成桌面和 Web 位图：

- `pnpm run icons:export`：更新三个 Icon Composer 项目的字形，以及 macOS、Linux、Windows、iOS、Web、文档站和展示页的图标。
- `pnpm run icons:check`：重新渲染并比对上述文件，不写盘。
- `pnpm run icons:export:android`：另行更新 Android 自适应图标的前景、单色遮罩及背景。

macOS 使用透明安全边距；iOS 和 Apple Touch 使用不透明方形；站点图标和 Windows 多尺寸 ICO 自带圆角。DMG 背景位于 `apps/desktop/resources/dmg`。内嵌字标、通知、原生小组件和安装背景有单独的适配版本，调整轮廓时应一并复核。文件名中的 blueprint、black 等是既有构建接口，不代表旧图形。
