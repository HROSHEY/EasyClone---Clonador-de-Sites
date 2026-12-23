import { extractInstagramProfile, extractGenericPage, collectPage } from '../lib/extractors.js';
import { generatePrompt, buildDirectPrompt, PROVIDERS, DEFAULT_PROVIDER } from '../lib/llm.js';
import { cloneSite } from '../lib/siteclone.js';
import { ZipWriter } from '../lib/zip.js';
import { sleep, formatBytes } from '../lib/util.js';
import { getConn, setConn, vs, pairStart, pairPoll, uploadBlob, uploadPhoto, downloadKey, siteLink, DEFAULT_VS_URL } from '../lib/vicestudio.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ───────────────────────── tabs ─────────────────────────
$$('.tab').forEach((t) =>
  t.addEventListener('click', () => showTab(t.dataset.tab)),
);
function showTab(name) {
  $$('.tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === name));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
  if (name === 'clone') refreshTarget();
  if (name === 'models') renderModels();
}

// ───────────────────────── storage ─────────────────────────
const FORM_FIELDS = ['src-url', 'opt-type', 'opt-stack', 'opt-cta', 'opt-lang', 'opt-style', 'opt-extra', 'clone-mode', 'clone-max'];
const CHECK_FIELDS = ['opt-captions', 'opt-vision', 'clone-scroll', 'clone-trackers', 'clone-media', 'clone-crawl'];

// config por provedor: { provider, providers: { anthropic: { apiKey, model }, openrouter: {...}, openai: {...} } }
let cfg = { provider: DEFAULT_PROVIDER, providers: {} };
let savedTemplate = '';

function fillProviderFields() {
  const p = $('#cfg-provider').value;
  const def = PROVIDERS[p];
  const cur = cfg.providers[p] || {};
  $('#cfg-key-label').textContent = 'Chave da API: ' + def.label;
  $('#cfg-key').placeholder = def.keyHint;
  $('#cfg-key').value = cur.apiKey || '';
  $('#cfg-model').value = cur.model || def.models[0];
  $('#models').innerHTML = def.models.map((m) => `<option value="${m}" label="${(def.notes && def.notes[m]) || ''}">`).join('');
}

async function loadSettings() {
  const st = await chrome.storage.local.get(['cfg', 'apiKey', 'model', 'form']);
  if (st.cfg) cfg = st.cfg;
  else if (st.apiKey) cfg.providers.anthropic = { apiKey: st.apiKey, model: st.model }; // migra config antiga
  $('#cfg-provider').innerHTML = Object.entries(PROVIDERS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
  $('#cfg-provider').value = cfg.provider in PROVIDERS ? cfg.provider : DEFAULT_PROVIDER;
  fillProviderFields();
  const form = st.form || {};
  FORM_FIELDS.forEach((id) => form[id] != null && ($('#' + id).value = form[id]));
  CHECK_FIELDS.forEach((id) => form[id] != null && ($('#' + id).checked = form[id]));
  savedTemplate = form['opt-template'] || '';
}
$('#cfg-provider').addEventListener('change', fillProviderFields);

function activeLLM() {
  const p = cfg.provider in PROVIDERS ? cfg.provider : DEFAULT_PROVIDER;
  const cur = cfg.providers[p] || {};
  return { provider: p, apiKey: cur.apiKey || '', model: cur.model || PROVIDERS[p].models[0], label: PROVIDERS[p].label };
}
let saveTimer;
function saveForm() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const form = {};
    FORM_FIELDS.forEach((id) => (form[id] = $('#' + id).value));
    CHECK_FIELDS.forEach((id) => (form[id] = $('#' + id).checked));
    form['opt-template'] = $('#opt-template').value;
    chrome.storage.local.set({ form });
  }, 300);
}
[...FORM_FIELDS, ...CHECK_FIELDS, 'opt-template'].forEach((id) => $('#' + id).addEventListener('input', saveForm));

$('#btn-save-cfg').addEventListener('click', async () => {
  const p = $('#cfg-provider').value;
  cfg.provider = p;
  cfg.providers[p] = { apiKey: $('#cfg-key').value.trim(), model: $('#cfg-model').value.trim() || PROVIDERS[p].models[0] };
  await chrome.storage.local.set({ cfg });
  $('#cfg-status').textContent = 'Salvo ✓';
  setTimeout(() => ($('#cfg-status').textContent = ''), 2000);
});

// ───────────────────────── helpers ─────────────────────────
function makeLogger(sel) {
  const box = $(sel);
  return (msg, level = '') => {
    const d = document.createElement('div');
    if (level) d.className = level;
    d.textContent = msg;
    box.appendChild(d);
    box.scrollTop = box.scrollHeight;
  };
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

function waitForLoad(tabId, timeout = 30000) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const timer = setTimeout(done, timeout);
    const listener = (id, info) => id === tabId && info.status === 'complete' && done();
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => t.status === 'complete' && done());
  });
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function copyText(text, btn) {
  await navigator.clipboard.writeText(text);
  const old = btn.textContent;
  btn.textContent = 'Copiado ✓';
  setTimeout(() => (btn.textContent = old), 1500);
}

function normalizeSource(line) {
  const s = line.trim();
  if (!s) return null;
  // "@perfil" ou "perfil" (sem ponto/barra) viram links do Instagram
  if (/^@[\w.]+$/.test(s) || /^\w+$/.test(s)) return 'https://www.instagram.com/' + s.replace(/^@/, '') + '/';
  return /^https?:\/\//i.test(s) ? s : 'https://' + s;
}

