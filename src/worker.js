import { WorkerMailer } from "worker-mailer";

const SESSION_COOKIE = "sfc_session";
const SESSION_INATIVIDADE_MS = 4 * 60 * 60 * 1000; // desloga só depois de 4h sem usar o sistema
const SESSION_RENOVA_MS = 30 * 60 * 1000;          // renova no máximo a cada 30 min (economiza gravações no KV)
const SESSION_COOKIE_SEGUNDOS = 60 * 60 * 24 * 30;  // o cookie dura; quem decide se a sessão vale é o servidor
const CONFIRMACAO_TTL_SEGUNDOS = 60 * 60 * 24; // 24h para confirmar o e-mail

function emailValido(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function enviarEmailConfirmacao(env, origin, destinatario, nome, token) {
  const link = `${origin}/api/auth/confirmar?token=${token}`;
  await WorkerMailer.send(
    {
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      authType: "login",
      credentials: { username: env.GMAIL_USER, password: env.GMAIL_APP_PASSWORD },
    },
    {
      from: env.GMAIL_USER,
      to: destinatario,
      subject: "Confirme seu acesso — FZCONT",
      text:
        `Olá, ${nome}!\n\n` +
        `Para liberar seu acesso ao sistema, confirme seu e-mail clicando no link abaixo:\n\n${link}\n\n` +
        `Se você não pediu esse cadastro, pode ignorar esta mensagem.`,
    }
  );
}

// ---------------------------------------------------------------------------
// Utilidades gerais
// ---------------------------------------------------------------------------

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function lerCookies(request) {
  const header = request.headers.get("Cookie") || "";
  const out = {};
  header.split(";").forEach((parte) => {
    const [k, ...v] = parte.trim().split("=");
    if (k) out[k] = decodeURIComponent(v.join("="));
  });
  return out;
}

function cookieDeSessao(token, maxAge) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function bufParaHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hashSenha(senha, saltHex) {
  const enc = new TextEncoder();
  const salt = saltHex
    ? new Uint8Array(saltHex.match(/.{2}/g).map((h) => parseInt(h, 16)))
    : crypto.getRandomValues(new Uint8Array(16));
  const chaveBase = await crypto.subtle.importKey("raw", enc.encode(senha), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    chaveBase,
    256
  );
  return { hash: bufParaHex(bits), salt: bufParaHex(salt) };
}

async function conferirSenha(senha, hashSalvo, saltSalvo) {
  const { hash } = await hashSenha(senha, saltSalvo);
  return hash === hashSalvo;
}

const REDEFINICAO_TTL_SEGUNDOS = 60 * 60;   // link de nova senha vale 1 hora
const REDEFINICAO_ESPERA_SEGUNDOS = 120;    // no máximo um e-mail de nova senha a cada 2 min por usuário
const SENHA_MINIMA = 8;

async function enviarEmailRedefinicao(env, origin, destinatario, nome, token) {
  const link = `${origin}/?redefinir=${token}`;
  await WorkerMailer.send(
    {
      host: "smtp.gmail.com", port: 465, secure: true, authType: "login",
      credentials: { username: env.GMAIL_USER, password: env.GMAIL_APP_PASSWORD },
    },
    {
      from: env.GMAIL_USER,
      to: destinatario,
      subject: "Criar uma nova senha — Prumo",
      text:
        `Olá, ${nome}!\n\n` +
        `Recebemos um pedido para criar uma nova senha no Prumo. Para continuar, abra o link abaixo (vale por 1 hora e só funciona uma vez):\n\n${link}\n\n` +
        `Se não foi você, ignore esta mensagem: sua senha atual continua valendo.`,
    }
  );
}

// Cria o link de nova senha e manda por e-mail. Respeita a espera entre envios.
async function pedirRedefinicao(env, origin, usuario) {
  if (!usuario || !usuario.email || usuario.bloqueado) return { enviado: false };
  const espera = `redefinir-espera:${usuario.username}`;
  if (await env.SFC_KV.get(espera)) return { enviado: false, aguarde: true };
  const token = bufParaHex(crypto.getRandomValues(new Uint8Array(24)));
  await env.SFC_KV.put(`redefinir:${token}`, JSON.stringify({ username: usuario.username, criadoEm: Date.now() }), { expirationTtl: REDEFINICAO_TTL_SEGUNDOS });
  await env.SFC_KV.put(espera, "1", { expirationTtl: REDEFINICAO_ESPERA_SEGUNDOS });
  await enviarEmailRedefinicao(env, origin, usuario.email, usuario.nome || usuario.username, token);
  return { enviado: true };
}

// Limite de senha errada no login: 8 falhas (por IP ou por usuário) travam 15 minutos.
// Fica no cache da Cloudflare (de graça e sem gastar as 1.000 gravações/dia do KV).
const LOGIN_MAX_FALHAS = 8, LOGIN_JANELA_S = 900;
const _chaveLogin = (k) => new Request(`https://prumo-limite.invalid/login/${encodeURIComponent(k)}`);
async function tentativasLogin(k) {
  try { const r = await caches.default.match(_chaveLogin(k)); return r ? Number(await r.text()) || 0 : 0; } catch { return 0; }
}
async function anotarTentativaLogin(k, ctx) {
  try {
    const n = (await tentativasLogin(k)) + 1;
    const p = caches.default.put(_chaveLogin(k), new Response(String(n), { headers: { "Cache-Control": `max-age=${LOGIN_JANELA_S}` } }));
    if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
  } catch {}
}
async function limparTentativasLogin(k) { try { await caches.default.delete(_chaveLogin(k)); } catch {} }

// Derruba as sessões abertas de um usuário (ao bloquear ou trocar a senha).
// As sessões guardam o usuário nos metadados da chave, então dá para achar só listando.
async function encerrarSessoesDe(env, username, exceto = null) {
  let cursor;
  do {
    const pagina = await env.SFC_KV.list({ prefix: "session:", cursor });
    for (const k of pagina.keys) {
      const token = k.name.slice(8);
      if (token === exceto) continue;
      let dono = k.metadata && k.metadata.username;
      if (!dono) { const s = await env.SFC_KV.get(k.name, "json"); dono = s && s.username; } // sessões antigas, sem metadados
      if (dono === username) await env.SFC_KV.delete(k.name);
    }
    cursor = pagina.list_complete ? null : pagina.cursor;
  } while (cursor);
}

// Sessão por inatividade: cada uso "renova" a sessão por mais 4h. Para não gravar no KV a cada
// clique, a renovação acontece no máximo a cada 30 min — e a validade é 4h + 30 min a partir dela,
// então o sistema desloga entre 4h e 4h30 depois do último uso (nunca antes de 4h).
async function gravarSessao(env, token, username) {
  await env.SFC_KV.put(`session:${token}`, JSON.stringify({ username, renovadaEm: Date.now() }), {
    expirationTtl: Math.ceil((SESSION_INATIVIDADE_MS + SESSION_RENOVA_MS) / 1000),
    metadata: { username },
  });
}

async function usuarioLogado(request, env) {
  const cookies = lerCookies(request);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const sessao = await env.SFC_KV.get(`session:${token}`, "json");
  if (!sessao || !sessao.username) return null;
  const agora = Date.now();
  const renovadaEm = Number(sessao.renovadaEm) || 0; // sessões antigas (antes desta versão) não têm esse campo
  if (renovadaEm && agora - renovadaEm > SESSION_INATIVIDADE_MS + SESSION_RENOVA_MS) return null;
  if (agora - renovadaEm >= SESSION_RENOVA_MS) {
    try { await gravarSessao(env, token, sessao.username); } catch { /* limite do KV: segue logado, tenta na próxima */ }
  }
  return sessao.username;
}

function gruposIniciais() {
  return [
    { nome: "LUCRO PRESUMIDO", empresas: [] },
    { nome: "FATOR R", empresas: [] },
    { nome: "ANEXO III", empresas: [] },
    { nome: "ANEXO IV", empresas: [] },
    { nome: "COMERCIO E SERVIÇO", empresas: [] },
    { nome: "COMERCIO E INDÚSTRIA", empresas: [] },
  ];
}

// ---------------------------------------------------------------------------
// Camada de dados: KV_EMPRESAS (cadastro/status) + KV_COMENTARIOS (comentários/tarefas) + R2 (anexos)
// ---------------------------------------------------------------------------

// Lê o estado completo (mesclando empresas/parcelamentos com seus comentários) a partir de um
// prefixo de chaves — "" para os dados atuais/vivos, ou "periodo:<nome>:" para um período salvo.
async function lerDadosCompletos(env, prefixo = "") {
  const dados = (await env.KV_EMPRESAS.get(`${prefixo}dados`, "json")) || { grupos: gruposIniciais() };
  const parcelamentosObj = (await env.KV_EMPRESAS.get(`${prefixo}parcelamentos`, "json")) || { parcelamentos: [] };
  const checklist = (await env.KV_COMENTARIOS.get(`${prefixo}checklist`, "json")) || [];
  const comentEmp = (await env.KV_COMENTARIOS.get(`${prefixo}comentariosEmpresas`, "json")) || {};
  const comentPar = (await env.KV_COMENTARIOS.get(`${prefixo}comentariosParcelamentos`, "json")) || {};

  const grupos = dados.grupos.map((g) => ({
    nome: g.nome,
    empresas: g.empresas.map((e) => ({ ...e, comentarios: comentEmp[e.id] || [] })),
  }));
  const parcelamentos = parcelamentosObj.parcelamentos.map((p) => ({ ...p, comentarios: comentPar[p.id] || [] }));
  return { grupos, checklist, parcelamentos, ...(dados.mesTrabalho ? { mesTrabalho: dados.mesTrabalho } : {}), rev: Number(dados.rev) || 0 };
}

// Grava o estado completo, separando: cadastro/status -> KV_EMPRESAS, comentários/tarefas -> KV_COMENTARIOS.
// Garante que toda empresa/parcelamento tenha um "id" estável (gera um se estiver faltando).
async function gravarDadosCompletos(env, estado, prefixo = "") {
  const comentariosEmpresas = {};
  const comentariosParcelamentos = {};

  const grupos = (estado.grupos || []).map((g) => ({
    nome: g.nome,
    empresas: (g.empresas || []).map((e) => {
      const id = e.id || crypto.randomUUID();
      comentariosEmpresas[id] = e.comentarios || [];
      const { comentarios, ...resto } = e;
      return { ...resto, id };
    }),
  }));

  const parcelamentos = (estado.parcelamentos || []).map((p) => {
    const id = p.id || crypto.randomUUID();
    comentariosParcelamentos[id] = p.comentarios || [];
    const { comentarios, ...resto } = p;
    return { ...resto, id };
  });

  // O plano gratuito do KV permite só 1.000 gravações por dia: cada chave só é regravada se
  // o conteúdo realmente mudou (ler é barato — 100.000 leituras/dia).
  // A versão ("rev") só sobe quando alguma chave muda de verdade; um "Salvar" sem mudança não grava nada.
  const mes = /^\d{4}-\d{2}$/.test(estado.mesTrabalho || "") ? { mesTrabalho: estado.mesTrabalho } : {};
  const novos = [
    [env.KV_EMPRESAS, `${prefixo}parcelamentos`, JSON.stringify({ parcelamentos })],
    [env.KV_COMENTARIOS, `${prefixo}checklist`, JSON.stringify(estado.checklist || [])],
    [env.KV_COMENTARIOS, `${prefixo}comentariosEmpresas`, JSON.stringify(comentariosEmpresas)],
    [env.KV_COMENTARIOS, `${prefixo}comentariosParcelamentos`, JSON.stringify(comentariosParcelamentos)],
  ];
  const [atuais, dadosAtual] = await Promise.all([Promise.all(novos.map(([kv, k]) => kv.get(k))), env.KV_EMPRESAS.get(`${prefixo}dados`, "json")]);
  const mudaram = novos.filter((n, i) => atuais[i] !== n[2]);
  const semRev = JSON.stringify({ grupos, ...mes });
  const dadosMudou = !dadosAtual || JSON.stringify({ grupos: dadosAtual.grupos, ...(dadosAtual.mesTrabalho ? { mesTrabalho: dadosAtual.mesTrabalho } : {}) }) !== semRev;
  const revAnterior = Number(dadosAtual && dadosAtual.rev) || 0;
  let rev = revAnterior;
  if (Number.isInteger(estado.rev) && (dadosMudou || mudaram.length)) rev = estado.rev;     // houve mudança: grava a versão nova
  else if (Number.isInteger(estado.rev) && !prefixo) rev = revAnterior;                       // nada mudou: versão fica
  const dadosStr = JSON.stringify({ grupos, ...mes, ...(rev ? { rev } : {}) });
  const gravar = [...mudaram];
  if (dadosMudou || rev !== revAnterior) gravar.push([env.KV_EMPRESAS, `${prefixo}dados`, dadosStr]);
  await Promise.all(gravar.map(([kv, k, v]) => kv.put(k, v)));

  return { grupos, checklist: estado.checklist || [], parcelamentos, ...mes, ...(rev ? { rev } : {}) };
}

// Guarda uma cópia automática no "Abrir período" e mantém só as 12 automáticas mais novas
// (as que o usuário salvou com nome nunca são apagadas).
const COPIAS_AUTOMATICAS_MAX = 12;
async function guardarCopiaAutomatica(env, estado, nomeCopia) {
  await gravarDadosCompletos(env, estado, `periodo:${nomeCopia}:`);
  const indice = (await env.KV_EMPRESAS.get("periodos_index", "json")) || [];
  let novo = [{ nome: nomeCopia, criadoEm: new Date().toISOString(), automatico: true }, ...indice.filter((p) => p.nome !== nomeCopia)];
  const automaticas = novo.filter((p) => p.automatico);
  const sobram = new Set(automaticas.slice(COPIAS_AUTOMATICAS_MAX).map((p) => p.nome));
  if (sobram.size) {
    novo = novo.filter((p) => !sobram.has(p.nome));
    await Promise.all([...sobram].flatMap((n) => [
      env.KV_EMPRESAS.delete(`periodo:${n}:dados`), env.KV_EMPRESAS.delete(`periodo:${n}:parcelamentos`),
      env.KV_COMENTARIOS.delete(`periodo:${n}:checklist`), env.KV_COMENTARIOS.delete(`periodo:${n}:comentariosEmpresas`),
      env.KV_COMENTARIOS.delete(`periodo:${n}:comentariosParcelamentos`)]));
  }
  await env.KV_EMPRESAS.put("periodos_index", JSON.stringify(novo));
}

// Versão da lista principal: cada gravação soma 1. Quem salva diz em qual versão se baseou;
// se outra aba/pessoa salvou no meio, o servidor recusa (409) e a tela junta as alterações.
async function revAtual(env) {
  const d = await env.KV_EMPRESAS.get("dados", "json");
  return Number(d && d.rev) || 0;
}

// Migração automática e transparente: se ainda existirem dados no formato antigo (tudo dentro do
// SFC_KV, anexos em base64 dentro do próprio KV), copia tudo para o novo formato (KV_EMPRESAS +
// KV_COMENTARIOS + R2) na primeira vez que o app é acessado depois do upgrade.
async function migrarSeNecessario(env) {
  const jaMigrado = await env.KV_EMPRESAS.get("dados");
  if (jaMigrado) return;

  const legadoDados = await env.SFC_KV.get("dados", "json");
  if (!legadoDados) return; // instalação nova, nada a migrar

  const legadoParcelamentos = (await env.SFC_KV.get("parcelamentos", "json")) || { parcelamentos: [] };

  async function migrarAnexos(lista) {
    for (const anexo of lista || []) {
      if (!anexo || !anexo.id) continue;
      const antigo = await env.SFC_KV.get(`anexo:${anexo.id}`, "json");
      if (antigo && antigo.dataB64) {
        const bytes = Buffer.from(antigo.dataB64, "base64");
        await env.ANEXOS_R2.put(`anexos/${anexo.id}`, bytes, {
          httpMetadata: { contentType: antigo.tipo || "application/octet-stream" },
          customMetadata: { nome: antigo.nome || anexo.nome || "arquivo" },
        });
        await env.SFC_KV.delete(`anexo:${anexo.id}`).catch(() => {});
      }
    }
  }

  for (const g of legadoDados.grupos || []) {
    for (const e of g.empresas || []) {
      e.id = e.id || crypto.randomUUID();
      await migrarAnexos(e.anexos);
    }
  }
  for (const p of legadoParcelamentos.parcelamentos || []) {
    p.id = p.id || crypto.randomUUID();
    await migrarAnexos(p.anexos);
  }

  await gravarDadosCompletos(env, {
    grupos: legadoDados.grupos || gruposIniciais(),
    checklist: legadoDados.checklist || [],
    parcelamentos: legadoParcelamentos.parcelamentos || [],
  });

  await env.SFC_KV.delete("dados").catch(() => {});
  await env.SFC_KV.delete("parcelamentos").catch(() => {});
}

// ---------------------------------------------------------------------------
// INTEGRACONTADOR (SERPRO) — SITFIS via mTLS + CND (produto separado, sem certificado)
// ---------------------------------------------------------------------------
const SERPRO_SITFIS_AUTH_URL = "https://autenticacao.sapi.serpro.gov.br/authenticate";
const SERPRO_SITFIS_BASE = "https://gateway.apiserpro.serpro.gov.br/integra-contador/v1";
// Produto "Consulta CND" — separado do Integra Contador, não usa certificado digital.
// Endpoint de PRODUÇÃO inferido a partir do de homologação documentado publicamente pelo
// SERPRO; se retornar 404, ajuste CND_CONSULTA_URL abaixo com o endereço correto do seu contrato.
const CND_TOKEN_URL = "https://apigateway.conectagov.estaleiro.serpro.gov.br/oauth2/jwt-token";
const CND_CONSULTA_URL = "https://apigateway.conectagov.estaleiro.serpro.gov.br/api-cnd/v1/ConsultaCnd/certidao";

function tipoPessoa(numero) {
  return limparNumeroDoc(numero).length === 11 ? 1 : 2; // 1 = CPF, 2 = CNPJ
}
function limparNumeroDoc(s) {
  return (s || "").replace(/[^0-9]/g, "");
}

// Erros com "etapa" e "dica" para a tela mostrar exatamente onde e por que falhou.
function erroComEtapa(mensagem, etapa, dica) {
  const e = new Error(mensagem);
  e.etapa = etapa;
  if (dica) e.dica = dica;
  return e;
}
const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function obterTokenSitfis(env) {
  if (!env.SERPRO_CERT) {
    throw erroComEtapa(
      "Certificado digital ainda não vinculado ao Worker (binding SERPRO_CERT ausente).",
      "configuracao",
      "Suba o certificado pela tela IntegraContador e ative o bloco [[mtls_certificates]] no wrangler.toml."
    );
  }
  if (!env.SERPRO_CONSUMER_KEY || !env.SERPRO_CONSUMER_SECRET) {
    throw erroComEtapa(
      "SERPRO_CONSUMER_KEY / SERPRO_CONSUMER_SECRET não configurados.",
      "configuracao",
      "Cadastre os dois secrets no Worker (Settings → Variables and Secrets)."
    );
  }
  const basic = Buffer.from(`${env.SERPRO_CONSUMER_KEY}:${env.SERPRO_CONSUMER_SECRET}`).toString("base64");
  const resp = await env.SERPRO_CERT.fetch(SERPRO_SITFIS_AUTH_URL, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Role-Type": "TERCEIROS" },
  });
  const texto = await resp.text();
  if (!resp.ok) {
    throw erroComEtapa(
      `O SERPRO recusou a autenticação (HTTP ${resp.status}): ${texto.replace(/\s+/g, " ").slice(0, 300) || "sem detalhes"}`,
      "autenticacao",
      "Confira o Consumer Key/Secret, se o certificado (.pfx) enviado é o e-CNPJ do titular do contrato e se ele não está vencido."
    );
  }
  let dados;
  try { dados = JSON.parse(texto); } catch {
    throw erroComEtapa("A resposta de autenticação do SERPRO não é JSON: " + texto.slice(0, 300), "autenticacao");
  }
  if (!dados.access_token) throw erroComEtapa("O SERPRO não retornou access_token: " + texto.slice(0, 300), "autenticacao");
  return dados;
}

