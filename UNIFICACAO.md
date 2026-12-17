# Admin + financeiro num lugar só

Decidido pelo Hunter em 17/12/2026. Rascunho aprovado antes de código.

## Regras de dados
1. **Cada aba só lê quando abre.** O mapa de rotas do `index.html` (linha ~380) desce do nível da página para o nível da aba.
2. **Números de um documento só.** `adm_config/numeros` cresce com os totais do mês (entradas, saídas, mensalidades, contas vencidas, horários abertos). Quem escreve (admin e Worker) incrementa na hora. O Worker reconta toda noite com `fsCount` (1 leitura por 1000) e corrige o que derivou.
3. **Hoje e Visão geral leem só o documento de números e as filas do que pede ação.** Nunca uma coleção inteira.

## Menu: 28 + 14 telas viram 7 itens
| item | abas | vem de |
|---|---|---|
| Hoje | | admin |
| Vendas | Pedidos · Agenda · Serviços · Produtos · Consulentes | admin; Cursos à venda entram como produto |
| Casa | Calendário · Escalas · Disponibilidade · Tarefas | admin |
| Filhos | Filhos · Mensalidades · Funções · Cursos | admin + fin Mensalidades, Cobranças, Cursos |
| Comunicação | Avisos · Grupos · Lembretes · Perguntas | admin |
| Dinheiro | Visão geral · Entradas · Gastos · Reembolsos · Sonhos · Relatório | fin + admin Entradas e Contas |
| Ajustes | Agendamento · Links · PDV · Importar · Visitas · Oportunidades · Banco · Backup | admin + fin Dados |

Fora do menu: Despensa (admin) e Estoque (fin). Os dados ficam no banco.
Giras (caixa de gira do fin) entra em Dinheiro, Entradas.

## Fases
0. Consertos: contas se contradizem, Hoje vazio, 500 no Uso do banco, mês em inglês, botão "Sincronizar com config oficial".
1. Casca: menu de 7, abas, leitura por aba. Sem mudar o conteúdo das telas.
2. Números: o documento cresce e passa a ser atualizado na escrita.
3. Dinheiro: cada painel do financeiro é revisado e entra no admin, um por vez. O financeiro continua no ar até o último painel; depois redireciona pro admin.
4. Agenda e agendar no formato do Cruzo.

## Fonte do financeiro
`~/Desktop/Docs/candieiro-financeiro` (GitHub Hunterms/candieiro-financeiro, Netlify). Conferido em 17/12: `index.html` e `js/app.js` locais idênticos ao que está no ar (md5).
A migração copia o código de `js/app.js` (3.808 linhas, 54 funções), não imita a tela.

Comportamento que o print não mostra e tem que vir junto:
- ciclo do mês: `vencimentoDoCiclo`, `onMonthChange` (o seletor de mês manda em tudo)
- mensalidade: `julgarIsencao`, `ehCobravel`, `ehPago`, `togglePag`, `toggleAvisouAtraso`, pedido pago pelo checkout (`ouvirMensPedidos`, `carregarMensalidadeDoWorker`)
- cobrança: modelo de mensagem editável (`getMsgTemplate`), prazo, envio individual e em lote, bot de WhatsApp com QR (`botRequest`, `abrirQR`)
- gira: `fecharGira`, badge de gira aberta
- dívidas: pagamento parcial, quitada
- sonhos: projeção tipo 1 e 2, aportes
- cursos: turma, aluno que vira filho e filho que vira aluno, pagamento por aluno
- reembolso: aprovar, pagar, rejeitar
- relatório: HTML do mês e relatório da família, janela de impressão
- dados: CSV e backup; venda estornada sai das somas e fica no export
- cupom fiscal por IA: existe e está desligado
