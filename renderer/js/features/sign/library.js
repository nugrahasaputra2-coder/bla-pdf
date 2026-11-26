// Signature library — signatures, initials and company stamps the user saved, kept in bla.store ('signatures').
//
// Stored value (plain JSON array, newest first):
//   [{ id, kind: 'signature' | 'initials' | 'stamp', name, pngBase64, width, height, createdAt, isDefault? }]
// `pngBase64` is a tightly cropped PNG with alpha; width/height are its pixel size.
//
// The store may be missing, damaged or edited by hand: everything that does not look like an entry is dropped
// silently and the library simply starts (partly) empty.

export const KINDS = ['signature', 'initials', 'stamp'];

export const KIND_LABEL = { signature: 'Signature', initials: 'Initials', stamp: 'Stamp' };
export const KIND_LABEL_LOWER = { signature: 'signature', initials: 'initials', stamp: 'stamp' };
export const KIND_ICON = { signature: 'signature', initials: 'pen-line', stamp: 'stamp' };

const STORE_KEY = 'signatures';
export const MAX_ITEMS = 30;
/** Upper bound for one stored image (base64 characters ≈ 1.33 × bytes). */
export const MAX_BASE64 = 1_400_000;
const MAX_NAME = 60;
const PNG_BASE64_PREFIX = 'iVBORw0KGgo';

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}

function cleanName(name, fallback) {
  const text = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  return text || fallback;
}

/** One stored entry → a trusted entry, or null when it is unusable. */
function sanitize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id || raw.id.length > 80) return null;
  if (!KINDS.includes(raw.kind)) return null;
  const b64 = raw.pngBase64;
  if (typeof b64 !== 'string' || b64.length < 60 || b64.length > MAX_BASE64 || !b64.startsWith(PNG_BASE64_PREFIX) || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const width = Math.round(Number(raw.width));
  const height = Math.round(Number(raw.height));
  if (!(width > 0) || !(height > 0) || width > 8000 || height > 8000) return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
  return { id: raw.id, kind: raw.kind, name: cleanName(raw.name, KIND_LABEL[raw.kind]), pngBase64: b64, width, height, createdAt, isDefault: raw.isDefault === true };
}

export function createLibrary(ctx) {
  const { bla, bus, util } = ctx;
  let items = [];
  let loaded = false;
  /** Set when the stored value had to be repaired (shown once in the manage dialog). */
  let repaired = 0;

  function normalizeDefaults() {
    // at most one default per kind
    const seen = new Set();
    for (const item of items) {
      if (!item.isDefault) continue;
      if (seen.has(item.kind)) item.isDefault = false;
      else seen.add(item.kind);
    }
  }

  const ready = (async () => {
    let stored = null;
    try {
      stored = await bla.store.get(STORE_KEY, []);
    } catch (err) {
      console.warn('[sign] signature library could not be read:', err);
    }
    const list = Array.isArray(stored) ? stored : stored && Array.isArray(stored.items) ? stored.items : [];
    if (stored && !Array.isArray(stored) && !Array.isArray(stored.items)) repaired += 1;
    const ids = new Set();
    for (const raw of list) {
      const item = sanitize(raw);
      if (!item || ids.has(item.id) || items.length >= MAX_ITEMS) {
        repaired += 1;
        continue;
      }
      ids.add(item.id);
      items.push(item);
    }
    normalizeDefaults();
    loaded = true;
    bus.emit('sign:library', { reason: 'load' });
  })();

  async function persist(reason) {
    bus.emit('sign:library', { reason });
    ctx.commands.refresh();
    try {
      await bla.store.set(STORE_KEY, items.map((item) => ({ ...item })));
      return true;
    } catch (err) {
      console.warn('[sign] signature library could not be saved:', err);
      ctx.ui.toast(`The signature library could not be saved. ${util.errorMessage(err)}`, { type: 'error', timeout: 8000 });
      return false;
    }
  }

  const list = (kind) => (kind ? items.filter((item) => item.kind === kind) : items.slice());
  const get = (id) => items.find((item) => item.id === id) || null;

  /** The entry to use when the user just says "sign": the default of that kind, else the newest. */
  function defaultOf(kind) {
    const ofKind = list(kind);
    return ofKind.find((item) => item.isDefault) || ofKind[0] || null;
  }

  /**
   * Adds an entry. `png` = Uint8Array of a PNG. Throws an Error with an Indonesian message when the library is
   * full or the image is too large.
   */
  async function add({ kind, name, png, width, height }) {
    await ready;
    if (!KINDS.includes(kind)) throw new Error('Unknown signature type.');
    if (items.length >= MAX_ITEMS) {
      throw new Error(`The library already holds ${MAX_ITEMS} items. Delete unused ones in “Manage Signatures” and try again.`);
    }
    const pngBase64 = bytesToBase64(png);
    if (pngBase64.length > MAX_BASE64) throw new Error('The image is too large to save in the library. Use a smaller image.');
    const ofKind = list(kind);
    const item = sanitize({
      id: util.uid('sig'),
      kind,
      name: cleanName(name, `${KIND_LABEL[kind]} ${ofKind.length + 1}`),
      pngBase64,
      width,
      height,
      createdAt: Date.now(),
      isDefault: ofKind.length === 0,
    });
    if (!item) throw new Error('Invalid signature image.');
    items.unshift(item);
    await persist('add');
    return item;
  }

  async function rename(id, name) {
    const item = get(id);
    if (!item) return false;
    const next = cleanName(name, item.name);
    if (next === item.name) return false;
    item.name = next;
    await persist('rename');
    return true;
  }

  async function remove(id) {
    const index = items.findIndex((item) => item.id === id);
    if (index < 0) return false;
    const [gone] = items.splice(index, 1);
    if (gone.isDefault) {
      const next = items.find((item) => item.kind === gone.kind);
      if (next) next.isDefault = true;
    }
    await persist('remove');
    return true;
  }

  async function setDefault(id) {
    const item = get(id);
    if (!item || item.isDefault) return false;
    for (const other of items) if (other.kind === item.kind) other.isDefault = false;
    item.isDefault = true;
    await persist('default');
    return true;
  }

  return {
    ready,
    list,
    get,
    defaultOf,
    add,
    rename,
    remove,
    setDefault,
    get loaded() {
      return loaded;
    },
    get size() {
      return items.length;
    },
    /** Number of stored entries that were dropped because they were damaged. */
    get repaired() {
      return repaired;
    },
    url: (item) => `data:image/png;base64,${item.pngBase64}`,
    bytes: (item) => base64ToBytes(item.pngBase64),
  };
}
