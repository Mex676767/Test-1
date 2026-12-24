// The greeting server (Worker "rtn-auto-greet", greet-server/). Not set up = off: the widget greets by itself, as before.
const TIMEOUT_MS = 4000;

const address = (env) => String(env?.GREET_SERVER_URL || "").trim().replace(/\/+$/, "");
export const greetServerOn = (env) => Boolean(address(env) && String(env?.GREET_SECRET || "").trim());

// The answer, or null when it is off or cannot be reached.
export async function askGreetServer(env, what, accountKey, body) {
  if (!greetServerOn(env)) return null;
  try {
    const response = await fetch(`${address(env)}/${what}/${accountKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${String(env.GREET_SECRET).trim()}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = await response.json();
    return response.ok && data?.ok ? data : null;
  } catch (_) { return null; }
}
