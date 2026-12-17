import { CENSO, respostaCensoValida, SAUDE, validarSaude } from '../filhos.js';
import { _emailAtendSubject, _buildEmailAtendHTML, _buildEmailAtendText } from '../email-textos.js';

/**
 * Cloudflare Worker — Terreiro do Candieiro
 *
 * Um deploy, cinco assuntos: email, checkout, mensalidade, papéis e push.
 *
 *   POST /            → email (Resend). Compat: o admin já chama a raiz.
 *   POST /email       → mesma coisa, nome explícito.
 *   POST /checkout    → cria checkout InfinitePay. Público, sem segredo.
 *                       O VALOR É RECALCULADO AQUI, do Firestore. Nunca vem do cliente.
 *   POST /status      → a tela de retorno pergunta se pagou. Confirma no payment_check.
 *   POST /webhook     → InfinitePay avisa que pagou. Confere no payment_check,
 *                       compara o valor, e só então marca pago no Firestore.
 *   POST /filhos     → o elenco pro seletor, SEM telefone/valor/email/obs.
 *                       Público: é o que as páginas sem login mostram.
 *   POST /entrar     → confere PIN (ou telefone, na primeira vez) e devolve
 *                       uma sessão assinada. A conferência era no navegador,
 *                       contra dado que o navegador tinha baixado.
 *   POST /agenda     → a agenda que o SITE mostra. Pública, e já filtrada:
 *                       gira aberta é convite, desenvolvimento não é.
 *   POST /reembolso  → o filho pede reembolso. Nome e telefone saem do
 *                       cadastro, não da tela.
 *   POST /meus-reembolsos → o histórico dele.
 *   POST /mural      → quadro de avisos e próximas atividades. Interno: não
 *                       existe mais área externa (decisão de 01/08).
 *   POST /avisar-filho → o admin responde alguém. Push + caixa de avisos.
 *                       É o único caminho de resposta desde que o email saiu.
 *   POST /avisos     → a caixa de avisos do filho. O push é entrega; ISTO é
 *                       o registro, e é o único canal que alcança os 31 que
 *                       não têm email.
 *   POST /avisos-lidos → marca tudo até agora como lido.
 *   POST /criar-pin  → o filho escolhe o PIN. Obrigatório na primeira vez.
 *                       Também é por onde ele TROCA (prova: o PIN de agora) e
 *                       DESTRAVA sozinho (prova: o celular completo do cadastro).
 *   POST /zerar-pin  → admin devolve alguém pro modo telefone (esqueceu).
 *   POST /meu-cadastro → o filho grava a própria data de nascimento e email.
 *                       Só esses dois; o resto do cadastro é da administração.
 *   POST /mensalidade → quanto o filho deve neste mês (prova: 4 dígitos do tel).
 *   POST /mensalidade-ajuste → o filho remarca a data OU pede isenção do mês.
 *                       Só até o dia 5, só o mês corrente, mesma prova.
 *   POST /lote        → gera as cobranças do mês. Também roda pelo cron do dia 1.
 *   POST /papel       → grava custom claim (admin/financeiro/loja) numa conta.
 *   POST /pdv-cadastro → pedido de acesso ao PDV. A conta nasce desabilitada.
 *   POST /pdv-aprovar  → admin (ID token do Firebase) habilita com papel loja, ou apaga.
 *   POST /lembretes   → { dry: true } devolve a lista de quem deve receber o
 *                       lembrete de mensalidade; { filho_id } manda pra UM.
 *                       Nunca dispara sozinho — quem aprova é o admin.
 *   POST /push        → manda notificação pros celulares (FCM). Alvo por papel
 *                       ('admin') ou por filho_id.
 *
 * ── POR QUE O VALOR É RECALCULADO ─────────────────────────────────────────
 * O cliente é dono do navegador. Se o preço saísse do frontend, dava pra abrir
 * o devtools, trocar 150 por 1 e pagar 1. Então o Worker lê o produto/serviço/
 * evento direto do Firestore e cobra o que está lá. O que o cliente manda é só
 * o id do pedido — nada de dinheiro.
 *
 * A conferência acontece duas vezes:
 *   1. na criação do link  — preço vem do Firestore, e fica gravado no pedido
 *      (campo `checkout_centavos`, que o público não consegue escrever)
 *   2. no webhook          — payment_check confirma na InfinitePay, e o valor
 *      pago é comparado com o gravado. Menor = não marca pago.
 *
 * Isso importa porque o endpoint /links da InfinitePay não pede autenticação:
 * qualquer um consegue gerar um link de R$1 apontando pro nosso handle. Sem o
 * passo 2, um link desses marcaria o pedido como pago.
 *
 * ── DEPLOY ───────────────────────────────────────────────────────────────
 * Cloudflare → Workers & Pages → o worker que já existe → Edit code → cola
 * este arquivo inteiro → Deploy.
 *
 * Variáveis (Settings → Variables and Secrets):
 *
 *   RESEND_API_KEY       encrypt    re_xxx                        (já existe)
 *   ADMIN_SECRET         encrypt    palavra sua                   (já existe)
 *   DEFAULT_FROM         texto      Terreiro <contato@...>        (já existe)
 *   INFINITEPAY_HANDLE   texto      pai-nando                     ← sem o "$"
 *   SITE_URL             texto      https://hunterms.github.io/terreiro-admin
 *   GCP_SA_EMAIL         texto      xxx@terreiro-pvd.iam.gserviceaccount.com
 *   GCP_SA_KEY           encrypt    -----BEGIN PRIVATE KEY-----\n...
 *   CAND_API_KEY         texto      AIzaSyAViFU3bdl8RKSHBuxMGAc97SPITd1aJWM
 *
 * O push usa a MESMA service account, só com outro escopo OAuth
 * (firebase.messaging). Nada novo pra configurar além de habilitar a
 * "Firebase Cloud Messaging API (V1)" no projeto — ver PUSH.md.
 *
 * A service account sai do Firebase Console → Configurações do projeto →
 * Contas de serviço → Gerar nova chave privada. Do JSON baixado, pega
 * `client_email` → GCP_SA_EMAIL, e `private_key` → GCP_SA_KEY (o valor inteiro,
 * com os \n literais que vêm no JSON).
 *
 * A chave da service account escreve no Firestore ignorando as security rules.
 * É de propósito: é ela que marca "pago", e é justamente isso que o público
 * não pode fazer.
 */

const PROJETO_PVD = 'terreiro-pvd';
const PROJETO_CAND = 'terreiro-candieiro';

const IP_LINKS = 'https://api.checkout.infinitepay.io/links';
const IP_CHECK = 'https://api.checkout.infinitepay.io/payment_check';

// Cada tipo de venda: prefixo do order_nsu, collection do pedido, e onde mora o preço.
//
// `statusPago` é diferente em cada uma porque o vocabulário de status é diferente
// em cada uma — e num caso é null de propósito:
//
//   sol  aguardando_pagamento → pendente  pagou VOLTA PRA FILA (02/11: era null,
//                               e a consulta paga ficava presa em "aguardando",
//                               sem badge nem aviso; foi assim que a Daiane sumiu).
//                               Pagar NÃO aprova. Quem aprova é o Pai, porque a
//                               aprovação é que cria o atendimento e ocupa o
//                               horário. O pagamento entra como
//                               comprovante_anexado + metodo_pagamento, e a
//                               tela de aprovação já abre com "já pago" marcado.
//   ped  aguardando_pagamento → pendente  pagou NÃO confirma (02/11, pedido do
//                               Hunter): toda compra passa pela mão dele, que é
//                               quem vê repetida e conta vaga. Confirmar no
//                               admin manda o e-mail e cadastra o aluno.
//   ins  aguardando → pago
// `campoValor` é o campo de dinheiro que o admin lê depois (relatório, aprovação).
// O cliente escreve ele na criação do doc, então não é confiável: o Worker
// sobrescreve com o valor que de fato cobrou.
// `statusAguardando` é o status enquanto o pagamento não entrou. Quem escreve
// ele é o Worker, ao gerar o link — não a página. A ordem importa: a página
// cria o pedido como 'pendente' (igual sempre), e só se o link for gerado ele
// sai da fila do admin. Se o checkout falhar e a pessoa pagar no PIX manual, o
// pedido continua 'pendente' e o Pai vê normalmente. Nenhum pedido some por
// causa de erro nosso.
//
// evento_inscricoes já nasce 'aguardando', que ali sempre significou não pago —
// não tem o que mudar.
//
// `valorFixado` diz de onde vem o valor esperado na confirmação:
//   false → recalcula da fonte. Obrigatório onde o PÚBLICO cria o pedido, porque
//           aí nada gravado no doc é confiável.
//   true  → usa o que foi fixado em checkout_centavos ao gerar o link. Só vale
//           onde o público não escreve (mensalidade nasce do lote do admin).
//           Necessário porque a multa depende da data: link de R$200 gerado dia
//           5 e pago dia 12 daria "divergente" se recalculasse.
const TIPOS = {
  sol: { colecao: 'adm_solicitacoes',       fonte: 'adm_servicos',    refCampo: 'servico_id', projetoFonte: PROJETO_PVD,  statusPago: 'pendente',   statusAguardando: 'aguardando_pagamento', campoValor: 'valor_proposto', valorFixado: false },
  ped: { colecao: 'vendas_pedidos',         fonte: 'vendas_produtos', refCampo: 'produto_id', projetoFonte: PROJETO_PVD,  statusPago: 'pendente',   statusAguardando: 'aguardando_pagamento', campoValor: 'valor',          valorFixado: false },
  ins: { colecao: 'evento_inscricoes',      fonte: 'eventos',         refCampo: 'evento_id',  projetoFonte: PROJETO_CAND, statusPago: 'pago',       statusAguardando: null,                   campoValor: 'valor',          valorFixado: false },
  // atd: consulta já marcada que o Pai cobra pelo email de confirmação. Só o admin
  // escreve adm_atendimentos (rules: auth), então o `valor` do doc é confiável.
  atd: { colecao: 'adm_atendimentos',       fonte: null,              refCampo: null,         projetoFonte: PROJETO_PVD,  statusPago: null,         statusAguardando: null,                   campoValor: null,             valorFixado: false },
  men: { colecao: 'fin_mensalidade_pedidos', fonte: 'fin_filhos',     refCampo: 'filho_id',   projetoFonte: PROJETO_PVD,  statusPago: 'pago',       statusAguardando: null,                   campoValor: null,             valorFixado: true  },
};

const ALLOW_ORIGINS = '*'; // pra apertar, troca pela URL exata do admin

const CORS = {
  'Access-Control-Allow-Origin': ALLOW_ORIGINS,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Auth-Secret',
  'Access-Control-Max-Age': '86400',
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

/**
 * Confere o shared secret das rotas privadas. Devolve null se passou, ou a
 * resposta de erro.
 *
 * Distingue os três casos de propósito — antes os três davam o mesmo
 * "Forbidden" e não havia como saber de qual lado estava o problema:
 *   variável não configurada no Worker · header ausente · valor diferente
 *
 * Nenhuma das mensagens revela o segredo, e a de "não configurada" é sobre o
 * Worker, não sobre quem chamou.
 */
function checarSegredo(request, env) {
  if (!env.ADMIN_SECRET) {
    return json({ error: 'ADMIN_SECRET não está configurada neste Worker (Settings → Variables)' }, 500);
  }
  const enviado = request.headers.get('X-Auth-Secret');
  if (!enviado) return json({ error: 'falta o header X-Auth-Secret' }, 401);
  if (enviado !== env.ADMIN_SECRET) {
    return json({ error: 'X-Auth-Secret não confere com o ADMIN_SECRET do Worker' }, 403);
  }
  return null;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    const url = new URL(request.url);
    const rota = url.pathname.replace(/\/+$/, '');

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'JSON inválido' }, 400);
    }

    try {
      if (rota === '/checkout') return await rotaCheckout(body, env, url.origin);
      if (rota === '/status') return await rotaStatus(body, env);
      if (rota === '/webhook') return await rotaWebhook(body, env);
      if (rota === '/lote') return await rotaLote(body, request, env);
      if (rota === '/filhos') return await rotaFilhos(env);
      if (rota === '/entrar') return await rotaEntrar(body, env);
      if (rota === '/desconto-filho') return await rotaDescontoFilho(body, env);
      if (rota === '/agenda') return await rotaAgenda(env);
      // Só números do dia (leituras/gravações): o admin mostra a barra de cota.
      if (rota === '/uso') return json(await usoFirestoreHoje(env));
      if (rota === '/resumo') return await rotaResumo(body, env);
      if (rota === '/reembolso') return await rotaReembolso(body, env);
      if (rota === '/meus-reembolsos') return await rotaMeusReembolsos(body, env);
      if (rota === '/inscricoes-do-evento') return await rotaInscricoesDoEvento(body, env);
      if (rota === '/vagas') return await rotaVagas(body, env);
      if (rota === '/cadastro-filho') return await rotaCadastroFilho(body, env);
      if (rota === '/pdv-cadastro') return await rotaPdvCadastro(body, env);
      if (rota === '/pdv-aprovar') return await rotaPdvAprovar(body, env);
      if (rota === '/mural') return await rotaMural(body, env);
      if (rota === '/avisar-filho') return await rotaAvisarFilho(body, request, env);
      if (rota === '/avisos') return await rotaAvisos(body, env);
      if (rota === '/avisos-lidos') return await rotaAvisosLidos(body, env);
      if (rota === '/criar-pin') return await rotaCriarPin(body, env);
      if (rota === '/zerar-pin') return await rotaZerarPin(body, request, env);
      if (rota === '/meu-cadastro') return await rotaMeuCadastro(body, env);
      if (rota === '/minha-saude') return await rotaMinhaSaude(body, env);
      if (rota === '/aceitar-termo') return await rotaAceitarTermo(body, env);
      if (rota === '/responder-escala') return await rotaResponderEscala(body, env);
      if (rota === '/mensalidade') return await rotaMensalidade(body, env);
      if (rota === '/mensalidade-ajuste') return await rotaMensalidadeAjuste(body, env);
      if (rota === '/papel') return await rotaPapel(body, request, env);
      if (rota === '/lembretes') return await rotaLembretes(body, request, env);
      if (rota === '/push') return await rotaPush(body, request, env);
      if (rota === '/visita') return await rotaVisita(body, request, env);
      if (rota === '/visitas') return checarSegredo(request, env) || (await rotaVisitas(env));
      return await rotaEmail(body, request, env); // '' e '/email'
    } catch (e) {
      console.error(rota, e?.stack || e);
      return json({ error: e?.message || 'erro interno' }, 500);
    }
  },

  // ── CRON: UM SÓ ──────────────────────────────────────────────────────────
  // Cloudflare → o Worker → Settings → Triggers → Cron Triggers:
  //
  //   */15 * * * *      e mais nenhum
  //
  // Era dois ("0 9 1 * *" e "0 12 * * *"). Virou um porque o Worker tem teto de
  // subrequests por invocação, e cron separado por assunto multiplica gatilho
  // sem multiplicar teto. Quem decide o que roda agora é o relógio de Brasília,
  // aqui dentro, com marca no Firestore pra não repetir (ver `tick`).
  //
  // A cada 15 minutos:  novidade desde o último olhar → push pro admin
  // 8h de Brasília:     resumo do dia (agenda, atrasos, contas, quem vence amanhã)
  // dia 1, a partir das 6h: gera o lote de mensalidade do ciclo
  //
  // O que o cron NÃO faz mais: mandar email de mensalidade pro filho. Isso
  // agora é ato do admin — ele revisa a lista, tira quem não deve receber, e
  // aprova. O cron só cutuca ("10 vencem amanhã") e a decisão continua humana.
  async scheduled(event, env, ctx) {
    // O try aqui é a última rede. `tick` já isola cada passo, mas se ele
    // morrer antes disso (token do Google, por exemplo), o log é a única
    // testemunha — e sem o try o erro sobe sem nome de tick nenhum.
    try {
      console.log('cron', JSON.stringify(await tick(env)));
    } catch (e) {
      console.error('cron morreu antes de começar', e?.stack || e);
      await avisarCotaEstourada(env, e).catch(() => {});
    }
  },
};

// Data e ciclo no fuso do terreiro, não em UTC. Importa: às 21h30 de Brasília
// o UTC já virou o dia seguinte, e a multa cairia algumas horas antes da hora.
function hojeSP() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}
function cicloAtual() {
  return hojeSP().slice(0, 7); // YYYY-MM
}
/**
 * Hora cheia em Brasília, 0..23.
 *
 * `hourCycle: 'h23'` e não `hour12: false`: com o segundo, parte das
 * implementações devolve "24" à meia-noite em vez de "0". O `% 24` é a rede —
 * o dia em que isso acontecer, o digest das 9h não vira digest das 24h.
 */
function horaSP() {
  const h = new Date().toLocaleString('en-US', {
    timeZone: 'America/Sao_Paulo', hour: '2-digit', hourCycle: 'h23',
  });
  return (Number(h) || 0) % 24;
}
/** Minutos desde a meia-noite em Brasília. É o relógio do lembrete de 1h. */
function minutosSP() {
  const s = new Date().toLocaleString('en-US', {
    timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  return minutosDoDia(s.replace(/^(\d{1,2}):(\d{2}).*$/, '$1:$2')) ?? 0;
}
/** Soma dias a uma data ISO (YYYY-MM-DD) sem passar por fuso. */
export function maisDias(iso, n) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ── EMAIL ──────────────────────────────────────────────────────────────────
// Igual ao que era antes. Protegido por shared secret.

async function rotaEmail(body, request, env) {
  const barrado = checarSegredo(request, env);
  if (barrado) return barrado;

  const { to, to_name, subject, html, text, from, reply_to } = body;
  if (!to || !subject || (!html && !text)) {
    return json({ error: 'Faltam campos (to, subject, html|text)' }, 400);
  }

  const resp = await enviarEmail(env, { to, to_name, subject, html, text, from, reply_to });
  return json(await resp.json().catch(() => ({})), resp.status);
}

function enviarEmail(env, { to, to_name, subject, html, text, from, reply_to }) {
  return fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: from || env.DEFAULT_FROM,
      to: [to_name ? `${to_name} <${to}>` : to],
      subject,
      ...(html && { html }),
      ...(text && { text }),
      ...(reply_to && { reply_to }),
    }),
  });
}

/**
 * Consulta paga pelo checkout: manda o "consulta confirmada" que a reserva
 * prometeu. Mesmo texto do admin (email-textos.js). Falhar aqui não desfaz o
 * pagamento: só registra.
 */
async function emailConsultaPaga(doc_id, pedido, statusPagamento, env, token, registrar) {
  try {
    if (pedido.email_confirmacao_enviado_em || pedido.status_atendimento === 'cancelado') return;
    const [cfgA, cfgE, cons] = await Promise.all([
      fsGet(PROJETO_PVD, 'adm_config', 'agendamento', { token }),
      fsGet(PROJETO_PVD, 'adm_config', 'email', { token }),
      pedido.consulente_id ? fsGet(PROJETO_PVD, 'adm_consulentes', pedido.consulente_id, { token }) : null,
    ]);
    const to = String(pedido.email || cons?.email || '').trim();
    if (!to || cfgE?.enabled === false) return;
    const a = { ...pedido, status_pagamento: statusPagamento, cobrar_no_email: false };
    const S = { cfgAgendamento: cfgA || {}, servicos: [] };
    const resp = await enviarEmail(env, {
      to, to_name: pedido.consulente_nome || '', from: cfgE?.from, reply_to: cfgE?.reply_to,
      subject: _emailAtendSubject(a), html: _buildEmailAtendHTML(a, S), text: _buildEmailAtendText(a, S),
    });
    if (!resp.ok) throw new Error(`resend ${resp.status}`);
    await fsPatch(PROJETO_PVD, 'adm_atendimentos', doc_id, token, { email_confirmacao_enviado_em: new Date().toISOString() });
  } catch (e) {
    await registrar('aviso', `email de consulta paga falhou: ${e.message}`);
  }
}

// ── PREÇO ──────────────────────────────────────────────────────────────────
// Espelha precoEfetivo() do vendas.html. Se mudar lá, muda aqui.
// Exportado puro pra dar pra testar sem Worker: `node worker/test-preco.mjs`.

export const MULTA_ATRASO = 10;

/**
 * Último dia do mês de um ciclo "YYYY-MM". Existe porque o financeiro usa 31
 * como atalho pra 'ultimo', e em mês de 30 dias isso faria o vencimento nunca
 * chegar — pra exibir tanto faz, pra cobrar multa não.
 */
export function ultimoDiaDoCiclo(ciclo) {
  const [a, m] = String(ciclo).split('-').map(Number);
  return new Date(Date.UTC(a, m, 0)).getUTCDate();
}

/**
 * Vencimento da mensalidade daquele ciclo, em ISO. Espelha o getPrazoNum() do
 * financeiro: '10'|'15'|'20' → o dia, 'ultimo' → último dia do mês.
 * 'combinado' e vazio não têm data, então retornam null — e sem data não há
 * multa automática.
 *
 * `combinado` é a data que o próprio filho escolheu pra ESTE mês (rota
 * /mensalidade-ajuste, até o dia 5). Vale só dentro do ciclo dela: o prefixo é
 * conferido de propósito, senão uma data de outro mês gravada no pedido — por
 * erro ou por má fé — adiaria a multa pra sempre.
 */
export function vencimentoMensalidade(prazo, ciclo, combinado) {
  if (combinado && String(combinado).startsWith(`${ciclo}-`)) return String(combinado);
  const dia =
    !prazo || prazo === '10' ? 10 :
    prazo === '15' ? 15 :
    prazo === '20' ? 20 :
    prazo === 'ultimo' ? ultimoDiaDoCiclo(ciclo) :
    null; // 'combinado' ou valor desconhecido
  if (dia === null) return null;
  return `${ciclo}-${String(dia).padStart(2, '0')}`;
}

/**
 * Mensalidade devida, em reais. Regra combinada:
 *   base + R$10 se passou do vencimento DELE e ele não avisou do atraso.
 *
 * A base vem de fin_filhos.valor, sempre na hora — nunca de cópia no pedido.
 * É o que faz mudar o valor ou o prazo de um filho no meio do mês funcionar
 * sem regerar nada (ver MENSALIDADE.md seção 7).
 */
export function mensalidadeReais(pedido, filho, hoje) {
  const base = Number(filho.valor);
  if (!base || base <= 0) return 0; // isento: 0 ou campo ausente

  // Isenção do mês, já aprovada por gente no financeiro. Pedida ainda não vale
  // nada: enquanto está 'pedida' o filho continua devendo o mês inteiro.
  if (pedido.isencao_status === 'aprovada') return 0;

  const venc = vencimentoMensalidade(filho.prazo, pedido.ciclo, pedido.venc_combinado);
  const atrasado = !!venc && hoje > venc;
  const multa = atrasado && !pedido.avisou_atraso ? MULTA_ATRASO : 0;
  return base + multa;
}

/**
 * A mensalidade está paga? Devolve COMO, ou null.
 *
 *   'checkout' → pagou pelo link (o pedido tem recibo, método, valor congelado)
 *   'manual'   → alguém deu baixa no financeiro: dinheiro na gira, PIX no
 *                telefone do Pai, filho mais velho que não usa a interface
 *
 * ── POR QUE ISTO EXISTE ───────────────────────────────────────────────────
 * "Pagou" mora em DOIS lugares, e até 01/08 só havia caminho de ida:
 *
 *   fin_mensalidade_pedidos/{filho}__{ciclo}   o Worker escreve ao confirmar
 *   fin_pagamentos/{ciclo}.{filho}             o toggle manual do financeiro
 *
 * O Worker flipava o segundo ao confirmar o primeiro (`marcarPagamentoNoFinanceiro`),
 * mas nada lia de volta. Resultado medido: filha com baixa manual ontem viu
 * "mensalidade atrasada" na área dela, com acréscimo — e teria recebido email
 * de cobrança pela lista de lembretes.
 *
 * A saída não é copiar o booleano pro pedido. É DERIVAR, todas as vezes, dos
 * dois — mesma regra do valor (MENSALIDADE.md §7): copiar faria "desmarquei no
 * financeiro" deixar o pedido pago pra sempre, que é a mesma divergência ao
 * contrário.
 *
 * `fin_pagamentos/{ciclo}` é um doc só, um mapa `{filhoId: true}`: custa UM
 * fsGet pra qualquer quantidade de filhos.
 */
