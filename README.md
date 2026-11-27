# Orbit

Orbit 是一个通过 SSH 与远端 Agent 聊天的桌面客户端。先创建 Agent，它会立即出现在私聊列表。为 Agent 选择服务器、Harness 后端与工作目录后，就能发消息、查看执行进度或停止回合。Orbit Host 负责远端执行和保存历史。客户端关掉以后，Host 仍能继续执行。

```text
Vue 3 桌面界面 → 本地 OpenSSH 转发 → 远端 Orbit Host（tRPC WebSocket）
                                      ├─ SQLite WAL
                                      └─ Codex App Server（stdio）
```

## 启动远端 Host

依赖 Node.js 24 LTS、pnpm 11、完整的 Codex CLI 发行包，以及远端用户已经配置好的 Codex 登录。将项目复制到目标机，在仓库根目录执行：

```sh
pnpm install --frozen-lockfile
pnpm --filter @orbit/host build

export ORBIT_WORKSPACE_ROOT=/absolute/path/to/workspaces
export ORBIT_CODEX=/absolute/path/to/codex
pnpm host
```

Host 默认只监听 `127.0.0.1:8787`，首次启动生成 `~/.orbit/token`。在目标机上读取这个文件，将令牌填入客户端。可以用 `ORBIT_DATA_DIR` 更换 SQLite 和令牌所在目录，用 `ORBIT_PORT` 更换端口。数据目录应由运行用户独占，放在本地磁盘上。

首次从终端启动方便查看日志。长期使用时，将同一命令交给目标机的进程管理器，并以已登录 Codex 的普通用户运行。Host 与客户端的 SSH 隧道是独立进程。

### Ubuntu 18.04 目标机

Ubuntu 18.04 的 glibc 2.27 无法运行官方 Node 24。可以在较新的 Linux 容器里运行 Host，并让宿主机运行 Codex。下面的示例使用一个已有的 Ubuntu 22.04 镜像。`ORBIT_IMAGE` 可以换成其他兼容镜像，镜像需要 `sh` 和安装 SQLite 原生依赖所需的环境。

在本机运行 `pnpm --filter @orbit/host build`，把 `apps/host/dist/` 和 `apps/host/package.json` 复制到远端 `$DEPLOY/host/`，把 `scripts/codex-socket.py` 复制到 `$DEPLOY/`。将经过校验的官方 Linux x64 Node 24 发行包解压到 `$DEPLOY/node-v24.22.3-linux-x64/`，将完整 Codex 包解压到可访问的位置。保留与 Codex 二进制同包的运行组件。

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

Host 令牌在 `$DEPLOY/data/token`。`workspace` 里的文件由 Agent 操作。容器中的工作路径与宿主机保持一致，Codex 通过本机私有 Unix socket 接收请求，并继续使用宿主机的登录。若桥接进程被强制终止，重新启动前删除该部署目录内残留的 `codex.sock`。

## 连接桌面客户端

1. 打开左侧「Agents」并点「新建 Agent」。填写名称和角色说明，选择 Compute 与 Harness 后端。当前可运行 Codex CLI。Compute 也可以稍后在「Agent 设置」里选择。
2. 在「Compute」里填入机器的 SSH 地址、用户名、SSH 端口和 Orbit Host 端口。Host 端口默认为 `8787`。本机用 OpenSSH 密钥或 `ssh-agent` 登录，首次连接先核对主机指纹并写入系统 `known_hosts`。
3. 创建后到「聊天」打开对应的私聊，点「连接 Agent」并输入 Host 令牌。在「高级设置」里可选择工作目录和执行权限。默认使用 Compute 的工作根目录，权限为只读。
4. 在私聊发送消息。短暂断线后客户端会续接事件。重开后 Agent 和服务器配置仍会显示，输入令牌即可加载远端历史。切换服务器时会打开该服务器上的私聊，切回即可继续原会话。

升级旧版本时，已保存的 SSH 地址会出现在左侧「Compute」。选择对应机器的「导入 Agent」，输入令牌即可打开旧 Agent 和聊天记录。Agent 的配置保存在客户端，消息和 Codex 会话保存在各自的 Host。

桌面应用依赖 Node.js 24 LTS、pnpm 11、Rust 和当前系统的 Tauri 构建环境。macOS 开发和打包命令：

```sh
pnpm install --frozen-lockfile
pnpm desktop
pnpm --filter @orbit/desktop tauri build --bundles app
```

构建的应用位于 `apps/desktop/src-tauri/target/release/bundle/macos/Orbit.app`。Windows 和 Linux 桌面使用相应系统的 Tauri 构建工具。此版本在 macOS 构建与验收，Android 和群聊留待后续。

## 验证

```sh
pnpm check
pnpm test
pnpm build
```

Host 回归测试通过模拟的 Codex stdio 验证令牌、工作目录约束、发送去重、事件补发、Host 重启和会话恢复。需要在浏览器调试 Vue 时，可以运行 `pnpm --filter @orbit/desktop dev`，并在终端单独建立转发：

```sh
ssh -NT -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=yes \
  -L 127.0.0.1:18787:127.0.0.1:8787 -p 22 orbit@compute.example.com
```

在 Vite 页面输入本地转发端口 `18787` 和 Host 令牌。发布的桌面应用自行管理 SSH 隧道。
