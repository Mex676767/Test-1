// A small stand-in for the browser's IndexedDB, only what blast/web-adapter.js uses. Like the real one: a transaction is
// stored as a whole and only when it completes, later than the call; keys may be lists; values are copies.
// Give the same object to two "pages" to act out a reload. failWrites(storeNames) = true makes a transaction fail, as a
// full disk does.
const rank = (key) => (Array.isArray(key) ? 3 : typeof key === 'string' ? 2 : 1);
export function compareKeys(a, b) {
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (!Array.isArray(a)) return a < b ? -1 : a > b ? 1 : 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) { const c = compareKeys(a[i], b[i]); if (c) return c; }
  return a.length - b.length;
}
export const FakeKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
const inRange = (key, range) => compareKeys(key, range.lower) >= 0 && compareKeys(key, range.upper) <= 0;

export function fakeIndexedDB() {
  const stores = new Map(); // name -> Map(JSON of key -> [key, value])
  const fake = {
    stores, commits: 0, puts: [], failWrites: () => false,
    rows: (name) => [...(stores.get(name) || new Map()).values()].sort((a, b) => compareKeys(a[0], b[0])),
    open() {
      const request = {};
      setImmediate(() => {
        request.result = {
          createObjectStore: (name) => { stores.set(name, new Map()); },
          transaction: (names, mode) => transaction([].concat(names), mode),
          close() {},
        };
        if (!stores.size) request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
  function transaction(names, mode) {
    const tx = { error: null };
    const work = [];
    let aborted = false;
    const later = (run, write) => {
      if (write && mode !== 'readwrite') throw new Error('ReadOnlyError');
      const request = {};
      work.push(() => { request.result = run(); });
      return request;
    };
    tx.abort = () => { aborted = true; };
    tx.objectStore = (name) => {
      if (!names.includes(name)) throw new Error('NotFoundError');
      const data = stores.get(name);
      const all = (range) => fake.rows(name).filter(([key]) => !range || inRange(key, range));
      return {
        put(value, key) { const copy = structuredClone(value); if (name === 'runs') fake.puts.push(copy); return later(() => { data.set(JSON.stringify(key), [structuredClone(key), copy]); }, true); },
        get: (key) => later(() => structuredClone(data.get(JSON.stringify(key))?.[1])),
        getAll: (range) => later(() => all(range).map(([, value]) => structuredClone(value))),
        getAllKeys: (range) => later(() => all(range).map(([key]) => key)),
        delete: (key) => later(() => {
          if (key && !Array.isArray(key) && typeof key === 'object') all(key).forEach(([k]) => data.delete(JSON.stringify(k)));
          else data.delete(JSON.stringify(key));
        }, true),
      };
    };
    setImmediate(() => {
      if (aborted || (mode === 'readwrite' && fake.failWrites(names))) {
        tx.error = Object.assign(new Error('The disk is full'), { name: 'QuotaExceededError' });
        tx.onabort?.();
        return;
      }
      work.forEach((run) => run());
      if (mode === 'readwrite') fake.commits += 1;
      tx.oncomplete?.();
    });
    return tx;
  }
  return fake;
}