export function estaPago(pedido, pagosDoCiclo, filhoId) {
  if (pedido?.pago_automatico === true || pedido?.status === 'pago') return 'checkout';
  if (pagosDoCiclo && pagosDoCiclo[filhoId] === true) return 'manual';
  return null;
}

/** O mapa `{filhoId: true}` do ciclo. Doc que não existe vira `{}`. */
async function pagosDoCiclo(ciclo, token) {
  return (await fsGet(PROJETO_PVD, 'fin_pagamentos', ciclo, { token })) || {};
}

export function precoCentavos(tipo, pedido, fonte, hoje) {
  const reais = (() => {
    // Cobrança avulsa: o Pai digitou o valor no admin. Dá pra confiar no doc
    // porque as rules só deixam o público criar com origem 'agendar_publico',
    // e update é só de quem tem login.
    if (tipo === 'sol' && pedido.origem === 'cobranca_admin' && Number(pedido.valor_proposto) > 0) {
      return Number(pedido.valor_proposto);
    }
    if (tipo === 'sol') return Number(fonte.valor) || 0;
    if (tipo === 'ins') return Number(fonte.valor) || 0;
    if (tipo === 'men') return mensalidadeReais(pedido, fonte, hoje);

    // ped: desconto afirmativo ganha da promo; promo só vale dentro do prazo.
    const afirmativo = fonte.desconto_afirmativo;
    if (pedido.desconto_afirmativo && afirmativo?.ativo && afirmativo.valor != null) {
      return Number(afirmativo.valor) || 0;
    }
    if (fonte.promo_ativa && fonte.promo_valor && fonte.promo_ate && hoje <= fonte.promo_ate) {
      return Number(fonte.promo_valor) || 0;
    }
    return Number(fonte.valor) || 0;
  })();

  return Math.round(reais * 100);
}

// Busca o item que dá o preço e calcula o valor devido, em centavos.
// Usado nas DUAS rotas — e no webhook o valor é recalculado do zero, não lido
// do pedido. Motivo: as regras do Firestore deixam o público criar o doc do
// pedido, e nada impede alguém de já criar ele com um `checkout_centavos: 1`
// plantado. Se o webhook confiasse nesse campo, dava pra montar um link de R$1
// na mão (o /links da InfinitePay é aberto), pagar, e o webhook aceitaria.
// Recalculando, o número vem sempre do produto/serviço/evento.
async function valorEsperado(tipo, pedido, env, token) {
  const t = TIPOS[tipo];
  if (tipo === 'atd') {
    const centavos = Math.round((Number(pedido.valor) || 0) * 100);
    return centavos > 0 ? { centavos, fonte: { nome: pedido.servico_nome || 'Consulta' } } : { erro: 'atendimento sem valor' };
  }
  // Cobrança só de valor: o Pai não escolheu serviço, não há fonte pra ler.
  if (tipo === 'sol' && pedido.origem === 'cobranca_admin' && !pedido.servico_id) {
    const centavos = precoCentavos(tipo, pedido, {}, hojeSP());
    return centavos > 0 ? { centavos, fonte: { nome: pedido.servico_nome || 'Terreiro do Candieiro' } } : { erro: 'cobrança sem valor' };
  }
  const refId = pedido[t.refCampo];
  if (!refId) return { erro: `pedido sem ${t.refCampo}` };

  const fonte = await fsGet(t.projetoFonte, t.fonte, refId, {
    token: t.projetoFonte === PROJETO_PVD ? token : null,
    apiKey: t.projetoFonte === PROJETO_CAND ? env.CAND_API_KEY : null,
  });
  if (!fonte) return { erro: 'item não encontrado' };

  // Data no fuso do terreiro. Em UTC, das 21h de Brasília em diante já é o dia
  // seguinte — a promo venceria e a multa cairia antes da hora.
  const centavos = precoCentavos(tipo, pedido, fonte, hojeSP());
  if (centavos <= 0) return { erro: 'item sem valor definido' };

  return { centavos, fonte };
}

// ── CHECKOUT ───────────────────────────────────────────────────────────────
// Entra: { tipo, doc_id }. Sai: { url }.
// Nada de valor no request — de propósito.

async function rotaCheckout(body, env, origem) {
  const { tipo, doc_id } = body;
  const t = TIPOS[tipo];
  if (!t) return json({ error: 'tipo inválido' }, 400);
  if (!doc_id || typeof doc_id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(doc_id)) {
    return json({ error: 'doc_id inválido' }, 400);
  }
  if (!env.INFINITEPAY_HANDLE) return json({ error: 'INFINITEPAY_HANDLE não configurado' }, 500);

  const token = await tokenGoogle(env);

  const pedido = await fsGet(PROJETO_PVD, t.colecao, doc_id, { token });
  if (!pedido) return json({ error: 'pedido não encontrado' }, 404);
  if (pedido.pago_automatico) return json({ error: 'pedido já está pago' }, 409);
  // Atendimento tem baixa manual no admin (PIX conferido, dinheiro, isento).
  if (tipo === 'atd' && (/^pago/.test(pedido.status_pagamento || '') || pedido.status_pagamento === 'isento')) {
    return json({ error: 'esta consulta já consta como paga' }, 409);
  }

  // Mensalidade tem uma segunda origem de "pago" que não vive no pedido: a
  // baixa manual do financeiro. Sem esta trava, o filho que pagou no PIX do Pai
  // abre a área dele, vê o botão, clica, e paga o mês duas vezes.
  if (tipo === 'men' && pedido.ciclo && pedido.filho_id) {
    const como = estaPago(pedido, await pagosDoCiclo(pedido.ciclo, token), pedido.filho_id);
    if (como) return json({ error: 'esta contribuição já consta como paga' }, 409);
  }

  const { centavos, fonte, erro } = await valorEsperado(tipo, pedido, env, token);
  if (erro) return json({ error: erro }, 422);

  // Preço de filho só sai pra filho identificado e dentro do limite do ano.
  if (tipo === 'sol' && fonte?.desconto_filho) {
    const filhoId = await lerSessao(env, pedido.filho_sessao);
    if (!filhoId || filhoId !== String(pedido.filho_id || '')) {
      return json({ error: 'o valor de filho precisa de identificação do filho' }, 403);
    }
    const r = await conferirDescontoFilho(token, fonte, filhoId, String(pedido.data || hojeSP()).slice(0, 4), doc_id);
    if (!r.ok) return json({ error: 'o desconto de filho deste ano já foi usado', ...r }, 422);
  }

  const order_nsu = `${tipo}_${doc_id}`;
  const descricao = (fonte.nome || fonte.titulo || pedido.produto_nome || 'Terreiro do Candieiro').slice(0, 120);

  const resp = await fetch(IP_LINKS, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      handle: env.INFINITEPAY_HANDLE,
      order_nsu,
      redirect_url: `${env.SITE_URL}/pago.html?tipo=${tipo}&id=${doc_id}`,
      webhook_url: `${origem}/webhook`, // o Worker sabe o próprio endereço: nada pra configurar
      items: [{ quantity: 1, price: centavos, description: descricao }],
      ...(pedido.nome && {
        customer: {
          name: String(pedido.nome).slice(0, 120),
          ...(pedido.email && { email: pedido.email }),
          ...(pedido.tel && { phone_number: String(pedido.tel).replace(/\D/g, '') }),
        },
      }),
    }),
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.url) {
    console.error('InfinitePay /links falhou', resp.status, JSON.stringify(data));
    return json({ error: 'não consegui criar o checkout', detalhe: data }, 502);
  }

  // Grava o valor esperado. É contra isso que o webhook vai comparar depois.
  // E corrige o campo de dinheiro do pedido: quem manda é este cálculo, não o
  // que o cliente escreveu.
  await fsPatch(PROJETO_PVD, t.colecao, doc_id, token, {
    checkout_centavos: centavos,
    checkout_order_nsu: order_nsu,
    checkout_url: data.url,
    checkout_criadoEm: new Date().toISOString(),
    ...(t.campoValor && { [t.campoValor]: centavos / 100 }),
    // Sai da fila do admin até o pagamento entrar. Só acontece aqui, depois de
    // o link existir de verdade — ver comentário do TIPOS.
    ...(t.statusAguardando && { status: t.statusAguardando }),
    // Mensalidade grava a decomposição da oferta: é o que vai virar
    // multa_aplicada / vencimento_aplicado quando pagar, sem recalcular depois.
    ...(tipo === 'men' && {
      checkout_valor_base: Number(fonte.valor) || 0,
      checkout_multa: Math.max(0, centavos / 100 - (Number(fonte.valor) || 0)),
      checkout_vencimento: vencimentoMensalidade(fonte.prazo, pedido.ciclo, pedido.venc_combinado),
    }),
  });

  return json({ url: data.url, valor_centavos: centavos });
}

// ── PAPÉIS (custom claims) ─────────────────────────────────────────────────
// Entra: { email, papeis: ['admin'] | ['financeiro','loja'] | [] }.
// Protegido pelo shared secret. Lista os papéis de um email se vier só o email.
//
// Custom claim NÃO se põe pelo console do Firebase — exige chamada privilegiada.
// O Worker já tem a service account, então é o lugar natural. Sem isso, "papel"
// seria só comentário: as rules não teriam em que se apoiar.
//
// ⚠️ O claim só entra no token DEPOIS de o usuário renovar a sessão. Quem já
// está logado precisa sair e entrar de novo, ou esperar ~1h. Por isso as rules
// têm rede de segurança por email (ver firestore.rules.pvd) — sem ela, publicar
// as rules antes de todos renovarem tranca os três apps de uma vez.

const PAPEIS_VALIDOS = ['admin', 'financeiro', 'loja'];

async function rotaPapel(body, request, env) {
  const barrado = checarSegredo(request, env);
  if (barrado) return barrado;

  const email = String(body?.email || '').trim().toLowerCase();
  if (!email || !email.includes('@')) return json({ error: 'email inválido' }, 400);

  const token = await tokenGoogle(env, ESCOPO_AUTH);
  const base = `https://identitytoolkit.googleapis.com/v1/projects/${PROJETO_PVD}/accounts`;

  // Acha o uid pelo email
  const lookup = await fetch(`${base}:lookup`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: [email] }),
  });
  const achado = await lookup.json().catch(() => ({}));
  if (!lookup.ok) return json({ error: 'lookup falhou', detalhe: achado }, 502);

  const user = achado.users?.[0];
  if (!user) return json({ error: `nenhuma conta com o email ${email}` }, 404);

  const atuais = (() => {
    try { return JSON.parse(user.customAttributes || '{}'); } catch { return {}; }
  })();

  // Sem `papeis` no body: só consulta, não escreve.
  if (!Array.isArray(body?.papeis)) {
    return json({ email, uid: user.localId, papeis_atuais: atuais });
  }

  const invalidos = body.papeis.filter((p) => !PAPEIS_VALIDOS.includes(p));
  if (invalidos.length) {
    return json({ error: `papel inválido: ${invalidos.join(', ')}`, validos: PAPEIS_VALIDOS }, 400);
  }

  const novos = {};
  for (const p of body.papeis) novos[p] = true;

  const upd = await fetch(`${base}:update`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ localId: user.localId, customAttributes: JSON.stringify(novos) }),
  });
  const res = await upd.json().catch(() => ({}));
  if (!upd.ok) return json({ error: 'não consegui gravar o papel', detalhe: res }, 502);

  return json({
    ok: true,
    email,
    uid: user.localId,
    antes: atuais,
    agora: novos,
    aviso: 'só vale no token depois de sair e entrar de novo em cada app',
  });
}

// ── LOTE DE MENSALIDADE ────────────────────────────────────────────────────
// Entra: { ciclo? }. Protegido pelo mesmo shared secret do email.
// Dois gatilhos, uma função: este endpoint (botão do admin) e o cron do dia 1.

async function rotaLote(body, request, env) {
  const barrado = checarSegredo(request, env);
  if (barrado) return barrado;

  const ciclo = body?.ciclo || cicloAtual();
  if (!/^\d{4}-\d{2}$/.test(ciclo)) return json({ error: 'ciclo inválido (use YYYY-MM)' }, 400);

  return json(await gerarLoteMensalidade(ciclo, env));
}

/**
 * Cria um pedido de mensalidade por filho pagante do ciclo.
 *
 * **Idempotente por construção**: o id é `{filho_id}__{ciclo}` e a criação usa
 * POST com documentId, que devolve 409 se já existe. Rodar duas vezes não
 * duplica nem sobrescreve — e não sobrescrever importa, porque quem já pagou
 * não pode voltar pra 'aberto'.
 *
 * O pedido nasce SEM valor. Valor e vencimento derivam de fin_filhos na hora de
 * pagar, e é isso que faz mudar o cadastro no meio do mês funcionar sem regerar
 * o lote (MENSALIDADE.md seção 7).
 */
async function gerarLoteMensalidade(ciclo, env) {
  const token = await tokenGoogle(env);
  const filhos = await fsList(PROJETO_PVD, 'fin_filhos', token);

  const pagantes = filhos.filter((f) => {
    const ativo = !f.status || f.status === 'ativo';
    const valor = Number(f.valor);
    return ativo && valor > 0; // valor 0 ou ausente = isento, não gera cobrança
  });

  let criados = 0, existentes = 0, falhas = 0;

  for (const f of pagantes) {
    const r = await fsCreateComId(PROJETO_PVD, 'fin_mensalidade_pedidos', `${f.id}__${ciclo}`, token, {
      filho_id: f.id,
      filho_nome: f.nome || '',
      ciclo,
      status: 'aberto',
      avisou_atraso: false,
      geradoEm: new Date().toISOString(),
    });
    if (r === 'criado') criados++;
    else if (r === 'existe') existentes++;
    else falhas++;
  }

  const resumo = {
    ciclo,
    filhos_lidos: filhos.length,
    pagantes: pagantes.length,
    isentos: filhos.length - pagantes.length,
    criados,
    existentes,
    falhas,
  };
  console.log('lote de mensalidade', JSON.stringify(resumo));
  return resumo;
}

// ── LEMBRETE DE VENCIMENTO ─────────────────────────────────────────────────
// Email pro filho com o valor do mês e o link já pronto. Duas rotas, e a
// separação entre elas é o ponto:
//
//   POST /lembretes { dry: true }     → só a LISTA. Não cria pedido, não gera
//                                       link, não manda nada.
//   POST /lembretes { filho_id }      → manda pra UM filho.
//
// Por que um por chamada, e não um lote: o admin revisa a lista, desmarca quem
// não deve receber, e o navegador chama esta rota uma vez por filho aprovado.
// Isso dá a barra de progresso, isola a falha num filho só, e mantém cada
// invocação do Worker longe do teto de subrequests (gerar link + email + gravar
// são 3 por filho; 48 num request só estouraria).
//
// Nada aqui dispara sozinho. O cron só conta quantos vencem amanhã e cutuca o
// admin — quem decide quem recebe é gente.
//
// Um dia antes do vencimento DE CADA UM, não numa data fixa: 45 filhos vencem
// dia 10, mas 8 vencem dia 15, 1 dia 20 e 1 no último dia do mês. Data fixa no
// dia 9 lembraria os 45 e esqueceria os outros 10.
//
// Manda pra TODOS agora. Era só pra quem tem email — 29 dos 56 — e os outros
// 27 ficavam de fora sem nada. Em 01/08 o Pai decidiu que toda notificação é
// push, e o lembrete virou push + caixa de avisos.
//
// Quem instalou recebe o toque; quem não instalou encontra o recado ao abrir a
// área. O `push` na resposta diz quantos aparelhos foram alcançados de fato,
// pra tela não fingir que chegou em todo mundo.
//
// O `email` continua na lista, e agora é só informação: serve pra você decidir
// cobrar por outro canal se quiser, não é mais o que decide quem recebe.
//
// `lembrete_enviadoEm` continua sendo gravado, mas agora ele AVISA em vez de
// bloquear: a lista mostra "já avisado" e vem desmarcado. Se o admin marcar
// de novo, manda de novo — ele viu e quis.

async function rotaLembretes(body, request, env) {
  const barrado = checarSegredo(request, env);
  if (barrado) return barrado;

  const ciclo = body?.ciclo || cicloAtual();
  if (!/^\d{4}-\d{2}$/.test(ciclo)) return json({ error: 'ciclo inválido (use YYYY-MM)' }, 400);

  if (body?.dry) return json(await listarLembretes(env, ciclo));
  if (!body?.filho_id) return json({ error: 'falta filho_id (ou use dry:true pra ver a lista)' }, 400);
  return json(await enviarLembreteDeUm(env, ciclo, String(body.filho_id)));
}

/**
 * A lista que o admin revisa antes de aprovar. Devolve TODO filho ativo pagante
 * do ciclo — não só quem vence amanhã — porque quem edita a lista precisa ver
 * também o atrasado e o que vence semana que vem. Quem pré-marcar é a tela.
 *
 * Quatro subrequests no total (token + filhos + pedidos do ciclo + baixas
 * manuais), independente de quantos filhos existam: nada aqui é um get por
 * filho.
 */
async function listarLembretes(env, ciclo) {
  const hoje = hojeSP();
  const amanha = maisDias(hoje, 1);
  const token = await tokenGoogle(env);

  const filhos = await fsList(PROJETO_PVD, 'fin_filhos', token);
  const pedidos = await fsQuery(PROJETO_PVD, 'fin_mensalidade_pedidos', token, { campo: 'ciclo', valor: ciclo });
  const porFilho = Object.fromEntries(pedidos.map((p) => [p.filho_id, p]));
  // Sem isto, quem pagou na mão entrava na lista pré-marcado e recebia email
  // cobrando — com acréscimo por atraso.
  const pagos = await pagosDoCiclo(ciclo, token);
  // Quem tem aparelho registrado. UMA query pra todos, não uma por filho: com
  // push virando o único canal, a tela precisa dizer quem vai ser alcançado de
  // verdade — e "sem app instalado" agora importa mais que "sem email".
  const comApp = new Set(
    (await fsQuery(PROJETO_PVD, 'adm_push_tokens', token, { campo: 'papel', valor: 'filho' }))
      .map((t) => t.filho_id).filter(Boolean)
  );

  const lista = [];
  for (const f of filhos) {
    if (f.status && f.status !== 'ativo') continue;
    const base = Number(f.valor);
    if (!(base > 0)) continue; // isento não recebe cobrança

    const pedido = porFilho[f.id] || { ciclo, avisou_atraso: false };
    const venc = vencimentoMensalidade(f.prazo, ciclo, pedido.venc_combinado);
    const como = estaPago(pedido, pagos, f.id);
    const valor = mensalidadeReais(pedido, f, hoje);
    const email = String(f.auth_email || f.email || '').trim();

    lista.push({
      filho_id: f.id,
      nome: f.nome || '(sem nome)',
      email: email.includes('@') ? email : null,
      push_ativo: comApp.has(f.id),
      tel: f.tel || f.telefone || null,
      base,
      valor,
      multa: Math.max(0, valor - base),
      vencimento: venc,          // null = prazo 'combinado', sem data
      // Data que o próprio filho escolheu pra este mês, se escolheu. Fica
      // separada de `vencimento` porque quem lê a lista precisa saber que a
      // data mudou — e por quem.
      venc_combinado: pedido.venc_combinado || null,
      isencao_status: pedido.isencao_status || null,  // 'pedida'|'aprovada'|'recusada'
      isencao_motivo: pedido.isencao_motivo || null,
      vence_amanha: venc === amanha,
      // Quem pagou não está atrasado, mesmo que a data já tenha passado.
      atrasado: !como && !!venc && hoje > venc,
      avisou_atraso: !!pedido.avisou_atraso,
      pago: !!como,
      pago_como: como,           // 'checkout' | 'manual' | null
      ja_avisado: !!pedido.lembrete_enviadoEm,
      avisado_em: pedido.lembrete_enviadoEm || null,
    });
  }

  lista.sort((a, b) => (a.vencimento || '9999').localeCompare(b.vencimento || '9999') || a.nome.localeCompare(b.nome));
  return { ciclo, hoje, amanha, total: lista.length, lista };
}

/** Manda o lembrete de um filho. Cria o pedido do ciclo se ainda não existir. */
async function enviarLembreteDeUm(env, ciclo, filhoId) {
  const hoje = hojeSP();
  const token = await tokenGoogle(env);

  const f = await fsGet(PROJETO_PVD, 'fin_filhos', filhoId, { token });
  if (!f) return { erro: 'filho não encontrado', filho_id: filhoId };

  // O email deixou de barrar. Em 01/08 o Pai decidiu: TODA notificação é push,
  // e o lembrete de mensalidade é uma delas. Quem não tem email deixou de ser
  // inalcançável — e eram 27 dos 56.

  const docId = `${filhoId}__${ciclo}`;
  let pedido = await fsGet(PROJETO_PVD, 'fin_mensalidade_pedidos', docId, { token });

  // Última porta antes do aviso sair. A lista já filtra, mas ela pode ter sido
  // carregada meia hora antes de você clicar em enviar — e nesse meio tempo
  // alguém pode ter dado a baixa no financeiro.
  const como = estaPago(pedido, await pagosDoCiclo(ciclo, token), filhoId);
  if (como) return { erro: `já está pago (${como})`, filho_id: filhoId };

  // O pedido do ciclo pode não existir (filho cadastrado depois do lote). O
  // Worker cria; o público não consegue — as rules negam create nesta collection.
  if (!pedido) {
    await fsCreateComId(PROJETO_PVD, 'fin_mensalidade_pedidos', docId, token, {
      filho_id: filhoId, filho_nome: f.nome || '', ciclo,
      status: 'aberto', avisou_atraso: false,
      geradoEm: new Date().toISOString(), geradoPor: 'lembrete',
    });
    pedido = { filho_id: filhoId, ciclo, status: 'aberto', avisou_atraso: false };
  }

  // Isenção aprovada zera o valor. Dizer isso aqui, e não deixar cair no
  // "valor zero (isento?)" genérico: são dois motivos diferentes de não cobrar.
  if (pedido.isencao_status === 'aprovada') {
    return { erro: 'isenção aprovada neste mês', filho_id: filhoId };
  }

  const valor = mensalidadeReais(pedido, f, hoje);
  if (!(valor > 0)) return { erro: 'valor zero (isento?)', filho_id: filhoId };

  const venc = vencimentoMensalidade(f.prazo, ciclo, pedido.venc_combinado);
  // O link continua sendo gerado, mesmo sem email pra carregar ele: é ele que
  // FIXA `checkout_centavos` no pedido, e é contra esse valor que o webhook
  // compara na hora de aceitar o pagamento. Sem isso, o filho abriria a área,
  // pagaria, e a confirmação recalcularia — que é o bug da seção 4 do
  // MENSALIDADE.md de volta.
  const link = await gerarLinkMensalidade(f, pedido, docId, valor, env, token);
  if (!link) return { erro: 'não consegui gerar o link de pagamento', filho_id: filhoId };

  await fsPatch(PROJETO_PVD, 'fin_mensalidade_pedidos', docId, token, {
    lembrete_enviadoEm: new Date().toISOString(),
    lembrete_valor: valor,
  });

  // O aviso É o lembrete agora. Push pra quem instalou, e a caixa de avisos
  // pra todo mundo — inclusive quem nunca instalar, que abre a área e lê.
  //
  // O link de pagamento não vai no texto: push não é lugar de URL longa, e a
  // área do filho já tem o botão. O `url` leva ela direto pra lá.
  const r = await avisar(env, token, {
    para: 'filho', filho_id: filhoId,
    titulo: `Sua contribuição de ${nomeDoMes(ciclo)}`,
    corpo: venc
      ? `${brl(valor)}, até ${venc.slice(8, 10)}/${venc.slice(5, 7)}. Dá pra pagar pela sua área.`
      : `${brl(valor)}. Dá pra pagar pela sua área.`,
    url: 'area-filho.html',
    tag: `mensalidade-${ciclo}`,
  });

  return {
    ok: true, filho_id: filhoId, nome: f.nome || '', valor,
    // `push: 0` não é falha: quem não instalou fica com o registro na caixa de
    // avisos, e a tela do admin mostra isso pra você saber o alcance real.
    push: r?.enviados ?? 0,
  };
}

