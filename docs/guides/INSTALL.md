# 手把手安装（Windows）

> 目标：从一台干净的 Windows 电脑，到"她在群里回第一句话"。
> 全程约 **20 分钟**，其中 10 分钟是等下载。
>
> 如果卡住，先看最后的 [§9 出错怎么办](#9-出错怎么办)，那里覆盖了 90% 的失败。

---

## 0. 从 GitHub 开始

大肥鱼预览版从 Fork 的 `feat/fish-distribution` 分支分发。克隆该分支，或下载分支源码 ZIP 并解压，在仓库根目录执行 `npm ci` 和 `node scripts/setup-dsh.mjs desktop`。重启 DSH 后按 [第 4.1 步](#41-接入大肥鱼的其他平台) 启用平台。 [GitHub 预览分支](https://github.com/lv6695821-re/surfcore/tree/feat/fish-distribution) · [源码 ZIP](https://github.com/lv6695821-re/surfcore/archive/refs/heads/feat/fish-distribution.zip)

已安装 SurfCore 的使用者可以在现有设置页检查上游稳定版更新。试用预览版时，按上述分支安装流程准备源码与新增依赖。已有独立微信或抖音部署时，请先保留原配置和插件，优先在独立的 DSH 用户目录试用。

ZIP 安装方式需要 Windows、Node 22.13 或更新版本以及已运行过的 DSH。QQ 使用者还需要自行安装并登录本机 OneBot v11 运行时。

## 0.1 手动安装：开始前，先确认这四样

打开 PowerShell（开始菜单搜 `pwsh` 或 `powershell`），逐条粘贴：

```powershell
node -v          # 需要 >= v22.13.0
git --version    # 需要能输出 git version 2.x
```

再看两样：

| 需要 | 怎么确认 |
| --- | --- |
| **Windows 10/11** | 设置 → 系统 → 关于 |
| **DeepSeek Harness（DSH）** | 能打开 DSH 的 Web 界面；版本需 **0.2.1-rc.2 或更新（rc.3 已能安装，功能未完整回归）** |

少哪个装哪个：

- Node：<https://nodejs.org/> 下 **LTS**（≥22.13），装完**重开终端**再 `node -v`；
- DSH：按你拿到的方式安装，能进 Web GUI 就行；
- SnowLuma：见第 2 步。

> ⚠️ 不要把 git 链接直接丢给 DSH。原因见 [§10 为什么不支持](#10-为什么不能把-git-链接丢给-dsh)。

---

## 1. 装 SnowLuma（收 QQ 必需）

SnowLuma 是第三方的 QQ 运行时，**本项目不打包、不代装**（EULA §5.4），你自己下：

1. 打开 <https://github.com/SnowLuma/SnowLuma/releases/latest>；
2. 下载最新的 Windows 压缩包，解压到一个**路径里没有中文和空格**的目录（例如 `D:\SnowLuma`）；
3. 运行里面的启动程序，**用你的 QQ 扫码登录**（建议先用小号）；
4. 登录后打开它的 **OneBot v11** 设置，记下三样东西：

| 要记的 | 默认值 | 在哪看 |
| --- | --- | --- |
| HTTP 端口 | `3000` | OneBot / 接口设置 |
| WebSocket 端口 | `3001` | 同上 |
| access token | 可能为空 | 同上（如果有，一定要记下来） |

> 端口被占用时 SnowLuma 会自动换端口，**以它界面上显示的为准**。

> 注入失败（`connect ETIMEDOUT \.\pipe\mojo.…`）、检测不到、控制台连不上、
> 「有正在进行的任务不让关」等，见 [SnowLuma 排错](SNOWLUMA_TROUBLESHOOT.md)。

---

## 2. 拿到 SurfCore

```powershell
Set-Location $env:USERPROFILE
git clone --depth 1 --branch feat/fish-distribution https://github.com/lv6695821-re/surfcore.git surfcore-fish
Set-Location surfcore-fish
npm ci
```

`npm ci` 会安装锁文件中的依赖，并执行 `postinstall` 修补 `@snowluma/sdk` 的 ESM 导入。

也可以下载预览分支的源码 ZIP，解压后进入含 `package.json` 和 `scripts/setup-dsh.mjs` 的仓库根目录，再运行 `npm ci`。 [源码 ZIP](https://github.com/lv6695821-re/surfcore/archive/refs/heads/feat/fish-distribution.zip)

---

## 3. 生成配置

```powershell
copy config.example.json config.json
```

然后用记事本 / VS Code 打开 `config.json`，**只改这 4 处**：

### 3.1 SnowLuma 连接

```jsonc
"snowluma": {
  "wsUrl": "ws://127.0.0.1:3001",       // 第 1 步记的 WS 端口
  "httpUrl": "http://127.0.0.1:3000",   // 第 1 步记的 HTTP 端口
  "accessToken": ""                      // 有就填，没有留空
}
```

### 3.2 你是谁（管理员）

```jsonc
"ownerQQ": 1000000001                    // 换成你自己的 QQ 号（数字，不要引号）
```

### 3.3 白名单（**最容易漏的一处**）

```jsonc
"allow": {
  "private": [1000000001],               // 允许私聊她的 QQ 号
  "groups":  [100000004]                 // 允许她出现的群号
}
```

> **白名单为空 = 谁都不理**。这不是"全放行"，是"谁都不放行"。第一次装最容易卡在这。

### 3.4 控制台令牌

```jsonc
"consoleToken": ""                       // 留空会自动生成，存在 state/console-token
```

改完保存。**`config.json` 不会被更新覆盖**（它不在 git 里），放心填。

---

## 4. 装进 DSH

```powershell
node scripts/setup-dsh.mjs
```

> 不用填 profile：脚本会自己判断（`DSH_PROFILE` → 正在运行的 DSH 进程 → 最近使用过的那套）。
> 想强制指定就加参数：`node scripts/setup-dsh.mjs desktop`。

它做三件事（可重复跑，幂等）：

1. 往 DSH profile 里插 `qq-chat` / `qq-chat-v2` 两条 agent preset；
2. 在 `cordis.patch.yml` 挂三个 MCP server（QQ 工具 / SnowLuma 探活 / 只读搜索）；
3. 在 profile 的 `package.json` 注册 `surfcore` bundle。

装到别的 profile：

```powershell
node scripts/setup-dsh.mjs desktop
```

**然后重启 DSH**（不是刷新页面，是退出重开）。

### 4.1 接入大肥鱼的其他平台

带大肥鱼功能的 SurfCore 通过同一个 GitHub 安装流程注册进 DSH。安装并重启后，打开 **设置 → SurfCore → 大肥鱼**，初始化配置，再启动共享回复服务。初次初始化后，各端统一回复保持关闭，分别绑定并启用所需平台。

| 平台 | 首次配置 |
| --- | --- |
| QQ | 启动本机 OneBot v11 上游并登录。在 SurfCore 的 QQ 设置核对本机端点、主人 QQ 和会话白名单。 |
| 微信 | 安装 Python 3.10 或更新版本，登录 Windows 微信 4.x。在「大肥鱼」安装并启动微信桥，从主人账号发一条普通私聊消息。刷新状态，选择已核验的会话后启用。 |
| 抖音 | 在「大肥鱼」启动专用 Edge，登录抖音。填写已有主人私聊的显示名，点「查找私聊 UID」，核对后点「核验并绑定」再启用。群聊可另填群名和稳定会话 ID。作品卡分享、定时浏览和自主公开评论分别授权。 |
| B 站 | 使用 SurfCore 的 B 站设置登录，按需要启用浏览。 |

各平台首次登录需要使用者完成扫码或账号验证。登录之后，先用已绑定主人私聊验收统一回复、跨平台对话和表情发送。群聊按各平台的白名单和触发规则启用。梗维基是可选的 DSH 插件，安装并初始化其词库后即可启用查询。

微信与 QQ 的语音发送共用 SurfCore 的语音服务。微信原生语音另需 VB-CABLE 和 SoundVolumeView，后者可在「大肥鱼」填写程序路径。抖音只接收语音，转写需配置抖音媒体的 Python 和模型；微信视频抽帧需系统能找到 FFmpeg。安装目录包含公共默认角色，新实例的数据、凭据和图库在本机生成，旧独立部署的历史沿用原路径。

### 4.2 本地校验安装包

对正式发行包和通过 `--pack` 生成的预览包，解压后、装依赖前可运行 `node scripts/release-manifest.mjs --verify .` 校验配套清单。使用 `--pack` 生成的安装目录还支持 `--strict`，可核对目录是否包含额外文件。GitHub 分支源码 ZIP 由分支源码生成，直接执行分支的安装步骤。

维护者可从已经生成并核验清单的 Git 提交构建目录：

```powershell
node scripts/release-manifest.mjs --pack ..\surfcore-install --ref HEAD
node scripts/release-manifest.mjs --verify ..\surfcore-install --strict
```

本地预览可以用 `--ref` 指定经过核对的 Git 树，再加 `--preview` 生成独立的预览清单。安装包使用该 Git 快照中的文件，接收方登录后在自己的 DSH 目录生成运行配置。

---

## 5. 启动，让它跑起来

重启 DSH 后：**设置 → SurfCore → 概览 → 点「启动QQ」**。

或者命令行：

```powershell
npm start
```

看到控制台打印 `[bridge] OneBot 已连接` 就说明连上了 SnowLuma。

---

## 6. 第一次验证（三件事）

1. **群里 @ 她** → 她回一句；
2. **DSH 里出现对应会话** → 说明 prompt 投递成功；
3. 打开控制台 → <http://127.0.0.1:3100/>，用 `?token=你的令牌` 进：

```
http://127.0.0.1:3100/?token=<consoleToken>
```

令牌在哪：`state/console-token` 文件，或设置页「概览」。

> 三件事任一没成，去 [§9](#9-出错怎么办)。

---

## 7. 可选：语音包 / 桌宠

### 语音（二选一或都装）

```powershell
cd state\voice-packs
git clone https://github.com/Mieksido/surfvoicecloud.git voice-cloud
cd voice-cloud
node scripts\fetch-models.mjs      # 下载模型并校验
```

本地包同理（`voice-local`），体积大（约 1.8GB），按它 README 的 `fetch-models` 拉。

装好后：**设置 → 语音 → 选本地/云端 → 启动**。
⚠️ **AI 发语音默认是关的**，要在语音页和「工具开关」里打开 `sendVoice`。

### 桌宠

1. 去 <https://github.com/Mieksido/surfpet/releases/latest> 下 `pet-pack.zip`；
2. 设置 → 桌宠 → 填 Electron 路径（`electron.exe`）→ 填 zip 路径 → 安装 → 启动。

---

## 8. 升级

**设置 → SurfCore → 概览 → 更新 → 检查更新**。

- 本体与语音包走 git：只做 `--ff-only` 快进，**绝不覆盖你的 `config.json` / `state/`**（实测见下）；
- 桌宠走版本清单：下 zip → 校验 sha256 → 替换，**保留 `data/`**；
- 有本地未提交改动时会**拒绝更新**并说明原因，不会强行合并。

> 什么时候会被拒：你改过仓库里**被跟踪**的文件（例如 `config.example.json`、`roles/*.md`）。
> 角色卡请放 `~/.dsh/surfcore/characters/`（设置页「角色」里新建），不要改仓库里的示例文件。

---

## 9. 出错怎么办

| 症状 | 原因 | 解决 |
| --- | --- | --- |
| 设置页没有 SurfCore | 没装进 DSH / 没重启 | 重跑 `node scripts/setup-dsh.mjs`，**完全退出 DSH 再开** |
| 桥接起来了，但收不到消息 | SnowLuma 没登录 / token 不对 / 端口不对 | 看控制台「运行总览」；核对 `snowluma.*` 与 SnowLuma 界面上的端口 |
| 群里 @ 她没反应 | 白名单没加群 / 已暂停 / 模式不对 | 设置 → QQ → 白名单；控制台确认没暂停 |
| 她只会聊天，不调工具 | MCP 没挂上 / 工具被安全守卫限制 | 重跑 setup；看设置页工具开关 |
| 控制台 401 | 没带 token | 地址后面加 `?token=…` |
| `npm install` 后启动报 ESM 错 | postinstall 没跑完 | `npm rebuild`，或手动 `node scripts/patch-snowluma-sdk.mjs` |
| 更新一直说"本地有改动" | 改过被跟踪的文件 | `git status` 看是哪个；恢复或改成放 `~/.dsh` 里 |
| 桌宠装完起不来 | Electron 路径不对 | 设置 → 桌宠，重新选 `electron.exe` |

还不行，先点设置页的 **诊断 → 环境体检**（9 项检查，每项都有"怎么补"），
能自动补齐的缺项点 **一键配置**（只补缺的，不覆盖已有值）。

命令行体检：

```powershell
node scripts/verify-dsh-020-adaptation.mjs
npm run test:audit
```

---

## 10. 为什么不能把 git 链接丢给 DSH

SurfCore 的 GitHub 仓库同时提供 DSH bundle、后台桥接和需要在本机运行的安装脚本。以下步骤由仓库根目录的安装流程完成。

| 组件 | 安装流程 |
| --- | --- |
| `npm install`（含 postinstall 补丁） | 需要在本机跑一遍依赖安装 |
| 一个**独立进程**（`src/bridge.js`） | 需要能起子进程、写 pid、单实例锁 |
| 往 profile 写 **preset + MCP + bundle** | 需要跑 `setup-dsh.mjs` |
| 一份**要你填的配置** | 链接里没有你的 QQ 号/白名单/端口 |
| SnowLuma 扫码 | 只能你自己扫 |

按本文档从 GitHub 安装并注册 SurfCore 后，使用同一个 DSH 设置入口管理各平台。

---

## 11. 安全须知（三句话）

1. **白名单只加你要的群**，别图省事全放行；
2. **`config.json` 里有你的令牌**，别截图、别提交、别发给别人；
3. **先小号试**：确认她说话方式你满意，再放进主群。