function collectOptions() {
  return {
    type: $('#opt-type').value,
    stack: $('#opt-stack').value,
    cta: $('#opt-cta').value.trim(),
    lang: $('#opt-lang').value.trim(),
    style: $('#opt-style').value.trim(),
    extra: $('#opt-extra').value.trim(),
  };
}

function showResult(result, log) {
  $('#analysis-out').textContent = result.analise || '(sem análise)';
  $('#analysis-box').classList.toggle('hidden', !result.analise);
  $('#prompt-out').value = result.prompt;
  $('#result').classList.remove('hidden');
  log('Pronto ✓', 'ok');
  $('#result').scrollIntoView({ behavior: 'smooth' });
}

// ───────────────────────── ViceStudio: conexão ─────────────────────────
let vsInfo = null; // resposta do /ext/ping quando conectado
let pairing = null;

async function refreshVs() {
  const c = await getConn();
  $('#vs-url').value = c.url;
  $('#btn-vs-disconnect').classList.toggle('hidden', !c.token);
  $('#btn-vs-connect').textContent = c.token ? 'Reconectar' : 'Conectar';
  vsInfo = null;
  if (c.token) {
    try {
      vsInfo = await vs('/ext/ping');
      $('#vs-status').innerHTML = `✓ Conectado a <b>${esc(c.url)}</b>` + (vsInfo.hasApify ? '' : ' · <span style="color:var(--warn)">falta a chave da Apify no ViceStudio</span>') + (vsInfo.hasAI ? '' : ' · <span style="color:var(--warn)">falta a chave de IA no ViceStudio</span>');
    } catch (e) {
      $('#vs-status').textContent = '✗ ' + e.message;
    }
  } else {
    $('#vs-status').textContent = 'Não conectado: a extensão funciona em modo local.';
  }
  const on = Boolean(vsInfo);
  $('#vs-badge').classList.toggle('hidden', !on);
  $('#vs-badge').textContent = on ? 'Conectado ao ViceStudio: os dados serão salvos em Sites e você poderá enriquecer com a Apify.' : '';
  $('#btn-generate').textContent = on ? 'Coletar dados' : 'Gerar prompt com IA';
  $$('.vs-only').forEach((el) => el.classList.toggle('hidden', !on));
  $('#lead-card').classList.toggle('hidden', !on);
  if (on) refreshLead();
  fillTemplateSelect();
}

$('#btn-vs-connect').addEventListener('click', async () => {
  const url = ($('#vs-url').value.trim() || DEFAULT_VS_URL).replace(/\/+$/, '');
  clearInterval(pairing);
  try {
    const p = await pairStart(url);
    $('#vs-status').innerHTML = `Digite o código <b style="font-size:16px;letter-spacing:1px">${esc(p.code)}</b> no ViceStudio, em <a href="${esc(url)}/#/integracoes" target="_blank">Integrações › EasyClone › Conectar extensão</a>. Aguardando aprovação…`;
    const until = Date.now() + (p.expiresIn || 600) * 1000;
    pairing = setInterval(async () => {
      try {
        const r = await pairPoll(url, p.code, p.secret);
        if (r.status === 'approved') {
          clearInterval(pairing);
          await setConn({ url, token: r.token, name: r.name });
          refreshVs();
        } else if (r.status === 'expired' || Date.now() > until) {
          clearInterval(pairing);
          $('#vs-status').textContent = 'O código venceu. Clique em Conectar de novo.';
        }
      } catch (e) {
        clearInterval(pairing);
        $('#vs-status').textContent = '✗ ' + e.message;
      }
    }, 3000);
  } catch (e) {
    $('#vs-status').textContent = '✗ Não consegui falar com o ViceStudio: ' + e.message;
  }
});
$('#btn-vs-disconnect').addEventListener('click', async () => {
  await setConn({ token: '', name: '' });
  refreshVs();
});

// ───────────────────────── PROMPT: coleta local ─────────────────────────
let abortCtl = null;

$('#btn-use-tab').addEventListener('click', async () => {
  const tab = await activeTab();
  if (!tab || !/^https?:/.test(tab.url || '')) return;
  const box = $('#src-url');
  box.value = (box.value.trim() ? box.value.trim() + '\n' : '') + tab.url;
  saveForm();
});