/** Gera (ou reaproveita) o link de checkout da mensalidade e fixa o valor. */
async function gerarLinkMensalidade(filho, pedido, docId, valor, env, token) {
  const centavos = Math.round(valor * 100);
  const order_nsu = `men_${docId}`;

  const resp = await fetch(IP_LINKS, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      handle: env.INFINITEPAY_HANDLE,
      order_nsu,
      redirect_url: `${env.SITE_URL}/pago.html?tipo=men&id=${docId}`,
      items: [{ quantity: 1, price: centavos, description: `Contribuição ${nomeDoMes(pedido.ciclo)}` }],
      ...(filho.nome && { customer: { name: String(filho.nome).slice(0, 120) } }),
    }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.url) {
    console.error('link da mensalidade falhou', docId, resp.status, JSON.stringify(data));
    return null;
  }

  // Fixa o valor: é contra ele que a confirmação compara (TIPOS.valorFixado)
  await fsPatch(PROJETO_PVD, 'fin_mensalidade_pedidos', docId, token, {
    checkout_centavos: centavos,
    checkout_order_nsu: order_nsu,
    checkout_url: data.url,
    checkout_criadoEm: new Date().toISOString(),
    checkout_valor_base: Number(filho.valor) || 0,
    checkout_multa: Math.max(0, valor - (Number(filho.valor) || 0)),
    checkout_vencimento: vencimentoMensalidade(filho.prazo, pedido.ciclo, pedido.venc_combinado),
  });

  return data.url;
}

function nomeDoMes(ciclo) {
  return new Date(ciclo + '-02T00:00:00Z').toLocaleDateString('pt-BR', { month: 'long', timeZone: 'UTC' });
}
// O helper `enviarEmail` foi apagado em 01/08 junto com o lembrete por email:
// ficou sem nenhum chamador. A rota `/email` continua viva e não é contradição
// — ela manda CONFIRMAÇÃO DE COMPRA pra quem comprou pelo site, que muitas
// vezes nem é da casa. Isso é recibo, não notificação, e recibo por push não
// existe.

// ── PUSH (notificação no celular) ──────────────────────────────────────────
//
// O celular guarda o site na home (PWA) e recebe notificação mesmo com o app
// fechado. Quem entrega é o FCM — o mesmo Firebase que já é o banco. A service
// account também já existe: muda só o escopo do OAuth. Nada novo pra assinar.
//
// Onde mora o registro: `adm_push_tokens/{token}` — o id do doc É o token do
// aparelho. Isso dá duas coisas de graça: o mesmo celular re-registrando
// sobrescreve em vez de duplicar, e "só quem tem o token mexe no doc" vira uma
// regra de segurança que se sustenta sozinha (ver firestore.rules.pvd).
//
//   { papel: 'admin'|'filho', filho_id, nome, uid, ua, criadoEm }
//
// TETO DE SUBREQUESTS: cada envio é um fetch, e o Worker tem limite por
// invocação. Por isso o push por CRON só vai pro admin (poucos aparelhos), e o
// push pro filho sai um por vez, disparado pelo navegador do admin no mesmo
// laço que manda o email. Não existe fan-out pra 48 filhos dentro de um tick.

const ESCOPO_FCM = 'https://www.googleapis.com/auth/firebase.messaging';
const FCM_MAX = 20; // aparelhos por envio; acima disso o resumo diz quantos ficaram

async function rotaPush(body, request, env) {
  const barrado = checarSegredo(request, env);
  if (barrado) return barrado;
  if (!body?.titulo || !body?.corpo) return json({ error: 'faltam titulo e corpo' }, 400);
  return json(await mandarPush(env, body));
}

/**
 * Manda a notificação pros aparelhos do alvo. Alvo é `filho_id` (um filho) ou
 * `papel` (default 'admin'). Devolve o resumo — nunca lança: notificação que
 * falha não pode derrubar o pagamento nem o email que veio antes dela.
 */
async function mandarPush(env, { titulo, corpo, url, papel, filho_id, tag }) {
  try {
    const token = await tokenGoogle(env);
    const filtro = filho_id
      ? { campo: 'filho_id', valor: String(filho_id) }
      : { campo: 'papel', valor: papel || 'admin' };

    const alvos = await fsQuery(PROJETO_PVD, 'adm_push_tokens', token, filtro);
    if (!alvos.length) return { enviados: 0, aviso: 'nenhum celular registrado pra esse alvo' };

    const fcm = await tokenGoogle(env, ESCOPO_FCM);
    const lote = alvos.slice(0, FCM_MAX);
    let enviados = 0, mortos = 0, erros = 0;

    for (const a of lote) {
      const r = await fcmEnviar(fcm, a.id, { titulo, corpo, url, tag });
      if (r === 'ok') enviados++;
      else if (r === 'morto') { mortos++; await fsDelete(PROJETO_PVD, 'adm_push_tokens', a.id, token); }
      else erros++;
    }

    const resumo = { enviados, mortos, erros, alvos: alvos.length };
    if (alvos.length > lote.length) resumo.nao_tentados = alvos.length - lote.length;
    return resumo;
  } catch (e) {
    console.error('push falhou', e?.stack || e);
    return { enviados: 0, erro: String(e?.message || e) };
  }
}

// ── QUAIS ATIVIDADES SÃO DE DENTRO ────────────────────────────────────────
//
// Lista única, e é ela que decide o que o site mostra. Ficava só no cliente do
// site, num `Set` dentro do index.html: quem consultasse a collection direto
// via API via TUDO, inclusive o desenvolvimento de segunda e as obrigações.
//
// `desenvolvimento` entrou em 01/08: é o trabalho de segunda, dos médiuns, e
// não tinha tipo próprio — caía em `trabalho_interno` ou em `outro`.
const TIPOS_INTERNOS = new Set([
  'gira_fechada', 'desenvolvimento', 'trabalho_interno',
  'mutirao', 'reuniao', 'obrigacao_coletiva', 'ensaio_curimba',
]);

export function ehAtividadePublica(ev) {
  if (!ev || ev.arquivado === true) return false;
  if (ev.publico === false) return false;                 // marca manual do admin
  // `nome_publico` é a saída pro caso que o tipo sozinho não resolve: sábado
  // que tem coisa interna, mas em que a casa precisa dizer ao público que NÃO
  // tem gira aberta ("O terreiro estará fechado"). Sem isso, o site mostraria
  // "Função de barco" ou não mostraria nada — e quem vem todo sábado merece
  // saber que não tem.
  if (ev.nome_publico) return true;
  return !TIPOS_INTERNOS.has(ev.tipo);
}

/**
 * O evento como o site pode vê-lo.
 *
 * Projeta campo a campo em vez de devolver o doc inteiro: o nome interno, a
 * descrição e o que mais o admin escrever ali NÃO atravessam. Antes eu mandava
 * o documento como veio, e bastava alguém pôr uma observação interna na
 * descrição pra ela ir junto.
 */
export function paraOPublico(ev) {
  return {
    id: ev.id,
    nome: ev.nome_publico || ev.nome || '',
    data: ev.data || null,
    hora: ev.nome_publico ? '' : (ev.hora || ''),
    tipo: ev.nome_publico ? 'outro' : (ev.tipo || null),
    local: ev.nome_publico ? '' : (ev.local || ''),
    descricao: ev.nome_publico ? '' : (ev.descricao || ''),
    ingresso_slug: ev.nome_publico ? null : (ev.ingresso_slug || null),
  };
}

/**
 * A agenda que o site mostra. Pública de propósito: gira aberta é convite.
 *
 * O filtro acontece AQUI e não no navegador de quem visita. A diferença é que
 * antes o site escondia e o dado continuava aberto; agora o dado que sai já é
 * só o que pode sair.
 */
// Cada visita ao agendar e à área do filho chama /agenda, e cada chamada lia os
// eventos inteiros. 10 min de memória por instância corta isso sem atrasar giras.
let _agendaMemo = null;
async function rotaAgenda(env) {
  if (_agendaMemo && Date.now() - _agendaMemo.em < 600000) return json(_agendaMemo.dados);
  const r = await rotaAgendaFresca(env);
  try { _agendaMemo = { em: Date.now(), dados: await r.clone().json() }; } catch (e) {}
  return r;
}
async function rotaAgendaFresca(env) {
  // ⚠️ A service account é do projeto `terreiro-pvd` e NÃO alcança o
  // `terreiro-candieiro`, onde os eventos moram. Eu mandei o token daqui pra
  // lá na primeira versão, tomei 403, e escondi atrás de um `.catch(() => [])`
  // — que é justamente o padrão de falha calada que passamos o dia tirando
  // deste sistema. A agenda do site zerou e nada reclamou.
  //
  // Agora o erro sobe. Site sem agenda é ruim; site sem agenda e sem ninguém
  // saber por quê é pior.
  const token = await tokenGoogle(env);
  const eventos = await fsList(PROJETO_CAND, 'eventos', token);
  const publicas = eventos.filter(ehAtividadePublica)
    .map(paraOPublico)
    .sort((a, b) => String(a.data || '').localeCompare(String(b.data || '')));
  // Dia de desenvolvimento fecha a agenda de consultas do Pai (agendar.html).
  // Sai só a data: o nome do trabalho é interno.
  const semConsulta = eventos
    .filter((e) => e.tipo === 'desenvolvimento' && e.arquivado !== true && e.data)
    .map((e) => e.data);
  return json({ eventos: publicas, sem_consulta: semConsulta });
}

// ── O MURAL: AVISOS E PRÓXIMAS ATIVIDADES ─────────────────────────────────
//
// Isto era leitura pública direta do Firestore, e a página mostrava tudo antes
// mesmo de alguém entrar. Decisão do Pai em 01/08: não existe mais área
// externa. Quadro de avisos e agenda da casa são de quem é da casa.
//
// O que estava aberto pra internet: o mural inteiro (`adm_avisos`), a agenda de
// giras e festas (`eventos`, no projeto do site) e as inscrições nelas
// (`evento_inscricoes`) — que dizem quem vai em quê.
//
// Agora vem daqui, atrás da mesma sessão assinada do resto. Uma chamada só, e
// não três: são três coleções que a tela sempre pede juntas, e três viagens
// numa abertura de app em 3G é a diferença entre abrir e parecer travado.
/**
 * "Esta pessoa abriu o app pela tela de início, hoje."
 *
 * Dois campos em `fin_filhos`, e a diferença entre eles é a pergunta que o admin
 * faz: `pwa_em` é quando instalou (não muda mais), `pwa_visto_em` é a última vez
 * que abriu instalada — instalar e nunca voltar não é adesão.
 *
 * Escreve no máximo uma vez por dia por pessoa: sem o `pwa_visto_em` conferido
 * antes, cada abertura do app viraria uma escrita, e a área do filho recarrega o
 * mural várias vezes por sessão.
 *
 * `filho` vem de quem chamou porque o `quemFala` já leu o doc pra conferir a
 * sessão. Ler de novo aqui seria uma viagem ao Firestore por abertura de app,
 * pelo dado que já está na mão.
 */
async function marcarPwa(token, filhoId, filho) {
  const hoje = hojeSP();
  if (!filho || filho.pwa_visto_em === hoje) return;
  await fsPatch(PROJETO_PVD, 'fin_filhos', filhoId, token, {
    pwa_em: filho.pwa_em || hoje,
    pwa_visto_em: hoje,
  });
}

async function rotaMural(body, env) {
  const token = await tokenGoogle(env);
  const quem = await quemFala(body, env, token);
  if (quem.erro) return json({ error: quem.erro }, quem.status);

  // Quem abriu pela tela de início fica marcado. É a única medida de adesão que
  // existe: instalar é ato do aparelho, o navegador não avisa ninguém, e sem
  // isto "quantos instalaram" só se responde perguntando um por um.
  //
  // Começa AGORA e é esperada LÁ EMBAIXO, junto das listas — não é sequencial e
  // não é solta. Promessa sem await num Worker é morta quando a resposta sai: o
  // runtime não garante nada depois que o handler resolve, e a marca chegaria
  // umas vezes e não outras. `waitUntil` resolveria também, mas exigiria o `ctx`
  // atravessando todas as rotas por causa de uma.
  //
  // O `.catch` é o que a mantém sendo contagem e não conteúdo: se o Firestore
  // recusar a escrita, o mural continua abrindo.
  const marca = body?.pwa === true
    ? marcarPwa(token, quem.id, quem.filho).catch((e) => console.warn('pwa', e?.message || e))
    : null;

  // As três listas são as mesmas pra todo filho: ficam 2 minutos na memória
  // (ver `guardado`). O recorte por pessoa continua sendo feito abaixo.
  const [avisos, eventos, inscricoes] = await guardado('mural', FILHOS_MEMO_MS, () => Promise.all([
      fsList(PROJETO_PVD, 'adm_avisos', token).catch(() => []),
      // Mesmo caso da /agenda: se a service account não alcançar o projeto do
      // site, isto estoura em vez de devolver agenda vazia em silêncio.
      fsList(PROJETO_CAND, 'eventos', token),
      fsList(PROJETO_PVD, 'evento_inscricoes', token).catch(() => []),
  ]));
  await marca;   // aqui, e não solta: ver o comentário lá em cima

  return json({
    avisos: avisos.filter((a) => !a.arquivado),
    eventos: eventos.filter((e) => !e.arquivado),
    // Só as inscrições de quem perguntou. As dos outros não são da conta dela,
    // e mandar tudo aqui seria trocar uma collection pública por uma rota que
    // devolve o mesmo excesso.
    inscricoes: inscricoes.filter((i) => i.filho_id === quem.id),
  });
}

// ── A CAIXA DE AVISOS ──────────────────────────────────────────────────────
//
// Até aqui a notificação era o único registro dela mesma. Celular desligado,
// app não instalado, pessoa que limpou a tela — a informação sumia, e ninguém
// ficava sabendo que sumiu.
//
// Medido em 01/08, entre os 56 ativos: 31 não têm email, e o push exige
// instalar (no iPhone, obrigatoriamente). Mais da metade da casa não tinha
// nenhum canal garantido.
//
// Então a ordem se inverte. O REGISTRO passa a ser a fonte, e o push vira uma
// das formas de entregar. Quem não recebeu abre a área e o recado está lá.
//
// ── COMO "LIDO" É GUARDADO ────────────────────────────────────────────────
// Um campo por PESSOA (`adm_avisos_lidos/{filho_id}.ate`), não um por aviso.
//
// Marcar aviso a aviso pediria um doc por par pessoa×aviso, ou um array que
// cresce pra sempre. Com "li até tal hora", é um doc minúsculo por filho, o
// broadcast e o pessoal funcionam pelo mesmo caminho, e abrir a aba já é o
// gesto que marca. O que se perde é marcar um aviso do meio como não lido —
// e ninguém pediu isso.

/**
 * Registra o aviso e, se der, empurra pro celular. Nesta ordem, de propósito:
 * push que falha não pode levar o registro junto.
 *
 * `filho_id` ausente com `para: 'filho'` é recado pra casa inteira.
 */
async function avisar(env, token, { para, filho_id, filho_ids, titulo, corpo, url, tag, push = true }) {
  // 'admin' | 'filho' (com filho_id) | 'grupo' (com filho_ids) | 'todos'
  const alvo = para || (filho_id ? 'filho' : (filho_ids ? 'grupo' : 'todos'));
  try {
    await fsCreate(PROJETO_PVD, 'adm_notificacoes', token, {
      para: alvo,
      filho_id: filho_id || null,
      // A lista é gravada no aviso, e não uma referência ao grupo. É snapshot
      // de propósito: mudar quem está no grupo em dezembro não pode mudar quem
      // podia ler o recado de agosto.
      filho_ids: Array.isArray(filho_ids) ? filho_ids : null,
      titulo: String(titulo || '').slice(0, 140),
      corpo: String(corpo || '').slice(0, 400),
      url: url || null,
      tag: tag || null,
      criadoEm: new Date().toISOString(),
    });
  } catch (e) {
    console.error('não consegui registrar o aviso', e?.message || e);
  }
  // 'todos' NÃO empurra por aqui: recado pra casa inteira é fila (60 aparelhos
  // estouram o teto de subrequests numa invocação só). Quem cuida disso é o
  // `drenarFilaDeAvisos`, um lote por batida do cron.
  if (push && alvo !== 'todos') {
    return await mandarPush(env, { titulo, corpo, url, tag, papel: alvo, filho_id });
  }
  return { enviados: 0 };
}

/** Os avisos de quem chamou, do mais novo pro mais velho. */
async function rotaAvisos(body, env) {
  const token = await tokenGoogle(env);
  const quem = await quemFala(body, env, token);
  if (quem.erro) return json({ error: quem.erro }, quem.status);

  // Duas queries em vez de um OR: o `compositeFilter` com OR existe no
  // Firestore, mas exige índice composto pra ordenar junto. Duas leituras
  // simples usam o índice automático e não pedem nada de ninguém.
  const [meus, daCasa, deGrupo] = await Promise.all([
    fsQuery(PROJETO_PVD, 'adm_notificacoes', token, { campo: 'filho_id', valor: quem.id }, 60),
    fsQuery(PROJETO_PVD, 'adm_notificacoes', token, { campo: 'para', valor: 'todos' }, 60),
    // Aviso mandado pra um grupo do qual esta pessoa fazia parte na hora do
    // envio. `ARRAY_CONTAINS` usa índice automático, sem pedir índice composto.
    fsQuery(PROJETO_PVD, 'adm_notificacoes', token,
      { campo: 'filho_ids', op: 'ARRAY_CONTAINS', valor: quem.id }, 60),
  ]);

  const lidos = await fsGet(PROJETO_PVD, 'adm_avisos_lidos', quem.id, { token });
  const ate = lidos?.ate || '';

  const lista = [...meus, ...daCasa, ...deGrupo]
    .sort((a, b) => String(b.criadoEm || '').localeCompare(String(a.criadoEm || '')))
    .slice(0, 50)
    .map((n) => ({
      id: n.id,
      titulo: n.titulo || '',
      corpo: n.corpo || '',
      url: n.url || null,
      criadoEm: n.criadoEm || null,
      lido: !!ate && String(n.criadoEm || '') <= ate,
      da_casa: n.para === 'todos',
    }));

  return json({ avisos: lista, nao_lidos: lista.filter((n) => !n.lido).length });
}

/** Marca tudo até agora como lido. Chamado quando a aba de avisos abre. */
async function rotaAvisosLidos(body, env) {
  const token = await tokenGoogle(env);
  const quem = await quemFala(body, env, token);
  if (quem.erro) return json({ error: quem.erro }, quem.status);

  const ate = new Date().toISOString();
  const campos = { ate, filho_id: quem.id };
  if ((await fsCreateComId(PROJETO_PVD, 'adm_avisos_lidos', quem.id, token, campos)) === 'existe') {
    await fsPatch(PROJETO_PVD, 'adm_avisos_lidos', quem.id, token, campos);
  }
  return json({ ok: true, ate });
}

// ── FILA DE AVISO PROS FILHOS ──────────────────────────────────────────────
//
// O mural (`adm_avisos`) manda push pra casa inteira, e é a única coisa aqui
// que fala com dezenas de aparelhos de uma vez. Por isso é fila, e não laço.
//
// O teto de subrequests do Worker é POR INVOCAÇÃO, e o plano de graça dá 50.
// Um laço em 48 filhos estoura no meio e falha calado: metade recebe, metade
// não, e ninguém fica sabendo qual metade. A fila troca isso por tempo — cada
// batida do cron manda um pedaço, e a casa inteira leva ~30 minutos.
//
// A fila é a lista de APARELHOS, não de filhos: é o aparelho que custa uma
// subrequest, e um filho com celular e tablet custa dois.
const AVISO_LOTE = 15;

/**
 * Manda um lote do aviso mais antigo que ainda tem fila. Devolve null quando
 * não há nada a fazer — o caso normal, 95 batidas em cada 96.
 */
async function drenarFilaDeAvisos(env, token) {
  const fila = await fsQuery(PROJETO_PVD, 'adm_avisos', token, { campo: 'push_status', valor: 'pendente' }, 10);
  if (!fila.length) return null;

  // Mais antigo primeiro: se dois avisos saíram juntos, o que foi publicado
  // antes chega antes. Sem isto a ordem é a que o Firestore quiser.
  const aviso = fila.sort((a, b) =>
    String(a.publicadoEm || '').localeCompare(String(b.publicadoEm || '')))[0];

  // Primeira batida deste aviso: resolve quem recebe, uma vez só. Quem
  // registrar o celular depois não recebe este aviso — e é o certo, senão a
  // fila nunca fecharia.
  let restantes = Array.isArray(aviso.push_restantes) ? aviso.push_restantes : null;
  if (!restantes) {
    // Grupo escolhido no momento de publicar. Sem grupo, é a casa inteira.
    const doGrupo = Array.isArray(aviso.filho_ids) && aviso.filho_ids.length
      ? new Set(aviso.filho_ids) : null;

    restantes = (await fsQuery(PROJETO_PVD, 'adm_push_tokens', token, { campo: 'papel', valor: 'filho' }))
      .filter((t) => !doGrupo || doGrupo.has(t.filho_id))
      .map((t) => t.id);

    // O registro sai UMA vez, na largada, e alcança quem foi escolhido —
    // inclusive quem não tem celular registrado e nunca receberia o push. É o
    // ponto todo da caixa de avisos: entrega falha, registro não.
    await avisar(env, token, {
      para: doGrupo ? 'grupo' : 'todos',
      filho_ids: doGrupo ? aviso.filho_ids : null,
      titulo: aviso.titulo || 'Aviso do terreiro',
      corpo: (aviso.corpo || '').replace(/\s+/g, ' ').trim().slice(0, 400),
      url: 'area-filho.html',
      tag: `aviso-${aviso.id}`,
      push: false,
    });
  }

  const lote = restantes.slice(0, AVISO_LOTE);
  const resto = restantes.slice(lote.length);

  let enviados = 0, mortos = 0;
  if (lote.length) {
    const fcm = await tokenGoogle(env, ESCOPO_FCM);
    for (const deviceToken of lote) {
      const r = await fcmEnviar(fcm, deviceToken, {
        titulo: aviso.titulo || 'Aviso do terreiro',
        corpo: (aviso.corpo || '').replace(/\s+/g, ' ').trim().slice(0, 140),
        url: 'area-filho.html',
        tag: `aviso-${aviso.id}`,
      });
      if (r === 'ok') enviados++;
      else if (r === 'morto') mortos++;
      // Token morto não é apagado aqui de propósito: o delete é mais uma
      // subrequest por aparelho, e é justo o que a fila está economizando. O
      // caminho normal do push (mandarPush) limpa na próxima vez que passar.
    }
  }

  await fsPatch(PROJETO_PVD, 'adm_avisos', aviso.id, token, {
    push_restantes: resto,
    push_enviados: (Number(aviso.push_enviados) || 0) + enviados,
    push_status: resto.length ? 'pendente' : 'enviado',
  });

  return { aviso: aviso.id, enviados, mortos, restam: resto.length };
}

/**
 * Um aparelho. Devolve 'ok' | 'morto' | 'erro'.
 *
 * Só `data`, sem `notification`: quem desenha a notificação é o sw.js. Com as
 * duas o Chrome mostra uma e o service worker mostra outra, e aparecem duas
 * notificações pro mesmo fato.
 */
async function fcmEnviar(fcmToken, deviceToken, { titulo, corpo, url, tag }) {
  const resp = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJETO_PVD}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${fcmToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        token: deviceToken,
        data: { titulo: String(titulo), corpo: String(corpo), url: String(url || '/'), tag: String(tag || 'geral') },
        webpush: { headers: { Urgency: 'high', TTL: '86400' } },
      },
    }),
  });
  if (resp.ok) return 'ok';

  const txt = await resp.text().catch(() => '');
  // Desinstalou o app, limpou o site, ou o token expirou. Apagar é o certo:
  // token morto que fica no banco vira erro em todo envio, pra sempre.
  if (resp.status === 404 || txt.includes('UNREGISTERED') || txt.includes('INVALID_ARGUMENT')) return 'morto';
  console.error('FCM', resp.status, txt.slice(0, 300));
  return 'erro';
}

// ── O TICK ─────────────────────────────────────────────────────────────────
// Roda de 15 em 15 minutos e decide o que fazer pelo relógio de Brasília. O
// estado mora em `adm_config/push_estado`, e é ele que impede repetição: o
// digest é uma vez por dia e o lote uma vez por ciclo, mesmo com 96 batidas.

