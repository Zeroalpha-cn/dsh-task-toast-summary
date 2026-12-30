# dsh-task-toast-summary

给 **DeepSeek Harness 桌面版** 加一个右下角通知：一轮任务跑完时，弹窗会告诉你**刚完成了什么**。有权限申请或问题仍在等你处理时，即使你正在别的应用里或看着别的会话，也会提醒。无边框／窗口全屏游戏进行时，还可以改用不抢焦点、鼠标穿透的静音小卡片（默认关闭）。

GitHub 仓库：<https://github.com/Zeroalpha-cn/dsh-task-toast-summary> · [下载 v1.2.1 安装包](https://github.com/Zeroalpha-cn/dsh-task-toast-summary/releases/download/v1.2.1/dsh-task-toast-summary-1.2.1.zip)

> **安装时请先看 [INSTALL.md](INSTALL.md)。** 解压后的目录应叫 `dsh-task-toast-summary`，不要放到 `.dsh\profiles\desktop` 里面，也不要给目录名加版本号。

## 弹窗长什么样

| 场景 | 通知标题（发送者） | 正文 |
| --- | --- | --- |
| 一轮任务完成 | DSH 任务提醒 | `已完成：<本轮最后一条回复的摘要>` |
| 模型等你选择 | DSH 任务提醒 | `需要你确认：<问题>` |
| 模型申请权限 | DSH 任务提醒 | `需要授权：<工具名> · <申请原因>` |

询问和授权采用**延迟确认**：请求到达后先等 `attentionGraceMs`（默认 1.5 秒）。期间已经回答、被自动处理、被取消或没有可用回答器，就不提醒；到时仍在等人工，才弹一次。每个请求最多一条提醒，不重复。

如果提问或授权提醒已经弹出，之后你在 DSH 会话界面里直接处理了这个请求（同意、拒绝、回答或取消），插件会自动收起**对应的那一条** Windows 横幅，并从操作中心移除；不需要再手动关通知，也不会误关仍在等待处理的其他提醒。这不是替你点击弹窗，也不会替你批准或回答，只是观察到请求已经结束后做清理。想恢复旧行为可在配置里设 `dismissResolvedAttention: false`。

例如：

> **DSH 任务提醒**  
> 已完成：已完成后端接入，并补齐了三个渠道的签名。

点**任意一条横幅**（任务完成、询问或授权），除了把 DSH 窗口拉到前台（最小化也会恢复；DSH 已完全退出时会启动它），还会直接打开产生这条提醒的那个会话。完成通知同样带有该会话的一次性导航令牌；询问/授权请求即使已经回答，回到原会话仍然有效。

导航采用**成功后才确认**的交接：Client 只在真正打开会话后确认并消费令牌。DSH 刚启动、会话列表尚未加载等暂时失败不会丢掉这次点击，会短时重试；Host 或插件重载后，24 小时内尚未使用的令牌仍保留。连续点击的通知分别排队，不会互相覆盖。Client 在页面可见时持续轮询，不要求 DSH 当时正好有输入焦点。若会话最终无法打开、令牌过期或已被使用，仍会保留“只把 DSH 拉到前台”的兜底。点击通知**只导航，不批准、不回答**。聚焦目标按注册时记录的 DSH 可执行文件匹配，不会因为浏览器或编辑器标题里也有 `DSH` 就误拉别的窗口。

升级到 `1.2.1` 之前已经弹出的通知只有旧 Host 内存里的令牌，升级或插件重载后无法补回；升级后新产生的通知才会使用持久令牌和确认交接。

子会话（`origin: subagent`）不提醒：DSH 当前把子代理的授权固定为自动拒绝，也不允许它直接向用户提问，所以这类后台工作不会产生可批准或可回答的人工请求。side conversation 和 rewind 会话仍是用户会话，会正常提醒。

同一个授权请求被重复投递时只提醒一次；同一个 step 内不同的授权请求会分别提醒，不会吞掉后续待办。

## 全屏游戏时

这个功能默认关闭，需要在配置里开启 `fullscreenOverlay: true`（见下）。

开启后，当前台窗口**覆盖所在显示器**（无边框窗口／窗口全屏游戏）时，任务完成、待处理提问或授权提醒不再走 Windows 横幅，而是显示在屏幕角落的一张小卡片里：

- 卡片不发声，默认显示 6 秒后自动消失，不提供点击按钮；鼠标点击会穿透到游戏窗口。
- 窗口不抢焦点、不进入任务栏或 Alt+Tab；插件不会向游戏进程发送消息、注入代码、模拟键鼠或把游戏切出全屏。
- 一次只显示一张；待处理提问／授权在 DSH 中处理完后，对应的卡片也会随之收起。
- 回到桌面后，如果小卡片显示过的提问／授权仍未处理，会再弹一次普通的 Windows 提醒，这次可以点击直达会话；已经提示过的任务完成不会重复提醒。

**真正的独占全屏下不会强行显示**：Windows 会隐藏其他桌面窗口，想在游戏上覆盖只能切出游戏或注入游戏，这两种做法都违背“不打断游戏”的要求。插件检测到独占 D3D 全屏时先把提醒记在内存队列里，退出独占全屏后再补发；如果此时是窗口全屏，就用上面的小卡片显示，回到普通桌面才用 Windows 通知。

