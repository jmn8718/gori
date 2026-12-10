// Flat catalogs with stable keys. English is the default and the fallback. The chosen language is the only thing stored.
const KEY = 'gori-lang';

export function createI18n({ catalogs, storage, languages = [] }) {
  const supported = Object.keys(catalogs);
  const stored = (() => {
    try {
      return storage.getItem(KEY);
    } catch {
      return null;
    }
  })();
  const fromBrowser = languages
    .map((language) => String(language).slice(0, 2).toLowerCase())
    .find((code) => supported.includes(code));
  let lang = supported.includes(stored) ? stored : (fromBrowser ?? 'en');

  return {
    get lang() {
      return lang;
    },
    setLang(next) {
      if (!supported.includes(next)) return;
      lang = next;
      try {
        storage.setItem(KEY, next);
      } catch {
        /* the choice still applies for this page */
      }
    },
    t(key, params) {
      const text = catalogs[lang]?.[key] ?? catalogs.en?.[key] ?? key;
      return text.replace(/\{(\w+)\}/g, (match, name) =>
        params && name in params ? String(params[name]) : match,
      );
    },
    formatDate(iso) {
      const time = new Date(iso);
      return Number.isNaN(time.getTime())
        ? String(iso)
        : new Intl.DateTimeFormat(lang, {
            dateStyle: 'medium',
            timeStyle: 'short',
          }).format(time);
    },
    formatNumber: (value) => new Intl.NumberFormat(lang).format(value),
  };
}