async function tick(env) {
  const token = await tokenGoogle(env);
  const hoje = hojeSP();
  const hora = horaSP();
  const minutos = minutosSP();
  const estado = (await fsGet(PROJETO_PVD, 'adm_config', 'push_estado', { token })) || {};
  const feito = [];
  const falhas = [];

  // ── POR QUE CADA PASSO É ISOLADO E GRAVA NA HORA ─────────────────────────
  //
  // A versão anterior juntava tudo num `patch` e gravava no FIM. Qualquer erro
  // depois do digest — uma query numa collection vazia, um push que estourou —
  // matava o tick antes da gravação. Aí `digest_em` nunca era salvo, e o digest
  // saía DE NOVO na batida seguinte. E na seguinte. 96 vezes por dia.
  //
  // Foi exatamente o que aconteceu: resumo do dia chegando de 15 em 15 minutos.
  //
  // Agora cada passo tem seu try/catch e grava a própria marca imediatamente.
  // Um passo que falha não leva os outros junto, e a marca de quem já rodou
  // sobrevive ao vizinho quebrado.
  const marcar = (campos) =>
    fsPatch(PROJETO_PVD, 'adm_config', 'push_estado', token, campos)
      .catch((e) => { falhas.push(`marcar:${e.message}`); });

  const passo = async (nome, fn) => {
    try { await fn(); }
    catch (e) {
      console.error(`tick/${nome}`, e?.stack || e);
      falhas.push(`${nome}:${String(e?.message || e).slice(0, 120)}`);
    }
  };

  // 1) Novidade desde o último olhar.
  //
  // Na primeira execução não avisa nada: sem marca gravada, o corte é agora.
  // Senão o primeiro tick despejaria o histórico inteiro na tela de quem acabou
  // de instalar — a estreia do recurso seria 40 notificações de coisa velha.
  //
  // A marca é gravada ANTES de mandar. Se um push falhar no meio, o pior caso é
  // perder um aviso; gravando depois, o pior caso é repetir todos pra sempre —
  // e repetir é o que ensina a pessoa a desligar a notificação.
  const agora = new Date().toISOString();
  await passo('novidades', async () => {
    const desde = estado.ultimo_olhar;
    await marcar({ ultimo_olhar: agora });
    if (!desde) return;
    for (const aviso of await novidades(token, desde)) {
      await mandarPush(env, aviso);
      feito.push(aviso.tag);
    }
  });

  // 2) O resumo do dia, às 8h.
  if (hora >= HORA_DIGEST && estado.digest_em !== hoje) {
    await passo('digest', async () => {
      await marcar({ digest_em: hoje });
      for (const aviso of await digestDoDia(env, token, hoje)) {
        await mandarPush(env, aviso);
        feito.push(aviso.tag);
      }
    });
  }

  // 3) Lote de mensalidade, dia 1 a partir das 6h.
  const ciclo = cicloAtual();
  if (hoje.endsWith('-01') && hora >= 6 && estado.lote_ciclo !== ciclo) {
    await passo('lote', async () => {
      await marcar({ lote_ciclo: ciclo });
      const r = await gerarLoteMensalidade(ciclo, env);
      feito.push(`lote:${r.criados}`);
    });
  }

  // 4) Consulta que começa em ~1h.
  //
  // A marca vive no próprio atendimento (`push_1h_em`), não no estado global: o
  // remarcar de horário tem que poder reabrir o lembrete, e uma flag no estado
  // ficaria valendo pro dia inteiro.
  await passo('consulta1h', async () => {
    for (const a of await consultasDoDia(token, hoje)) {
      const min = minutosDoDia(a.hora);
      if (min === null || a.push_1h_em === hoje) continue;
      if (!naJanelaDeUmaHora(minutos, min)) continue;

      await fsPatch(PROJETO_PVD, 'adm_atendimentos', a.id, token, { push_1h_em: hoje });
      await mandarPush(env, {
        tag: `consulta-${a.id}`,
        titulo: `Consulta às ${a.hora}`,
        corpo: `${a.consulente_nome || 'sem nome'}${a.tipo_oraculo === 'buzios' ? ' · búzios' : ''}`,
        url: 'index.html#agenda',
      });
      feito.push(`consulta1h:${a.id}`);
    }
  });

  // 5) O caixa da lojinha. Abre no dia do evento, fecha às 7h do dia seguinte.
  await passo('caixa', async () => {
    feito.push(...await cuidarDoCaixa(token, hoje, hora));
  });

  // 6) Um lote da fila de push de avisos. A fila mora no próprio aviso, não
  // aqui: um aviso apagado leva a fila dele junto, sem deixar órfão no estado.
  await passo('fila', async () => {
    const fila = await drenarFilaDeAvisos(env, token);
    if (fila) feito.push(`aviso:${fila.enviados}${fila.restam ? `+${fila.restam}` : ''}`);
  });

  // 6b) Os números grandes do admin: toda segunda às 9h (e na primeira vez).
  const segunda = new Date().toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/Sao_Paulo' }) === 'Mon';
  if (!estado.numeros_dia || (segunda && hora >= 9 && estado.numeros_dia !== hoje)) {
    await passo('numeros', async () => {
      await marcar({ numeros_dia: hoje });
      await atualizarNumeros(token);
      feito.push('numeros');
    });
  }

  // 6c) Resumo do mês, de hora em hora: pega venda do PDV e pagamento pelo
  // site, que não passam pelo admin. Nos 3 primeiros dias refaz o mês passado
  // também, pra lançamento atrasado não ficar fora.
  if (estado.resumo_hora !== `${hoje} ${hora}`) {
    await passo('resumo', async () => {
      await marcar({ resumo_hora: `${hoje} ${hora}` });
      const ciclo = cicloAtual();
      await gravarResumoDoMes(token, ciclo);
      if (Number(hoje.slice(8, 10)) <= 3) await gravarResumoDoMes(token, mesAnterior(ciclo));
      feito.push('resumo');
    });
  }

  // 7) Segunda, 9h: o email da conversão da semana.
  const diaSemana = new Date().toLocaleDateString('en-US', { weekday: 'short', timeZone: 'America/Sao_Paulo' });
  if (diaSemana === 'Mon' && hora >= 9 && estado.conversao_em !== hoje) {
    await passo('conversao', async () => {
      await marcar({ conversao_em: hoje });
      await atualizarVisitas(env);
      await emailDaConversao(env);
      feito.push('conversao');
    });
  }

  // 8) Alarme de cota do Firestore (pvd). Lê o Monitoring do Google, que não
  // gasta leitura do banco, e avisa quando o dia cruza 60% e 90% das 50 mil.
  // Sem estado: compara o total de agora com o de 15 min atrás.
  await passo('cota', async () => {
    const u = await usoFirestoreHoje(env).catch((e) => {
      if (String(e.message).includes('billing')) return null; // projeto sem faturamento: fica o aviso de 429
      throw e;
    });
    if (!u) return;
    for (const pct of [60, 90]) {
      const limite = COTA_LEITURAS * pct / 100;
      if (u.leituras >= limite && u.antes < limite) {
        const msg = `O banco já usou ${u.leituras.toLocaleString('pt-BR')} de ${COTA_LEITURAS.toLocaleString('pt-BR')} leituras grátis hoje (${pct}%). Zera ${quandoZeraCota()}. Evitem recarregar o admin à toa até lá; o agendar tem backup pelo WhatsApp.`;
        await enviarEmail(env, { to: EMAIL_CASA, subject: `Banco do terreiro em ${pct}% da cota de hoje`, text: msg }).catch(() => {});
        await mandarPush(env, { tag: `cota-${pct}`, titulo: `Banco em ${pct}% da cota de hoje`, corpo: msg, url: 'index.html' }).catch(() => {});
        feito.push(`cota:${pct}`);
      }
    }
  });

  return { hoje, hora, feito, ...(falhas.length && { falhas }) };
}

// Sem faturamento o Google não deixa ler o Monitoring, então o alarme que
// sobra é o do estouro: o primeiro tick que leva 429 do banco avisa a casa,
// uma vez por dia de cota. A marca fica no cache do Worker, porque o banco
// estourado não aceita nem a marca.
async function avisarCotaEstourada(env, e) {
  const txt = String(e?.message || e);
  if (!/\b429\b|RESOURCE_EXHAUSTED|Quota exceeded/i.test(txt)) return;
  const chave = new Request(`https://cota.local/${inicioDiaPacifico().toISOString().slice(0, 10)}`);
  if (await caches.default.match(chave)) return;
  await caches.default.put(chave, new Response('1', { headers: { 'Cache-Control': 'max-age=86400' } }));
  const msg = `O banco do terreiro estourou a cota grátis de leituras de hoje. Zera ${quandoZeraCota()}. Até lá o admin e a área do filho podem abrir vazios; o agendar segue pelo backup do WhatsApp. Evitem recarregar o admin.`;
  await enviarEmail(env, { to: EMAIL_CASA, subject: `Banco do terreiro sem cota até ${quandoZeraCota(true)}`, text: msg }).catch(() => {});
  await mandarPush(env, { tag: 'cota-estouro', titulo: `Banco sem cota até ${quandoZeraCota(true)}`, corpo: msg, url: 'index.html' }).catch(() => {});
}

// ── USO DO FIRESTORE NO DIA (cota grátis zera à meia-noite do Pacífico) ────
const COTA_LEITURAS = 50000;
const EMAIL_CASA = 'terreiro.candieiro@gmail.com';
const ESCOPO_MONITORING = 'https://www.googleapis.com/auth/monitoring.read';
function inicioDiaPacifico(agora = new Date()) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23',
    hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(agora);
  const g = (t) => Number(p.find((x) => x.type === t).value) % (t === 'hour' ? 24 : 60);
  const ms = ((g('hour') * 60 + g('minute')) * 60 + g('second')) * 1000 + agora.getMilliseconds();
  return new Date(agora.getTime() - ms);
}
/** Quando a cota volta, no relógio de Brasília. Muda com o horário de verão
 *  da Califórnia: 05:00 de novembro a março, 04:00 no resto do ano. */
