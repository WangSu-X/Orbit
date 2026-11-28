import { isTauri } from '@tauri-apps/api/core';

export function normalizeServerAddress(value: string) {
  const invalid = '请输入有效的服务器地址。';
  const address = value.trim();
  if (!address || address.length > 2048 || /[?#\\\s]/.test(address)) throw new Error(invalid);
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(address);
  const authority = address.split('/')[0];
  let url: URL;
  try { url = new URL(hasScheme ? address : `wss://${address}`); }
  catch { throw new Error(invalid); }
  if (url.username || url.password || url.port === '0' || !['/', '/orbit', '/orbit/'].includes(url.pathname)) {
    throw new Error(invalid);
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (!hasScheme) {
    if (loopback) url.protocol = 'ws:';
    if (!/:\d+$/.test(authority)) url.port = '8787';
    else if (loopback && !url.port && authority.endsWith(':443')) url.port = '443';
  }
  if (url.protocol === 'ws:' && !loopback) throw new Error('远程 Compute 需要使用 wss:// 地址。');
  if (url.protocol === 'ws:' && url.hostname === '[::1]' && isTauri()) {
    throw new Error('桌面客户端请使用 localhost 或 wss:// 地址。');
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error(invalid);
  url.pathname = '/orbit';
  return url.href;
}

export function serverAddress({ address }: { address: string }) {
  return new URL(address).origin;
}

export function normalizeFingerprint(input: string, address: string) {
  const fingerprint = input.replace(/[:\s]/g, '').toLowerCase();
  if (!fingerprint) return undefined;
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error('请输入完整的 SHA-256 证书指纹。');
  if (!address.startsWith('wss:') || !isTauri()) throw new Error('证书指纹需要在 Orbit 应用中配合 WSS 地址使用。');
  return fingerprint;
}
