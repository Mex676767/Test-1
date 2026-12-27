import { initEnv as initLarkEnv, runWithRequestStart, flushCountersThrottled } from "./lark.js";
import { initEnv as initLivechatEnv } from "./livechat.js";

// The admin page's test area marks every request it makes with this header. Whatever such a request asks for, no endpoint
// but the test one (adapt(handler, { testMode: true })) runs, so nothing real can be read, saved or sent from there.
export const TEST_MODE_HEADER = "x-test-mode";

export function adapt(handler, { testMode = false } = {}) {
  return async (context) => {
    const fromTestArea = context.request.headers.has(TEST_MODE_HEADER);
    if (fromTestArea && !testMode) {
      return new Response(JSON.stringify({ ok: false, testMode: true, error: "Test mode: nothing is saved or sent." }), { status: 403, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    initLarkEnv(context.env);
    initLivechatEnv(context.env);

    let body = "";
    let formData = null;
    try {
      const contentType = context.request.headers.get("content-type") || "";
      if (/^multipart\/form-data\b/i.test(contentType)) formData = await context.request.formData();
      else body = await context.request.text();
    } catch (_) { }

    const url = new URL(context.request.url);
    const event = {
      httpMethod: context.request.method,
      body,
      formData,
      queryStringParameters: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(context.request.headers),
      env: context.env,
      waitUntil: (promise) => { try { context.waitUntil?.(promise); } catch (_) { } },
    };

    const result = await runWithRequestStart(() => handler(event));
    if (!testMode) { try { context.waitUntil?.(flushCountersThrottled()); } catch (_) { } }
    return new Response(result.bytes ?? result.body, {
      status: result.statusCode,
      headers: { "Content-Type": "application/json", ...(result.headers || {}) },
    });
  };
}
