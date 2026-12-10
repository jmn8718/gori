// Light or dark. Follows the OS until the operator picks one; the pick is stored (a harmless preference).
const KEY = 'gori-theme';

export function createTheme({ document, window, storage }) {
  const read = () => {
    try {
      const value = storage.getItem(KEY);
      return value === 'light' || value === 'dark' ? value : null;
    } catch {
      return null;
    }
  };
  const systemDark = () =>
    window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? false;
  const current = () =>
    document.documentElement.getAttribute('data-theme') ??
    (systemDark() ? 'dark' : 'light');
  return {
    apply() {
      const stored = read();
      if (stored) document.documentElement.setAttribute('data-theme', stored);
    },
    current,
    set(next) {
      if (next !== 'light' && next !== 'dark') return;
      document.documentElement.setAttribute('data-theme', next);
      try {
        storage.setItem(KEY, next);
      } catch {
        /* the choice still applies for this page */
      }
    },
  };
}
