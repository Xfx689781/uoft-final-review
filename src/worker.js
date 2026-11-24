// U of T Final Review — backend.
// Serves the static site from ./public and proxies AI requests to the Claude API
// with your API key, which stays on the server. A Durable Object keeps per-network
// and site-wide daily limits, and caches translations so they are only paid for once.
import { DurableObject } from "cloudflare:workers";
import { RAW, RAW2 } from "./courses.js";

const MAX_PROMPT_CHARS = 40000;
// Only prompts the site itself sends are accepted, so the endpoint is not a general-purpose Claude proxy.
const ALLOWED_PREFIXES = [
  "You write final-exam review questions",
  "Translate each string",
  "Rewrite the text of these exam questions",
  "Course: ",
];
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

async function sha256(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class Limiter extends DurableObject {
  async hit(ip, day, perIp, total) {
    const s = this.ctx.storage;
    const kAll = `all:${day}`, kIp = `ip:${day}:${ip}`;
    const got = await s.get([kAll, kIp]);
    const a = got.get(kAll) || 0, b = got.get(kIp) || 0;
    if (a >= total) return "daily_cap";
    if (b >= perIp) return "ip_limit";
    await s.put({ [kAll]: a + 1, [kIp]: b + 1 });
    if (!(await s.getAlarm())) await s.setAlarm(Date.now() + 6 * 3600 * 1000);
    return "ok";
  }
  async usage(day) {
    return (await this.ctx.storage.get(`all:${day}`)) || 0;
  }
  async getCache(k) {
    return (await this.ctx.storage.get(`c:${k}`)) ?? null;
  }
  async putCache(k, v) {
    await this.ctx.storage.put(`c:${k}`, v);
  }
  // Every few hours, delete counters older than yesterday.
  async alarm() {
    const keep = new Set([today(0), today(-1)]);
    for (const prefix of ["all:", "ip:"]) {
      const rows = await this.ctx.storage.list({ prefix });
      const old = [...rows.keys()].filter((k) => !keep.has(k.split(":")[1]));
      for (let i = 0; i < old.length; i += 128) await this.ctx.storage.delete(old.slice(i, i + 128));
    }
    await this.ctx.storage.setAlarm(Date.now() + 6 * 3600 * 1000);
  }
}

// Day boundary in Toronto time, so limits reset at local midnight.
function today(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

async function handleAI(req, env, ctx) {
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(req.url).host) return json({ error: "origin" }, 403);
  if (!env.ANTHROPIC_API_KEY) return json({ error: "not_configured" }, 500);

  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }
  const prompt = typeof body.prompt === "string" ? body.prompt : "";
  if (!prompt || prompt.length > MAX_PROMPT_CHARS || !ALLOWED_PREFIXES.some((p) => prompt.startsWith(p)))
    return json({ error: "bad_request" }, 400);
  const tier = ["quick", "default", "complex"].includes(body.tier) ? body.tier : "default";
  const model = { quick: env.MODEL_QUICK, default: env.MODEL_DEFAULT, complex: env.MODEL_COMPLEX }[tier] || env.MODEL_DEFAULT;
  // Newer models think before answering, and thinking counts toward this limit.
  // You only pay for tokens actually used, so a high ceiling costs nothing extra.
  const maxTokens = tier === "complex" ? 32000 : 24000;
  const useCache = !!body.cache;
  const stream = !!body.stream && !useCache;

  const limiter = env.LIMITER.get(env.LIMITER.idFromName("global"));
  const cacheKey = useCache ? await sha256(model + "\u0000" + prompt) : null;
  if (cacheKey) {
    const hit = await limiter.getCache(cacheKey);
    if (hit !== null) return json({ text: hit, cached: true });
  }

  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const verdict = await limiter.hit(ip, today(), +env.DAILY_LIMIT_PER_IP || 25, +env.DAILY_LIMIT_TOTAL || 300);
  if (verdict !== "ok") return json({ error: verdict }, verdict === "ip_limit" ? 429 : 503);

  const upstream = await fetch(env.ANTHROPIC_URL || "https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": env.ANTHROPIC_VERSION || "2026-10-21",
      "content-type": "application/json",
    },
    body: JSON.stringify({ model, max_tokens: maxTokens, stream, messages: [{ role: "user", content: prompt }] }),
  });
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => "");
    console.log("Claude API error", upstream.status, detail.slice(0, 500));
    return json({ error: upstream.status === 429 || upstream.status === 529 ? "rate_limited" : "upstream" }, upstream.status === 429 || upstream.status === 529 ? 429 : 502);
  }
  if (stream) {
    return new Response(upstream.body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
  }
  const data = await upstream.json();
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  if (cacheKey && text) ctx.waitUntil(limiter.putCache(cacheKey, text));
  return json({ text });
}


// ---------- pages for search engines ----------
// Every subject and course has its own URL (e.g. /mat223h1). The worker fills in the title,
// description and a plain-HTML list of topics, so Google can index each course page.
const BRAND = "UofT Final Exam Review";
const SUBJECTS = [
  ["math", "Math", "数学", ["MAT", "APM"]], ["cs", "Computer Science", "计算机", ["CSC"]], ["sta", "Statistics", "统计", ["STA"]],
  ["eco", "Economics", "经济", ["ECO"]], ["chm", "Chemistry", "化学", ["CHM"]], ["bio", "Biology", "生物", ["BIO", "BCH", "CSB", "EEB"]], ["phy", "Physics", "物理", ["PHY"]],
];
const COURSES = (RAW + "\n" + RAW2).split("\n").map((l) => {
  const [code, title, , , , , u] = l.split("|");
  const units = u.split(";").map((x) => { const i = x.indexOf(":"); return { name: x.slice(0, i).trim(), subs: x.slice(i + 1).split(",").map((s) => s.trim()).filter(Boolean) }; });
  return { code, title, units, subject: (SUBJECTS.find((s) => s[3].includes(code.slice(0, 3))) || SUBJECTS[0])[0] };
});
const h = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).replace(/[ ,;]+\S*$/, "") + "…" : s);
const courseLinks = (list) => `<ul>${list.map((c) => `<li><a href="/${c.code.toLowerCase()}">${h(c.code)} ${h(c.title)}</a></li>`).join("")}</ul>`;

