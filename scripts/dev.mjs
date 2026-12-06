import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultDevices = path.join(rootDir, 'config/devices.yaml');
const exampleDevices = path.join(rootDir, 'config/devices.yaml.example');

const env = {
  ...process.env,
  TAILNET_CONSOLE_AUTH_MODE: process.env.TAILNET_CONSOLE_AUTH_MODE ?? 'local-dev',
  TAILNET_CONSOLE_SSH_MODE: process.env.TAILNET_CONSOLE_SSH_MODE ?? 'mock',
  TAILNET_CONSOLE_HOST: process.env.TAILNET_CONSOLE_HOST ?? '127.0.0.1',
};

if (!env.DEVICES_CONFIG_PATH && !fs.existsSync(defaultDevices)) {
  env.DEVICES_CONFIG_PATH = exampleDevices;
  console.log('[dev] config/devices.yaml not found; using config/devices.yaml.example with mock SSH');
}

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const children = [
  spawn(npmCmd, ['run', 'dev:backend'], { cwd: rootDir, env, stdio: 'inherit' }),
  spawn(npmCmd, ['run', 'dev:frontend'], { cwd: rootDir, env, stdio: 'inherit' }),
];

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) {
      child.kill(signal);
    }
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

for (const child of children) {
  child.on('exit', (code) => {
    if (!shuttingDown) {
      shutdown('SIGTERM');
      process.exitCode = code ?? 1;
    }
  });
}