function quandoZeraCota(curto = false) {
  // +26h e normaliza: cai na meia-noite seguinte mesmo em dia de 23 ou 25 horas.
  const prox = inicioDiaPacifico(new Date(inicioDiaPacifico().getTime() + 26 * 3600000));
  const f = (o) => new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', ...o }).format(prox);
  const hora = f({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const dia = f({ day: '2-digit', month: '2-digit' });
  return curto ? `${hora} de ${dia}` : `às ${hora} de ${f({ weekday: 'long' })}, ${dia} (horário de Brasília)`;
}
/** { leituras, gravacoes, antes } do dia de cota atual. `antes` = leituras até 15 min atrás. */
async function usoFirestoreHoje(env) {
  const token = await tokenGoogle(env, ESCOPO_MONITORING);
  const fim = new Date(), ini = inicioDiaPacifico(fim);
  const serie = async (metrica) => {
    const q = new URLSearchParams({
      filter: `metric.type="firestore.googleapis.com/document/${metrica}"`,
      'interval.startTime': ini.toISOString(), 'interval.endTime': fim.toISOString(),
      'aggregation.alignmentPeriod': '900s', 'aggregation.perSeriesAligner': 'ALIGN_SUM',
      'aggregation.crossSeriesReducer': 'REDUCE_SUM',
    });
    const r = await fetch(`https://monitoring.googleapis.com/v3/projects/${PROJETO_PVD}/timeSeries?${q}`, {
      headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error(`monitoring ${r.status}: ${(await r.text()).slice(0, 160)}`);
    const pts = ((await r.json()).timeSeries?.[0]?.points) || [];
    const v = (pt) => Number(pt.value.int64Value ?? pt.value.doubleValue ?? 0);
    const total = pts.reduce((a, pt) => a + v(pt), 0);
    return { total, antes: total - (pts[0] ? v(pts[0]) : 0) }; // pts[0] = os 15 min mais recentes
  };
  const [l, g] = await Promise.all([serie('read_count'), serie('write_count')]);
  return { leituras: l.total, gravacoes: g.total, antes: l.antes, desde: ini.toISOString() };
}


/**
 * O que apareceu desde a última batida. Três queries, todas por data.
 *
 * Filtra pela `origem`: pedido que o próprio admin acabou de digitar na tela
 * (`admin_manual`) não vira notificação. Avisar alguém do que ele mesmo fez
 * dois segundos atrás treina a pessoa a ignorar o aviso — e aí o dia em que
 * chegar um de verdade ela também ignora.
 */
async function novidades(token, desde) {
  const corte = new Date(desde);
  const avisos = [];

  const sols = await fsQuery(PROJETO_PVD, 'adm_solicitacoes', token,
    { campo: 'criadoEm', op: 'GREATER_THAN', valor: corte });
  // 'aguardando_pagamento' também avisa: o link do checkout sai em segundos e
  // tira o pedido de 'pendente' antes do cron passar. Sem isto, todo pedido que
  // foi pro checkout chegava calado.
  const pendentes = sols.filter((s) => (s.status === 'pendente' || s.status === 'aguardando_pagamento') && s.origem === 'agendar_publico');
  if (pendentes.length) {
    avisos.push({
      tag: 'agendamento',
      titulo: pendentes.length === 1 ? 'Novo pedido de consulta' : `${pendentes.length} pedidos de consulta`,
      corpo: pendentes.length === 1
        ? `${pendentes[0].nome || 'alguém'} — ${fmtDataHora(pendentes[0])}`
        : pendentes.map((s) => s.nome || '?').slice(0, 4).join(', '),
      url: 'index.html#solicitacoes',
    });
  }

  const peds = (await fsQuery(PROJETO_PVD, 'vendas_pedidos', token,
    { campo: 'criadoEm', op: 'GREATER_THAN', valor: corte }))
    .filter((p) => p.origem !== 'admin_manual');
  if (peds.length) {
    const total = peds.reduce((s, p) => s + (Number(p.valor) || 0), 0);
    avisos.push({
      tag: 'venda',
      titulo: peds.length === 1 ? 'Nova venda' : `${peds.length} vendas novas`,
      corpo: peds.length === 1
        ? `${peds[0].produto_nome || 'produto'} — ${brl(peds[0].valor)} · ${peds[0].nome || ''}`.trim()
        : `${brl(total)} no total`,
      url: 'index.html#pedidos',
    });
  }

  const remb = await fsQuery(PROJETO_PVD, 'fin_reembolsos', token,
    { campo: 'criadoEm', op: 'GREATER_THAN', valor: corte });
  if (remb.length) {
    avisos.push({
      tag: 'financeiro',
      titulo: remb.length === 1 ? 'Pedido de reembolso' : `${remb.length} pedidos de reembolso`,
      corpo: remb.length === 1
        ? `${remb[0].nome || '?'} — ${brl(remb[0].valor)} · ${(remb[0].descricao || '').slice(0, 60)}`
        : `${brl(remb.reduce((s, r) => s + (Number(r.valor) || 0), 0))} no total`,
      url: 'index.html#pedidos',
    });
  }

  return avisos;
}

/** Uma vez por dia, às 9h: o que está atrasado e o que vence amanhã. */
async function digestDoDia(env, token, hoje) {
  const amanha = maisDias(hoje, 1);
  const avisos = [];

  // A agenda do dia. Vem primeiro de propósito: é o que mais muda o que você
  // faz nas próximas horas, e o push empilha na ordem em que é mandado.
  const consultas = await consultasDoDia(token, hoje);
  if (consultas.length) {
    avisos.push({
      tag: 'agenda',
      titulo: `${consultas.length} consulta${consultas.length === 1 ? '' : 's'} hoje`,
      corpo: consultas.map((a) => `${a.hora || '??:??'} ${a.consulente_nome || 'sem nome'}`)
        .slice(0, 4).join(' · '),
      url: 'index.html#agenda',
    });
    // Quem paga no dia (ou ficou devendo): lembrar de cobrar antes de começar.
    const cobrar = consultas.filter((a) => !String(a.status_pagamento || '').startsWith('pago'));
    if (cobrar.length) avisos.push({
      tag: 'cobrar-hoje',
      titulo: `${cobrar.length} pra cobrar hoje`,
      corpo: cobrar.map((a) => `${a.hora || ''} ${a.consulente_nome || ''}${a.valor ? ` R$ ${a.valor}` : ''}`.trim()).slice(0, 4).join(' · '),
      url: 'index.html#agenda',
    });
  }

  // A gira de ontem, se o caixa dela fechou.
  //
  // Sai no resumo das 8h e não na hora do fechamento de propósito: o PDV fecha
  // o caixa quando a gira acaba, às vezes de madrugada. Push às 2h da manhã
  // pra dizer quanto entrou é a definição de aviso que a pessoa desliga.
  const ontem = maisDias(hoje, -1);
  const caixas = (await fsQuery(PROJETO_PVD, 'eventos_caixa', token, { campo: 'data', valor: ontem }))
    .filter((c) => c.status === 'fechado');

  if (caixas.length) {
    const vendas = await fsQuery(PROJETO_PVD, 'sales', token,
      { campo: 'eventoId', op: 'IN', valor: caixas.map((c) => c.id) }, 500).catch(() => []);

    for (const c of caixas) {
      const r = resumoDaGira(vendas.filter((v) => v.eventoId === c.id));
      const devedores = Object.values(r.porFilho).sort((a, b) => b.valor - a.valor);
      avisos.push({
        tag: `gira-${c.id}`,
        titulo: `${c.nome || 'Gira'}: ${brl(r.total)} no caixa`,
        corpo: r.total === 0
          ? 'Nenhuma venda registrada na lojinha.'
          : `${brl(r.casa)} ficou pra casa · ${r.vendas} venda${r.vendas === 1 ? '' : 's'}`
            + (devedores.length
                ? ` · deve ${brl(r.repasse)} pra ${devedores.map((f) => f.nome.split(' ')[0]).slice(0, 3).join(', ')}`
                : ''),
        url: 'index.html#giras',
      });
    }
  }

  // Tarefas com prazo vencido e ainda em aberto.
  // Só as abertas: a tarefa feita fica na coleção, e ler por prazo trazia 300 delas.
  const tarefas = (await fsQuery(PROJETO_PVD, 'adm_kanban', token,
    { campo: 'status', op: 'IN', valor: ['todo', 'doing', 'blocked'] }))
    .filter((k) => k.prazo && k.prazo < hoje && !k.arquivado);
  if (tarefas.length) {
    avisos.push({
      tag: 'tarefas',
      titulo: `${tarefas.length} tarefa${tarefas.length === 1 ? '' : 's'} atrasada${tarefas.length === 1 ? '' : 's'}`,
      corpo: tarefas.map((k) => k.titulo || 'sem título').slice(0, 3).join(' · '),
      url: 'index.html#kanban',
    });
  }

  // Contas fixas que vencem amanhã e ainda não foram pagas neste ciclo.
  const contas = await contasVencendo(token, amanha);
  if (contas.length) {
    const total = contas.reduce((s, g) => s + (Number(g.valor) || 0), 0);
    avisos.push({
      tag: 'contas',
      titulo: `${contas.length} conta${contas.length === 1 ? '' : 's'} vence${contas.length === 1 ? '' : 'm'} amanhã`,
      corpo: `${contas.map((g) => g.nome).slice(0, 3).join(' · ')} — ${brl(total)}`,
      url: 'index.html#contas',
    });
  }

  // Mensalidades vencendo amanhã. O push NÃO manda o email — ele chama o admin
  // pra revisar a lista e aprovar. A decisão continua sendo de gente.
  const { lista } = await listarLembretes(env, cicloAtual());
  // Sem `&& f.email`: o lembrete virou push + caixa de avisos, e quem não tem
  // email deixou de ser inalcançável. Eram 27 dos 56 fora da conta.
  const revisar = lista.filter((f) => f.vence_amanha && !f.pago && !f.ja_avisado);
  if (revisar.length) {
    avisos.push({
      tag: 'mensalidade',
      titulo: `${revisar.length} contribuiç${revisar.length === 1 ? 'ão vence' : 'ões vencem'} amanhã`,
      corpo: 'Abra os Lembretes, confira a lista e aprove o envio.',
      url: 'index.html#lembretes',
    });
  }

  return avisos;
}

/**
 * Uma conta fixa vence nesta data?
 *
 * `dia_venc` é campo novo: conta sem ele nunca avisa, que é o comportamento
 * certo pra quem ainda não preencheu. E dia 31 em mês de 30 cai no último dia
 * — sem essa dobra, a conta do dia 31 nunca venceria em abril, junho, setembro
 * e novembro. Mesma dobra do `'ultimo'` da mensalidade, pelo mesmo motivo.
 *
 * Exportada pura porque é regra de calendário, e calendário é onde erro passa
 * despercebido por meses: `node worker/test-contas.mjs`.
 */
export function contaVenceEm(gasto, dataISO) {
  const d = Number(gasto?.dia_venc);
  if (!d || d < 1) return false;
  const dia = Number(dataISO.slice(8, 10));
  const ultimo = ultimoDiaDoCiclo(dataISO.slice(0, 7));
  return d === dia || (d > ultimo && dia === ultimo);
}

/**
 * Consultas de um dia, em ordem de hora, sem as que não vão acontecer.
 *
 * `nao_compareceu` e `realizado` ficam de fora junto com `cancelado`: os três
 * já são passado, e lembrete de coisa que já aconteceu é ruído.
 */
async function consultasDoDia(token, dataISO) {
  const MORTOS = ['cancelado', 'nao_compareceu', 'realizado'];
  return (await fsQuery(PROJETO_PVD, 'adm_atendimentos', token, { campo: 'data', valor: dataISO }))
    .filter((a) => !MORTOS.includes(a.status_atendimento))
    .sort((a, b) => String(a.hora || '').localeCompare(String(b.hora || '')));
}

/**
 * Minutos de "HH:MM" desde a meia-noite. `null` se não der pra ler — hora vazia
 * ou torta não pode virar 0, senão toda consulta sem hora vira meia-noite e
 * dispara o lembrete na primeira batida do dia.
 */
export function minutosDoDia(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/**
 * A consulta cai na janela do lembrete de 1h?
 *
 * A janela é [45min, 75min] à frente, e não "exatamente 60": o cron bate de 15
 * em 15 minutos, então um alvo pontual seria perdido na maioria das vezes. 30
 * minutos de largura garantem exatamente uma batida dentro dela — duas nunca,
 * porque a flag no atendimento fecha a porta depois da primeira.
 */
export function naJanelaDeUmaHora(minutosAgora, minutosConsulta) {
  const falta = minutosConsulta - minutosAgora;
  return falta >= 45 && falta <= 75;
}

// ── O CAIXA DA LOJINHA ABRE E FECHA SOZINHO ───────────────────────────────
//
// Antes isso morava no PDV, e só acontecia se o tablet estivesse ligado com a
// página aberta. Tablet desligado, caixa não abria — e a venda da noite ia pro
// nada ou pra um caixa aberto na mão às pressas.
//
// Aqui roda de 15 em 15 minutos, com tablet ligado ou não.
//
// Abre no dia do evento e fecha às 7h do dia SEGUINTE, e não à meia-noite: gira
// que termina 1h da manhã tem venda depois da meia-noite. Fechar no fim do dia
// civil partiria a noite em dois caixas.
const TIPOS_COM_LOJINHA = new Set(['gira_aberta', 'festa', 'apresentacao_cultural']);
const HORA_FECHA_CAIXA = 7;

async function cuidarDoCaixa(token, hoje, hora) {
  const feito = [];

  // 1) Fecha o que ficou de ontem pra trás, depois das 7h.
  //
  // Só o que foi aberto SOZINHO. Caixa aberto na mão fica aberto até alguém
  // fechar na mão: se a pessoa abriu por um motivo que o sistema não conhece,
  // o sistema não é quem decide que acabou.
  if (hora >= HORA_FECHA_CAIXA) {
    const abertos = await fsQuery(PROJETO_PVD, 'eventos_caixa', token, { campo: 'status', valor: 'aberto' });
    for (const c of abertos.filter((c) => c.abertoAuto && c.data && c.data < hoje)) {
      await fsPatch(PROJETO_PVD, 'eventos_caixa', c.id, token, {
        status: 'fechado', fechadoEm: new Date().toISOString(), fechadoAuto: true,
      });
      feito.push(`caixa-fechou:${c.id}`);
    }
  }

  // 2) Abre o de hoje, se houver evento com lojinha e nenhum caixa aberto.
  const jaAbertos = await fsQuery(PROJETO_PVD, 'eventos_caixa', token, { campo: 'status', valor: 'aberto' });
  if (jaAbertos.length) return feito;   // manual ou automático, um por vez

  const eventos = await fsQuery(PROJETO_CAND, 'eventos', token, { campo: 'data', valor: hoje });
  const doDia = eventos
    .filter((e) => !e.arquivado && TIPOS_COM_LOJINHA.has(e.tipo))
    .sort((a, b) => String(a.hora || '').localeCompare(String(b.hora || '')));
  if (!doDia.length) return feito;

  const ev = doDia[0];
  // Não recria o caixa daquele evento nem depois de fechado: fechou, acabou.
  const doEvento = await fsQuery(PROJETO_PVD, 'eventos_caixa', token, { campo: 'siteEventoId', valor: ev.id });
  if (doEvento.some((c) => c.data === hoje)) return feito;

  await fsCreate(PROJETO_PVD, 'eventos_caixa', token, {
    nome: ev.nome || ev.titulo || 'Evento',
    siteEventoId: ev.id,
    data: hoje,
    status: 'aberto',
    abertoEm: new Date().toISOString(),
    fechadoEm: null,
    presencas: [],
    abertoAuto: true,
  });
  feito.push(`caixa-abriu:${ev.nome || ev.id}`);
  return feito;
}

// ── O FECHAMENTO DA GIRA ──────────────────────────────────────────────────
//
// A mesma conta que o financeiro faz na aba Giras. Vive aqui também porque o
// resumo das 8h precisa dela, e porque aqui ela tem teste — o financeiro é o
// espelho, e quando os dois discordarem quem manda é este.
//
// A REGRA DA CONSIGNAÇÃO, que é onde se erra: produto consignado tem
// `valor_repasse`, um valor FIXO por unidade que volta pro filho. A diferença
// entre o preço e o repasse fica pra casa.
//
// Soma item a item lendo `item.valor_repasse` — o SNAPSHOT gravado na venda —
// e nunca o produto de hoje. Mudar o repasse do produto mês que vem não pode
// reescrever o que a casa já devia.
export function resumoDaGira(vendas) {
  const total = vendas.reduce((t, v) => t + (Number(v.total) || 0), 0);
  const custo = vendas.reduce((t, v) => t + (Number(v.custoTotal) || 0), 0);

  const porFilho = {};
  let itens = 0;
  for (const v of vendas) {
    for (const i of v.items || []) {
      itens += Number(i.qty) || 0;
      if (!i.filho_id) continue;
      const devido = (Number(i.valor_repasse) || 0) * (Number(i.qty) || 0);
      if (devido <= 0) continue;
      porFilho[i.filho_id] = porFilho[i.filho_id] || { nome: i.filho_nome || '(sem nome)', valor: 0 };
      porFilho[i.filho_id].valor += devido;
    }
  }
  const repasse = Object.values(porFilho).reduce((t, f) => t + f.valor, 0);
  return { total, custo, repasse, casa: total - custo - repasse, porFilho, itens, vendas: vendas.length };
}

/** Contas fixas que vencem na data pedida e ainda não têm baixa no ciclo. */
async function contasVencendo(token, dataISO) {
  const ciclo = dataISO.slice(0, 7);
  const gastos = await fsList(PROJETO_PVD, 'fin_gastos', token);
  const pagos = (await fsGet(PROJETO_PVD, 'fin_gastos_pagos', ciclo, { token })) || {};
  return gastos.filter((g) => contaVenceEm(g, dataISO) && pagos[g.id] !== true);
}

function brl(v) {
  return `R$ ${(Number(v) || 0).toFixed(2).replace('.', ',')}`;
}
function fmtDataHora(s) {
  if (!s?.data) return s?.hora || '';
  const [a, m, d] = String(s.data).split('-');
  return `${d}/${m}${s.hora ? ` às ${s.hora}` : ''}`;
}

// ── MENSALIDADE DO FILHO ───────────────────────────────────────────────────
// Entra: { filho_id, tel4, ciclo? }. Sai: quanto ele deve neste mês e se pagou.
//
// Existe porque a area-filho.html NÃO pode ler fin_mensalidade_pedidos: a
// collection é fechada de propósito, senão qualquer visitante veria quem está
// atrasado na casa.
//
// A prova é a mesma que a página já usa: os 4 últimos dígitos do telefone
// cadastrado (ou o PIN). É fraca, e é de propósito — é o modelo de confiança que
// a área do filho já tem, e sem ela este endpoint viraria uma lista pública de
// quem deve mensalidade, o que é pior.
//
// Se o pedido do ciclo não existe ainda, o Worker CRIA. Quem não pode criar é o
// público (plantaria checkout_centavos); o Worker escreve com service account.
// Assim ninguém fica sem poder pagar por causa de lote não rodado.

async function rotaMensalidade(body, env) {
  const ciclo = body?.ciclo || cicloAtual();
  if (!/^\d{4}-\d{2}$/.test(ciclo)) return json({ error: 'ciclo inválido' }, 400);

  const token = await tokenGoogle(env);
  const quem = await quemFala(body, env, token);
  if (quem.erro) return json({ error: quem.erro }, quem.status);
  const { id: filho_id, filho } = quem;

  const base = Number(filho.valor) || 0;
  if (base <= 0) return json({ isento: true, ciclo });

  const docId = `${filho_id}__${ciclo}`;
  let pedido = await fsGet(PROJETO_PVD, 'fin_mensalidade_pedidos', docId, { token });

  if (!pedido) {
    await fsCreateComId(PROJETO_PVD, 'fin_mensalidade_pedidos', docId, token, {
      filho_id,
      filho_nome: filho.nome || '',
      ciclo,
      status: 'aberto',
      avisou_atraso: false,
      geradoEm: new Date().toISOString(),
      geradoPor: 'area-filho',
    });
    pedido = await fsGet(PROJETO_PVD, 'fin_mensalidade_pedidos', docId, { token });
    if (!pedido) return json({ error: 'não consegui abrir a mensalidade do mês' }, 500);
  }

  // Os DOIS lugares, sempre. Baixa manual no financeiro vale tanto quanto
  // pagamento pelo link — e antes desta linha ela não valia nada aqui.
  const como = estaPago(pedido, await pagosDoCiclo(ciclo, token), filho_id);
  const pago = !!como;
  const valor = mensalidadeReais(pedido, filho, hojeSP());

  return json({
    isento: false,
    ciclo,
    doc_id: docId,
    pago,
    // Baixa manual não tem valor congelado: mostra o que era devido, sem
    // acréscimo, porque cobrar multa de quem já pagou é o bug de novo.
    valor: pago ? Number(pedido.valor_cobrado) || (como === 'manual' ? base : valor) : valor,
    base,
    multa: pago ? 0 : Math.max(0, valor - base),
    vencimento: vencimentoMensalidade(filho.prazo, ciclo, pedido.venc_combinado),
    avisou_atraso: !!pedido.avisou_atraso,
    metodo: pago ? (pedido.metodo_pagamento || (como === 'manual' ? 'manual' : null)) : null,
    recibo_url: pago ? pedido.pagamento_recibo_url || null : null,
    // O que a área do filho precisa pra desenhar o cartão de ajuste do mês.
    ajuste: {
      // Só até o dia 5. A janela é do Worker, não da tela: escondendo o botão
      // no HTML o pedido continuaria passando por curl no dia 28.
      aberto: podeAjustar(ciclo),
      prazo: `${ciclo}-05`,
      venc_padrao: vencimentoMensalidade(filho.prazo, ciclo),
      venc_combinado: pedido.venc_combinado || null,
      isencao_status: pedido.isencao_status || null,
      isencao_motivo: pedido.isencao_motivo || null,
    },
  });
}

/**
 * A janela de ajuste vai do dia 1 ao dia 5 do próprio ciclo, hora de Brasília.
 *
 * Ciclo passado nunca reabre — senão em dezembro dava pra pedir isenção de
 * março, e o financeiro do ano já estava fechado. Ciclo futuro também não: o
 * filho pediria isenção de um mês que ainda não existe pra ninguém.
 */
export function podeAjustar(ciclo, hoje = hojeSP()) {
  return hoje.slice(0, 7) === ciclo && Number(hoje.slice(8, 10)) <= 5;
}

// ── O ELENCO, SEM O QUE NÃO É DE NINGUÉM ───────────────────────────────────
//
// `fin_filhos` era leitura pública. Toda página sem login lia a collection
// inteira pra montar o seletor de nomes — e junto vinham telefone, valor da
// mensalidade, data de nascimento, email e a observação interna dos 60.
//
// Pior que o vazamento: o telefone É a credencial. A área do filho entra com os
// 4 últimos dígitos, e eles estavam na mesma resposta que a lista de nomes.
// Quem lesse a collection entrava como qualquer pessoa da casa.
//
// Agora a collection é fechada e o elenco vem por aqui, sem os cinco campos.
// O custo honesto: se o Worker cair, o seletor não carrega. A área do filho já
// dependia dele pra mensalidade, checkout e push — agora depende pra abrir.
const CAMPOS_PRIVADOS = ['tel', 'pin', 'pin_hash', 'pin_criado_em', 'auth_email', 'obs', 'valor'];

// A lista pública muda pouco e cada pedido custava 76 leituras (uma por
// filho). Toda visita à área do filho, à despensa e ao cadastro pede essa lista.
// Fica 2 minutos na memória do Worker: dois filhos abrindo no mesmo minuto
// pagam uma vez. Quem acabou de responder algo atualiza a própria tela sozinho.
// A memória do isolate sozinha não segurava: o Cloudflare espalha as visitas
// por vários isolates, e cada um pagava a lista de novo. Em 27/11, dia do
// convite do censo, a cota estourou às 13h. Agora a memória vem com o cache do
// datacenter atrás (`caches.default`), que todos os isolates dali enxergam.
const _memo = new Map();
async function guardado(chave, ms, fn) {
  const m = _memo.get(chave);
  if (m && Date.now() - m.em < ms) return m.v;
  const url = `https://memo.local/${chave}`;
  const hit = await caches.default.match(url).catch(() => null);
  if (hit) { const v = await hit.json(); _memo.set(chave, { em: Date.now(), v }); return v; }
  const v = await fn();
  _memo.set(chave, { em: Date.now(), v });
  await caches.default.put(url, new Response(JSON.stringify(v), { headers: { 'Cache-Control': `max-age=${Math.round(ms / 1000)}` } })).catch(() => {});
  return v;
}
const FILHOS_MEMO_MS = 600000;
async function rotaFilhos(env) {
  return json(await guardado('filhos', FILHOS_MEMO_MS, () => listaPublicaDeFilhos(env)));
}
async function listaPublicaDeFilhos(env) {
  const token = await tokenGoogle(env);
  const filhos = await fsList(PROJETO_PVD, 'fin_filhos', token);

  // Lista negra e não branca, de propósito: campo novo no cadastro aparece
  // sozinho nas telas, como sempre apareceu. O que precisa de decisão é
  // esconder, não mostrar — e esconder está escrito ali em cima, num lugar só.
  const limpos = filhos.map((f) => {
    const out = {};
    for (const [k, v] of Object.entries(f)) {
      // Censo: o valor é sensível e fica aqui dentro. Sai só QUE respondeu.
      if (k.startsWith('censo_')) { (out.censo_ok ||= []).push(k); continue; }
      // Saúde: idem. Sai só a data da última atualização.
      if (k.startsWith('saude_') && k !== 'saude_em') continue;
      if (!CAMPOS_PRIVADOS.includes(k)) out[k] = v;
    }
    return out;
  });

  limpos.sort((a, b) => String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR'));
  return { filhos: limpos };
}

// ── PIN, SESSÃO E LIMITE DE TENTATIVA ──────────────────────────────────────
//
// O telefone deixou de ser público em 01/08, mas continuava sendo a chave. Duas
// pessoas da casa que se conhecem sabem o número uma da outra, e pronto.
//
// Agora cada um escolhe um PIN de 4 dígitos. O telefone vira só a porta da
// PRIMEIRA vez — depois disso ele não abre mais nada.
//
// ── COMO O PIN É GUARDADO ─────────────────────────────────────────────────
// HMAC-SHA256 com o `ADMIN_SECRET` do Worker como PIMENTA (pepper), não hash
// simples nem PBKDF2.
//
// O motivo é honesto: 4 dígitos são 10 mil combinações. Qualquer hash, por mais
// caro que seja, cai num sábado de GPU se o banco vazar. PBKDF2 daria a
// sensação de segurança sem a coisa.
//
// A pimenta muda o jogo porque ela NÃO está no Firestore: vive só nas variáveis
// do Worker. Vazar o banco inteiro não basta pra testar um único palpite — é
// preciso vazar o Cloudflare também. É a diferença entre "10 mil tentativas
// offline" e "não dá pra tentar".
//
// Consequência que precisa estar escrita: trocar o ADMIN_SECRET invalida os 60
// PINs de uma vez. Se um dia isso for necessário, todo mundo volta pro modo
// telefone — e é por isso que o modo telefone não pode ser removido do código.
export async function pinHash(env, filhoId, pin) {
  const chave = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(env.ADMIN_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', chave, new TextEncoder().encode(`${filhoId}:${pin}`));
  return b64url(mac);
}

/** Comparação em tempo constante. Paranoia barata, e o custo é zero. */
export function igual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ── SESSÃO ────────────────────────────────────────────────────────────────
//
// Depois do primeiro acerto o navegador guarda um token assinado, não o PIN.
// Assim o segredo não fica em disco no aparelho, e cada rota confere a
// assinatura em vez de reconferir a senha.
const SESSAO_DIAS = 30;

export async function assinarSessao(env, filhoId) {
  const exp = Math.floor(Date.now() / 1000) + SESSAO_DIAS * 86400;
  const corpo = b64url(JSON.stringify({ f: String(filhoId), e: exp }));
  return `${corpo}.${await pinHash(env, 'sessao', corpo)}`;
}

/** Devolve o filho_id se o token vale, ou null. Nunca lança. */
export async function lerSessao(env, token) {
  try {
    const [corpo, sig] = String(token || '').split('.');
    if (!corpo || !sig) return null;
    if (!igual(sig, await pinHash(env, 'sessao', corpo))) return null;
    const { f, e } = JSON.parse(atob(corpo.replace(/-/g, '+').replace(/_/g, '/')));
    if (!f || !e || e < Math.floor(Date.now() / 1000)) return null;
    return String(f);
  } catch { return null; }
}

// ── LIMITE DE TENTATIVA ───────────────────────────────────────────────────
//
// Quatro dígitos sem limite são 10 mil palpites pra quem tiver paciência e um
// laço. Cinco erros travam o cadastro por 10 minutos.
//
// O contador mora num doc por filho (`adm_tentativas/{filho_id}`), e não em
// memória: o Worker é distribuído, e uma variável de módulo contaria errado —
// cada região com a própria conta, o que na prática multiplica o limite.
// A hora do resumo do dia, no relógio de Brasília. Era 9; o Pai pediu 8.
const HORA_DIGEST = 8;

const ERROS_ATE_TRAVAR = 5;
const TRAVA_MINUTOS = 10;

async function checarTrava(token, filhoId) {
  const d = await fsGet(PROJETO_PVD, 'adm_tentativas', filhoId, { token });
  if (!d?.travado_ate) return null;
  const falta = Math.ceil((new Date(d.travado_ate).getTime() - Date.now()) / 60000);
  return falta > 0 ? falta : null;
}

async function registrarErro(token, filhoId) {
  const d = (await fsGet(PROJETO_PVD, 'adm_tentativas', filhoId, { token })) || {};
  const n = (Number(d.erros) || 0) + 1;
  const patch = { erros: n, ultimo_em: new Date().toISOString() };
  if (n >= ERROS_ATE_TRAVAR) {
    patch.travado_ate = new Date(Date.now() + TRAVA_MINUTOS * 60000).toISOString();
    patch.erros = 0; // trava e zera: a próxima rodada recomeça a contagem
  }
  // Cria, e se já existe, atualiza. O 409 do create é o que evita ler antes só
  // pra saber qual das duas chamadas fazer.
  if ((await fsCreateComId(PROJETO_PVD, 'adm_tentativas', filhoId, token, patch)) === 'existe') {
    await fsPatch(PROJETO_PVD, 'adm_tentativas', filhoId, token, patch).catch(() => {});
  }
}

async function limparErros(token, filhoId) {
  await fsPatch(PROJETO_PVD, 'adm_tentativas', filhoId, token,
    { erros: 0, travado_ate: null }).catch(() => {});
}

/**
 * Quem está falando? Aceita a sessão assinada OU a prova de 4 dígitos.
 *
 * Existe pra sessão e prova não virarem dois caminhos de código em cada rota —
 * quando isso acontece, uma delas ganha uma checagem que a outra não tem, e a
 * diferença só aparece no dia do problema.
 *
 * Devolve `{ id, filho }` no acerto, ou `{ erro, status }`.
 */
async function quemFala(body, env, token) {
  const daSessao = await lerSessao(env, body?.sessao);
  const id = daSessao || String(body?.filho_id || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return { erro: 'filho_id inválido', status: 400 };

  const filho = await fsGet(PROJETO_PVD, 'fin_filhos', id, { token });
  if (!filho) return { erro: 'filho não encontrado', status: 404 };
  if (daSessao) return { id, filho };

  const falta = await checarTrava(token, id);
  if (falta) return { erro: `Muitas tentativas. Tenta em ${falta} min.`, status: 429 };

  const digitado = String(body?.tel4 || '').replace(/\D/g, '').slice(-4);
  const tel = String(filho.tel || '').replace(/\D/g, '');
  const ok = filho.pin_hash
    ? igual(filho.pin_hash, await pinHash(env, id, digitado))
    : (tel.length >= 4 && digitado === tel.slice(-4));
  if (!ok) {
    await registrarErro(token, id);
    return { erro: 'não confere', status: 403 };
  }
  return { id, filho };
}

// ── ENTRAR: A PROVA DOS 4 DÍGITOS, AGORA DO LADO DE CÁ ─────────────────────
//
// A conferência acontecia no navegador, comparando com o telefone que a própria
// página tinha baixado. Era teatro: quem abrisse o devtools pulava.
//
// Continua sendo prova fraca — 4 dígitos, sem limite de tentativa por enquanto.
// A diferença é que agora eles são SEGREDO: não saem mais na lista de nomes. É
// o degrau que faltava pra palavra "prova" significar alguma coisa.
//
// Devolve tel e auth_email de volta: são dados da própria pessoa, e as telas de
// evento e venda usam pra preencher o formulário de quem acabou de se
// identificar.
async function rotaEntrar(body, env) {
  const { filho_id, tel4 } = body || {};
  if (!filho_id || !/^[A-Za-z0-9_-]{1,64}$/.test(String(filho_id))) {
    return json({ error: 'filho_id inválido' }, 400);
  }
  const id = String(filho_id);
  const token = await tokenGoogle(env);

  const falta = await checarTrava(token, id);
  if (falta) {
    return json({ error: `Muitas tentativas. Tenta de novo em ${falta} minuto${falta === 1 ? '' : 's'}.`, travado: true }, 429);
  }

  const filho = await fsGet(PROJETO_PVD, 'fin_filhos', id, { token });
  if (!filho) return json({ error: 'filho não encontrado' }, 404);

  const digitado = String(tel4 || '').replace(/\D/g, '').slice(-4);
  if (digitado.length !== 4) return json({ error: 'são 4 números' }, 400);

  // Quem já tem PIN entra SÓ por ele. O telefone não é aceito como alternativa
  // — se fosse, o PIN seria decoração: bastaria conhecer o número pra pular.
  const temPin = !!filho.pin_hash;
  const confere = temPin
    ? igual(filho.pin_hash, await pinHash(env, id, digitado))
    : (() => {
        const tel = String(filho.tel || '').replace(/\D/g, '');
        return tel.length >= 4 && digitado === tel.slice(-4);
      })();

  if (!confere) {
    await registrarErro(token, id);
    return json({ error: 'não confere', usando: temPin ? 'pin' : 'telefone' }, 403);
  }
  await limparErros(token, id);

  // O termo vem daqui, e não do Firestore direto, porque `adm_config` só abre
  // por `get` no doc `agendamento` — o resto exige login, e esta página não
  // tem. Quem lê é a service account. E vem no MESMO round-trip do login: uma
  // tela que precisa de duas chamadas pra saber se deve pedir aceite acaba
  // piscando o conteúdo antes de pedir.
  const termo = await fsGet(PROJETO_PVD, 'adm_config', 'lgpd', { token }).catch(() => null);
  const versaoVigente = String(termo?.termo_versao || '').trim();

  return json({
    ok: true,
    filho_id: id,
    nome: filho.nome || '',
    tel: filho.tel || '',
    auth_email: filho.auth_email || null,
    // Sem PIN ainda: a tela obriga a criar antes de mostrar a área. É uma vez
    // só, pra todo mundo, e a partir dali o telefone não abre mais porta.
    precisa_pin: !temPin,
    // Só pede aceite quando existe termo publicado E a versão que a pessoa
    // aceitou não é a vigente. Casa sem termo cadastrado não ganha modal —
    // a peça técnica fica pronta antes do texto, e não trava ninguém.
    termo: versaoVigente ? {
      versao: versaoVigente,
      texto: String(termo?.termo_texto || ''),
      precisa_aceitar: String(filho.consentimento_versao || '') !== versaoVigente,
    } : null,
    sessao: await assinarSessao(env, id),
  });
}

// ── DESCONTO DE FILHO, UMA VEZ POR ANO ─────────────────────────────────────
//
// Regra do Pai (17/12/2026, vale a partir de 2027): serviço com preço de filho
// (Búzios Filho, Baralho Filho, Bori Filho) se usa uma vez por ano do
// calendário, por GRUPO. Búzios e baralho dividem o grupo 'oraculo'; bori é
// 'bori'. O grupo mora no serviço (`desconto_filho`), e o serviço de preço
// cheio que substitui, em `servico_cheio_id`.
//
// Conta como usado: pedido do mesmo filho, mesmo grupo, mesmo ano, que pagou
// pelo checkout ou que o Pai aprovou. Pedido abandonado sem pagar não gasta.
// Quem é o filho prova a sessão do /entrar (nome + 4 dígitos ou PIN).
export async function descontoJaUsado(token, filhoId, grupo, ano, ignorarId) {
  const servicos = await fsQuery(PROJETO_PVD, 'adm_servicos', token, { campo: 'desconto_filho', valor: grupo }, 50);
  const ids = new Set(servicos.map((s) => s.id));
  const pedidos = await fsQuery(PROJETO_PVD, 'adm_solicitacoes', token, { campo: 'filho_id', valor: String(filhoId) }, 300);
  return pedidos.find((p) => p.id !== ignorarId && ids.has(p.servico_id)
    && String(p.data || '').startsWith(String(ano))
    && p.status !== 'rejeitada'
    && (p.pago_automatico || p.status === 'aprovada')) || null;
}

async function conferirDescontoFilho(token, servico, filhoId, ano, ignorarId) {
  const grupo = servico?.desconto_filho;
  if (!grupo) return { ok: true };
  const usado = await descontoJaUsado(token, filhoId, grupo, ano, ignorarId);
  if (!usado) return { ok: true };
  const cheio = servico.servico_cheio_id
    ? await fsGet(PROJETO_PVD, 'adm_servicos', servico.servico_cheio_id, { token }).catch(() => null) : null;
  return {
    ok: false, limite: true, grupo,
    usado: { data: usado.data || null, servico_nome: usado.servico_nome || null },
    cheio: cheio ? { id: servico.servico_cheio_id, nome: cheio.nome || '', slug: cheio.slug || null, valor: cheio.valor ?? null } : null,
  };
}

// Entra: { sessao, servico_id, data }. O agendar pergunta antes de criar o pedido.
async function rotaDescontoFilho(body, env) {
  const filhoId = await lerSessao(env, body?.sessao);
  if (!filhoId) return json({ error: 'sessão inválida, confere de novo' }, 403);
  const sid = String(body?.servico_id || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(sid)) return json({ error: 'servico_id inválido' }, 400);
  const token = await tokenGoogle(env);
  const servico = await fsGet(PROJETO_PVD, 'adm_servicos', sid, { token });
  if (!servico) return json({ error: 'serviço não encontrado' }, 404);
  const ano = /^\d{4}-/.test(String(body?.data || '')) ? String(body.data).slice(0, 4) : hojeSP().slice(0, 4);
  return json(await conferirDescontoFilho(token, servico, filhoId, ano, null));
}

// ── CRIAR E ZERAR O PIN ────────────────────────────────────────────────────
//
// Criar exige a prova de agora (telefone na primeira vez, PIN atual pra trocar).
// Não basta a sessão: sessão é "você entrou faz um tempo", e trocar senha é
// exatamente o momento em que isso não é suficiente.
// O filho responde à escala em que foi colocado: aceita, ou recusa dizendo por quê.
//
// Até 08/09 a escala era via de mão única. O gerador automático já era bom —
// pondera rodízio por função, cap mensal, janela histórica e futura, carona
// por casa e quem mora perto ou longe — mas ninguém do outro lado podia dizer
// "não dá". O buraco só aparecia na noite da gira.
//
// Por que passa pelo Worker e não escreve direto: `adm_escalas` aceita update
// sem login (é o que deixa a gerente da lojinha montar o plantão dela). Se o
// aceite fosse escrito daqui do navegador, qualquer um responderia no nome de
// qualquer um — e uma recusa forjada é pior que nenhuma, porque some com a
// pessoa da escala sem ela saber.
//
// A escrita devolve o ARRAY INTEIRO de alocações com uma posição trocada.
// O Firestore não tem update de item de array por índice, e ler-modificar-
// escrever aqui é aceitável: quem edita a mesma escala é o admin, na tela
// dele, e não uma fila de gente ao mesmo tempo.
async function rotaResponderEscala(body, env) {
  const escalaId = String(body?.escala_id || '');
  const resposta = String(body?.resposta || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(escalaId)) return json({ error: 'escala_id inválido' }, 400);
  if (resposta !== 'aceito' && resposta !== 'recusado') return json({ error: 'resposta inválida' }, 400);

  const motivo = String(body?.motivo || '').trim().slice(0, 200);
  // Recusa sem motivo deixa o admin com um buraco e nenhuma pista do que fazer
  // com ele. Aceite não precisa de motivo — "sim" já é a informação inteira.
  if (resposta === 'recusado' && !motivo) return json({ error: 'diga por que não pode' }, 400);

  const token = await tokenGoogle(env);
  const quem = await quemFala(body, env, token);
  if (quem.erro) return json({ error: quem.erro }, quem.status);

  const esc = await fsGet(PROJETO_PVD, 'adm_escalas', escalaId, { token });
  if (!esc) return json({ error: 'escala não encontrada' }, 404);

  const alocacoes = Array.isArray(esc.alocacoes) ? esc.alocacoes : [];
  const funcaoId = body?.funcao_id ? String(body.funcao_id) : null;
  // Sem funcao_id, responde a primeira alocação dela. Com, responde àquela —
  // dá pra estar escalado em duas funções na mesma noite.
  const i = alocacoes.findIndex((a) => a?.filho_id === quem.id && (!funcaoId || a?.funcao_id === funcaoId));
  if (i < 0) return json({ error: 'você não está nesta escala' }, 403);

  const novas = alocacoes.map((a, n) => n !== i ? a : {
    ...a,
    resposta,
    resposta_em: new Date().toISOString(),
    resposta_motivo: resposta === 'recusado' ? motivo : '',
  });

  await fsPatch(PROJETO_PVD, 'adm_escalas', escalaId, token, { alocacoes: novas });
  return json({ ok: true, resposta });
}

// Registra que a pessoa aceitou o termo de uso dos dados dela.
//
// Ser filho de um terreiro é dado SENSÍVEL pela LGPD (art. 5º, II — convicção
// religiosa e filiação a organização de caráter religioso). A base legal do
// art. 11 pra tratar dado sensível não tem hipótese que cubra "cadastro de
// membro": sobra o consentimento, e consentimento sem registro não existe.
//
// Por que passa por aqui e não escreve direto do navegador: `fin_filhos` é
// fechada pra escrita desde 01/08, e tem que continuar. Um aceite que o
// próprio titular pudesse forjar — ou que qualquer um pudesse forjar no nome
// dele — não prova nada. Quem carimba é a service account, depois de conferir
// a sessão.
//
// A versão vem do cliente de propósito: é a versão do texto que a pessoa
// LEU. Se a casa mudar o termo, o `versao` guardado deixa de bater com o
// vigente e o aceite é pedido de novo. Guardar só "aceitou: true" perderia
// isso, e é o erro clássico aqui.
async function rotaAceitarTermo(body, env) {
  const versao = String(body?.versao || '').trim().slice(0, 40);
  if (!versao) return json({ error: 'versao do termo inválida' }, 400);

  const token = await tokenGoogle(env);
  const quem = await quemFala(body, env, token);
  if (quem.erro) return json({ error: quem.erro }, quem.status);

  await fsPatch(PROJETO_PVD, 'fin_filhos', quem.id, token, {
    consentimento_versao: versao,
    consentimento_em: new Date().toISOString(),
  });
  return json({ ok: true, versao });
}

/**
 * O celular COMPLETO como prova pra quem esqueceu o PIN.
 *
 * Existe porque o chaveiro era só humano: quem esquecia parava, procurava a
 * administração e esperava. Com 56 pessoas isso acontece toda semana.
 *
 * É prova FRACA, e a diferença importa: o número circula no grupo da casa, então
 * quem está lá dentro consegue destravar a área de outro. O que segura não é o
 * segredo, são as três coisas em volta —
 *
 *   1. os 11 dígitos, não os 4 finais (que a tela de entrada já pedia)
 *   2. a trava de 5 erros por pessoa, que já existe pro PIN
 *   3. o aviso: troca por celular avisa o aparelho da pessoa E o admin. Não
 *      existe tomar a área de alguém em silêncio.
 *
 * ponytail: a prova de fundo é um canal (email/SMS) que a casa não tem pra 31
 * dos 56. Quando tiver, esta rota vira o caminho do código enviado.
 */
export function telCheioConfere(telCadastro, digitado) {
  const norm = (v) => {
    let d = String(v || '').replace(/\D/g, '');
    if (d.length > 11 && d.startsWith('55')) d = d.slice(2);   // vem com DDI
    return d.slice(-11);
  };
  const a = norm(telCadastro);
  // Cadastro sem DDD (ou vazio) não vira chave: 8 dígitos são o número da rua
  // inteira. Nesse caso a pessoa continua indo na administração.
  if (a.length < 10) return false;
  return igual(a, norm(digitado));
}

async function rotaCriarPin(body, env) {
  const { filho_id, tel4, pin } = body || {};
  if (!filho_id || !/^[A-Za-z0-9_-]{1,64}$/.test(String(filho_id))) {
    return json({ error: 'filho_id inválido' }, 400);
  }
  const id = String(filho_id);
  const novoPin = String(pin || '').replace(/\D/g, '');
  if (novoPin.length !== 4) return json({ error: 'o PIN tem 4 números' }, 400);

  // Recusa os óbvios. Não é teatro: com 10 mil combinações, quem for tentar
  // adivinhar começa por 0000, 1234 e pelo ano de nascimento.
  if (/^(\d)\1{3}$/.test(novoPin) || ['1234', '4321', '0123', '2580'].includes(novoPin)) {
    return json({ error: 'esse PIN é fácil demais. Escolhe outro.' }, 400);
  }

  const token = await tokenGoogle(env);
  const falta = await checarTrava(token, id);
  if (falta) return json({ error: `Muitas tentativas. Tenta em ${falta} min.`, travado: true }, 429);

  const filho = await fsGet(PROJETO_PVD, 'fin_filhos', id, { token });
  if (!filho) return json({ error: 'filho não encontrado' }, 404);

  const digitado = String(tel4 || '').replace(/\D/g, '').slice(-4);
  const tel = String(filho.tel || '').replace(/\D/g, '');
  // Três portas, e a mais forte vale sempre: o celular completo. Quem lembra o
  // PIN prova pelo PIN. Quem nunca teve prova pelos 4 finais — é o único
  // momento em que os 4 finais abrem porta.
  //
  // O celular vale TAMBÉM pra quem nunca criou PIN, e não é folga: ali os 4
  // finais já bastam, então exigir 11 dígitos é mais, não menos. O que muda é
  // só o aviso, que é sobre TROCA — e quem nunca teve PIN não teve nada trocado.
  const tinhaPin = !!filho.pin_hash;
  const porTelCheio = telCheioConfere(filho.tel, body?.tel_cheio);
  const confere = porTelCheio || (tinhaPin
    ? igual(filho.pin_hash, await pinHash(env, id, digitado))
    : (tel.length >= 4 && digitado === tel.slice(-4)));
  if (!confere) {
    await registrarErro(token, id);
    return json({ error: 'a prova atual não confere' }, 403);
  }

  await fsPatch(PROJETO_PVD, 'fin_filhos', id, token, {
    pin_hash: await pinHash(env, id, novoPin),
    pin_criado_em: new Date().toISOString(),
  });
  await limparErros(token, id);

  // O aviso é o que torna a prova fraca aceitável: quem tomasse a área de
  // alguém pelo número faria isso na frente da pessoa e do admin. Falhar em
  // avisar não desfaz a troca — o PIN novo já é o que vale, e devolver erro aqui
  // deixaria a pessoa achando que não trocou.
  if (porTelCheio && tinhaPin) {
    const nome = filho.nome || 'alguém';
    await Promise.all([
      avisar(env, token, {
        para: 'filho', filho_id: id,
        titulo: 'Seu PIN foi trocado',
        corpo: 'Foi destravado pelo celular do seu cadastro. Se não foi você, fala com a administração agora.',
        url: 'area-filho.html', tag: 'pin',
      }),
      avisar(env, token, {
        para: 'admin',
        titulo: 'PIN trocado pelo celular',
        corpo: `${nome} destravou o PIN provando pelo celular do cadastro.`,
        url: 'index.html', tag: 'pin',
      }),
    ]).catch((e) => console.error('aviso de troca de PIN não saiu', e?.message || e));
  }

  return json({ ok: true, sessao: await assinarSessao(env, id), destravou: porTelCheio && tinhaPin });
}

/**
 * Zera o PIN de alguém. Protegida pelo segredo do admin.
 *
 * Existe porque PIN obrigatório sem chaveiro é gente trancada do lado de fora:
 * 31 dos 56 não têm email, não há SMS, e portanto não há recuperação
 * automática possível. Quem esquece procura a administração, e a administração
 * precisa de um botão.
 *
 * Zerar devolve a pessoa pro modo telefone — ela entra com os 4 dígitos e cria
 * um PIN novo na hora seguinte.
 */
async function rotaZerarPin(body, request, env) {
  const barrado = checarSegredo(request, env);
  if (barrado) return barrado;

  const id = String(body?.filho_id || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return json({ error: 'filho_id inválido' }, 400);

  const token = await tokenGoogle(env);
  const filho = await fsGet(PROJETO_PVD, 'fin_filhos', id, { token });
  if (!filho) return json({ error: 'filho não encontrado' }, 404);

  await fsPatch(PROJETO_PVD, 'fin_filhos', id, token, { pin_hash: null, pin_criado_em: null });
  await limparErros(token, id);
  return json({ ok: true, nome: filho.nome || '', voltou_pro_telefone: true });
}

// ── REEMBOLSO PEDIDO PELO FILHO ────────────────────────────────────────────
//
// Era escrita direta em `fin_reembolsos`, e quebrou por duas regras que a
// própria collection impõe pro público: `tel` e `pix_chave` precisam ser string
// não vazia.
//
//   O PIX virou OPCIONAL em 01/08, a pedido do Pai. Sem chave, a regra recusa.
//   O TELEFONE só existia na tela se a pessoa tivesse acabado de digitar o PIN.
//   Quem entra por sessão salva — o caso normal, 30 dias — não tem, e mandava
//   string vazia.
//
// Consertar as rules seria afrouxar o que protege o formulário PÚBLICO, que
// continua precisando dos dois campos. Então o pedido do filho passa por aqui:
// o Worker sabe quem é pela sessão, pega nome e telefone do cadastro, e grava
// por service account. A tela para de precisar saber o telefone de alguém pra
// pedir reembolso.
async function rotaReembolso(body, env) {
  const token = await tokenGoogle(env);
  const quem = await quemFala(body, env, token);
  if (quem.erro) return json({ error: quem.erro }, quem.status);

  const descricao = String(body?.descricao || '').trim();
  const valor = Number(body?.valor);
  const pix = String(body?.pix_chave || '').trim();

  if (descricao.length < 2 || descricao.length > 1000) {
    return json({ error: 'conta o que você comprou' }, 400);
  }
  if (!(valor > 0) || valor >= 100000) return json({ error: 'valor inválido' }, 400);
  if (pix.length > 200) return json({ error: 'chave PIX longa demais' }, 400);

  const f = quem.filho;
  const ref = await fsCreate(PROJETO_PVD, 'fin_reembolsos', token, {
    nome: f.nome || '',
    tel: f.tel || '',
    email: f.auth_email || null,
    filho_id: quem.id,
    descricao,
    valor,
    // Mantidos como null: o financeiro lê os três de forma condicional, e
    // sumir com a chave quebraria a linha do lançamento.
    data_compra: hojeSP(),
    onde_comprou: null,
    finalidade: null,
    pix_chave: pix || null,
    pix_titular: null,
    status: 'pendente',
    origem: 'area_filho',
    criadoEm: new Date().toISOString(),
  });

  await avisar(env, token, {
    para: 'admin',
    titulo: 'Pedido de reembolso',
    corpo: `${f.nome || 'alguém'} — ${brl(valor)} · ${descricao.slice(0, 80)}`,
    url: 'index.html#pedidos',
    tag: 'reembolso',
  });

  return json({ ok: true, id: ref?.id || null });
}

/** O histórico de reembolso de quem pediu. A collection é fechada de propósito:
 *  o doc carrega chave PIX e telefone, e as rules não conseguem limitar uma
 *  query por filho sem login de verdade. Aqui a sessão resolve. */
async function rotaMeusReembolsos(body, env) {
  const token = await tokenGoogle(env);
  const quem = await quemFala(body, env, token);
  if (quem.erro) return json({ error: quem.erro }, quem.status);

  const lista = (await fsQuery(PROJETO_PVD, 'fin_reembolsos', token, { campo: 'filho_id', valor: quem.id }, 30))
    .sort((a, b) => String(b.criadoEm || '').localeCompare(String(a.criadoEm || '')))
    .slice(0, 10)
    .map((r) => ({
      id: r.id, descricao: r.descricao || '', valor: Number(r.valor) || 0,
      status: r.status || 'pendente', criadoEm: r.criadoEm || null, obs_admin: r.obs_admin || null,
    }));
  return json({ reembolsos: lista });
}

// ── QUEM JÁ SE INSCREVEU NUM EVENTO ───────────────────────────────────────
//
// `evento_inscricoes` era pública de LIST, e cada doc leva nome, telefone,
// valor e filho_id de quem se inscreveu. É a mesma coisa que fez `fin_filhos`
// fechar em 01/08 — e pior: ali o par `filho_id` + telefone é exatamente a
// credencial da área do filho pra quem ainda não criou PIN.
//
// A evento.html precisa de uma coisa só: "esta pessoa já está inscrita, e
// pagou?". É isso que sai daqui — id e status, sem nome, sem telefone, sem
// valor. Mesma escolha do /filhos.
async function rotaInscricoesDoEvento(body, env) {
  const evento_id = String(body?.evento_id || '');
  if (!evento_id || evento_id.length > 200) return json({ error: 'evento_id inválido' }, 400);

  const token = await tokenGoogle(env);
  const lista = await fsQuery(PROJETO_PVD, 'evento_inscricoes', token,
    { campo: 'evento_id', valor: evento_id }, 500);

  return json({
    inscricoes: lista.map((i) => ({
      id: i.id,
      filho_id: i.filho_id || null,
      status: i.status || 'aguardando',
    })),
  });
}

// ── VAGAS DE UM PRODUTO ───────────────────────────────────────────────────
//
// `vendas_pedidos` não tem leitura pública (nome e telefone de quem comprou),
// então o vendas.html não sabe contar. Devolve só o número: pedido cancelado
// libera a vaga, qualquer outro status ocupa, inclusive carrinho abandonado.
//
// ponytail: a página confere antes de gravar, mas quem abre o devtools passa
// por cima. Se isso acontecer, a trava vira rule com contador no produto.
async function rotaVagas(body, env) {
  const produto_id = String(body?.produto_id || '');
  if (!produto_id || produto_id.length > 200) return json({ error: 'produto_id inválido' }, 400);

  const token = await tokenGoogle(env);
  const lista = await fsQuery(PROJETO_PVD, 'vendas_pedidos', token,
    { campo: 'produto_id', valor: produto_id }, 1000);
  return json({ inscritos: lista.filter((p) => p.status !== 'cancelado').length });
}

// ── CADASTRO DE FILHO NOVO ────────────────────────────────────────────────
//
// A pessoa se cadastra pelo /cadastro-filho.html e cai em
// `adm_cadastros_filho` como pendente. Quem vira filho é o admin, ao aprovar:
// lá ele escolhe mensalidade e prazo, que a pessoa não decide.
//
// Passa pelo Worker porque a collection não tem escrita pública, e porque
// telefone repetido se confere aqui: quem já é da casa não entra na fila, e
// quem já está na fila não entra duas vezes. Compara os 8 últimos dígitos, que
// sobrevivem a DDD e 55 escritos ou não.
async function rotaCadastroFilho(body, env) {
  const nome = String(body?.nome || '').trim().replace(/\s+/g, ' ');
  const tel = String(body?.tel || '').replace(/\D/g, '');
  const email = String(body?.email || '').trim().toLowerCase();
  const nasc = String(body?.data_nascimento || '');
  const obs = String(body?.obs || '').trim();
  if (nome.length < 3 || nome.length > 120) return json({ error: 'Informe seu nome completo' }, 400);
  if (tel.length < 10 || tel.length > 13) return json({ error: 'Telefone inválido, com DDD' }, 400);
  if (email && (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return json({ error: 'Email inválido' }, 400);
  if (nasc && !/^\d{4}-\d{2}-\d{2}$/.test(nasc)) return json({ error: 'Data de nascimento inválida' }, 400);
  if (obs.length > 1000) return json({ error: 'Texto longo demais' }, 400);

  const token = await tokenGoogle(env);
  const fim = (t) => String(t || '').replace(/\D/g, '').slice(-8);
  const filhos = await fsList(PROJETO_PVD, 'fin_filhos', token);
  if (filhos.some((f) => fim(f.tel) === fim(tel))) return json({ ok: true, ja_filho: true });
  const pendentes = (await fsList(PROJETO_PVD, 'adm_cadastros_filho', token))
    .filter((c) => c.status === 'pendente');
  if (pendentes.some((c) => fim(c.tel) === fim(tel))) return json({ ok: true, ja_na_fila: true });
  // ponytail: teto contra robô, sem captcha. Fila cheia = alguém olhar.
  if (pendentes.length >= 50) return json({ error: 'Muitos cadastros na fila. Fala com a gente no WhatsApp.' }, 429);

  await fsCreate(PROJETO_PVD, 'adm_cadastros_filho', token, {
    nome, tel, email: email || null, data_nascimento: nasc || null,
    mora_perto: body?.mora_perto === true, trabalha_clt: body?.trabalha_clt === true,
    obs, status: 'pendente', criadoEm: new Date().toISOString(),
  });
  await avisar(env, token, {
    para: 'admin',
    titulo: 'Cadastro de filho pra aprovar',
    corpo: nome,
    url: 'index.html#filhos',
    tag: 'cadastro-filho',
  });
  return json({ ok: true });
}

// ── PEDIDO DE ACESSO AO PDV ───────────────────────────────────────────────
// Entra: { nome, email, senha }. Público, como o /cadastro-filho.
//
// A conta nasce DESABILITADA. Não é detalhe: a regra genérica do Firestore
// libera leitura pra qualquer conta autenticada, então conta que loga antes de
// ser aprovada lê o banco inteiro — contabilidade, filhos, config. Desabilitada,
// ela nem consegue token. Quem habilita é o /pdv-aprovar, junto com o papel.
//
// O doc em `pdv_cadastros` usa o uid como id: um pedido por conta, e o
// /pdv-aprovar acha a conta sem procurar.
const PVD_API_KEY = 'AIzaSyCVGBtxNCj4iE3OsBY4KD_eYlYXL3SGgs4'; // a mesma que está no HTML dos apps
// Espelho da rede de segurança das rules (ehAdmin em firestore.rules.pvd).
const ADMINS_POR_EMAIL = ['hunter.soares.c@gmail.com', 'nandomacedo42@gmail.com'];

async function rotaPdvCadastro(body, env) {
  const nome = String(body?.nome || '').trim().replace(/\s+/g, ' ');
  const email = String(body?.email || '').trim().toLowerCase();
  const senha = String(body?.senha || '');
  if (nome.length < 3 || nome.length > 120) return json({ error: 'Informe seu nome completo' }, 400);
  if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'Email inválido' }, 400);
  if (senha.length < 8 || senha.length > 100) return json({ error: 'A senha precisa ter pelo menos 8 caracteres' }, 400);

  const token = await tokenGoogle(env);
  const pendentes = (await fsList(PROJETO_PVD, 'pdv_cadastros', token)).filter((c) => c.status === 'pendente');
  if (pendentes.some((c) => c.email === email)) return json({ ok: true, ja_na_fila: true });
  // ponytail: teto contra robô, sem captcha. Fila cheia = alguém olhar.
  if (pendentes.length >= 20) return json({ error: 'Muitos pedidos na fila. Fala com a gente no WhatsApp.' }, 429);

  const tokenAuth = await tokenGoogle(env, ESCOPO_AUTH);
  const resp = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${PROJETO_PVD}/accounts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokenAuth}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: senha, displayName: nome, disabled: true }),
  });
  const conta = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    if (String(conta?.error?.message || '').includes('EMAIL_EXISTS')) {
      return json({ error: 'Esse email já tem conta. Tenta entrar, ou fala com quem cuida do sistema.' }, 409);
    }
    console.error('pdv-cadastro: criar conta', resp.status, JSON.stringify(conta));
    return json({ error: 'Não consegui criar a conta agora. Tenta de novo.' }, 502);
  }

  await fsCreateComId(PROJETO_PVD, 'pdv_cadastros', conta.localId, token, {
    nome, email, status: 'pendente', criadoEm: new Date().toISOString(),
  });
  await avisar(env, token, {
    para: 'admin',
    titulo: 'Pedido de acesso ao PDV',
    corpo: `${nome} · ${email}`,
    url: 'https://vendas.terreirodocandieiro.com.br/',
    tag: 'pdv-cadastro',
  });
  return json({ ok: true });
}

// ── APROVAR OU RECUSAR O ACESSO ───────────────────────────────────────────
// Entra: { idToken, uid, aprovar }. Quem chama é o admin logado no PDV.
//
// Sem shared secret de propósito: o segredo teria que morar no navegador, e
// segredo no navegador é de quem abrir o devtools. A prova aqui é o ID token
// do Firebase — o Google confere a assinatura no lookup, e a resposta diz o
// email e os papéis de quem chamou.
export async function rotaPdvAprovar(body, env) {
  const uid = String(body?.uid || '');
  if (!body?.idToken || !uid) return json({ error: 'faltam idToken e uid' }, 400);

  const quem = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${PVD_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: body.idToken }),
  }).then((r) => r.json()).catch(() => ({}));
  const eu = quem.users?.[0];
  if (!eu) return json({ error: 'sessão inválida, entra de novo' }, 401);
  const papeis = (() => { try { return JSON.parse(eu.customAttributes || '{}'); } catch { return {}; } })();
  if (!papeis.admin && !ADMINS_POR_EMAIL.includes(String(eu.email || '').toLowerCase())) {
    return json({ error: 'só admin aprova acesso' }, 403);
  }

  const token = await tokenGoogle(env);
  const pedido = await fsGet(PROJETO_PVD, 'pdv_cadastros', uid, { token });
  if (!pedido || pedido.status !== 'pendente') return json({ error: 'pedido não está pendente' }, 409);

  const tokenAuth = await tokenGoogle(env, ESCOPO_AUTH);
  const base = `https://identitytoolkit.googleapis.com/v1/projects/${PROJETO_PVD}/accounts`;
  // Aprovar = habilita + papel loja numa chamada só. Recusar = apaga a conta:
  // conta desabilitada esquecida é lixo, e o email fica livre pra pedir de novo.
  const resp = body.aprovar === true
    ? await fetch(`${base}:update`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenAuth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ localId: uid, disableUser: false, customAttributes: JSON.stringify({ loja: true }) }),
      })
    : await fetch(`${base}:delete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenAuth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ localId: uid }),
      });
  if (!resp.ok) {
    console.error('pdv-aprovar', resp.status, await resp.text());
    return json({ error: 'não consegui mudar a conta' }, 502);
  }

  await fsPatch(PROJETO_PVD, 'pdv_cadastros', uid, token, {
    status: body.aprovar === true ? 'aprovado' : 'recusado',
    julgadoPor: eu.email || null,
    julgadoEm: new Date().toISOString(),
  });
  return json({ ok: true });
}

// ── O FILHO EDITANDO O PRÓPRIO CADASTRO ────────────────────────────────────
//
// Dois campos, e os dois a página pedia direto ao Firestore: data de nascimento
// (pra entrar na lista de aniversariantes) e email (pra receber lembrete).
//
// Nenhum dos dois funcionava. As rules de `fin_filhos` liberam escrita pro
// admin e, por campo, pro financeiro — nunca pro público. O filho apertava
// Salvar e via "Erro ao salvar. Tenta de novo." todas as vezes. Não era calado,
// mas era indistinguível de instabilidade, então virou paisagem.
//
// Agora passa por aqui, com a mesma prova do /entrar, e são só estes dois
// campos: o resto do cadastro continua sendo da administração.
async function rotaMeuCadastro(body, env) {
  const { data_nascimento, auth_email, mora_perto, trabalha_clt } = body || {};
  const token = await tokenGoogle(env);
  const quem = await quemFala(body, env, token);
  if (quem.erro) return json({ error: quem.erro }, quem.status);
  const filho_id = quem.id;

  const patch = {};
  if (data_nascimento !== undefined) {
    const d = String(data_nascimento);
    // Data de verdade, e no passado. `new Date` sozinho aceita '2026-02-31' e
    // rola pra março calado, então o round-trip é a checagem.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || new Date(d + 'T12:00:00Z').toISOString().slice(0, 10) !== d) {
      return json({ error: 'data de nascimento inválida' }, 400);
    }
    if (d >= hojeSP()) return json({ error: 'data de nascimento no futuro' }, 400);
    patch.data_nascimento = d;
  }
  if (auth_email !== undefined) {
    const e = String(auth_email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) || e.length > 200) {
      return json({ error: 'email inválido' }, 400);
    }
    patch.auth_email = e;
  }
  // Só o que é conhecimento DELE. Posto, padrinho, valor e prazo são decisão da
  // casa, e deixar alguém declarar o próprio posto é deixar a pessoa se dar uma
  // função. Campo da casa não entra nesta lista, nunca.
  if (mora_perto !== undefined) patch.mora_perto = !!mora_perto;
  if (trabalha_clt !== undefined) patch.trabalha_clt = !!trabalha_clt;
  // Censo: só valor da lista, e só o próprio filho responde. Ver filhos.js.
  for (const { campo } of CENSO) {
    if (body?.[campo] === undefined) continue;
    if (!respostaCensoValida(campo, body[campo])) return json({ error: 'resposta inválida' }, 400);
    patch[campo] = body[campo];
  }

  // Ficha de saúde e emergência: só o filho escreve. Vazio apaga. Ver filhos.js.
  let mexeuSaude = false;
  for (const { campo } of SAUDE) {
    if (body?.[campo] === undefined) continue;
    const r = validarSaude(campo, body[campo]);
    if (!r.ok) return json({ error: 'resposta inválida: ' + campo }, 400);
    patch[campo] = r.valor;
    mexeuSaude = true;
  }
  if (mexeuSaude) patch.saude_em = new Date().toISOString();

  if (!Object.keys(patch).length) return json({ error: 'nada pra salvar' }, 400);

  patch.atualizadoEm = new Date().toISOString();
  await fsPatch(PROJETO_PVD, 'fin_filhos', String(filho_id), token, patch);
  return json({ ok: true, ...patch });
}

/**
 * A ficha de saúde do próprio filho, pra ele reler e mudar. Só quem prova ser
 * a pessoa (sessão ou PIN, pelo quemFala) recebe; o /filhos nunca devolve isso.
 */
async function rotaMinhaSaude(body, env) {
  const token = await tokenGoogle(env);
  const quem = await quemFala(body, env, token);
  if (quem.erro) return json({ error: quem.erro }, quem.status);
  const f = quem.filho; // o quemFala já leu o documento
  const ficha = {};
  for (const { campo } of SAUDE) if (f[campo] != null) ficha[campo] = f[campo];
  return json({ ok: true, ficha, saude_em: f.saude_em || null });
}

/**
 * O admin avisa um filho. Protegida pelo segredo.
 *
 * Existe porque o financeiro decide coisas SOBRE uma pessoa (isenção aprovada,
 * reembolso pago) e escrevia só no Firestore. Quem escreveu "não vou conseguir
 * pagar este mês" — que é difícil de escrever — só descobria a resposta se
 * abrisse o app por conta própria e fosse procurar.
 *
 * Com o email fora do jogo, esta rota é o único caminho de resposta que existe.
 */
async function rotaAvisarFilho(body, request, env) {
  const barrado = checarSegredo(request, env);
  if (barrado) return barrado;

  const { filho_id, titulo, corpo, url, tag } = body || {};
  if (!filho_id || !/^[A-Za-z0-9_-]{1,64}$/.test(String(filho_id))) {
    return json({ error: 'filho_id inválido' }, 400);
  }
  if (!titulo) return json({ error: 'falta titulo' }, 400);

  const token = await tokenGoogle(env);
  const r = await avisar(env, token, {
    para: 'filho', filho_id: String(filho_id),
    titulo, corpo: corpo || '', url: url || 'area-filho.html', tag: tag || null,
  });
  return json({ ok: true, push: r?.enviados ?? 0 });
}

// ── AJUSTE DA MENSALIDADE PELO FILHO ───────────────────────────────────────
// Entra: { filho_id, tel4, tipo, data?, motivo? }. Tipo é 'data' ou 'isencao'.
//
// Existe porque a conversa sobre "não vou conseguir pagar este mês" acontecia
// no WhatsApp e morria lá: o financeiro continuava contando com o dinheiro, o
// lembrete continuava saindo, e a multa caía em cima de quem tinha avisado.
//
// Regra permanente — mudar o prazo de todos os meses, virar isento de vez — NÃO
// passa por aqui. Isso é conversa com o Pai, e continua sendo. Esta rota mexe
// num mês, uma vez, e o mês é o corrente.
//
// A prova é a mesma do /mensalidade: 4 últimos dígitos do telefone. Fraca, e de
// propósito — é o modelo de confiança que a área do filho já tem.

/**
 * A data escolhida serve? Tem que ser deste ciclo, e não pode ser pra trás.
 *
 * O piso é hoje, não o dia 1: escolher uma data que já passou seria escolher
 * a multa, e o filho quase nunca quer isso — quando quer, é engano.
 */
export function dataDeAjusteValida(data, ciclo, hoje) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(data || ''))) return false;
  if (String(data).slice(0, 7) !== ciclo) return false;
  if (Number(String(data).slice(8, 10)) > ultimoDiaDoCiclo(ciclo)) return false;
  return String(data) >= hoje;
}

async function rotaMensalidadeAjuste(body, env) {
  const { tipo, data, motivo } = body || {};
  const ciclo = cicloAtual();
  const hoje = hojeSP();

  if (tipo !== 'data' && tipo !== 'isencao') {
    return json({ error: "tipo tem que ser 'data' ou 'isencao'" }, 400);
  }
  if (!podeAjustar(ciclo, hoje)) {
    return json({ error: `a janela deste mês fechou no dia 5 (${ciclo}-05)` }, 409);
  }

  const token = await tokenGoogle(env);
  const quem = await quemFala(body, env, token);
  if (quem.erro) return json({ error: quem.erro }, quem.status);
  const { id: filho_id, filho } = quem;

  if (!(Number(filho.valor) > 0)) return json({ error: 'você já é isento', isento: true }, 409);
  if (tipo === 'data' && !dataDeAjusteValida(data, ciclo, hoje)) {
    return json({ error: 'a data tem que ser deste mês e não pode ser pra trás' }, 400);
  }

  const docId = `${filho_id}__${ciclo}`;
  let pedido = await fsGet(PROJETO_PVD, 'fin_mensalidade_pedidos', docId, { token });

  // Mesma razão do /mensalidade: o pedido pode não existir ainda, e ninguém
  // pode ficar sem avisar por causa de lote não rodado.
  if (!pedido) {
    await fsCreateComId(PROJETO_PVD, 'fin_mensalidade_pedidos', docId, token, {
      filho_id, filho_nome: filho.nome || '', ciclo,
      status: 'aberto', avisou_atraso: false,
      geradoEm: new Date().toISOString(), geradoPor: 'ajuste',
    });
    pedido = { ciclo, status: 'aberto' };
  }

  // Quem já pagou não ajusta nada. Sem isto dava pra pagar dia 2 e pedir
  // isenção dia 3, e o financeiro ficaria com um mês pago e isento ao mesmo
  // tempo — dois números verdadeiros contando a mesma coisa duas vezes.
  if (estaPago(pedido, await pagosDoCiclo(ciclo, token), filho_id)) {
    return json({ error: 'este mês já está pago', pago: true }, 409);
  }
  // Isenção já julgada não volta pra fila pela porta do filho.
  if (pedido.isencao_status === 'aprovada' || pedido.isencao_status === 'recusada') {
    return json({ error: `a isenção deste mês já foi ${pedido.isencao_status}`, isencao_status: pedido.isencao_status }, 409);
  }

  const texto = String(motivo || '').trim().slice(0, 500);
  const patch = tipo === 'data'
    ? {
        venc_combinado: String(data),
        venc_combinado_em: new Date().toISOString(),
        venc_combinado_motivo: texto,
      }
    : {
        isencao_status: 'pedida',
        isencao_pedida_em: new Date().toISOString(),
        isencao_motivo: texto,
      };

  await fsPatch(PROJETO_PVD, 'fin_mensalidade_pedidos', docId, token, patch);

  // O Pai precisa saber na hora: é decisão dele, e ela tem prazo.
  await mandarPush(env, {
    tag: `ajuste-${filho_id}`,
    titulo: tipo === 'data' ? 'Filho remarcou a contribuição' : 'Pedido de isenção do mês',
    corpo: tipo === 'data'
      ? `${filho.nome || 'alguém'} vai pagar dia ${String(data).slice(8, 10)}`
      : `${filho.nome || 'alguém'} — ${texto || 'sem motivo escrito'}`.slice(0, 140),
    url: 'index.html#lembretes',
  });

  return json({ ok: true, ciclo, tipo, ...patch });
}

// ── STATUS ─────────────────────────────────────────────────────────────────
// Entra: { tipo, doc_id, transaction_nsu?, slug?, receipt_url? }.
// Sai: { pago, metodo, recibo_url, divergente }.
//
// Existe pra tela de retorno (pago.html) poder dizer a verdade. Ela não
// consegue ler o pedido no Firestore (as rules exigem auth, e é pra exigir).
//
// E faz mais do que ler: se o pedido ainda não está pago e a volta trouxe
// transaction_nsu + slug, ele CONFIRMA na InfinitePay ali mesmo. Assim a
// confirmação não depende do webhook chegar — que é justamente o que falhou
// no primeiro teste. Webhook e volta são dois caminhos pro mesmo lugar, e
// quem chegar primeiro resolve; o segundo vê que já está pago e não faz nada.
//
// Público, sem segredo: precisa do id do pedido pra perguntar, a resposta não
// leva nome nem telefone de ninguém, e o que decide é o payment_check.

async function rotaStatus(body, env) {
  const { tipo, doc_id, transaction_nsu, slug, receipt_url } = body;
  const t = TIPOS[tipo];
  if (!t) return json({ error: 'tipo inválido' }, 400);
  if (!doc_id || typeof doc_id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(doc_id)) {
    return json({ error: 'doc_id inválido' }, 400);
  }

  const token = await tokenGoogle(env);
  const pedido = await fsGet(PROJETO_PVD, t.colecao, doc_id, { token });
  if (!pedido) return json({ error: 'pedido não encontrado' }, 404);

  const responder = (p) => json({
    pago: p.pago_automatico === true,
    metodo: p.pago_automatico ? p.metodo_pagamento || null : null,
    recibo_url: p.pagamento_recibo_url || null,
    divergente: !!p.pagamento_suspeito,
  });

  if (pedido.pago_automatico === true || pedido.pagamento_suspeito) return responder(pedido);
  if (!transaction_nsu || !slug) return responder(pedido);

  // O log não pode derrubar o webhook: `fsCreate` agora lança, e um log
  // perdido é infinitamente melhor que um pagamento recusado por causa dele.
  const registrar = (resultado, detalhe) =>
    fsCreate(PROJETO_PVD, 'adm_webhook_log', token, {
      recebidoEm: new Date().toISOString(),
      resultado,
      detalhe: detalhe || null,
      order_nsu: `${tipo}_${doc_id}`,
      transaction_nsu: transaction_nsu || null,
      corpo_cru: `via /status (volta do checkout): ${JSON.stringify(body).slice(0, 2000)}`,
    }).catch((e) => console.error('log falhou', e));

  const r = await confirmarNaInfinitePay(
    {
      tipo, t, doc_id, pedido,
      order_nsu: `${tipo}_${doc_id}`,
      transaction_nsu,
      invoice_slug: slug,
      receipt_url,
    },
    env,
    token,
    registrar
  );

  if (r.ok) {
    return json({ pago: true, metodo: r.metodo === 'pix' ? 'pix' : 'cartao', recibo_url: receipt_url || null, divergente: false });
  }
  if (r.http === 422) return json({ pago: false, divergente: true });
  return json({ pago: false, divergente: false });
}

// ── WEBHOOK ────────────────────────────────────────────────────────────────
// A InfinitePay não assina o webhook, então o corpo dele não é prova de nada.
// A prova vem do payment_check + da comparação de valor.

async function rotaWebhook(body, env) {
  const { order_nsu, transaction_nsu, invoice_slug, capture_method, receipt_url, installments } = body;

  // Grava TODO webhook que chega, com o corpo cru e o desfecho, em
  // adm_webhook_log. Sem isso, webhook que falha é invisível: a InfinitePay
  // não mostra o erro e o log do Cloudflare expira. Dá pra ler no Firebase
  // Console → Firestore → adm_webhook_log.
  const token = await tokenGoogle(env);
  // O log não pode derrubar o webhook: `fsCreate` agora lança, e um log
  // perdido é infinitamente melhor que um pagamento recusado por causa dele.
  const registrar = (resultado, detalhe) =>
    fsCreate(PROJETO_PVD, 'adm_webhook_log', token, {
      recebidoEm: new Date().toISOString(),
      resultado,
      detalhe: detalhe || null,
      order_nsu: order_nsu || null,
      transaction_nsu: transaction_nsu || null,
      corpo_cru: JSON.stringify(body).slice(0, 4000),
    }).catch((e) => console.error('log falhou', e));

  if (!order_nsu) {
    await registrar('recusado', 'sem order_nsu no corpo do webhook');
    return json({ error: 'sem order_nsu' }, 400);
  }

  const [tipo, doc_id] = String(order_nsu).split('_');
  const t = TIPOS[tipo];
  if (!t || !doc_id) {
    await registrar('recusado', `order_nsu fora do formato esperado: ${order_nsu}`);
    return json({ error: 'order_nsu desconhecido' }, 400);
  }
  const pedido = await fsGet(PROJETO_PVD, t.colecao, doc_id, { token });
  if (!pedido) {
    await registrar('recusado', `pedido ${t.colecao}/${doc_id} não existe`);
    return json({ error: 'pedido não existe' }, 400);
  }

  // Já processado: responde ok sem escrever de novo (a InfinitePay reenvia).
  if (pedido.pagamento_transaction_nsu && pedido.pagamento_transaction_nsu === transaction_nsu) {
    await registrar('repetido', 'mesmo transaction_nsu já processado');
    return json({ success: true, ja_processado: true });
  }

  const r = await confirmarNaInfinitePay(
    { tipo, t, doc_id, pedido, order_nsu, transaction_nsu, invoice_slug, capture_method, receipt_url, installments },
    env,
    token,
    registrar
  );

  if (r.ok) return json({ success: true });
  return json({ error: r.erro }, r.http);
}

// ── CONFIRMAÇÃO ────────────────────────────────────────────────────────────
// O ato de marcar pago mora aqui, num lugar só, porque tem dois caminhos que
// levam a ele:
//
//   webhook  — a InfinitePay avisa. Pega quem fechou a aba e foi embora.
//   volta    — a pessoa cai no pago.html, que traz transaction_nsu e slug na
//              URL. Pega quando o webhook não chega.
//
// Os dois passam pelas MESMAS duas provas: payment_check confirma na
// InfinitePay, e o valor é recalculado da fonte e comparado. Por isso não
// importa que os dados da volta venham do cliente: ele pode inventar um
// transaction_nsu, mas não consegue fazer o payment_check dizer "paid" pro
// nosso handle com o nosso order_nsu.
async function confirmarNaInfinitePay(d, env, token, registrar = () => {}) {
  const { tipo, t, doc_id, pedido, order_nsu, transaction_nsu, invoice_slug } = d;

  // 1ª prova: a própria InfinitePay confirma.
  const checkResp = await fetch(IP_CHECK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      handle: env.INFINITEPAY_HANDLE,
      order_nsu,
      transaction_nsu,
      slug: invoice_slug,
    }),
  });
  const check = await checkResp.json().catch(() => ({}));

  if (!checkResp.ok || check.paid !== true) {
    console.warn('payment_check negou', order_nsu, checkResp.status, JSON.stringify(check));
    await registrar('nao_confirmado', `payment_check HTTP ${checkResp.status}: ${JSON.stringify(check).slice(0, 500)}`);
    return { erro: 'pagamento não confirmado', http: 400 }; // 400 = InfinitePay tenta de novo
  }

  // 2ª prova: o valor cobrado bate com o que a gente cobrou.
  //
  // De onde sai o "esperado" depende do tipo (ver TIPOS.valorFixado):
  //   recalculado → onde o público cria o pedido e nada gravado é confiável
  //   fixado      → o que foi oferecido no link. A comparação é contra a OFERTA,
  //                 não contra o valor de agora: se o cadastro do filho mudou
  //                 depois do link, quem pagou o que a tela mostrava pagou certo.
  let esperado, erro;
  if (t.valorFixado) {
    esperado = Number(pedido.checkout_centavos) || 0;
    if (!esperado) erro = 'pedido sem checkout_centavos (link nunca foi gerado?)';
  } else {
    ({ centavos: esperado, erro } = await valorEsperado(tipo, pedido, env, token));
  }

  const cobrado = Number(check.amount) || 0;
  if (erro || !esperado) {
    console.error('sem valor esperado', order_nsu, erro);
    await registrar('recusado', `sem valor esperado: ${erro || 'zero'}`);
    return { erro: erro || 'pedido sem valor esperado', http: 400 };
  }
  if (cobrado < esperado) {
    console.error(`valor menor que o esperado: ${cobrado} < ${esperado}`, order_nsu);
    await fsPatch(PROJETO_PVD, t.colecao, doc_id, token, {
      pagamento_suspeito: `cobrado ${cobrado} < esperado ${esperado}`,
      pagamento_suspeitoEm: new Date().toISOString(),
    });
    await registrar('valor_divergente', `cobrado ${cobrado} < esperado ${esperado}`);
    return { erro: 'valor divergente', http: 422 }; // 422 não pede retry: não vai melhorar
  }

  // capture_method só vem no webhook; na volta pega o do payment_check.
  const metodo = d.capture_method || check.capture_method;

  await fsPatch(PROJETO_PVD, t.colecao, doc_id, token, {
    ...(t.statusPago && { status: t.statusPago }),
    metodo_pagamento: metodo === 'pix' ? 'pix' : 'cartao',
    pago_automatico: true,
    pagoEm: new Date().toISOString(),
    pagamento_transaction_nsu: transaction_nsu || null,
    pagamento_slug: invoice_slug || null,
    pagamento_centavos: cobrado,
    pagamento_parcelas: Number(d.installments || check.installments) || 1,
    pagamento_recibo_url: d.receipt_url || null,
    comprovante_anexado: true, // pagou pelo checkout: não precisa mandar print
    // O admin lê status_pagamento no atendimento, não pago_automatico.
    ...(tipo === 'atd' && { status_pagamento: metodo === 'pix' ? 'pago_pix' : 'pago_cartao', pago_em: new Date().toISOString() }),
    // Mensalidade congela o que foi cobrado — daqui pra frente mudar o cadastro
    // do filho não reescreve o passado.
    ...(tipo === 'men' && {
      valor_cobrado: cobrado / 100,
      multa_aplicada: Number(pedido.checkout_multa) || 0,
      vencimento_aplicado: pedido.checkout_vencimento || null,
    }),
  });

  // O financeiro renderiza o booleano fin_pagamentos/{ciclo}.{filho}. Flipar
  // aqui é o que faz a mensalidade se marcar sozinha lá, sem mexer naquele app.
  if (tipo === 'men' && pedido.filho_id && pedido.ciclo) {
    await marcarPagamentoNoFinanceiro(pedido.ciclo, pedido.filho_id, token, registrar);
  }

  await registrar('pago', `${t.colecao}/${doc_id} marcado pago, ${cobrado} centavos`);

  if (tipo === 'atd') await emailConsultaPaga(doc_id, pedido, metodo === 'pix' ? 'pago_pix' : 'pago_cartao', env, token, registrar);

  // Notificação no celular do admin. Dinheiro que entra é a coisa que ele mais
  // quer saber na hora, e aqui é o único ponto por onde toda entrada passa.
  // Não precisa de cron: o pagamento avisa a si mesmo.
  await mandarPush(env, {
    tag: 'venda',
    titulo: tipo === 'men' ? 'Contribuição paga' : tipo === 'ins' || tipo === 'atd' ? 'Pagamento confirmado' : 'Pagou · falta você aprovar',
    corpo: `${pedido.filho_nome || pedido.nome || pedido.consulente_nome || pedido.produto_nome || 'pedido'} — ${brl(cobrado / 100)} no ${metodo === 'pix' ? 'PIX' : 'cartão'}`,
    url: tipo === 'men' ? 'index.html#filhos' : tipo === 'atd' ? 'index.html#agenda' : tipo === 'sol' ? 'index.html#solicitacoes' : 'index.html#pedidos',
  });

  return { ok: true, centavos: cobrado, metodo };
}

/**
 * fin_pagamentos/{ciclo} é um mapa { filhoId: true }. Um doc por mês, e é o que
 * o financeiro lê. Escreve só o campo do filho, sem tocar nos outros.
 *
 * Falha aqui NÃO derruba a confirmação: o pagamento já está registrado no
 * pedido, e o toggle manual do financeiro continua existindo pra isso.
 */
async function marcarPagamentoNoFinanceiro(ciclo, filhoId, token, registrar = () => {}) {
  if (!/^\d{4}-\d{2}$/.test(String(ciclo)) || !/^[A-Za-z0-9_-]{1,64}$/.test(String(filhoId))) {
    await registrar('aviso', `ciclo ou filho_id fora do formato: ${ciclo} / ${filhoId}`);
    return;
  }
  try {
    // Backtick no fieldPath porque id do Firestore pode começar com dígito ou
    // ter '-', e aí o caminho sem quote é inválido.
    const mask = `updateMask.fieldPaths=${encodeURIComponent('`' + filhoId + '`')}`;
    const url = `${fsUrl(PROJETO_PVD, 'fin_pagamentos', ciclo)}?${mask}`;
    const resp = await fetch(url, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { [filhoId]: { booleanValue: true } } }),
    });
    if (!resp.ok) throw new Error(`${resp.status} ${await resp.text()}`);
  } catch (e) {
    console.error('flip do fin_pagamentos falhou', ciclo, filhoId, e);
    await registrar('aviso', `pago, mas não marquei fin_pagamentos/${ciclo}: ${e.message}`);
  }
}

// ── FIRESTORE REST ─────────────────────────────────────────────────────────
// Sem SDK: o Firebase Admin não roda em Worker. REST v1 na mão.

function fsUrl(projeto, colecao, id) {
  return `https://firestore.googleapis.com/v1/projects/${projeto}/databases/(default)/documents/${colecao}/${id}`;
}

