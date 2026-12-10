import { isIP } from 'node:net';

// The address the sign-in limit counts. With GORI_TRUST_PROXY=true, the last X-Forwarded-For entry (the one our own proxy appended;
// earlier ones are client-set) minus any port, if it is an IP; otherwise the socket address. Never empty, so the limit always applies.
export function clientAddress(req, env) {
  if (env.GORI_TRUST_PROXY === 'true') {
    const last = String(req.headers['x-forwarded-for'] ?? '')
      .split(',')
      .at(-1)
      .trim();
    const ip = last
      .replace(/^\[([^\]]*)\](:\d+)?$/, '$1')
      .replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');
    if (isIP(ip)) return ip;
  }
  return req.socket.remoteAddress || 'unknown';
}
