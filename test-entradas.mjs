import { linhasDeEntrada, somarPor, fecharGira } from './entradas.js';
import assert from 'node:assert';
const L = linhasDeEntrada({
  mensalidades: [
    { status:'pago', ciclo:'2026-11', filho_nome:'Ana', pagamento_centavos:20000, pago_automatico:true, metodo_pagamento:'pix', pagoEm:'2026-11-10T15:00:00Z' },
    { status:'aberto', ciclo:'2026-11', filho_nome:'Bia' },
  ],
  atendimentos: [
    { servico_nome:'Búzios', valor:150, status_pagamento:'pago_dinheiro', pago_em:{ seconds: Date.parse('2026-11-12T15:00:00Z')/1000 }, origem_solicitacao_id:'s1' },
    { servico_nome:'Búzios', valor:150, status_pagamento:'pendente' },
  ],
  solicitacoes: [
    { id:'s1', pago_automatico:true, pagamento_centavos:15000, pagoEm:'2026-11-11T15:00:00Z' }, // virou atendimento: não conta 2x
    { id:'s2', servico_nome:'Búzios', pago_automatico:true, pagamento_centavos:15000, metodo_pagamento:'cartao', pagoEm:'2026-11-13T15:00:00Z' },
  ],
  pedidos: [
    { status:'confirmado', produto_nome:'Vela', valor:30, criadoEm:'2026-11-14T15:00:00Z' },
    { status:'cancelado', pago_automatico:true, valor:99 },
    { status:'pendente', pago_automatico:true, filho_id:'f1', produto_nome:'Guia', pagamento_centavos:5000, pagoEm:'2026-11-14T15:00:00Z' },
  ],
  inscricoes: [{ status:'pago', evento_id:'e1', valor:40, criadoEm:'2026-11-15T15:00:00Z' }],
  eventos: [{ id:'e1', titulo:'Festa de Exu' }],
});
assert.strictEqual(L.length, 6);
assert.strictEqual(L.reduce((s,l)=>s+l.valor,0), 200+150+150+30+50+40);
assert.strictEqual(L.filter(l=>l.mensalidade).reduce((s,l)=>s+l.valor,0), 200);
assert.deepStrictEqual(somarPor(L,'grupo').map(g=>[g.chave,g.total]),
  [['Jogos e consultas',300],['Mensalidade',200],['Produtos (filhos)',50],['Eventos',40],['Produtos',30]]);
assert.strictEqual(L.find(l=>l.item==='Festa de Exu').data, '2026-11-15');
assert.strictEqual(L[0].metodo, 'checkout · pix');

// Doação, festa e lojinha entram; venda estornada não.
const X = linhasDeEntrada({
  doacoes: [{ nome:'', valor:50, ts:'2026-12-02T15:00:00Z' }],
  festas: [{ nome:'Rifa de Natal', tipo:'rifa', valor:120, ts:'2026-12-03T15:00:00Z' }],
  caixas: [{ id:'c1', nome:'Gira de Exu' }],
  vendas: [{ eventoId:'c1', total:30, method:'pix', ts:'2026-12-05T23:00:00Z' }, { eventoId:'c1', total:99, cancelada:true, ts:'2026-12-05T23:00:00Z' }],
});
assert.deepStrictEqual(X.map(l => [l.grupo, l.valor, l.nome || l.item]), [['Doações',50,'Anônimo'],['Festas e rifas',120,'Rifa'],['Lojinha (PDV)',30,'Gira de Exu']]);

// Consignação: repasse fixo por unidade, lido do item; estornada fora.
const G = fecharGira({ id:'c1' }, [
  { eventoId:'c1', total:100, custoTotal:20, method:'pix', items:[{ qty:2, filho_id:'f1', filho_nome:'Ana', valor_repasse:15 }, { qty:1 }] },
  { eventoId:'c1', total:50, method:'dinheiro', items:[{ qty:1, filho_id:'f1', filho_nome:'Ana', valor_repasse:10 }] },
  { eventoId:'c1', total:999, cancelada:true, items:[{ qty:9, filho_id:'f1', valor_repasse:50 }] },
  { eventoId:'c2', total:70 },
]);
assert.deepStrictEqual([G.total, G.custo, G.repasse, G.casa, G.itens], [150, 20, 40, 90, 4]);
assert.deepStrictEqual(G.porFilho.f1, { nome:'Ana', valor:40, itens:3 });
assert.deepStrictEqual(G.porMetodo, { pix:100, dinheiro:50 });
console.log('ok');
