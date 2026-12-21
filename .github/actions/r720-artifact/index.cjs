'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');

const projects = {
  'odenknight/gkos-engine-rust': 'ci-art-gkos-rust',
  'odenknight/marshal-008-os': 'ci-art-marshal',
  'odenknight/kosmos-oden': 'ci-art-kosmos',
};
const read = (name) => (process.env['INPUT_' + name.toUpperCase()] || '').trim();
const host = read('host');
const hostKey = read('host-key');
const knownHost = '[' + host + ']:2224 ' + hostKey;
if (!require('node:net').isIPv4(host) || !/^ssh-ed25519 [A-Za-z0-9+/=]+$/.test(hostKey)) {
  console.error('R720 artifact host settings are missing or invalid');
  process.exit(1);
}
const numbers = /^[1-9][0-9]{0,19}$/;
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,149}$/;

function inDirectory(root, candidate) {
  const relative = path.relative(root, candidate);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
}

function logicalName(file) {
  if (typeof file !== 'string' || file.length > 1024 || file.split('/').some(
    (part) => !part || part.startsWith('.') || /[<>:"\\|?*\x00-\x1f]/.test(part) ||
      /[ .]$/.test(part) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part),
  )) throw new Error('Invalid portable artifact file name');
  return file;
}

function digest(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(1024 * 1024);
    let count;
    while ((count = fs.readSync(fd, bytes, 0, bytes.length, null))) hash.update(bytes.subarray(0, count));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function sftpQuoted(value) {
  // The SFTP client uses its own command parser and glob expansion.
  const portable = value.split(path.sep).join('/');
  if (/["\\\r\n*?[\]]/.test(portable)) throw new Error('Unsupported character in SFTP path');
  return '"' + portable + '"';
}

function sftp(user, temporary, commands) {
  const batch = path.join(temporary, 'batch.txt');
  fs.writeFileSync(batch, commands.join('\n') + '\n');
  const identity = path.join(temporary, 'identity');
  const hostFile = path.join(temporary, 'known_hosts');
  const result = spawnSync('sftp', [
    '-b', batch, '-P', '2224', '-i', identity, '-oBatchMode=yes',
    '-oIdentitiesOnly=yes', '-oStrictHostKeyChecking=yes',
    '-oUserKnownHostsFile=' + sftpQuoted(hostFile), '-oGlobalKnownHostsFile=none',
    '-oConnectTimeout=15', '-oServerAliveInterval=15', '-oServerAliveCountMax=3',
    user + '@' + host,
  ], { encoding: 'utf8', timeout: 20 * 60 * 1000, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('SFTP failed: ' + (result.stderr || 'exit ' + result.status).trim());
}

function configureKey(temporary) {
  const encoded = read('key');
  if (!encoded || !/^[A-Za-z0-9+/=]+$/.test(encoded)) throw new Error('R720 credential is unavailable');
  const identity = path.join(temporary, 'identity');
  fs.writeFileSync(identity, Buffer.from(encoded, 'base64'), { mode: 0o600, flag: 'wx' });
  if (process.platform === 'win32') {
    const current = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
    const sid = current.stdout?.match(/S-1-[0-9-]+/)?.[0];
    if (current.status !== 0 || !sid) throw new Error('Unable to determine Windows service account SID');
    const acl = spawnSync('icacls', [identity, '/inheritance:r', '/grant:r', '*' + sid + ':(R)'],
      { encoding: 'utf8', windowsHide: true });
    if (acl.status !== 0) throw new Error('Unable to protect the Windows SSH credential file');
  }
  fs.writeFileSync(path.join(temporary, 'known_hosts'), knownHost + '\n');
}

function selectFiles(patterns, allowedRoots) {
  const found = new Set();
  const anchors = [];
  for (const line of patterns.split(/\r?\n/).map((text) => text.trim()).filter(Boolean)) {
    const pattern = path.resolve(line).split(path.sep).join('/');
    const firstGlob = pattern.search(/[*?[\]{}]/);
    const prefix = firstGlob < 0 ? '' : pattern.slice(0, firstGlob);
    const anchor = firstGlob < 0 ? path.dirname(pattern) : prefix.endsWith('/') ? prefix.slice(0, -1) : path.dirname(prefix);
    const targets = firstGlob < 0 ? (fs.existsSync(pattern) ? [pattern] : []) : fs.globSync(pattern);
    for (const target of targets) {
      const stat = fs.lstatSync(target);
      const entries = stat.isDirectory() ? fs.globSync('**/*', { cwd: target }).map((p) => path.join(target, p)) : [target];
      for (const entry of entries) {
        const absolute = path.resolve(entry);
        if (!fs.lstatSync(absolute).isFile()) continue;
        if (!allowedRoots.some((root) => inDirectory(root, absolute) && inDirectory(root, fs.realpathSync(absolute)))) {
          throw new Error('Artifact input leaves the workspace or runner temp directory');
        }
        found.add(absolute);
        anchors.push(stat.isDirectory() && firstGlob < 0 ? target : anchor);
      }
    }
  }
  if (!found.size) return [];
  let common = path.resolve(anchors[0]);
  for (const anchor of anchors) {
    while (!inDirectory(common, path.resolve(anchor))) {
      const parent = path.dirname(common);
      if (parent === common) throw new Error('Artifact inputs do not share a filesystem root');
      common = parent;
    }
  }
  return [...found].sort().map((file) => ({ file, name: logicalName(path.relative(common, file).split(path.sep).join('/')) }));
}

function upload(user, temporary, remote, runId, attempt) {
  const roots = [process.env.GITHUB_WORKSPACE, process.env.RUNNER_TEMP].map((root) => fs.realpathSync(root));
  const files = selectFiles(read('path'), roots);
  if (!files.length) {
    const behavior = read('if-no-files-found') || 'warn';
    if (behavior === 'error') throw new Error('No artifact files matched');
    if (behavior === 'warn') console.log('::warning::No artifact files matched');
    return false;
  }
  const retention = Number(read('retention-days') || '90');
  if (!Number.isInteger(retention) || retention < 1 || retention > 90) throw new Error('Retention must be 1–90 days');
  const parent = '/data/' + runId + '/' + attempt;
  const staging = parent + '/.incoming-' + randomUUID();
  const operations = ['-mkdir /data/' + runId, '-mkdir ' + parent, 'mkdir ' + staging];
  const manifest = { version: 1, retentionDays: retention, files: [] };
  for (const {file, name} of files) {
    const index = manifest.files.length;
    const blob = path.join(temporary, 'blob-' + index);
    fs.copyFileSync(file, blob);
    manifest.files.push({ name, sha256: digest(blob), executable: Boolean(fs.statSync(file).mode & 0o111) });
    operations.push('put ' + sftpQuoted(blob) + ' ' + staging + '/' + index);
  }
  const metadata = path.join(temporary, 'manifest.json');
  fs.writeFileSync(metadata, JSON.stringify(manifest));
  operations.push('put ' + sftpQuoted(metadata) + ' ' + staging + '/manifest.json', 'rename ' + staging + ' ' + remote);
  sftp(user, temporary, operations);
  console.log('Saved ' + files.length + ' file(s) to R720');
  return true;
}

function checkDestination(root, destination) {
  let current = destination;
  while (inDirectory(root, current)) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('Symbolic link in download destination');
    if (current === root) return;
    current = path.dirname(current);
  }
  throw new Error('Download destination escapes the runner filesystem');
}

function download(user, temporary, remote) {
  const roots = [process.env.GITHUB_WORKSPACE, process.env.RUNNER_TEMP].map((root) => path.resolve(root));
  const destination = path.resolve(read('path') || process.env.GITHUB_WORKSPACE);
  const root = roots.find((candidate) => inDirectory(candidate, destination));
  if (!root) throw new Error('Download destination must be inside the workspace or runner temp directory');

  const manifestPath = path.join(temporary, 'manifest.json');
  sftp(user, temporary, ['get ' + remote + '/manifest.json ' + sftpQuoted(manifestPath)]);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.version !== 1 || !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > 20000) {
    throw new Error('Invalid artifact manifest');
  }
  const names = new Set();
  const files = manifest.files.map((file, index) => {
    const name = logicalName(file.name);
    const normalized = name.toLowerCase();
    if (names.has(normalized) || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('Invalid artifact manifest entry');
    names.add(normalized);
    const output = path.resolve(destination, name);
    checkDestination(root, output);
    if (fs.existsSync(output)) throw new Error('Download destination file already exists: ' + name);
    return { ...file, output, blob: path.join(temporary, 'blob-' + index) };
  });
  sftp(user, temporary, files.map(({blob}, index) => 'get ' + remote + '/' + index + ' ' + sftpQuoted(blob)));
  for (const file of files) {
    if (digest(file.blob) !== file.sha256) throw new Error('Artifact checksum mismatch: ' + file.name);
  }
  for (const {blob, output, executable} of files) {
    checkDestination(root, output);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(blob, output, fs.constants.COPYFILE_EXCL);
    if (executable && process.platform !== 'win32') fs.chmodSync(output, 0o755);
  }
  console.log('Retrieved and verified ' + files.length + ' file(s) from R720');
  return true;
}


function downloadArchive(user, temporary, runId, artifactId) {
  const remote = '/archive/' + runId + '/' + artifactId;
  const archive = path.join(temporary, 'artifact.zip');
  const metadata = path.join(temporary, 'metadata.json');
  sftp(user, temporary, [
    'get ' + remote + '/metadata.json ' + sftpQuoted(metadata),
    'get ' + remote + '/artifact.zip ' + sftpQuoted(archive),
  ]);
  const receipt = JSON.parse(fs.readFileSync(metadata, 'utf8'));
  if (receipt.repository.toLowerCase() !== process.env.GITHUB_REPOSITORY.toLowerCase() ||
      String(receipt.artifact.id) !== artifactId ||
      String(receipt.artifact.workflow_run?.id || 'unattributed-run') !== runId ||
      'sha256:' + digest(archive) !== receipt.archive_digest) {
    throw new Error('Historical artifact identity or checksum mismatch');
  }
  const destination = path.resolve(read('path') || process.env.GITHUB_WORKSPACE);
  const roots = [process.env.GITHUB_WORKSPACE, process.env.RUNNER_TEMP].map((root) => path.resolve(root));
  const root = roots.find((candidate) => inDirectory(candidate, destination));
  if (!root) throw new Error('Archive destination must be inside the workspace or runner temp directory');
  for (const name of ['artifact.zip', 'metadata.json']) {
    const output = path.join(destination, name);
    checkDestination(root, output);
    if (fs.existsSync(output)) throw new Error('Archive destination already contains ' + name);
  }
  fs.mkdirSync(destination, { recursive: true });
  fs.copyFileSync(archive, path.join(destination, 'artifact.zip'), fs.constants.COPYFILE_EXCL);
  fs.copyFileSync(metadata, path.join(destination, 'metadata.json'), fs.constants.COPYFILE_EXCL);
  console.log('Retrieved and verified archived GitHub artifact ' + artifactId + ' from R720');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'artifact-path=' + remote + '\n');
}

function main() {
  const user = projects[(process.env.GITHUB_REPOSITORY || '').toLowerCase()];
  const runId = read('run-id') || process.env.GITHUB_RUN_ID;
  const attempt = read('run-attempt') || process.env.GITHUB_RUN_ATTEMPT;
  const artifact = read('name');
  if (read('operation') === 'download-archive') {
    const artifactId = read('archive-id');
    if (!user || (!numbers.test(runId) && runId !== 'unattributed-run') || !numbers.test(artifactId)) {
      throw new Error('Invalid repository, source run ID, or historic artifact ID');
    }
    const temporary = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'r720-archive-'));
    try {
      configureKey(temporary);
      downloadArchive(user, temporary, runId, artifactId);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
    return;
  }
  if (!user || !numbers.test(runId) || !numbers.test(attempt) || !namePattern.test(artifact)) {
    throw new Error('Invalid repository, run, attempt, or artifact name');
  }
  const operation = read('operation');
  if (operation !== 'upload' && operation !== 'download') throw new Error('Expected upload or download');
  if (operation === 'upload' && (runId !== process.env.GITHUB_RUN_ID || attempt !== process.env.GITHUB_RUN_ATTEMPT)) {
    throw new Error('Uploads must use the current workflow run and attempt');
  }
  const remote = '/data/' + runId + '/' + attempt + '/' + artifact;
  const temporary = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'r720-artifact-'));
  try {
    configureKey(temporary);
    const transferred = operation === 'upload'
      ? upload(user, temporary, remote, runId, attempt)
      : download(user, temporary, remote);
    if (transferred) {
      console.log('Pool-Large artifact ' + process.env.GITHUB_REPOSITORY + '/' + runId + '/' + attempt + '/' + artifact);
      if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'artifact-path=' + remote + '\n');
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error('R720 artifact transfer failed: ' + error.message);
  process.exitCode = 1;
}