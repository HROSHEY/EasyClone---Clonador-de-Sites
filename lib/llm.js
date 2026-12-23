// Geração do prompt final: chamada à API da Anthropic + montagem dos dados coletados.

// Provedores suportados. OpenRouter e OpenAI usam o formato OpenAI (chat/completions).
// Os nomes de modelo são sugestões editáveis: confira os IDs atuais em openrouter.ai/models e platform.openai.com.
export const PROVIDERS = {
  anthropic: {
    label: 'Anthropic (Claude direto)',
    keyHint: 'sk-ant-…',
    models: ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-fable-5-2'],
    notes: {
      'claude-sonnet-5-5': 'Melhor custo-benefício (recomendado)',
      'claude-haiku-5-5': 'Mais barato e rápido',
      'claude-opus-5-5': 'Mais potente: prompts mais elaborados',
      'claude-fable-5-2': 'Topo de linha (mais caro)',
    },
  },
  gemini: {
    label: 'Google (Gemini, chave grátis do AI Studio)',
    keyHint: 'AIza…',
    models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'],
    notes: {
      'gemini-2.5-flash': 'Grátis no AI Studio, ótimo custo-benefício (recomendado)',
      'gemini-2.5-flash-lite': 'Mais barato e rápido',
      'gemini-2.5-pro': 'Mais potente (limite grátis menor)',
    },
  },
  openrouter: {
    label: 'OpenRouter (Claude, GPT, Gemini e outros)',
    keyHint: 'sk-or-…',
    models: [
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-haiku-5.5',
      'anthropic/claude-opus-5.5',
      'openai/gpt-5-mini',
      'openai/gpt-5',
      'google/gemini-2.5-flash',
      'google/gemini-2.5-pro',
    ],
    notes: {
      'anthropic/claude-sonnet-5.5': 'Melhor custo-benefício (recomendado)',
      'anthropic/claude-haiku-5.5': 'Barato e rápido',
      'anthropic/claude-opus-5.5': 'Mais potente',
      'openai/gpt-5-mini': 'Barato',
      'openai/gpt-5': 'Potente',
      'google/gemini-2.5-flash': 'Barato e rápido',
      'google/gemini-2.5-pro': 'Potente',
    },
  },
  openai: {
    label: 'OpenAI',
    keyHint: 'sk-…',
    models: ['gpt-5-mini', 'gpt-5-nano', 'gpt-5', 'gpt-4.1-mini', 'gpt-4.1'],
    notes: {
      'gpt-5-mini': 'Melhor custo-benefício (recomendado)',
      'gpt-5-nano': 'Mais barato',
      'gpt-5': 'Mais potente',
      'gpt-4.1-mini': 'Barato, sem raciocínio',
      'gpt-4.1': 'Estável, sem raciocínio',
    },
  },
};
export const DEFAULT_PROVIDER = 'anthropic';
export const MODELS = PROVIDERS.anthropic.models;
export const DEFAULT_MODEL = MODELS[0];

const GUIDELINES = `
O prompt final deve ser escrito em português do Brasil, em Markdown, e conter estas seções (adapte a ordem se fizer sentido):

1. **Objetivo e contexto** — o que será construído, para quem, e qual ação o visitante deve tomar.
2. **Sobre o negócio** — o que vende (produtos/serviços concretos), diferenciais, localização/atendimento, prova social, faixa de preço SOMENTE se estiver nos dados.
3. **Público-alvo e tom de voz** — inferidos dos dados (legendas, bio, estilo das imagens). Dê 3-5 adjetivos de tom e exemplos de frase.
4. **Direção visual** — paleta (com hex quando der para inferir das imagens ou da marca), tipografia sugerida (nomes reais de Google Fonts), estilo de imagem, sensação geral. Cite referências de estilo, nunca marcas registradas de terceiros para copiar.
5. **Arquitetura da página** — lista de seções na ordem, e para cada uma: objetivo, conteúdo, e COPY REAL em português (headline, subtítulo, bullets, CTA). Nada de "Lorem ipsum".
6. **Animações e microinterações** — específicas e implementáveis (ex.: "hero com texto revelado por linha, 0.8s, ease-out", "cards com leve elevação no hover", "contadores animados ao entrar na viewport"). Respeite prefers-reduced-motion.
7. **Requisitos técnicos** — stack pedida, mobile-first, responsivo, SEO (title, meta, Open Graph, JSON-LD LocalBusiness/Product quando aplicável), acessibilidade (contraste, alt, foco visível), performance (imagens otimizadas, lazy-load, fontes com display=swap).
8. **Estrutura de arquivos esperada** e **critérios de aceite** (checklist verificável).
9. **Forma de trabalho** — peça à sua IA de código para: ler este prompt inteiro, propor a estrutura em poucas linhas, implementar, abrir no navegador/rodar, conferir em 375px e 1440px, corrigir problemas e só então finalizar.

Regras importantes:
- NUNCA invente fatos (preços, endereços, telefones, depoimentos, números). Quando faltar um dado, use um placeholder claro como \`[PREENCHER: telefone/WhatsApp]\` e liste todos os placeholders no final.
- Baseie-se nos dados reais: nome, bio, legendas, descrições das imagens e links. Cite pequenos trechos reais das legendas como inspiração de copy e de tom.
- Se os dados forem escassos (perfil privado, poucos posts), diga isso na análise e peça ao usuário o que falta, mas ainda assim entregue o melhor prompt possível.
- O prompt deve ser autocontido: a sua IA de código não verá os dados brutos, só o seu prompt.
- Seja específico e opinativo. Prompts genéricos produzem sites genéricos.
`.trim();

