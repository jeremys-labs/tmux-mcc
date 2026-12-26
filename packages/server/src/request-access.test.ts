import { describe, expect, it } from 'vitest';
import type { IncomingHttpHeaders } from 'node:http';
import { checkAccess, loadAccessPolicy, type AccessPolicy } from './request-access.js';

const HOST = 'dash.example.ts.net';
const policy = loadAccessPolicy({
  DASHBOARD_ALLOWED_LOGINS: ' Owner@example.com ',
  DASHBOARD_ALLOWED_HOSTS: HOST,
});
const proxied = { host: HOST, 'x-forwarded-for': '100.64.0.9', 'tailscale-user-login': 'owner@example.com' };
const denied = (reason: string) => ({ ok: false, reason });
const check = (headers: IncomingHttpHeaders, rules: AccessPolicy, remoteAddress: string | undefined = '127.0.0.1') =>
  checkAccess({ headers, socket: { remoteAddress } }, rules);

describe('checkAccess', () => {
  it('admits the owner through the private address', () => {
    expect(check(proxied, policy)).toEqual({ ok: true });
    expect(check({ ...proxied, origin: `https://${HOST}` }, policy)).toEqual({ ok: true });
    expect(check({ ...proxied, host: `${HOST}:443`, origin: `https://${HOST}` }, policy)).toEqual({ ok: true });
  });

  it('admits a program on this machine', () => {
    expect(check({ host: '127.0.0.1:8083' }, policy)).toEqual({ ok: true });
    expect(check({ host: 'localhost:8083', origin: 'http://localhost:8083' }, policy)).toEqual({ ok: true });
  });

  it('refuses another tailnet user and a device with no user', () => {
    expect(check({ ...proxied, 'tailscale-user-login': 'other@example.com' }, policy)).toEqual(denied('login not allowed'));
    expect(check({ host: HOST, 'x-forwarded-for': '100.64.0.9' }, policy)).toEqual(denied('login not allowed'));
    expect(check({ host: HOST }, policy)).toEqual(denied('login not allowed'));
  });

  it.each(['192.168.7.50', '100.64.0.9', '::ffff:192.168.7.50', 'fd7a:115c:a1e0::9', ''])(
    'refuses a direct connection from %s whatever its headers say',
    (remote) => {
      expect(check({ host: 'localhost' }, policy, remote)).toEqual(denied('not a local connection'));
      expect(check(proxied, policy, remote)).toEqual(denied('not a local connection'));
    },
  );

  it.each(['::1', '::ffff:127.0.0.1'])('admits a program on this machine connecting from %s', (remote) => {
    expect(check({ host: 'localhost:8083' }, policy, remote)).toEqual({ ok: true });
  });

  it('compares logins without regard to case', () => {
    expect(check({ ...proxied, 'tailscale-user-login': 'Owner@Example.com' }, policy)).toEqual({ ok: true });
  });

  it.each(['x-forwarded-for', 'x-forwarded-host', 'tailscale-user-login', 'tailscale-headers-info'])(
    'treats a request carrying only %s as proxied',
    (name) => {
      expect(check({ host: 'localhost', [name]: 'x' }, policy)).toEqual(denied('login not allowed'));
    },
  );

  it('does not treat a proxied request as local because it names localhost', () => {
    expect(check({ host: 'localhost', 'x-forwarded-for': '100.64.0.9' }, policy)).toEqual(denied('login not allowed'));
  });

  it('refuses a page from another site, even in the owner\'s browser', () => {
    expect(check({ ...proxied, origin: 'https://evil.example' }, policy)).toEqual(denied('foreign origin'));
    expect(check({ host: '127.0.0.1:8083', origin: 'https://evil.example' }, policy)).toEqual(denied('foreign origin'));
    expect(check({ host: '127.0.0.1:8083', origin: 'http://127.0.0.1:9999' }, policy)).toEqual(denied('foreign origin'));
    expect(check({ host: '127.0.0.1:8083', origin: 'null' }, policy)).toEqual(denied('foreign origin'));
  });

  it('refuses a rebound hostname and a missing host', () => {
    expect(check({ host: 'evil.example:8083', origin: 'http://evil.example:8083' }, policy)).toEqual(denied('unknown host'));
    expect(check({}, policy)).toEqual(denied('missing or invalid host'));
  });

  it('admits nobody through the proxy when no login is configured', () => {
    const empty = loadAccessPolicy({ DASHBOARD_ALLOWED_HOSTS: HOST });
    expect(check(proxied, empty)).toEqual(denied('login not allowed'));
  });
});
