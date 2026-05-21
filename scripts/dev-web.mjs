import { spawn } from 'node:child_process';

const isWindows = process.platform === 'win32';
const npmCommand = isWindows ? process.env.ComSpec || 'cmd.exe' : 'npm';

const children = [];
let shuttingDown = false;

const spawnTask = (label, args, cwd) => {
  const commandArgs = isWindows ? ['/d', '/s', '/c', `npm.cmd ${args.join(' ')}`] : args;
  const child = spawn(npmCommand, commandArgs, {
    cwd,
    stdio: 'inherit',
    env: process.env,
  });

  child.on('exit', (code, signal) => {
    if (shuttingDown) {
      return;
    }

    const detail = signal ? `signal ${signal}` : `code ${code ?? 0}`;
    console.error(`[${label}] exited with ${detail}`);
    shutdown(code ?? 1);
  });

  child.on('error', (error) => {
    if (shuttingDown) {
      return;
    }

    console.error(`[${label}] failed to start: ${error.message}`);
    shutdown(1);
  });

  children.push(child);
  return child;
};

const shutdown = (exitCode = 0) => {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;

  for (const child of children) {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  }

  setTimeout(() => process.exit(exitCode), 200);
};

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

spawnTask('api', ['--prefix', 'server', 'run', 'dev'], process.cwd());
spawnTask('web', ['--prefix', 'lib-mgmt', 'run', 'dev'], process.cwd());