const SYSTEM_PROMPT = `Você é um estrategista de marca e engenheiro de prompts sênior. Sua tarefa é transformar dados brutos coletados de um perfil de Instagram e/ou site em um PROMPT PRONTO PARA COLAR NO CLAUDE CODE, que fará o agente construir um site ou landing page excelente para esse negócio.

${GUIDELINES}

Formato OBRIGATÓRIO da resposta (use exatamente estas tags e nada fora delas):
<analise>
Resumo curto (8-15 linhas) do que o negócio vende, para quem, tom de voz, pontos fortes, lacunas nos dados e suposições que você fez.
</analise>
<prompt>
O prompt completo para a sua IA de código.
</prompt>`;

export function optionsToText(o) {
  const lines = [];
  lines.push(`- Tipo de entrega: ${o.type}`);
  lines.push(`- Stack: ${o.stack}`);
  if (o.cta) lines.push(`- Ação principal (CTA): ${o.cta}`);
  if (o.style) lines.push(`- Direção visual / referências pedidas pelo usuário: ${o.style}`);
  if (o.lang) lines.push(`- Idioma do site: ${o.lang}`);
  if (o.extra) lines.push(`- Contexto adicional do usuário:\n${o.extra}`);
  if (o.template) {
    lines.push(
      `- MODELO DE SITE escolhido: ${o.template.name}. Siga a estrutura de seções e a direção visual dele, adaptando ao negócio:\n` +
        JSON.stringify(o.template.meta || {}, null, 1).slice(0, 6000),
    );
  }
  return lines.join('\n');
}

function formatInstagram(s) {
  const L = [];
  L.push(`### Instagram: @${s.handle} (${s.url})`);
  if (s.loginRequired) L.push('⚠ O Instagram pediu login — dados provavelmente incompletos.');
  if (s.isPrivate) L.push('⚠ Perfil privado — só a bio/contadores estão visíveis.');
  if (s.ogTitle) L.push(`Título: ${s.ogTitle}`);
  if (s.ogDescription) L.push(`Descrição (meta): ${s.ogDescription}`);
  if (s.headerText) L.push(`Cabeçalho do perfil (texto visível):\n${s.headerText}`);
  if (s.links && s.links.length) L.push('Links da bio:\n' + s.links.map((l) => `- ${l.text} → ${l.href}`).join('\n'));
  if (s.posts && s.posts.length) {
    L.push(`Posts recentes (${s.posts.length}):`);
    s.posts.forEach((p, i) => {
      const parts = [`${i + 1}. [${p.type}] ${p.href}`];
      if (p.alt) parts.push(`   descrição da imagem: ${p.alt.slice(0, 300)}`);
      if (p.caption) parts.push(`   legenda/meta: ${p.caption}`);
      L.push(parts.join('\n'));
    });
  }
  return L.join('\n');
}

function formatSite(s) {
  const L = [];
  L.push(`### Site: ${s.title || s.url} (${s.url})`);
  if (s.description) L.push(`Descrição: ${s.description}`);
  if (s.themeColor) L.push(`theme-color: ${s.themeColor}`);
  if (s.headings && s.headings.length) L.push('Títulos:\n' + s.headings.map((h) => '- ' + h).join('\n'));
  if (s.ctas && s.ctas.length) L.push('Botões/CTAs: ' + s.ctas.join(' | '));
  if (s.social && s.social.length) L.push('Redes/contatos:\n' + s.social.map((x) => '- ' + x).join('\n'));
  if (s.text) L.push('Texto da página:\n' + s.text);
  return L.join('\n');
}

