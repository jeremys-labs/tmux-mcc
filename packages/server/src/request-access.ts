import { BlockList, isIP } from 'net';
import type { IncomingMessage } from 'http';
import type { RequestHandler } from 'express';

export interface AccessPolicy {
  /** Tailscale logins allowed in through the private HTTPS address. Empty means nobody. */
  allowedLogins: ReadonlySet<string>;
  /** Hostnames the dashboard is served under, besides this machine's own loopback names. */
  allowedHosts: ReadonlySet<string>;
}

/** The parts of a request the decision reads. */
export interface AccessRequest {
  headers: IncomingMessage['headers'];
  socket: Pick<IncomingMessage['socket'], 'remoteAddress'>;
}

export type AccessDecision = { ok: true } | { ok: false; reason: string };

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const LOOPBACK_ADDRESSES = new BlockList();
LOOPBACK_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_ADDRESSES.addAddress('::1', 'ipv6');
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'tailscale-user-login', 'tailscale-headers-info'];

function parseList(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean));
}

export function loadAccessPolicy(env: NodeJS.ProcessEnv = process.env): AccessPolicy {
  return {
    allowedLogins: parseList(env.DASHBOARD_ALLOWED_LOGINS),
    allowedHosts: parseList(env.DASHBOARD_ALLOWED_HOSTS),
  };
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isLoopbackAddress(address: string | undefined): boolean {
  const family = isIP(address ?? '');
  return family !== 0 && LOOPBACK_ADDRESSES.check(address!, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * Tailscale Serve deletes a client's Tailscale-User-Login and sets its own, so the header is
 * trustworthy only on a connection that Serve made, which always comes from this machine.
 */
export function checkAccess({ headers, socket }: AccessRequest, policy: AccessPolicy): AccessDecision {
  // Checked first, and here rather than by SERVER_HOST: every header below can be forged by a
  // device that connects directly.
  if (!isLoopbackAddress(socket.remoteAddress)) return { ok: false, reason: 'not a local connection' };

  const host = parseUrl(`http://${headers.host ?? ''}`);
  if (!host) return { ok: false, reason: 'missing or invalid host' };

  // A page on another site can point its own hostname at 127.0.0.1, so the name must be ours.
  const isLoopbackHost = LOOPBACK_HOSTS.has(host.hostname);
  if (!isLoopbackHost && !policy.allowedHosts.has(host.hostname)) {
    return { ok: false, reason: 'unknown host' };
  }

  // Browsers do not apply same-origin rules to websockets, so the server has to.
  if (headers.origin !== undefined) {
    const origin = parseUrl(headers.origin);
    // Reparse Host under the origin's scheme so a default port (:443) compares equal.
    const self = origin && parseUrl(`${origin.protocol}//${headers.host}`);
    if (!origin || !self || origin.host !== self.host) return { ok: false, reason: 'foreign origin' };
  }

  // No proxy headers on a loopback name: a program on this machine, already running as the owner.
  const cameThroughProxy = !isLoopbackHost || PROXY_HEADERS.some((name) => headers[name] !== undefined);
  if (!cameThroughProxy) return { ok: true };

  const login = headers['tailscale-user-login'];
  if (typeof login !== 'string' || !policy.allowedLogins.has(login.toLowerCase())) {
    return { ok: false, reason: 'login not allowed' };
  }
  return { ok: true };
}

export function requireAccess(policy: AccessPolicy): RequestHandler {
  return (req, res, next) => {
    const decision = checkAccess(req, policy);
    if (decision.ok) return next();
    res.status(403).json({ error: 'Forbidden', reason: decision.reason });
  };
}
