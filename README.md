<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/images/today-dark.png">
    <img src=".github/images/today-light.png" alt="DSH Dot 桌面实机工作台：今天首屏、焦点事项与日程随记" width="100%">
  </picture>
</p>

<h1 align="center">DSH Dot · 桌面 + 手机全端私人参谋</h1>

<p align="center"><b>在电脑、微信或 iOS / Android 手机交代一件事，Dot 把它接进对应项目、记住来龙去脉、按节奏跟进，再把执行结果带回原对话。</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@oxmumu3/dsh-project-companion"><img alt="npm" src="https://img.shields.io/npm/v/@oxmumu3/dsh-project-companion?style=flat-square&color=cb3837"></a>
  <a href="https://github.com/oxmumu3/dsh-project-companion/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/oxmumu3/dsh-project-companion?style=flat-square&color=eab308"></a>
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square"></a>
  <img alt="DeepSeek Harness 0.2.x" src="https://img.shields.io/badge/DeepSeek%20Harness-0.2.x-111?style=flat-square">
  <a href="https://dot.finvo.ai/"><img alt="dot.finvo.ai" src="https://img.shields.io/badge/Web-dot.finvo.ai-111?style=flat-square"></a>
</p>

作者：牛村木木山 · MIT · 社区开源项目，非 DeepSeek 官方产品。官网与全端介绍见 [dot.finvo.ai](https://dot.finvo.ai/)，Android 原生开源端见 [`oxmumu3/dot-android-mobile`](https://github.com/oxmumu3/dot-android-mobile)。

---

## 核对巡检用量

Dot 按北京时间记录主动巡检、桌面增量摘要和定时例行的 DeepSeek 用量。单机每日目标 2 元，配对两端先各留 1 元，离线可独立使用。重连后按需从余量较多的一端调拨。只交换当日金额与确认进度，不交换用量明细或提示内容。更换配对关系后，当日可能暂停后台模型检查以避免重复分配。

工作区文件仅修改时间时跳过模型。内容变动优先带上变更片段，保留原资料的授权检查。普通巡检最多 24 步，临近事项及定时例行最多 36 步。预算不足会推迟新的后台模型请求，保留原生日历和提醒，手动对话不扣此额度。已在途的推理和宿主没有报告的辅助调用可能导致实扣超出估计。请以服务商账单为准。

运行包内的 `dot-inspection-cost` 查看最近的巡检时间、触发原因、步数和估计金额。加 `--json` 查看明细，`--day=YYYY-MM-DD` 查询某天。数据保存在本机桥目录的 `inspection-cost/`，不记录工作区正文。中断或计量不完整时保留预占，不把未知费用显示为零。升级当天可用 `--carry-in=金额` 补记本机旧版已发生的费用，重复补记取较大值。若两台合计已用完预算，在两端分别加上 `--close-day` 可暂停当天后台计费调用，次日自动恢复。

## 实机界面预览（浅色 / 深色 · 桌面 + 手机联动）

<table>
  <tr>
    <td align="center" width="50%"><img src=".github/images/today-light.png" alt="DSH Dot 桌面实机 · 今天首屏（浅色）" width="100%"><br><sub>桌面端 · 「今天」焦点首屏（浅色）</sub></td>
    <td align="center" width="50%"><img src=".github/images/today-dark.png" alt="DSH Dot 桌面实机 · 今天首屏（深色）" width="100%"><br><sub>桌面端 · 「今天」焦点与拟办草稿（深色）</sub></td>
  </tr>
  <tr>
    <td align="center" width="50%"><img src=".github/images/connections.png" alt="DSH Dot 桌面实机 · 连接与节律" width="100%"><br><sub>连接与提醒节律（Google / flomo / 滴答 / 微信）</sub></td>
    <td align="center" width="50%"><img src=".github/images/mobile-memory.png" alt="DSH Dot 手机端 · 4KB 随身记忆盒" width="100%"><br><sub>手机端 · 4KB 随身记忆盒与同源同步</sub></td>
  </tr>
</table>

---

## 为什么是 Dot，而不是又一个聊天框

聊天框只回答这一句。Dot 想接住的是接下来那一周：

- **事常常在微信里想起。** 你不在电脑前，但话要先记下来、交给对的项目。
- **项目跨会话，模型记不住。** 上次定的约束、否掉的方案、卡住的点，下次还得重新讲一遍。
- **交了事，结果要回到原对话。** 不是去另一个页面找，也不是"已发送，请自行确认"。

所以 Dot 只做一件事：**把一件事接进项目，记住它，跟进它，把结果带回来。** 其余连接和资料，都是可选增强。

## 三步上手

1. 在 DeepSeek Harness 新建会话，点顶部「标准模式」下拉，切到「创造模式」。
2. 复制下面这句话发给 Agent，弹出授权时点「允许」：

```text
请通过插件管理器，从 npm 官方源安装并启用 @oxmumu3/dsh-project-companion@latest。完成后请核对版本和启用状态，再带我打开左侧「DSH Dot」。
```

（也可以在「插件 -> 添加插件」直接填入 `@oxmumu3/dsh-project-companion@latest` 安装并启用。）

开源仓库与图文说明（觉得有帮助欢迎点个 Star）：  
<https://github.com/oxmumu3/dsh-project-companion>

要求官方 DeepSeek Harness `0.2.x`、Node.js `22.13+`。桌面版和网页版都走上面这条标准安装路径；若宿主提示需要重启生效，完整退出并重开即可。

<p align="center">
  <img src="docs/assets/preview/first-use-mobile.png" alt="第一次打开：先说一件事" width="300">
</p>

<p align="center"><sub>第一次打开：不用填表，先说一件事。</sub></p>

## 第一次打开，先做一件有用的事

1. **连微信（可选）。** 首页直接显示二维码，本人扫码后从微信发一句「你好」。不连也能先在电脑聊。
2. **选工作区（可选）。** 点「保存并整理项目」，选一两个 Harness 已登记的目录；这是一次明确的有限读取，之后可随时增减，不会扫描没选的目录。
3. **继续事情。** 在首页输入目标，或从「项目」点进一个项目，在当前视野继续原生对话；草稿、附件和审批都保留。
4. **按需连资料。** Google、flomo、滴答都在「连接」里单独登录、单独启用；登录不会自动开始扫描。

<p align="center">
  <img src="docs/assets/preview/connections.png" alt="连接页：账号、来源、读取与跟进分别授权" width="100%">
</p>

<p align="center"><sub>连接、启用、读取、持续跟进是四件事，分开授权。</sub></p>

## 能做什么

| 你想要的 | Dot 提供的 |
| --- | --- |
| 在微信里办事 | 明确交办、状态查询、把这一轮执行回复带回原对话；问「任务状态」不新建执行，说「停一下」停止当前任务、回复短码继续原任务；电脑端原生对话与 Harness 内浮层。详见[在微信继续当前任务](docs/mobile-control.md) |
| 记得住项目 | 从你选定的工作区与近期会话里识别持续目标，保存目标、约束、决策、阻塞和下一步；保留来源，建议由你保留或纠正 |
| 每天早上知道该干啥 | 有限读取 Gmail、主日历、Drive、flomo、滴答和已选项目，整理有来源的进展、风险与下一步 |
| 按节奏跟进 | 一次提醒、一次检查、周期跟进；无值得说的变化可以静默，结果不确定不盲重发 |
| 读你今天该看的 | AI 资讯日报：沿用你保存的关注点，从公开 RSS 里最多 3 篇重点 + 7 篇速览，附原文链接 |
| 自己先体检 | `health` 自检七行：助理、微信、资料来源、个人回顾、AI 资讯、投递、手机控制；只读本机，不发外部请求 |

## 可以直接这样说

- 「看看这个项目的进展、阻塞和下一步。」
- 「把这个任务交给 我的工作区：读取 README.md，用三句话说明用途，完成后把结果回给我。」
- 「两分钟后提醒我检查结果。」
- 「预览一份个人回顾，使用我在电脑启用的资料和已关注项目，不建立计划。」
- 「每天 09:00、每周一 09:00 做个人回顾，有风险或临期事项告诉我。」

## 它不会替你做的事

- **不替你扩大授权。** 账号连接、来源启用、一次读取、持续跟进分别确认；新增账号或工作区不会静默进入旧计划。
- **不把"发出去了"说成"你收到了"。** 通道接受、手机收到、本人验收是三种状态，Dot 分开说。
- **不在失败时反复重发。** 结果不确定只核对，不重放；被拒绝的消息留在原队列。
- **不把私人资料随手外发。** 本轮读过私人来源后，要把整理内容推到微信，需要你再确认一次。
- **不默认扫描或推送。** 安装不等于开启；工作区、个人回顾和日报都要你明确说一句。

## 微信配对的一句话说明

扫码确认时锁定扫码那个账号，之后不会因为"谁先发消息"改变归属；可选的白名单只是额外限制。身份缺失或冲突时暂停微信控制，提示你重新确认，不自动换绑、不静默补发。细节见[第一次使用](docs/first-use.md)与[安装说明](docs/install.md)。

## 版本与数据

- 当前版本 **`0.37.0`**：补齐 Muse「三个更聪明的半步」——刚勾选本地工作区立即给出只读初印象、今日焦点承诺自带可微调的拟办草稿条、聊天顺手记住作息/偏好并同步早报节奏（`2` 分钟可撤回）；`0.36.0` 升级为 Muse「一屏一焦点 · 去框降噪」私人幕僚工作台（今天 / 脉络 / 记忆 / 连接四视图与底部对话胶囊）；`0.35.0` 今天页单列化；`0.34.0` 微信消息先回一句再等结果。
- 兼容官方 Harness `0.2.0-rc.2`、`0.2.1-rc.2` 至 `rc.5`、`0.2.2-rc.1` 至 `rc.3`；清单在 [compatibility.json](compatibility.json)。
- 数据留在本机 Harness profile 内，不经过第三方服务器；微信组件内置部分保留上游 MIT 许可，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 已知边界（Google 数据权限审核、flomo MAX、主动关注与手机收件的验收状态）统一写在[验证记录](docs/verification.md)，本页不重复。

## 常见问题

**要装两个插件吗？**
不用。微信组件已内置在同一个标准插件包里；已经有兼容的外部微信组件时沿用原来的，不会重置绑定。

**不连微信能用吗？**
能。电脑端对话、项目、记忆、回顾都可用；微信只是"人不在电脑前"时的入口。

**和 Harness 自带的会话有什么区别？**
Harness 管一次对话；Dot 管跨会话的项目：它记得目标、约束、决策和下一步，并在你定的时间回来看一眼。

**为什么有时微信没收到？**
先看「连接」页的通道状态和自检结果。发送被拒时 Dot 会说明，不会假装已送达，也不会替你重发。

## 文档与开发

- [安装说明](docs/install.md) · [第一次使用](docs/first-use.md) · [快速开始](docs/quickstart.md)
- [验证记录](docs/verification.md) · [对照与复用](docs/comparison.md) · [版本记录](CHANGELOG.md)
- [单插件分发边界](docs/single-plugin.md) · [逻辑项目与工作区](docs/logical-projects.md) · [个人回顾](docs/personal-review.md)

```bash
npm test          # 源码全量回归
npm run demo      # 离线合成演示（不连模型、微信或云端）
npm run verify    # 发布前自检
```

## 设计思考

[《DeepSeek Harness 要走向极客玩具还是大众普惠？》](https://mp.weixin.qq.com/s/RIAYNqo8OsUVx2JpR8MPyA)

## 更新日志、问题反馈与支持

- **更新日志与安装包**：查看 [GitHub Releases](https://github.com/oxmumu3/dsh-project-companion/releases)
- **问题排查与功能建议**：欢迎附环境版本与最小复现到 [GitHub Issues](https://github.com/oxmumu3/dsh-project-companion/issues) 留言
- **收藏关注**：如果 Dot 帮到了你，欢迎点右上角 **Star** 收藏并追踪后续更新

## oxmumu3 · DSH 生态开源矩阵

| 项目 | 定位 | 核心能力 |
| :--- | :--- | :--- |
| **DSH Dot（桌面 + 手机桥）**（当前项目） | [`oxmumu3/dsh-project-companion`](https://github.com/oxmumu3/dsh-project-companion) | 私人参谋与项目助手：今天首屏、原生会话推进、微信/iOS/Android 全端同步 |
| **发现好插件** | [`oxmumu3/dsh-plugin-finder`](https://github.com/oxmumu3/dsh-plugin-finder) | 按任务目标拼装 14,000+ 社区插件，缺口自动带避坑经验进创造模式补齐 |
| **Dot 记忆总线** | [`oxmumu3/dot-memory`](https://github.com/oxmumu3/dot-memory) | 跨 6 端本机 Agent（Claude/Codex/Antigravity/DSH 等）共享 4KB 活体记忆与实体 Wiki |
| **乐乐家庭助手** | [`oxmumu3/dsh-family-assistant`](https://github.com/oxmumu3/dsh-family-assistant) | 让爸妈在微信里各自拥有专属助手，统一工作台看顾提醒与每日简报 |
| **AI 分身工作台** | [`oxmumu3/ai-twin-starter`](https://github.com/oxmumu3/ai-twin-starter) | 把本机项目与经验提炼成可控数字分身，支持网页扫码体验与敏感越权拦截 |
| **顺带私教** | [`oxmumu3/dsh-incidental-learn`](https://github.com/oxmumu3/dsh-incidental-learn) | 平时干活不打断，只在关键决策点顺手沉淀可复盘的经验手账 |
| **iPhone 系统能力 MCP** | [`oxmumu3/dot-iphone-mcp`](https://github.com/oxmumu3/dot-iphone-mcp) | 零中心服务器让电脑 AI Agent 直连 iPhone 日历/提醒/健康/捷径与灵动岛审批 |
| **DSH 插件避坑经验库** | [`oxmumu3/dsh-plugin-lessons`](https://github.com/oxmumu3/dsh-plugin-lessons) | 公开可核对的 DeepSeek Harness 插件踩坑记录与最佳实践速查库 |
| **DSH 生态精选与客观雷达** | [`oxmumu3/dsh-ecosystem-feed`](https://github.com/oxmumu3/dsh-ecosystem-feed) | 每日自动刷新的 DeepSeek Harness 生态快照与社区精选公共信源 |

## 许可

MIT。内置微信组件保留上游 MIT 许可与版权声明，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 [bridge-maintenance](bridge-maintenance/)。

### 本机主动巡检的模型授权

默认沿用 Harness 的 headless 配置。桌面已登录时，后台任务仍可能缺少模型授权。若希望本机主动巡检通过官方账号使用 deepseek-flash，可在桥接程序所在的 Mac 上执行 `dot-mobile-bridge local-chief-model deepseek-account --accept-usage`。该操作允许后续巡检消耗本机当前登录账号的额度，含重新登录后的账号。已有显式 API Key 时仍优先使用原配置。切换账号前请先恢复默认。

用 `dot-mobile-bridge local-chief-model status` 查看选择，用 `dot-mobile-bridge local-chief-model default` 取消。选择只保存在本机，不向配对设备同步，不复制凭据，也不修改全局 headless 配置。缺少授权或余额不足时，本机主动巡检在当前进程中等待约 15 分钟后再尝试。查验授权状态与实际模型调用成功是两项独立检查。

## Acknowledgments & Design Inspiration

DSH Dot 的部分机制设计受到以下开源社区项目的思路启发（**零源码复制、完全独立洁净室实现**）：

- [simplexai-labs/linger](https://github.com/simplexai-labs/linger)：零向量双路检索、实体档案引用守恒与触景生情联想、跨源事件聚合并发、静默过夜延期队列、静态 Prompt 前缀缓存分离与跨文字漂移检测，以及点击前遮挡检测、域名风控路由记忆、CJK 裸链标点截断、单轮重复回复守卫、远端白名单路由与仅限本机解锁后钥匙串、`At-Most-Once` 出站防重栅栏、严格线性时间 Markdown 清洗与 `O_NOFOLLOW` 附件安全流式传输、实体 Wiki 阅读态去噪、20 秒前台静默窗、`SIGSTOP/SIGCONT` 休眠唤醒混沌验真、长静音 PCM 压缩等机制思路。

[linger desktop-v0.2.7 / v0.2.8](https://github.com/simplexai-labs/linger/tree/desktop-v0.2.8) 也启发了单页人工交接、关键进度截图、审批失效、录音恢复，以及契约终点三分法与承诺截止期保护、两阶段主动核查处方与易变事实时间窗锁窗、追踪项与播报消息版本绑定及跨天回读、安静窗出队前存活重验、多助手提案归属隔离与随手提醒删条联动撤单等设计。Dot 独立洁净室实现，零复制上游源码。可选本地转录通过独立进程调用用户自行安装的 [whisper.cpp](https://github.com/ggml-org/whisper.cpp) 命令行程序，包内不含该程序或模型。

[linger 0.2.9](https://github.com/simplexai-labs/linger/tree/desktop-v0.2.9) 的会前与旅行准备、[OpenBot](https://github.com/CopilotKit/OpenBot) 的逐来源核查记录、[Happy](https://github.com/slopus/happy) 的消息归位及 [linger-skydive](https://github.com/simplexai-labs/linger-skydive) 的接手思路启发了本轮设计。另参考了 [HAPI](https://github.com/tiann/hapi) 与 [DSH Go](https://github.com/ccch1mneyyy/dsh-Go) 展示会话连续性的方式。以上均为设计观察，零源码复制，独立洁净室实现。

[linger 0.2.10](https://github.com/simplexai-labs/linger/tree/desktop-v0.2.10) 的尾追加记忆交付与关键节点推送去重、[OpenClaw v2027.1.1-beta.1](https://github.com/openclaw/openclaw/releases/tag/v2027.1.1-beta.1) 的中途断网等待自动续跑、离线/排队输入与 Stop 暂停队列、听写中断草稿保护和按需轻提醒提议思路，以及 [Hermes Agent v1.1.3](https://github.com/NousResearch/hermes-agent/releases/tag/v1.1.3) 的收件箱例行单行去重与一句话例行思路启发了 Stage 34 零摩擦升级。以上均为设计观察，零源码复制，独立洁净室实现。
