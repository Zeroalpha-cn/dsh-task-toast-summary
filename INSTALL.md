# 安装 dsh-task-toast-summary 1.2.1

面向 **DeepSeek Harness 官方桌面版（Windows）**，兼容 DSH `0.3.0-rc.4` 系列与 `0.4.0-rc.1` 起的 `0.4` 版本（包含 `0.4.0-rc.2`）。不需要管理员权限，也不需要联网。

## 先看：避免“包不可用 / cannot resolve profile bundle”

- 这个压缩包解开后的**最外层目录必须叫 `dsh-task-toast-summary`**。不要把它改名成带版本号的 `dsh-task-toast-summary-1.0.3`。
- 不要把解压目录放进 `%USERPROFILE%\.dsh\profiles\desktop`，尤其不要放在里面的 `DownLoad` 文件夹。那里是 DSH 的配置目录，不是插件源码目录。
- 安装后 DSH 的插件标识是 `dsh-task-toast-summary`，不是 `dsh-task-toast-summary-1.0.3`。
- 不要在插件页输入压缩包的路径。要先用资源管理器解压，再把**解压后的目录**交给安装器。

> 如果看到报错：`cannot resolve profile bundle "dsh-task-toast-summary-1.0.3"`，说明之前把带版本号的文件夹名登记成了包名。请先在 DSH 插件页卸载那条异常的 `dsh-task-toast-summary-1.0.3`，再按本页重新安装新版。

## 最简单的安装方法

1. **完全退出 DSH 桌面版**（托盘图标也要退出）。
2. 把 `dsh-task-toast-summary-1.2.1.zip` 解压到一个固定且不会被清理的位置，例如：`C:\DSHPlugins\dsh-task-toast-summary`。解压后该目录里应直接看到 `package.json`、`install.cmd` 和 `lib`。
3. 双击解压目录里的 **`install.cmd`**。它会调用 DSH 的官方命令，把当前目录作为本地插件登记到 desktop profile。
4. 脚本结束后重新打开 DSH 桌面版，在「插件」里确认出现 `dsh-task-toast-summary`，且不再显示「包不可用」。

## 如果双击安装脚本失败

如果提示找不到 `dsh`，直接在 PowerShell 里使用 DSH 自带的命令（把解压路径换成你自己的）：

```powershell
& "C:\Program Files (x86)\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add "C:\DSHPlugins\dsh-task-toast-summary"
```

桌面版实际安装目录不同时，使用该安装目录下的 `resources\runtime\cli\bin\dsh.cmd`；也可以在 DSH 菜单「应用 → 管理 dsh 命令…」注册 `dsh` 命令后再运行：

```powershell
dsh plugin --profile desktop add "C:\DSHPlugins\dsh-task-toast-summary"
```

成功后彻底退出并重新打开 DSH。

## 验证

- 插件页应显示 `dsh-task-toast-summary-1.2.1`（标识仍是 `dsh-task-toast-summary`），状态正常。
- 让 DSH 完成一个小任务，右下角应出现「DSH 任务提醒」；点击通知应打开产生该通知的会话。
- 在解压目录里也可以运行 `node tools/send-test-toast.mjs "测试一下"` 发一条测试通知。
- 如果系统通知被关闭，到 Windows「设置 → 系统 → 通知」允许「DSH 任务提醒」。
- 全屏小卡片默认关闭；需要时在 profile 的 `cordis.patch.yml` 中给该插件加 `fullscreenOverlay: true`，再重启 DSH。它适用于无边框／窗口全屏，真正独占全屏时改为退出后补通知。
- 运行 `node tools/smoke.mjs` 可做离线检查；`tools/verify-overlay.ps1` 可短暂显示测试卡片并检查不抢焦点、鼠标穿透（见 README 自测）。

## 常见问题

- **检查插件是否已经登记**：运行 `dsh plugin --profile desktop list`，或看 DSH 插件页。
- **卸载异常条目**：优先在 DSH 插件页对 `dsh-task-toast-summary-1.0.3` 点「卸载」。命令行可运行 `dsh plugin --profile desktop remove dsh-task-toast-summary-1.0.3`。
- **通知没有文字/听不到等系统问题**：查看 `%USERPROFILE%\.dsh\dsh-task-toast-summary\log.ndjson`。
- **点击提醒只聚焦、不切换会话**：确认加载的是本版 Client 模块，并刷新或完全重启 DSH。本版会先确认导航成功再消费令牌；如果仍未跳转，请查看 `%USERPROFILE%\.dsh\dsh-task-toast-summary\log.ndjson` 里是否有 `navigation failed`、`navigation opened`，以及 `launcher.log` 中协议/入队是否成功。正常已使用的旧通知再次点击本来就只能聚焦。

## 它会改动什么

- `%USERPROFILE%\.dsh\profiles\desktop`：通过 DSH 官方插件机制登记本地插件链接。
- `%USERPROFILE%\.dsh\dsh-task-toast-summary\`：日志、通知暂存、点击处理器副本、逐次点击队列、启动器日志与 24 小时内的导航令牌记录（原始令牌不落盘，仅保存摘要；待处理点击文件含令牌）。
- 当前用户注册表中的通知署名与自定义点击协议。
- 开启全屏小卡片后，会有一个只读的前台窗口状态探测 PowerShell 进程（约 0.7 秒一次）和一个短时绘制卡片的小窗口进程；它们不注入、不附加游戏进程，不抢焦点、不模拟键鼠或向游戏发送消息。
- 不联网、不写系统目录、不需要管理员权限，也不修改审批或回答结果。

## 卸载

```powershell
dsh plugin --profile desktop remove dsh-task-toast-summary
```

重启 DSH。协议键、通知署名注册表项和 `%USERPROFILE%\.dsh\dsh-task-toast-summary\` 不会自动删除，详细清理方法见 README.md。