async function scrapeSource(url, opts, log) {
  const isIG = /(^|\/\/)(www\.)?instagram\.com\//i.test(url);
  log(`Abrindo ${url}…`);
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await waitForLoad(tab.id);
    await sleep(isIG ? 2500 : 800);
    const info = await chrome.tabs.get(tab.id);
    if (isIG && /\/accounts\/login/.test(info.url || '')) {
      throw new Error('O Instagram pediu login. Entre na sua conta neste Chrome e tente de novo.');
    }
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: isIG ? extractInstagramProfile : extractGenericPage,
      args: isIG ? [{ maxPosts: 20, captions: opts.captions ? 20 : 0 }] : [],
    });
    const data = res && res.result;
    if (!data) throw new Error('Não consegui ler a página.');
    return { kind: isIG ? 'instagram' : 'site', ...data };
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function fetchImageB64(src, signal) {
  try {
    const r = await fetch(src, { signal });
    if (!r.ok) return null;
    const b = await r.blob();
    const type = b.type || 'image/jpeg';
    if (b.size > 4.5e6 || !/^image\/(jpeg|png|gif|webp)$/.test(type)) return null;
    const buf = new Uint8Array(await b.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { media_type: type, data: btoa(s) };
  } catch (e) {
    return null;
  }
}

async function collectImages(sources, signal) {
  const wanted = [];
  for (const s of sources) {
    if (s.kind === 'instagram') {
      if (s.ogImage) wanted.push({ src: s.ogImage, label: `foto de perfil de @${s.handle}` });
      s.posts.filter((p) => p.src).slice(0, 6).forEach((p, i) => wanted.push({ src: p.src, label: `post ${i + 1} de @${s.handle}${p.alt ? ' — ' + p.alt.slice(0, 120) : ''}` }));
    } else {
      s.images.slice(0, 4).forEach((im, i) => wanted.push({ src: im.src, label: `imagem ${i + 1} de ${s.url}${im.alt ? ' — ' + im.alt.slice(0, 100) : ''}` }));
    }
  }
  const out = [];
  await Promise.all(
    wanted.slice(0, 10).map(async (w) => {
      const img = await fetchImageB64(w.src, signal);
      if (img) out.push({ ...img, label: w.label });
    }),
  );
  return out;
}

function setPromptBusy(busy) {
  ['btn-generate', 'btn-direct', 'btn-vs-enrich', 'btn-vs-generate'].forEach((id) => ($('#' + id).disabled = busy));
  $('#btn-cancel').classList.toggle('hidden', !busy);
}

async function scrapeAll(urls, log) {
  const sources = [];
  const scrapeOpts = { captions: $('#opt-captions').checked };
  for (const u of urls) {
    try {
      const s = await scrapeSource(u, scrapeOpts, log);
      sources.push(s);
      if (s.kind === 'instagram') log(`✓ @${s.handle}: ${s.posts.length} posts lidos${s.isPrivate ? ' (perfil privado)' : ''}`, s.isPrivate ? 'warn' : 'ok');
      else log(`✓ ${s.title || s.url}: ${s.text.length} caracteres de texto`, 'ok');
    } catch (e) {
      log(`✗ ${u}: ${e.message}`, 'err');
    }
  }
  return sources;
}

let lastClient = null; // dados do cliente da última geração (ficam só na memória do painel)

function refreshClientCard() {
  const c = lastClient;
  const names = c ? c.sources.map((s) => (s.kind === 'instagram' ? '@' + s.handle : s.title || s.url)).join(', ') : '';
  $('#client-title').textContent = c ? `${names || 'Contexto manual'} · ${c.photos.length} foto(s)` : 'Nenhum. Rode a aba Prompt antes para incluir.';
  $('#clone-client').disabled = !c;
  $('#clone-client').checked = !!c;
  $('#btn-clear-client').classList.toggle('hidden', !c);
}
$('#btn-clear-client').addEventListener('click', () => {
  lastClient = null;
  refreshClientCard();
});

async function runPrompt(useApi) {
  const log = makeLogger('#log-prompt');
  $('#log-prompt').innerHTML = '';
  $('#result').classList.add('hidden');

  const urls = $('#src-url').value.split('\n').map(normalizeSource).filter(Boolean);
  const options = collectOptions();
  if (!urls.length && !options.extra) return log('Cole pelo menos um link (ou escreva um contexto).', 'err');

  if (useApi && vsInfo) return vsCollect(urls, options, log);

  const llm = activeLLM();
  if (useApi && !llm.apiKey) {
    log(`Configure a chave do provedor ${llm.label} na aba Config ou use o botão "Sem API".`, 'err');
    return;
  }

  abortCtl = new AbortController();
  setPromptBusy(true);
  try {
    const sources = await scrapeAll(urls, log);
    if (!sources.length && !options.extra) throw new Error('Nenhuma fonte pôde ser lida.');
    const tpl = await selectedTemplate();
    if (tpl) options.template = { name: tpl.name, meta: tpl.meta };

    let result;
    let images = [];
    if (useApi) {
      if ($('#opt-vision').checked && sources.length) {
        log('Baixando imagens para análise visual…');
        images = await collectImages(sources, abortCtl.signal);
        log(`${images.length} imagens anexadas.`);
      }
      log(`Pedindo ao ${llm.model} (${llm.label}) para analisar e escrever o prompt…`);
      result = await generatePrompt({ ...llm, sources, options, images, signal: abortCtl.signal });
    } else {
      result = { analise: 'Modo sem API: os dados coletados e as instruções estão no texto abaixo. Cole na sua IA de código — ela fará a análise e a construção.', prompt: buildDirectPrompt({ sources, options }) };
    }
    // guarda os dados do cliente (e as fotos) para a aba Baixar site
    let photos = images;
    if (!photos.length && sources.length) {
      log('Guardando as fotos do cliente…');
      photos = await collectImages(sources, abortCtl.signal);
    }
    lastClient = { sources, options: { ...options }, analise: useApi ? result.analise || '' : '', photos };
    refreshClientCard();
    showResult(result, log);
  } catch (e) {
    log(e.name === 'AbortError' ? 'Cancelado.' : '✗ ' + e.message, e.name === 'AbortError' ? 'warn' : 'err');
  } finally {
    abortCtl = null;
    setPromptBusy(false);
  }
}

$('#btn-generate').addEventListener('click', () => runPrompt(true));
$('#btn-direct').addEventListener('click', () => runPrompt(false));
$('#btn-cancel').addEventListener('click', () => abortCtl && abortCtl.abort());
$('#btn-copy').addEventListener('click', (e) => copyText($('#prompt-out').value, e.target));
$('#btn-save-md').addEventListener('click', () => download(new Blob([$('#prompt-out').value], { type: 'text/markdown' }), 'prompt-easyclone.md'));

// ───────────────────────── PROMPT: fluxo ViceStudio ─────────────────────────
const IDENTITY_FIELDS = [
  ['nome', 'Nome do negócio'],
  ['cidade', 'Cidade - UF'],
  ['categoria', 'Categoria (Google Maps)'],
  ['instagram', '@ Instagram'],
  ['site', 'Site'],
  ['mapsUrl', 'Link do Google Maps'],
  ['facebook', 'Página do Facebook'],
  ['tiktok', '@ TikTok'],
  ['cnpj', 'CNPJ'],
  ['dono', 'Dono (perfil profissional)'],
];
const DEFAULT_SOURCES = ['maps', 'competitors', 'instagram', 'cnpj'];
const ST_LABEL = { running: ['buscando…', 'warn'], done: ['pronto', 'ok'], failed: ['falhou', 'err'], skipped: ['faltam dados', ''] };

const cur = { site: null, images: [], pollTimer: null };

function renderIdentity(identity = {}) {
  $('#vs-identity').innerHTML = IDENTITY_FIELDS.map(([k, label]) => `<label>${esc(label)}<input type="text" data-id="${k}" value="${esc(identity[k] || '')}" /></label>`).join('');
}
const readIdentity = () => Object.fromEntries($$('#vs-identity input').map((i) => [i.dataset.id, i.value.trim()]));

function renderSources() {
  const enr = cur.site?.enrichment || {};
  const chosen = new Set($$('#vs-sources input:checked').map((i) => i.value));
  const pre = chosen.size ? chosen : new Set(Object.keys(enr).length ? Object.keys(enr) : DEFAULT_SOURCES);
  $('#vs-sources').innerHTML = (vsInfo?.sources || [])
    .map((s) => {
      const e = enr[s.id];
      const [lbl, cls] = e ? ST_LABEL[e.status] || [e.status, ''] : ['', ''];
      const cost = e && e.costUsd > 0 ? ` · US$ ${e.costUsd.toFixed(3)}` : e?.cached ? ' · cache' : '';
      return `<div class="src-row"><input type="checkbox" value="${s.id}" ${pre.has(s.id) ? 'checked' : ''} /><span class="name">${esc(s.label)}${s.paid ? '' : ' <span class="pill ok">grátis</span>'}${e?.error ? `<span class="err">${esc(e.error)}</span>` : ''}</span>${e ? `<span class="pill ${cls}">${lbl}${cost}</span>` : ''}</div>`;
    })
    .join('');
}

async function vsCollect(urls, options, log) {
  abortCtl = new AbortController();
  setPromptBusy(true);
  $('#vs-flow').classList.add('hidden');
  try {
    const sources = await scrapeAll(urls, log);
    if (!sources.length && !options.extra) throw new Error('Nenhuma fonte pôde ser lida.');
    cur.images = [];
    if ($('#opt-vision').checked && sources.length) {
      log('Baixando imagens para análise visual…');
      cur.images = (await collectImages(sources, abortCtl.signal)).map((i) => ({ label: i.label, url: `data:${i.media_type};base64,${i.data}` }));
    }
    log('Salvando no ViceStudio…');
    cur.site = await vs('/sites', { body: { sources, options } });
    log('Identificando o negócio (IA)…');
    try {
      cur.site.identity = await vs(`/sites/${cur.site.id}/identity`, { body: {} });
    } catch (e) {
      log('Não consegui sugerir a identidade: ' + e.message, 'warn');
    }
    const c = await getConn();
    $('#vs-open').href = siteLink(c, cur.site.id);
    renderIdentity(cur.site.identity);
    renderSources();
    $('#vs-flow').classList.remove('hidden');
    log('Confira a identidade, escolha as fontes e clique em "Buscar selecionadas" (ou pule direto para o prompt).', 'ok');
    $('#vs-flow').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    log(e.name === 'AbortError' ? 'Cancelado.' : '✗ ' + e.message, e.name === 'AbortError' ? 'warn' : 'err');
  } finally {
    abortCtl = null;
    setPromptBusy(false);
  }
}

async function saveIdentity() {
  cur.site = await vs(`/sites/${cur.site.id}`, { method: 'PUT', body: { identity: readIdentity(), name: readIdentity().nome || undefined } });
}
$('#btn-vs-save-id').addEventListener('click', async (e) => {
  try {
    await saveIdentity();
    e.target.textContent = 'Salvo ✓';
    setTimeout(() => (e.target.textContent = 'Salvar identidade'), 1500);
  } catch (err) {
    makeLogger('#log-prompt')('✗ ' + err.message, 'err');
  }
});

$('#btn-vs-enrich').addEventListener('click', async () => {
  const log = makeLogger('#log-prompt');
  const chosen = $$('#vs-sources input:checked').map((i) => i.value);
  if (!chosen.length) return log('Escolha pelo menos uma fonte.', 'err');
  try {
    await saveIdentity();
    cur.site.enrichment = await vs(`/sites/${cur.site.id}/enrich`, { body: { sources: chosen } });
    renderSources();
    log('Buscando na Apify… (de 30 s a alguns minutos por fonte)');
    pollEnrich(log);
  } catch (e) {
    log('✗ ' + e.message, 'err');
  }
});

function pollEnrich(log) {
  clearTimeout(cur.pollTimer);
  const running = Object.values(cur.site.enrichment || {}).some((e) => e.status === 'running');
  if (!running) {
    const done = Object.values(cur.site.enrichment || {}).filter((e) => e.status === 'done').length;
    if (done) log(`Enriquecimento concluído: ${done} fonte(s) prontas.`, 'ok');
    return;
  }
  cur.pollTimer = setTimeout(async () => {
    try {
      cur.site.enrichment = await vs(`/sites/${cur.site.id}/enrich`);
      renderSources();
    } catch (e) {
      log('✗ ' + e.message, 'err');
    }
    pollEnrich(log);
  }, 4000);
}

$('#btn-vs-skip').addEventListener('click', () => $('#btn-vs-generate').scrollIntoView({ behavior: 'smooth' }));

$('#btn-vs-generate').addEventListener('click', async () => {
  const log = makeLogger('#log-prompt');
  setPromptBusy(true);
  try {
    await saveIdentity();
    const body = { options: collectOptions(), images: cur.images };
    const sel = $('#opt-template').value;
    if (sel.startsWith('v:')) body.templateId = sel.slice(2);
    else if (sel) {
      const t = await selectedTemplate();
      if (t) body.template = { id: t.id, name: t.name, meta: t.meta };
    }
    log('Gerando o prompt no ViceStudio (pode levar 1 min)…');
    showResult(await vs(`/sites/${cur.site.id}/prompt`, { body }), log);
  } catch (e) {
    log('✗ ' + e.message, 'err');
  } finally {
    setPromptBusy(false);
  }
});

// ───────────────────────── CAPTURAR LEAD (um clique) ─────────────────────────
// Lê o perfil/site da ABA ABERTA, sobe as fotos e cria o projeto no ViceStudio. A decisão de
// layout, itens e modelo acontece lá (painel Montar).
const isIGProfile = (u) => /^https?:\/\/(www\.)?instagram\.com\/[^/?#]+\/?(\?.*)?$/i.test(u || '') && !/instagram\.com\/(p|reel|reels|explore|stories|accounts|direct)\b/i.test(u || '');

async function refreshLead() {
  const tab = await activeTab();
  const ok = tab && /^https?:/.test(tab.url || '');
  $('#lead-title').textContent = ok ? tab.title || tab.url : 'Nenhuma página aberta';
  $('#lead-url').textContent = ok ? tab.url : 'Abra o perfil do lead (Instagram ou site) e volte aqui.';
  $('#btn-lead').disabled = !ok;
}
chrome.tabs.onActivated.addListener(() => refreshLead());
chrome.tabs.onUpdated.addListener((_id, info) => info.status === 'complete' && refreshLead());

function stepper() {
  const box = $('#lead-steps');
  box.innerHTML = '';
  const els = {};
  const api = {
    add(id, text) {
      const d = document.createElement('div');
      d.className = 'step';
      d.textContent = text;
      box.appendChild(d);
      els[id] = d;
    },
    set(id, state, text) {
      const d = els[id];
      d.className = 'step ' + state;
      if (text) d.textContent = text;
    },
  };
  return api;
}

async function fetchPhoto(src) {
  try {
    const r = await fetch(src, { credentials: 'omit' });
    if (!r.ok) return null;
    const b = await r.blob();
    if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(b.type) || b.size < 4000 || b.size > 8 * 1024 * 1024) return null;
    return b;
  } catch (e) {
    return null;
  }
}

$('#btn-lead').addEventListener('click', async () => {
  const btn = $('#btn-lead');
  const st = stepper();
  $('#lead-open').classList.add('hidden');
  const tab = await activeTab();
  if (!tab || !/^https?:/.test(tab.url || '')) return;
  const igUrl = /instagram\.com/i.test(tab.url);
  if (igUrl && !isIGProfile(tab.url)) {
    st.add('x', 'Abra o perfil do Instagram (não um post nem a página inicial) e tente de novo.');
    st.set('x', 'fail');
    return;
  }
  btn.disabled = true;
  st.add('read', igUrl ? 'Lendo o perfil (bio, links, posts e legendas)' : 'Lendo a página');
  st.add('send', 'Criando o projeto no ViceStudio');
  st.add('photos', 'Enviando fotos');
  st.add('id', 'Identificando o negócio');
  try {
    st.set('read', 'doing');
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: igUrl ? extractInstagramProfile : extractGenericPage,
      args: igUrl ? [{ maxPosts: 20, captions: $('#opt-captions').checked ? 20 : 0 }] : [],
    });
    const data = res && res.result;
    if (!data) throw new Error('Não consegui ler a página.');
    if (data.loginRequired) throw new Error('O Instagram pediu login. Entre na sua conta neste Chrome.');
    const source = { kind: igUrl ? 'instagram' : 'site', ...data };
    const n = igUrl ? source.posts.length : source.images.length;
    st.set('read', 'done', `Página lida${n ? ` (${n} ${igUrl ? 'posts' : 'imagens'})` : ''}${source.isPrivate ? ', perfil privado' : ''}`);

    st.set('send', 'doing');
    const site = await vs('/sites', { body: { sources: [source], options: collectOptions() } });
    st.set('send', 'done', 'Projeto criado');

    st.set('photos', 'doing');
    const wanted = igUrl
      ? [source.ogImage && { src: source.ogImage, label: `Foto de perfil de @${source.handle}` }, ...source.posts.filter((p) => p.src).map((p, i) => ({ src: p.src, label: p.alt ? p.alt.slice(0, 140) : `Post ${i + 1}` }))]
      : [source.ogImage && { src: source.ogImage, label: 'Imagem de capa' }, ...source.images.map((im, i) => ({ src: im.src, label: im.alt || `Imagem ${i + 1}` }))];
    const photos = [];
    let idx = 0;
    const list = wanted.filter(Boolean).slice(0, 16);
    const worker = async () => {
      while (idx < list.length) {
        const w = list[idx++];
        const blob = await fetchPhoto(w.src);
        if (!blob) continue;
        try {
          const up = await uploadPhoto(site.id, blob, w.label);
          photos.push({ key: up.key, label: w.label, from: igUrl ? 'instagram' : 'site' });
          st.set('photos', 'doing', `Enviando fotos (${photos.length})`);
        } catch (e) { /* segue sem essa foto */ }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (photos.length) await vs(`/sites/${site.id}`, { method: 'PUT', body: { photos } });
    st.set('photos', 'done', photos.length ? `${photos.length} fotos enviadas` : 'Nenhuma foto pôde ser baixada');

    st.set('id', 'doing');
    try {
      await vs(`/sites/${site.id}/identity`, { body: {} });
      st.set('id', 'done', 'Negócio identificado');
    } catch (e) {
      st.set('id', 'fail', 'Identificação automática falhou: preencha no ViceStudio');
    }

    const c = await getConn();
    const link = $('#lead-open');
    link.href = siteLink(c, site.id);
    link.classList.remove('hidden');
    chrome.tabs.create({ url: link.href, active: false }).catch(() => {});
  } catch (e) {
    const ids = ['read', 'send', 'photos', 'id'];
    const i = [...$('#lead-steps').children].findIndex((k) => k.classList.contains('doing'));
    st.set(ids[Math.max(i, 0)], 'fail', '✗ ' + e.message);
  } finally {
    btn.disabled = false;
  }
});

// ───────────────────────── MODELOS ─────────────────────────
let builtins = null; // templates/index.json

async function loadBuiltins() {
  if (builtins) return builtins;
  try {
    const r = await fetch('../templates/index.json');
    builtins = r.ok ? await r.json() : [];
  } catch (e) {
    builtins = [];
  }
  return builtins;
}

async function loadVsTemplates() {
  if (!vsInfo) return [];
  try {
    return await vs('/site-templates');
  } catch (e) {
    return [];
  }
}

async function fillTemplateSelect() {
  const [b, v] = await Promise.all([loadBuiltins(), loadVsTemplates()]);
  const sel = $('#opt-template');
  const keep = sel.value || savedTemplate;
  sel.innerHTML =
    '<option value="">Nenhum: a IA decide a estrutura</option>' +
    (b.length ? `<optgroup label="Modelos da extensão">${b.map((t) => `<option value="b:${esc(t.id)}">${esc(t.name)}${t.niche ? ' · ' + esc(t.niche) : ''}</option>`).join('')}</optgroup>` : '') +
    (v.length ? `<optgroup label="Do ViceStudio">${v.map((t) => `<option value="v:${esc(t.id)}">${esc(t.name)}</option>`).join('')}</optgroup>` : '');
  if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
}

/** Modelo escolhido no select, com meta. Embutido: lê templates/<id>/meta.json. */
async function selectedTemplate() {
  const v = $('#opt-template').value;
  if (!v) return null;
  if (v.startsWith('b:')) {
    const id = v.slice(2);
    const info = (await loadBuiltins()).find((t) => t.id === id) || { id, name: id };
    let meta = {};
    try {
      meta = await (await fetchOk(`../templates/${id}/meta.json`)).json();
    } catch (e) {}
    return { id, name: info.name, meta };
  }
  if (v.startsWith('v:')) {
    try {
      const t = await vs(`/site-templates/${v.slice(2)}`);
      return { id: t.id, name: t.name, meta: t.meta };
    } catch (e) {
      return null;
    }
  }
  return null;
}

function useTemplate(value) {
  $('#opt-template').value = value;
  saveForm();
  renderModels();
  showTab('prompt');
}

// Download de um modelo embutido. Ordem: `zip` pronto no index.json → lista `files` → index.html + meta.json.
async function zipBuiltin(id) {
  const t = (await loadBuiltins()).find((x) => x.id === id) || {};
  const base = `../templates/${id}/`;
  if (t.zip) {
    const r = await fetch(base + t.zip);
    if (r.ok) return download(await r.blob(), `modelo-${id}.zip`);
  }
  const zip = new ZipWriter();
  const files = Array.isArray(t.files) && t.files.length ? t.files : ['index.html', 'meta.json'];
  for (const f of files) {
    const r = await fetch(base + f);
    if (r.ok) zip.add(`${id}/${f}`, new Uint8Array(await r.arrayBuffer()));
  }
  if (!zip.files.length) throw new Error('Esse modelo não tem arquivos para baixar.');
  download(await zip.toBlob(), `modelo-${id}.zip`);
}

async function fetchOk(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(String(r.status));
  return r;
}

// prévias: cada iframe aponta para a página sandbox, que pede o HTML por postMessage
const previewHtml = new Map();
window.addEventListener('message', (e) => {
  const id = e.data && e.data.previewReady;
  if (!id || !previewHtml.has(id)) return;
  e.source.postMessage({ html: previewHtml.get(id) }, '*');
});

async function renderModels() {
  const box = $('#models-list');
  const [b, v] = await Promise.all([loadBuiltins(), loadVsTemplates()]);
  const chosen = $('#opt-template').value;
  if (!b.length && !v.length) {
    box.innerHTML = '<div class="card muted">Nenhum modelo ainda. Os modelos ficam na pasta <code>templates/</code> da extensão.</div>';
    return;
  }
  const card = (val, t, thumb, extra = '') =>
    `<div class="model-card ${chosen === val ? 'on' : ''}"><div class="model-thumb">${thumb}</div><div class="model-body"><div class="strong">${esc(t.name)}</div><div class="muted">${esc(t.description || t.niche || (t.origin === 'clone' ? 'Clone de ' + t.sourceUrl : ''))}</div><div class="actions"><button class="small" data-use="${esc(val)}">${chosen === val ? 'Em uso ✓' : 'Usar no prompt'}</button>${extra}</div></div></div>`;
  // prévia: imagem `preview` do index.json; senão o index.html rodando na página sandbox; senão um aviso
  const thumbOf = (t) =>
    t.preview
      ? `<img src="../templates/${esc(t.id)}/${esc(t.preview)}" alt="Prévia ${esc(t.name)}" style="width:100%;height:100%;object-fit:cover;object-position:top" />`
      : `<iframe data-preview="${esc(t.id)}" title="Prévia ${esc(t.name)}"></iframe>`;
  box.innerHTML =
    b.map((t) => card(`b:${t.id}`, t, thumbOf(t), (t.zip ? `<button class="small" data-zip="${esc(t.id)}">Baixar</button>` : ''))).join('') +
    v.map((t) => card(`v:${t.id}`, t, `<div class="ph">${t.origin === 'clone' ? 'Clone salvo' : 'Modelo do ViceStudio'}</div>`, t.key ? `<button class="small" data-key="${esc(t.key)}" data-name="${esc(t.name)}">Baixar</button>` : '')).join('');

  for (const fr of box.querySelectorAll('iframe[data-preview]')) {
    const id = fr.dataset.preview;
    if (!previewHtml.has(id)) {
      try {
        previewHtml.set(id, await (await fetchOk(`../templates/${id}/index.html`)).text());
      } catch (e) {
        fr.outerHTML = '<div class="ph">Estilo e estrutura (sem prévia visual)</div>';
        continue;
      }
    }
    fr.src = `preview.html#${encodeURIComponent(id)}`;
  }
}

// Envia os modelos embutidos (pacote + prévia + meta) para o ViceStudio; pula o que já está lá com o mesmo tamanho.
$('#btn-sync-models').addEventListener('click', async (e) => {
  const out = $('#sync-status');
  e.target.disabled = true;
  try {
    const list = await loadBuiltins();
    const remote = await vs('/site-templates');
    let sent = 0;
    for (const t of list) {
      const id = 'bi-' + t.id;
      out.textContent = `Sincronizando ${t.name}…`;
      const base = `../templates/${t.id}/`;
      const zip = t.zip ? await (await fetchOk(base + t.zip)).blob() : null;
      const have = remote.find((r) => r.id === id);
      if (have && have.previewKey && (!zip || have.size === zip.size)) continue;
      const meta = await (await fetchOk(base + 'meta.json').catch(() => ({ json: async () => ({}) }))).json();
      const key = zip ? await uploadBlob(zip, { prefix: 'sites/templates' }) : '';
      let previewKey = '';
      try {
        previewKey = await uploadBlob(await (await fetchOk(base + 'index.html')).blob(), { prefix: 'sites/templates', ext: 'html', contentType: 'text/html' });
      } catch (err) { /* sem prévia estática */ }
      await vs('/site-templates', { body: { id, name: t.name, niche: t.niche, description: t.description, tags: t.tags, meta, key, previewKey, size: zip ? zip.size : 0, origin: 'manual' } });
      sent++;
    }
    out.textContent = sent ? `✓ ${sent} modelo(s) enviados. Já aparecem no painel do ViceStudio.` : '✓ Tudo já estava sincronizado.';
    fillTemplateSelect();
  } catch (err) {
    out.textContent = '✗ ' + err.message;
  } finally {
    e.target.disabled = false;
  }
});

$('#models-list').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.use) useTemplate(b.dataset.use);
  if (b.dataset.zip) zipBuiltin(b.dataset.zip).catch((err) => (b.textContent = '✗ ' + err.message.slice(0, 40)));
  if (b.dataset.key) {
    try {
      download(await downloadKey(b.dataset.key), `modelo-${b.dataset.name.replace(/\W+/g, '-').toLowerCase()}.zip`);
    } catch (err) {
      b.textContent = '✗ ' + err.message.slice(0, 40);
    }
  }
});

