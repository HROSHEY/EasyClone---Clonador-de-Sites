# EasyClone

Extensão do Chrome com duas ferramentas num painel lateral:

1. **Prompt**: cole o Instagram (`@perfil` ou link) e/ou o site de um negócio. A extensão lê bio, links e posts, a IA analisa o que o negócio vende e entrega um **prompt pronto** para a sua IA de código construir o site.
2. **Baixar site**: baixa a aba atual como pasta local (HTML, CSS, JS, fontes, imagens) com relatório de animações e um prompt para recriar o layout.

## Instalar
1. Abra `chrome://extensions` e ative o **Modo do desenvolvedor**
2. **Carregar sem compactação** → selecione esta pasta
3. Fixe o ícone na barra e clique para abrir o painel

## Adaptar um modelo ao cliente
1. Aba **Prompt**: gere o prompt do cliente (Instagram ou site). A extensão guarda os dados e as fotos dele enquanto o painel estiver aberto.
2. Abra o site que serve de modelo e use a aba **Baixar site**. Com "Dados do cliente" marcado, o zip sai com `_easyclone/CLIENTE.md`, as fotos em `cliente/` e um `PROMPT-IA.md` só com a tarefa de adaptar.
3. Abra a pasta na sua IA de código e cole o `PROMPT-IA.md`.

## Configurar a IA (aba Config)
- **Google (Gemini)**: chave grátis em aistudio.google.com
- **Anthropic**, **OpenRouter** ou **OpenAI**: com a sua chave
- **Sem chave**: use o botão **Sem API** e cole o resultado na sua IA de código

As chaves ficam só neste navegador (`chrome.storage.local`).

## Limitações
O Instagram muda o HTML com frequência (seletores em `extractInstagramProfile`, `lib/extractors.js`). O downloader não entra em iframes nem Shadow DOM e não reproduz WebGL/canvas.
