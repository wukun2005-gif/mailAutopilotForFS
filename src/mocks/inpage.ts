// In-page mock transport (no Service Worker).
//
// `setupWorker` needs a real `mockServiceWorker.js` served from the same origin
// at (or above) the scope it must intercept. Hosting that wants the app at a
// sub-path — a library page at `/p/<id>`, for instance — cannot provide it, and
// a missing worker means every `/mock/*` call 404s. This module keeps the exact
// same handlers but runs them from a patched `fetch`, so the prototype works
// anywhere the files are served, at any path, with no worker file at all.
//
// Only `fetch` is intercepted: the app's tool gateway is the single egress
// point and it uses `fetch` exclusively. Unmatched requests fall through to the
// real network, mirroring `onUnhandledRequest: "bypass"`.
import { handleRequest } from "msw";
import type { SharedOptions } from "msw";
import { Emitter } from "strict-event-emitter";
import { handlers } from "./handlers";

type FetchLike = typeof globalThis.fetch;

export function startInPageMocking(): () => void {
  const original = globalThis.fetch as FetchLike;
  const emitter = new Emitter();
  const options = {
    onUnhandledRequest: Object.assign(() => {}, { strategy: "bypass" as const }),
  } as unknown as SharedOptions;

  const patched: FetchLike = async (input, init) => {
    let request: Request;
    try {
      request = input instanceof Request ? input.clone() : new Request(input, init);
    } catch {
      return original(input, init);
    }
    const response = await handleRequest(
      request,
      `inpage-${crypto.randomUUID()}`,
      handlers,
      options as never,
      emitter as never,
    );
    if (response) return response;
    return original(input, init);
  };

  globalThis.fetch = patched;
  return () => {
    if (globalThis.fetch === patched) globalThis.fetch = original;
  };
}
