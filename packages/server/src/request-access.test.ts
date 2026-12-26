import { describe, expect, it } from 'vitest';
import { checkAccess, loadAccessPolicy } from './request-access.js';

const HOST = 'dash.example.ts.net';
const policy = loadAccessPolicy({
  DASHBOARD_ALLOWED_LOGINS: ' Owner@example.com ',
  DASHBOARD_ALLOWED_HOSTS: HOST,
});
const proxied = { host: HOST, 'x-forwarded-for': '100.64.0.9', 'tailscale-user-login': 'owner@example.com' };
const denied = (reason: string) => ({ ok: false, reason });

describe('checkAccess', () => {
  it('admits the owner through the private address', () => {
    expect(checkAccess(proxied, policy)).toEqual({ ok: true });
    expect(checkAccess({ ...proxied, origin: `https://${HOST}` }, policy)).toEqual({ ok: true });
    expect(checkAccess({ ...proxied, host: `${HOST}:443`, origin: `https://${HOST}` }, policy)).toEqual({ ok: true });
  });

  it('admits a program on this machine', () => {
    expect(checkAccess({ host: '127.0.0.1:8083' }, policy)).toEqual({ ok: true });
    expect(checkAccess({ host: 'localhost:8083', origin: 'http://localhost:8083' }, policy)).toEqual({ ok: true });
  });

  it('refuses another tailnet user and a device with no user', () => {
    expect(checkAccess({ ...proxied, 'tailscale-user-login': 'other@example.com' }, policy)).toEqual(denied('login not allowed'));
    expect(checkAccess({ host: HOST, 'x-forwarded-for': '100.64.0.9' }, policy)).toEqual(denied('login not allowed'));
    expect(checkAccess({ host: HOST }, policy)).toEqual(denied('login not allowed'));
  });

  it('does not treat a proxied request as local because it names localhost', () => {
    expect(checkAccess({ host: 'localhost', 'x-forwarded-for': '100.64.0.9' }, policy)).toEqual(denied('login not allowed'));
  });

  it('refuses a page from another site, even in the owner\'s browser', () => {
    expect(checkAccess({ ...proxied, origin: 'https://evil.example' }, policy)).toEqual(denied('foreign origin'));
    expect(checkAccess({ host: '127.0.0.1:8083', origin: 'https://evil.example' }, policy)).toEqual(denied('foreign origin'));
    expect(checkAccess({ host: '127.0.0.1:8083', origin: 'http://127.0.0.1:9999' }, policy)).toEqual(denied('foreign origin'));
    expect(checkAccess({ host: '127.0.0.1:8083', origin: 'null' }, policy)).toEqual(denied('foreign origin'));
  });

  it('refuses a rebound hostname and a missing host', () => {
    expect(checkAccess({ host: 'evil.example:8083', origin: 'http://evil.example:8083' }, policy)).toEqual(denied('unknown host'));
    expect(checkAccess({}, policy)).toEqual(denied('missing or invalid host'));
  });

  it('admits nobody through the proxy when no login is configured', () => {
    const empty = loadAccessPolicy({ DASHBOARD_ALLOWED_HOSTS: HOST });
    expect(checkAccess(proxied, empty)).toEqual(denied('login not allowed'));
  });
});
