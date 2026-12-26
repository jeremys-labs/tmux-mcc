import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Starts the real server: the unit tests cannot show that every route sits behind the check.
const HOST = 'dash.example.ts.net';
const owner = { host: HOST, 'x-forwarded-for': '100.64.0.9', 'tailscale-user-login': 'owner@example.com' };
const stranger = { ...owner, 'tailscale-user-login': 'other@example.com' };

let root: string;
let port: number;
let server: ChildProcess;
let output = '';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(free));
    });
  });
}

function status(pathname: string, headers: http.OutgoingHttpHeaders = {}, method = 'GET'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(method === 'POST' ? '{}' : undefined);
  });
}

const upgrade = (headers: http.OutgoingHttpHeaders = {}) => status('/ws/terminal/no-such-agent', {
  connection: 'Upgrade',
  upgrade: 'websocket',
  'sec-websocket-version': '13',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  ...headers,
});

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-access-'));
  fs.mkdirSync(path.join(root, 'agents'));
  fs.writeFileSync(path.join(root, 'config.yaml'), 'name: test\nagents:\n  probe:\n    name: Probe\n');
  port = await freePort();
  server = spawn(process.execPath, ['--import', 'tsx', path.join(import.meta.dirname, 'index.ts')], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      CONTENT_ROOT: root,
      AGENTS_DIR: path.join(root, 'agents'),
      // Startup sweeps mcc-* tmux sessions; a private socket dir keeps it off the live ones.
      TMUX_TMPDIR: root,
      SERVER_PORT: String(port),
      DASHBOARD_ALLOWED_LOGINS: 'owner@example.com',
      DASHBOARD_ALLOWED_HOSTS: HOST,
      GITHUB_WEBHOOK_SECRET: 'test-only',
      HOME_ASSISTANT_WEBHOOK_TOKEN: 'test-only',
    },
  });
  server.stdout?.on('data', (chunk) => { output += chunk; });
  server.stderr?.on('data', (chunk) => { output += chunk; });
  for (let i = 0; i < 100 && !output.includes('listening on'); i += 1) {
    if (server.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!output.includes('listening on')) throw new Error(`server did not start:\n${output}`);
}, 20_000);

afterAll(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill('SIGKILL');
    await exited;
  }
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('dashboard server access', () => {
  it.each(['/', '/api/health', '/api/config', '/api/terminal/agents', '/api/agent-status/stream'])(
    'refuses a stranger and a foreign page on %s',
    async (pathname) => {
      expect(await status(pathname, stranger)).toBe(403);
      expect(await status(pathname, { ...owner, origin: 'https://evil.example' })).toBe(403);
    },
  );

  it('serves the owner and local programs', async () => {
    expect(await status('/api/terminal/agents', owner)).toBe(200);
    expect(await status('/api/health')).toBe(200);
  });

  it('guards the terminal websocket', async () => {
    expect(await upgrade(stranger)).toBe(403);
    expect(await upgrade({ ...owner, origin: 'https://evil.example' })).toBe(403);
    expect(await upgrade({ origin: 'https://evil.example' })).toBe(403);
    expect(await upgrade({ ...owner, origin: `https://${HOST}` })).toBe(101);
  });

  it('leaves webhooks to their own signature check', async () => {
    const headers = { host: 'hooks.example', 'content-type': 'application/json' };
    expect(await status('/api/events/webhooks/github', headers, 'POST')).toBe(401);
    expect(await status('/api/events/webhooks/home-assistant', headers, 'POST')).toBe(401);
  });
});