export function formatSources(sources) {
  return sources.map((s) => (s.kind === 'instagram' ? formatInstagram(s) : formatSite(s))).join('\n\n---\n\n');
}

export async function callClaude({ apiKey, model, system, content, maxTokens = 8000, signal }) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content }],
    }),
    signal,
  });
  if (!res.ok) {
    let detail = await res.text();
    try {
      detail = JSON.parse(detail).error.message;
    } catch (e) {}
    throw new Error(`API ${res.status}: ${String(detail).slice(0, 400)}`);
  }
  const data = await res.json();
  return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

// Converte blocos no formato Anthropic para o formato OpenAI (texto + image_url em data URL).
function toOpenAIContent(content) {
  return content.map((b) =>
    b.type === 'image'
      ? { type: 'image_url', image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } }
      : { type: 'text', text: b.text },
  );
}

export async function callOpenAICompatible({ provider, apiKey, model, system, content, maxTokens = 8000, signal }) {
  const url =
    provider === 'openrouter'
      ? 'https://openrouter.ai/api/v1/chat/completions'
      : provider === 'gemini'
        ? 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
        : 'https://api.openai.com/v1/chat/completions';
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` };
  if (provider === 'openrouter') headers['X-Title'] = 'EasyClone';
  const body = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: toOpenAIContent(content) },
    ],
  };
  // modelos novos da OpenAI recusam max_tokens e pedem max_completion_tokens
  if (provider === 'openai') body.max_completion_tokens = maxTokens;
  else body.max_tokens = maxTokens;

  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!res.ok) {
    let detail = await res.text();
    try {
      detail = JSON.parse(detail).error.message;
    } catch (e) {}
    throw new Error(`${PROVIDERS[provider].label} ${res.status}: ${String(detail).slice(0, 400)}`);
  }
  const data = await res.json();
  const msg = data.choices && data.choices[0] && data.choices[0].message;
  const c = msg && msg.content;
  return Array.isArray(c) ? c.map((p) => p.text || '').join('') : c || '';
}

export function callLLM(args) {
  return !args.provider || args.provider === 'anthropic' ? callClaude(args) : callOpenAICompatible(args);
}

// images: [{ label, media_type, data }]
export async function generatePrompt({ provider = DEFAULT_PROVIDER, apiKey, model, sources, options, images = [], signal }) {
  const intro =
    'Abaixo estão os dados coletados e as preferências do usuário. Gere a análise e o prompt para a sua IA de código.\n\n' +
    '## Preferências do usuário\n' +
    optionsToText(options) +
    '\n\n## Dados coletados\n' +
    formatSources(sources);

  const content = [{ type: 'text', text: intro }];
  if (images.length) {
    content.push({
      type: 'text',
      text: `\nA seguir ${images.length} imagens do perfil/site (foto de perfil e posts). Use-as para inferir paleta, estilo fotográfico, produtos e público.`,
    });
    images.forEach((img, i) => {
      content.push({ type: 'text', text: `Imagem ${i + 1}: ${img.label}` });
      content.push({ type: 'image', source: { type: 'base64', media_type: img.media_type, data: img.data } });
    });
  }

  const text = await callLLM({ provider, apiKey, model, system: SYSTEM_PROMPT, content, signal });
  const analise = (/<analise>([\s\S]*?)<\/analise>/.exec(text) || [])[1];
  const prompt = (/<prompt>([\s\S]*?)(?:<\/prompt>|$)/.exec(text) || [])[1];
  return { analise: (analise || '').trim(), prompt: (prompt || text).trim(), raw: text };
}

// Modo sem API: entrega um "meta-prompt" que a própria IA de código executa (analisa os dados e depois constrói).
export function buildDirectPrompt({ sources, options }) {
  return `# Tarefa: construir ${options.type} para o negócio abaixo

Você é um estrategista de marca e desenvolvedor front-end sênior. Primeiro ANALISE os dados coletados (o que o negócio vende, para quem, tom de voz, identidade visual). Depois escreva um plano curto e CONSTRUA o projeto completo nesta pasta.

${GUIDELINES.replace('O prompt final deve ser escrito', 'O plano e o site devem ser escritos')}

## Preferências
${optionsToText(options)}

## Dados coletados
${formatSources(sources)}
`;
}
