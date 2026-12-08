# RedLink（拾光室适配版）

桌面 Obsidian 插件，插件 ID 为 `redlink-shiguang`。此适配版获取小红书收藏，按批将 Markdown 和必要媒体保存到 Vault。配套的 [狐の林间拾光室](https://github.com/chenxilu935-art/fox-shiguang) 负责浏览和整理已保存的收藏。两者通过 Vault 文件协作。

## 安装与使用

1. 从 [1.6.2 专辑目录分页修复预发布](https://github.com/chenxilu935-art/redlink-shiguang/releases/tag/v1.6.2) 下载安装 ZIP。解压到目标 Vault 的 `.obsidian/plugins/redlink-shiguang/`，在桌面 Obsidian 的「第三方插件」中启用。更新时保留原有 `data.json`。
2. 点击插件齿轮进入原生设置，也可从命令面板运行「登录小红书」和「获取新收藏（最多20篇）」。
3. 收藏写入 `小红书raw/RedNote/Inbox`，本地媒体使用 `小红书raw/RedNote/Cache`。打开 Inbox 或 Bookmarks 中的文章后，可用「补取当前文章的媒体」获取待下载内容。

## 源码与验证

构建和模拟测试使用 Node.js，无需额外 npm 依赖。在仓库根目录运行：

```sh
node redlink-shiguang/build.cjs
node --check redlink-shiguang/main.js
node --test tests/test-*.cjs
```

`redlink/main.js` 是此版本构建锁定的 RedLink 选择性收录开发基线。构建脚本先校验该文件的哈希，再将拾光室适配代码打包为 `redlink-shiguang/main.js`。测试使用虚构文章和内存 Vault。

## 来源与许可证

适配自 [RedLink](https://github.com/boaleiyt/redlink)（laosaozi），其上游为 [XHS Sync / xhs2obsidian](https://github.com/ytf606/xhs2obsidian)（ytf606）。保留两份 MIT 许可证。[RedLink 许可证](LICENSE) · [XHS Sync 许可证](LICENSE-xhs2obsidian)

## 原生收藏专辑

设置页先「刷新收藏专辑列表」，再选择目标并「同步完整专辑」。目录刷新只读取专辑目录。普通收藏仍每批最多尝试 20 篇，专辑同步没有 20 篇或固定页数的总量上限。所有请求串行并沿用上游 30 秒间隔。可停止任务，已经落盘的文章会保留。

接口取自 [RedLink 固定版本源码](https://github.com/boaleiyt/redlink/blob/56f6dc1e343d55a28437ce6ab174acdd1aeeca2c/main.js) 的 `fetchBoards` 和 `fetchBoardNotes`。专辑 ID、名称及成员 ID 来自当前登录账号可访问的分页。上游未确认总数字段，因此 `remoteTotal` 为 `null`。目录返回有效专辑但缺少分页标记时，保留本页数据，索引顶层 `albumListComplete` 为 `false`，停止继续请求；明确返回结束标记后才为 `true`。成员分页仍需明确的结束证据。平台拒绝请求会单独报告，已有数据保留。

再次同步从首页检查成员和变化，以 Inbox、Bookmarks 和排除名单中的原帖 ID 去重。文章和标签沿用原文件，只下载新增文章。网络失败、失效登录或停止时记录已确认成员及进度；再次主动同步从首页重新分页，跳过已下载内容。暂时未返回的专辑会保留。完整成员遍历成功后更新成员快照，部分下载失败单独标记。

### 与 Fox Shiguang 的文件及调用契约

索引位于 `小红书raw/RedNote/albums.json`，只有 RedLink 写入。写入为同目录临时文件原子替换。基础格式为：

```json
{
  "schemaVersion": 1,
  "accountKey": "sha256:<用户ID的SHA-256>",
  "updatedAt": "<ISO时间>",
  "albums": [{
    "id": "<来源专辑ID>",
    "name": "<来源专辑名称>",
    "noteIds": ["<原帖ID>"],
    "remoteTotal": null,
    "membershipComplete": false,
    "lastSyncAt": null
  }]
}
```

`noteIds` 可以包含尚未下载的成员，同一原帖可以出现在多个专辑中。`membershipComplete` 表示本次全部可访问成员分页已遍历，与媒体是否已下载独立。`lastSyncAt` 在遍历和文章处理成功时更新。扩展字段 `syncState` 为 `running`、`interrupted`、`partial` 或 `complete`；`syncProgress` 保存检查、导入、跳过、失败和页数，`lastError` 保存固定错误提示。账号不匹配时保留旧索引并提示处理，不混合两个账号。

保留命令 `redlink-shiguang:login`、`redlink-shiguang:collect-new-favorites`，新增 `redlink-shiguang:sync-albums`。指定专辑使用 Workspace 事件：

```js
app.workspace.trigger('redlink-shiguang:sync-album-request', { albumId });
```

调用方先确认 RedLink 已启用，再发送仅含 `albumId` 的对象。目标须存在于已刷新的索引中；RedLink 校验、执行，并通过 Notice 展示进度。调用方读取索引即可获取持久状态，无需接触凭据。插件卸载后事件监听自动解除，停止后仍可从本地索引浏览已有数据。
