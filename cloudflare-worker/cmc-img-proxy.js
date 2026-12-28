// CMC image proxy: a Cloudflare Worker that re-serves Bluesky card images with a CORS header,
// so the 3D slab viewer (WebGL) is allowed to use them as textures.
//
//   GET https://img.cultmovie.cards/?url=cdn.bsky.app/img/feed_thumbnail/plain/did:plc:.../bafk...@jpeg
//
// Served from img.cultmovie.cards (see wrangler.toml). Deploy with: npx wrangler deploy
// Only still card images are served (Bluesky CDN images, and PNG/JPEG/WebP files on i.postimg.cc),
// so this cannot be used as an open proxy.
//
// Caching: successful images are stored in Cloudflare's cache for 30 days. Errors are never stored,
// so a passing hiccup upstream cannot leave a card broken. A failed Bluesky fetch is retried once.
// PostImages sometimes answers 503 for one particular address while the same file works at another, so a failed
// postimg fetch is retried twice, each time with a throwaway tag on the address.

const isBluesky = t => t.hostname === 'cdn.bsky.app' && t.pathname.startsWith('/img/');
const isPostimg = t => t.hostname === 'i.postimg.cc' && /\.(png|jpe?g|webp)$/i.test(t.pathname);   // stills only, no GIFs
const MAX_BYTES = 8 * 1024 * 1024;   // card images are 1-2 MB; refuse anything far bigger
const CACHE_SECONDS = 60 * 60 * 24 * 30;   // card images never change at a given URL
const RETRY_DELAY_MS = 300;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Max-Age': '86400',
};

const fail = (status, message) =>
  new Response(message, { status, headers: { ...CORS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

async function fetchImage(target) {
  const tagged = isPostimg(target);
  const attempts = tagged ? 3 : 2;
  let last = 0;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    // The first try uses the plain address. postimg retries add a random tag, which postimg otherwise ignores.
    const address = new URL(target);
    if (tagged && attempt > 1) address.searchParams.set("retry", Math.random().toString(36).slice(2, 8));
    try {
      // cacheTtl: 0 keeps Cloudflare's fetch cache out of it; we do our own caching below, successes only.
      const res = await fetch(address.toString(), { cf: { cacheTtl: 0, cacheEverything: false } });
      if (res.ok) return res;
      last = res.status;
      if (res.status < 500) break;   // a 4xx will not get better by asking again
      await res.body?.cancel();
    } catch (e) { last = 'network error'; }
    if (attempt < attempts) await new Promise(r => setTimeout(r, RETRY_DELAY_MS));
  }
  return { failed: last };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET' && request.method !== 'HEAD') return fail(405, 'Method not allowed');

    const raw = new URL(request.url).searchParams.get('url') || '';
    let target;
    try { target = new URL('https://' + raw.replace(/^https?:\/\//i, '')); }
    catch { return fail(400, 'Missing or invalid url parameter'); }

    if (!isBluesky(target) && !isPostimg(target)) return fail(403, 'Only CMC card images are served here');

    const cache = caches.default;
    const key = new Request(request.url, { method: 'GET' });
    const hit = await cache.match(key);
    if (hit) return hit;

    // Bluesky ignores this parameter. It gives the upstream request a fresh cache key, so error responses
    // that an earlier version of this Worker cached at Cloudflare (for up to 30 days) are never read back.
    if (isBluesky(target)) target.searchParams.set('cmc', '2');
    const upstream = await fetchImage(target);
    if (upstream.failed !== undefined) return fail(502, 'Upstream returned ' + upstream.failed);

    const type = upstream.headers.get('Content-Type') || '';
    if (!type.startsWith('image/')) return fail(415, 'Not an image');
    if (Number(upstream.headers.get('Content-Length') || 0) > MAX_BYTES) { await upstream.body?.cancel(); return fail(413, 'Image too large'); }

    const out = new Response(upstream.body, {
      status: 200,
      headers: {
        ...CORS,
        'Content-Type': type,
        'Cache-Control': `public, max-age=${CACHE_SECONDS}, immutable`,
      },
    });
    ctx.waitUntil(cache.put(key, out.clone()));   // only successes get here
    return out;
  },
};
