# Netcatty · GitHub Gist 同步

在多台设备之间同步 Netcatty 的加密数据。每个账户可以选择一个专用的 Secret Gist。插件默认保留当前版本和最近 3 个历史版本，单个加密快照上限为 2 MiB。

## 安装与首次配置

1. 在 Netcatty 打开 **设置 → 插件 → 从 GitHub 安装**，填入 `https://github.com/changeCat/netcatty-github-private-sync`。点击「下载并审查」后安装并启用 **GitHub Gist 同步**。也可以从 [Releases](https://github.com/changeCat/netcatty-github-private-sync/releases/latest) 下载 `.ncpkg` 后本地导入。
2. 用存储数据的 GitHub 账号打开 [新建 Gist](https://gist.github.com/)。文件名填 `netcatty-init.txt`，文件内容填 `Netcatty`，点击 **Create secret gist**。复制浏览器地址栏中的 Gist 链接。
3. 使用同一账号[创建 personal access token (classic)](https://github.com/settings/tokens/new)，勾选 **gist**。
4. 在 **设置 → 插件 → GitHub Gist 同步** 打开设置齿轮。将链接粘贴到 **Gist 地址或 ID**，将令牌粘贴到 **GitHub 令牌**，按需调整 **保留的历史版本数**（默认 3）。令牌使用密码框输入，由宿主安全保存。
5. 在已有数据的设备上打开 **设置 → 云同步**，设置或解锁同步主密码，连接 **GitHub Gist（历史版本）** 后执行首次同步。后续更换 Gist 或令牌时，先断开连接，再修改表单并重新连接。
6. 第二台设备使用同一 Gist 和同步主密码。仅需初始化本机时，选择「优先云端」。如果本机也有需要保留的改动，选择「智能合并（不传播删除）」。首次读取已有云端内容前，通过下方命令确认版本，再执行同步。

Secret Gist 不会公开列出，但任何拿到链接的人都可以读取其内容。Netcatty 在本机加密数据，插件向 Gist 写入密文。GitHub 令牌由客户端保存，网络认证使用宿主的凭据租约。[GitHub 关于 Secret Gist 的说明](https://docs.github.com/en/get-started/writing-on-github/editing-and-sharing-content-with-gists/creating-gists)

## 换设备时如何避免覆盖

例如 B 上次同步的是第 1 版，之后 A 上传了第 2 版。B 离线改了配置，即使隔天才上传，本机记录仍是第 1 版。此时插件暂停该 Gist 的读写，云端保持第 2 版，本机可以先保留自己的编辑。这个判断使用版本标识，每台设备独立保存，重启后仍有效。

1. 在 **设置 → 云同步** 先选同步策略。两边各有修改时，可选 **智能合并（不传播删除）**。如果只想用云端初始化本机，可选 **优先云端**。启用了自动同步时，先选好策略再确认版本。
2. 打开 Netcatty 命令面板，运行 **GitHub Gist：查看并确认云端版本**。窗口中显示 Gist、快照时间和版本标识。点击 **暂缓同步** 保持暂停，或点击 **允许同步此版本** 后再执行同步。
3. 确认只对所见版本生效。若其他设备再次上传，需重新确认。插件只能看到加密快照，无法判断本机是否编辑过，因此单纯下载其他设备的新版本也会提示。具体配置的合并、冲突处理和应用由 Netcatty 按所选策略执行。

## 历史版本

- 表单可设置 0–30 个历史版本，0 表示插件只保留当前版本。调整后重新连接，下次写入时生效。若多台设备设置了不同数量，按写入设备的设置保留。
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
