# Netcatty · GitHub Gist 同步

在多台设备之间同步 Netcatty 的加密数据。每个账户可以选择一个专用的 Secret Gist。插件默认保留当前版本和最近 3 个历史版本，单个加密快照上限为 2 MiB。

## 安装与首次配置

1. 在 Netcatty 打开 **设置 → 插件 → 从 GitHub 安装**，填入 `https://github.com/changeCat/netcatty-github-private-sync`。点击「下载并审查」后安装并启用 **GitHub Gist 同步**。也可以从 [Releases](https://github.com/changeCat/netcatty-github-private-sync/releases/latest) 下载 `.ncpkg` 后本地导入。
2. 用存储数据的 GitHub 账号打开 [新建 Gist](https://gist.github.com/)。文件名填 `netcatty-init.txt`，文件内容填 `Netcatty`，点击 **Create secret gist**。复制浏览器地址栏中的 Gist 链接。
3. 使用同一账号[创建 personal access token (classic)](https://github.com/settings/tokens/new)，勾选 **gist**。令牌仅填写在各设备的 Netcatty 连接窗口。
4. 在已有数据的设备上打开 **设置 → 云同步**，设置或解锁同步主密码。找到插件提供的 **GitHub Gist（历史版本）**，点击连接，在 JSON 配置框填写下面的内容，再执行同步。

```json
{
  "gistId": "https://gist.github.com/你的用户名/你的GistID",
  "token": "填写具有 gist 权限的令牌",
  "historyLimit": 3
}
```

`gistId` 同时支持完整链接和 32 位十六进制 ID。第二台设备安装插件后，连接同一 Gist，使用相同的同步主密码。如果要用云端快照初始化，在首次同步前选择「优先云端」。第二台设备可以使用同一 GitHub 账号的另一枚令牌。

Secret Gist 不会公开列出，但任何拿到链接的人都可以读取其内容。Netcatty 在本机加密数据，插件向 Gist 写入密文。GitHub 令牌由客户端保存，网络认证使用宿主的凭据租约。[GitHub 关于 Secret Gist 的说明](https://docs.github.com/en/get-started/writing-on-github/editing-and-sharing-content-with-gists/creating-gists)

## 历史版本

- `historyLimit` 支持 0–30。新 Gist 默认保留 3 个旧版本，0 表示仅在插件中保留当前版本。保留数量随下一次写入保存，其他设备省略该字段即可沿用 Gist 中的设置。
- 在 Netcatty 命令面板执行 **GitHub Gist：恢复历史版本**，选择时间并确认。该命令将所选快照设为云端当前版本。要应用到本机，先暂停设备的自动同步，恢复后选择「优先云端」执行同步并核对数据。
- 恢复列表按密文快照去重。GitHub 自身的 Gist 修订历史仍可能包含更早的加密数据。
- 插件逐块传输密文，所有分块写入后才提交新的当前版本。并发写入发生冲突时请重新同步。中断后重试相同密文可复用已提交的分块。

## 本地开发与发布

使用 Node.js 22 或更高版本、npm 和 Git。在仓库根目录执行：

```sh
git submodule update --init
npm ci --ignore-scripts
npm test
npm run pack:release
```

源码位于 `src/`，测试位于 `tests/`，官方打包工具使用子模块固定的 Netcatty 版本。安装包输出到 `dist/netcatty-gist-sync-<版本>.ncpkg`。

推送到分支会触发 GitHub Actions 测试和打包。推送到 `main` 还会发布同一份安装包到 GitHub Releases。测试使用临时 Git 仓库的真实 `receive-pack`、模拟的 Gist API 和上游插件运行时。
