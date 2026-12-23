// Funções injetadas nas páginas via chrome.scripting.executeScript({ func }).
// IMPORTANTE: cada função precisa ser 100% autossuficiente (nada de variáveis/imports de fora),
// porque o Chrome serializa só o corpo da função.

// ───────────────────────── Instagram ─────────────────────────
export async function extractInstagramProfile(opts) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const maxPosts = (opts && opts.maxPosts) || 20;
  const captionCount = opts && opts.captions != null ? opts.captions : 8;

  // espera o cabeçalho e o grid renderizarem
  for (let i = 0; i < 24; i++) {
    if (document.querySelector('header') && document.querySelector('a[href*="/p/"], a[href*="/reel/"]')) break;
    await sleep(500);
  }

  const meta = (k) => {
    const el = document.querySelector(`meta[property="${k}"], meta[name="${k}"]`);
    return (el && el.getAttribute('content')) || '';
  };
  const clean = (t) => (t || '').replace(/\n{3,}/g, '\n\n').trim();
  const header = document.querySelector('header');

  const out = {
    url: location.href,
    handle: location.pathname.split('/').filter(Boolean)[0] || '',
    loginRequired: /\/accounts\/login/.test(location.pathname),
    isPrivate: /(this account is private|esta conta é privada|conta privada)/i.test(document.body.innerText || ''),
    ogTitle: meta('og:title'),
    ogDescription: meta('og:description'),
    ogImage: meta('og:image'),
    headerText: clean(header && header.innerText).slice(0, 2500),
    links: [],
    posts: [],
  };

  // links da bio (o Instagram embrulha em l.instagram.com/?u=<url real>)
  const links = [];
  document.querySelectorAll('header a[href]').forEach((a) => {
    try {
      const u = new URL(a.href);
      if (u.hostname === 'l.instagram.com') {
        const real = u.searchParams.get('u');
        if (real) links.push({ text: a.innerText.trim(), href: real });
      } else if (!/(^|\.)instagram\.com$/.test(u.hostname)) {
        links.push({ text: a.innerText.trim(), href: a.href });
      }
    } catch (e) {}
  });
  out.links = links.slice(0, 6);

  // grid de posts (rola um pouco para carregar mais)
  const seen = new Map();
  const grab = () => {
    document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]').forEach((a) => {
      const href = a.href.split('?')[0];
      if (seen.has(href)) return;
      const img = a.querySelector('img');
      seen.set(href, {
        href,
        type: href.includes('/reel/') ? 'reel' : 'post',
        alt: (img && img.alt) || '',
        src: (img && (img.currentSrc || img.src)) || '',
      });
    });
  };
  grab();
  // o Instagram carrega ~12 posts por vez: rola até chegar em maxPosts ou parar de aparecer post novo
  let stale = 0;
  for (let i = 0; i < 14 && seen.size < maxPosts && stale < 2; i++) {
    const before = seen.size;
    window.scrollBy(0, window.innerHeight);
    await sleep(1000);
    grab();
    stale = seen.size === before ? stale + 1 : 0;
  }
  window.scrollTo(0, 0);
  out.posts = [...seen.values()].slice(0, maxPosts);

  // legendas: o HTML de cada post traz og:description com a legenda
  const queue = out.posts.slice(0, captionCount);
  const worker = async () => {
    while (queue.length) {
      const p = queue.shift();
      try {
        const r = await fetch(p.href, { credentials: 'include' });
        const html = await r.text();
        const d = new DOMParser().parseFromString(html, 'text/html');
        const el = d.querySelector('meta[property="og:description"]');
        p.caption = ((el && el.getAttribute('content')) || '').slice(0, 900);
      } catch (e) {}
    }
  };
  await Promise.all([worker(), worker(), worker()]);

  return out;
}

// ───────────────────────── Site genérico (para entender o negócio) ─────────────────────────
export async function extractGenericPage() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await sleep(1200);
  const meta = (k) => {
    const el = document.querySelector(`meta[property="${k}"], meta[name="${k}"]`);
    return (el && el.getAttribute('content')) || '';
  };
  const txt = (el) => (el.innerText || '').replace(/\s+/g, ' ').trim();
  const headings = [...document.querySelectorAll('h1, h2, h3')]
    .map((h) => h.tagName + ': ' + txt(h))
    .filter((t) => t.length > 4)
    .slice(0, 40);
  const social = [...document.querySelectorAll('a[href]')]
    .map((a) => a.href)
    .filter((h) => /(instagram\.com|facebook\.com|wa\.me|api\.whatsapp\.com|tiktok\.com|youtube\.com|linkedin\.com|x\.com|twitter\.com)/i.test(h));
  const ctas = [...document.querySelectorAll('a, button')]
    .filter((el) => /btn|button|cta/i.test(el.className || '') || el.tagName === 'BUTTON')
    .map(txt)
    .filter((t) => t && t.length < 60);
  return {
    url: location.href,
    title: document.title,
    lang: document.documentElement.lang || '',
    description: meta('description') || meta('og:description'),
    ogImage: meta('og:image'),
    themeColor: meta('theme-color'),
    headings,
    ctas: [...new Set(ctas)].slice(0, 15),
    social: [...new Set(social)].slice(0, 10),
    text: (document.body.innerText || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 6000),
    images: [...document.images]
      .filter((i) => i.naturalWidth > 120)
      .slice(0, 8)
      .map((i) => ({ src: i.currentSrc || i.src, alt: i.alt || '' })),
  };
}