边界：检测只看前台窗口是否铺满所在显示器，以及 Windows 报告的提示状态，不按游戏名称或进程名判断；锁屏、演示模式或无法判断时不会覆盖。某些游戏或反作弊即使处于无边框模式也可能隐藏外部置顶窗口，这种情况下卡片可能看不到，插件不会尝试绕过。小卡片只用于提醒，处理提问／授权仍需回到 DSH。

相关配置：`fullscreenOverlay`（默认 `false`）、`fullscreenOverlayMs`（2000–15000 毫秒，默认 `6000`）、`fullscreenOverlayCorner`（`top-right`、`top-left`、`bottom-right`、`bottom-left`，默认 `top-right`）。

## 安装

兼容 **DSH `0.3.0-rc.4` 系列与 `0.4.0-rc.1` 起的 `0.4` 版本（包含 `0.4.0-rc.2`）**。如果 DSH 升级后插件突然不弹窗、插件页显示版本不兼容，请更新到本版。

见压缩包里的 `INSTALL.md`。要点：装到 **desktop** profile，用桌面版自带的 dsh 命令：

```
dsh plugin --profile desktop add "<解压后的插件目录>"
```

装完**完全退出并重启 DSH 桌面板**（托盘图标也要退出）。

## 配置

在 profile 的 `cordis.patch.yml` 里改这一行的 `config`，改完重启 DSH：

```yaml
- id: dsh-task-toast-summary
  name: 'dsh-task-toast-summary'
  config:
    enabled: true
    notifyOnTurnEnd: true
    notifyOnQuestion: true
    notifyOnApproval: true
    suppressTurnEndAfterAsk: false
    summaryChars: 80
    attentionGraceMs: 1500
    completionDuration: short
    attentionDuration: long
    completionSound: default
    attentionSound: reminder
    dismissResolvedAttention: true
    fullscreenOverlay: false
    fullscreenOverlayMs: 6000
    fullscreenOverlayCorner: top-right
```

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `notifyOnTurnEnd` | `true` | 任务完成提醒 |
| `notifyOnQuestion` | `true` | 问题仍等待人工处理时提醒一次 |
| `notifyOnApproval` | `true` | 权限申请仍等待人工处理时提醒一次 |
| `suppressTurnEndAfterAsk` | `false` | `true` 表示本轮实际弹过询问/授权提醒后，不再弹该轮完成通知；很快被回答、没有实际提醒的请求不抑制完成通知 |
| `attentionGraceMs` | `1500` | 等待多久仍无人处理才提醒，范围 0–10000 毫秒；`0` 表示请求仍未完成就尽快提醒 |
| `completionDuration` | `short` | 完成通知的显示时长：`short`（系统默认短时）或 `long`（Windows 的 `long` 通常约 25 秒） |
| `attentionDuration` | `long` | 提问/授权提醒的显示时长，取值同上；默认比完成通知停留更久 |
| `completionSound` | `default` | 完成通知的提示音：`default`、`im`、`mail`、`reminder`、`sms` 或 `silent`（静音） |
| `attentionSound` | `reminder` | 提问/授权提醒的提示音，取值同上；默认用 Reminder 提示音与完成通知区分 |
| `dismissResolvedAttention` | `true` | 提问/授权请求在 DSH 界面中处理完后，自动关闭对应提醒并从操作中心移除；`false` 保留旧行为。只影响已经弹出且对应请求的提醒 |
| `fullscreenOverlay` | `false` | 在无边框／窗口全屏前台时，用不抢焦点、鼠标穿透的静音小卡片代替 Windows 通知；独占全屏或普通桌面仍按原逻辑提醒。只影响 Windows |
| `fullscreenOverlayMs` | `6000` | 全屏小卡片的显示时长，范围 2000–15000 毫秒，到点自动消失 |
| `fullscreenOverlayCorner` | `top-right` | 全屏小卡片出现的角落：`top-right`、`top-left`、`bottom-right` 或 `bottom-left` |
| `summaryChars` | `80` | 摘要最多多少字（20–180） |
| `detailChars` | `60` | 问题、工具名及申请原因合计最多多少字（20–180） |
| `title` | `DSH 任务提醒` | 通知发送者显示名 |
| `focusOnClick` | `true` | 点任意横幅拉起 DSH（完全退出时会启动它），并尝试直达产生这条提醒的会话；导航最终失败时仍只聚焦 |
| `registerAppId` | `true` | 注册通知署名，避免显示成 Windows PowerShell |
| `appId` | `Dsh.TaskToastSummary.Notify` | 通知署名 ID |
| `icon` | `''` | 自定义图标路径，留空自动找 DSH 图标 |
| `timeoutMs` / `maxConcurrent` / `log` / `probe` | `15000` / `3` / `true` / `false` | 普通一次性通知的进程超时、并发上限，以及诊断日志、事件探针；等待被收起或处理的提醒使用自己的常驻助手，不占普通通知的并发名额 |

