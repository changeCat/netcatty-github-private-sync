# Netcatty · GitHub 私有仓库同步

插件接入 Netcatty 的「云同步」，可跨设备同步主机、分组、代码片段、笔记及宿主纳入云同步的其他数据。Netcatty 负责加密、解密和合并。插件只传输加密后的数据包，单包上限为 2 MiB。

## 安装与首次同步

1. 在 GitHub 建立一个私有仓库。创建时勾选添加 README，使目标分支已有一次提交。
2. 为此仓库创建 fine-grained personal access token。Repository access 选择该仓库，Repository permissions 中给 Contents 设置 Read and write。目标分支需要允许令牌直接提交。
3. 在每台设备的 Netcatty「设置 → 插件」中本地导入 `.ncpkg` 并启用。首次连接时，允许插件使用 GitHub API 网络权限和它自己的同步令牌。
4. 在已有数据的设备上打开「设置 → 云同步」，设置或解锁同步主密码，选择「GitHub 私有仓库」。在连接配置框填入下列 JSON，替换仓库名与令牌，然后点同步。

```json
{
  "repository": "your-name/netcatty-data",
  "token": "替换为该仓库的令牌",
  "historyLimit": 3
}
```

5. 在另一台设备连接同一仓库，使用相同的同步主密码。首次以云端数据初始化时，在 Netcatty 的同步策略中选择「优先云端」后同步。第二台设备可省略 `historyLimit`，这样会沿用仓库的保留数量。两台设备可以各用一个只授权该仓库的令牌。

可选字段 `branch` 指定已有分支，省略时使用 GitHub 返回的默认分支。数据放在该分支的 `.netcatty-sync-v1/` 下。令牌由 Netcatty 保存到本机凭据存储，每次网络请求使用一次性凭据引用。

## 历史版本与恢复

- 新仓库默认保留 **当前版本 + 最近 3 个历史版本**。第 5 份不同的加密数据写入后，恢复列表包含第 4、3、2 份，当前版本为第 5 份。
- 在云同步的连接设置里编辑 `historyLimit`，可填 0 至 30 的整数。0 表示仅保留当前版本。设置在下次插件成功写入时生效。其他设备省略该字段即可继承。多台设备都显式填写时，以最近一次成功写入的配置为准。
- 打开命令面板，执行「GitHub 私有仓库：恢复历史版本」，按时间选择快照并确认。操作会把所选快照设为仓库当前版本。恢复前的当前版本也按保留数量进入历史。
- 若要把恢复结果应用到设备，先暂停各设备的自动同步，用原同步主密码解锁，在云同步中选择「优先云端」并同步。核对本机数据后再恢复原同步策略和自动同步。插件命令本身只修改仓库中的当前版本。
- 保留数量控制分支当前目录中的快照和插件恢复列表。GitHub 的旧提交仍可能包含更早的加密数据。断开连接可保留仓库内容；通过宿主明确删除远端对象会移除当前目录中的快照。
- 两台设备同时提交时，只有从当前分支头创建的提交可生效。遇到版本冲突时重新同步，让 Netcatty 读取最新版本后再处理。

## 开发与构建

使用 Node.js 22 或更高版本、npm 和 Git。在仓库根目录执行以下命令。子模块固定了 Netcatty 官方插件 SDK、打包 CLI 和 RPC 测试所用的宿主源码版本。

```sh
git submodule update --init
npm ci --ignore-scripts
npm test
npm run pack:release
```

源码在 `src/`，打包脚本在 `scripts/`，同步与发布版本测试在 `tests/`。安装包输出到 `dist/netcatty-github-private-sync-<版本>.ncpkg`。打包脚本调用 Netcatty 官方 CLI 库生成并重新校验安装包。运行插件所需的 SDK 由桌面客户端提供。

## GitHub 自动打包

每次推送分支，GitHub Actions 检出固定版本的工具链、运行全部测试、构建并校验安装包。各分支的构建产物可在对应 Actions 运行的 Artifacts 中下载。推送到 `main` 还会创建版本标签并将同一个安装包发布到 GitHub Releases。

首次主分支发布使用 `package.json` 中的版本（初始为 `1.0.0`），后续推送自动递增补丁号。重新运行已发布提交会沿用原标签。如需新的主版本或次版本，可将 `package.json` 的版本提高到目标版本。打包时会将发布版本写入安装包的插件清单。

Release 使用工作流自带的 `GITHUB_TOKEN`。同步数据用的私库令牌仅在 Netcatty 客户端配置。公开的插件代码仓库发布后，可以在 Netcatty 的「从 GitHub 安装」中输入插件仓库地址；存放个人同步数据的仓库仍须为私有。

[Netcatty 同步接口说明](https://github.com/binaricat/Netcatty/blob/32ce54b4b5eac6d1bbb8c528727d6381599a511b/docs/plugin-platform/sync-providers.md) · [GitHub 细粒度令牌](https://github.com/settings/personal-access-tokens/new)
