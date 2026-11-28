# Orbit

Orbit 是一个通过网络与远端 Agent 聊天的桌面和 Android 客户端。先创建 Agent，它会立即出现在私聊列表。为 Agent 选择服务器、Harness 后端与工作目录后，就能发消息、查看执行进度或停止回合。Orbit Host 负责远端执行和保存历史。客户端关掉以后，Host 仍能继续执行。

```text
Vue 3 客户端 ── tRPC WebSocket ── Orbit Host
                                          ├─ SQLite WAL
                                          └─ 常驻 Codex App Server（stdio）
```

## 仓库结构

```text
.
├── orbit/
│   ├── server/   # Compute 上运行的 Orbit Host
│   └── desktop/  # 桌面和 Android 共用的 Vue + Tauri 客户端
├── docs/
└── scripts/
```

各子项目的测试放在自己的 `test/` 目录中。技术探测记录见 [TECHNICAL-SPIKE.md](docs/TECHNICAL-SPIKE.md)。

客户端 Vue 源码位于 `orbit/desktop/src/`。

```text
src/
├── App.vue       # 登录态与应用入口
├── main.ts       # Vue 启动入口
├── api/          # Compute 地址规则与 Host RPC 客户端
├── assets/       # 像素头像等静态资源
├── components/   # 工作区布局、弹窗和可复用组件
├── router/       # 桌面页面导航
├── store/        # 账户、配置目录及会话状态
├── styles/       # 全局样式
├── utils/        # 共用辅助函数
└── views/        # 登录、聊天、Agents、Compute 和账户设置
```

## 启动远端 Host

### macOS 应用

解压 `Orbit-Host-macos.zip`，打开 `Orbit Host.app` 并点击「启动 Host」。应用会选择一个可用的私有 IPv4 地址，默认端口为 `8787`。窗口显示连接地址和证书指纹，方便复制到手机或桌面的 Compute 设置。首次使用默认初始密码为 `123456`，也可在启动前填写自己的密码。

应用内置 Node.js 和 Host 依赖。执行 Agent 任务需要这台 Mac 上已安装并登录的 Codex CLI，可在窗口里指定其路径。应用默认将服务数据与工作目录分别保存在 `~/Library/Application Support/Orbit Host/data` 和 `~/Library/Application Support/Orbit Host/workspace`。可在窗口里选择其他工作目录。退出应用会停止由它启动的 Host。

在目标架构的 Mac 上运行 `pnpm host:app`，构建产物位于 `dist/host-macos/`。构建需要 Node、pnpm 和 Xcode Command Line Tools，内置的 Node.js 归档会校验 SHA‑256。本地构建使用临时签名，可以用 `ORBIT_CODESIGN_IDENTITY` 指定代码签名身份。

### 命令行

依赖 Node.js 24 LTS、pnpm 11、完整的 Codex CLI 发行包，以及远端用户已经配置好的 Codex 登录。将项目复制到目标机，在仓库根目录执行：

```sh
pnpm install --frozen-lockfile
pnpm --filter @orbit/host build

export ORBIT_WORKSPACE_ROOT=/absolute/path/to/workspaces
export ORBIT_CODEX=/absolute/path/to/codex
pnpm host
```

Host 默认监听 `127.0.0.1:8787`，本机初始密码为 `1234`。首次启动可以用 `ORBIT_PASSWORD` 指定初始密码。后续修改保存在 SQLite 中，重启时会继续使用保存的密码。可用 `ORBIT_DATA_DIR` 更换数据目录，用 `ORBIT_PORT` 更换端口。数据目录应由运行用户独占，放在本地磁盘上。

首次从终端启动方便查看日志。长期使用时，将同一命令交给目标机的进程管理器，并以已登录 Codex 的普通用户运行。

Host 在收到第一条消息时启动 Codex App Server。多个私聊共享这个进程，各自使用独立的 Codex 线程。Host 会直接复用已加载的线程，Codex 或 Host 重启后再按需恢复。

### 让其他机器直连

#### 同一局域网内

将 `ORBIT_BIND_ADDRESS` 设为 Host 的私有 IPv4 地址，并开启局域网模式。首次启动时，Host 使用 OpenSSL 生成证书并将它保存在数据目录，终端会打印证书的 SHA-256 指纹。新数据目录默认密码为 `123456`，也可用 `ORBIT_PASSWORD` 指定至少 6 个字符的初始密码。重启时会复用已有证书和密码。局域网模式要求绑定单个私有 IPv4 地址。

```sh
export ORBIT_LAN=1
export ORBIT_BIND_ADDRESS=192.168.1.102  # 替换为运行 Host 的机器的 IP
pnpm host
```

