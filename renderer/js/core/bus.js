// Event bus (ARCHITECTURE.md §4.2). bus.on(evt, fn) → off();  bus.emit(evt, payload).
// A listener that throws never prevents the remaining listeners from running.

export function createBus() {
  const listeners = new Map();

  function on(evt, fn) {
    if (typeof fn !== 'function') throw new TypeError('bus.on: listener harus berupa fungsi');
    if (!listeners.has(evt)) listeners.set(evt, new Set());
    listeners.get(evt).add(fn);
    return () => off(evt, fn);
  }

  function once(evt, fn) {
    const stop = on(evt, (payload) => {
      stop();
      fn(payload);
    });
    return stop;
  }

  function off(evt, fn) {
    const set = listeners.get(evt);
    if (set) set.delete(fn);
  }

  function emit(evt, payload) {
    const set = listeners.get(evt);
    if (!set || !set.size) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[bus] listener "${evt}" gagal:`, err);
      }
    }
  }

  return { on, once, off, emit };
}