async function fsGet(projeto, colecao, id, { token, apiKey } = {}) {
  const url = fsUrl(projeto, colecao, id) + (apiKey ? `?key=${apiKey}` : '');
  const resp = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`Firestore GET ${colecao}/${id}: ${resp.status} ${await resp.text()}`);
  const doc = await resp.json();
  return desembrulha({ mapValue: { fields: doc.fields || {} } });
}

/** Lista uma collection inteira, paginando. Devolve [{id, ...campos}]. */
async function fsList(projeto, colecao, token) {
  const base = `https://firestore.googleapis.com/v1/projects/${projeto}/databases/(default)/documents/${colecao}`;
  const out = [];
  let pageToken = '';

  do {
    const url = `${base}?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!resp.ok) throw new Error(`Firestore LIST ${colecao}: ${resp.status} ${await resp.text()}`);
    const data = await resp.json();
    for (const d of data.documents || []) {
      out.push({
        id: d.name.split('/').pop(),
        ...desembrulha({ mapValue: { fields: d.fields || {} } }),
      });
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  return out;
}

/**
 * Query com filtro, numa subrequest só. Devolve [{id, ...campos}].
 *
 * Existe porque o teto de subrequests do Worker é por invocação: ler o pedido
 * de 48 filhos com 48 `fsGet` estoura sozinho, e a mesma leitura cabe numa
 * query. Filtro é `{campo, valor, op}` (op default EQUAL) ou uma lista deles.
 *
 * Um filtro de igualdade ou de intervalo num campo só usa o índice automático
 * do Firestore — não precisa criar índice composto pra nada daqui.
 */
async function fsQuery(projeto, colecao, token, filtros, limite = 300) {
  const lista = (Array.isArray(filtros) ? filtros : [filtros]).map((f) => ({
    fieldFilter: {
      field: { fieldPath: f.campo },
      op: f.op || 'EQUAL',
      value: f.valor instanceof Date ? { timestampValue: f.valor.toISOString() } : embrulha(f.valor),
    },
  }));

  const url = `https://firestore.googleapis.com/v1/projects/${projeto}/databases/(default)/documents:runQuery`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: colecao }],
        where: lista.length === 1 ? lista[0] : { compositeFilter: { op: 'AND', filters: lista } },
        limit: limite,
      },
    }),
  });
  if (!resp.ok) throw new Error(`Firestore QUERY ${colecao}: ${resp.status} ${await resp.text()}`);

  const linhas = await resp.json();
  return (Array.isArray(linhas) ? linhas : [])
    .filter((l) => l.document)
    .map((l) => ({
      id: l.document.name.split('/').pop(),
      ...desembrulha({ mapValue: { fields: l.document.fields || {} } }),
    }));
}

