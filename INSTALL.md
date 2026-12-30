# 安装与卸载

验收范围见 [PROGRESS.md](./PROGRESS.md)，尚未覆盖的行为见 [ROADMAP.md](./ROADMAP.md)。

## 安装发布包

要求本地 DSH `0.4.0-rc.1`、Node.js ≥`24.9.0` 和系统 OpenSSH。在 DSH 插件管理界面添加：

```text
https://github.com/Castleeee/dsh-remote-hosts/releases/download/v0.0.9/dsh-remote-hosts-0.0.9.tgz
```

也可以在 [Releases](https://github.com/Castleeee/dsh-remote-hosts/releases) 下载 `.tgz` 文件和 `SHA256SUMS`，核对校验值后安装本地文件。安装包包含已构建的客户端，运行依赖由包管理器安装。Desktop profile 通过桌面应用的插件管理界面操作。

`main` 每次推送会运行基础测试、构建并发布当前版本；同版本 Release 更新到最新提交。集成测试覆盖情况和剩余限制见 [PROGRESS.md](./PROGRESS.md)。

## 从源码构建

```sh
git clone https://github.com/Castleeee/dsh-remote-hosts.git
cd dsh-remote-hosts
npm ci --legacy-peer-deps --ignore-scripts
npm test
npm run pack:release
```

插件包中的 `client/client.js` 是构建产物。修改客户端源码后重新构建；安装 `dist-pack/dsh-remote-hosts-0.0.9.tgz`。`SHA256SUMS` 和对应发布说明也保存在该目录。

## 安装到目标 profile

发布包安装完成后，通过官方 bundle 安装流程注册 Host 插件及 Client 插件。开发时也可以在目标 DSH 的插件管理界面添加本地源码目录：

```text
link:/absolute/path/to/dsh-remote-hosts
```

开发目录的依赖版本需要与 Host 相符，升级 DSH 后先核对 [B-INTEGRATION.md](./B-INTEGRATION.md) 中的兼容接口。重启目标 profile 后，应出现“机器管理”。默认 gateway 端口由系统分配；客户端调试接口 `window.__DSH_REMOTE_HOSTS__.snapshot().gateway` 返回实际地址，其 `/status` 应返回 `running:true`。

不同 profile 分别使用自己的 `DSH_HOME` 和机器配置。机器的本地转发端口必须空闲；指定固定 gateway 端口时，各 profile 应使用不同端口。

机器管理直接读取 `~/.ssh/config`，选择机器即可连接。添加新机器输入 `ssh root@host -p 22` 或 `root@host -p22`。密码、密钥口令和指纹确认按实际 SSH 请求显示。已有目标版本 `0.4.0-rc.1` 的服务复用原来的端口、会话和模型配置，缺少认证信息时输入其启动 URL。远端缺少 DSH 或启动所需运行环境时，先显示安装确认：DSH `0.4.0-rc.1`，以及按需补装的 Node.js `24.20.0`（含 npm）。确认前只检查环境；确认前拒绝或关闭窗口后不安装、不建立 DSH 连接。确认后显示“安装中…”和取消安装的 `×` 按钮，关闭管理窗口或浏览器仍会继续安装；重新打开可恢复查看和取消。后台执行需要保持本地 DSH 运行。远端模型凭据在远端 DSH 中配置。

远端 DSH 低于目标版本时，连接前显示“升级确认”：当前版本、目标版本、程序目录和保留的 `DSH_HOME`。点“升级并连接”后才会下载官方目标版本；下载阶段显示“升级 DSH 中…”和取消按钮，关闭窗口后继续在后台执行。安装包准备好后才停止插件托管的旧服务、切换版本、用原 `DSH_HOME` 重启并连接。点“暂不升级”不会修改远端。升级需要远端已有 Node.js ≥`24.9.0` 和 npm；多个运行服务或非插件托管的运行服务不会被自动停止，会提示先手动处理。升级后的会话和配置保留在原来的 `DSH_HOME`。

远端工作区行悬停后可新建会话或移除工作区。移除会显示确认框，只取消远端工作区注册，保留文件夹和会话，并把会话移到“未分组”；目录已不存在时仍可移除。会话面板的环境信息使用远端工作区环境和远端目录检查，不会把远端路径拿到本机判断。

远端会话使用远端 DSH 的模型目录和凭据，插件不会复制本机 API Key。远端没有可用模型时输入框显示“请选择模型”，已有消息会保留失败原因；需要先在远端 DSH 的模型设置中配置提供方和凭据。

## 安装异常

已有环境的发现检查 PATH、NVM、插件目录和 Linux 上当前用户、相同 HOME 的 DSH 进程。发现运行中的 Web 服务后复用原服务；无法从保存状态或进程的普通日志取得认证信息时，需要输入该服务启动时显示的完整 URL。输入内容作为认证凭据处理，不出现在管理响应中。已有服务的 Node.js 保持原版本；仅需要启动服务时检查 Node.js ≥`24.9.0`。启动已有 DSH 无需 npm，升级已有 DSH 需要 npm。自定义且没有运行、也未加入 PATH/NVM 的安装，需要先将 `dsh` 和 Node.js 加入 SSH 可用的 PATH，或启动原来的 `dsh web` 服务。已有 DSH `0.4.0-rc.1` 直接连接；更低版本显示升级确认；更高或无法识别的版本明确报错。自动升级只会在单个服务位于插件管理的 `~/.local/share/dsh-remote-hosts/app` 时停止该服务；其他运行环境保留不动并提示先手动处理。

保留官方插件管理器返回的准确错误。依赖锁文件发生错误时，先备份该 profile 的 `package.json`、锁文件与配置，再使用其包管理器处理。不要直接编辑锁文件。安装失败的原因以当前执行结果为准。

## 禁用或卸载

通过官方插件管理器禁用或移除 `dsh-remote-hosts` bundle，重启目标 profile。gateway 与插件创建的 SSH 进程应停止，机器分组应消失，本地会话可继续使用。

机器配置保留在 `$DSH_HOME/remote-hosts.json`；需要删除保存的机器与 token 时，可以删除这个文件。远端 DSH 的会话和凭据不受卸载影响。

## 验证

- 机器管理与 VS Code 共用配置；可读取列表、添加 SSH 命令、连接和取消认证。
- 展开机器后显示真实远程工作区和会话。
- 新建远程会话出现可输入的原生 composer，模型目录对应远端。
- 本地与远端切换正常，审批、停止、队列、附件分别到达对应机器。
- 禁用后端口释放，没有插件创建的 SSH 进程残留。
