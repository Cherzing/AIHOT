#!/usr/bin/env node
/**
 * 把本地跑起来的 AIHOT 站点抓成静态文件，供 Cloudflare Pages 之类的静态托管直接发布。
 *
 * 为什么是"抓"而不是"导出"：AIHOT 的网页是 React Router 服务端渲染的自建 HTTP 服务，
 * 没有静态导出模式。但所有页面都是服务端渲染好的 HTML，所以按链接抓一遍就能还原出可读的静态站。
 *
 * 三个必须做的改写：
 *   1. 图片：页面里是 /api/img-proxy?u=<原图地址>... 的签名代理地址，静态站没有这个服务，
 *      改回 u 参数里的原图地址，直接让浏览器去原站取。
 *   2. 链接：/all?page=2 这种查询串在静态托管上没有对应文件，改写成 /all/page-2。
 *   3. 脚本：去掉客户端 hydration 的模块脚本。静态站没有 .data 路由，
 *      留着反而会让点击链接时去请求不存在的接口；去掉后所有链接都是普通 <a>，整页跳转。
 *
 * 环境变量：
 *   PUBLIC_BASE      必填，最终站点地址，例如 https://myhot.pages.dev
 *   SITE_ORIGIN      可选，抓取来源，默认 http://127.0.0.1:3000
 *   OUT_DIR          可选，输出目录，默认 out
 *   MAX_PAGES        可选，最多抓多少页，默认 3000
 *   ALL_MAX_PAGE     可选，「全部动态」最多抓多少页，默认 30
 *   CRAWL_CONCURRENCY 可选，并发数，默认 6
 */

import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const ORIGIN = (process.env.SITE_ORIGIN || "http://127.0.0.1:3000").replace(/\/+$/, "");
const ORIGIN_HOST = new URL(ORIGIN).origin;
const BASE = (process.env.PUBLIC_BASE || "").replace(/\/+$/, "");
const OUT = process.env.OUT_DIR || "out";
const MAX_PAGES = Number(process.env.MAX_PAGES || 3000);
const ALL_MAX_PAGE = Number(process.env.ALL_MAX_PAGE || 30);
const CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY || 6);
const TIMEOUT = Number(process.env.FETCH_TIMEOUT_MS || 30000);

if (!BASE) {
  console.error("缺少 PUBLIC_BASE，例如 PUBLIC_BASE=https://myhot.pages.dev");
  process.exit(1);
}

// 站点可能挂在子路径下（GitHub Pages 的项目站是 https://用户.github.io/仓库名），
// 所有站内绝对路径都要带上这段前缀。
const BASE_PATH = (() => {
  const p = new URL(BASE).pathname.replace(/\/+$/, "");
  return p === "/" ? "" : p;
})();

function withBase(p) {
  if (!BASE_PATH || !p.startsWith("/")) return p;
  if (p === BASE_PATH || p.startsWith(`${BASE_PATH}/`)) return p;
  return BASE_PATH + p;
}

/** 要抓的页面路径。admin、feed、api、feedback、starred 都不抓。 */
const PAGE_RE = /^\/(?:all|hot|daily|weekly|monthly|topics|items|story|about|changelog|more|agent)(?:\/|$)/;

const SEEDS = ["/", "/all", "/hot", "/daily", "/daily/archive", "/weekly", "/monthly", "/topics", "/about", "/changelog", "/more", "/agent"];

/** 顺带原样拷过来的非 HTML 出口。 */
const ASSETS = ["/feed.xml", "/feed/all.xml", "/feed/daily.xml", "/feed/weekly.xml", "/feed/monthly.xml", "/feed/full.xml", "/sitemap.xml", "/llms.txt", "/robots.txt", "/manifest.webmanifest", "/favicon.ico", "/icon.png"];

function isCrawlable(pathname) {
  if (pathname === "/") return true;
  // /all/page-N 是我们自己造出来的静态路径，不是站点的路由。
  if (pathname.startsWith("/all/page-")) return false;
  return PAGE_RE.test(pathname);
}