// ───────────────────────── CLONE ─────────────────────────
let lastClone = null;

async function refreshTarget() {
  const tab = await activeTab();
  const ok = tab && /^https?:/.test(tab.url || '');
  $('#target-title').textContent = ok ? tab.title || tab.url : 'Nenhuma página web ativa';
  $('#target-url').textContent = ok ? tab.url : 'Abra um site http(s) e volte aqui';
  $('#btn-clone').disabled = !ok;
}
$('#btn-refresh-tab').addEventListener('click', refreshTarget);
chrome.tabs.onActivated.addListener(() => $('#tab-clone').classList.contains('active') && refreshTarget());
chrome.tabs.onUpdated.addListener((_id, info) => info.status === 'complete' && $('#tab-clone').classList.contains('active') && refreshTarget());

$('#btn-clone').addEventListener('click', async () => {
  const log = makeLogger('#log-clone');
  $('#log-clone').innerHTML = '';
  $('#clone-result').classList.add('hidden');
  const bar = $('#clone-bar');
  const fill = $('#clone-bar-fill');
  const tab = await activeTab();
  if (!tab || !/^https?:/.test(tab.url || '')) return log('Abra uma página http(s) primeiro.', 'err');

  $('#btn-clone').disabled = true;
  bar.classList.remove('hidden');
  fill.style.width = '4%';
  try {
    log(`Capturando ${tab.url}…`);
    let thumb = null;
    try {
      const shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 });
      thumb = await (await fetch(shot)).blob();
    } catch { /* sem miniatura (aba em segundo plano ou bloqueada) */ }
    let res;
    try {
      [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: collectPage,
        args: [{ scroll: $('#clone-scroll').checked }],
      });
    } catch (e) {
      throw new Error('Não consegui acessar esta aba (páginas internas do Chrome e a Chrome Web Store são bloqueadas). ' + e.message);
    }
    const snapshot = res && res.result;
    if (!snapshot) throw new Error('A captura voltou vazia.');
    log(`DOM capturado: ${snapshot.stats.elements} elementos, ${snapshot.libs.length} libs detectadas.`);
    fill.style.width = '15%';

    const out = await cloneSite(
      snapshot,
      {
        mode: $('#clone-mode').value,
        stripTrackers: $('#clone-trackers').checked,
        media: $('#clone-media').checked,
        crawl: $('#clone-crawl').checked,
        maxPages: Math.min(60, Math.max(2, +$('#clone-max').value || 10)),
        client: $('#clone-client').checked && lastClient ? lastClient : null,
      },
      {
        log,
        progress: (done, total) => (fill.style.width = 15 + Math.round((done / Math.max(total, 1)) * 75) + '%'),
      },
    );
    fill.style.width = '100%';
    download(out.blob, out.filename);
    lastClone = { ...out, url: snapshot.url, title: snapshot.title, design: snapshot.design, animations: snapshot.animations, stats: snapshot.stats, thumb, key: '' };
    const s = out.summary;
    $('#clone-summary').innerHTML =
      `<div class="strong">${esc(out.filename)}</div>` +
      `<div class="muted">${s.pages} página(s) · ${s.files} arquivos · ${formatBytes(s.zipSize)} · ${s.keyframes} @keyframes` +
      `${s.failed ? ` · <span style="color:var(--warn)">${s.failed} falharam</span>` : ''}${s.client ? ' · dados do cliente incluídos' : ''}</div>` +
      `<div class="muted">Bibliotecas: ${esc(s.libs.join(', ') || 'nenhuma conhecida')}</div>`;
    $('#clone-prompt').value = out.prompt;
    $('#clone-result').classList.remove('hidden');
    log('Download iniciado ✓', 'ok');
  } catch (e) {
    log('✗ ' + e.message, 'err');
  } finally {
    $('#btn-clone').disabled = false;
    setTimeout(() => bar.classList.add('hidden'), 1500);
  }
});
$('#btn-copy-clone').addEventListener('click', (e) => copyText($('#clone-prompt').value, e.target));