/** Conta sem ler os documentos: o Firestore cobra 1 leitura a cada 1000 contados. */
async function fsCount(projeto, colecao, token, filtro) {
  const url = `https://firestore.googleapis.com/v1/projects/${projeto}/databases/(default)/documents:runAggregationQuery`;
  const structuredQuery = { from: [{ collectionId: colecao }] };
  if (filtro) structuredQuery.where = { fieldFilter: { field: { fieldPath: filtro.campo }, op: filtro.op || 'EQUAL', value: embrulha(filtro.valor) } };
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredAggregationQuery: { structuredQuery, aggregations: [{ alias: 'n', count: {} }] } }),
  });
  if (!resp.ok) throw new Error(`Firestore COUNT ${colecao}: ${resp.status} ${await resp.text()}`);
  const [r] = await resp.json();
  return Number(r?.result?.aggregateFields?.n?.integerValue || 0);
}

// Os números grandes do admin (filhos ativos, consulentes) moram num doc só,
// adm_config/numeros, atualizado toda segunda por contagem (1 leitura cada).
// Antes o admin lia as coleções inteiras pra contar a cada abertura.
async function atualizarNumeros(token) {
  const c = (col, filtro) => fsCount(PROJETO_PVD, col, token, filtro);
  const [filhos, afastados, inativos, consulentes, arquivados] = await Promise.all([
    c('fin_filhos'), c('fin_filhos', { campo: 'status', valor: 'afastado' }), c('fin_filhos', { campo: 'status', valor: 'inativo' }),
    c('adm_consulentes'), c('adm_consulentes', { campo: 'arquivado', valor: true }),
  ]);
  const numeros = { filhos_ativos: filhos - afastados - inativos, consulentes: consulentes - arquivados, em: new Date().toISOString() };
  await fsPatch(PROJETO_PVD, 'adm_config', 'numeros', token, numeros);
  return numeros;
}

