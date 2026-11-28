import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';

export function isPrivateIpv4(address: string) {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

export function readLanTls(dataDir: string) {
  const directory = join(dataDir, 'lan-tls');
  if (!existsSync(directory)) {
    const staging = mkdtempSync(join(dataDir, 'lan-tls-'));
    try {
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
        '-sha256', '-days', '3650', '-subj', '/CN=Orbit LAN Host',
        '-addext', 'basicConstraints=critical,CA:FALSE',
        '-addext', 'extendedKeyUsage=serverAuth',
        '-keyout', join(staging, 'key.pem'), '-out', join(staging, 'cert.pem'),
      ], { timeout: 10_000, stdio: ['ignore', 'ignore', 'pipe'] });
      renameSync(staging, directory);
    } catch (cause) {
      rmSync(staging, { recursive: true, force: true });
      throw new Error('无法生成局域网证书，请确认已安装 OpenSSL。', { cause });
    }
  }
  return { cert: readFileSync(join(directory, 'cert.pem')), key: readFileSync(join(directory, 'key.pem')) };
}