async function uploadLastClone(log, prefix) {
  if (lastClone.key && lastClone.keyPrefix === prefix) return lastClone.key;
  log(`Enviando ${formatBytes(lastClone.blob.size)} para o ViceStudio…`);
  lastClone.key = await uploadBlob(lastClone.blob, { prefix, onProgress: (p) => ($('#clone-bar-fill').style.width = Math.round(p * 100) + '%') });
  lastClone.keyPrefix = prefix;
  return lastClone.key;
}

$('#btn-clone-save').addEventListener('click', async (e) => {
  const log = makeLogger('#log-clone');
  if (!lastClone) return;
  e.target.disabled = true;
  try {
    const key = await uploadLastClone(log, 'sites/clones');
    let previewKey = '';
    if (lastClone.thumb) {
      try {
        previewKey = await uploadBlob(lastClone.thumb, { prefix: 'sites/clones', ext: 'jpg', contentType: 'image/jpeg' });
      } catch { /* sem miniatura: a lista mostra só o nome */ }
    }
    const body = { key, previewKey, title: lastClone.title, sourceUrl: lastClone.url, size: lastClone.blob.size, summary: lastClone.summary, prompt: lastClone.prompt };
    if (cur.site) await vs(`/sites/${cur.site.id}/clones`, { body });
    else await vs('/clones', { body });
    log(`Salvo no ViceStudio ✓${cur.site ? ` (projeto ${cur.site.name})` : ' (aba Clones do ViceStudio)'}`, 'ok');
  } catch (err) {
    log('✗ ' + err.message, 'err');
  } finally {
    e.target.disabled = false;
  }
});

