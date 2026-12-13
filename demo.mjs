// Генерирует тестовый site/graph.json, чтобы посмотреть виджет без Notion: node demo.mjs
import fs from 'node:fs/promises';

const sections = {
  '🎯 Цели': ['Цели 2027', 'Квартал Q1', 'Привычки', 'Финансы', 'Здоровье', 'Обзор недели'],
  '💼 Работа': ['MergifAI', 'Дизайн-система', 'Онбординг', 'Roadmap', 'Исследования', 'Брендбук', 'Найм дизайнера', 'Метрики'],
  '📚 Обучение': ['UX-курс', 'Книги', 'Атомные привычки', 'Thinking Fast and Slow', 'Figma Variables', 'Motion'],
  '👥 Люди': ['Команда', 'Менторы', 'Клиенты', 'Контакты'],
  '💭 Мысли': ['Идеи продуктов', 'Заметки', 'Вопросы', 'Инсайты', 'Черновики'],
};

let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const id = (i) => i.toString(16).padStart(32, '0');

const nodes = [];
const links = [];
let k = 1;
for (const [sec, pages] of Object.entries(sections)) {
  const rootId = id(k++);
  nodes.push({ id: rootId, title: sec.slice(3), icon: sec.slice(0, 2), url: 'https://www.notion.so', type: 'page', root: rootId });
  for (const p of pages) {
    const pid = id(k++);
    nodes.push({ id: pid, title: p, icon: null, url: 'https://www.notion.so', type: 'page', root: rootId });
    links.push({ source: rootId, target: pid, type: 'parent' });
    const kids = Math.floor(rnd() * 4);
    for (let j = 0; j < kids; j++) {
      const cid = id(k++);
      nodes.push({ id: cid, title: `${p} — заметка ${j + 1}`, icon: null, url: 'https://www.notion.so', type: 'page', root: rootId });
      links.push({ source: pid, target: cid, type: 'parent' });
    }
  }
}
for (let i = 0; i < 55; i++) {
  const a = nodes[Math.floor(rnd() * nodes.length)].id;
  const b = nodes[Math.floor(rnd() * nodes.length)].id;
  if (a !== b) links.push({ source: a, target: b, type: rnd() < 0.3 ? 'relation' : 'link' });
}
for (let i = 0; i < 4; i++) nodes.push({ id: id(k++), title: `Без связей ${i + 1}`, icon: null, url: 'https://www.notion.so', type: 'page', root: id(k) });

await fs.mkdir('site', { recursive: true });
await fs.writeFile('site/graph.json', JSON.stringify({ generatedAt: new Date().toISOString(), nodes, links }));
console.log(`demo: ${nodes.length} узлов, ${links.length} связей`);
