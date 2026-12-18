import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

/*
 * Сборка HTML из секций.
 *   <!-- @include src/sections/01-hero.html -->  — вставка partial (рекурсивно)
 *   {{icon:arrow-up-right}}                      — инлайн-иконка Tabler (outline), stroke 1.5
 *   {{icon:asterisk:asterisk}}                   — то же + дополнительный класс
 *   <!-- @include src/sections/18-form.html num=05 root=/ -->  — partial с параметрами:
 *   внутри него {{param:num|17}} → значение параметра, иначе значение после «|».
 *   Параметры наследуются вложенными include.
 * Весь контент остаётся в исходном HTML — поисковик видит тексты без JS (ТЗ §8).
 */
// старые адреса Tilda сохранены — позиции в поиске не теряются
export const DIRECTION_PAGES = ['weddings', 'cityholiday', 'korporat', 'privatparty', 'graduationday'];
// юридические страницы (ТЗ §8): политика конфиденциальности и пользовательское соглашение
export const LEGAL_PAGES = ['privacy', 'terms'];
const PAGES = [...DIRECTION_PAGES, ...LEGAL_PAGES];

const ICON_DIR =resolve('node_modules/@tabler/icons/icons/outline');

function icon(name, extra = '') {
  const svg = readFileSync(resolve(ICON_DIR, `${name}.svg`), 'utf8');
  return svg
    .replace(/<svg[^>]*>/s, `<svg class="icon icon--${name}${extra ? ' ' + extra : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">`)
    .replace(/<path stroke="none" d="M0 0h24v24H0z" fill="none"\s*\/>/, '')
    .replace(/\n\s*/g, '');
}

function expand(html, depth = 0, params = {}) {
  if (depth > 5) return html;
  return html
    .replace(/<!--\s*@include\s+(\S+)((?:\s+[a-z]+=\S*)*)\s*-->/g, (_, p, args) => {
      const own = Object.fromEntries([...args.matchAll(/([a-z]+)=(\S*)/g)].map(([, k, v]) => [k, v]));
      return expand(readFileSync(resolve(p), 'utf8'), depth + 1, { ...params, ...own });
    })
    .replace(/\{\{param:([a-z]+)\|([^}]*)\}\}/g, (_, k, def) => params[k] ?? def)
    .replace(/\{\{icon:([a-z0-9-]+)(?::([a-z0-9 _-]+))?\}\}/g, (_, n, c) => icon(n, c));
}

const partials = () => ({
  name: 'html-partials',
  transformIndexHtml: { order: 'pre', handler: (html) => expand(html) },
  handleHotUpdate({ file, server }) {
    if (file.includes('/src/sections/') && file.endsWith('.html')) {
      server.ws.send({ type: 'full-reload' });
      return [];
    }
  },
});

// Локальная проверка использует боевой обработчик с памятью и имитацией Telegram.
const leadStub = () => ({
  name: 'lead-stub',
  configureServer(server) {
    const require = createRequire(import.meta.url);
    const { createHandler } = require('./server/leads/index.js');
    const { createMemoryState } = require('./server/testing/memory-lead-state.cjs');
    const state = createMemoryState();
    const secret = randomBytes(32).toString('hex');
    server.middlewares.use('/api/lead', async (req, res) => {
      try {
        const requestId = randomUUID();
        const hostOrigin = `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
        const headers = { origin: hostOrigin, ...req.headers };
        let body = Buffer.alloc(0);
        for await (const chunk of req) {
          if (body.length <= 4096) body = Buffer.concat([body, chunk.subarray(0, 4097 - body.length)]);
        }
        const fail = new URL(req.headers.referer || hostOrigin, hostOrigin).searchParams.has('fail');
        const handle = createHandler({
          state,
          secret,
          origins: [hostOrigin],
          send: async () => fail ? 'rejected' : 'sent',
        });
        const response = await handle({
          httpMethod: req.method,
          headers,
          body: body.toString('utf8'),
          requestContext: { requestId, identity: { sourceIp: req.socket.remoteAddress } },
        }, { requestId });
        res.writeHead(response.statusCode, response.headers);
        res.end(response.body);
      } catch {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
      }
    });
  },
});

// ЧПУ без .html в dev и preview — как cleanUrls на Vercel
const cleanUrls = () => {
  const rewrite = (req, _res, next) => {
    const path = req.url.split('?')[0].replace(/\/$/, '');
    if (PAGES.includes(path.slice(1))) req.url = path + '.html';
    next();
  };
  return {
    name: 'clean-urls',
    configureServer: (server) => { server.middlewares.use(rewrite); },
    configurePreviewServer: (server) => { server.middlewares.use(rewrite); },
  };
};

export default defineConfig({
  plugins: [partials(), leadStub(), cleanUrls()],
  server: { port: 5173, host: true },
  // главная, 404 (ТЗ §7), страницы направлений (ТЗ §6; генерирует scripts/build-pages.mjs) и юридические (ТЗ §8)
  build: {
    target: 'es2020',
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        main: resolve('index.html'),
        notFound: resolve('404.html'),
        ...Object.fromEntries(PAGES.map((slug) => [slug, resolve(`${slug}.html`)])),
      },
    },
  },
});
