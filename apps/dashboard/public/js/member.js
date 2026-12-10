// The member dashboard at /dashboard/: the same app as /admin/, signed in by emailed code and limited to the member's workspaces.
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
  mode: 'member',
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