在 Orbit 桌面或 Android 应用中，填入 WSS 地址、Host 密码及从 Host 启动终端复制的证书指纹。应用在发送密码前校验证书指纹，并在连接成功后保存指纹。更换 Host 证书时，从 Host 终端核对新指纹后更新 Compute 配置。使用独立浏览器页面时可采用下面的受信证书方式。

#### 使用受信证书

将 `ORBIT_BIND_ADDRESS` 设为服务网卡的地址，或设为 `0.0.0.0` 监听所有 IPv4 网卡，同时通过 `ORBIT_TLS_CERT` 和 `ORBIT_TLS_KEY` 指定客户端信任的证书和私钥。远端直连需要至少 12 个字符的密码。新 Host 在首次启动时通过 `ORBIT_PASSWORD` 设置初始密码。已有本地 Host 可先在 Compute 卡片中改密，再切换到远端监听。

```sh
export ORBIT_BIND_ADDRESS=0.0.0.0
export ORBIT_TLS_CERT=/absolute/path/to/fullchain.pem
export ORBIT_TLS_KEY=/absolute/path/to/privkey.pem
read -rs ORBIT_PASSWORD
export ORBIT_PASSWORD
pnpm host
```

客户端可填写 `compute.example.com:8787` 或完整的 `wss://compute.example.com:8787`。桌面客户端和本机默认 Vite 页面可直接发起连接。单独部署的浏览器前端需要在 Host 的 `ORBIT_CLIENT_ORIGINS` 中加入页面 origin，多个 origin 用逗号分隔。

### Ubuntu 18.04 目标机

Ubuntu 18.04 的 glibc 2.27 无法运行官方 Node 24。可以在较新的 Linux 容器里运行 Host，并让宿主机运行 Codex。下面的示例使用一个已有的 Ubuntu 22.04 镜像。`ORBIT_IMAGE` 可以换成其他兼容镜像，镜像需要 `sh` 和安装 SQLite 原生依赖所需的环境。

在本机运行 `pnpm --filter @orbit/host build`，把 `orbit/server/dist/` 和 `orbit/server/package.json` 复制到远端 `$DEPLOY/host/`，把 `scripts/codex-socket.py` 复制到 `$DEPLOY/`。将经过校验的官方 Linux x64 Node 24 发行包解压到 `$DEPLOY/node-v24.22.3-linux-x64/`，将完整 Codex 包解压到可访问的位置。保留与 Codex 二进制同包的运行组件。

在远端的两个终端运行以下命令，替换绝对路径。部署目录应是当前用户拥有的私有目录。

```sh
export DEPLOY=/absolute/path/to/orbit-deploy
export CODEX=/absolute/path/to/full-codex/bin/codex
umask 077
mkdir -p "$DEPLOY/data" "$DEPLOY/workspace"
python3 "$DEPLOY/codex-socket.py" "$DEPLOY/codex.sock" "$CODEX"
```

```sh
export DEPLOY=/absolute/path/to/orbit-deploy
export ORBIT_IMAGE=nvidia/cuda:12.1.1-cudnn8-devel-ubuntu22.04
docker run --rm --pull=never --network host \
  --user "$(id -u):$(id -g)" \
  --volume "$DEPLOY:$DEPLOY" --workdir "$DEPLOY/host" \
  --env HOME="$DEPLOY" --env ORBIT_DATA_DIR="$DEPLOY/data" \
  --env ORBIT_WORKSPACE_ROOT="$DEPLOY/workspace" \
  --env ORBIT_CODEX_SOCKET="$DEPLOY/codex.sock" \
  --entrypoint /bin/sh "$ORBIT_IMAGE" -c '
    set -eu
    export PATH="$HOME/node-v24.22.3-linux-x64/bin:$PATH"
    npm pkg set --json "allowScripts.better-sqlite3=true"
    npm install --omit=dev --no-audit --no-fund
    exec node dist/index.js
  '
```

使用本机初始密码连接容器内的 Host。远端直连时，将上面的绑定地址、证书和密码设置传入容器。`workspace` 里的文件由 Agent 操作。容器中的工作路径与宿主机保持一致，Codex 通过本机私有 Unix socket 接收请求，并继续使用宿主机的登录。若桥接进程被强制终止，重新启动前删除该部署目录内残留的 `codex.sock`。

## 连接客户端

首次打开客户端时，注册一个本机账户。账户和对应的 Agent、Compute 配置保存在当前设备，登录后加载对应配置。连接 Compute 时使用对应的 Host 密码。