声音和时长都由 Windows 弹窗自身播放/控制：`silent` 只静音该条通知，不是全局静音；如果系统通知声音被关闭，仍以系统设置为准。`long` 具体停留时间也受系统通知设置影响。

## 摘要是怎么来的

取**同一轮里最后一条 assistant 消息的正文 text 块**，压成一行、截到 `summaryChars` 字。每条 assistant 消息都会更新摘要；最后一条只有工具调用或空正文时，显示“本轮没有文字回复”，不会沿用前面过程中的临时文字。不猜任务标题，也不把思考过程或工具调用塞进通知。

这是诚实边界：DSH 的会话事件里没有独立的“任务标题”字段，所以弹的是**模型自己的完成回复**，不是凭空编出来的任务名。

## 自测

```bash
node tools/smoke.mjs                 # 离线测试，不弹窗、不写注册表
npm run test:launcher                # Windows 启动器集成测试，只使用临时 HKCU 测试键
node tools/send-test-toast.mjs "测试" # 走插件自己的链路真弹一条
node tools/send-test-toast.mjs "待处理提醒" --duration long --sound reminder
```

需要真实桌面检查全屏小卡片时，可用自带验证脚本；它会短暂显示卡片，并检查前台窗口是否保持不变、窗口是否带不激活和鼠标穿透样式（不会向任何窗口发送输入）：

```powershell
& "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -File .\tools\verify-overlay.ps1 -DurationMs 2500
```

真实弹窗测试若在 DSH 提供的终端环境中运行，会用 `DSH_NODE_EXECUTABLE` 保持点击目标正确；普通终端没有该信息时只发通知、不改点击协议。也可用 `DSH_TASK_TOAST_SUMMARY_TARGET` 显式指定 DSH 桌面版的可执行文件。

## 权限与改动

- 在 `%USERPROFILE%\.dsh\dsh-task-toast-summary\` 写诊断日志、通知暂存、点击处理器副本、逐次点击的队列文件、启动器日志，以及 24 小时内的导航令牌记录。令牌记录只存 SHA-256 摘要、目标会话、类型和过期时间，不存原始令牌；待处理点击文件只含该条随机令牌，成功导航或过期后删除。
- 在 `HKCU\Software\Classes\AppUserModelId\Dsh.TaskToastSummary.Notify` 写显示名和图标，让通知署名不是 PowerShell。
- 在 `HKCU\Software\Classes\dsh-task-toast-summary` 注册点击协议，实现点横幅拉起窗口；DSH 已完全退出时会由已注册的桌面版可执行文件启动一次。正在运行的 DSH 不会被重复启动。
- 普通通知每次启动一个 `powershell.exe`（约 1 秒）并退出，最多 3 个并发；可自动收起的提问/授权提醒会保留一个轻量 PowerShell 助手，持有该条 `ToastNotification` 直到请求处理完或被关闭，再用它收起屏幕横幅并从操作中心删除，随后退出。插件停用或重载时会终止自己的助手；通过关闭按钮或等待自然消失的提醒也会被清理。
- 插件热重载或停用时注销自己的监听、取消尚未发送的通知；不会因多次重载而重复弹窗。
- 开启 `fullscreenOverlay` 后，插件会保持一个只读的 PowerShell 辅助进程，约每 0.7 秒查询一次前台窗口是否铺满所在显示器及 Windows 的提示状态；它不附加、不调试、不向任何进程发送消息。全屏提示卡片由另一个短时 PowerShell 进程绘制，卡片关闭或超时后进程退出。两者随插件停用或重载一起结束。
- 在 DSH 现有的本机 Web 服务注册同源路由 `POST /dsh-task-toast-summary/attention-click` 与 `POST /dsh-task-toast-summary/attention-click/ack`，使用仅限导航令牌的匿名准入以兼容桌面版的 IPC fetch 桥；DSH 的来源检查仍然生效。前者只提供待处理的会话候选，不消费令牌；后者只在 Client 确认会话已打开后消费令牌并删除对应点击文件。确认失败时保留点击和令牌，供短时重试或稍后再次点击。服务端只接受自己保存的候选标识，不接受 Client 提交任意会话 ID。令牌只够查看一个会话，不授予审批或回答权限。Client 在页面可见时轮询，不要求窗口有输入焦点，不新开端口。
- **不联网、不需要管理员权限、不干预审批或提问结果。** 自动收起只在请求已经结束后清理对应提醒，不读取或替代你的选择。

关掉署名：`registerAppId: false`；关掉点击激活：`focusOnClick: false`。

## 卸载

```
dsh plugin --profile desktop remove dsh-task-toast-summary
```

然后重启桌面版。卸载不会自动删除点击协议键；如要彻底清理，手工删 `HKCU\Software\Classes\dsh-task-toast-summary` 和上面的 AppUserModelId 键，以及 `%USERPROFILE%\.dsh\dsh-task-toast-summary\` 目录。

## 许可

MIT。Windows 通知脚本改编自 MIT 项目 `dsh-taskcompletednotification-plugin`（© 2026 S1m0n1314），见 `NOTICE` 与 `LICENSE`。
