// Pipeline do baixador de sites. Roda no painel lateral (página de extensão com host_permissions,
// então o fetch ignora CORS). Entrada: o "snapshot" retornado por collectPage().

import { ZipWriter } from './zip.js';
import { formatSources, optionsToText } from './llm.js';
import { dirname, relPath, shorten, hash6, formatBytes, timestamp } from './util.js';

const TRACKER_RE =
  /googletagmanager\.com|google-analytics\.com|\/analytics\.js|gtag\/js|connect\.facebook\.net|facebook\.com\/tr|hotjar\.com|clarity\.ms|segment\.(com|io)|mixpanel\.com|doubleclick\.net|googlesyndication|snap\.licdn\.com|analytics\.tiktok\.com|heapanalytics|fullstory\.com|intercom\.io|crisp\.chat|tawk\.to|hs-scripts\.com|hsforms\.net|plausible\.io|matomo|browser\.sentry|sentry-cdn|newrelic|nr-data\.net|cookiebot|onetrust|cookieyes/i;
const TRACKER_INLINE_RE = /\bgtag\s*\(|\bfbq\s*\(|dataLayer\s*=|_hsq\b|\bclarity\s*\(|googletagmanager|_paq\.push|mixpanel\./i;

const FONT_RE = /\.(woff2?|ttf|otf|eot)(\?|#|$)/i;
const IMG_RE = /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)(\?|#|$)/i;
const MEDIA_RE = /\.(mp4|webm|ogg|ogv|mp3|wav|m4a|mov)(\?|#|$)/i;

const DIRS = { css: 'css/', js: 'js/', font: 'assets/fonts/', img: 'assets/img/', media: 'assets/media/', other: 'assets/other/' };
const DEFAULT_EXT = { css: 'css', js: 'js', font: 'woff2', img: 'png', media: 'mp4', other: 'bin' };
const EXT_BY_TYPE = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/avif': 'avif', 'image/gif': 'gif',
  'image/svg+xml': 'svg', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico',
  'font/woff2': 'woff2', 'font/woff': 'woff', 'font/ttf': 'ttf', 'font/otf': 'otf',
  'application/font-woff2': 'woff2', 'application/font-woff': 'woff', 'application/x-font-ttf': 'ttf',
  'text/css': 'css', 'text/javascript': 'js', 'application/javascript': 'js',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/mpeg': 'mp3',
};

export function kindFromUrl(u) {
  if (FONT_RE.test(u)) return 'font';
  if (MEDIA_RE.test(u)) return 'media';
  return 'img';
}

const skipRef = (v) => !v || /^\s*(data:|blob:|javascript:|mailto:|tel:|#|about:|var\()/i.test(v);

// ───────────────────────── CSS ─────────────────────────
// grupos: 1 aspas, 2 @import url(), 3 aspas, 4 @import "str", 5 aspas, 6 url()
const CSS_REF_RE = /@import\s+(?:url\(\s*(['"]?)([^'")]+?)\1\s*\)|(['"])([^'"]+)\3)|url\(\s*(['"]?)([^'")]*?)\5\s*\)/gi;

export function cssRefs(text) {
  const refs = [];
  for (const m of text.matchAll(CSS_REF_RE)) {
    if (m[2] !== undefined || m[4] !== undefined) refs.push({ url: (m[2] ?? m[4]).trim(), imp: true });
    else refs.push({ url: (m[6] ?? '').trim(), imp: false });
  }
  return refs;
}

// fn(url, isImport) -> nova url ou null para manter como está
export function rewriteCss(text, fn, quote = '"') {
  return text.replace(CSS_REF_RE, (all, q1, u1, q2, u2, q3, u3) => {
    const imp = u1 !== undefined || u2 !== undefined;
    const raw = (u1 ?? u2 ?? u3 ?? '').trim();
    const out = fn(raw, imp);
    if (out == null) return all;
    const safe = out.split(quote).join(quote === '"' ? '%22' : '%27');
    return imp ? `@import url(${quote}${safe}${quote})` : `url(${quote}${safe}${quote})`;
  });
}

export function extractKeyframes(css) {
  const out = [];
  const re = /@(?:-webkit-)?keyframes\s+([\w-]+)\s*\{/g;
  let m;
  while ((m = re.exec(css))) {
    let i = re.lastIndex;
    let depth = 1;
    while (i < css.length && depth) {
      const c = css[i++];
      if (c === '{') depth++;
      else if (c === '}') depth--;
    }
    out.push({ name: m[1], css: css.slice(m.index, i) });
    re.lastIndex = i;
  }
  return out;
}

export function parseSrcset(s) {
  const out = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(s[i])) i++;
    if (i >= n) break;
    let j = i;
    while (j < n && !/\s/.test(s[j])) j++;
    let url = s.slice(i, j);
    i = j;
    let desc = '';
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
    } else {
      let k = i;
      let depth = 0;
      while (k < n && !(s[k] === ',' && depth === 0)) {
        if (s[k] === '(') depth++;
        if (s[k] === ')') depth--;
        k++;
      }
      desc = s.slice(i, k).trim();
      i = k + 1;
    }
    if (url) out.push({ url, desc });
  }
  return out;
}

// ───────────────────────── Fetcher ─────────────────────────
class Fetcher {
  constructor({ concurrency = 8, maxBytes = 40e6, log, onProgress }) {
    this.max = concurrency;
    this.maxBytes = maxBytes;
    this.log = log || (() => {});
    this.onProgress = onProgress;
    this.map = new Map();
    this.pending = new Set();
    this.used = new Set();
    this.active = 0;
    this.waiters = [];
    this.done = 0;
  }

  key(url) {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  }

  // chave de página: "/" e "/index.html" são a mesma página
  pageKey(url) {
    const u = new URL(url);
    u.hash = '';
    u.pathname = u.pathname.replace(/\/index\.(html?|php)$/i, '/');
    return u.href;
  }

  get(url, kind) {
    let key;
    try {
      const u = new URL(url);
      if (!/^https?:$/.test(u.protocol)) return null;
      key = this.key(url);
    } catch (e) {
      return null;
    }
    let e = this.map.get(key);
    if (e) return e;
    e = { url: key, kind, ok: false, path: null, type: '', buf: null, text: null, error: '' };
    this.map.set(key, e);
    const p = this._load(e).finally(() => {
      this.pending.delete(p);
      this.done++;
      if (this.onProgress) this.onProgress(this.done, this.map.size);
    });
    this.pending.add(p);
    return e;
  }

  async idle() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  async _acquire() {
    while (this.active >= this.max) await new Promise((r) => this.waiters.push(r));
    this.active++;
  }
  _release() {
    this.active--;
    const w = this.waiters.shift();
    if (w) w();
  }

  async _load(e) {
    await this._acquire();
    try {
      const res = await fetch(e.url, { credentials: 'include', redirect: 'follow' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const len = +res.headers.get('content-length') || 0;
      if (len > this.maxBytes) throw new Error('arquivo grande demais (' + formatBytes(len) + ')');
      e.type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      e.buf = new Uint8Array(await res.arrayBuffer());
      if (e.buf.length > this.maxBytes) throw new Error('arquivo grande demais');
      e.ok = true;
    } catch (err) {
      e.error = String((err && err.message) || err);
      this.log(`✗ ${shorten(e.url, 90)} — ${e.error}`, 'warn');
    } finally {
      this._release();
    }
    if (!e.ok) return;

    if (e.kind === 'css' || e.type === 'text/css') {
      e.kind = 'css';
      e.text = new TextDecoder('utf-8').decode(e.buf).replace(/^﻿/, '');
      for (const r of cssRefs(e.text)) {
        if (skipRef(r.url)) continue;
        let abs;
        try {
          abs = new URL(r.url, e.url).href;
        } catch (err) {
          continue;
        }
        this.get(abs, r.imp ? 'css' : kindFromUrl(abs));
      }
    } else if (e.kind === 'js') {
      // módulos ES (Vite/Rollup) importam irmãos com "./x.js": baixa também, no mesmo diretório
      const text = new TextDecoder('utf-8').decode(e.buf);
      const re = /(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.\/[^"'\/\s]+?\.m?js)\1/g;
      let m;
      while ((m = re.exec(text))) {
        try {
          this.get(new URL(m[2], e.url).href, 'js');
        } catch (err) {}
      }
    }
    e.path = this._assignPath(e);
  }

  _assignPath(e) {
    const dir = DIRS[e.kind] || DIRS.other;
    const u = new URL(e.url);
    let base = '';
    try {
      base = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    } catch (err) {
      base = u.pathname.split('/').filter(Boolean).pop() || '';
    }
    base = (base || 'file').replace(/[^\w.\-]+/g, '_');
    if (base.length > 90) base = base.slice(-90);
    if (!/\.[a-z0-9]{1,6}$/i.test(base)) base += '.' + (EXT_BY_TYPE[e.type] || DEFAULT_EXT[e.kind] || 'bin');
    let name = base;
    let i = 1;
    while (this.used.has(dir + name)) name = base.replace(/(\.[^.]+)$/, `-${i++}$1`);
    this.used.add(dir + name);
    return dir + name;
  }
}

// ───────────────────────── Páginas ─────────────────────────
function pagePathFor(u, used, baseDir = '') {
  const url = new URL(u);
  let p;
  try {
    p = decodeURIComponent(url.pathname);
  } catch (e) {
    p = url.pathname;
  }
  p = p.replace(/\/+/g, '/');
  if (baseDir && baseDir !== '/' && p.startsWith(baseDir)) p = '/' + p.slice(baseDir.length);
  if (p.endsWith('/')) p += 'index.html';
  else if (!/\.html?$/i.test(p)) p = /\.[a-z0-9]{2,5}$/i.test(p) ? p.replace(/\.[a-z0-9]+$/i, '.html') : p + '.html';
  p = p.replace(/^\//, '').split('/').map((s) => s.replace(/[^\w.\-]+/g, '_')).join('/');
  if (url.search) p = p.replace(/\.html?$/, `-${hash6(url.search)}.html`);
  let out = p;
  let i = 1;
  while (used.has(out)) out = p.replace(/\.html?$/, `-${i++}.html`);
  used.add(out);
  return out;
}

function internalLinks(doc, pageUrl, origin) {
  const found = new Set();
  doc.querySelectorAll('a[href]').forEach((a) => {
    const v = a.getAttribute('href');
    if (skipRef(v)) return;
    try {
      const u = new URL(v, pageUrl);
      if (!/^https?:$/.test(u.protocol) || u.origin !== origin) return;
      u.hash = '';
      if (/\.[a-z0-9]{2,5}$/i.test(u.pathname) && !/\.(html?|php|aspx?|jsp)$/i.test(u.pathname)) return;
      found.add(u.href);
    } catch (e) {}
  });
  return [...found];
}

// Prepara uma página: agenda downloads e devolve a função que aplica as reescritas depois do idle().
function preparePage(doc, pageUrl, ctx) {
  const { fetcher, opts, pageMap, pagePath } = ctx;
  const baseEl = doc.querySelector('base[href]');
  let baseUrl = pageUrl;
  if (baseEl) {
    try {
      baseUrl = new URL(baseEl.getAttribute('href'), pageUrl).href;
    } catch (e) {}
    baseEl.remove();
  }
  const pageDir = dirname(pagePath);
  const actions = [];
  const abs = (v) => {
    try {
      return new URL(v.trim(), baseUrl).href;
    } catch (e) {
      return null;
    }
  };
  const hashOf = (u) => {
    const i = u.indexOf('#');
    return i < 0 ? '' : u.slice(i);
  };
  const local = (e, h = '') => relPath(pageDir, e.path) + h;

  const bindAttr = (el, attr, kind) => {
    const v = el.getAttribute(attr);
    if (skipRef(v)) return;
    const url = abs(v);
    if (!url) return;
    if (kind === 'media' && !opts.media) {
      actions.push(() => el.setAttribute(attr, url));
      return;
    }
    const e = fetcher.get(url, kind);
    if (!e) return;
    actions.push(() => el.setAttribute(attr, e.ok ? local(e, hashOf(url)) : url));
  };

  const bindSrcset = (el, attr) => {
    const v = el.getAttribute(attr);
    if (!v) return;
    const cands = parseSrcset(v)
      .map((c) => ({ ...c, abs: skipRef(c.url) ? null : abs(c.url) }))
      .map((c) => ({ ...c, e: c.abs ? fetcher.get(c.abs, 'img') : null }));
    actions.push(() =>
      el.setAttribute(
        attr,
        cands.map((c) => (c.e && c.e.ok ? local(c.e) : c.abs || c.url) + (c.desc ? ' ' + c.desc : '')).join(', '),
      ),
    );
  };

  // CSS embutido (<style> e style="")
  const bindCssText = (text, apply, quote = '"') => {
    for (const r of cssRefs(text)) {
      if (skipRef(r.url)) continue;
      const a = abs(r.url);
      if (a) fetcher.get(a, r.imp ? 'css' : kindFromUrl(a));
    }
    actions.push(() =>
      apply(
        rewriteCss(text, (u) => {
          if (skipRef(u)) return null;
          let a;
          try {
            a = new URL(u, baseUrl);
          } catch (e) {
            return null;
          }
          const ent = fetcher.map.get(fetcher.key(a.href));
          return ent && ent.ok ? relPath(pageDir, ent.path) + a.hash : a.href;
        }, quote),
      ),
    );
  };

  // scripts
  doc.querySelectorAll('script').forEach((s) => {
    const type = (s.getAttribute('type') || '').toLowerCase();
    const executable = !type || /javascript|module|ecmascript/.test(type);
    if (!executable) return; // JSON-LD, templates etc. ficam como estão
    if (!opts.keepJs) return s.remove();
    const src = s.getAttribute('src');
    if (src) {
      const a = abs(src);
      if (opts.stripTrackers && a && TRACKER_RE.test(a)) return s.remove();
      s.removeAttribute('integrity');
      s.removeAttribute('crossorigin');
      bindAttr(s, 'src', 'js');
    } else if (opts.stripTrackers && TRACKER_INLINE_RE.test(s.textContent || '')) {
      s.remove();
    }
  });
  if (!opts.keepJs) {
    doc.querySelectorAll('[onclick], [onload], [onerror]').forEach((el) => {
      ['onclick', 'onload', 'onerror'].forEach((a) => el.removeAttribute(a));
    });
  }

  // <link>
  doc.querySelectorAll('link[href]').forEach((l) => {
    const rel = (l.getAttribute('rel') || '').toLowerCase();
    l.removeAttribute('integrity');
    l.removeAttribute('crossorigin');
    if (/preload|prefetch|modulepreload|dns-prefetch|preconnect|prerender/.test(rel)) return l.remove();
    if (rel.includes('stylesheet')) {
      if ((l.getAttribute('media') || '') === 'print' && l.hasAttribute('onload')) {
        l.removeAttribute('media');
        l.removeAttribute('onload');
      }
      bindAttr(l, 'href', 'css');
    } else if (/icon|apple-touch|mask-icon/.test(rel)) {
      bindAttr(l, 'href', 'img');
    } else {
      const a = abs(l.getAttribute('href'));
      if (a && !skipRef(l.getAttribute('href'))) l.setAttribute('href', a);
    }
  });

  // imagens e mídia
  doc.querySelectorAll('img').forEach((el) => {
    ['src', 'data-src', 'data-lazy-src', 'data-original'].forEach((a) => el.hasAttribute(a) && bindAttr(el, a, 'img'));
    ['srcset', 'data-srcset'].forEach((a) => el.hasAttribute(a) && bindSrcset(el, a));
  });
  doc.querySelectorAll('source').forEach((el) => {
    const parent = el.parentElement ? el.parentElement.tagName.toLowerCase() : '';
    if (el.hasAttribute('src')) bindAttr(el, 'src', parent === 'picture' ? 'img' : 'media');
    ['srcset', 'data-srcset'].forEach((a) => el.hasAttribute(a) && bindSrcset(el, a));
  });
  doc.querySelectorAll('video, audio').forEach((el) => {
    if (el.hasAttribute('src')) bindAttr(el, 'src', 'media');
    if (el.hasAttribute('poster')) bindAttr(el, 'poster', 'img');
  });
  doc.querySelectorAll('input[type="image"]').forEach((el) => bindAttr(el, 'src', 'img'));
  doc.querySelectorAll('image, use').forEach((el) => {
    ['href', 'xlink:href'].forEach((a) => el.hasAttribute(a) && bindAttr(el, a, 'img'));
  });
  doc.querySelectorAll('[data-bg], [data-background], [data-background-image]').forEach((el) => {
    ['data-bg', 'data-background', 'data-background-image'].forEach((a) => {
      const v = el.getAttribute(a);
      if (v && IMG_RE.test(v) && !/\s/.test(v.trim())) bindAttr(el, a, 'img');
    });
  });

  // CSS embutido
  doc.querySelectorAll('style').forEach((st) => {
    const t = st.textContent || '';
    if (t.includes('url(') || t.includes('@import')) bindCssText(t, (out) => (st.textContent = out));
  });
  doc.querySelectorAll('[style*="url("]').forEach((el) => {
    bindCssText(el.getAttribute('style'), (out) => el.setAttribute('style', out), "'");
  });

  // iframes / forms / links entre páginas
  doc.querySelectorAll('iframe[src]').forEach((el) => {
    const a = abs(el.getAttribute('src'));
    if (a && !skipRef(el.getAttribute('src'))) el.setAttribute('src', a);
  });
  doc.querySelectorAll('form[action]').forEach((el) => {
    const a = abs(el.getAttribute('action'));
    if (a && !skipRef(el.getAttribute('action'))) el.setAttribute('action', a);
  });
  doc.querySelectorAll('a[href], area[href]').forEach((el) => {
    const v = el.getAttribute('href');
    if (skipRef(v)) return;
    const a = abs(v);
    if (!a) return;
    actions.push(() => {
      const target = pageMap.get(fetcher.pageKey(a));
      el.setAttribute('href', target ? relPath(pageDir, target) + hashOf(a) : a);
    });
  });

  return () => actions.forEach((fn) => fn());
}

function serialize(doc) {
  if (!doc.querySelector('meta[charset]')) {
    const m = doc.createElement('meta');
    m.setAttribute('charset', 'utf-8');
    doc.head.prepend(m);
  }
  return '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
}

// ───────────────────────── Relatórios ─────────────────────────
function mdTable(rows, header) {
  if (!rows.length) return '_nenhum_\n';
  return `| ${header.join(' | ')} |\n| ${header.map(() => '---').join(' | ')} |\n` + rows.map((r) => `| ${r.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |`).join('\n') + '\n';
}

function buildAnimationsReport(snap, keyframes, extraLibs) {
  const a = snap.animations;
  const s = snap.stats;
  const L = [];
  L.push(`# Relatório de animações e design — ${snap.title || snap.url}`);
  L.push(`URL: ${snap.url}\n`);
  L.push('## Bibliotecas e frameworks detectados');
  const libs = [...snap.libs, ...extraLibs.filter((x) => !snap.libs.some((l) => l.name === x))];
  L.push(libs.length ? libs.map((l) => `- ${typeof l === 'string' ? l : l.name + (l.version ? ' ' + l.version : '')}`).join('\n') : '_nenhuma conhecida_');
  L.push('\n## Recursos visuais pesados');
  L.push(
    [
      `- Elementos no DOM: ${s.elements}`,
      `- <canvas> (WebGL/2D): ${s.canvas}`,
      `- Vídeos: ${s.videos}`,
      `- Lottie: ${s.lottie}`,
      `- Spline: ${s.spline} · model-viewer: ${s.modelViewer}`,
      `- Animações SVG (SMIL): ${s.svgAnimations}`,
      `- Elementos position: sticky: ${s.sticky}`,
    ].join('\n'),
  );
  L.push('\n## Animações CSS em uso (@keyframes aplicados)');
  L.push(mdTable(a.cssAnimations.map((x) => [x.name, x.duration, x.timing, x.delay, x.iteration, x.count, x.sample]), ['nome', 'duração', 'easing', 'delay', 'repetições', 'elementos', 'exemplo']));
  L.push(`\n## @keyframes encontrados nos CSS (${keyframes.length})`);
  L.push(keyframes.length ? keyframes.map((k) => '- ' + k.name).join('\n') : '_nenhum_');
  L.push('\n(Código completo em `_easyclone/keyframes.css`.)');
  L.push(`\n## Transições CSS — ${a.transitionsCount} elementos com transition`);
  L.push(mdTable(a.transitionPatterns.map(([k, n]) => [...k.split(' | '), n]), ['propriedades', 'duração', 'easing', 'elementos']));
  L.push('\n## Animações atrelando ao scroll (animation-timeline)');
  L.push(a.scrollDriven.length ? a.scrollDriven.map((x) => `- ${x.el}: ${x.timeline}`).join('\n') : '_nenhuma (CSS)_');
  L.push('\n## Atributos data-* de animação (indicam libs de scroll/reveal)');
  L.push(a.dataAttrs.length ? a.dataAttrs.map(([k, n]) => `- \`${k}\` × ${n}`).join('\n') : '_nenhum_');
  L.push('\n## Animações rodando no momento da captura (Web Animations API)');
  L.push(mdTable(a.runtime.slice(0, 30).map((x) => [x.kind, x.name, x.target, x.duration]), ['tipo', 'nome', 'alvo', 'duração (ms)']));
  L.push('\n## Design tokens observados');
  const d = snap.design;
  L.push(`- Fontes mais usadas: ${d.fonts.map(([f, n]) => `${f} (${n})`).join(', ') || '—'}`);
  L.push(`- Fontes carregadas: ${d.loadedFonts.join(', ') || '—'}`);
  L.push(`- Cores de texto: ${d.textColors.map(([c, n]) => `${c} (${n})`).join(', ') || '—'}`);
  L.push(`- Cores de fundo: ${d.bgColors.map(([c, n]) => `${c} (${n})`).join(', ') || '—'}`);
  if (d.themeColor) L.push(`- theme-color: ${d.themeColor}`);
  return L.join('\n') + '\n';
}

const PHOTO_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' };

function clientPhotoFiles(client) {
  return ((client && client.photos) || []).map((p, i) => ({
    path: `cliente/foto-${String(i + 1).padStart(2, '0')}.${PHOTO_EXT[p.media_type] || 'jpg'}`,
    label: p.label,
    bytes: Uint8Array.from(atob(p.data), (c) => c.charCodeAt(0)),
  }));
}

function buildClientMd(client, photoFiles) {
  const L = [];
  L.push('# Dados do cliente');
  L.push(`> Coletado pela extensão EasyClone em ${new Date().toLocaleString('pt-BR')}. Use este arquivo como única fonte de verdade sobre o negócio.`);
  L.push('\n## Briefing escolhido\n' + optionsToText(client.options || {}));
  L.push('\n## Análise do negócio (feita pela IA)\n' + (client.analise || '_Não gerada (modo Sem API). Use os dados coletados abaixo._'));
  L.push('\n## Dados coletados\n' + (client.sources && client.sources.length ? formatSources(client.sources) : '_Nenhuma fonte lida; use o contexto adicional do briefing._'));
  L.push('\n## Fotos do cliente (pasta `cliente/`)');
  L.push(photoFiles.length ? photoFiles.map((f) => `- \`${f.path}\`: ${f.label}`).join('\n') : '_Nenhuma foto foi baixada._');
  return L.join('\n') + '\n';
}

function buildClonePrompt(snap, summary, libNames, client) {
  const hasClient = !!client;
  const task = hasClient
    ? `## Tarefa: adaptar este modelo para o meu cliente
Os dados do cliente estão em \`_easyclone/CLIENTE.md\` e as fotos dele em \`cliente/\`.

1. Abra \`index.html\` e liste as seções do modelo, na ordem.
2. Mantenha a estrutura de seções, o sistema de espaçamento, a tipografia e as animações do modelo.
3. Troque TODOS os textos pelos do cliente, escritos a partir do \`CLIENTE.md\`. Não invente dados (preço, endereço, horário, telefone): o que faltar fica como \`[PREENCHER: …]\` e você me avisa no final.
4. Troque as imagens pelas fotos de \`cliente/\`. Onde não houver foto, deixe um espaço reservado claro.
5. Troque logotipo, cores, título da página, meta description e links (WhatsApp, Instagram) pelos do cliente.
6. Não reaproveite marcas, textos ou imagens do site original.
7. Se o modelo foi baixado no modo Fiel e usa React ou Next, o JavaScript pode sobrescrever o texto que você trocar no HTML. Nesse caso, altere os dados ou componentes de origem, ou me peça para refazer o download no modo Snapshot.`
    : `## Tarefa (escolha uma e apague a outra)
**A) Recriar o design e as animações**
Leia \`index.html\`, os CSS e o relatório de animações. Reconstrua a página do zero em [STACK: HTML/CSS/JS | Next.js | Astro], com código limpo e componentes reutilizáveis, mantendo layout, ritmo de rolagem, tipografia e **as mesmas animações** (mesmas durações, easings e gatilhos). Compare lado a lado com o original em 375px, 768px e 1440px.

**B) Usar como referência para o MEU negócio**
Meu negócio: [DESCREVA AQUI]. Mantenha a estrutura de seções, o sistema de espaçamento e as animações deste clone, mas troque textos, imagens, logotipo e cores pelos meus. Não reaproveite marcas, textos ou imagens de terceiros.`;
  return `# Prompt para a sua IA de código — ${hasClient ? 'adaptar este modelo ao cliente' : 'usar este clone como referência'}

Esta pasta contém uma cópia local de **${snap.title || snap.url}** (${snap.url}), capturada em ${new Date().toLocaleString('pt-BR')} pela extensão EasyClone.

## O que há aqui
- \`index.html\` ${summary.pages > 1 ? `e mais ${summary.pages - 1} página(s) interna(s)` : '(página capturada)'}
- \`css/\`, \`js/\`, \`assets/fonts\`, \`assets/img\`, \`assets/media\` — recursos baixados e com os caminhos já reescritos para relativos
- \`_easyclone/animations.md\` — relatório de animações, bibliotecas e design tokens
- \`_easyclone/keyframes.css\` — todos os @keyframes extraídos
- \`_easyclone/report.json\` — dados brutos da captura (inclui arquivos que falharam)${hasClient ? '\n- `_easyclone/CLIENTE.md` — dados, análise e briefing do cliente\n- `cliente/` — fotos do cliente' : ''}

Bibliotecas detectadas: ${libNames.length ? libNames.join(', ') : 'nenhuma conhecida'}.

## Como abrir
Sirva a pasta com um servidor local (alguns scripts/fontes não funcionam em \`file://\`):
\`\`\`
npx serve .
\`\`\`

${task}

## Regras
- Respeitar \`prefers-reduced-motion\`.
- Sem rastreadores/analytics do site original.
- Rodar o projeto, abrir no navegador, conferir console sem erros e só então finalizar.
`;
}

// ───────────────────────── API principal ─────────────────────────
/**
 * snapshot: resultado de collectPage()
 * opts: { mode: 'faithful'|'snapshot', stripTrackers, media, crawl, maxPages }
 * hooks: { log(msg, level), progress(done, total) }
 */
export async function cloneSite(snapshot, opts, hooks = {}) {
  const log = hooks.log || (() => {});
  const origin = new URL(snapshot.url).origin;
  const fetcher = new Fetcher({ concurrency: 8, log, onProgress: hooks.progress });

  // 1) HTML da página principal
  let mode = opts.mode;
  let mainHtml = snapshot.html;
  if (mode === 'faithful') {
    try {
      log('Baixando o HTML original do servidor…');
      const r = await fetch(snapshot.url, { credentials: 'include' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      mainHtml = await r.text();
      const probe = new DOMParser().parseFromString(mainHtml, 'text/html');
      probe.querySelectorAll('script, style, noscript').forEach((n) => n.remove());
      if ((probe.body.textContent || '').trim().length < 200 && snapshot.textLength > 600) {
        log('⚠ O HTML original é quase vazio (site renderizado por JavaScript). Se o resultado ficar em branco, refaça no modo "Snapshot".', 'warn');
      }
    } catch (e) {
      log(`Não consegui o HTML original (${e.message}); usando o DOM renderizado.`, 'warn');
      mode = 'snapshot';
      mainHtml = snapshot.html;
    }
  }
  const keepJs = mode === 'faithful';
  const pOpts = { keepJs, stripTrackers: opts.stripTrackers, media: opts.media };

  // 2) páginas (principal + opcionais)
  const usedPages = new Set(['index.html']);
  const mainBaseDir = new URL(snapshot.url).pathname.replace(/[^/]*$/, '');
  const pageMap = new Map();
  const pages = [];
  const mainDoc = new DOMParser().parseFromString(mainHtml, 'text/html');
  pageMap.set(fetcher.pageKey(snapshot.url), 'index.html');
  pages.push({ url: snapshot.url, doc: mainDoc, path: 'index.html' });

  if (opts.crawl) {
    const maxPages = Math.max(1, opts.maxPages || 10);
    const seen = new Set([fetcher.pageKey(snapshot.url)]);
    const queue = internalLinks(mainDoc, snapshot.url, origin).filter((u) => !seen.has(fetcher.pageKey(u)));
    queue.forEach((u) => seen.add(fetcher.pageKey(u)));
    log(`Procurando páginas internas (até ${maxPages})…`);
    while (queue.length && pages.length < maxPages) {
      const batch = queue.splice(0, Math.min(4, maxPages - pages.length));
      const results = await Promise.all(
        batch.map(async (u) => {
          try {
            const r = await fetch(u, { credentials: 'include' });
            if (!r.ok || !/html/i.test(r.headers.get('content-type') || '')) return null;
            return { url: r.url || u, doc: new DOMParser().parseFromString(await r.text(), 'text/html') };
          } catch (e) {
            return null;
          }
        }),
      );
      for (let i = 0; i < results.length; i++) {
        const res = results[i];
        if (!res) continue;
        const finalKey = fetcher.pageKey(res.url);
        if (pageMap.has(finalKey)) {
          // redirecionou para uma página que já temos
          pageMap.set(fetcher.pageKey(batch[i]), pageMap.get(finalKey));
          continue;
        }
        const path = pagePathFor(res.url, usedPages, mainBaseDir);
        pageMap.set(finalKey, path);
        pageMap.set(fetcher.pageKey(batch[i]), path);
        pages.push({ url: res.url, doc: res.doc, path });
        log(`+ página ${path}`);
        for (const l of internalLinks(res.doc, res.url, origin)) {
          const k = fetcher.pageKey(l);
          if (!seen.has(k)) {
            seen.add(k);
            queue.push(l);
          }
        }
      }
    }
  }

  // 3) agenda downloads de todos os recursos e espera terminar
  log(`Analisando ${pages.length} página(s) e baixando recursos…`);
  const finalizers = pages.map((pg) => preparePage(pg.doc, pg.url, { fetcher, opts: pOpts, pageMap, pagePath: pg.path }));
  await fetcher.idle();
  finalizers.forEach((f) => f());

  // 4) monta o zip
  const zip = new ZipWriter();
  const cssTexts = [];
  for (const pg of pages) zip.add(pg.path, serialize(pg.doc));
  // CSS inline também pode ter @keyframes
  pages.forEach((pg) => pg.doc.querySelectorAll('style').forEach((s) => cssTexts.push(s.textContent || '')));

  let bytes = 0;
  const failed = [];
  let files = 0;
  for (const e of fetcher.map.values()) {
    if (!e.ok) {
      failed.push({ url: e.url, kind: e.kind, error: e.error });
      continue;
    }
    if (e.kind === 'css') {
      const cssDir = dirname(e.path);
      const out = rewriteCss(e.text, (u) => {
        if (skipRef(u)) return null;
        let a;
        try {
          a = new URL(u, e.url);
        } catch (err) {
          return null;
        }
        const ent = fetcher.map.get(fetcher.key(a.href));
        return ent && ent.ok ? relPath(cssDir, ent.path) + a.hash : a.href;
      });
      cssTexts.push(out);
      zip.add(e.path, out);
      bytes += out.length;
    } else {
      zip.add(e.path, e.buf);
      bytes += e.buf.length;
    }
    files++;
  }

  // 5) relatórios
  const kfMap = new Map();
  cssTexts.forEach((t) => extractKeyframes(t).forEach((k) => !kfMap.has(k.name) && kfMap.set(k.name, k)));
  const keyframes = [...kfMap.values()];
  const allScripts = [...snapshot.scriptUrls, ...[...fetcher.map.keys()].filter((k) => /\.m?js(\?|$)/.test(k))];
  const urlLibs = [];
  const URL_LIBS = [
    ['GSAP', /gsap/i], ['ScrollTrigger', /scrolltrigger/i], ['Lenis', /lenis/i], ['Locomotive Scroll', /locomotive/i],
    ['AOS', /(^|[\/.\-])aos([\/.\-]|$)/i], ['Lottie', /lottie|bodymovin/i], ['Three.js', /three(\.min)?\.js|three\.module/i],
    ['Swiper', /swiper/i], ['anime.js', /anime(\.min)?\.js/i], ['Splide', /splide/i], ['ScrollReveal', /scrollreveal/i],
    ['Framer Motion', /framer-motion|framer\.com/i], ['Barba.js', /barba/i], ['Spline', /spline/i],
  ];
  for (const [name, re] of URL_LIBS) if (allScripts.some((u) => re.test(u))) urlLibs.push(name);

  const summary = { pages: pages.length, files, bytes, failed: failed.length, mode, client: !!opts.client };
  const libNames = [...new Set([...snapshot.libs.map((l) => l.name), ...urlLibs])];
  zip.add('_easyclone/animations.md', buildAnimationsReport(snapshot, keyframes, urlLibs));
  zip.add('_easyclone/keyframes.css', keyframes.map((k) => k.css).join('\n\n') + '\n');
  if (opts.client) {
    const photoFiles = clientPhotoFiles(opts.client);
    photoFiles.forEach((f) => zip.add(f.path, f.bytes));
    zip.add('_easyclone/CLIENTE.md', buildClientMd(opts.client, photoFiles));
    log(`Dados do cliente incluídos (${photoFiles.length} fotos).`, 'ok');
  }
  zip.add('_easyclone/PROMPT-IA.md', buildClonePrompt(snapshot, summary, libNames, opts.client));
  zip.add(
    '_easyclone/report.json',
    JSON.stringify(
      { source: snapshot.url, capturedAt: new Date().toISOString(), mode, summary, libs: libNames, stats: snapshot.stats, design: snapshot.design, failed, pages: pages.map((p) => ({ url: p.url, path: p.path })) },
      null,
      2,
    ),
  );

  log(`Compactando ${files} arquivos (${formatBytes(bytes)})…`);
  const blob = await zip.toBlob();
  const host = new URL(snapshot.url).hostname.replace(/^www\./, '').replace(/[^\w.\-]+/g, '_');
  return {
    blob,
    filename: `${host}-${timestamp()}.zip`,
    summary: { ...summary, zipSize: blob.size, libs: libNames, keyframes: keyframes.length },
    prompt: buildClonePrompt(snapshot, summary, libNames, opts.client),
  };
}
