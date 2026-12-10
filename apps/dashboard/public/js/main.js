// The design system's small behaviours (drawer, dialogs, tabs, copy) attach themselves to the document on import.
import '../vendor/menu.js';
import '../vendor/modal.js';
import '../vendor/tabs.js';
import '../vendor/copy.js';
import { createApp } from './app.js';

// Storage can be unavailable (privacy modes): the app then keeps what it needs in memory for the page.
const safeStorage = (name) => {
  try {
    return window[name];
  } catch {
    return { getItem: () => null, setItem() {}, removeItem() {} };
  }
};

createApp({
  document,
  window,
  fetch: (...args) => window.fetch(...args),
  storage: {
    session: safeStorage('sessionStorage'),
    local: safeStorage('localStorage'),
  },
  languages: navigator.languages?.length
    ? navigator.languages
    : [navigator.language],
}).start();
