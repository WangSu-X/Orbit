use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, ClientConfig, DigitallySignedStruct, Error, SignatureScheme};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{ipc::Channel, State};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};
use tokio_tungstenite::{connect_async_tls_with_config, Connector};

#[derive(Debug)]
struct FingerprintVerifier {
    fingerprint: String,
    schemes: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for FingerprintVerifier {
    fn verify_server_cert(
        &self,
        certificate: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        if format!("{:x}", Sha256::digest(certificate.as_ref())) != self.fingerprint {
            return Err(Error::InvalidCertificate(CertificateError::ApplicationVerificationFailure));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature(message, certificate, signature, &self.schemes)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(message, certificate, signature, &self.schemes)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.schemes.supported_schemes()
    }
}

#[derive(Clone, Default)]
pub struct PinnedSockets(Arc<Mutex<HashMap<String, mpsc::Sender<Message>>>>);

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum SocketEvent {
    Open,
    Message { text: String },
    Error { message: String },
    Close { code: u16 },
}

#[tauri::command]
pub fn open_pinned_socket(
    sockets: State<'_, PinnedSockets>,
    id: String,
    address: String,
    fingerprint: String,
    events: Channel<SocketEvent>,
) -> Result<(), String> {
    let request = address.into_client_request().map_err(|error| error.to_string())?;
    if request.uri().scheme_str() != Some("wss") || request.uri().path() != "/orbit" {
        return Err("证书指纹只能用于 Orbit 的 WSS 地址。".into());
    }
    if fingerprint.len() != 64 || !fingerprint.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("请输入完整的 SHA-256 证书指纹。".into());
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let verifier = FingerprintVerifier {
        fingerprint: fingerprint.to_ascii_lowercase(),
        schemes: provider.signature_verification_algorithms,
    };
    let tls = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| error.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();

    let (commands, mut incoming) = mpsc::channel(64);
    let sockets = sockets.inner().clone();
    {
        let mut sockets = sockets.0.lock().unwrap();
        if sockets.contains_key(&id) {
            return Err("连接 ID 已存在。".into());
        }
        sockets.insert(id.clone(), commands);
    }
    tauri::async_runtime::spawn(async move {
        let opening = connect_async_tls_with_config(request, None, false, Some(Connector::Rustls(Arc::new(tls))));
        let outcome = tokio::select! {
            response = tokio::time::timeout(Duration::from_secs(5), opening) => {
                match response {
                    Ok(Ok((stream, _))) => run_socket(stream, &mut incoming, &events).await,
                    Ok(Err(error)) => {
                        let message = if error.to_string().contains("ApplicationVerificationFailure") {
                            "服务器证书与已填写的指纹不一致。请在 Host 上核对指纹。".into()
                        } else {
                            format!("WSS 连接失败：{error}")
                        };
                        Err(message)
                    }
                    Err(_) => Err("WSS 连接超时，请检查服务器地址和网络。".into()),
                }
            }
            _ = incoming.recv() => Ok(1000),
        };
        sockets.0.lock().unwrap().remove(&id);
        let code = match outcome {
            Ok(code) => code,
            Err(message) => {
                let _ = events.send(SocketEvent::Error { message });
                1006
            }
        };
        let _ = events.send(SocketEvent::Close { code });
    });
    Ok(())
}

async fn run_socket<S>(
    mut stream: tokio_tungstenite::WebSocketStream<S>,
    commands: &mut mpsc::Receiver<Message>,
    events: &Channel<SocketEvent>,
) -> Result<u16, String>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    events.send(SocketEvent::Open).map_err(|error| error.to_string())?;
    loop {
        tokio::select! {
            command = commands.recv() => {
                match command {
                    Some(Message::Close(_)) | None => {
                        let _ = tokio::time::timeout(Duration::from_secs(1), stream.close(None)).await;
                        return Ok(1000);
                    }
                    Some(message) => stream.send(message).await.map_err(|error| error.to_string())?,
                }
            }
            frame = stream.next() => {
                match frame {
                    Some(Ok(Message::Text(text))) => events.send(SocketEvent::Message { text: text.to_string() })
                        .map_err(|error| error.to_string())?,
                    Some(Ok(Message::Close(frame))) => {
                        let _ = tokio::time::timeout(Duration::from_secs(1), stream.flush()).await;
                        return Ok(frame.map_or(1005, |frame| frame.code.into()));
                    }
                    Some(Ok(Message::Ping(_))) => stream.flush().await.map_err(|error| error.to_string())?,
                    Some(Ok(_)) => {}
                    Some(Err(error)) => return Err(error.to_string()),
                    None => return Ok(1006),
                }
            }
        }
    }
}

#[tauri::command]
pub async fn write_pinned_socket(
    sockets: State<'_, PinnedSockets>,
    id: String,
    text: Option<String>,
) -> Result<(), String> {
    let sender = sockets.0.lock().unwrap().get(&id).cloned();
    if let Some(sender) = sender {
        let message = text.map_or(Message::Close(None), |text| Message::Text(text.into()));
        sender.send(message).await.map_err(|_| "WSS 已断开。".to_string())?;
    }
    Ok(())
}
