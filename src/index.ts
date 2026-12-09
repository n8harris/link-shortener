const SLUG_RE = /^[a-zA-Z0-9_-]{3,32}$/;

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function randomSlug(len = 6): string {
  const alphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.byteLength !== y.byteLength) return false;
  return crypto.subtle.timingSafeEqual(x, y); // Workers-specific constant-time compare
}

function isAuthorized(request: Request, env: Env): boolean {
  if (!env.ADMIN_TOKEN) return false; // fail closed if the secret was never set
  const header = request.headers.get("Authorization") ?? "";
  return safeEqual(header, `Bearer ${env.ADMIN_TOKEN}`);
}

async function createLink(request: Request, env: Env): Promise<Response> {
  let body: { url?: string; slug?: string };
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  let target: URL;
  try {
    target = new URL(body.url ?? "");
  } catch {
    return json({ error: "Invalid url" }, 400);
  }
  if (!["http:", "https:"].includes(target.protocol)) {
    return json({ error: "Only http(s) URLs allowed" }, 400);
  }

  const slug = body.slug ?? randomSlug();
  if (!SLUG_RE.test(slug)) {
    return json({ error: "Slug must be 3-32 chars: letters, digits, - or _" }, 400);
  }

  // D1 is the source of truth. The PRIMARY KEY makes duplicate detection atomic.
  try {
    await env.DB.prepare(
      "INSERT INTO links (slug, url, created_at) VALUES (?, ?, ?)"
    )
      .bind(slug, target.toString(), Date.now())
      .run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) return json({ error: "Slug already taken" }, 409);
    throw e;
  }

  // KV is the fast read path for redirects.
  await env.LINKS.put(`link:${slug}`, target.toString());
  return json({ slug, url: target.toString() }, 201);
}

async function redirect(
  slug: string,
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  let url = await env.LINKS.get(`link:${slug}`);

  if (!url) {
    // KV miss: fall back to D1 and repopulate the cache.
    const row = await env.DB.prepare("SELECT url FROM links WHERE slug = ?")
      .bind(slug)
      .first<{ url: string }>();
    if (!row) return new Response("Not found", { status: 404 });
    url = row.url;
    ctx.waitUntil(env.LINKS.put(`link:${slug}`, url));
  }

  // Log the click after the response is sent so it doesn't add latency.
  ctx.waitUntil(
    env.DB.prepare(
      "INSERT INTO clicks (slug, ts, country, referrer) VALUES (?, ?, ?, ?)"
    )
      .bind(
        slug,
        Date.now(),
        request.cf?.country ?? null,
        request.headers.get("Referer")
      )
      .run()
  );

  return Response.redirect(url, 302);
}

async function stats(slug: string, env: Env): Promise<Response> {
  // batch() sends all three queries in a single round trip.
  const [total, byDay, byCountry] = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS n FROM clicks WHERE slug = ?").bind(slug),
    env.DB.prepare(
      `SELECT date(ts / 1000, 'unixepoch') AS day, COUNT(*) AS n
       FROM clicks WHERE slug = ? GROUP BY day ORDER BY day DESC LIMIT 14`
    ).bind(slug),
    env.DB.prepare(
      `SELECT COALESCE(country, 'unknown') AS country, COUNT(*) AS n
       FROM clicks WHERE slug = ? GROUP BY country ORDER BY n DESC LIMIT 10`
    ).bind(slug),
  ]);

  return json({
    slug,
    totalClicks: (total.results[0] as { n: number }).n,
    byDay: byDay.results,
    byCountry: byCountry.results,
  });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/links" && request.method === "POST") {
      if (!isAuthorized(request, env)) return json({ error: "Unauthorized" }, 401);
      return createLink(request, env);
    }

    const statsMatch = pathname.match(/^\/api\/links\/([^/]+)\/stats$/);
    if (statsMatch && request.method === "GET") {
      if (!isAuthorized(request, env)) return json({ error: "Unauthorized" }, 401);
      return stats(statsMatch[1], env);
    }

    const slug = pathname.slice(1);
    if (request.method === "GET" && SLUG_RE.test(slug)) {
      return redirect(slug, request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
