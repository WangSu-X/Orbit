# Orbit 技术探测

2026 年 11 月 27 日 · macOS 客户端与 Ubuntu 远端实测

Orbit 的原始架构可以作为 MVP 的起点。客户端经 SSH 隧道连接目标机的 Orbit Host，Host 驱动 Codex 并把流式事件存入 SQLite。目标机的原生 Node 环境需要替换。探测使用目标机已有的 Ubuntu 22.04 容器镜像运行 Host，Codex 在目标机上以现有用户身份运行。

## 目标机与实际链路

探测使用一台通过 SSH 访问的 Ubuntu 主机。首次连接和后续一次重试在 SSH 握手横幅之前被重置，随后使用本机已有的 SSH 主机密钥记录和认证成功登录。本地 `127.0.0.1:18787` 转发到远端 `127.0.0.1:8787`，并通过 tRPC WebSocket 的 `health` 调用验证目的端实际可达。客户端应区分 SSH 握手失败、SSH 认证失败和 Host 无法访问。 [OpenSSH 客户端手册](https://man.openbsd.org/ssh.1)

| 项目 | 实测 |
| --- | --- |
| 原生运行环境 | Ubuntu 18.04.6，x86_64，内核 5.4，Node 12.22.12，glibc 2.27 |
| Node 24 | 官方 v24.22.3 二进制在宿主机报缺少 `GLIBC_2.28`，在已有 Ubuntu 22.04 容器中启动成功 |
| Orbit Host | Node 24、tRPC 11、WebSocket、Zod、SuperJSON。Host 仅监听远端回环地址，无效 Host 令牌被拒绝 |
| 远端数据库 | `better-sqlite3` 可用，Drizzle 查询通过，SQLite 返回 `journal_mode=wal` |
| Codex | `~/.local/bin/codex` 为 0.169.0，非交互 SSH 会话的 PATH 未包含该目录。App Server 可初始化和生成文本，原安装缺少 `codex-code-mode-host` |
| 常驻条件 | Docker 20.10.21 可由现有用户运行。该用户的 systemd 状态为 `degraded`，`Linger=no` |

Node 24 官方 Linux x64 构建需要 glibc 2.28 或更新版本。复用当前服务器时，给 Host 构建精简的 Node 24 容器镜像，并将数据库放到宿主机本地磁盘的持久卷。拥有新版 Ubuntu 环境时，可以选原生 Node 24 和 systemd 部署。使用 systemd 用户服务时需要验证退出最后一个登录会话及重启后的生命周期。 [Node.js 24 平台要求](https://github.com/nodejs/node/blob/v24.x/BUILDING.md#platform-list) · [SQLite WAL](https://sqlite.org/wal.html) · [loginctl](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html#enable-linger%20USER%E2%80%A6)

本次用临时 Unix socket 连接容器内的 Host 与容器外的 Codex stdio。这样可以利用目标机现有的 Codex 登录，并把认证留在原运行环境。MVP 应由明确的服务边界管理 Codex 生命周期。同一环境中可以直接启动 Codex 子进程。沿用容器与宿主机分离的部署时，应将私有 Unix socket 作为适配器边界，保持它仅对服务用户可用。

## 远端任务、流式回传和断线恢复

1. 本地客户端通过 SSH 隧道和 tRPC 发起只读任务。收到首个已落库的 `run.accepted` 后，直接终止承载客户端的 SSH 进程。
2. 目标机上的 Codex 执行 `cat probe-input.txt`，退出码为 `0`，并在回答中返回只存在于远端测试文件的标记值。客户端离线时，Host 继续写入工具完成、文本增量和回合完成事件。
3. 新建 SSH 隧道和 WebSocket 连接，从确认事件的游标补回 49 条连续事件，其中包含 46 条文本增量。重复提交同一消息 ID 时，Host 复用原执行记录。
4. 第二轮启动新的 Codex App Server 进程，使用原 `threadId` 调用 `thread/resume`。客户端实时收到 10 条文本增量，Codex 从上一轮上下文复述标记值，全程未再次读取文件。
5. 停止并重新启动 Host 容器，继续使用同一个 SQLite 文件。新 Host 重放同一批历史事件，仍能识别重复提交，并从数据库读回 `threadId` 开启第三轮，复述值与测试文件完全一致。重启发生在回合完成后，执行中 Host 崩溃的恢复语义仍需验收。

首次只读任务验证中，远端原有的 Codex 可以生成文本，但无法启动 `codex-code-mode-host`，因此没有完成文件读取。以上工具执行结果使用临时解压、按 npm 发布元数据校验过的官方 Linux 完整包复测取得，版本同为 0.169.0。 [Codex 官方安装说明](https://github.com/openai/codex#quickstart)

## MVP 实现建议

### 私聊与执行状态

桌面先做一条用户可独立验证的路径。添加 SSH 主机，核对主机指纹，选择一个远端工作目录，创建 Codex Agent，在私聊中发送消息，查看流式文本和执行状态，关闭客户端后重新打开继续看结果。选用 Codex App Server 的 stdio 协议，持久化返回的 `threadId`。适配器将回复增量、工具状态、审批请求和完成状态转换成 Orbit 事件。服务启动时同时检查 Codex 版本、配套组件和工作目录，再用无副作用的任务做就绪检查。 [Codex App Server 协议](https://developers.openai.com/codex/app-server/)

产品需要区分只读任务与可编辑工作目录的任务。第一阶段用只读任务复验链路，再用专用测试目录验收文件修改与审批交互。可写任务由 Host 限制到选定目录，对需要用户决策的操作呈现批准或拒绝，并支持取消当前回合。

### 重连和恢复

- 每条用户消息携带客户端生成的 `clientMessageId`。Host 在同一事务内保存消息与执行记录，再返回确认，重试按会话和该 ID 去重。
- Host 在推送前持久化会话事件。客户端保存最近已处理的 `eventSeq`，重连或重开应用时用游标读取缺失事件，再接实时推送。客户端按序号去重，订阅切换时处理历史与实时事件之间的竞态。 [tRPC 订阅与重连](https://trpc.io/docs/server/subscriptions)
- 客户端失联期间，Host 继续持有执行。Host 或 Harness 自身崩溃时，先恢复历史，再核对正在执行的回合。无法确认状态的回合标为中断，由用户发起重试。一个私聊同一时间只跑一个回合。

### Android 与群聊边界

- 共用 Vue 3 界面。桌面探测使用系统 OpenSSH，MVP 的跨平台原生层可先验证 Rust `russh` 的主机密钥校验和 `direct-tcpip` 转发。Android 真机应验证内网或 VPN 路由、WebView 对回环 WebSocket 的访问、前后台切换和重连。若 WebView 访问受限，可让 Rust 管理连接，并通过 Tauri Channel 向 Vue 推送事件。 [russh 客户端](https://docs.rs/russh/latest/russh/client/struct.Handle.html#method.channel_open_direct_tcpip) · [Tauri Channel](https://v2.tauri.app/develop/calling-frontend/#channels) · [Android VPN](https://developer.android.com/develop/connectivity/vpn#per-app-vpn)
- 私聊也使用独立的 `Conversation`、`Participant`、`Message` 和 `Run`。第一版会话的参与者固定为用户和一个 Agent。后端会话按 `conversationId + agentId` 存储，后续可以让一个 Agent 在不同会话中拥有各自的上下文。群聊时再加入按提及派发、多 Agent 并发和跨主机事件聚合。
- SSH 私钥与 Host 访问令牌由客户端原生安全存储管理。Host 的模型凭据留在远端。每个 Host 的 API 继续绑定回环地址，由 SSH 隧道承载访问。

本次的客户端是 macOS 上的 Node 探测脚本。MVP 的待验收项包括 Tauri 桌面包和 Android 真机、常驻服务跨主机重启、受限目录内的文件写入、审批与取消，以及并发会话。
