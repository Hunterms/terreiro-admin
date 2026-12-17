/**
 * A conta do resumo do mês (adm_resumo), a mesma do renderVisao do financeiro.
 *
 *   node worker/test-resumo-mes.mjs
 *
 * O que pode errar em silêncio: venda das 22h do último dia caindo no mês
 * seguinte (UTC), venda estornada somando, isento (valor 0) virando 200.
 */
import assert from 'node:assert/strict';
import { resumirMes, mesAnterior } from './worker.js';

const r = resumirMes('2026-12', {
  sales: [
    { ts: '2026-12-31T23:30:00-03:00', total: 50 },          // 01/01 em UTC, dezembro em Brasília
    { ts: '2026-12-01T02:00:00Z', total: 999 },              // 30/11 23h em Brasília: fora
    { ts: '2026-12-10T15:00:00Z', total: 30, cancelada: true },
  ],
  filhos: [{ id: 'a', valor: 100 }, { id: 'b', valor: 150 }, { id: 'c', valor: 0 }, { id: 'd' }],
  pagos: { a: true, c: true },
  doacoes: [{ ts: '2026-12-05T12:00:00Z', valor: 20 }],
  eventos: [{ ts: '2026-11-05T12:00:00Z', valor: 500 }],
  gastos: [{ nome: 'Luz', valor: 80 }, { nome: 'Compra velha', valor: 40, subtipo: 'compra' }],
  gastosVar: [{ ts: '2026-12-02T12:00:00Z', valor: 10.1 }],
  gastosAvulso: [{ ts: '2026-12-03T12:00:00Z', valor: 5 }],
  dividas: [{ valor: 300 }],
});

assert.equal(r.entradas.lojinha, 50, 'só a venda de dezembro em Brasília, sem a estornada');
assert.equal(r.entradas.mensalidades, 100, 'isento pago não soma');
assert.equal(r.mensalidade.esperado, 250, 'sem valor = 0, nunca 200');
assert.equal(r.mensalidade.n_pagos, 2);
assert.equal(r.entradas.eventos, 0, 'evento de novembro fora');
assert.equal(r.entradas.total, 170);
assert.equal(r.saidas.fixos, 80, 'subtipo compra não é fixo');
assert.equal(r.saidas.total, 95.1);
assert.equal(r.caixa, 74.9);
assert.equal(r.dividas, 300);
assert.deepEqual(r.saidas.contas, [{ nome: 'Luz', valor: 80 }]);
assert.equal(mesAnterior('2027-01'), '2026-12');
assert.equal(mesAnterior('2026-10'), '2026-09');
console.log('resumo do mês ok');