/** 把链接规范成可抓的 URL：同源、无 hash、只允许 /all?page=N 这一种查询串。 */
function normalize(href, base) {
  let u;
  try {
    u = new URL(href, base);
  } catch {
    return null;
  }
  if (u.origin !== ORIGIN_HOST) return null;
  u.hash = "";
  if (u.search) {
    const onlyPage = u.pathname === "/all" && u.searchParams.size === 1 && u.searchParams.has("page");
    if (!onlyPage) return null;
  }
  return u;
}

function entryFor(u) {
  if (u.pathname === "/") return { key: "/", pub: "/", file: "index.html" };
  const page = u.searchParams.get("page");
  if (page) return { key: `/all?page=${page}`, pub: `/all/page-${page}`, file: `all/page-${page}.html` };
  const clean = u.pathname.replace(/\/+$/, "");
  return { key: clean, pub: clean, file: `${clean.slice(1)}.html` };
}

const pages = new Map(); // key -> { key, pub, file, html }
const pending = [];
const byPath = new Map(); // 纯路径 -> entry，给改写链接时兜底

function remember(entry) {
  pages.set(entry.key, entry);
  byPath.set(entry.pub, entry);
}

function enqueue(u) {
  const entry = entryFor(u);
  if (pages.has(entry.key)) return;
  if (pages.size >= MAX_PAGES) return;
  remember(entry);
  pending.push({ url: ORIGIN + u.pathname + u.search, entry });
}

function extractHrefs(html) {
  const out = [];
  const re = /<a\b[^>]*?\shref="([^"]*)"/gi;
  let m;
  while ((m = re.exec(html)) !== null) out.push(m[1]);
  return out;
}

/** 页面引用的构建产物（CSS、字体、图标），必须原样带过去，否则静态站没有样式。 */
const assetUrls = new Set();

function collectAssetUrls(html) {
  const re = /(?:href|src)="(\/assets\/[^"?#]+)"/gi;
  let m;
  while ((m = re.exec(html)) !== null) assetUrls.add(m[1]);
}