// Reaproveita o token por alguns minutos (com margem de segurança) em vez de repetir o
// handshake com o certificado a cada empresa consultada — é a parte mais lenta da requisição.
async function obterTokenSitfisCacheado(env, forcar = false) {
  if (!forcar) {
    try {
      const cacheado = await env.SFC_KV.get("sitfis_token_cache", "json");
      if (cacheado && cacheado.expiraEm > Date.now() + 5000) return cacheado.token;
    } catch {}
  }
  const token = await obterTokenSitfis(env);
  const segundos = Number(token.expires_in || token.expiresIn || 300);
  const validoPor = Math.max(segundos - 30, 30); // margem de segurança de 30s
  try {
    await env.SFC_KV.put(
      "sitfis_token_cache",
      JSON.stringify({ token, expiraEm: Date.now() + validoPor * 1000 }),
      { expirationTtl: Math.max(validoPor, 60) }
    );
  } catch {}
  return token;
}

async function chamarIntegraContador(env, token, caminho, corpo) {
  const resp = await env.SERPRO_CERT.fetch(`${SERPRO_SITFIS_BASE}/${caminho}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      jwt_token: token.jwt_token || "",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(corpo),
  });
  const texto = await resp.text();
  let json;
  try { json = JSON.parse(texto); } catch { json = { dados: texto }; }
  if (!json || typeof json !== "object" || Array.isArray(json)) json = { dados: json };
  const { httpStatus: _ignorar, ...resto } = json;
  return { ...resto, statusCorpo: json.status, httpStatus: resp.status };
}

// Se o token em cache foi invalidado do lado do SERPRO (401), renova uma vez e repete.
async function chamarComRenovacao(env, tokenRef, caminho, corpo) {
  let resp = await chamarIntegraContador(env, tokenRef.token, caminho, corpo);
  if (resp.httpStatus === 401) {
    try { await env.SFC_KV.delete("sitfis_token_cache"); } catch {}
    tokenRef.token = await obterTokenSitfisCacheado(env, true);
    resp = await chamarIntegraContador(env, tokenRef.token, caminho, corpo);
  }
  return resp;
}

function lerDadosSerpro(dados) {
  if (dados == null || dados === "") return null;
  if (typeof dados === "object") return dados;
  try { return JSON.parse(dados); } catch { return null; }
}

function extrairMensagensSerpro(resp) {
  const m = resp && resp.mensagens;
  if (!m) return [];
  return (Array.isArray(m) ? m : [m])
    .map((i) => (typeof i === "string"
      ? { codigo: "", texto: i }
      : { codigo: String((i && i.codigo) || ""), texto: String((i && (i.texto || i.mensagem)) || "") }))
    .filter((i) => i.codigo || i.texto);
}

// Traduz os códigos mais comuns do Integra Contador numa orientação prática.
function explicarErroSerpro(mensagens, httpStatus) {
  const t = mensagens.map((m) => `${m.codigo} ${m.texto}`).join(" ");
  if (/ICGERENCIADOR-016|NI do Contratante/i.test(t)) {
    return "O CNPJ configurado em SERPRO_CONTRATANTE_CNPJ não bate com o do certificado digital (e-CNPJ). Os dois precisam ser do mesmo titular — o que contratou o Integra Contador. Esse erro afetaria todas as empresas, não só uma.";
  }
  if (/procura[çc][ãa]o|PROELETRON|ICGERENCIADOR-0?(17|21|32)\b/i.test(t)) {
    return "Essa empresa provavelmente ainda não deu procuração eletrônica no e-CAC para o CNPJ do seu escritório, com permissão para o serviço de Situação Fiscal. É a causa mais comum de erro em um CNPJ específico enquanto os outros funcionam. O cadastro é feito no e-CAC da empresa (Procuração Eletrônica). Atenção: o SERPRO cobra também as chamadas recusadas (403), então evite repetir várias vezes.";
  }
  if (/vers[ãa]o/i.test(t)) {
    return "O SERPRO reclamou da versão do serviço. Defina a variável SERPRO_SITFIS_VERSAO no Worker (teste com 1.0; o padrão é 2.0).";
  }
  if (httpStatus === 429 || /excesso de (requisi|solicita)/i.test(t)) {
    return "O SERPRO limitou a quantidade de requisições. Aguarde um pouco antes de tentar de novo (chamadas recusadas também são cobradas).";
  }
  if (httpStatus === 401) return "O SERPRO não aceitou o token de acesso mesmo depois de renovar. Confira as credenciais e o certificado.";
  if (httpStatus === 403) {
    return "O SERPRO negou o acesso a essa empresa. Normalmente é falta de procuração eletrônica no e-CAC da empresa para o CNPJ do seu escritório. Chamadas recusadas também são cobradas, então evite repetir.";
  }
  if (httpStatus >= 500) {
    return "O erro veio do lado do SERPRO (instabilidade ou falha ao processar essa empresa). Tente de novo em alguns minutos; se persistir só nesse CNPJ, vale conferir a situação cadastral dele.";
  }
  return null;
}

const ROTULO_ETAPA = {
  solicitar_protocolo: "ao solicitar o protocolo do relatório",
  emitir_relatorio: "ao emitir o relatório",
};

function erroSerpro(etapa, resp, { semMensagens, protocolo } = {}) {
  const mensagens = extrairMensagensSerpro(resp);
  let resumo;
  if (mensagens.length) {
    resumo = mensagens.map((m) => [m.codigo, m.texto].filter(Boolean).join(" ")).join(" | ");
  } else if (semMensagens) {
    resumo = semMensagens;
  } else if (typeof resp.dados === "string" && resp.dados.trim()) {
    resumo = resp.dados.replace(/\s+/g, " ").slice(0, 300);
  } else {
    resumo = "o SERPRO não informou o motivo";
  }
  let detalheTecnico;
  try {
    detalheTecnico = JSON.stringify({
      etapa, httpStatus: resp.httpStatus, statusCorpo: resp.statusCorpo, mensagens: resp.mensagens,
      dados: typeof resp.dados === "string" ? resp.dados.slice(0, 400) : resp.dados,
    }).slice(0, 1000);
  } catch { detalheTecnico = ""; }
  const resultado = {
    ok: false,
    etapa,
    httpStatus: resp.httpStatus,
    mensagens,
    erro: `Erro do SERPRO ${ROTULO_ETAPA[etapa] || etapa} (HTTP ${resp.httpStatus}): ${resumo}`,
    dica: explicarErroSerpro(mensagens, resp.httpStatus),
    detalheTecnico,
  };
  if (protocolo) resultado.protocolo = protocolo;
  return resultado;
}

async function buscarRelatorioSitfis(env, cnpjCliente, { protocolo: protocoloExistente } = {}) {
  const contratante = limparNumeroDoc(env.SERPRO_CONTRATANTE_CNPJ);
  if (!contratante) {
    throw erroComEtapa(
      "SERPRO_CONTRATANTE_CNPJ não configurado (CNPJ do seu escritório contábil).",
      "configuracao",
      "Cadastre o secret SERPRO_CONTRATANTE_CNPJ com o CNPJ do escritório (o mesmo do certificado digital)."
    );
  }
  const versao = String(env.SERPRO_SITFIS_VERSAO || "2.0");
  const cnpj = limparNumeroDoc(cnpjCliente);
  const tokenRef = { token: await obterTokenSitfisCacheado(env) };

  const envelope = (idServico, dadosStr) => ({
    contratante: { numero: contratante, tipo: 2 },
    autorPedidoDados: { numero: contratante, tipo: 2 },
    contribuinte: { numero: cnpj, tipo: tipoPessoa(cnpj) },
    pedidoDados: { idSistema: "SITFIS", idServico, versaoSistema: versao, dados: dadosStr },
  });

  let protocolo = protocoloExistente || null;
  let espera = protocolo ? 0 : 2000;

  if (!protocolo) {
    const protocoloResp = await chamarComRenovacao(env, tokenRef, "Apoiar", envelope("SOLICITARPROTOCOLO91", ""));
    if (protocoloResp.httpStatus >= 400) return erroSerpro("solicitar_protocolo", protocoloResp);
    const dadosProtocolo = lerDadosSerpro(protocoloResp.dados);
    protocolo = dadosProtocolo && (dadosProtocolo.protocoloRelatorio || dadosProtocolo.protocolo);
    if (!protocolo) {
      return erroSerpro("solicitar_protocolo", protocoloResp, { semMensagens: "a resposta veio sem o protocolo do relatório" });
    }
    espera = Math.min(Number(dadosProtocolo.tempoEspera) || 2000, 15000);
  }

  for (let tentativa = 0; tentativa < 2; tentativa++) {
    if (espera > 0) await esperar(espera);
    const emitirResp = await chamarComRenovacao(
      env, tokenRef, "Emitir",
      envelope("RELATORIOSITFIS92", JSON.stringify({ protocoloRelatorio: protocolo }))
    );
    if (emitirResp.httpStatus === 202) {
      const d = lerDadosSerpro(emitirResp.dados);
      espera = Math.min(Number(d && d.tempoEspera) || 3000, 15000);
      continue;
    }
    if (emitirResp.httpStatus >= 400) return erroSerpro("emitir_relatorio", emitirResp, { protocolo });
    const dadosFinal = lerDadosSerpro(emitirResp.dados);
    const pdfBase64 = dadosFinal && (dadosFinal.pdf || dadosFinal.relatorio || dadosFinal.arquivo);
    if (!pdfBase64) {
      return erroSerpro("emitir_relatorio", emitirResp, { semMensagens: "o relatório veio sem o PDF na resposta", protocolo });
    }
    return { ok: true, pdfBase64, nomeArquivo: `SITFIS-${cnpj}.pdf` };
  }
  return {
    ok: false, processando: true, protocolo, tempoEsperaMs: espera,
    erro: "O SERPRO ainda está gerando o relatório.",
  };
}

// Área própria do IntegraContador (não mexe nos anexos da empresa): cada relatório usa uma
// chave FIXA no R2 (empresa + serviço), então baixar de novo simplesmente sobrescreve o
// arquivo anterior — sempre a versão mais recente disponível, sem acumular cópias.
async function salvarRelatorioIntegraContador(env, { servico, cnpj, nomeEmpresa, bytesBase64 }) {
  const cnpjLimpo = limparNumeroDoc(cnpj);
  const chave = `integracontador/${servico}/${cnpjLimpo}.pdf`;
  const bytes = Buffer.from(bytesBase64, "base64");
  await env.ANEXOS_R2.put(chave, bytes, {
    httpMetadata: { contentType: "application/pdf" },
    customMetadata: { nome: nomeEmpresa || cnpjLimpo, cnpj: cnpjLimpo },
  });

  const indice = (await env.KV_EMPRESAS.get("integracontador_relatorios", "json")) || {};
  indice[cnpjLimpo] = indice[cnpjLimpo] || {};
  if (nomeEmpresa) indice[cnpjLimpo].nomeEmpresa = nomeEmpresa;
  indice[cnpjLimpo][servico] = { atualizadoEm: new Date().toISOString() };
  await env.KV_EMPRESAS.put("integracontador_relatorios", JSON.stringify(indice));
}

async function obterTokenCnd(env) {
  if (!env.CND_CONSUMER_KEY || !env.CND_CONSUMER_SECRET) throw new Error("CND_CONSUMER_KEY / CND_CONSUMER_SECRET não configurados.");
  const basic = Buffer.from(`${env.CND_CONSUMER_KEY}:${env.CND_CONSUMER_SECRET}`).toString("base64");
  const resp = await fetch(CND_TOKEN_URL, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const texto = await resp.text();
  if (!resp.ok) throw new Error(`Falha ao autenticar no SERPRO (CND): ${resp.status} ${texto}`);
  let dados;
  try { dados = JSON.parse(texto); } catch { throw new Error("Resposta de autenticação da CND não é JSON: " + texto.slice(0, 300)); }
  if (!dados.access_token) throw new Error("SERPRO (CND) não retornou access_token: " + texto.slice(0, 300));
  return dados;
}

async function obterTokenCndCacheado(env) {
  try {
    const cacheado = await env.SFC_KV.get("cnd_token_cache", "json");
    if (cacheado && cacheado.expiraEm > Date.now() + 5000) return cacheado.accessToken;
  } catch {}

  const dados = await obterTokenCnd(env);
  const segundos = Number(dados.expires_in || dados.expiresIn || 300);
  const validoPor = Math.max(segundos - 30, 30);
  try {
    await env.SFC_KV.put(
      "cnd_token_cache",
      JSON.stringify({ accessToken: dados.access_token, expiraEm: Date.now() + validoPor * 1000 }),
      { expirationTtl: validoPor }
    );
  } catch {}
  return dados.access_token;
}

async function buscarCnd(env, cnpjCliente) {
  const token = await obterTokenCndCacheado(env);
  const numero = limparNumeroDoc(cnpjCliente);
  const resp = await fetch(`${CND_CONSULTA_URL}?numeroInscricao=${numero}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const texto = await resp.text();
  if (!resp.ok) return { ok: false, erro: `Falha ao consultar CND (${resp.status}): ${texto.slice(0, 400)}` };
  let dados;
  try { dados = JSON.parse(texto); } catch { dados = null; }
  const pdfBase64 = dados && (dados.pdfCertidao || dados.arquivo || dados.pdf || dados.certidaoPdf);
  if (!pdfBase64) return { ok: false, erro: "CND retornada, mas não achei o PDF na resposta: " + texto.slice(0, 400) };
  return { ok: true, pdfBase64, nomeArquivo: `CND-${numero}.pdf` };
}

// ---------------------------------------------------------------------------
// CONSULTA PÚBLICA DE CNPJ (optante pelo Simples Nacional / MEI)
// Fontes gratuitas são espelhos da base aberta da Receita (atualizada mensalmente) e limitam
// as requisições (erro 429). Por isso: cache de 24h por CNPJ + fontes de reserva em cadeia.
// ---------------------------------------------------------------------------
const CNPJ_CACHE_TTL_SEGUNDOS = 60 * 60 * 24;

// Valida os dígitos verificadores — evita gastar uma consulta (limitada) com CNPJ digitado errado.
function cnpjValido(c) {
  if (!/^\d{14}$/.test(c) || /^(\d)\1{13}$/.test(c)) return false;
  const digito = (base) => {
    let soma = 0;
    let peso = base.length - 7;
    for (let i = 0; i < base.length; i++) {
      soma += Number(base[i]) * peso--;
      if (peso < 2) peso = 9;
    }
    const resto = soma % 11;
    return resto < 2 ? 0 : 11 - resto;
  };
  return digito(c.slice(0, 12)) === Number(c[12]) && digito(c.slice(0, 13)) === Number(c[13]);
}

// BrasilAPI e Minha Receita usam o mesmo esquema (a BrasilAPI é um proxy da Minha Receita).
// IMPORTANTE: null = "sem registro na base pública", que NÃO é o mesmo que false.
function normalizarMinhaReceita(dados, fonte) {
  const tresEstados = (v) => (v === true || v === false ? v : null);
  return {
    fonte,
    razaoSocial: dados.razao_social || null,
    situacaoCadastral: dados.descricao_situacao_cadastral || null,
    optanteSimples: tresEstados(dados.opcao_pelo_simples),
    dataOpcaoSimples: dados.data_opcao_pelo_simples || null,
    dataExclusaoSimples: dados.data_exclusao_do_simples || null,
    optanteMei: tresEstados(dados.opcao_pelo_mei),
    dataOpcaoMei: dados.data_opcao_pelo_mei || null,
    dataExclusaoMei: dados.data_exclusao_do_mei || null,
  };
}

// CNPJ.ws tem base independente (último recurso, limite baixo). Se o formato vier diferente do
// esperado, devolve null e a cadeia segue — nunca afirma nada com base em campo que não reconhece.
function normalizarCnpjWs(dados) {
  const s = dados && dados.simples;
  if (!s || typeof s !== "object") return null;
  const simNao = (v) => (v === "Sim" || v === true ? true : v === "Não" || v === "Nao" || v === false ? false : null);
  return {
    fonte: "CNPJ.ws",
    razaoSocial: dados.razao_social || null,
    situacaoCadastral: (dados.estabelecimento && dados.estabelecimento.situacao_cadastral) || null,
    optanteSimples: simNao(s.simples),
    dataOpcaoSimples: s.data_opcao_simples || null,
    dataExclusaoSimples: s.data_exclusao_simples || null,
    optanteMei: simNao(s.mei),
    dataOpcaoMei: s.data_opcao_mei || null,
    dataExclusaoMei: s.data_exclusao_mei || null,
  };
}

const PROVEDORES_CNPJ = [
  { url: (c) => `https://brasilapi.com.br/api/cnpj/v1/${c}`, normalizar: (d) => normalizarMinhaReceita(d, "BrasilAPI") },
  { url: (c) => `https://minhareceita.org/${c}`, normalizar: (d) => normalizarMinhaReceita(d, "Minha Receita") },
  { url: (c) => `https://publica.cnpj.ws/cnpj/${c}`, normalizar: normalizarCnpjWs },
];

// ---------- Dados cadastrais do CNPJ (cliente da NFA-e): endereço e, se der, a inscrição estadual ----------
const _txt = (v) => String(v ?? "").trim();
const _so = (v) => _txt(v).replace(/\D/g, "");
const ENDERECO_CNPJ = [
  { fonte: "BrasilAPI", url: (c) => `https://brasilapi.com.br/api/cnpj/v1/${c}`, ler: lerMinhaReceitaEndereco },
  { fonte: "Minha Receita", url: (c) => `https://minhareceita.org/${c}`, ler: lerMinhaReceitaEndereco },
  { fonte: "ReceitaWS", url: (c) => `https://www.receitaws.com.br/v1/cnpj/${c}`, ler: (d) => d && d.status !== "ERROR" && d.nome ? {
      razao_social: _txt(d.nome), nome: _txt(d.fantasia), cep: _so(d.cep), logradouro: _txt(d.logradouro), numero: _txt(d.numero),
      complemento: _txt(d.complemento), bairro: _txt(d.bairro), municipio: _txt(d.municipio), estado: _txt(d.uf), situacao: _txt(d.situacao),
      fone: _so(String(d.telefone || "").split("/")[0]), email: _txt(d.email).toLowerCase(),
      naturezaJuridica: _natureza("", d.natureza_juridica), inicioAtividade: _dataIso(d.abertura),
      optanteSimples: d.simples ? d.simples.optante === true : null, optanteMei: d.simei ? d.simei.optante === true : null } : null },
  { fonte: "CNPJ.ws", url: (c) => `https://publica.cnpj.ws/cnpj/${c}`, ler: lerCnpjWs },
];
// "2062" + "Sociedade Empresária Limitada" -> "206-2 - Sociedade Empresária Limitada"
function _natureza(cod, desc) {
  const c = _so(cod), t = _txt(desc);
  if (/^\d{3}-\d\s*-/.test(t)) return t;
  return c.length === 4 ? `${c.slice(0, 3)}-${c[3]}${t ? " - " + t : ""}` : t;
}
const _dataIso = (v) => { const t = _txt(v); const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(t); return br ? `${br[3]}-${br[2]}-${br[1]}` : /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : ""; };
function lerMinhaReceitaEndereco(d) {
  if (!d || !d.razao_social) return null;
  return { razao_social: _txt(d.razao_social), nome: _txt(d.nome_fantasia), cep: _so(d.cep),
    logradouro: [_txt(d.descricao_tipo_de_logradouro), _txt(d.logradouro)].filter(Boolean).join(" "), numero: _txt(d.numero),
    complemento: _txt(d.complemento), bairro: _txt(d.bairro), municipio: _txt(d.municipio), estado: _txt(d.uf), situacao: _txt(d.descricao_situacao_cadastral),
    ibge: _so(d.codigo_municipio_ibge), fone: _so(d.ddd_telefone_1), email: _txt(d.email).toLowerCase(),
    naturezaJuridica: _natureza(d.codigo_natureza_juridica, d.natureza_juridica), inicioAtividade: _dataIso(d.data_inicio_atividade),
    optanteSimples: d.opcao_pelo_simples === true || d.opcao_pelo_simples === false ? d.opcao_pelo_simples : null,
    optanteMei: d.opcao_pelo_mei === true || d.opcao_pelo_mei === false ? d.opcao_pelo_mei : null };
}
function lerCnpjWs(d) {
  const e = d && d.estabelecimento;
  if (!e || !d.razao_social) return null;
  const uf = _txt(e.estado && e.estado.sigla);
  const ies = Array.isArray(e.inscricoes_estaduais) ? e.inscricoes_estaduais : [];
  const ie = ies.find((i) => i && i.ativo !== false && _txt(i.estado && i.estado.sigla) === uf) || ies.find((i) => i && i.ativo !== false);
  return { razao_social: _txt(d.razao_social), nome: _txt(e.nome_fantasia), cep: _so(e.cep),
    logradouro: [_txt(e.tipo_logradouro), _txt(e.logradouro)].filter(Boolean).join(" "), numero: _txt(e.numero),
    complemento: _txt(e.complemento), bairro: _txt(e.bairro), municipio: _txt(e.cidade && e.cidade.nome), estado: uf,
    situacao: _txt(e.situacao_cadastral), ie: ie ? _so(ie.inscricao_estadual) : "", ibge: _so(e.cidade && e.cidade.ibge_id),
    fone: _so(`${e.ddd1 || ""}${e.telefone1 || ""}`), email: _txt(e.email).toLowerCase(),
    naturezaJuridica: _natureza(d.natureza_juridica && d.natureza_juridica.id, d.natureza_juridica && d.natureza_juridica.descricao),
    inicioAtividade: _dataIso(e.data_inicio_atividade),
    optanteSimples: d.simples ? d.simples.simples === "Sim" : null, optanteMei: d.simples ? d.simples.mei === "Sim" : null };
}
async function buscarJsonCnpj(url) {
  const resp = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "FZCONT/1.0 (cadastro de cliente)" }, signal: AbortSignal.timeout(7000) });
  if (!resp.ok) return { status: resp.status, dados: null };
  return { status: resp.status, dados: await resp.json().catch(() => null) };
}
async function consultarCnpjCadastro(cnpj) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const chave = new Request(`https://cache.fzcont.interno/cnpj-cadastro/v3/${cnpj}`);
  try { const c = cache && (await cache.match(chave)); if (c) return { ok: true, ...(await c.json()) }; } catch {}
  let achado = null, todos404 = true, viu429 = false;
  for (const p of ENDERECO_CNPJ) {
    try {
      const { status, dados } = await buscarJsonCnpj(p.url(cnpj));
      if (status !== 404) todos404 = false;
      if (status === 429) viu429 = true;
      const lido = dados ? p.ler(dados) : null;
      if (lido) { achado = { ...lido, fonte: p.fonte }; break; }
    } catch { todos404 = false; }
  }
  if (!achado) {
    if (viu429) return { ok: false, status: 429, erro: "As consultas gratuitas de CNPJ estão limitando agora. Espere 1 minuto e tente de novo." };
    if (todos404) return { ok: false, status: 404, erro: "CNPJ não encontrado na base pública da Receita." };
    return { ok: false, status: 502, erro: "Não consegui consultar o CNPJ agora (sites gratuitos fora do ar). Tente de novo em instantes ou preencha à mão." };
  }
  // a inscrição estadual só vem no CNPJ.ws: tenta pegar lá (se falhar, a IE fica para preencher)
  if (!achado.ie && achado.fonte !== "CNPJ.ws") {
    try { const { dados } = await buscarJsonCnpj(`https://publica.cnpj.ws/cnpj/${cnpj}`); const w = dados ? lerCnpjWs(dados) : null; if (w && w.ie) achado.ie = w.ie; } catch {}
  }
  achado.cnpj = cnpj;
  try { if (cache) await cache.put(chave, new Response(JSON.stringify(achado), { headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CNPJ_CACHE_TTL_SEGUNDOS}` } })); } catch {}
  return { ok: true, ...achado };
}

async function consultarCnpjPublico(env, cnpj) {
  // Cache de 24h no cache da própria Cloudflare (gratuito e sem limite diário), em vez do KV —
  // assim "Verificar exclusões" de muitas empresas não gasta as 1.000 gravações/dia do KV.
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const chaveCache = new Request(`https://cache.fzcont.interno/cnpj/v2/${cnpj}`);
  try {
    const emCache = cache && (await cache.match(chaveCache));
    if (emCache) return { ok: true, ...(await emCache.json()), doCache: true };
  } catch {}

  let viu429 = false;
  let todos404 = true;
  for (const provedor of PROVEDORES_CNPJ) {
    try {
      const resp = await fetch(provedor.url(cnpj), {
        headers: { Accept: "application/json", "User-Agent": "FZCONT/1.0 (consulta de optante pelo Simples Nacional)" },
        signal: AbortSignal.timeout(6000),
      });
      if (resp.status === 404) continue;
      todos404 = false;
      if (resp.status === 429) { viu429 = true; continue; }
      if (!resp.ok) continue;
      const dados = await resp.json().catch(() => null);
      const resultado = dados ? provedor.normalizar(dados) : null;
      if (!resultado) continue;

      resultado.consultadoEm = new Date().toISOString();
      try {
        if (cache) {
          await cache.put(chaveCache, new Response(JSON.stringify(resultado), {
            headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${CNPJ_CACHE_TTL_SEGUNDOS}` },
          }));
        }
      } catch {}
      return { ok: true, ...resultado, doCache: false };
    } catch {
      todos404 = false; // timeout ou erro de rede: tenta a próxima fonte
    }
  }

  if (viu429) {
    return {
      ok: false,
      status: 429,
      erro:
        "As fontes públicas de CNPJ estão limitando as consultas agora (muitas requisições seguidas). " +
        "Aguarde cerca de 1 minuto e tente de novo — consultas já feitas ficam guardadas por 24h e não contam.",
    };
  }
  if (todos404) {
    return { ok: false, status: 404, erro: "CNPJ não encontrado na base pública (pode ser muito recente ou estar incorreto)." };
  }
  return { ok: false, status: 502, erro: "Não consegui consultar as fontes públicas agora. Tente de novo em instantes." };
}

// ---------------------------------------------------------------------------
// Handler principal
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// LINKS DE DOWNLOAD PARA O CLIENTE (WhatsApp)
// ---------------------------------------------------------------------------
// Validade: até o FIM do dia escolhido (23:59:59, horário de Brasília). "dias" fica por compatibilidade.
function calcularValidadeLink(ate, dias) {
  if (typeof ate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(ate)) {
    const expiraMs = Date.parse(`${ate}T23:59:59-03:00`);
    if (!Number.isFinite(expiraMs)) return { erro: "Data de validade inválida." };
    if (expiraMs <= Date.now()) return { erro: "A data de validade precisa ser hoje ou depois." };
    if (expiraMs - Date.now() > 366 * 86400000) return { erro: "A validade máxima é de 1 ano." };
    return { expiraMs };
  }
  return { expiraMs: Date.now() + Math.min(Math.max(Number(dias) || 7, 1), 366) * 86400000 };
}

function idsAnexosValidos(anexoIds) {
  return Array.isArray(anexoIds) ? [...new Set(anexoIds.filter((x) => typeof x === "string" && /^[\w-]{8,64}$/.test(x)))] : [];
}

async function criarLinkCompartilhado(env, { ids, titulo, expiraMs, username, origem }) {
  if (!ids.length) return { erro: "Nenhum arquivo para compartilhar.", status: 400 };
  if (ids.length > 50) return { erro: "Máximo de 50 arquivos por link.", status: 400 };
  const arquivos = [];
  for (const id of ids) {
    const head = await env.ANEXOS_R2.head(`anexos/${id}`);
    if (head) arquivos.push({ id, nome: head.customMetadata?.nome || id, tamanho: head.size || 0 });
  }
  if (!arquivos.length) return { erro: "Os arquivos não foram encontrados no armazenamento (talvez tenham sido apagados).", status: 404 };
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const token = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""); // 48 caracteres, impossível de adivinhar
  const expiraEm = new Date(expiraMs).toISOString();
  await env.SFC_KV.put(
    `link:${token}`,
    JSON.stringify({ titulo: String(titulo || "").slice(0, 200), arquivos, criadoEm: new Date().toISOString(), criadoPor: username, expiraEm }),
    { expirationTtl: Math.max(60, Math.ceil((expiraMs - Date.now()) / 1000)) }
  );
  return { url: `${origem}/d/${token}`, expiraEm, arquivos: arquivos.length };
}


// ---------------------------------------------------------------------------
// ROBÔS DO ESCRITÓRIO (Agente Prumo num computador do escritório)
// Tudo fica numa chave só ("robo:estado") para que cada "tem tarefa?" do agente
// custe UMA leitura no KV. Gravações só quando algo muda (ou o "visto" envelhece).
// ---------------------------------------------------------------------------
const ROBO_VISTO_GRAVA_MS = 10 * 60 * 1000;   // atualiza "visto há…" no máximo a cada 10 min
const ROBO_TAREFA_PRESA_MS = 15 * 60 * 1000;  // tarefa "em andamento" sem resposta vira "interrompida"
const ROBO_MAX_TAREFAS = 200;

async function lerEstadoRobos(env) {
  const e = (await env.SFC_KV.get("robo:estado", "json")) || {};
  return { ...e, robos: e.robos || [], tarefas: e.tarefas || [] };
}
async function gravarEstadoRobos(env, estado) {
  // buscas da NFS-e Nacional são muitas (uma por empresa/mês): guarda só as mais recentes,
  // para não empurrar o histórico das NFA-e para fora da lista
  const nacionais = estado.tarefas.filter((t) => t.tipo === "nfse_nacional" && !["pendente", "em_andamento"].includes(t.status));
  const sobra = estado.tarefas.filter((t) => t.tipo === "nfse_nacional").length - NFSE_NAC_MAX_TAREFAS;
  const removidas = sobra > 0 ? nacionais.slice(0, sobra) : [];
  if (removidas.length) {
    const ids = new Set(removidas.map((t) => t.id));
    estado.tarefas = estado.tarefas.filter((t) => !ids.has(t.id));
  }
  const cortadas = estado.tarefas.slice(0, Math.max(0, estado.tarefas.length - ROBO_MAX_TAREFAS));
  estado.tarefas = estado.tarefas.slice(-ROBO_MAX_TAREFAS);
  await env.SFC_KV.put("robo:estado", JSON.stringify(estado));
  // arquivos das buscas que saíram da lista (o ZIP já foi copiado para os anexos da empresa)
  const apagar = [...removidas, ...cortadas.filter((t) => t.tipo === "nfse_nacional")].flatMap((t) => (t.arquivos || []).map((a) => `robo/${t.id}/${a.nome}`));
  if (apagar.length) await Promise.all(apagar.map((k) => env.ANEXOS_R2.delete(k).catch(() => {})));
}
async function sha256Hex(texto) {
  return bufParaHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texto)));
}
// tarefas que ficaram "em andamento" sem resposta: NÃO voltam sozinhas para a fila
// (poderia emitir nota em duplicidade) — ficam "interrompida" para alguém conferir.
function marcarTarefasPresas(estado) {
  let mudou = false;
  const agora = Date.now();
  for (const t of estado.tarefas) {
    const nacional = t.tipo === "nfse_nacional";
    if (t.status === "em_andamento" && agora - Date.parse(t.iniciadoEm || 0) > (nacional ? NFSE_NAC_PRESA_MS : ROBO_TAREFA_PRESA_MS)) {
      Object.assign(t, { status: "interrompida", finalizadoEm: new Date().toISOString(), mensagem: nacional
        ? "O robô parou de responder no meio da busca no Portal Nacional. Clique em “Buscar de novo” (não há risco: só baixa notas)."
        : "O robô parou de responder no meio da tarefa. Confira no portal se a nota saiu antes de mandar de novo." });
      mudou = true;
    }
  }
  return mudou;
}
function roboPublico(r, conexoes = null) {
  const c = conexoes && conexoes.get(r.id);
  if (c) return { ...roboPublico(r), online: true, conectado: true, vistoEm: new Date().toISOString(), versao: c.versao || r.versao || null };
  return { id: r.id, nome: r.nome, criadoEm: r.criadoEm, vistoEm: r.vistoEm || null, versao: r.versao || null,
    duasCopias: !!r.duasCopiasEm && Date.now() - Date.parse(r.duasCopiasEm) < 45 * 60 * 1000, emitentesComSenha: r.emitentesComSenha || [], online: !!r.vistoEm && Date.now() - Date.parse(r.vistoEm) < ROBO_VISTO_GRAVA_MS + 5 * 60 * 1000 };
}
function tarefaPublica(t) {
  const { dados, ...resto } = t;
  return { ...resto, resumo: t.tipo === "nfae" && dados ? { cliente: dados.cliente?.nome || dados.cliente?.razao_social, cnpj: dados.cliente?.cnpj, itens: (dados.itens || []).length, total: (dados.itens || []).reduce((s, i) => s + (Number(i.qtd) || 0) * valorBr(i.valor), 0), emitenteId: dados.emitenteId } : null };
}
// "1.1.9" >= "1.1.10"? compara versão do robô número a número
function versaoAoMenos(v, minima) {
  const a = String(v || "0").split(".").map((x) => parseInt(x, 10) || 0), b = minima.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0); }
  return true;
}
const ROBO_VERSAO_CONSULTA = "1.1.9"; // robôs mais antigos não sabem só consultar (poderiam emitir): não recebem essa tarefa

// ---------------------------------------------------------------------------
// NFS-e NACIONAL (Portal Nacional / ADN): quem baixa é o robô do escritório, com o certificado A1
// da empresa guardado SÓ no computador dele. O Prumo só recebe a lista de CNPJs que têm
// certificado lá (sem senha, sem arquivo) e o ZIP com os XML.
// ---------------------------------------------------------------------------
const ROBO_VERSAO_NFSE_NACIONAL = "1.4.0";
// EMISSÃO de NFS-e Nacional (1.5.0+): as notas ficam no banco do PC do robô; o Prumo só repassa os pedidos pelo canal.
const ROBO_VERSAO_EMISSAO = "1.5.0";
const EMISSAO_ESPERA_MS = 25000;
const EMISSAO_ACOES = new Set(["inicio", "cadastros", "emitente.salvar", "servico.salvar", "servico.apagar", "tomador.buscar", "tomador.apagar",
  "emitir", "notas", "situacao", "nota", "xml", "reenviar", "descartar"].map((a) => "emissao." + a));
const ROBO_BACKUPS_GUARDADOS = 240; // até ~6 por dia (a cada 4 h com nota nova): uns 40 dias
const NFSE_NAC_MAX_TAREFAS = 80;
const NFSE_NAC_PRESA_MS = 40 * 60 * 1000; // a 1ª busca de uma empresa pode baixar anos de notas
function certificadosLimpos(lista) {
  if (!Array.isArray(lista)) return null;
  return lista.slice(0, 300).map((c) => ({
    cnpj: String(c && c.cnpj || "").replace(/\D/g, "").slice(0, 14),
    nome: String(c && c.nome || "").slice(0, 80),
    validade: /^\d{4}-\d{2}-\d{2}/.test(String(c && c.validade || "")) ? String(c.validade).slice(0, 10) : null,
    ...(c && c.escritorio === true ? { escritorio: true } : {}),
  })).filter((c) => c.cnpj.length === 14).sort((a, b) => a.cnpj.localeCompare(b.cnpj));
}
// o certificado serve para a matriz e as filiais (mesmo CNPJ raiz)
// ...ou o do escritório, que baixa as notas de quem deu procuração eletrônica (robô 1.6.0+)
const certificadoServe = (certs, cnpj) => (certs || []).some((c) => c.escritorio || c.cnpj.slice(0, 8) === String(cnpj || "").slice(0, 8));
function tarefaNacionalPublica(t) {
  return { id: t.id, status: t.status, mensagem: t.mensagem || "", criadoEm: t.criadoEm, criadoPor: t.criadoPor, iniciadoEm: t.iniciadoEm || null,
    finalizadoEm: t.finalizadoEm || null, roboNome: t.roboNome || null, arquivos: t.arquivos || [], resumo: t.resumo || null,
    dados: { empresaId: t.dados.empresaId, cnpj: t.dados.cnpj, mes: t.dados.mes, empresaNome: t.dados.empresaNome } };
}
function valorBr(v) {
  const t = String(v ?? "").trim();
  if (!t) return 0;
  return Number(t.includes(",") ? t.replace(/\./g, "").replace(",", ".") : t) || 0;
}
async function roboDaRequisicao(request, env, estado) {
  const auth = request.headers.get("Authorization") || "";
  const token = /^Bearer ([a-f0-9]{64})$/.exec(auth)?.[1];
  if (!token) return null;
  const h = await sha256Hex(token);
  return estado.robos.find((r) => r.tokenHash === h) || null;
}
// valida o pedido de NFA-e antes de mandar ao robô (o robô transmite sozinho!)
function validarPedidoNfae(d, cadastros) {
  const erros = [];
  const emitente = (cadastros.emitentes || []).find((e) => e.id === d.emitenteId);
  if (!emitente) erros.push("Escolha o emitente (login da Receita-PR).");
  const c = d.cliente || {};
  const cnpj = String(c.cnpj || "").replace(/\D/g, "");
  if (cnpj.length !== 14 || !cnpjValido(cnpj)) erros.push("CNPJ do destinatário inválido.");
  // destinatário sem IE só se marcado como "não contribuinte" no cadastro
  if (!String(c.ie || "").replace(/\D/g, "") && !c.sem_ie) erros.push("Falta a inscrição estadual do destinatário (ou marque no cadastro do cliente que ele não tem IE).");
  for (const campo of ["nome", "cep", "logradouro", "numero", "bairro", "municipio"]) if (!String(c[campo] || "").trim() && !(campo === "nome" && c.razao_social)) erros.push(`Falta “${campo}” do destinatário.`);
  const itens = Array.isArray(d.itens) ? d.itens : [];
  if (!itens.length) erros.push("Adicione pelo menos um produto.");
  if (itens.length > 60) erros.push("No máximo 60 produtos por nota.");
  itens.forEach((i, n) => {
    if (!String(i.codigo || "").trim() || !String(i.descricao || "").trim()) erros.push(`Produto ${n + 1}: falta código ou descrição.`);
    if (!/^\d{8}$/.test(String(i.ncm || "").replace(/\D/g, ""))) erros.push(`Produto ${n + 1}: NCM precisa ter 8 números.`);
    if (!(Number(i.qtd) > 0)) erros.push(`Produto ${n + 1}: quantidade precisa ser maior que zero.`);
    if (!(valorBr(i.valor) > 0)) erros.push(`Produto ${n + 1}: valor precisa ser maior que zero.`);
  });
  return { erros, emitente };
}

// ---------------------------------------------------------------------------
// NFS-e — IPM / Atende.Net (Campo Mourão). Manual: NTE 35/2021 v2.9.
// Consulta por número + série + cadastro econômico; login = CPF/CNPJ do emissor + senha
// do portal; o webservice é síncrono (uma requisição por vez) e reaproveita a sessão (PHPSESSID).
// ---------------------------------------------------------------------------
const IPM_MUNICIPIO_PADRAO = "campomourao";
const IPM_MAX_NOTAS_POR_CHAMADA = 15; // o plano gratuito permite 50 consultas externas por chamada

// Endereços do webservice. O manual traz o primeiro; em algumas cidades a IPM usa o segundo
// (ws-cidade.atende.net). Se o primeiro negar o acesso, o sistema tenta o outro.
// Para fixar um endereço, crie a variável IPM_URL no Worker.
function municipioIpm(env, pedido) {
  const m = String(pedido || env.IPM_MUNICIPIO || IPM_MUNICIPIO_PADRAO).toLowerCase().replace(/[^a-z0-9]/g, "");
  return /^[a-z]{3,40}$/.test(m) ? m : IPM_MUNICIPIO_PADRAO; // só o nome da cidade: o endereço é sempre *.atende.net
}
function urlsWebserviceIpm(env, municipio) {
  if (env.IPM_URL && municipio === municipioIpm(env)) return [String(env.IPM_URL)];
  return [
    `https://${municipio}.atende.net/?pg=rest&service=WNERestServiceNFSe`,
    `https://ws-${municipio}.atende.net/?pg=rest&service=WNERestServiceNFSe`,
  ];
}

// Resposta {"retorno":{"msg":"Acesso Negado!","sis":"EST","code":401}}: a própria plataforma
// Atende.Net recusou o login (antes de chegar no módulo de NFS-e).
function acessoNegadoIpm(texto, http) {
  const t = String(texto || "").trim();
  if (t.startsWith("{")) {
    try {
      const r = JSON.parse(t).retorno || {};
      if (Number(r.code) === 401 || /acesso negado/i.test(r.msg || "")) return { codigo: 401, texto: r.msg || "Acesso Negado!" };
    } catch {}
  }
  if (http === 401 || /acesso negado/i.test(t.slice(0, 300))) return { codigo: 401, texto: "Acesso Negado!" };
  return null;
}

function tagXml(xml, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}\\s*>`, "i").exec(xml || "");
  return m ? m[1].trim() : "";
}
function blocosXml(xml, tag) {
  return [...String(xml || "").matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}\\s*>`, "gi"))].map((m) => m[1]);
}
function valorIpm(s) {
  const t = String(s || "").trim();
  if (!t) return 0;
  // o manual usa vírgula como decimal ("1.234,56"); aceita também "1234.56"
  const n = t.includes(",") ? t.replace(/\./g, "").replace(",", ".") : t;
  return Number(n) || 0;
}

function decodificarRespostaIpm(bytes, contentType) {
  const cabeca = new TextDecoder("latin1").decode(bytes.slice(0, 200));
  const charset = (/charset=([\w-]+)/i.exec(contentType || "") || /encoding=["']([\w-]+)["']/i.exec(cabeca) || [])[1] || "utf-8";
  const rotulo = /8859-1|latin/i.test(charset) ? "windows-1252" : charset;
  try { return new TextDecoder(rotulo).decode(bytes); } catch { return new TextDecoder("utf-8").decode(bytes); }
}

function mensagensIpm(xml) {
  return blocosXml(xml, "mensagem").flatMap((b) => blocosXml(b, "codigo")).map((c) => {
    const m = /^\s*0*(\d+)\s*-\s*([\s\S]*)$/.exec(c);
    return m ? { codigo: Number(m[1]), texto: m[2].trim() } : { codigo: null, texto: c.trim() };
  });
}

function dicaErroIpm(codigo, texto, municipio = IPM_MUNICIPIO_PADRAO) {
  if (codigo === 401) return `A prefeitura recusou o login antes de olhar as notas. Confira, nesta ordem: (1) entre em ${municipio}.atende.net com o mesmo login e a mesma senha cadastrados aqui (login = CNPJ só com números, ou o campo “Login prefeitura” se a empresa entra com CPF); se não entrar, a senha está errada ou vencida; (2) no Autoatendimento, menu Empresa → “Emissão de NFS-e por WebService” → Acessar → marque “Liberar Acesso ao Usuário” e confirme (se já estava marcado, desmarque, confirme e marque de novo); (3) se trocou a senha do portal, atualize também aqui.`;
  if (codigo === 132) return "Usuário ou senha inválidos. O login é o CNPJ da empresa e a senha é a do portal da prefeitura (campo “Senha Prefeitura”).";
  if (codigo === 133) return "O usuário dessa empresa está desativado no portal da prefeitura.";
  if ([137, 138, 139].includes(codigo)) return "O webservice não está liberado para essa empresa. No Portal do Cidadão da prefeitura, abra o serviço “Emissão de NFS-e por WebService”, marque “Liberar Acesso ao Usuário” e confirme.";
  if ([134, 135, 4, 41, 111].includes(codigo)) return "A prefeitura não encontrou o cadastro econômico dessa empresa. Confira o número do cadastro econômico (inscrição municipal) nos dados da empresa.";
  if ([5, 207].includes(codigo)) return "Esse usuário não tem permissão para consultar as notas desse cadastro. Use o login da própria empresa e confira o cadastro econômico.";
  if (codigo === 144) return "O login precisa ter só números (o CNPJ sem pontos).";
  if (codigo === 6) return "A empresa está baixada no cadastro da prefeitura.";
  if (/senha|usu[áa]rio/i.test(texto || "")) return "Confira o CNPJ e a senha do portal da prefeitura.";
  return null;
}

// Lê os campos que interessam do XML completo da nota (layout 4.1 + tags do item 4.7 do manual).
function lerNotaIpm(xml) {
  const nf = tagXml(xml, "nf") || xml;
  const tomador = tagXml(xml, "tomador");
  const prestador = tagXml(xml, "prestador");
  const itens = blocosXml(xml, "item");
  const somaItens = (tag) => itens.reduce((s, it) => s + valorIpm(tagXml(it, tag)), 0);
  return {
    numero: tagXml(xml, "numero_nfse"),
    serie: tagXml(xml, "serie_nfse"),
    data: tagXml(xml, "data_nfse"),
    hora: tagXml(xml, "hora_nfse"),
    cancelada: tagXml(xml, "situacao_codigo_nfse") === "2" || /cancelad/i.test(tagXml(xml, "situacao_descricao_nfse")),
    situacao: tagXml(xml, "situacao_descricao_nfse"),
    valorTotal: valorIpm(tagXml(nf, "valor_total")),
    issRetido: somaItens("valor_issrf"),
    valorTributavel: somaItens("valor_tributavel"),
    servicos: [...new Set(itens.map((it) => tagXml(it, "codigo_item_lista_servico")).filter(Boolean))],
    prestadorCnpj: tagXml(prestador, "cpfcnpj"),
    tomadorCnpj: tagXml(tomador, "cpfcnpj"),
    tomadorNome: tagXml(tomador, "nome_razao_social"),
    codigoVerificador: tagXml(xml, "cod_verificador_autenticidade"),
    link: tagXml(xml, "link_nfse"),
  };
}

// Limite da IPM: "Limite de requisições (6) por segundo do serviço foi expirado" (código 000989).
// Espaçamos as consultas e, se mesmo assim o limite estourar, esperamos e tentamos de novo.
const IPM_INTERVALO_MS = 400;          // ~2,5 por segundo por chamada (o navegador consulta 2 empresas por vez)
const IPM_ESPERAS_LIMITE_MS = [1200, 2500, 4000];
function limiteIpm(texto) {
  const t = String(texto || "").slice(0, 400);
  return /limite de requisi/i.test(t) || /"code"\s*:\s*"?0*989"?/.test(t);
}
let _ultimaConsultaIpm = 0;
async function consultarNotaIpm(env, dados) {
  for (let tentativa = 0; ; tentativa++) {
    const falta = _ultimaConsultaIpm + IPM_INTERVALO_MS - Date.now();
    if (falta > 0) await esperar(falta);
    _ultimaConsultaIpm = Date.now();
    const r = await consultarNotaIpmUmaVez(env, dados);
    if (!limiteIpm(r.texto) || tentativa >= IPM_ESPERAS_LIMITE_MS.length) return { ...r, limite: limiteIpm(r.texto) };
    await esperar(IPM_ESPERAS_LIMITE_MS[tentativa]);
  }
}

async function consultarNotaIpmUmaVez(env, { url, login, senha, cadastro, serie, numero, cookie }) {
  const xmlPesquisa = `<?xml version="1.0" encoding="ISO-8859-1"?><nfse><pesquisa><numero>${numero}</numero><serie_nfse>${serie}</serie_nfse><cadastro>${cadastro}</cadastro></pesquisa></nfse>`;
  const form = new FormData();
  form.append("xml", new Blob([xmlPesquisa], { type: "text/xml" }), "consulta.xml");
  const headers = { Authorization: "Basic " + Buffer.from(`${login}:${senha}`, "utf8").toString("base64") };
  if (cookie) headers.Cookie = cookie;
  const resp = await fetch(url, { method: "POST", headers, body: form, signal: AbortSignal.timeout(25000) });
  const sessao = /PHPSESSID=[^;,\s]+/.exec(resp.headers.get("set-cookie") || "");
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const texto = decodificarRespostaIpm(bytes, resp.headers.get("content-type"));
  return { http: resp.status, cookie: sessao ? sessao[0] : cookie, texto, bytes };
}

// Página pública que o cliente abre pelo link do WhatsApp (sem login).
function paginaDownload(registro, token) {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const tamanho = (b) => (!b ? "" : b > 1048576 ? (b / 1048576).toFixed(1).replace(".", ",") + " MB" : Math.max(1, Math.round(b / 1024)) + " KB");
  const dataBR = (iso) => { try { return new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }); } catch { return ""; } };
  const icone = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>';
  const baixar = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>';
  const corpo = registro
    ? `<h1>Seus documentos</h1>
       ${registro.titulo ? `<p class="sub">${esc(registro.titulo)}</p>` : ""}
       <div class="lista">${registro.arquivos.map((a, i) => `
         <a class="arq" href="/d/${token}/${i}" download>
           <span class="ic">${icone}</span>
           <span class="nome"><b>${esc(a.nome)}</b><small>${tamanho(a.tamanho)}</small></span>
           <span class="bt">${baixar}<span>Baixar</span></span>
         </a>`).join("")}</div>
       <p class="val">Link disponível até ${esc(dataBR(registro.expiraEm))}.</p>`
    : `<h1>Link expirado</h1><p class="sub">Este link não está mais disponível. Peça um novo ao escritório.</p>`;
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>FZ CONT · Documentos</title><link rel="icon" href="/img/logo-mark.png">
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#F4F6FA;color:#232A4A;min-height:100vh;display:flex;align-items:flex-start;justify-content:center;padding:32px 16px}
.c{width:100%;max-width:520px;background:#fff;border:1.3px solid #E4E7F0;border-radius:18px;padding:26px 22px;box-shadow:0 10px 30px rgba(23,27,51,.08)}
.topo{display:flex;align-items:center;gap:10px;margin-bottom:20px;font-weight:800;letter-spacing:.02em}.topo img{width:34px;height:34px}
h1{font-size:21px;margin:0 0 4px}.sub{color:#5B6285;margin:0 0 18px;font-size:14px;line-height:1.5}
.lista{display:flex;flex-direction:column;gap:8px}
.arq{display:flex;align-items:center;gap:12px;padding:12px;border:1.3px solid #E4E7F0;border-radius:12px;text-decoration:none;color:inherit;transition:border-color .15s}
.arq:hover{border-color:#0B84C0}.ic{width:40px;height:40px;border-radius:10px;background:#FDEDED;color:#DC2626;display:flex;align-items:center;justify-content:center;flex-shrink:0}
.nome{flex:1;min-width:0}.nome b{display:block;font-size:14px;overflow-wrap:anywhere}.nome small{color:#8A90AE;font-size:12px}
.bt{display:flex;align-items:center;gap:6px;background:#0B84C0;color:#fff;font-weight:700;font-size:13px;padding:8px 12px;border-radius:9px;flex-shrink:0}
.val{color:#8A90AE;font-size:12.5px;margin:18px 0 0;text-align:center}
@media(max-width:420px){.bt span{display:none}}
</style></head><body><main class="c"><div class="topo"><img src="/img/logo-mark.png" alt="">FZ CONT</div>${corpo}</main></body></html>`;
}

// ---------------------------------------------------------------------------
// CANAL DO ROBÔ (Durable Object): o Agente fica conectado por WebSocket e o Prumo AVISA quando há
// pedido — sem o robô ficar perguntando. Conexão parada "hiberna" (não gasta tempo nem KV).
// O "online" sai da própria conexão (nada é gravado). Se o canal não estiver ligado no
// wrangler.toml, tudo continua funcionando como antes (o robô pergunta de tempos em tempos).
// ---------------------------------------------------------------------------
export class CanalRobo {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.pendentes = new Map(); }
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/conectar") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Esperava WebSocket.", { status: 426 });
      const roboId = request.headers.get("x-robo-id") || "";
      const instancia = request.headers.get("x-instancia") || "";
      const versao = request.headers.get("x-versao") || "";
      // o mesmo robô aberto em outro lugar (outra instância): a conexão antiga é encerrada — vale a mais nova
      for (const ws of this.ctx.getWebSockets(roboId)) {
        const a = ws.deserializeAttachment() || {};
        if (a.instancia !== instancia) { try { ws.send(JSON.stringify({ tipo: "outra_copia" })); ws.close(4001, "outra copia"); } catch {} }
      }
      const [cliente, servidor] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(servidor, [roboId]);
      servidor.serializeAttachment({ roboId, instancia, versao, desde: new Date().toISOString() });
      servidor.send(JSON.stringify({ tipo: "ola" }));
      return new Response(null, { status: 101, webSocket: cliente });
    }
    if (pathname === "/avisar" && request.method === "POST") {
      const { tipo = "tarefa" } = await request.json().catch(() => ({}));
      let avisados = 0;
      for (const ws of this.ctx.getWebSockets()) { try { ws.send(JSON.stringify({ tipo })); avisados++; } catch {} }
      return Response.json({ avisados });
    }
    // pedido da tela de emissão: vai ao robô pelo WebSocket e espera a resposta (as notas ficam no PC do robô)
    if (pathname === "/pedido" && request.method === "POST") {
      const corpo = await request.json().catch(() => ({}));
      const candidatos = this.ctx.getWebSockets().map((ws) => ({ ws, a: (() => { try { return ws.deserializeAttachment() || {}; } catch { return {}; } })() }))
        .filter((c) => versaoAoMenos(c.a.versao, ROBO_VERSAO_EMISSAO))
        .sort((x, y) => String(y.a.desde).localeCompare(String(x.a.desde)));
      if (!candidatos.length) return Response.json({ erro: "O robô do escritório está desligado (ou sem a versão " + ROBO_VERSAO_EMISSAO + " do Agente). Ligue o computador do robô e tente de novo.", semRobo: true }, { status: 503 });
      const id = crypto.randomUUID();
      const espera = new Promise((ok) => {
        const timer = setTimeout(() => { this.pendentes.delete(id); ok({ ok: false, erro: "O robô não respondeu a tempo. Tente de novo.", tempo: true }); }, EMISSAO_ESPERA_MS);
        this.pendentes.set(id, (r) => { clearTimeout(timer); ok(r); });
      });
      try { candidatos[0].ws.send(JSON.stringify({ tipo: "pedido", id, acao: corpo.acao, dados: corpo.dados || {}, usuario: corpo.usuario })); }
      catch { this.pendentes.delete(id); return Response.json({ erro: "Não consegui falar com o robô agora. Tente de novo." }, { status: 503 }); }
      const r = await espera;
      return Response.json(r.ok ? { dados: r.dados } : { erro: r.erro || "O robô recusou o pedido." }, { status: r.ok ? 200 : r.tempo ? 504 : 400 });
    }
    if (pathname === "/status") {
      const conexoes = this.ctx.getWebSockets().map((ws) => { try { return ws.deserializeAttachment(); } catch { return null; } }).filter(Boolean);
      return Response.json({ conexoes });
    }
    return new Response("Não encontrado.", { status: 404 });
  }
  // o robô não precisa mandar nada; "ping" de aplicação é respondido (os pings do protocolo nem acordam o objeto)
  async webSocketMessage(ws, msg) {
    if (msg === "ping") return ws.send("pong");
    let r = null;
    try { r = JSON.parse(typeof msg === "string" ? msg : new TextDecoder().decode(msg)); } catch { return; }
    if (r && r.tipo === "resposta" && this.pendentes.has(r.id)) { const fim = this.pendentes.get(r.id); this.pendentes.delete(r.id); fim(r); }
  }
  async webSocketClose(ws, code, reason) { try { ws.close(code === 1005 ? 1000 : code, reason); } catch {} }
  async webSocketError() {}
}
const canalRobo = (env) => (env.CANAL_ROBO ? env.CANAL_ROBO.get(env.CANAL_ROBO.idFromName("escritorio")) : null);
// avisa o(s) robô(s) conectado(s) que há algo para fazer — sem esperar a resposta
function avisarRobos(env, ctx, tipo = "tarefa") {
  const canal = canalRobo(env);
  if (!canal) return;
  const p = canal.fetch("https://canal/avisar", { method: "POST", body: JSON.stringify({ tipo }) }).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
}
// quem está conectado agora (null = canal desligado ou indisponível: usa o "visto" antigo)
async function conexoesDoCanal(env) {
  const canal = canalRobo(env);
  if (!canal) return null;
  try {
    const r = await canal.fetch("https://canal/status", { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return null;
    const { conexoes } = await r.json();
    return new Map((conexoes || []).map((c) => [c.roboId, c]));
  } catch { return null; }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      // ---------- CADASTRO PÚBLICO: só existe enquanto o sistema não tem nenhum usuário ----------
      // (primeiro acesso). Depois disso, contas novas só são criadas por quem já está logado
      // (menu Usuários) — antes qualquer pessoa na internet podia criar conta e ver os dados.
      if (pathname === "/api/auth/pode-cadastrar" && request.method === "GET") {
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        return json({ cadastroAberto: usuarios.length === 0 });
      }

      if (pathname === "/api/auth/cadastro" && request.method === "POST") {
        const existentes = (await env.SFC_KV.get("users", "json")) || [];
        if (existentes.length) {
          return json({ erro: "O cadastro pela tela de login está fechado. Peça a quem já usa o sistema para criar seu acesso no menu Usuários." }, 403);
        }
        const { username, password, nome, email } = await request.json();
        if (!username || !password || password.length < SENHA_MINIMA) {
          return json({ erro: "Usuário e senha (mín. 8 caracteres) são obrigatórios." }, 400);
        }
        if (!emailValido(email)) {
          return json({ erro: "Informe um e-mail válido." }, 400);
        }
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        if (usuarios.some((u) => u.username === username)) {
          return json({ erro: "Esse usuário já existe. Escolha outro nome de usuário." }, 400);
        }
        const { hash, salt } = await hashSenha(password);
        usuarios.push({ username, nome: nome || username, email, hash, salt, confirmado: false });
        await env.SFC_KV.put("users", JSON.stringify(usuarios));

        const token = crypto.randomUUID();
        await env.SFC_KV.put(`confirm:${token}`, JSON.stringify({ username }), {
          expirationTtl: CONFIRMACAO_TTL_SEGUNDOS,
        });
        try {
          await enviarEmailConfirmacao(env, url.origin, email, nome || username, token);
        } catch (err) {
          return json({ ok: true, emailFalhou: true, erroEmail: err.message });
        }
        return json({ ok: true, emailFalhou: false });
      }

      // ---------- REENVIAR CONFIRMAÇÃO (para contas antigas sem e-mail, ou links expirados) ----------
      if (pathname === "/api/auth/reenviar-confirmacao" && request.method === "POST") {
        const { username, email } = await request.json();
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        const usuario = usuarios.find((u) => u.username === username);
        if (!usuario) return json({ erro: "Usuário não encontrado." }, 404);
        if (usuario.confirmado) {
          return json({ erro: "Essa conta já está confirmada. Tente entrar normalmente." }, 400);
        }
        // Sem login, só dá para INFORMAR um e-mail em conta antiga que não tinha nenhum;
        // trocar o e-mail de uma conta pendente por aqui permitiria desviar o link de confirmação.
        if (email && !usuario.email) {
          if (!emailValido(email)) return json({ erro: "Informe um e-mail válido." }, 400);
          usuario.email = email;
          await env.SFC_KV.put("users", JSON.stringify(usuarios));
        }
        if (!usuario.email) {
          return json({ erro: "Informe um e-mail para receber o link de confirmação." }, 400);
        }
        const token = crypto.randomUUID();
        await env.SFC_KV.put(`confirm:${token}`, JSON.stringify({ username }), {
          expirationTtl: CONFIRMACAO_TTL_SEGUNDOS,
        });
        try {
          await enviarEmailConfirmacao(env, url.origin, usuario.email, usuario.nome || username, token);
        } catch (err) {
          return json({ ok: true, emailFalhou: true, erroEmail: err.message });
        }
        return json({ ok: true, emailFalhou: false });
      }

      // ---------- LOGIN ----------
      if (pathname === "/api/auth/login" && request.method === "POST") {
        const { username, password } = await request.json();
        const ip = request.headers.get("CF-Connecting-IP") || "local";
        const chaves = [`ip/${ip}`, `usuario/${String(username || "").toLowerCase().slice(0, 64)}`];
        const falhas = Math.max(...(await Promise.all(chaves.map((k) => tentativasLogin(k)))));
        if (falhas >= LOGIN_MAX_FALHAS) {
          return json({ erro: "Muitas tentativas de senha errada. Espere 15 minutos e tente de novo (ou use \"Esqueci a senha\")." }, 429);
        }
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        const usuario = usuarios.find((u) => u.username === username);
        if (!usuario || !(await conferirSenha(password, usuario.hash, usuario.salt))) {
          await Promise.all(chaves.map((k) => anotarTentativaLogin(k, ctx)));
          return json({ erro: "Usuário ou senha inválidos." }, 401);
        }
        await Promise.all(chaves.map((k) => limparTentativasLogin(k)));
        if (usuario.bloqueado) {
          return json({ erro: "Seu acesso está bloqueado. Fale com o responsável pelo sistema no escritório.", bloqueado: true }, 403);
        }
        if (!usuario.confirmado) {
          return json(
            {
              erro: "Sua conta ainda não foi confirmada por e-mail.",
              naoConfirmado: true,
              temEmail: !!usuario.email,
            },
            403
          );
        }
        const token = crypto.randomUUID();
        await gravarSessao(env, token, username);
        return new Response(JSON.stringify({ ok: true, nome: usuario.nome }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": cookieDeSessao(token, SESSION_COOKIE_SEGUNDOS),
          },
        });
      }

      if (pathname === "/api/auth/logout" && request.method === "POST") {
        const cookies = lerCookies(request);
        const token = cookies[SESSION_COOKIE];
        if (token) await env.SFC_KV.delete(`session:${token}`);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": cookieDeSessao("", 0),
          },
        });
      }

      if (pathname === "/api/session" && request.method === "GET") {
        const username = await usuarioLogado(request, env);
        return json({ logado: !!username, username });
      }

      if (pathname === "/api/auth/confirmar" && request.method === "GET") {
        const token = url.searchParams.get("token");
        const registro = token ? await env.SFC_KV.get(`confirm:${token}`, "json") : null;
        const paginaHtml = (titulo, mensagem, sucesso) => `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">
          <title>${titulo}</title>
          <style>body{font-family:system-ui,sans-serif;background:#f4f5fa;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
          .c{background:#fff;padding:36px;border-radius:16px;max-width:400px;text-align:center;box-shadow:0 12px 32px rgba(30,34,51,.14)}
          h1{font-size:18px;color:${sucesso ? "#16a34a" : "#dc2626"}}
          a{color:#4f46e5;font-weight:600;text-decoration:none}</style></head>
          <body><div class="c"><h1>${titulo}</h1><p>${mensagem}</p><a href="/">Ir para o login</a></div></body></html>`;

        if (!registro) {
          return new Response(paginaHtml("Link inválido ou expirado", "Peça um novo link na tela de login.", false), {
            headers: { "Content-Type": "text/html; charset=utf-8" },
            status: 400,
          });
        }
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        const usuario = usuarios.find((u) => u.username === registro.username);
        if (usuario) usuario.confirmado = true;
        await env.SFC_KV.put("users", JSON.stringify(usuarios));
        await env.SFC_KV.delete(`confirm:${token}`);
        return new Response(paginaHtml("E-mail confirmado! ✓", "Sua conta está liberada. Já pode fazer login normalmente.", true), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      // ---------- ESQUECI MINHA SENHA ----------
      // A resposta é sempre a mesma, exista ou não o usuário — assim ninguém usa esta tela
      // para descobrir quais logins/e-mails existem no sistema.
      if (pathname === "/api/auth/esqueci" && request.method === "POST") {
        const { identificador } = await request.json().catch(() => ({}));
        const id = String(identificador || "").trim().toLowerCase();
        const mensagem = "Se esse usuário ou e-mail estiver cadastrado, enviamos um link para criar uma nova senha. Confira o e-mail (e o spam). O link vale por 1 hora.";
        if (!id) return json({ erro: "Informe seu usuário ou e-mail." }, 400);
        // no máximo 3 pedidos a cada 15 min por pessoa e 8 por IP (cada pedido grava no KV e manda e-mail)
        const ipE = request.headers.get("CF-Connecting-IP") || "local";
        if ((await tentativasLogin(`esqueci/${id.slice(0, 80)}`)) >= 3 || (await tentativasLogin(`esqueci-ip/${ipE}`)) >= LOGIN_MAX_FALHAS) return json({ ok: true, mensagem });
        await Promise.all([anotarTentativaLogin(`esqueci/${id.slice(0, 80)}`, ctx), anotarTentativaLogin(`esqueci-ip/${ipE}`, ctx)]);
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        const usuario = usuarios.find((u) => String(u.username).toLowerCase() === id || String(u.email || "").toLowerCase() === id);
        try { await pedirRedefinicao(env, url.origin, usuario); } catch { /* falha de e-mail não muda a resposta */ }
        return json({ ok: true, mensagem });
      }

      if (pathname === "/api/auth/redefinir" && request.method === "GET") {
        const token = url.searchParams.get("token") || "";
        const reg = /^[a-f0-9]{48}$/.test(token) ? await env.SFC_KV.get(`redefinir:${token}`, "json") : null;
        return json({ valido: !!reg, usuario: reg ? reg.username : null });
      }

      if (pathname === "/api/auth/redefinir" && request.method === "POST") {
        const { token, senha } = await request.json().catch(() => ({}));
        const reg = /^[a-f0-9]{48}$/.test(String(token || "")) ? await env.SFC_KV.get(`redefinir:${token}`, "json") : null;
        if (!reg) return json({ erro: "Esse link expirou ou já foi usado. Peça um novo em “Esqueci minha senha”." }, 400);
        if (typeof senha !== "string" || senha.length < SENHA_MINIMA) return json({ erro: `A nova senha precisa ter pelo menos ${SENHA_MINIMA} caracteres.` }, 400);
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        const usuario = usuarios.find((u) => u.username === reg.username);
        if (!usuario || usuario.bloqueado) return json({ erro: "Não foi possível trocar a senha desse usuário. Fale com o responsável pelo sistema." }, 400);
        const { hash, salt } = await hashSenha(senha);
        Object.assign(usuario, { hash, salt, confirmado: true, senhaTrocadaEm: new Date().toISOString() }); // o link chegou no e-mail dele: e-mail confirmado
        await env.SFC_KV.put("users", JSON.stringify(usuarios));
        await env.SFC_KV.delete(`redefinir:${token}`);
        await encerrarSessoesDe(env, usuario.username); // quem estava logado com a senha antiga sai
        return json({ ok: true, usuario: usuario.username });
      }

      // ---------- LINK PÚBLICO DE DOWNLOAD (enviado ao cliente pelo WhatsApp) ----------
      // Não exige login: quem tem o link baixa SÓ os arquivos daquele envio, até a data de validade.
      if (pathname.startsWith("/d/") && request.method === "GET") {
        const partes = pathname.slice(3).split("/");
        const token = partes[0];
        const registro = /^[a-f0-9]{40,64}$/.test(token) ? await env.SFC_KV.get(`link:${token}`, "json") : null;
        const cabecalhosSeguros = {
          "Cache-Control": "no-store",
          "X-Robots-Tag": "noindex, nofollow",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        };
        if (!registro || (registro.expiraEm && Date.parse(registro.expiraEm) < Date.now())) {
          return new Response(paginaDownload(null), { status: 404, headers: { ...cabecalhosSeguros, "Content-Type": "text/html; charset=utf-8" } });
        }
        if (partes.length === 1 || partes[1] === "") {
          return new Response(paginaDownload(registro, token), { headers: { ...cabecalhosSeguros, "Content-Type": "text/html; charset=utf-8" } });
        }
        const indice = Number(partes[1]);
        const arquivo = Number.isInteger(indice) ? registro.arquivos[indice] : null;
        if (!arquivo) return new Response("Arquivo não encontrado.", { status: 404, headers: cabecalhosSeguros });
        const obj = await env.ANEXOS_R2.get(`anexos/${arquivo.id}`);
        if (!obj) return new Response("Esse arquivo não está mais disponível.", { status: 404, headers: cabecalhosSeguros });
        const headers = new Headers(cabecalhosSeguros);
        obj.writeHttpMetadata(headers);
        const nome = arquivo.nome || obj.customMetadata?.nome || "arquivo";
        const ascii = nome.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\w.\- ]+/g, "_");
        headers.set("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(nome)}`);
        return new Response(obj.body, { headers });
      }

      // ---------- AGENTE PRUMO (computador do escritório) — autenticado pela chave da máquina ----------
      if (pathname === "/api/robo/vincular" && request.method === "POST") {
        const { codigo, nome } = await request.json().catch(() => ({}));
        const cod = String(codigo || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
        const ipV = `vincular/${request.headers.get("CF-Connecting-IP") || "local"}`;
        if ((await tentativasLogin(ipV)) >= LOGIN_MAX_FALHAS) return json({ erro: "Muitas tentativas com código errado. Espere 15 minutos." }, 429);
        const reg = cod.length === 6 ? await env.SFC_KV.get(`robo-codigo:${cod}`, "json") : null;
        if (!reg) { await anotarTentativaLogin(ipV, ctx); return json({ erro: "Código inválido ou vencido. Gere um novo no Prumo (NFA-e → Robôs → Vincular computador)." }, 400); }
        await env.SFC_KV.delete(`robo-codigo:${cod}`); // código vale uma vez só
        const token = bufParaHex(crypto.getRandomValues(new Uint8Array(32)));
        const estado = await lerEstadoRobos(env);
        const robo = { id: crypto.randomUUID(), nome: String(nome || "Computador do escritório").slice(0, 60), tokenHash: await sha256Hex(token), criadoEm: new Date().toISOString(), criadoPor: reg.username, vistoEm: new Date().toISOString(), emitentesComSenha: [] };
        estado.robos.push(robo);
        await gravarEstadoRobos(env, estado);
        return json({ token, robo: roboPublico(robo) });
      }

      // Um pedido por ciclo: avisa que está vivo, conta quais senhas tem e recebe a próxima tarefa
      // conexão direta do Agente (WebSocket) — 1 leitura do KV por conexão, depois só avisos
      if (pathname === "/api/robo/conectar" && request.method === "GET") {
        const canal = canalRobo(env);
        if (!canal) return json({ erro: "Canal direto ainda não ligado no wrangler.toml (o robô continua perguntando)." }, 501);
        if (request.headers.get("Upgrade") !== "websocket") return json({ erro: "Esperava WebSocket." }, 426);
        const estado = await lerEstadoRobos(env);
        const robo = await roboDaRequisicao(request, env, estado);
        if (!robo) return json({ erro: "Este computador não está vinculado (ou foi desvinculado no Prumo).", desvinculado: true }, 401);
        const repasse = new Request("https://canal/conectar", request);
        repasse.headers.delete("Authorization"); // a chave do robô não vai para o canal
        repasse.headers.set("x-robo-id", robo.id);
        repasse.headers.set("x-instancia", String(url.searchParams.get("instancia") || "").slice(0, 40));
        repasse.headers.set("x-versao", String(url.searchParams.get("versao") || "").slice(0, 20));
        return canal.fetch(repasse);
      }

      if (pathname === "/api/robo/ciclo" && request.method === "POST") {
        const estado = await lerEstadoRobos(env);
        const robo = await roboDaRequisicao(request, env, estado);
        if (!robo) return json({ erro: "Este computador não está vinculado (ou foi desvinculado no Prumo).", desvinculado: true }, 401);
        const corpo = await request.json().catch(() => ({}));
        let mudou = marcarTarefasPresas(estado);
        const agora = Date.now();
        const senhas = Array.isArray(corpo.emitentesComSenha) ? corpo.emitentesComSenha.filter((x) => typeof x === "string").slice(0, 50).sort() : robo.emitentesComSenha || [];
        // Economia de gravações (o KV grátis grava só 1.000 vezes/dia): o "visto" é gravado no máximo a cada 10 min.
        // Mudança de versão/senhas grava na hora, mas no máximo a cada 2 min — se o Agente estiver aberto DUAS vezes
        // (ex.: uma cópia antiga que abriu com o Windows + a nova), as duas se alternariam e gravariam a cada pergunta.
        const idadeVisto = robo.vistoEm ? agora - Date.parse(robo.vistoEm) : Infinity;
        const instancia = String(corpo.instancia || "").slice(0, 40) || null;
        // o Agente que acabou de abrir ("inicio") assume o vínculo; outra cópia ainda rodando (inclusive versão antiga,
        // que não manda "instancia") fica sem tarefas e sem gravar enquanto a nova estiver ativa
        const assume = !!(corpo.inicio && instancia);
        const outraCopia = !assume && !!(robo.instancia && instancia !== robo.instancia && idadeVisto < ROBO_VISTO_GRAVA_MS + 5 * 60 * 1000);
        // certificados A1 guardados no computador do robô (só CNPJ, nome e validade) — robô antigo não manda: mantém o que havia
        const certs = certificadosLimpos(corpo.certificados) || robo.certificados || [];
        const dadosMudaram = JSON.stringify(senhas) !== JSON.stringify(robo.emitentesComSenha || []) || (String(corpo.versao || "").slice(0, 20) || null) !== robo.versao ||
          JSON.stringify(certs) !== JSON.stringify(robo.certificados || []);
        if (outraCopia) {
          // não mexe nos dados da cópia ativa; só registra o aviso (no máximo 1 gravação a cada 30 min)
          if (!robo.duasCopiasEm || agora - Date.parse(robo.duasCopiasEm) > 30 * 60 * 1000) { robo.duasCopiasEm = new Date().toISOString(); mudou = true; }
        } else if (assume || (idadeVisto > ROBO_VISTO_GRAVA_MS && !corpo.conectado) || (dadosMudaram && (corpo.mudou || idadeVisto > 2 * 60 * 1000))) {
          // (conectado pelo canal direto: o "online" vem da conexão — o "visto" não precisa ser gravado)
          Object.assign(robo, { vistoEm: new Date().toISOString(), emitentesComSenha: senhas, versao: String(corpo.versao || "").slice(0, 20) || null, instancia, certificados: certs });
          mudou = true;
        }
        let tarefa = null;
        const ocupado = estado.tarefas.some((t) => t.status === "em_andamento" && t.roboId === robo.id);
        if (!ocupado && corpo.livre !== false && !outraCopia) {
          const sabeConsultar = versaoAoMenos(corpo.versao, ROBO_VERSAO_CONSULTA);
          const sabeNacional = versaoAoMenos(corpo.versao, ROBO_VERSAO_NFSE_NACIONAL);
          const pode = (t) => t.status === "pendente" && (t.modo !== "consultar" || sabeConsultar) &&
            (t.tipo !== "nfse_nacional" || (sabeNacional && certificadoServe(certs, t.dados && t.dados.cnpj)));
          // NFA-e primeiro: uma busca grande de NFS-e não pode atrasar a emissão de uma nota
          tarefa = estado.tarefas.find((t) => t.tipo !== "nfse_nacional" && pode(t)) || estado.tarefas.find(pode);
          if (tarefa) { Object.assign(tarefa, { status: "em_andamento", roboId: robo.id, roboNome: robo.nome, iniciadoEm: new Date().toISOString() }); mudou = true; }
        }
        if (mudou) await gravarEstadoRobos(env, estado);
        let emitentes = undefined;
        if (corpo.querEmitentes || tarefa) {
          const cad = (await env.KV_EMPRESAS.get("nfae_cadastros", "json")) || {};
          emitentes = (cad.emitentes || []).map(({ id, nome, usuario }) => ({ id, nome, usuario }));
        }
        if (outraCopia) return json({ tarefa: null, duasCopias: true, emitentesVersao: estado.emitentesVersao || 0 });
        return json({ tarefa: tarefa ? { id: tarefa.id, tipo: tarefa.modo === "consultar" ? "nfae_consulta" : tarefa.tipo, dados: tarefa.dados, criadoEm: tarefa.criadoEm, tentativaEm: tarefa.tentativaEm || null } : null, emitentes, emitentesVersao: estado.emitentesVersao || 0, pendentes: estado.tarefas.filter((t) => t.status === "pendente").length });
      }

      // Resultado da tarefa (com PDF/XML/print da tela) — arquivos vão para o R2
      if (pathname === "/api/robo/resultado" && request.method === "POST") {
        const estado = await lerEstadoRobos(env);
        const robo = await roboDaRequisicao(request, env, estado);
        if (!robo) return json({ erro: "Não vinculado.", desvinculado: true }, 401);
        const corpo = await request.json().catch(() => ({}));
        const t = estado.tarefas.find((x) => x.id === corpo.tarefaId);
        if (!t || t.roboId !== robo.id) return json({ erro: "Tarefa não encontrada para este computador." }, 404);
        const arquivos = [];
        for (const a of (Array.isArray(corpo.arquivos) ? corpo.arquivos : []).slice(0, 6)) {
          const nome = String(a.nome || "arquivo").replace(/[^\w.\- ]+/g, "_").slice(0, 80);
          if (!a.base64 || a.base64.length > 14 * 1024 * 1024) continue;
          await env.ANEXOS_R2.put(`robo/${t.id}/${nome}`, Buffer.from(a.base64, "base64"), { httpMetadata: { contentType: String(a.tipo || "application/octet-stream") }, customMetadata: { nome } });
          arquivos.push({ nome, tipo: String(a.tipo || "") });
        }
        const ok = corpo.status === "concluida";
        if (t.tipo === "nfse_nacional" && corpo.resumo && typeof corpo.resumo === "object") {
          const n = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : 0);
          const r = corpo.resumo;
          t.resumo = { emitidas: n(r.emitidas), canceladas: n(r.canceladas), valor: n(r.valor), issRetido: n(r.issRetido), ultimoNsu: n(r.ultimoNsu), zip: r.zip ? String(r.zip).replace(/[^\w.\- ]+/g, "_").slice(0, 80) : null };
        }
        // cancelada no Prumo enquanto o robô trabalhava: continua cancelada, a não ser que a nota tenha SAÍDO
        const jaCancelada = t.status === "cancelada";
        Object.assign(t, {
          // numa consulta, "não achei" volta para "conferir" (nunca vira "erro", que sugere emitir de novo)
          status: ok ? "concluida" : jaCancelada || corpo.status === "cancelada" ? "cancelada" : corpo.status === "conferir" || t.modo === "consultar" ? "conferir" : "erro",
          mensagem: (ok && jaCancelada ? "Atenção: foi cancelada no Prumo, mas o robô já tinha emitido a nota. " : "") +
            String(corpo.mensagem || (ok ? "Concluída." : "Falhou.")).slice(0, 1500),
          numeroNota: corpo.numeroNota ? String(corpo.numeroNota).slice(0, 30) : t.numeroNota || null,
          arquivos: [...(t.arquivos || []), ...arquivos],
          finalizadoEm: new Date().toISOString(),
        });
        robo.vistoEm = new Date().toISOString();
        await gravarEstadoRobos(env, estado);
        return json({ ok: true });
      }

      // backup do banco de emissão do robô (a cada 4 h com novidade; fica no R2, os mais recentes)
      if (pathname === "/api/robo/backup" && request.method === "POST") {
        const estado = await lerEstadoRobos(env);
        const robo = await roboDaRequisicao(request, env, estado);
        if (!robo) return json({ erro: "Não vinculado.", desvinculado: true }, 401);
        const { nome, base64 } = await request.json().catch(() => ({}));
        if (!/^emissao-\d{4}-\d{2}-\d{2}(-\d{4})?\.json\.gz$/.test(String(nome || "")) || !base64) return json({ erro: "Backup inválido." }, 400);
        const prefixo = `backup-robo/${robo.id}/`;
        await env.ANEXOS_R2.put(prefixo + nome, Buffer.from(base64, "base64"), { httpMetadata: { contentType: "application/gzip" }, customMetadata: { nome } });
        if (env.ANEXOS_R2.list) {
          const lista = await env.ANEXOS_R2.list({ prefix: prefixo }).catch(() => null);
          const chaves = ((lista && lista.objects) || []).map((o) => o.key).sort();
          await Promise.all(chaves.slice(0, Math.max(0, chaves.length - ROBO_BACKUPS_GUARDADOS)).map((k) => env.ANEXOS_R2.delete(k).catch(() => {})));
        }
        return json({ ok: true });
      }

      if (pathname === "/api/robo/situacao" && request.method === "POST") {
        const estado = await lerEstadoRobos(env);
        const robo = await roboDaRequisicao(request, env, estado);
        if (!robo) return json({ erro: "Não vinculado.", desvinculado: true }, 401);
        const corpo = await request.json().catch(() => ({}));
        const t = estado.tarefas.find((x) => x.id === corpo.tarefaId);
        if (!t || t.roboId !== robo.id) return json({ erro: "Tarefa não encontrada para este computador." }, 404);
        return json({ status: t.status });
      }

      // A partir daqui, tudo exige login
      const username = await usuarioLogado(request, env);
      if (!username) return json({ erro: "Não autenticado." }, 401);

      // ---------- USUÁRIOS (adicionar novo funcionário) ----------
      if (pathname === "/api/users" && request.method === "GET") {
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        return json({ usuarios: usuarios.map((u) => ({ username: u.username, nome: u.nome, email: u.email, confirmado: !!u.confirmado, bloqueado: !!u.bloqueado, bloqueadoEm: u.bloqueadoEm || null, voce: u.username === username })) });
      }

      // ---------- BLOQUEAR / DESBLOQUEAR USUÁRIO ----------
      if (pathname === "/api/users/bloqueio" && request.method === "POST") {
        const { username: alvo, bloquear } = await request.json().catch(() => ({}));
        if (alvo === username) return json({ erro: "Você não pode bloquear o seu próprio acesso." }, 400);
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        const usuario = usuarios.find((u) => u.username === alvo);
        if (!usuario) return json({ erro: "Usuário não encontrado." }, 404);
        if (bloquear) {
          Object.assign(usuario, { bloqueado: true, bloqueadoEm: new Date().toISOString(), bloqueadoPor: username });
        } else {
          delete usuario.bloqueado; delete usuario.bloqueadoEm; delete usuario.bloqueadoPor;
        }
        await env.SFC_KV.put("users", JSON.stringify(usuarios));
        if (bloquear) await encerrarSessoesDe(env, alvo); // sai na hora de todos os aparelhos
        return json({ ok: true, bloqueado: !!bloquear });
      }

      // ---------- ENVIAR LINK DE NOVA SENHA PARA OUTRO USUÁRIO ----------
      if (pathname === "/api/users/enviar-redefinicao" && request.method === "POST") {
        const { username: alvo } = await request.json().catch(() => ({}));
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        const usuario = usuarios.find((u) => u.username === alvo);
        if (!usuario) return json({ erro: "Usuário não encontrado." }, 404);
        if (usuario.bloqueado) return json({ erro: "Esse usuário está bloqueado. Desbloqueie antes de enviar o link." }, 400);
        if (!usuario.email) return json({ erro: "Esse usuário não tem e-mail cadastrado." }, 400);
        try {
          const r = await pedirRedefinicao(env, url.origin, usuario);
          if (r.aguarde) return json({ erro: "Um link acabou de ser enviado para esse usuário. Espere 2 minutos para mandar outro." }, 429);
        } catch (err) {
          return json({ erro: "Não consegui enviar o e-mail: " + err.message }, 500);
        }
        return json({ ok: true, email: usuario.email });
      }

      // ---------- TROCAR A PRÓPRIA SENHA ----------
      if (pathname === "/api/users/minha-senha" && request.method === "POST") {
        const { atual, nova } = await request.json().catch(() => ({}));
        if (typeof nova !== "string" || nova.length < SENHA_MINIMA) return json({ erro: `A nova senha precisa ter pelo menos ${SENHA_MINIMA} caracteres.` }, 400);
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        const usuario = usuarios.find((u) => u.username === username);
        if (!usuario || !(await conferirSenha(String(atual || ""), usuario.hash, usuario.salt))) return json({ erro: "A senha atual não confere." }, 400);
        const { hash, salt } = await hashSenha(nova);
        Object.assign(usuario, { hash, salt, senhaTrocadaEm: new Date().toISOString() });
        await env.SFC_KV.put("users", JSON.stringify(usuarios));
        await encerrarSessoesDe(env, username, lerCookies(request)[SESSION_COOKIE]); // derruba os outros aparelhos, mantém este
        return json({ ok: true });
      }

      if (pathname === "/api/users" && request.method === "POST") {
        const { username: novoUser, password, nome, email } = await request.json();
        if (!novoUser || !password || password.length < SENHA_MINIMA) {
          return json({ erro: "Usuário e senha (mín. 8 caracteres) são obrigatórios." }, 400);
        }
        if (!emailValido(email)) {
          return json({ erro: "Informe um e-mail válido." }, 400);
        }
        const usuarios = (await env.SFC_KV.get("users", "json")) || [];
        if (usuarios.some((u) => u.username === novoUser)) {
          return json({ erro: "Esse usuário já existe." }, 400);
        }
        const { hash, salt } = await hashSenha(password);
        usuarios.push({ username: novoUser, nome: nome || novoUser, email, hash, salt, confirmado: false });
        await env.SFC_KV.put("users", JSON.stringify(usuarios));

        const token = crypto.randomUUID();
        await env.SFC_KV.put(`confirm:${token}`, JSON.stringify({ username: novoUser }), {
          expirationTtl: CONFIRMACAO_TTL_SEGUNDOS,
        });
        try {
          await enviarEmailConfirmacao(env, url.origin, email, nome || novoUser, token);
        } catch (err) {
          return json({ ok: true, emailFalhou: true, erroEmail: err.message });
        }
        return json({ ok: true, emailFalhou: false });
      }

      // ---------- INTEGRACONTADOR (SERPRO): status, certificado, SITFIS, CND ----------
      if (pathname === "/api/integracontador/status" && request.method === "GET") {
        return json({
          certificadoConfigurado: !!env.SERPRO_CERT,
          sitfisConfigurado: !!(env.SERPRO_CONSUMER_KEY && env.SERPRO_CONSUMER_SECRET && env.SERPRO_CONTRATANTE_CNPJ),
          cndConfigurado: !!(env.CND_CONSUMER_KEY && env.CND_CONSUMER_SECRET),
        });
      }

      if (pathname === "/api/integracontador/testar-credenciais-cf" && request.method === "GET") {
        if (!env.CF_API_TOKEN) return json({ ok: false, erro: "Secret CF_API_TOKEN não está configurado no Worker." });
        if (!env.CF_ACCOUNT_ID) return json({ ok: false, erro: "Secret CF_ACCOUNT_ID não está configurado no Worker." });

        // 1) O token em si é válido?
        const verif = await fetch("https://api.cloudflare.com/client/v4/user/tokens/verify", {
          headers: { Authorization: `Bearer ${env.CF_API_TOKEN}` },
        });
        const verifJson = await verif.json().catch(() => ({}));
        if (!verif.ok || !verifJson.success) {
          return json({
            ok: false,
            erro: "O CF_API_TOKEN é inválido, expirou ou foi digitado errado (talvez com espaço sobrando). Gere um novo token e cadastre de novo.",
            detalhe: JSON.stringify(verifJson.errors || verifJson).slice(0, 300),
          });
        }

        // 2) O token enxerga essa conta e tem permissão de certificados?
        const lista = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/mtls_certificates`, {
          headers: { Authorization: `Bearer ${env.CF_API_TOKEN}` },
        });
        const listaJson = await lista.json().catch(() => ({}));
        if (!lista.ok || !listaJson.success) {
          return json({
            ok: false,
            erro:
              "O token é válido, mas não conseguiu acessar os certificados desta conta. Causas comuns: (a) falta a permissão 'Account → SSL and Certificates → Edit' no token, ou (b) o CF_ACCOUNT_ID não é o ID da conta correta.",
            detalhe: JSON.stringify(listaJson.errors || listaJson).slice(0, 300),
          });
        }

        return json({ ok: true, mensagem: "Token e Account ID estão corretos e com a permissão necessária. Pode subir o certificado." });
      }

      if (pathname === "/api/integracontador/certificado" && request.method === "POST") {
        const { certPem, keyPem, nome } = await request.json();
        if (!certPem || !keyPem) return json({ erro: "Certificado ou chave privada ausente." }, 400);
        if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) {
          return json({ erro: "Configure os secrets CF_API_TOKEN e CF_ACCOUNT_ID antes de subir o certificado." }, 500);
        }
        const resp = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/mtls_certificates`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ certificates: certPem, private_key: keyPem, name: nome || "serpro-integracontador", ca: false }),
        });
        const dados = await resp.json().catch(() => ({}));
        if (!resp.ok || !dados.success) {
          const codigos = (dados.errors || []).map((e) => e.code);
          if (codigos.includes(10000)) {
            return json({
              erro:
                "A Cloudflare recusou por falta de autenticação (erro 10000). Isso é do CF_API_TOKEN / CF_ACCOUNT_ID, não do seu certificado. " +
                "Clique em 'Testar credenciais Cloudflare' na página para descobrir qual dos dois está errado.",
            }, 400);
          }
          return json({ erro: "Cloudflare recusou o certificado: " + JSON.stringify(dados.errors || dados) }, 400);
        }
        return json({ ok: true, certificateId: dados.result.id });
      }

      if (pathname === "/api/integracontador/sitfis" && request.method === "POST") {
        const { cnpj, nomeEmpresa, protocolo } = await request.json().catch(() => ({}));
        if (!cnpj || !cnpjValido(limparNumeroDoc(cnpj))) {
          return json({ ok: false, etapa: "validacao", erro: cnpj ? "CNPJ inválido (confira os dígitos no cadastro da empresa)." : "CNPJ é obrigatório." }, 400);
        }
        try {
          const resultado = await buscarRelatorioSitfis(env, cnpj, { protocolo });
          if (resultado.ok) {
            try {
              await salvarRelatorioIntegraContador(env, { servico: "sitfis", cnpj, nomeEmpresa, bytesBase64: resultado.pdfBase64 });
            } catch (e) {
              resultado.avisoSalvar = "Baixou, mas não consegui guardar em 'Relatórios salvos': " + (e && e.message ? e.message : e);
            }
          }
          return json(resultado, resultado.ok ? 200 : resultado.processando ? 202 : 502);
        } catch (err) {
          return json({ ok: false, etapa: err.etapa || "interno", erro: err.message, dica: err.dica || null }, 500);
        }
      }

      if (pathname === "/api/integracontador/cnd" && request.method === "POST") {
        const { cnpj, nomeEmpresa } = await request.json().catch(() => ({}));
        if (!cnpj || !cnpjValido(limparNumeroDoc(cnpj))) {
          return json({ ok: false, etapa: "validacao", erro: cnpj ? "CNPJ inválido (confira os dígitos no cadastro da empresa)." : "CNPJ é obrigatório." }, 400);
        }
        try {
          const resultado = await buscarCnd(env, cnpj);
          if (resultado.ok) {
            try {
              await salvarRelatorioIntegraContador(env, { servico: "cnd", cnpj, nomeEmpresa, bytesBase64: resultado.pdfBase64 });
            } catch (e) {
              resultado.avisoSalvar = "Baixou, mas não consegui guardar em 'Relatórios salvos': " + (e && e.message ? e.message : e);
            }
          }
          return json(resultado, resultado.ok ? 200 : 502);
        } catch (err) {
          return json({ ok: false, etapa: err.etapa || "interno", erro: err.message, dica: err.dica || null }, 500);
        }
      }

      if (pathname === "/api/integracontador/relatorios" && request.method === "GET") {
        const indice = (await env.KV_EMPRESAS.get("integracontador_relatorios", "json")) || {};
        return json({ relatorios: indice });
      }

      if (pathname.startsWith("/api/integracontador/arquivo/") && request.method === "GET") {
        const partes = pathname.replace("/api/integracontador/arquivo/", "").split("/");
        const servico = partes[0];
        const cnpjLimpo = limparNumeroDoc(partes[1] || "");
        const obj = await env.ANEXOS_R2.get(`integracontador/${servico}/${cnpjLimpo}.pdf`);
        if (!obj) return json({ erro: "Esse relatório ainda não foi baixado pra essa empresa." }, 404);
        const headers = new Headers();
        obj.writeHttpMetadata(headers);
        headers.set("etag", obj.httpEtag);
        const nome = obj.customMetadata?.nome || cnpjLimpo;
        headers.set("Content-Disposition", `attachment; filename="${encodeURIComponent(servico.toUpperCase())}-${encodeURIComponent(nome)}.pdf"`);
        return new Response(obj.body, { headers });
      }

      if (pathname.startsWith("/api/integracontador/arquivo/") && request.method === "DELETE") {
        const partes = pathname.replace("/api/integracontador/arquivo/", "").split("/");
        const servico = partes[0];
        const cnpjLimpo = limparNumeroDoc(partes[1] || "");
        await env.ANEXOS_R2.delete(`integracontador/${servico}/${cnpjLimpo}.pdf`);
        const indice = (await env.KV_EMPRESAS.get("integracontador_relatorios", "json")) || {};
        if (indice[cnpjLimpo]) {
          delete indice[cnpjLimpo][servico];
          await env.KV_EMPRESAS.put("integracontador_relatorios", JSON.stringify(indice));
        }
        return json({ ok: true });
      }

      // ---------- CONSULTA PÚBLICA DE CNPJ (Simples Nacional / MEI) — sem certificado, com cache e fontes de reserva ----------
      if (pathname === "/api/consulta-cnpj" && request.method === "GET") {
        const cnpj = limparNumeroDoc(url.searchParams.get("cnpj") || "");
        if (cnpj.length !== 14) return json({ erro: "CNPJ inválido: precisa ter 14 dígitos." }, 400);
        if (!cnpjValido(cnpj)) {
          return json({ erro: "CNPJ inválido: os dígitos verificadores não conferem. Confira o cadastro da empresa." }, 400);
        }
        const resultado = await consultarCnpjPublico(env, cnpj);
        if (!resultado.ok) return json({ erro: resultado.erro }, resultado.status);
        const { ok, status, ...dados } = resultado;
        return json(dados);
      }

      // dados cadastrais (endereço, IE quando disponível) para o cadastro de cliente da NFA-e
      if (pathname === "/api/consulta-cnpj/cadastro" && request.method === "GET") {
        const cnpj = limparNumeroDoc(url.searchParams.get("cnpj") || "");
        if (cnpj.length !== 14 || !cnpjValido(cnpj)) return json({ erro: "CNPJ inválido: confira os 14 números." }, 400);
        const r = await consultarCnpjCadastro(cnpj);
        if (!r.ok) return json({ erro: r.erro }, r.status);
        const { ok, status, ...dados } = r;
        return json(dados);
      }

      // ---------- DADOS PRINCIPAIS (grupos/empresas/checklist/parcelamentos) ----------
      if (pathname === "/api/data" && request.method === "GET") {
        await migrarSeNecessario(env);
        const estado = await lerDadosCompletos(env);
        return json(estado);
      }

      if (pathname === "/api/data" && request.method === "POST") {
        const body = await request.json().catch(() => null);
        if (!body || !Array.isArray(body.grupos) || !body.grupos.every((g) => g && typeof g.nome === "string" && Array.isArray(g.empresas))) {
          return json({ erro: "Dados inválidos: nada foi gravado." }, 400);
        }
        const atual = await revAtual(env);
        if (!Number.isInteger(body.rev)) {
          // tela aberta antes desta atualização do Prumo: não deixa gravar por cima sem saber o que mudou
          return json({ erro: "O Prumo foi atualizado. Recarregue a página (Ctrl+F5) antes de salvar.", conflito: true, rev: atual, desatualizada: true }, 409);
        }
        if (body.rev !== atual) {
          return json({ erro: "Outra aba ou pessoa salvou a lista enquanto você editava.", conflito: true, rev: atual }, 409);
        }
        const gravado = await gravarDadosCompletos(env, { ...body, rev: atual + 1 });
        return json({ ok: true, salvoEm: new Date().toISOString(), rev: gravado.rev || 0 });
      }

      // ---------- NOVA LISTA (reset mensal) ----------
      // Mantém nome + dados de acesso de cada empresa (cnpj, senhas, etc), mas zera status,
      // checkboxes, comentários e a LISTA de anexos (os arquivos em si continuam no R2, caso
      // algum período salvo ainda precise deles — use a lixeira em cada anexo pra apagar de vez).
      if (pathname === "/api/reset" && request.method === "POST") {
        const estado = await lerDadosCompletos(env);
        // 1) Cópia automática da lista atual em "Abrir período" (dá para voltar se clicar sem querer).
        const mes = /^\d{4}-\d{2}$/.test(estado.mesTrabalho || "") ? estado.mesTrabalho : null;
        const hoje = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10); // horário de Brasília
        const nomeCopia = `${mes ? `${mes.slice(5)}-${mes.slice(0, 4)}` : `${hoje.slice(8)}-${hoje.slice(5, 7)}-${hoje.slice(0, 4)}`} (antes da nova lista)`;
        await guardarCopiaAutomatica(env, estado, nomeCopia);
        // 2) Zera tudo o que é do mês e mantém o cadastro (CNPJ, senhas, e-mail, WhatsApp, sócios,
        //    município, histórico de NFS-e por mês...).
        const novosGrupos = estado.grupos.map((g) => ({
          nome: g.nome,
          empresas: g.empresas.map(({ das, ...e }) => ({
            ...e,
            status: "SEM",
            nfs: false,
            nfe: false,
            nfc: false,
            fechado: false,
            semMovimento: false,
            comentarios: [],
            anexos: [],
          })),
        }));
        // 3) O mês de trabalho avança um mês (era "11/2026" -> passa a "12/2026").
        let proximo;
        if (mes) { const [a, m] = mes.split("-").map(Number); proximo = m === 12 ? `${a + 1}-01` : `${a}-${String(m + 1).padStart(2, "0")}`; }
        await gravarDadosCompletos(env, { grupos: novosGrupos, checklist: estado.checklist, parcelamentos: estado.parcelamentos, ...(proximo ? { mesTrabalho: proximo } : {}), rev: estado.rev + 1 });
        return json({ ok: true, copia: nomeCopia, mesTrabalho: proximo || null, rev: estado.rev + 1 });
      }

      // ---------- PERÍODOS NOMEADOS (ex: "07-2026") — salvar e restaurar arquivos de períodos ----------
      if (pathname === "/api/periodos" && request.method === "GET") {
        const indice = (await env.KV_EMPRESAS.get("periodos_index", "json")) || [];
        return json({ periodos: indice });
      }

      if (pathname === "/api/periodos" && request.method === "POST") {
        const { nome } = await request.json();
        const nomeLimpo = String(nome || "").replace(/[:\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
        if (!nomeLimpo) return json({ erro: "Informe um nome para o período (ex: 07-2026)." }, 400);

        const estadoAtual = await lerDadosCompletos(env);
        await gravarDadosCompletos(env, estadoAtual, `periodo:${nomeLimpo}:`);

        const indice = (await env.KV_EMPRESAS.get("periodos_index", "json")) || [];
        const semEsse = indice.filter((p) => p.nome !== nomeLimpo);
        semEsse.unshift({ nome: nomeLimpo, criadoEm: new Date().toISOString() });
        await env.KV_EMPRESAS.put("periodos_index", JSON.stringify(semEsse));
        return json({ ok: true });
      }

      if (pathname === "/api/periodos/importar" && request.method === "POST") {
        const { nome } = await request.json();
        const nomeLimpo = (nome || "").trim();
        const existe = await env.KV_EMPRESAS.get(`periodo:${nomeLimpo}:dados`);
        if (!existe) return json({ erro: `Período "${nomeLimpo}" não encontrado.` }, 404);

        const estadoDoPeriodo = await lerDadosCompletos(env, `periodo:${nomeLimpo}:`);
        // cópia automática da lista atual antes de substituir (dá para voltar se abrir o período errado)
        const atual = await lerDadosCompletos(env);
        const agoraBr = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
        const nomeCopia = `${agoraBr.slice(8, 10)}-${agoraBr.slice(5, 7)}-${agoraBr.slice(0, 4)} ${agoraBr.slice(11, 13)}h${agoraBr.slice(14, 16)} (antes de abrir ${nomeLimpo})`.slice(0, 90);
        await guardarCopiaAutomatica(env, atual, nomeCopia);
        await gravarDadosCompletos(env, { ...estadoDoPeriodo, rev: atual.rev + 1 });
        return json({ ok: true, copia: nomeCopia });
      }

      if (pathname.startsWith("/api/periodos/") && request.method === "DELETE") {
        const nomeLimpo = decodeURIComponent(pathname.replace("/api/periodos/", ""));
        await env.KV_EMPRESAS.delete(`periodo:${nomeLimpo}:dados`);
        await env.KV_EMPRESAS.delete(`periodo:${nomeLimpo}:parcelamentos`);
        await env.KV_COMENTARIOS.delete(`periodo:${nomeLimpo}:checklist`);
        await env.KV_COMENTARIOS.delete(`periodo:${nomeLimpo}:comentariosEmpresas`);
        await env.KV_COMENTARIOS.delete(`periodo:${nomeLimpo}:comentariosParcelamentos`);
        const indice = (await env.KV_EMPRESAS.get("periodos_index", "json")) || [];
        await env.KV_EMPRESAS.put("periodos_index", JSON.stringify(indice.filter((p) => p.nome !== nomeLimpo)));
        return json({ ok: true });
      }

      // ---------- ENVIO DE E-MAIL (via Gmail, usando conexão TCP direta) ----------
      if (pathname === "/api/email" && request.method === "POST") {
        const { destinatario, assunto, mensagem, anexoIds, html, remetenteNome } = await request.json();
        if (!destinatario || !assunto) {
          return json({ erro: "Destinatário e assunto são obrigatórios." }, 400);
        }
        // O campo de e-mail da empresa pode ter vários endereços ("a@x.com, b@y.com").
        // O SMTP precisa recebê-los como lista, não como uma string única.
        const listaDestinatarios = String(destinatario)
          .split(/[,;\s]+/)
          .map((e) => e.trim())
          .filter(Boolean);
        if (!listaDestinatarios.length) {
          return json({ erro: "Nenhum e-mail válido informado." }, 400);
        }
        const invalidos = listaDestinatarios.filter((e) => !emailValido(e));
        if (invalidos.length) {
          return json({ erro: `E-mail(s) em formato inválido: ${invalidos.join(", ")}` }, 400);
        }
        if (!env.GMAIL_USER || !env.GMAIL_APP_PASSWORD) {
          return json(
            { erro: "E-mail não configurado. Rode: wrangler secret put GMAIL_USER / GMAIL_APP_PASSWORD" },
            500
          );
        }

        const attachments = [];
        let tamanhoTotal = 0;
        for (const id of anexoIds || []) {
          const obj = await env.ANEXOS_R2.get(`anexos/${id}`);
          if (!obj) continue;
          const bytes = await obj.arrayBuffer();
          tamanhoTotal += bytes.byteLength;
          if (tamanhoTotal > 20 * 1024 * 1024) {
            return json({ erro: "Os anexos somados passam de 20MB — o Gmail não aceita e-mails tão grandes. Remova algum anexo antes de enviar." }, 400);
          }
          attachments.push({
            filename: obj.customMetadata?.nome || id,
            content: Buffer.from(bytes).toString("base64"),
            mimeType: obj.httpMetadata?.contentType || "application/octet-stream",
          });
        }

        try {
          await WorkerMailer.send(
            {
              host: "smtp.gmail.com",
              port: 465,
              secure: true,
              authType: "login",
              credentials: { username: env.GMAIL_USER, password: env.GMAIL_APP_PASSWORD },
            },
            {
              from: { name: remetenteNome || "FZCONT", email: env.GMAIL_USER },
              to: listaDestinatarios,
              subject: assunto,
              text: html ? undefined : mensagem || "",
              html: html ? mensagem || "" : undefined,
              attachments: attachments.length ? attachments : undefined,
            }
          );
          return json({ ok: true, anexados: attachments.length });
        } catch (err) {
          return json({ erro: "Falha ao enviar e-mail: " + err.message }, 500);
        }
      }

      // ---------- CRIAR LINK DE DOWNLOAD PARA O CLIENTE (WhatsApp) ----------
      if (pathname === "/api/compartilhar" && request.method === "POST") {
        const { anexoIds, titulo, dias, ate } = await request.json().catch(() => ({}));
        const validade = calcularValidadeLink(ate, dias);
        if (validade.erro) return json({ erro: validade.erro }, 400);
        const r = await criarLinkCompartilhado(env, { ids: idsAnexosValidos(anexoIds), titulo, expiraMs: validade.expiraMs, username, origem: url.origin });
        if (r.erro) return json({ erro: r.erro }, r.status);
        return json(r);
      }

      // ---------- VÁRIOS LINKS DE UMA VEZ (envio em lote pelo WhatsApp) ----------
      // Uma chamada só para a fila inteira; cada item vira um link independente.
      if (pathname === "/api/compartilhar-lote" && request.method === "POST") {
        const { itens, dias, ate } = await request.json().catch(() => ({}));
        if (!Array.isArray(itens) || !itens.length) return json({ erro: "Nenhuma empresa selecionada." }, 400);
        if (itens.length > 100) return json({ erro: "Máximo de 100 empresas por lote." }, 400);
        const validade = calcularValidadeLink(ate, dias);
        if (validade.erro) return json({ erro: validade.erro }, 400);
        const resultados = [];
        for (const item of itens) {
          const r = await criarLinkCompartilhado(env, {
            ids: idsAnexosValidos(item && item.anexoIds), titulo: item && item.titulo,
            expiraMs: validade.expiraMs, username, origem: url.origin,
          });
          resultados.push({ chave: item && item.chave, ...(r.erro ? { erro: r.erro } : r) });
        }
        return json({ resultados, expiraEm: new Date(validade.expiraMs).toISOString() });
      }

      // ---------- NFS-e IPM (Atende.Net): consulta várias notas de uma empresa numa chamada ----------
      if (pathname === "/api/ipm/consultar" && request.method === "POST") {
        const corpo = await request.json().catch(() => ({}));
        const login = limparNumeroDoc(corpo.login || corpo.cnpj);
        const senha = String(corpo.senha || "");
        const cadastro = limparNumeroDoc(corpo.cadastro);
        const serie = limparNumeroDoc(corpo.serie) || "1";
        const numeros = [...new Set((Array.isArray(corpo.numeros) ? corpo.numeros : []).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 1e9))];
        if (!login || !senha) return json({ erro: "Faltam o CNPJ ou a senha do portal da prefeitura da empresa." }, 400);
        if (!cadastro) return json({ erro: "Falta o cadastro econômico (inscrição municipal) da empresa." }, 400);
        if (!numeros.length) return json({ erro: "Nenhum número de nota informado." }, 400);
        if (numeros.length > IPM_MAX_NOTAS_POR_CHAMADA) return json({ erro: `Máximo de ${IPM_MAX_NOTAS_POR_CHAMADA} notas por chamada.` }, 400);

        let cookie = null;
        const notas = [];
        const municipio = municipioIpm(env, corpo.municipio);
        const urls = urlsWebserviceIpm(env, municipio);
        let url = urls.includes(corpo.url) ? corpo.url : urls[0]; // o navegador lembra qual endereço funcionou
        let negado = null;
        const tentativas = [];
        for (const numero of numeros) {
          let r;
          try {
            r = await consultarNotaIpm(env, { url, login, senha, cadastro, serie, numero, cookie });
            // Acesso negado no primeiro pedido: tenta o outro endereço uma vez
            const recusa = !notas.length && acessoNegadoIpm(r.texto, r.http);
            if (recusa) {
              negado = recusa;
              tentativas.push(`${new URL(url).host} → acesso negado`);
              for (const alternativa of urls.filter((u) => u !== url)) {
                const host = new URL(alternativa).host;
                try {
                  const r2 = await consultarNotaIpm(env, { url: alternativa, login, senha, cadastro, serie, numero, cookie: null });
                  tentativas.push(`${host} → ${acessoNegadoIpm(r2.texto, r2.http) ? "acesso negado" : respostaValidaIpm(r2) ? "respondeu" : `não é o webservice (HTTP ${r2.http})`}`);
                  // só aceita se for uma resposta de verdade do webservice (XML da IPM);
                  // erro de conexão da Cloudflare (522, 52x) ou página qualquer não conta
                  if (respostaValidaIpm(r2) && !acessoNegadoIpm(r2.texto, r2.http)) { r = r2; url = alternativa; negado = null; break; }
                } catch (e) { tentativas.push(`${host} → sem conexão`); /* fica com o erro do primeiro */ }
              }
            }
          } catch (err) {
            return json({ erro: "Não consegui falar com o servidor da prefeitura: " + (err && err.message ? err.message : err), etapa: "conexao", notas }, 502);
          }
          if (r.limite) {
            return json({ erro: "A prefeitura está limitando a quantidade de consultas por segundo. O sistema esperou e tentou de novo, mas o limite continuou. Tente de novo em alguns segundos.", codigo: "limite", limite: true, etapa: "prefeitura", notas, url }, 429);
          }
          if (!negado && r.http >= 500) {
            return json({ erro: `O servidor da prefeitura não respondeu (HTTP ${r.http}${r.http >= 520 && r.http <= 526 ? " — a Cloudflare não conseguiu conectar" : ""}).`, codigo: r.http, dica: "Pode ser instabilidade no Atende.Net. Tente de novo em alguns minutos.", etapa: "conexao", notas, url }, 502);
          }
          if (negado || acessoNegadoIpm(r.texto, r.http)) {
            const recusa = negado || acessoNegadoIpm(r.texto, r.http);
            return json({ erro: `Prefeitura respondeu: acesso negado (login ${login.length === 14 ? "CNPJ" : "CPF"} ${login})${tentativas.length ? ` — endereços testados: ${tentativas.join("; ")}` : ""}`, codigo: 401, dica: dicaErroIpm(401, recusa.texto, municipio), etapa: "prefeitura", notas, url }, 502);
          }
          cookie = r.cookie;
          const mensagens = mensagensIpm(r.texto);
          const existe = /<numero_nfse>/i.test(r.texto) && !mensagens.some((m) => m.codigo === 142 || m.codigo === 206);
          if (existe) {
            notas.push({ numero, existe: true, dados: lerNotaIpm(r.texto), ...(corpo.comXml ? { xmlBase64: Buffer.from(r.bytes).toString("base64") } : {}) });
            continue;
          }
          // 142 (manual) e 206 (Campo Mourão responde assim): não existe nota com esse número
          const naoEncontrada = mensagens.some((m) => m.codigo === 142 || m.codigo === 206 || /n[ãa]o encontrad|nenhuma nfs-?e foi encontrada/i.test(m.texto));
          if (naoEncontrada) { notas.push({ numero, existe: false }); continue; }
          // Qualquer outro erro (login, permissão, cadastro) vale para todas as notas: para aqui.
          const principal = mensagens.find((m) => m.codigo !== 1) || { codigo: null, texto: r.texto.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300) || `HTTP ${r.http}` };
          return json({
            erro: `Prefeitura respondeu: ${principal.codigo ? `[${principal.codigo}] ` : ""}${principal.texto}`,
            codigo: principal.codigo,
            dica: dicaErroIpm(principal.codigo, principal.texto, municipio),
            etapa: "prefeitura",
            notas,
            url,
          }, 502);
        }
        return json({ notas, url });
      }

      // ---------- ANEXOS (upload/download/exclusão reais, guardados no bucket R2) ----------
      if (pathname === "/api/anexos" && request.method === "POST") {
        const { nome, tipo, dataB64 } = await request.json();
        if (!nome || !dataB64) return json({ erro: "Arquivo inválido." }, 400);
        if (dataB64.length > 130 * 1024 * 1024) {
          return json({ erro: "Arquivo grande demais (máximo ~95MB)." }, 400);
        }
        const id = crypto.randomUUID();
        const bytes = Buffer.from(dataB64, "base64");
        await env.ANEXOS_R2.put(`anexos/${id}`, bytes, {
          httpMetadata: { contentType: tipo || "application/octet-stream" },
          customMetadata: { nome },
        });
        return json({ id, nome, tipo: tipo || "application/octet-stream" });
      }

      if (pathname.startsWith("/api/anexos/") && request.method === "GET") {
        const id = pathname.replace("/api/anexos/", "");
        const obj = await env.ANEXOS_R2.get(`anexos/${id}`);
        if (!obj) return json({ erro: "Anexo não encontrado (ou já foi apagado)." }, 404);
        const headers = new Headers();
        obj.writeHttpMetadata(headers);
        headers.set("etag", obj.httpEtag);
        const nomeArq = obj.customMetadata?.nome || id;
        headers.set("Content-Disposition", `attachment; filename="${encodeURIComponent(nomeArq)}"`);
        return new Response(obj.body, { headers });
      }

      if (pathname.startsWith("/api/anexos/") && request.method === "DELETE") {
        const id = pathname.replace("/api/anexos/", "");
        await env.ANEXOS_R2.delete(`anexos/${id}`);
        return json({ ok: true });
      }

      // ---------- ROBÔS: vincular / listar / desvincular ----------
      if (pathname === "/api/robos" && request.method === "GET") {
        const estado = await lerEstadoRobos(env);
        if (marcarTarefasPresas(estado)) await gravarEstadoRobos(env, estado);
        const conexoes = await conexoesDoCanal(env);
        return json({ robos: estado.robos.map((r) => roboPublico(r, conexoes)), canal: !!conexoes });
      }
      if (pathname === "/api/robos/codigo" && request.method === "POST") {
        const letras = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sem 0/O/1/I para não confundir
        const bytes = crypto.getRandomValues(new Uint8Array(6));
        const codigo = [...bytes].map((b) => letras[b % letras.length]).join("");
        await env.SFC_KV.put(`robo-codigo:${codigo}`, JSON.stringify({ username }), { expirationTtl: 600 });
        return json({ codigo: `${codigo.slice(0, 3)}-${codigo.slice(3)}`, expiraEm: new Date(Date.now() + 600000).toISOString() });
      }
      if (pathname.startsWith("/api/robos/") && request.method === "DELETE") {
        const id = pathname.slice("/api/robos/".length);
        const estado = await lerEstadoRobos(env);
        const antes = estado.robos.length;
        estado.robos = estado.robos.filter((r) => r.id !== id);
        if (estado.robos.length === antes) return json({ erro: "Computador não encontrado." }, 404);
        await gravarEstadoRobos(env, estado);
        return json({ ok: true });
      }

      // ---------- EMISSÃO de NFS-e Nacional: pedido repassado ao robô (nada aqui é gravado no KV) ----------
      if (pathname === "/api/emissao" && request.method === "POST") {
        const corpo = await request.json().catch(() => ({}));
        if (!EMISSAO_ACOES.has(String(corpo.acao || ""))) return json({ erro: "Ação inválida." }, 400);
        const canal = canalRobo(env);
        if (!canal) return json({ erro: "O canal direto com o robô não está ligado no wrangler.toml." }, 501);
        const texto = JSON.stringify({ acao: corpo.acao, dados: corpo.dados || {}, usuario: username });
        if (texto.length > 900 * 1024) return json({ erro: "Pedido grande demais: mande no máximo 300 notas por vez." }, 413);
        const r = await canal.fetch("https://canal/pedido", { method: "POST", body: texto });
        return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8" } });
      }

      // ---------- NFS-e NACIONAL (Portal Nacional): o robô baixa com o certificado A1 guardado nele ----------
      if (pathname === "/api/nfse-nacional/estado" && request.method === "GET") {
        const estado = await lerEstadoRobos(env);
        if (marcarTarefasPresas(estado)) await gravarEstadoRobos(env, estado);
        const conexoes = await conexoesDoCanal(env);
        const robos = estado.robos.map((r) => roboPublico(r, conexoes));
        const certificados = [];
        for (const r of estado.robos) {
          const pub = robos.find((x) => x.id === r.id);
          if (!versaoAoMenos(pub.versao, ROBO_VERSAO_NFSE_NACIONAL)) continue;
          for (const c of r.certificados || []) if (!certificados.some((x) => x.cnpj === c.cnpj)) certificados.push({ ...c, roboNome: r.nome, roboOnline: !!pub.online });
        }
        return json({
          certificados,
          tarefas: estado.tarefas.filter((t) => t.tipo === "nfse_nacional").map(tarefaNacionalPublica),
          robos: robos.map((r) => ({ id: r.id, nome: r.nome, online: r.online, versao: r.versao, sabeNacional: versaoAoMenos(r.versao, ROBO_VERSAO_NFSE_NACIONAL) })),
          versaoMinima: ROBO_VERSAO_NFSE_NACIONAL,
        });
      }
      if (pathname === "/api/nfse-nacional/buscar" && request.method === "POST") {
        const corpo = await request.json().catch(() => ({}));
        const mes = String(corpo.mes || "");
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) return json({ erro: "Mês inválido." }, 400);
        const lista = (Array.isArray(corpo.empresas) ? corpo.empresas : []).slice(0, 150);
        if (!lista.length) return json({ erro: "Nenhuma empresa escolhida." }, 400);
        const estado = await lerEstadoRobos(env);
        let novas = 0;
        for (const e of lista) {
          const cnpj = String(e && e.cnpj || "").replace(/\D/g, "");
          const empresaId = String(e && e.id || "").slice(0, 60);
          if (cnpj.length !== 14 || !cnpjValido(cnpj) || !empresaId) continue;
          // já está na fila (ou sendo feita): não pede de novo
          if (estado.tarefas.some((t) => t.tipo === "nfse_nacional" && ["pendente", "em_andamento"].includes(t.status) && t.dados.empresaId === empresaId && t.dados.mes === mes)) continue;
          estado.tarefas.push({ id: crypto.randomUUID(), tipo: "nfse_nacional", status: "pendente", criadoEm: new Date().toISOString(), criadoPor: username,
            dados: { empresaId, cnpj, mes, empresaNome: String(e.nome || "").slice(0, 100) } });
          novas++;
        }
        if (novas) { await gravarEstadoRobos(env, estado); avisarRobos(env, ctx); }
        return json({ ok: true, novas, tarefas: estado.tarefas.filter((t) => t.tipo === "nfse_nacional").map(tarefaNacionalPublica) });
      }
      // copia o ZIP que o robô mandou para os anexos da empresa (sem passar pelo navegador)
      if (pathname === "/api/nfse-nacional/anexar" && request.method === "POST") {
        const { tarefaId, nome, novoNome } = await request.json().catch(() => ({}));
        if (!/^[\w-]+$/.test(String(tarefaId || "")) || !nome || String(nome).includes("..") || String(nome).includes("/")) return json({ erro: "Arquivo inválido." }, 400);
        const obj = await env.ANEXOS_R2.get(`robo/${tarefaId}/${nome}`);
        if (!obj) return json({ erro: "O ZIP dessa busca não está mais guardado. Clique em “Buscar de novo”." }, 404);
        const id = crypto.randomUUID();
        const nomeFinal = String(novoNome || nome).replace(/[\\/:*?"<>|]+/g, "_").slice(0, 120);
        await env.ANEXOS_R2.put(`anexos/${id}`, await obj.arrayBuffer(), { httpMetadata: { contentType: "application/zip" }, customMetadata: { nome: nomeFinal } });
        return json({ id, nome: nomeFinal, tipo: "application/zip" });
      }

      // ---------- NFA-e: cadastros (emitentes, clientes, produtos) ----------
      if (pathname === "/api/nfae/cadastros" && request.method === "GET") {
        const cad = (await env.KV_EMPRESAS.get("nfae_cadastros", "json")) || {};
        return json({ emitentes: cad.emitentes || [], clientes: cad.clientes || {}, produtos: cad.produtos || {}, produtosPorEmitente: cad.produtosPorEmitente || {} });
      }
      if (pathname === "/api/nfae/cadastros" && request.method === "POST") {
        const corpo = await request.json().catch(() => ({}));
        const atual = (await env.KV_EMPRESAS.get("nfae_cadastros", "json")) || {};
        const novo = {
          emitentes: Array.isArray(corpo.emitentes) ? corpo.emitentes.slice(0, 50).map((e) => ({ id: String(e.id || crypto.randomUUID()).slice(0, 40), nome: String(e.nome || "").slice(0, 80), usuario: String(e.usuario || "").slice(0, 60) })).filter((e) => e.nome && e.usuario) : atual.emitentes || [],
          clientes: corpo.clientes && typeof corpo.clientes === "object" ? corpo.clientes : atual.clientes || {},
          produtos: corpo.produtos && typeof corpo.produtos === "object" ? corpo.produtos : atual.produtos || {},
          // produtos de cada emitente ({ idDoEmitente: { codigo: produto } }); "produtos" acima = comuns a todos
          produtosPorEmitente: corpo.produtosPorEmitente && typeof corpo.produtosPorEmitente === "object" && !Array.isArray(corpo.produtosPorEmitente) ? corpo.produtosPorEmitente : atual.produtosPorEmitente || {},
        };
        // emitente removido leva junto a lista de produtos dele
        const idsEmit = new Set(novo.emitentes.map((e) => e.id));
        novo.produtosPorEmitente = Object.fromEntries(Object.entries(novo.produtosPorEmitente).filter(([id, lista]) => idsEmit.has(id) && lista && typeof lista === "object" && !Array.isArray(lista)));
        const tamanho = JSON.stringify(novo).length;
        if (tamanho > 2 * 1024 * 1024) return json({ erro: "Cadastro grande demais (máx. 2 MB)." }, 400);
        await env.KV_EMPRESAS.put("nfae_cadastros", JSON.stringify(novo));
        // emitentes mudaram: avisa o robô (ele vê a "versão" na próxima pergunta, sem custo extra)
        if (JSON.stringify(novo.emitentes) !== JSON.stringify(atual.emitentes || [])) {
          const estado = await lerEstadoRobos(env);
          estado.emitentesVersao = Date.now();
          await gravarEstadoRobos(env, estado);
          avisarRobos(env, ctx, "emitentes");
        }
        return json({ ok: true, ...novo });
      }

      // ---------- NFA-e: tarefas para o robô ----------
      if (pathname === "/api/nfae/tarefas" && request.method === "GET") {
        const estado = await lerEstadoRobos(env);
        if (marcarTarefasPresas(estado)) await gravarEstadoRobos(env, estado);
        const conexoes = await conexoesDoCanal(env);
        return json({ tarefas: estado.tarefas.filter((t) => t.tipo === "nfae").slice().reverse().map(tarefaPublica), robos: estado.robos.map((r) => roboPublico(r, conexoes)), canal: !!conexoes });
      }
      if (pathname === "/api/nfae/tarefas" && request.method === "POST") {
        const d = await request.json().catch(() => ({}));
        const cad = (await env.KV_EMPRESAS.get("nfae_cadastros", "json")) || {};
        const { erros, emitente } = validarPedidoNfae(d, cad);
        if (erros.length) return json({ erro: erros.join(" "), erros }, 400);
        const estado = await lerEstadoRobos(env);
        // trava contra clique duplo: mesmo pedido idêntico ainda pendente/andando
        const assinatura = await sha256Hex(JSON.stringify([d.emitenteId, d.cliente?.cnpj, d.itens]));
        if (estado.tarefas.some((t) => t.assinatura === assinatura && ["pendente", "em_andamento"].includes(t.status))) return json({ erro: "Essa mesma nota já está na fila do robô." }, 409);
        const tarefa = {
          id: crypto.randomUUID(), tipo: "nfae", status: "pendente", criadoEm: new Date().toISOString(), criadoPor: username, assinatura,
          dados: {
            emitenteId: emitente.id, emitenteNome: emitente.nome,
            cliente: { ...Object.fromEntries(["cnpj", "ie", "nome", "razao_social", "cep", "logradouro", "numero", "bairro", "municipio", "estado", "complemento"].map((k) => [k, String(d.cliente?.[k] ?? "").trim().slice(0, 120)])),
              sem_ie: !!d.cliente?.sem_ie && !String(d.cliente?.ie || "").replace(/\D/g, "") },
            itens: d.itens.map((i) => ({ codigo: String(i.codigo).trim().slice(0, 20), descricao: String(i.descricao).trim().slice(0, 120), ncm: String(i.ncm).replace(/\D/g, ""), qtd: Number(i.qtd), valor: String(i.valor).trim(), cfop: String(i.cfop || "5405").replace(/\D/g, "").slice(0, 4) || "5405", unidade: String(i.unidade || "UN").slice(0, 6) })),
            observacao: String(d.observacao || "").slice(0, 500),
          },
        };
        estado.tarefas.push(tarefa);
        await gravarEstadoRobos(env, estado);
        avisarRobos(env, ctx);
        return json({ ok: true, tarefa: tarefaPublica(tarefa) });
      }
      if (/^\/api\/nfae\/tarefas\/[\w-]+\/(cancelar|refazer|consultar)$/.test(pathname) && request.method === "POST") {
        const [, , , , id, acao] = pathname.split("/");
        const estado = await lerEstadoRobos(env);
        const t = estado.tarefas.find((x) => x.id === id);
        if (!t) return json({ erro: "Tarefa não encontrada." }, 404);
        if (acao === "cancelar") {
          if (!["pendente", "em_andamento", "erro", "interrompida", "conferir"].includes(t.status)) return json({ erro: "Essa nota não pode mais ser cancelada aqui." }, 400);
          const emAndamento = t.status === "em_andamento";
          Object.assign(t, { status: "cancelada", finalizadoEm: new Date().toISOString(),
            mensagem: `Cancelada por ${username}.` + (emAndamento ? " O robô para antes de clicar em Emitir." : "") });
        } else if (acao === "consultar") {
          // procura no portal a nota de uma tentativa anterior — o robô NÃO emite nada
          if (!["conferir", "interrompida"].includes(t.status)) return json({ erro: "Só dá para consultar notas que ficaram para conferir." }, 400);
          const tentativaEm = t.modo === "consultar" ? t.tentativaEm : t.iniciadoEm || t.criadoEm;
          Object.assign(t, { status: "pendente", modo: "consultar", tentativaEm, mensagem: `Consulta no portal pedida por ${username}.`, roboId: null, iniciadoEm: null, finalizadoEm: null });
        } else {
          if (!["erro", "interrompida", "conferir", "cancelada"].includes(t.status)) return json({ erro: "Essa tarefa não pode ser refeita." }, 400);
          Object.assign(t, { status: "pendente", modo: null, tentativaEm: null, mensagem: `Mandada de novo por ${username}.`, roboId: null, iniciadoEm: null, finalizadoEm: null });
        }
        await gravarEstadoRobos(env, estado);
        if (acao !== "cancelar") avisarRobos(env, ctx);
        return json({ ok: true, tarefa: tarefaPublica(t) });
      }
      if (pathname.startsWith("/api/nfae/arquivo/") && request.method === "GET") {
        const [id, ...resto] = pathname.slice("/api/nfae/arquivo/".length).split("/");
        const nome = decodeURIComponent(resto.join("/"));
        if (!/^[\w-]+$/.test(id) || !nome || nome.includes("..")) return json({ erro: "Arquivo inválido." }, 400);
        const obj = await env.ANEXOS_R2.get(`robo/${id}/${nome}`);
        if (!obj) return json({ erro: "Arquivo não encontrado." }, 404);
        const headers = new Headers({ "X-Content-Type-Options": "nosniff" });
        obj.writeHttpMetadata(headers);
        const exibivel = /^(application\/pdf|image\/(png|jpeg))$/.test(headers.get("content-type") || "");
        headers.set("Content-Disposition", `${url.searchParams.get("ver") && exibivel ? "inline" : "attachment"}; filename="${encodeURIComponent(nome)}"`);
        return new Response(obj.body, { headers });
      }

      // ---------- BACKUP COMPLETO EM ARQUIVO (exportar/importar .json — cópia offline de um período) ----------
      if (pathname === "/api/backup/export" && request.method === "GET") {
        const estado = await lerDadosCompletos(env);

        const idsAnexos = new Set();
        estado.grupos.forEach((g) => g.empresas.forEach((e) => (e.anexos || []).forEach((a) => a?.id && idsAnexos.add(a.id))));
        estado.parcelamentos.forEach((p) => (p.anexos || []).forEach((a) => a?.id && idsAnexos.add(a.id)));
        // documentos de cada acordo (abas de parcelamento dentro da empresa)
        estado.parcelamentos.forEach((p) => (p.acordos || []).forEach((ac) => (ac.anexos || []).forEach((a) => a?.id && idsAnexos.add(a.id))));

        const anexosEmpacotados = {};
        for (const id of idsAnexos) {
          const obj = await env.ANEXOS_R2.get(`anexos/${id}`);
          if (obj) {
            const bytes = await obj.arrayBuffer();
            anexosEmpacotados[id] = {
              nome: obj.customMetadata?.nome || id,
              tipo: obj.httpMetadata?.contentType || "application/octet-stream",
              dataB64: Buffer.from(bytes).toString("base64"),
            };
          }
        }

        const backup = {
          versao: 2,
          geradoEm: new Date().toISOString(),
          grupos: estado.grupos,
          checklist: estado.checklist,
          parcelamentos: estado.parcelamentos,
          anexos: anexosEmpacotados,
        };

        const nomeArquivo = `backup-sfc-${new Date().toISOString().slice(0, 10)}.json`;
        return new Response(JSON.stringify(backup), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="${nomeArquivo}"`,
          },
        });
      }

      if (pathname === "/api/backup/import" && request.method === "POST") {
        const backup = await request.json();
        if (!backup || !Array.isArray(backup.grupos)) {
          return json({ erro: "Arquivo de backup inválido." }, 400);
        }

        const mapaIds = {};
        if (backup.anexos) {
          for (const [idAntigo, anexo] of Object.entries(backup.anexos)) {
            const novoId = crypto.randomUUID();
            const bytes = Buffer.from(anexo.dataB64, "base64");
            await env.ANEXOS_R2.put(`anexos/${novoId}`, bytes, {
              httpMetadata: { contentType: anexo.tipo || "application/octet-stream" },
              customMetadata: { nome: anexo.nome },
            });
            mapaIds[idAntigo] = novoId;
          }
        }
        const remapearAnexos = (anexos) => (anexos || [])
          .map((a) => (a && a.id && mapaIds[a.id] ? { ...a, id: mapaIds[a.id] } : a))
          .filter(Boolean);
        const remapear = (lista) =>
          (lista || []).map((item) => ({
            ...item,
            anexos: remapearAnexos(item.anexos),
            ...(Array.isArray(item.acordos) ? { acordos: item.acordos.map((ac) => ({ ...ac, anexos: remapearAnexos(ac.anexos) })) } : {}),
          }));

        const novosGrupos = backup.grupos.map((g) => ({ nome: g.nome, empresas: remapear(g.empresas || []) }));
        const novosParcelamentos = remapear(backup.parcelamentos || []);

        await gravarDadosCompletos(env, { grupos: novosGrupos, checklist: backup.checklist || [], parcelamentos: novosParcelamentos,
          ...(/^\d{4}-\d{2}$/.test(backup.mesTrabalho || "") ? { mesTrabalho: backup.mesTrabalho } : {}), rev: (await revAtual(env)) + 1 });
        return json({ ok: true });
      }

      // Nenhuma rota de API bateu — deixa cair pro handler de assets estáticos
      return env.ASSETS.fetch(request);
    } catch (err) {
      return json({ erro: "Erro interno: " + err.message }, 500);
    }
  },
};