1. 打开「Compute」，点「添加 Compute」，输入服务器地址和密码。可以连接多台 Compute，每张卡片显示各自的连接状态。
2. 在「Agents」里新建 Agent，选择一台 Compute。可在「高级设置」中选择工作目录和执行权限。默认使用 Compute 的工作根目录，权限为只读。
3. 在私聊发送消息。短暂断线后客户端会续接事件。Android 重新打开时会恢复本机登录，并自动重连之前成功连接过的 Compute；首次更新后，需要手动连接一次以保存服务器凭据。退出登录会清除登录状态，服务器凭据保存在 Android 应用私有数据中。连接已有 Host 时，选择「导入 Agent」可继续已有的聊天。
4. 连接后，可以在对应 Compute 卡片上点「修改密码」。当前客户端用新密码重连，其他客户端需重新输入。

在私聊顶部可以切换 Session、新建 Session，或打开这台 Compute 工作根目录下已有的 Codex 会话。初次打开显示最近十条消息，上滑可加载更早记录。接入的会话先进入监看，选择「继续对话」后可以发送。独立 Codex 进程的历史按已保存的记录定期刷新，Orbit 发起的回合实时显示。

需要 Agent 主动向已有 Codex 会话发送消息时，在 macOS Host 停止服务，从「完整权限 Agent」选择发起消息的 Agent，再启动 Host。用自然语言要求它通过 `codex exec resume --all <会话名或 ID> <消息>` 继续同一 Codex 用户的原会话。`--all` 允许按名称查找其他工作目录的会话。同名会话用 ID 指定。

命令行启动 Host 时可设置 `ORBIT_FULL_ACCESS_AGENT_ID` 为现有 Orbit Agent 的 ID。完整权限默认关闭。开启后，能登录 Host 的客户端可以通过该 Agent 使用 Host 所在系统用户的文件和网络权限。由 `codex exec resume` 启动的回合使用子 Codex 进程自己的执行配置。

想继续其他项目的历史会话，可以在 macOS Host 应用中停止服务，在「额外工作目录」点击「添加…」并选择项目目录，再启动 Host。命令行部署可设置 `ORBIT_CODEX_SESSION_ROOTS='["/absolute/path/to/project"]'`。选中的目录及其子目录内的历史会话可发现和继续。创建 Agent 时仍以 `ORBIT_WORKSPACE_ROOT` 为其可选工作目录。

个人 Host 可以设置 `ORBIT_CODEX_SESSION_SCOPE=account`，让通过 Host 认证的客户端查找同一 Codex 账号下未归档的 CLI、编辑器和其他顶层会话。默认值 `workspace` 将搜索结果限制在已授权目录内。Account 模式下，未授权或已经不存在的目录中的会话仅供查看历史。

升级旧版本时，首次注册的本机账户会接收原有的 Compute 和 Agent 记录。旧桌面端的 SSH 主机名和 Host 端口会转换成直接连接地址。升级并启用远端监听后，即可用服务器密码连接这些 Host。

桌面应用依赖 Node.js 24 LTS、pnpm 11、Rust 和当前系统的 Tauri 构建环境。macOS 开发和打包命令：

```sh
pnpm install --frozen-lockfile
pnpm desktop
pnpm --filter @orbit/desktop tauri build --bundles app
```

构建的应用位于 `orbit/desktop/src-tauri/target/release/bundle/macos/Orbit.app`。Windows 和 Linux 桌面使用相应系统的 Tauri 构建工具。

## 构建 Android APK

安装 JDK 21、Android SDK Platform 36、Build-Tools 36、Platform-Tools 和 NDK `27.0.12077973`。将 `JAVA_HOME`、`ANDROID_HOME` 和 `NDK_HOME` 指向对应的安装目录，并将 `adb` 加入 `PATH`。以下命令构建适用于 ARM64 手机的调试包。

```sh
pnpm install --frozen-lockfile
rustup target add aarch64-linux-android
pnpm android:build --debug --target aarch64
adb install -r orbit/desktop/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
```

启动 Android 模拟器后，可用 `pnpm android` 打开支持热更新的开发版。

### 在手机上连接 Mac

1. 将手机和 Mac 接入同一个局域网，在 Mac 上打开 Orbit Host 应用并点击「启动 Host」，或按「同一局域网内」在终端启动。
2. 在 Android 客户端注册本机账户，打开「Compute → 添加 Compute」，填入 `wss://<Mac 的局域网 IP>:8787`、Host 密码和 Host 显示的 SHA-256 指纹。
3. 连接成功后创建 Agent 并发消息。

Android Studio 模拟器可直接使用 Mac 的局域网 IP 连接这种 Host。

## 验证

```sh
pnpm check
pnpm test
pnpm build
```

Host 回归测试覆盖密码校验、改密后旧连接失效、状态持久化、并发会话和 Codex 恢复。需要在浏览器调试 Vue 时，运行 `pnpm --filter @orbit/desktop dev`，在 Vite 页面添加 `127.0.0.1:8787` 并输入 Host 密码。
