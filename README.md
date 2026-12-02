# RedLink（拾光室适配版）

桌面 Obsidian 插件，插件 ID 为 `redlink-shiguang`。此适配版获取小红书收藏，按批将 Markdown 和必要媒体保存到 Vault。配套的 [狐の林间拾光室](https://github.com/chenxilu935-art/fox-shiguang) 负责浏览和整理已保存的收藏。两者通过 Vault 文件协作。

## 安装与使用

1. 从 [1.5.3 设置入口修复预发布](https://github.com/chenxilu935-art/redlink-shiguang/releases/tag/v1.5.3) 下载安装 ZIP。解压到目标 Vault 的 `.obsidian/plugins/redlink-shiguang/`，在桌面 Obsidian 的「第三方插件」中启用。更新时保留原有 `data.json`。此预发布通过模拟测试，实际窗口显示待验证。
2. 点击插件齿轮进入原生设置，也可从命令面板运行「登录小红书」和「获取新收藏（最多20篇）」。
3. 收藏写入 `小红书raw/RedNote/Inbox`，本地媒体使用 `小红书raw/RedNote/Cache`。打开 Inbox 或 Bookmarks 中的文章后，可用「补取当前文章的媒体」获取待下载内容。

## 源码与验证

构建和模拟测试使用 Node.js，无需额外 npm 依赖。在仓库根目录运行：

```sh
node redlink-shiguang/build.cjs
node --check redlink-shiguang/main.js
node --test tests/test-stage1.cjs tests/test-stage2.cjs tests/test-settings.cjs
```

`redlink/main.js` 是此版本构建锁定的 RedLink 选择性收录开发基线。构建脚本先校验该文件的哈希，再将拾光室适配代码打包为 `redlink-shiguang/main.js`。测试使用虚构文章和内存 Vault。

## 来源与许可证

适配自 [RedLink](https://github.com/boaleiyt/redlink)（laosaozi），其上游为 [XHS Sync / xhs2obsidian](https://github.com/ytf606/xhs2obsidian)（ytf606）。保留两份 MIT 许可证。[RedLink 许可证](LICENSE) · [XHS Sync 许可证](LICENSE-xhs2obsidian)
