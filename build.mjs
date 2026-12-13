// Собирает граф страниц Notion и сохраняет его в site/graph.json.
// Запуск: NOTION_TOKEN=... node build.mjs   (Node 20+, без зависимостей)
//
// Настройки через переменные окружения:
//   NOTION_TOKEN   — токен внутренней интеграции Notion (обязательно)
//   CRAWL_CONTENT  — "false", чтобы не читать текст страниц (быстрее, но без упоминаний/ссылок)
//   MAX_DEPTH      — насколько глубоко заходить во вложенные блоки (тогглы, колонки). По умолчанию 3
//   OUT            — куда писать результат. По умолчанию site/graph.json
//   CACHE_FILE     — кэш ссылок по страницам, чтобы не перечитывать неизменённые. По умолчанию .cache/content.json

import fs from 'node:fs/promises';
import path from 'node:path';

const TOKEN = process.env.NOTION_TOKEN;
const CRAWL_CONTENT = (process.env.CRAWL_CONTENT ?? 'true') !== 'false';
const MAX_DEPTH = Number(process.env.MAX_DEPTH ?? 3);
const OUT = process.env.OUT ?? 'site/graph.json';
const CACHE_FILE = process.env.CACHE_FILE ?? '.cache/content.json';

if (!TOKEN) {
  console.error('Нет NOTION_TOKEN. Задайте токен интеграции в переменной окружения.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (id) => String(id).replace(/-/g, '').toLowerCase();

// ---------- Notion API с ограничением ~3 запроса/сек и повторами ----------
let lastCall = 0;
let calls = 0;
async function notion(apiPath, { method = 'GET', body } = {}) {
  for (let attempt = 0; attempt < 7; attempt++) {
    const wait = lastCall + 350 - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    calls++;
    let res;
    try {
      res = await fetch('https://api.notion.com/v1' + apiPath, {
        method,
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Notion-Version': '2022-06-28',
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep((ra > 0 ? ra : 2 ** attempt) * 1000);
      continue;
    }
    if (!res.ok) {
      const text = await res.text();
      const err = new Error(`${res.status} ${apiPath}: ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }
  throw new Error('Слишком много повторов: ' + apiPath);
}

// ---------- Извлечение ссылок ----------
function idsFromUrl(href) {
  if (!href) return [];
  if (!(href.startsWith('/') || /notion\.(so|site)/.test(href))) return [];
  const clean = href.split(/[?#]/)[0];
  const m = clean.match(/[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
  return m ? [m[m.length - 1]] : [];
}

function linksFromRichText(rt, add) {
  if (!Array.isArray(rt)) return;
  for (const t of rt) {
    if (t.type === 'mention') {
      const m = t.mention;
      if (m.type === 'page') add(m.page.id, 'link');
      else if (m.type === 'database') add(m.database.id, 'link');
    }
    for (const id of idsFromUrl(t.href || t.text?.link?.url)) add(id, 'link');
  }
}

function titleOf(obj) {
  if (obj.object === 'database') return (obj.title || []).map((t) => t.plain_text).join('') || 'Без названия';
  for (const p of Object.values(obj.properties || {})) {
    if (p.type === 'title') return p.title.map((t) => t.plain_text).join('') || 'Без названия';
  }
  return 'Без названия';
}

// Читает содержимое страницы и собирает все ссылки на другие страницы.
async function crawlBlocks(blockId, depth, add) {
  let cursor;
  do {
    const q = `?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`;
    const r = await notion(`/blocks/${blockId}/children${q}`);
    for (const b of r.results) {
      if (b.type === 'child_page' || b.type === 'child_database') {
        add(b.id, 'parent');
        continue;
      }
      if (b.type === 'link_to_page') {
        const l = b.link_to_page;
        add(l.page_id || l.database_id, 'link');
        continue;
      }
      const data = b[b.type] || {};
      linksFromRichText(data.rich_text, add);
      linksFromRichText(data.caption, add);
      if (b.type === 'table_row') for (const cell of data.cells || []) linksFromRichText(cell, add);
      for (const id of idsFromUrl(data.url)) add(id, 'link');
      if (b.has_children && depth < MAX_DEPTH) {
        try {
          await crawlBlocks(b.id, depth + 1, add);
        } catch (e) {
          if (e.status !== 404) throw e;
        }
      }
    }
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
}

// ---------- Основной сбор ----------
async function main() {
  const started = Date.now();

  let cache = {};
  try {
    cache = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'));
  } catch {}

  // 1. Все страницы и базы, к которым подключена интеграция
  const objects = [];
  let cursor;
  do {
    const r = await notion('/search', { method: 'POST', body: { page_size: 100, start_cursor: cursor } });
    objects.push(...r.results);
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);

  const live = objects.filter((o) => !o.archived && !o.in_trash);
  console.log(`Найдено страниц и баз: ${live.length}`);

  const nodes = new Map();
  for (const o of live) {
    nodes.set(norm(o.id), {
      id: norm(o.id),
      title: titleOf(o),
      url: o.url,
      icon: o.icon?.type === 'emoji' ? o.icon.emoji : null,
      type: o.object,
      edited: o.last_edited_time,
    });
  }

  const edges = new Map();
  const parentOf = new Map();
  const addEdge = (from, to, type) => {
    const s = norm(from);
    const t = norm(to);
    if (s === t) return;
    edges.set(`${s}|${t}|${type}`, { source: s, target: t, type });
    if (type === 'parent' && !parentOf.has(t)) parentOf.set(t, s);
  };

  const newCache = {};
  let i = 0;
  for (const o of live) {
    i++;
    const id = norm(o.id);

    // Родитель (вложенность и строки баз)
    const p = o.parent || {};
    if (p.type === 'page_id') addEdge(p.page_id, id, 'parent');
    if (p.type === 'database_id') addEdge(p.database_id, id, 'parent');

    // Свойства: relation и упоминания в текстовых полях
    // (у баз properties — это схема колонок, а не значения, поэтому только для страниц)
    if (o.object === 'page') {
      for (const prop of Object.values(o.properties || {})) {
        if (prop.type === 'relation' && Array.isArray(prop.relation)) for (const r of prop.relation) addEdge(id, r.id, 'relation');
        if (prop.type === 'rich_text') linksFromRichText(prop.rich_text, (to, type) => addEdge(id, to, type));
      }
    }

    // Содержимое страницы (с кэшем по дате изменения)
    if (CRAWL_CONTENT && o.object === 'page') {
      let found = [];
      const cached = cache[id];
      if (cached && cached.edited === o.last_edited_time) {
        found = cached.links;
      } else {
        try {
          await crawlBlocks(o.id, 0, (to, type) => to && found.push([norm(to), type]));
        } catch (e) {
          console.warn(`  пропуск «${titleOf(o)}»: ${e.message}`);
        }
        if (i % 20 === 0) console.log(`  прочитано ${i}/${live.length}`);
      }
      newCache[id] = { edited: o.last_edited_time, links: found };
      for (const [to, type] of found) addEdge(id, to, type);
    }
  }

  // Раздел верхнего уровня для каждой страницы — для раскраски по группам
  const rootOf = (id) => {
    let cur = id;
    const seen = new Set();
    while (parentOf.has(cur) && nodes.has(parentOf.get(cur)) && !seen.has(cur)) {
      seen.add(cur);
      cur = parentOf.get(cur);
    }
    return cur;
  };
  for (const n of nodes.values()) n.root = rootOf(n.id);

  const links = [...edges.values()].filter((e) => nodes.has(e.source) && nodes.has(e.target));
  const graph = { generatedAt: new Date().toISOString(), nodes: [...nodes.values()], links };

  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, JSON.stringify(graph));
  if (CRAWL_CONTENT) {
    await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
    await fs.writeFile(CACHE_FILE, JSON.stringify(newCache));
  }

  const sec = Math.round((Date.now() - started) / 1000);
  console.log(`Готово: ${graph.nodes.length} узлов, ${links.length} связей, ${calls} запросов, ${sec} с → ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
