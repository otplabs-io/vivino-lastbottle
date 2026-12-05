// Small time-limited cache for search results, kept in chrome.storage.local
// so it survives the background service worker being shut down. Outside the
// extension (e.g. a Node test) chrome is undefined and the cache does nothing.

const PREFIX = 'search-cache:';

function storage() {
  return typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local
    ? chrome.storage.local
    : null;
}

export async function getCached(key, ttlMs) {
  const store = storage();
  if (!store) return null;
  try {
    const item = (await store.get(PREFIX + key))[PREFIX + key];
    if (item && Date.now() - item.time < ttlMs) return item.value;
  } catch (_) {
    // A broken cache should never break the search.
  }
  return null;
}

export async function setCached(key, value, ttlMs) {
  const store = storage();
  if (!store) return;
  try {
    // Drop expired entries so the cache doesn't grow forever.
    const all = await store.get(null);
    const expired = Object.keys(all).filter(function(k) {
      return k.indexOf(PREFIX) === 0 && !(all[k] && Date.now() - all[k].time < ttlMs);
    });
    if (expired.length) await store.remove(expired);

    await store.set({ [PREFIX + key]: { time: Date.now(), value: value } });
  } catch (_) {
    // Ignore storage errors; the next search will just hit Vivino again.
  }
}
