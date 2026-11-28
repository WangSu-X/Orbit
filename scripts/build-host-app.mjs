import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) {
  throw new Error('请在目标架构的 Mac 上构建 Orbit Host。');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const macSource = join(root, 'orbit/server/macos');
const output = join(root, 'dist/host-macos');
const staging = await mkdtemp(join(tmpdir(), 'orbit-host-app-'));
const arch = process.arch;
const nodeVersion = 'v24.22.3';
const nodeFolder = `node-${nodeVersion}-darwin-${arch}`;
const archiveName = `${nodeFolder}.tar.gz`;
const checksums = {
  arm64: 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd',
  x64: '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7',
};

function run(command, args, cwd = root) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

async function checksum(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

async function nodeArchive() {
  const cache = join(homedir(), 'Library/Caches/Orbit Host');
  const archive = join(cache, archiveName);
  try {
    if (await checksum(archive) === checksums[arch]) return archive;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(cache, { recursive: true });
  const download = join(staging, archiveName);
  const source = process.env.ORBIT_NODE_DIST_URL || 'https://nodejs.org/dist';
  run('curl', ['-fLsS', '--retry', '2', '--connect-timeout', '10', '--max-time', '120', '-o', download,
    `${source.replace(/\/$/, '')}/${nodeVersion}/${archiveName}`]);
  if (await checksum(download) !== checksums[arch]) throw new Error('Node.js 归档的 SHA-256 校验失败。');
  await cp(download, archive);
  return archive;
}

try {
  const bundle = join(staging, 'Orbit Host.app');
  const contents = join(bundle, 'Contents');
  const macOS = join(contents, 'MacOS');
  const resources = join(contents, 'Resources');
  await mkdir(macOS, { recursive: true });
  await mkdir(resources, { recursive: true });

  const swiftArch = arch === 'x64' ? 'x86_64' : arch;
  run('xcrun', ['swiftc', '-swift-version', '5', '-target', `${swiftArch}-apple-macosx13.5`, '-O',
    join(macSource, 'main.swift'), '-o', join(macOS, 'Orbit Host')]);
  await cp(join(macSource, 'info.plist'), join(contents, 'Info.plist'));
  run('sips', ['-s', 'format', 'icns', join(root, 'orbit/desktop/src-tauri/icons/icon.png'), '--out', join(resources, 'Orbit.icns')]);

  const archive = await nodeArchive();
  run('tar', ['-xzf', archive, '-C', staging, `${nodeFolder}/bin/node`, `${nodeFolder}/LICENSE`]);
  await cp(join(staging, nodeFolder, 'bin/node'), join(resources, 'node'));
  await cp(join(staging, nodeFolder, 'LICENSE'), join(resources, 'Node-LICENSE.txt'));

  run('pnpm', ['--filter', '@orbit/host', 'build']);
  const workspace = join(staging, 'workspace');
  for (const path of ['orbit/server', 'orbit/desktop']) {
    await mkdir(join(workspace, path), { recursive: true });
    await cp(join(root, path, 'package.json'), join(workspace, path, 'package.json'));
  }
  for (const filename of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    await cp(join(root, filename), join(workspace, filename));
  }
  await cp(join(root, 'orbit/server/dist'), join(workspace, 'orbit/server/dist'), { recursive: true });
  const deployment = join(staging, 'deployment');
  run('pnpm', ['--filter', '@orbit/host', 'deploy', '--legacy', '--prod', '--config.hoistWorkspacePackages=false', deployment], workspace);
  const server = join(resources, 'server');
  await mkdir(server);
  for (const path of ['dist', 'node_modules', 'package.json']) {
    await rename(join(deployment, path), join(server, path));
  }
  const bundledServer = await realpath(server);
  for (const item of await readdir(bundledServer, { recursive: true, withFileTypes: true })) {
    if (!item.isSymbolicLink()) continue;
    const link = join(item.parentPath, item.name);
    if (!(await realpath(link)).startsWith(bundledServer + '/')) {
      throw new Error(`打包依赖指向应用外部：${link}`);
    }
  }
  run(join(resources, 'node'), ['-e', "const SQLite = require('better-sqlite3'); new SQLite(':memory:').close()"], server);
  const identity = process.env.ORBIT_CODESIGN_IDENTITY || '-';
  run('codesign', ['--force', '--sign', identity, bundle]);
  run('codesign', ['--verify', '--strict', bundle]);
  const zip = join(staging, 'Orbit-Host-macos.zip');
  run('ditto', ['-c', '-k', '--keepParent', bundle, zip]);
  await mkdir(output, { recursive: true });
  const app = join(output, 'Orbit Host.app');
  await rm(app, { recursive: true, force: true });
  run('ditto', [bundle, app]);
  await cp(zip, join(output, 'Orbit-Host-macos.zip'));
  console.log(app);
} finally {
  await rm(staging, { recursive: true, force: true });
}
