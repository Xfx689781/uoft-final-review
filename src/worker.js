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
  "Match this course syllabus",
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
  // ---- shared question bank ----
  // pl:<course|diff|type|lang|topic> -> list of question ids; pq:<id> -> the question.
  async poolTake(prefix, slots, seen) {
    const s = this.ctx.storage, seenSet = new Set(seen), used = new Set(), out = [];
    for (const slot of slots) {
      const ids = (await s.get(`pl:${prefix}|${slot}`)) || [];
      const cand = ids.filter((id) => !seenSet.has(id) && !used.has(id));
      if (!cand.length) { out.push(null); continue; }
      // Until a topic has 8 different questions, write a fresh one half the time so the bank keeps growing in variety.
      if (ids.length < 8 && Math.random() < 0.5) { out.push(null); continue; }
      const id = cand[Math.floor(Math.random() * cand.length)];
      used.add(id);
      const q = await s.get(`pq:${id}`);
      out.push(q ? { ...q, slot } : null);
    }
    return out;
  }
  async poolAdd(prefix, items) {
    const s = this.ctx.storage;
    for (const { slot, id, q } of items) {
      const k = `pl:${prefix}|${slot}`;
      const ids = (await s.get(k)) || [];
      if (ids.includes(id)) continue;
      ids.push(id);
      if (ids.length > 60) await s.delete(`pq:${ids.shift()}`);
      await s.put({ [k]: ids, [`pq:${id}`]: q });
    }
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

// ---- shared question bank helpers ----
function poolPrefix(p) {
  if (!p || typeof p !== "object") return null;
  const { course, diff, type, lang } = p;
  const fmt = p.fmt === undefined ? 1 : p.fmt;
  if (![1, 2, 3].includes(fmt)) return null;
  if (!/^[A-Z]{3}\d{3}[HY]\d$/.test(course || "") || ![1, 2, 3, 4].includes(diff) || ![1, 2, 3, 4].includes(type)) return null;
  if (typeof lang !== "string" || !lang || lang.length > 40) return null;
  // Final-exam style keeps the original key so earlier banked questions stay usable.
  return fmt === 1 ? `${course}|${diff}|${type}|${lang}` : `${course}|${diff}|${type}|f${fmt}|${lang}`;
}
const okSlots = (slots) => Array.isArray(slots) && slots.length > 0 && slots.length <= 10 && slots.every((x) => typeof x === "string" && x.length < 300);
function mcKey(q) {
  const a = q.answer;
  if (typeof a === "number") return a;
  const s = String(a ?? "").trim();
  if (/^[0-5]$/.test(s)) return +s;
  const k = "ABCDEF".indexOf(s.toUpperCase()[0]);
  return k >= 0 && s.length < 3 ? k : -1;
}
function validQ(q) {
  if (!q || typeof q.stem !== "string" || !q.stem.trim()) return false;
  const sol = Array.isArray(q.solution) ? q.solution.some((x) => String(x).trim()) : typeof q.solution === "string" && q.solution.trim();
  if (!sol) return false;
  if (q.type === "mc") { const k = mcKey(q); return Array.isArray(q.choices) && q.choices.length === 4 && k >= 0 && k < 4; }
  return true;
}
async function qid(stem) { return (await sha256(String(stem))).slice(0, 16); }
// Same repair the page uses: LaTeX backslashes that the model forgot to double.
function fixJSON(s) {
  let o = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== "\\") { o += c; continue; }
    const n = s[i + 1] || "";
    if (n === "\\" || n === '"' || n === "/") { o += c + n; i++; continue; }
    if (n === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) { o += c; continue; }
    if (/[a-zA-Z]/.test(n)) { const nn = s[i + 2] || ""; if ("nt".includes(n) && !/[a-zA-Z]/.test(nn)) { o += c; continue; } o += "\\\\"; continue; }
    o += "\\\\";
  }
  return o;
}
function parseQuestions(text) {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b < a) return [];
  const s = text.slice(a, b + 1);
  for (const f of [() => JSON.parse(fixJSON(s)), () => JSON.parse(s)]) { try { const o = f(); return Array.isArray(o.questions) ? o.questions : []; } catch {} }
  return [];
}
// Reads a copy of the AI stream and saves the finished questions to the shared bank.
async function capturePool(stream, prefix, slots, limiter) {
  const reader = stream.getReader(), dec = new TextDecoder();
  let buf = "", text = "", stop = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        let ev; try { ev = JSON.parse(line.slice(5)); } catch { continue; }
        if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta") text += ev.delta.text;
        if (ev.type === "message_delta" && ev.delta) stop = ev.delta.stop_reason || stop;
      }
    }
  } catch { return; }
  if (stop !== "end_turn") return;
  const qs = parseQuestions(text).slice(0, slots.length);
  const items = [];
  // Keep slot order: question i answers slot i. Skip any that would fail the page's checks.
  for (let i = 0; i < qs.length; i++) if (validQ(qs[i])) items.push({ slot: slots[i], id: await qid(qs[i].stem), q: qs[i] });
  if (items.length) await limiter.poolAdd(prefix, items);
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
  const prefix = stream && body.pool ? poolPrefix(body.pool) : null;
  if (prefix && okSlots(body.pool.slots)) {
    const [toClient, toPool] = upstream.body.tee();
    ctx.waitUntil(capturePool(toPool, prefix, body.pool.slots, limiter));
    return new Response(toClient, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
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
    if (url.pathname === "/api/pool/take") {
      // Free: hands out questions other students already generated, never ones this person has seen.
      if (req.method !== "POST") return json({ error: "method" }, 405);
      let b; try { b = await req.json(); } catch { return json({ error: "bad_request" }, 400); }
      const prefix = poolPrefix(b);
      if (!prefix || !okSlots(b.slots)) return json({ questions: [] });
      const seen = Array.isArray(b.seen) ? b.seen.filter((x) => typeof x === "string").slice(-400) : [];
      const limiter = env.LIMITER.get(env.LIMITER.idFromName("global"));
      return json({ questions: await limiter.poolTake(prefix, b.slots, seen) });
    }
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
