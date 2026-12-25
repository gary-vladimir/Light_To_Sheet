// The edge: what visitors reach first, close to where they are (Cloudflare Workers).
//
// The page and its files don't even get here: Cloudflare gives them out by
// itself, from the folder that build.py puts together, whether the app is awake
// or not. What is under /api/ goes on to the app on Google Cloud Run, untouched
// and while it is still flowing, in both directions: sign-in tokens, the pieces
// of an upload, the progress of a transcription. Nothing is kept on the way.
// Everything else doesn't exist, and nobody wakes the app up to ask.

const said = (status, text) => new Response(text, {
  status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
});

export default {
  async fetch(request, env) {
    const { pathname, search } = new URL(request.url);
    // Google asks here before it renews its own certificate for the domain. That one
    // is the way back, so the question goes to where the domain's records point.
    if (pathname.startsWith("/.well-known/acme-challenge/")) return fetch(request);
    if (!pathname.startsWith("/api/")) return said(404, "There is nothing here.");

    const onward = new Request(env.ORIGIN + pathname + search, request);
    // Who is asking, as Cloudflare sees it, and not as the visitor may claim.
    onward.headers.set("X-Forwarded-For", request.headers.get("CF-Connecting-IP") || "");
    try {
      return await fetch(onward, { cache: "no-store", redirect: "manual" });
    } catch {
      return said(502, "The app can't be reached at the moment.");       // the page keeps trying by itself
    }
  },
};