// ── RESUMO DO MÊS (UNIFICACAO.md fase 2) ─────────────────────────────────
// adm_resumo/AAAA-MM: o que a Visão geral do dinheiro mostra, num doc só.
// Antes o financeiro lia `sales` inteira (e mais sete coleções) a cada aberta.
// A conta é a MESMA do renderVisao do financeiro (js/app.js), copiada, não
// reinventada: entradas = mensalidade paga + lojinha + doações + eventos;
// saídas = fixos (cadastro todo) + compras do mês + avulsos do mês.
const mesSP = (ts) => ts ? new Date(ts).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7) : '';
const somaValor = (xs, campo = 'valor') => xs.reduce((t, x) => t + (Number(x[campo]) || 0), 0);
const dois = (n) => Math.round(n * 100) / 100;
export const mesAnterior = (ciclo) => { const [a, m] = ciclo.split('-').map(Number); return m === 1 ? `${a - 1}-12` : `${a}-${String(m - 1).padStart(2, '0')}`; };

export function resumirMes(mes, d) {
  const doMes = (xs) => (xs || []).filter((x) => mesSP(x.ts) === mes);
  const lojinha = somaValor(doMes(d.sales).filter((v) => !v.cancelada), 'total');
  const pagos = d.pagos || {};
  const filhos = d.filhos || [];
  const valorFilho = (f) => Number(f?.valor) || 0;
  const mensalidades = filhos.filter((f) => pagos[f.id]).reduce((t, f) => t + valorFilho(f), 0);
  const esperado = filhos.reduce((t, f) => t + valorFilho(f), 0);
  const doacoes = somaValor(doMes(d.doacoes));
  const eventos = somaValor(doMes(d.eventos));
  const fixosLista = (d.gastos || []).filter((g) => !g.subtipo || g.subtipo === 'fixo');
  const fixos = somaValor(fixosLista);
  const compras = somaValor(doMes(d.gastosVar));
  const avulsos = somaValor(doMes(d.gastosAvulso));
  const entradas = mensalidades + lojinha + doacoes + eventos;
  const saidas = fixos + compras + avulsos;
  return {
    mes,
    entradas: { mensalidades: dois(mensalidades), lojinha: dois(lojinha), doacoes: dois(doacoes), eventos: dois(eventos), total: dois(entradas) },
    saidas: {
      fixos: dois(fixos), compras: dois(compras), avulsos: dois(avulsos), total: dois(saidas),
      contas: fixosLista.filter((g) => Number(g.valor) > 0).map((g) => ({ nome: String(g.nome || ''), valor: dois(Number(g.valor)) })),
    },
    mensalidade: { pago: dois(mensalidades), esperado: dois(esperado), n_pagos: filhos.filter((f) => pagos[f.id]).length, n_filhos: filhos.length },
    dividas: dois(somaValor(d.dividas || [])),
    caixa: dois(entradas - saidas),
    em: new Date().toISOString(),
  };
}

async function gravarResumoDoMes(token, mes) {
  const [ano, m] = mes.split('-').map(Number);
  // Janela larga em UTC (um dia de folga de cada lado); o recorte fino é o mesSP.
  const de = new Date(Date.UTC(ano, m - 1, 1) - 86400000), ate = new Date(Date.UTC(ano, m, 1) + 86400000);
  const noMes = (col) => fsQuery(PROJETO_PVD, col, token,
    [{ campo: 'ts', op: 'GREATER_THAN_OR_EQUAL', valor: de }, { campo: 'ts', op: 'LESS_THAN', valor: ate }], 5000);
  const [sales, doacoes, eventos, gastosVar, gastosAvulso, gastos, filhos, dividas, pagos] = await Promise.all([
    noMes('sales'), noMes('fin_doacoes'), noMes('fin_eventos'), noMes('fin_gastos_var'), noMes('fin_gastos_avulso'),
    fsList(PROJETO_PVD, 'fin_gastos', token), fsList(PROJETO_PVD, 'fin_filhos', token), fsList(PROJETO_PVD, 'fin_dividas', token),
    fsGet(PROJETO_PVD, 'fin_pagamentos', mes, { token }),
  ]);
  const r = resumirMes(mes, { sales, doacoes, eventos, gastosVar, gastosAvulso, gastos, filhos, dividas, pagos: pagos || {} });
  await fsPatch(PROJETO_PVD, 'adm_resumo', mes, token, r);
  return r;
}

// Entra: { mes }. O admin chama depois de gravar dinheiro. Sem login de
// propósito: só reconta, e não devolve nada. O que segura abuso é o piso de
// 1 minuto: chamar em laço custa 1 leitura, não o mês inteiro.
async function rotaResumo(body, env) {
  const mes = String(body?.mes || '');
  if (!/^\d{4}-\d{2}$/.test(mes)) return json({ error: 'mes no formato AAAA-MM' }, 400);
  const token = await tokenGoogle(env);
  const atual = await fsGet(PROJETO_PVD, 'adm_resumo', mes, { token });
  if (atual?.em && Date.now() - new Date(atual.em).getTime() < 60000) return json({ ok: true, recente: true });
  await gravarResumoDoMes(token, mes);
  return json({ ok: true });
}

/** Apaga um doc. Usado só pra tirar token de push morto. 404 não é erro. */
async function fsDelete(projeto, colecao, id, token) {
  const resp = await fetch(fsUrl(projeto, colecao, encodeURIComponent(id)), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok && resp.status !== 404) {
    console.error(`Firestore DELETE ${colecao}/${id}: ${resp.status}`);
  }
}

/**
 * Cria doc com id escolhido. Devolve 'criado' | 'existe' | 'erro'.
 *
 * O 409 do Firestore é o que dá idempotência ao lote de graça: não precisa ler
 * antes pra saber se já existe, e não há risco de sobrescrever quem já pagou.
 */
async function fsCreateComId(projeto, colecao, id, token, campos) {
  const url =
    `https://firestore.googleapis.com/v1/projects/${projeto}/databases/(default)/documents/${colecao}` +
    `?documentId=${encodeURIComponent(id)}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: embrulha(campos).mapValue.fields }),
  });
  if (resp.ok) return 'criado';
  if (resp.status === 409) return 'existe';
  console.error(`Firestore CREATE ${colecao}/${id}: ${resp.status} ${await resp.text()}`);
  return 'erro';
}

// Cria doc com id automático. Usado só pelo log de webhook.
/**
 * Cria doc com id automático. Devolve `{ id }`.
 *
 * LANÇA quando falha. Antes só imprimia no console e seguia como se tivesse
 * gravado — e isso passou a importar quando o pedido de reembolso do filho
 * começou a vir por aqui: uma escrita que falha em silêncio devolveria "ok"
 * pra alguém que ficaria esperando o dinheiro.
 *
 * Quem chama por conveniência (log de webhook, registro de aviso) já envolve
 * em try/catch ou em `.catch()`, porque falhar ali não pode derrubar o que
 * veio antes.
 */
async function fsCreate(projeto, colecao, token, campos) {
  const url = `https://firestore.googleapis.com/v1/projects/${projeto}/databases/(default)/documents/${colecao}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: embrulha(campos).mapValue.fields }),
  });
  if (!resp.ok) throw new Error(`Firestore CREATE ${colecao}: ${resp.status} ${await resp.text()}`);
  const doc = await resp.json().catch(() => ({}));
  return { id: String(doc.name || '').split('/').pop() || null };
}

async function fsPatch(projeto, colecao, id, token, campos) {
  const mask = Object.keys(campos).map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
  const resp = await fetch(`${fsUrl(projeto, colecao, id)}?${mask}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: embrulha(campos).mapValue.fields }),
  });
  if (!resp.ok) throw new Error(`Firestore PATCH ${colecao}/${id}: ${resp.status} ${await resp.text()}`);
}

function desembrulha(v) {
  if (v == null) return null;
  if ('nullValue' in v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(desembrulha);
  if ('mapValue' in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) out[k] = desembrulha(val);
    return out;
  }
  return null;
}

function embrulha(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(embrulha) } };
  const fields = {};
  for (const [k, val] of Object.entries(v)) fields[k] = embrulha(val);
  return { mapValue: { fields } };
}

// ── OAUTH GOOGLE (service account) ─────────────────────────────────────────
// JWT assinado RS256 → access token. WebCrypto dá conta; sem dependência.

const ESCOPO_FIRESTORE = 'https://www.googleapis.com/auth/datastore';
const ESCOPO_AUTH = 'https://www.googleapis.com/auth/identitytoolkit';

// Cache por escopo: o token do Firestore e o do Identity Toolkit são diferentes.
const tokenCache = {};

async function tokenGoogle(env, escopo = ESCOPO_FIRESTORE) {
  const agora = Math.floor(Date.now() / 1000);
  const cache = tokenCache[escopo];
  if (cache?.valor && cache.expira - 60 > agora) return cache.valor;

  if (!env.GCP_SA_EMAIL || !env.GCP_SA_KEY) {
    throw new Error('GCP_SA_EMAIL / GCP_SA_KEY não configurados no Worker');
  }

  const claim = {
    iss: env.GCP_SA_EMAIL,
    scope: escopo,
    aud: 'https://oauth2.googleapis.com/token',
    iat: agora,
    exp: agora + 3600,
  };

  const cabeca = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const corpo = b64url(JSON.stringify(claim));
  const chave = await importaChave(env.GCP_SA_KEY);
  const assinatura = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    chave,
    new TextEncoder().encode(`${cabeca}.${corpo}`)
  );
  const jwt = `${cabeca}.${corpo}.${b64url(assinatura)}`;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    throw new Error(`OAuth Google falhou: ${resp.status} ${JSON.stringify(data)}`);
  }

  tokenCache[escopo] = { valor: data.access_token, expira: agora + (data.expires_in || 3600) };
  return data.access_token;
}

async function importaChave(pem) {
  const corpo = pem
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s/g, '');
  const bytes = Uint8Array.from(atob(corpo), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey(
    'pkcs8',
    bytes,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

function b64url(entrada) {
  const bytes = typeof entrada === 'string' ? new TextEncoder().encode(entrada) : new Uint8Array(entrada);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ── VISITAS DO SITE ────────────────────────────────────────────────────────
// O visita.js do site manda o tipo da página. Aqui sai robô, sai IP: fica a
// cidade, o aparelho e um código do dia (hash de ip + navegador + dia). Uma
// linha por página aberta em site_visitas (terreiro-pvd), só via este Worker.

const VISITA_TIPOS = ['home', 'agendar', 'buzios', 'baralho', 'visitar', 'evento', 'vendas', 'outra', 'horario', 'enviou'];
const VISITA_ORIGENS = /^https:\/\/(terreirodocandieiro\.com\.br|hunterms\.github\.io)$|^http:\/\/localhost(:\d+)?$/;
const VISITA_ROBO = /bot|crawl|spider|scan|measurement|curl|python|go-http|wget|headless|zgrab|censys|facebookexternalhit|meta-external|WhatsApp\//i;
// "Cloudflare London" é o iCloud Private Relay: é gente, não entra aqui.
const VISITA_DATACENTER = /OVH|Sundance|Web2Objects|Google LLC|DigitalOcean|Amazon|Microsoft|Hetzner|Linode|Akamai|Meta Platforms|Oracle|Contabo|Driftnet|Censys/i;

export async function rotaVisita(body, request, env) {
  const ua = request.headers.get('user-agent') || '';
  if (visitaDescartada(body, request.headers.get('origin'), ua, request.cf?.asOrganization)) return json({ ok: false });
  const dia = hojeSP();
  const ip = request.headers.get('cf-connecting-ip') || '';
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${ip}|${ua}|${dia}`)));
  const curto = (v) => String(v || '').slice(0, 60);
  await fsCreate(PROJETO_PVD, 'site_visitas', await tokenGoogle(env), {
    dia, hora: horaSP(),
    sessao: [...h.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join(''),
    tipo: body.tipo,
    servico: curto(body.servico) || null,
    campanha: curto(body.campanha) || null,
    fonte: /Instagram/.test(ua) ? 'Instagram' : curto(body.utm) || (curto(body.ref).replace(/^(www|m|l|lm)\./, '') || 'direto'),
    aparelho: /iPhone|iPad/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'Mac' : 'outro',
    cidade: request.cf?.city || null,
    criado: new Date().toISOString(),
  });
  return json({ ok: true });
}

// ponytail: endpoint público, a trava é origem + lista de tipos. Rate limit se alguém abusar.
export function visitaDescartada(body, origem, ua, rede) {
  return !VISITA_ORIGENS.test(origem || '') || !VISITA_TIPOS.includes(body?.tipo) || VISITA_ROBO.test(ua || '') || VISITA_DATACENTER.test(rede || '');
}

// Visitas: uma foto por semana, tirada segunda às 9h pelo cron (antes do email
// da conversão) e guardada em adm_config/visitas_semana. Abrir o cartão custa
// 1 leitura. Em 27/11 a versão que relia a semana a cada abertura gastou
// 20.791 das 47 mil leituras do dia; a casa disse que semanal basta.
async function rotaVisitas(env) { return json(await dadosVisitas(env)); }
async function dadosVisitas(env) {
  const token = await tokenGoogle(env);
  const foto = await fsGet(PROJETO_PVD, 'adm_config', 'visitas_semana', { token });
  if (foto?.json) return JSON.parse(foto.json);
  return atualizarVisitas(env); // primeira vez: tira a foto agora
}
async function atualizarVisitas(env) {
  const token = await tokenGoogle(env);
  const hoje = hojeSP(), semana = maisDias(hoje, -6);
  const [linhas, sols] = await Promise.all([
    // ponytail: teto de 5000 páginas por semana; paginar se o site passar disso.
    fsQuery(PROJETO_PVD, 'site_visitas', token, { campo: 'dia', op: 'GREATER_THAN_OR_EQUAL', valor: semana }, 5000),
    fsQuery(PROJETO_PVD, 'adm_solicitacoes', token, { campo: 'criadoEm', op: 'GREATER_THAN_OR_EQUAL', valor: new Date(semana + 'T03:00:00Z') }, 1000),
  ]);
  const corpo = { de: semana, ate: hoje, semana: resumoDeVisitas(linhas, sols, semana) };
  await fsPatch(PROJETO_PVD, 'adm_config', 'visitas_semana', token, { json: JSON.stringify(corpo), em: new Date().toISOString() });
  return corpo;
}

// Toda segunda: a semana do site por email. O que trouxe gente, o que virou
// pedido e pagamento, onde a pessoa desiste, e uma coisa pra testar.
async function emailDaConversao(env) {
  const { semana: s } = await dadosVisitas(env);
  const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '-');
  const tabela = (s.origens || []).map((o) =>
    `${o.nome}: ${o.pessoas} pessoas, ${o.horario} viram horário, ${o.pedidos} pedidos, ${o.pagos} pagos${o.valor ? ` (R$ ${o.valor.toLocaleString('pt-BR')})` : ''}`).join('\n');
  const text = `Semana do site (7 dias)

${s.pessoas} pessoas visitaram. ${s.agendar} abriram o agendar (${pct(s.agendar, s.pessoas)}). ${s.horario} escolheram horário. ${s.enviou} enviaram pedido.

POR ORIGEM
${tabela || 'Sem dado ainda.'}

PRA TESTAR ESTA SEMANA
${sugestaoDaSemana(s)}

Link com nome pra cada post: admin, tela Hoje, cartão Visitas no site.`;
  await enviarEmail(env, { to: EMAIL_CASA, subject: `Site na semana: ${s.pessoas} pessoas, ${s.pedidos} pedidos`, text });
}

// Pessoas e funil a partir das linhas. Pedido que chegou conta pelo banco, não pelo site.
export function resumoDeVisitas(linhas, sols, desde) {
  const sessoes = (f) => new Set(linhas.filter(f).map((l) => l.sessao)).size;
  const conta = (campo, f = () => true) => {
    const m = {};
    for (const l of linhas.filter(f)) (m[l[campo]] ??= new Set()).add(l.sessao);
    return Object.entries(m).filter(([k]) => k && k !== 'null').map(([nome, s]) => ({ nome, n: s.size })).sort((a, b) => b.n - a.n).slice(0, 5);
  };
  const paginas = {};
  for (const l of linhas) if (!['horario', 'enviou'].includes(l.tipo)) paginas[l.sessao] = (paginas[l.sessao] || 0) + 1;
  const desdeMs = Date.parse(desde + 'T03:00:00Z');
  const pedidos = sols.filter((s) => s.origem === 'agendar_publico' && new Date(s.criadoEm).getTime() >= desdeMs);
  const porServico = {};
  for (const s of pedidos) porServico[s.servico_nome] = (porServico[s.servico_nome] || 0) + 1;
  return {
    pessoas: Object.keys(paginas).length,
    uma_pagina: Object.values(paginas).filter((n) => n === 1).length,
    agendar: sessoes((l) => l.tipo === 'agendar'),
    horario: sessoes((l) => l.tipo === 'horario'),
    enviou: sessoes((l) => l.tipo === 'enviou'),
    pedidos: pedidos.length,
    paginas: conta('tipo', (l) => !['horario', 'enviou'].includes(l.tipo)),
    servicos: Object.entries(porServico).map(([nome, n]) => ({ nome, n })).sort((a, b) => b.n - a.n),
    procurados: conta('servico', (l) => l.tipo === 'horario'),
    fontes: conta('fonte'), cidades: conta('cidade'), aparelhos: conta('aparelho'),
    pico: conta('hora')[0] || null,
    origens: porOrigem(linhas, pedidos),
  };
}

/** Funil por origem: o post (?c=) quando tem, senão a fonte. Pessoa = sessão do
 *  dia; a origem dela é a da primeira linha que trouxe uma. Pedido conta pela
 *  origem gravada nele, e "pago" é o pago no checkout ou a aprovação do Pai. */
export function porOrigem(linhas, pedidos) {
  const sess = {};
  for (const l of linhas) {
    const s = (sess[l.sessao] ??= { chave: null, tipos: new Set() });
    s.chave ??= l.campanha || null;
    s.fonte ??= l.fonte || null;
    s.tipos.add(l.tipo);
  }
  const m = {};
  const linha = (k) => (m[k] ??= { nome: k, pessoas: 0, agendar: 0, horario: 0, enviou: 0, pedidos: 0, pagos: 0, valor: 0 });
  for (const s of Object.values(sess)) {
    const r = linha(s.chave || s.fonte || 'direto');
    r.pessoas++;
    for (const t of ['agendar', 'horario', 'enviou']) if (s.tipos.has(t)) r[t]++;
  }
  for (const p of pedidos) {
    const r = linha(p.campanha || p.fonte || 'antes da medição');
    r.pedidos++;
    if (p.pago_automatico === true || p.status === 'aprovada') { r.pagos++; r.valor += Number(p.valor_proposto) || 0; }
  }
  return Object.values(m).sort((a, b) => b.pedidos - a.pedidos || b.pessoas - a.pessoas).slice(0, 12);
}

/** Uma frase do que testar na semana, tirada do maior vazamento. */
export function sugestaoDaSemana(s) {
  const fraco = (s.origens || []).find((o) => o.pessoas >= 15 && o.pedidos === 0 && o.nome !== 'direto');
  if (fraco) return `"${fraco.nome}" trouxe ${fraco.pessoas} pessoas e nenhum pedido. Vale mudar a chamada ou mandar o link direto pro serviço (agendar.html?s=...).`;
  const perdas = [['agendar', 'horario', 'Muita gente abre o agendar e não escolhe horário. Testar: mostrar horários mais perto, ou um aviso de "tem vaga esta semana".'],
    ['horario', 'enviou', 'Muita gente escolhe horário e não envia. Testar: formulário mais curto, ou dizer o valor e a forma de pagar antes de pedir os dados.']]
    .filter(([a]) => s[a] > 0).map(([a, b, t]) => ({ perde: (s[a] - s[b]) / s[a], t })).sort((x, y) => y.perde - x.perde);
  if (perdas[0]?.perde > 0.4) return perdas[0].t;
  if (s.pessoas && s.agendar / s.pessoas < 0.2) return 'Pouca gente sai da página inicial pro agendar. Testar: botão de agendar mais alto, ou link de post apontando direto pro agendar.';
  return 'Funil sem vazamento grande. Testar um post novo com link próprio e comparar na semana que vem.';
}