// ───────────────────────── Coleta completa para o clonador ─────────────────────────
// Roda no mundo MAIN (precisa enxergar window.gsap, etc.).
export async function collectPage(opts) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const doc = document;

  // 1) rola a página para disparar lazy-load e animações de scroll
  if (opts && opts.scroll) {
    const step = Math.max(300, Math.floor(window.innerHeight * 0.8));
    let y = 0;
    let guard = 0;
    while (y < doc.documentElement.scrollHeight && guard++ < 200) {
      window.scrollTo({ top: y, behavior: 'instant' });
      await sleep(220);
      y += step;
    }
    window.scrollTo({ top: doc.documentElement.scrollHeight, behavior: 'instant' });
    await sleep(500);
    window.scrollTo({ top: 0, behavior: 'instant' });
    await sleep(600);
  }

  // 2) DOM renderizado, com CSS-in-JS (inserido via insertRule) serializado de volta
  const clone = doc.documentElement.cloneNode(true);
  const liveStyles = [...doc.querySelectorAll('style')];
  const cloneStyles = [...clone.querySelectorAll('style')];
  liveStyles.forEach((s, i) => {
    const c = cloneStyles[i];
    if (!c) return;
    try {
      if (s.sheet && s.sheet.cssRules && s.sheet.cssRules.length && (!s.textContent || s.textContent.trim().length < 2)) {
        c.textContent = [...s.sheet.cssRules].map((r) => r.cssText).join('\n');
      }
    } catch (e) {}
  });
  try {
    if (doc.adoptedStyleSheets && doc.adoptedStyleSheets.length) {
      const st = doc.createElement('style');
      st.setAttribute('data-easyclone', 'adopted');
      st.textContent = doc.adoptedStyleSheets.map((sh) => [...sh.cssRules].map((r) => r.cssText).join('\n')).join('\n');
      const head = clone.querySelector('head');
      if (head) head.appendChild(st);
    }
  } catch (e) {}
  const html = '<!DOCTYPE html>\n' + clone.outerHTML;

  // 3) bibliotecas de animação / frameworks
  const w = window;
  const libs = [];
  const add = (name, fn) => {
    try {
      const v = fn();
      if (v) libs.push({ name, version: typeof v === 'string' ? v : '' });
    } catch (e) {}
  };
  add('GSAP', () => w.gsap && (w.gsap.version || true));
  add('ScrollTrigger', () => w.ScrollTrigger || (w.gsap && w.gsap.plugins && w.gsap.plugins.scrollTrigger));
  add('Lenis', () => w.Lenis || w.lenis);
  add('Locomotive Scroll', () => w.LocomotiveScroll);
  add('AOS', () => w.AOS);
  add('Lottie', () => (w.lottie && (w.lottie.version || true)) || w.bodymovin);
  add('Three.js', () => w.THREE && (String(w.THREE.REVISION) || true));
  add('anime.js', () => w.anime);
  add('Swiper', () => w.Swiper);
  add('Splide', () => w.Splide);
  add('Typed.js', () => w.Typed);
  add('ScrollReveal', () => w.ScrollReveal);
  add('Barba.js', () => w.barba);
  add('Framer Motion / Framer', () => doc.querySelector('[data-framer-name], [data-framer-component-type]'));
  add('Webflow', () => w.Webflow);
  add('jQuery', () => w.jQuery && w.jQuery.fn && w.jQuery.fn.jquery);
  add('Bootstrap', () => w.bootstrap);
  add('Alpine.js', () => w.Alpine);
  add('Vue', () => w.__VUE__ || doc.querySelector('[data-v-app]') || w.Vue);
  add('React', () => doc.querySelector('[data-reactroot], #__next, #root[data-reactroot]') && 'detectado');
  add('Next.js', () => w.__NEXT_DATA__ && 'detectado');
  add('Nuxt', () => w.__NUXT__ && 'detectado');
  add('Shopify', () => w.Shopify);
  add('WordPress', () => doc.querySelector('meta[name="generator"][content*="WordPress"]') && 'detectado');
  add('Elementor', () => doc.querySelector('[data-elementor-type], .elementor') && 'detectado');
  add('Wix', () => doc.querySelector('meta[name="generator"][content*="Wix"]') && 'detectado');

  const scriptUrls = [...doc.querySelectorAll('script[src]')].map((s) => s.src);

  // 4) animações, paleta e fontes (amostra dos computed styles)
  const sel = (el) => {
    if (!el || !el.tagName) return '';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean).slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
    return s;
  };
  const toHex = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    if (p.length >= 4 && p[3] === 0) return null;
    return '#' + p.slice(0, 3).map((n) => Math.round(n).toString(16).padStart(2, '0')).join('');
  };

  const all = [...doc.querySelectorAll('body *')].slice(0, 6000);
  const animMap = new Map();
  const transMap = new Map();
  const scrollDriven = [];
  const textColors = new Map();
  const bgColors = new Map();
  const fonts = new Map();
  let transitions = 0;
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);

  for (const el of all) {
    const cs = getComputedStyle(el);
    if (cs.animationName && cs.animationName !== 'none') {
      const key = cs.animationName + '|' + cs.animationDuration;
      let a = animMap.get(key);
      if (!a) {
        a = {
          name: cs.animationName,
          duration: cs.animationDuration,
          timing: cs.animationTimingFunction,
          delay: cs.animationDelay,
          iteration: cs.animationIterationCount,
          count: 0,
          sample: sel(el),
        };
        animMap.set(key, a);
      }
      a.count++;
    }
    if (cs.transitionDuration && cs.transitionDuration.split(',').some((d) => parseFloat(d) > 0)) {
      transitions++;
      bump(transMap, `${cs.transitionProperty} | ${cs.transitionDuration} | ${cs.transitionTimingFunction}`);
    }
    if (cs.animationTimeline && cs.animationTimeline !== 'auto' && cs.animationTimeline !== 'none') {
      scrollDriven.push({ el: sel(el), timeline: cs.animationTimeline });
    }
    const tc = toHex(cs.color);
    if (tc) bump(textColors, tc);
    const bc = toHex(cs.backgroundColor);
    if (bc) bump(bgColors, bc);
    const ff = (cs.fontFamily || '').split(',')[0].replace(/["']/g, '').trim();
    if (ff) bump(fonts, ff);
  }
  const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);

  const runtimeAnimations = [];
  try {
    for (const a of doc.getAnimations().slice(0, 60)) {
      const t = a.effect && a.effect.getTiming ? a.effect.getTiming() : {};
      runtimeAnimations.push({
        kind: a.constructor.name,
        name: a.animationName || a.transitionProperty || '',
        target: sel(a.effect && a.effect.target),
        duration: t.duration,
      });
    }
  } catch (e) {}

  const dataAttrs = new Map();
  const attrRe = /^data-(aos|scroll|animate|anim|gsap|motion|reveal|parallax|lenis|swiper|splide|wow|framer|sal|rellax|w-id|lottie|speed|trigger)/i;
  for (const el of all) {
    for (const at of el.attributes) if (attrRe.test(at.name)) bump(dataAttrs, at.name);
  }

  let loadedFonts = [];
  try {
    loadedFonts = [...new Set([...doc.fonts].filter((f) => f.status === 'loaded').map((f) => f.family.replace(/["']/g, '')))];
  } catch (e) {}

  const q = (s) => doc.querySelectorAll(s).length;
  return {
    html,
    url: location.href,
    baseURI: doc.baseURI,
    title: doc.title,
    lang: doc.documentElement.lang || '',
    textLength: (doc.body.innerText || '').length,
    libs,
    scriptUrls,
    stats: {
      elements: doc.querySelectorAll('*').length,
      images: q('img'),
      scripts: q('script'),
      stylesheets: q('link[rel~="stylesheet"], style'),
      videos: q('video'),
      canvas: q('canvas'),
      svgAnimations: q('animate, animateTransform, animateMotion'),
      lottie: q('lottie-player, dotlottie-player, dotlottie-wc, [data-lottie]'),
      spline: q('spline-viewer'),
      modelViewer: q('model-viewer'),
      sticky: all.filter((e) => getComputedStyle(e).position === 'sticky').length,
    },
    animations: {
      cssAnimations: [...animMap.values()].sort((a, b) => b.count - a.count).slice(0, 40),
      transitionsCount: transitions,
      transitionPatterns: top(transMap, 12),
      scrollDriven: scrollDriven.slice(0, 20),
      runtime: runtimeAnimations,
      dataAttrs: top(dataAttrs, 20),
    },
    design: {
      fonts: top(fonts, 6),
      loadedFonts: loadedFonts.slice(0, 20),
      textColors: top(textColors, 8),
      bgColors: top(bgColors, 8),
      themeColor: (doc.querySelector('meta[name="theme-color"]') || {}).content || '',
    },
  };
}