async function mirrorAssets() {
  const seen = new Set();
  const queue = [...assetUrls];
  let saved = 0;
  while (queue.length > 0) {
    const batch = queue.splice(0, 8);
    await Promise.all(
      batch.map(async (assetPath) => {
        if (seen.has(assetPath)) return;
        seen.add(assetPath);
        try {
          const res = await fetch(ORIGIN + assetPath, { signal: AbortSignal.timeout(TIMEOUT) });
          if (res.status !== 200) return;
          const body = Buffer.from(await res.arrayBuffer());
          await writeOut(assetPath.replace(/^\//, ""), body);
          saved += 1;
          // CSS 里的 url(...) 还引着字体和图片，一并带过来。
          if (assetPath.endsWith(".css")) {
            const css = body.toString("utf8");
            const re = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
            let m;
            while ((m = re.exec(css)) !== null) {
              const ref = m[2].trim();
              if (!ref || ref.startsWith("data:") || ref.startsWith("http") || ref.startsWith("//")) continue;
              let resolved;
              try {
                resolved = new URL(ref, ORIGIN + assetPath).pathname;
              } catch {
                continue;
              }
              if (!seen.has(resolved)) queue.push(resolved);
            }
          }
        } catch (error) {
          console.log(`  资源失败 ${assetPath}：${error.message}`);
        }
      }),
    );
  }
  return saved;
}

let fetched = 0;

async function fetchPage(job) {
  try {
    const res = await fetch(job.url, { redirect: "follow", signal: AbortSignal.timeout(TIMEOUT) });
    if (res.status !== 200) {
      console.log(`  跳过 ${job.url} → HTTP ${res.status}`);
      return;
    }
    const type = res.headers.get("content-type") || "";
    if (!type.includes("text/html")) return;
    const html = await res.text();
    job.entry.html = html;
    collectAssetUrls(html);
    for (const href of extractHrefs(html)) {
      const u = normalize(href, job.url);
      if (u && isCrawlable(u.pathname)) enqueue(u);
    }
    fetched += 1;
    if (fetched % 50 === 0) console.log(`  已抓 ${fetched} 个页面…`);
  } catch (error) {
    console.log(`  失败 ${job.url}：${error.message}`);
  }
}

/** 图片代理地址 → 原图地址。u 参数就是原图，签名只对代理有用。 */
function originalImage(match, queryString) {
  try {
    const u = new URLSearchParams(queryString).get("u");
    return u || match;
  } catch {
    return match;
  }
}

function rewriteHtml(html) {
  // 1) 图片：带不带主机前缀都要处理。
  html = html.replace(/(?:https?:\/\/[^"'\s<>()]*)?\/api\/img-proxy\?([^"'\s<>()]+)/g, originalImage);

  // 2) 站内绝对地址换到最终域名（canonical、og:url、JSON-LD 里的）。
  html = html.split(ORIGIN).join(BASE);

  // 3) href：映射到静态路径。
  html = html.replace(/(\shref=")([^"]*)(")/g, (whole, open, href, close) => {
    if (!href.startsWith("/")) return whole;
    let u;
    try {
      u = new URL(href, ORIGIN);
    } catch {
      return whole;
    }
    const page = u.searchParams.get("page");
    const key = page && u.pathname === "/all" ? `/all?page=${page}` : u.pathname.replace(/\/+$/, "") || "/";
    const hit = pages.get(key) || byPath.get(key);
    if (hit) return `${open}${withBase(hit.pub)}${close}`;
    // 没抓到的筛选链接（?category=… 之类）退回列表页，别给读者一个 404。
    if (u.pathname === "/all") return `${open}${withBase("/all")}${close}`;
    // 其余站内绝对路径（/assets/…、/feed.xml、/icon.png 等）同样要带子路径前缀。
    return `${open}${withBase(u.pathname)}${close}`;
  });

  // 5) src 同理，只处理站内绝对路径（图片已经被还原成原站地址，不受影响）。
  html = html.replace(/(\ssrc=")(\/[^"]*)(")/g, (whole, open, src, close) => `${open}${withBase(src)}${close}`);

  // 4) 去掉客户端 hydration 的模块脚本和预加载。
  html = html.replace(/<script\b[^>]*\btype="module"[^>]*>[\s\S]*?<\/script>/gi, "");
  html = html.replace(/<script\b[^>]*\bsrc="[^"]*"[^>]*>[\s\S]*?<\/script>/gi, "");
  html = html.replace(/<link\b[^>]*\brel="modulepreload"[^>]*>/gi, "");
  // AVIF 的 <source> 指向的是代理地址，改写后成了原图（多半不是 AVIF），删掉让 <img> 直接生效。
  html = html.replace(/<source\b[^>]*\btype="image\/avif"[^>]*>/gi, "");

  return html;
}

async function writeOut(relative, body) {
  const target = path.join(OUT, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, body);
}

async function main() {
  console.log(`从 ${ORIGIN} 抓取 → ${OUT}（对外地址 ${BASE}）`);
  await rm(OUT, { recursive: true, force: true });

  for (const seed of SEEDS) enqueue(new URL(seed, ORIGIN));
  for (let page = 2; page <= ALL_MAX_PAGE; page += 1) enqueue(new URL(`/all?page=${page}`, ORIGIN));

  let cursor = 0;
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (cursor < pending.length) {
      const job = pending[cursor];
      cursor += 1;
      await fetchPage(job);
    }
  });
  await Promise.all(workers);

  let written = 0;
  for (const entry of pages.values()) {
    if (!entry.html) continue;
    await writeOut(entry.file, rewriteHtml(entry.html));
    written += 1;
  }
  console.log(`✓ 写入 ${written} 个页面`);

  const savedAssets = await mirrorAssets();
  console.log(`✓ 写入 ${savedAssets} 个构建产物（CSS、字体等）`);

  let assets = 0;
  for (const asset of ASSETS) {
    try {
      const res = await fetch(ORIGIN + asset, { signal: AbortSignal.timeout(TIMEOUT) });
      if (res.status !== 200) {
        console.log(`  跳过 ${asset} → HTTP ${res.status}`);
        continue;
      }
      const body = (await res.text()).split(ORIGIN).join(BASE);
      await writeOut(asset.slice(1), body);
      assets += 1;
    } catch (error) {
      console.log(`  失败 ${asset}：${error.message}`);
    }
  }
  console.log(`✓ 写入 ${assets} 个入口文件`);

  if (written === 0) {
    console.error("一个页面都没抓到，检查 api / web 是否还活着。");
    process.exit(1);
  }
}

await main();