$('#btn-clone-template').addEventListener('click', async (e) => {
  const log = makeLogger('#log-clone');
  if (!lastClone) return;
  const name = (lastClone.title || new URL(lastClone.url).hostname).slice(0, 80);
  e.target.disabled = true;
  try {
    const key = await uploadLastClone(log, 'sites/templates');
    const a = lastClone.animations || {};
    await vs('/site-templates', {
      body: {
        name,
        origin: 'clone',
        sourceUrl: lastClone.url,
        key,
        size: lastClone.blob.size,
        description: `Clone de ${lastClone.url}`,
        tags: lastClone.summary.libs,
        meta: {
          origem: lastClone.url,
          bibliotecas: lastClone.summary.libs,
          design: lastClone.design,
          animacoes: {
            css: (a.cssAnimations || []).slice(0, 15).map((x) => `${x.name} ${x.duration} ${x.timing} (${x.sample})`),
            transicoes: (a.transitionPatterns || []).slice(0, 8).map(([k]) => k),
            scroll: (a.scrollDriven || []).slice(0, 8),
            atributos: (a.dataAttrs || []).slice(0, 10).map(([k]) => k),
          },
          recursos: lastClone.stats,
          instrucao: 'Use a estrutura, o ritmo e as animações deste site como referência, sem copiar textos, imagens ou marca.',
        },
      },
    });
    log('Modelo salvo no ViceStudio ✓ (aparece na aba Modelos)', 'ok');
    fillTemplateSelect();
  } catch (err) {
    log('✗ ' + err.message, 'err');
  } finally {
    e.target.disabled = false;
  }
});

// ───────────────────────── init ─────────────────────────
loadSettings().then(refreshVs);
refreshTarget();
