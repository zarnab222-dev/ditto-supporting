const UPSTREAM_BASE = "https://r2.limitlesstcg.net/pokemon/gen9/";
const SLUG_RE = /^[a-z0-9-]{1,64}$/;

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return res.status(405).send("Method Not Allowed");
  }

  const raw = Array.isArray(req.query && req.query.slug) ? req.query.slug[0] : (req.query && req.query.slug);
  const slug = String(raw || "").trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    return res.status(400).send("Invalid sprite slug");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const upstream = await fetch(`${UPSTREAM_BASE}${slug}.png`, { signal: controller.signal });
    if (!upstream.ok) {
      res.setHeader("Cache-Control", "public, max-age=60, s-maxage=300");
      return res.status(404).send("Sprite not found");
    }
    const ct = upstream.headers.get("content-type") || "image/png";
    if (!ct.toLowerCase().startsWith("image/")) {
      return res.status(502).send("Unexpected upstream content type");
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader("Content-Type", ct);
    res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400");
    if (req.method === "HEAD") {
      return res.status(200).end();
    }
    return res.status(200).send(buf);
  } catch (_) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(502).send("Sprite fetch failed");
  } finally {
    clearTimeout(timer);
  }
};
