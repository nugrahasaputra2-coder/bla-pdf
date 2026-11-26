// ctx.settings — user preferences persisted through bla.store under the key 'settings'.
//   settings.get('theme', 'system') · settings.set('theme', 'dark') · settings.all() · settings.flush()
// Values must be JSON-serialisable. Writes are debounced; the main process reads `theme` from the same record.

import { debounce } from './util.js';

const STORE_KEY = 'settings';

export async function loadSettings(bla) {
  let data = {};
  try {
    const stored = await bla.store.get(STORE_KEY, {});
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) data = stored;
  } catch (err) {
    console.warn('[settings] gagal memuat pengaturan, memakai bawaan:', err);
  }

  let saving = Promise.resolve();
  const save = () => {
    saving = saving
      .then(() => bla.store.set(STORE_KEY, data))
      .catch((err) => console.warn('[settings] gagal menyimpan pengaturan:', err));
    return saving;
  };
  const saveSoon = debounce(save, 250);

  return {
    get(key, fallback) {
      return Object.prototype.hasOwnProperty.call(data, key) && data[key] !== undefined ? data[key] : fallback;
    },
    set(key, value) {
      if (JSON.stringify(data[key]) === JSON.stringify(value)) return;
      data[key] = value;
      saveSoon();
    },
    all: () => ({ ...data }),
    /** Writes pending changes immediately (used before the window closes). */
    flush() {
      saveSoon.cancel();
      return save();
    },
  };
}