function seoFor(path) {
  const key = path.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!key) {
    return {
      title: `${BRAND} – Free AI practice questions for UofT finals | 多大期末复习`,
      desc: "Free AI-generated final exam practice for University of Toronto courses in math, computer science, statistics, economics, chemistry, biology and physics. Pick exact topics and get exam-style questions with hints, full solutions and answer checking. 多大期末复习：按知识点 AI 出题，附完整解答。",
      body: `<h2>Free final exam practice for UofT courses</h2><p>Choose a course, tick the topics you want, and get fresh exam-style questions with hints, full solutions and answer checking. Not affiliated with the University of Toronto.</p>` +
        SUBJECTS.map((s) => `<h3><a href="/${s[0]}">${h(s[1])} · ${h(s[2])}</a></h3>` + courseLinks(COURSES.filter((c) => c.subject === s[0]))).join(""),
      home: true,
    };
  }
  const s = SUBJECTS.find((x) => x[0] === key);
  if (s) {
    const list = COURSES.filter((c) => c.subject === s[0]);
    return {
      title: `UofT ${s[1]} final exam review – free AI practice questions | 多大${s[2]}期末复习`,
      desc: `Free AI practice questions for ${list.length} UofT ${s[1].toLowerCase()} courses (${list.slice(0, 6).map((c) => c.code.slice(0, 6)).join(", ")} and more), with hints, full solutions and answer checking. 多大${s[2]}期末复习题。`,
      body: `<h2>UofT ${h(s[1])} final exam review</h2>` + courseLinks(list),
    };
  }
  const c = COURSES.find((x) => x.code.toLowerCase() === key);
  if (c) {
    const short = c.code.slice(0, 6);
    const topics = c.units.flatMap((u) => u.subs);
    return {
      title: `${short} final exam review – ${c.title} practice questions | ${BRAND}`,
      desc: clip(`Free ${short} (${c.title}) final exam practice for UofT: AI-generated questions on ${topics.slice(0, 10).join(", ")}. Hints, full solutions and answer checking. 多大 ${short} 期末复习题。`, 300),
      body: `<h2>${h(c.code)}: ${h(c.title)} – final exam review</h2><p>Practice questions for the ${h(short)} final, generated by AI for the exact topics you choose, with hints, full solutions and answer checking.</p>` +
        c.units.map((u) => `<h3>${h(u.name)}</h3><p>${u.subs.map(h).join(" · ")}</p>`).join("") +
        `<p><a href="/${c.subject}">All ${h((SUBJECTS.find((x) => x[0] === c.subject) || SUBJECTS[0])[1])} courses</a></p>`,
    };
  }
  return null;
}

async function renderPage(req, env) {
  const url = new URL(req.url);
  const info = seoFor(url.pathname);
  const res = await env.ASSETS.fetch(new Request(new URL("/", url)));
  let html = await res.text();
  const page = info || { title: `Page not found – ${BRAND}`, desc: "This page does not exist.", body: `<h2>Page not found</h2><p><a href="/">Go to the course list</a></p>`, noindex: true };
  const canonical = url.origin + (url.pathname === "/" ? "/" : url.pathname.toLowerCase().replace(/\/+$/, ""));
  const head = `<title>${h(page.title)}</title>
<meta name="description" content="${h(page.desc)}">
${page.noindex ? '<meta name="robots" content="noindex">' : `<link rel="canonical" href="${h(canonical)}">`}
<meta property="og:type" content="website"><meta property="og:site_name" content="${BRAND}">
<meta property="og:title" content="${h(page.title)}"><meta property="og:description" content="${h(page.desc)}"><meta property="og:url" content="${h(canonical)}">
<meta name="twitter:card" content="summary">` +
    (page.home ? `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "WebSite", name: BRAND, alternateName: "多大期末复习", url: url.origin + "/" }).replace(/</g, "\\u003c")}</script>` : "");
  html = html.replace(/<title>[^<]*<\/title>/, head).replace('<main class="wrap" id="main"></main>', `<main class="wrap" id="main"><div class="seo">${page.body}</div></main>`);
  return new Response(html, { status: info ? 200 : 404, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
}

function sitemap(origin) {
  const urls = ["/", ...SUBJECTS.map((s) => "/" + s[0]), ...COURSES.map((c) => "/" + c.code.toLowerCase())];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `<url><loc>${origin}${u}</loc></url>`).join("\n")}\n</urlset>\n`;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/api/claude") return handleAI(req, env, ctx);
    if (url.pathname === "/api/usage") {
      // Requests used today, site-wide. Lets you watch spending without opening the console.
      const limiter = env.LIMITER.get(env.LIMITER.idFromName("global"));
      return json({ day: today(), requests: await limiter.usage(today()), limit: +env.DAILY_LIMIT_TOTAL || 300 });
    }
    if (url.pathname === "/robots.txt")
      return new Response(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${url.origin}/sitemap.xml\n`, { headers: { "content-type": "text/plain" } });
    if (url.pathname === "/sitemap.xml") return new Response(sitemap(url.origin), { headers: { "content-type": "application/xml" } });
    if (req.method === "GET" && !/\.[a-z0-9]+$/i.test(url.pathname)) return renderPage(req, env);
    return env.ASSETS.fetch(req);
  },
};
