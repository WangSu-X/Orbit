use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader},
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    host: String,
    username: String,
    ssh_port: u16,
    host_port: u16,
    identity_file: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TunnelStatus {
    local_port: Option<u16>,
    error: Option<String>,
}

struct Tunnel {
    process: Child,
    local_port: u16,
    stderr: Arc<Mutex<VecDeque<String>>>,
}

impl Tunnel {
    fn error(&self) -> String {
        self.stderr.lock().map(|lines| {
            lines.iter().rev().find(|line| {
                let lower = line.to_ascii_lowercase();
                lower.contains("denied") || lower.contains("failed") || lower.contains("closed")
                    || lower.contains("refused") || lower.contains("reset") || lower.contains("timed out")
                    || lower.contains("could not") || lower.contains("offending")
            }).cloned().unwrap_or_else(|| "SSH 隧道连接已关闭。请核对主机指纹、网络与 SSH 密钥。".into())
        }).unwrap_or_else(|_| "SSH 隧道连接已关闭。".into())
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

#[derive(Default)]
struct TunnelState {
    active: Mutex<Option<Tunnel>>,
}

impl TunnelState {
    fn disconnect(&self) {
        if let Ok(mut active) = self.active.lock() {
            active.take();
        }
    }
}

fn ssh_program() -> Result<PathBuf, String> {
    #[cfg(windows)]
    let path = PathBuf::from(std::env::var_os("SystemRoot").ok_or("找不到 Windows 系统目录。")?)
        .join("System32").join("OpenSSH").join("ssh.exe");
    #[cfg(not(windows))]
    let path = PathBuf::from("/usr/bin/ssh");
    if !path.is_file() {
        return Err("本机找不到 OpenSSH 客户端。".into());
    }
    Ok(path)
}

fn start_tunnel(options: Connection) -> Result<Tunnel, String> {
    let user_valid = !options.username.is_empty() && options.username.len() <= 120
        && options.username.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    let host_valid = options.host.parse::<IpAddr>().is_ok()
        || (!options.host.is_empty() && options.host.len() <= 253 && !options.host.starts_with('-')
            && options.host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_')));
    if !user_valid || !host_valid || options.ssh_port == 0 || options.host_port == 0 {
        return Err("主机地址、用户名或端口格式不正确。".into());
    }

    let address = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .and_then(|listener| listener.local_addr()).map_err(|error| error.to_string())?;
    let mut command = Command::new(ssh_program()?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command.args([
        "-N", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no",
        "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=10",
        "-o", "ServerAliveCountMax=2", "-o", "ControlMaster=no", "-o", "ControlPath=none",
        "-p", &options.ssh_port.to_string(), "-l", &options.username, "-L",
        &format!("127.0.0.1:{}:127.0.0.1:{}", address.port(), options.host_port),
    ]);
    if let Some(identity) = options.identity_file.as_deref().filter(|path| !path.is_empty()) {
        command.args(["-i", identity, "-o", "IdentitiesOnly=yes"]);
    }
    let mut process = command.arg("--").arg(&options.host).stdin(Stdio::null()).stdout(Stdio::null())
        .stderr(Stdio::piped()).spawn().map_err(|error| format!("无法启动 OpenSSH：{error}"))?;
    let stderr = Arc::new(Mutex::new(VecDeque::new()));
    if let Some(stream) = process.stderr.take() {
        let output = Arc::clone(&stderr);
        thread::spawn(move || {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                if let Ok(mut lines) = output.lock() {
                    if lines.len() >= 12 { lines.pop_front(); }
                    lines.push_back(line.chars().take(300).collect());
                }
            }
        });
    }
    let mut tunnel = Tunnel { process, local_port: address.port(), stderr };
    let deadline = Instant::now() + Duration::from_secs(11);
    let socket = SocketAddr::from((Ipv4Addr::LOCALHOST, tunnel.local_port));
    while Instant::now() < deadline {
        if tunnel.process.try_wait().map_err(|error| error.to_string())?.is_some() {
            return Err(tunnel.error());
        }
        if TcpStream::connect_timeout(&socket, Duration::from_millis(100)).is_ok() {
            return Ok(tunnel);
        }
        thread::sleep(Duration::from_millis(90));
    }
    Err("SSH 隧道建立超时。".into())
}

#[tauri::command]
async fn connect_ssh(app: tauri::AppHandle, options: Connection) -> Result<u16, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<TunnelState>();
        let mut active = state.active.lock().map_err(|_| "SSH 状态暂时不可用。")?;
        active.take();
        let tunnel = start_tunnel(options)?;
        let local_port = tunnel.local_port;
        *active = Some(tunnel);
        Ok(local_port)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
fn ssh_status(state: tauri::State<TunnelState>) -> TunnelStatus {
    if let Ok(mut active) = state.active.try_lock() {
        if let Some(tunnel) = active.as_mut() {
            match tunnel.process.try_wait() {
                Ok(None) => return TunnelStatus { local_port: Some(tunnel.local_port), error: None },
                result => {
                    let error = result.err().map(|error| error.to_string()).unwrap_or_else(|| tunnel.error());
                    active.take();
                    return TunnelStatus { local_port: None, error: Some(error) };
                }
            }
        }
    }
    TunnelStatus { local_port: None, error: None }
}

#[tauri::command]
fn disconnect_ssh(state: tauri::State<TunnelState>) {
    state.disconnect();
}

pub fn run(builder: tauri::Builder<tauri::Wry>) {
    let app = builder
        .manage(TunnelState::default())
        .invoke_handler(tauri::generate_handler![
            connect_ssh,
            ssh_status,
            disconnect_ssh,
            crate::pinned_socket::open_pinned_socket,
            crate::pinned_socket::write_pinned_socket
        ])
        .build(tauri::generate_context!())
        .expect("could not initialize Orbit");
    app.run(|handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            handle.state::<TunnelState>().disconnect();
        }
    });
}
