// Entradas de dinheiro por período. Função pura: recebe as collections já
// carregadas e devolve uma linha por dinheiro que entrou, com data de pagamento.
//
// Fontes e o que conta como "entrou":
//   fin_mensalidade_pedidos  status 'pago'           (checkout da área do filho)
//   adm_atendimentos         status_pagamento pago_* (jogos e consultas do Pai)
//   adm_solicitacoes         pago_automatico sem atendimento ainda (pagou, Pai não aprovou)
//   vendas_pedidos           status 'confirmado' ou pago_automatico
//   evento_inscricoes        status 'pago'
//   fin_doacoes, fin_eventos  tudo (lançado à mão no financeiro), data = ts
//   sales                    venda do PDV, menos a estornada (cancelada)
//
// O toggle manual da mensalidade (fin_pagamentos/{ciclo}) fica de fora: é um
// booleano sem data nem valor, então não cabe num filtro por dia.

const dia = v => {
  if (!v) return '';
  const d = v instanceof Date ? v
    : typeof v === 'string' ? new Date(v)
    : v.toDate ? v.toDate()
    : v.seconds ? new Date(v.seconds * 1000) : null;
  if (!d || isNaN(d)) return '';
  // dia LOCAL: pago às 22h de Brasília não pode cair no dia seguinte
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const valorDe = x => x.pagamento_centavos ? x.pagamento_centavos / 100 : (Number(x.valor_cobrado ?? x.valor ?? x.valor_proposto) || 0);
const metodoDe = x => x.pago_automatico
  ? `checkout · ${x.metodo_pagamento === 'pix' ? 'pix' : 'cartão'}`
  : ((x.status_pagamento || '').replace('pago_', '') || x.metodo_pagamento || 'manual');

export function linhasDeEntrada({ mensalidades = [], atendimentos = [], solicitacoes = [], pedidos = [], inscricoes = [], eventos = [],
  doacoes = [], festas = [], vendas = [], caixas = [] }) {
  const L = [];
  const push = (x, grupo, item, nome, dataPag) => {
    const v = valorDe(x);
    if (v > 0) L.push({ data: dia(dataPag), grupo, item, nome: nome || '', valor: v, metodo: metodoDe(x), mensalidade: grupo === 'Mensalidade' });
  };

  for (const m of mensalidades) if (m.status === 'pago')
    push(m, 'Mensalidade', `Mensalidade ${m.ciclo || ''}`.trim(), m.nome || m.filho_nome, m.pagoEm);

  const comAtendimento = new Set();
  for (const a of atendimentos) {
    if (a.origem_solicitacao_id) comAtendimento.add(a.origem_solicitacao_id);
    if (!(a.status_pagamento || '').startsWith('pago') || a.status_atendimento === 'cancelado') continue;
    push(a, 'Jogos e consultas', a.servico_nome || 'Consulta', a.consulente_nome, a.pago_em || a.data);
  }
  for (const s of solicitacoes) if (s.pago_automatico && !comAtendimento.has(s.id))
    push(s, 'Jogos e consultas', s.servico_nome || 'Consulta', s.nome, s.pagoEm);

  for (const p of pedidos) if (p.status !== 'cancelado' && (p.status === 'confirmado' || p.pago_automatico))
    push(p, p.filho_id ? 'Produtos (filhos)' : 'Produtos', p.produto_nome || 'Produto', p.nome, p.pagoEm || p.confirmadoEm || p.criadoEm);

  const nomeEv = Object.fromEntries(eventos.map(e => [e.id, e.titulo || e.nome || 'Evento']));
  for (const i of inscricoes) if (i.status === 'pago')
    push(i, 'Eventos', nomeEv[i.evento_id] || 'Evento', i.nome, i.pagoEm || i.criadoEm);

  // O mês do financeiro e do resumo é o do ts (quando foi lançado), não o campo data.
  const TIPO_FESTA = { festa:'Festa', rifa:'Rifa', bingo:'Bingo', bazar:'Bazar', outro:'Outro' };
  for (const d of doacoes) if (Number(d.valor) > 0)
    L.push({ data: dia(d.ts), grupo: 'Doações', item: 'Doação', nome: d.nome || 'Anônimo', valor: Number(d.valor), metodo: 'pix', mensalidade: false });
  for (const e of festas) if (Number(e.valor) > 0)
    L.push({ data: dia(e.ts), grupo: 'Festas e rifas', item: e.nome || TIPO_FESTA[e.tipo] || 'Evento', nome: TIPO_FESTA[e.tipo] || 'Evento', valor: Number(e.valor), metodo: 'manual', mensalidade: false });
  const nomeCaixa = Object.fromEntries(caixas.map(c => [c.id, c.nome || 'Gira']));
  for (const v of vendas) if (!v.cancelada && Number(v.total) > 0)
    L.push({ data: dia(v.ts), grupo: 'Lojinha (PDV)', item: nomeCaixa[v.eventoId] || 'Lojinha', nome: '', valor: Number(v.total), metodo: v.method || 'outro', mensalidade: false });

  return L;
}

// Soma por chave, maior primeiro.
export function somarPor(linhas, chave) {
  const m = new Map();
  for (const l of linhas) {
    const k = l[chave];
    const t = m.get(k) || { chave: k, total: 0, qtd: 0 };
    t.total += l.valor; t.qtd++;
    m.set(k, t);
  }
  return [...m.values()].sort((a, b) => b.total - a.total);
}

// Fechamento da gira, copiado do financeiro (js/app.js, fecharGira).
// A REGRA DA CONSIGNAÇÃO: item consignado tem filho_id e valor_repasse, um
// valor FIXO por unidade que volta pro filho; o resto fica pra casa. A venda
// guarda o repasse do momento, então se lê do item, nunca do produto atual.
// Venda estornada (cancelada) fica fora.
export function fecharGira(caixa, sales = []) {
  const vendas = sales.filter(v => v.eventoId === caixa.id && !v.cancelada);
  const total = vendas.reduce((t, v) => t + (Number(v.total) || 0), 0);
  const custo = vendas.reduce((t, v) => t + (Number(v.custoTotal) || 0), 0);
  const porMetodo = {};
  vendas.forEach(v => { const m = v.method || 'outro'; porMetodo[m] = (porMetodo[m] || 0) + (Number(v.total) || 0); });
  // Repasse por filho, item a item: é o item que carrega de quem é.
  const porFilho = {};
  let itens = 0;
  vendas.forEach(v => (v.items || []).forEach(i => {
    itens += Number(i.qty) || 0;
    if (!i.filho_id) return;
    const devido = (Number(i.valor_repasse) || 0) * (Number(i.qty) || 0);
    if (devido <= 0) return;
    const f = porFilho[i.filho_id] = porFilho[i.filho_id] || { nome: i.filho_nome || '(sem nome)', valor: 0, itens: 0 };
    f.valor += devido; f.itens += Number(i.qty) || 0;
  }));
  const repasse = Object.values(porFilho).reduce((t, f) => t + f.valor, 0);
  return { vendas, total, custo, repasse, casa: total - custo - repasse, porMetodo, porFilho, itens };
}
