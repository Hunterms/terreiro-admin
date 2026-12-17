// Self-check do desconto de filho: uma vez por ano do calendário, por grupo.
// Búzios Filho e Baralho Filho dividem 'oraculo'; Bori Filho é 'bori'.
//
//   node worker/test-desconto-filho.mjs

import assert from 'node:assert/strict';
import { descontoJaUsado } from './worker.js';

const doc = (id, campos) => ({ document: { name: `x/${id}`, fields: Object.fromEntries(Object.entries(campos).map(([k, v]) =>
  [k, typeof v === 'boolean' ? { booleanValue: v } : { stringValue: v }])) } });

const servicos = { oraculo: [doc('buzF', {}), doc('barF', {})], bori: [doc('borF', {})] };
let pedidos = [];
globalThis.fetch = async (_url, req) => {
  const q = JSON.parse(req.body).structuredQuery;
  const col = q.from[0].collectionId, valor = q.where.fieldFilter.value.stringValue;
  const linhas = col === 'adm_servicos' ? servicos[valor] || [] : pedidos;
  return { ok: true, json: async () => linhas };
};

const usado = (...a) => descontoJaUsado('t', 'f1', ...a);

pedidos = [doc('p1', { servico_id: 'barF', data: '2027-03-10', status: 'aprovada' })];
assert.ok(await usado('oraculo', '2027', null), 'baralho aprovado gasta o búzios do mesmo ano');
assert.equal(await usado('bori', '2027', null), null, 'oráculo não gasta o bori');
assert.equal(await usado('oraculo', '2028', null), null, 'ano novo zera');
assert.equal(await usado('oraculo', '2027', 'p1'), null, 'o próprio pedido não conta contra ele');

pedidos = [doc('p2', { servico_id: 'buzF', data: '2027-05-01', status: 'aguardando_pagamento' })];
assert.equal(await usado('oraculo', '2027', null), null, 'pedido abandonado sem pagar não gasta');

pedidos = [doc('p3', { servico_id: 'buzF', data: '2027-05-01', status: 'pendente', pago_automatico: true })];
assert.ok(await usado('oraculo', '2027', null), 'pago pelo checkout gasta');

pedidos = [doc('p4', { servico_id: 'buzF', data: '2027-05-01', status: 'rejeitada', pago_automatico: true })];
assert.equal(await usado('oraculo', '2027', null), null, 'rejeitado não gasta');

console.log('desconto de filho: ok');
