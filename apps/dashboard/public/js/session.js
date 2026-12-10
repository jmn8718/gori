// The admin key lives in sessionStorage only (gone when the tab closes). If storage is unavailable the key is kept
// in memory for the life of the page. It is never written anywhere else: not a URL, cookie, localStorage or log.
const KEY = 'gori-admin-key';

export function createSession(storage) {
  let memory = null;
  const attempt = (operation, fallback = null) => {
    try {
      return operation();
    } catch {
      return fallback;
    }
  };
  return {
    getKey: () => memory ?? attempt(() => storage.getItem(KEY)) ?? null,
    setKey(key) {
      memory = key;
      attempt(() => storage.setItem(KEY, key));
    },
    clear() {
      memory = null;
      attempt(() => storage.removeItem(KEY));
    },
  };
}
