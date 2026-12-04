import { RETENTION_MS } from './case-context.js';

// Updates must not restart the retention clock for an existing log entry.
export async function putRetained(kv, key, value, metadata, now = Date.now()) {
  const prior = kv.getWithMetadata ? await kv.getWithMetadata(key) : null;
  const createdAt = Number(prior?.metadata?.createdAt || prior?.metadata?.at) || now;
  const expiration = Math.floor((createdAt + RETENTION_MS) / 1000);
  if (expiration <= Math.floor(now / 1000) + 60) {
    await kv.delete(key);
    return;
  }
  await kv.put(key, value, { expiration, metadata: { ...metadata, createdAt } });
}
