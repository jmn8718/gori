import resend from './resend.js';
import mailpit from './mailpit.js';

export const ADAPTERS = { resend, mailpit };

// send never throws and never reports the provider's body, the recipient or a key: only provider and status.
export function createMailer(
  env,
  { fetcher = fetch, log = console.error } = {},
) {
  const provider = env.GORI_EMAIL_PROVIDER;
  const adapter = ADAPTERS[provider];
  if (!adapter) return { enabled: false, send: async () => false };
  return {
    enabled: true,
    async send(message) {
      let status = 'network';
      try {
        const res = await adapter(message, { env, fetcher });
        if (res.ok) return true;
        status = res.status;
      } catch {
        /* network error: logged below with status=network */
      }
      log(`email_failed provider=${provider} status=${status}`);
      return false;
    },
  };
}
