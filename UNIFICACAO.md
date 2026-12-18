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
- cupom fiscal por IA e Estoque: NÃO vêm (Hunter, 17/12)

## Plano de execução

### Fase 1 · Casca (menu de 7 e abas)
Princípio: cada aba é uma rota que já existe. `garantirRota()` já liga só as coleções da rota, então aba que não abre não lê nada. Nenhuma rota muda de nome: link de notificação (`#hash`) continua chegando.
1. `GRUPOS` no código: item do menu → lista de [rota, rótulo]. Uma fonte só pra menu, abas, barra do celular e badge.
   - Hoje: dashboard
   - Vendas: solicitacoes (Pedidos de consulta) · pedidos (Pedidos da loja) · agenda · servicos · produtos · consulentes
   - Casa: calendario · escalas · controle-disp · kanban
   - Filhos: filhos · funcoes
   - Comunicação: avisos · grupos · lembretes · perguntas
   - Dinheiro: contas · entradas (+ link Financeiro até a fase 3)
   - Ajustes: config-agendamento · links · acessos · importar · visitas · inteligencia · uso · dados
   - fora: despensa
2. Menu lateral com 7 botões gerados do `GRUPOS`. Clique vai pra última aba aberta daquele item (guardada no localStorage), ou a primeira.
3. Barra de abas acima do conteúdo (`#route-tabs`), desenhada no `navigate()`. Some quando o item tem uma aba só.
4. Badges: os 4 spans atuais (`sol-badge`, `ped-badge`, `contas-badge`, `acessos-badge`) continuam existindo, escondidos, pra não mexer nas 4 funções que os preenchem. `badgeGrupos()` soma por item e põe o número no menu e em cada aba.
5. Barra do celular: Hoje · Vendas · Casa · Dinheiro · Mais.
6. Títulos batem com a aba: Kanban→Tarefas, Inteligência→Oportunidades, Contas fixas→Contas, Solicitações de agendamento→Pedidos de consulta, Controle de disponibilidade→Disponibilidade, Grupos de envio→Grupos, Pedidos de venda→Pedidos da loja, Configuração do agendamento público→Agendamento.
7. Conferir no Chrome, no domínio: as 27 abas abrem, badge soma, hash antigo cai na aba certa, celular (390px).

### Fase 1b · Caixa única e Hoje
Feita em 17/12: aba Pedidos (`caixa`) junta consulta e loja; Consultas e Loja viraram abas escondidas, o #hash antigo acende Pedidos. Hoje ficou só com ação de vendas e as consultas do dia (Hunter, 17/12: conta, tarefa, gira e PDV não entram).
1. Aba Pedidos de Vendas junta consulta e loja (etiqueta Consulta/Loja), uma ação dourada por linha, o resto no ⋯.
2. Hoje vira painel do dia: pra decidir, agenda de hoje, próxima gira e escala, casa (tarefas, disponibilidade), dinheiro vencido.

### Fase 2 · Resumo do mês
1. Worker: `resumirMes(mes)` lê o mês das coleções de dinheiro e grava `adm_resumo/AAAA-MM` (entradas por tipo e dia, saídas por categoria, mensalidade pagos/esperado/isentos, lojinha, horários abertos).
2. Rota `/resumo` (admin chama depois de gravar dinheiro) e passo de hora em hora no cron (pega PDV e site).
3. Teste `test-resumo.mjs` com dados falsos; smoke no publicar.sh.
4. Agenda troca a tabela de 60 dias pelo número do resumo.

### Fase 3 · Financeiro dentro do admin
Ordem: Visão geral → Mensalidades + Cobranças (aba em Filhos) → Reembolsos → Gastos (Contas vira parte) → Entradas (doações, festas, giras) → Sonhos → Cursos → Relatório → Dados.
Cada painel: copiar a função do `app.js`, ligar as coleções via `ROTAS`, conferir regra do Firestore, testar a ação que grava, comparar número com o financeiro no mesmo mês. Fim: financeiro redireciona pro admin.

### Fase 4 · Agenda e agendar no formato do Cruzo

## Andamento (17/12/2026)
- Fase 2: `resumirMes` no Worker + `/resumo` + passo de hora em hora; aba Visão geral. Teste: `node worker/test-resumo-mes.mjs`. Horários abertos ficaram fora do resumo: a Agenda precisa da lista, não só do número.
- Fase 3: os 9 painéis no admin (Mensalidades+Cobranças, Reembolsos, Gastos com Contas dentro, Entradas com doações/festas/giras, Sonhos, Cursos, Relatório, Dados). Nenhuma ação que grava foi testada em produção.
- Fase 4: agendar.html no formato do Cruzo (mês, barra, tocar de novo cancela); Agenda do admin em linhas com borda de estado.
- Publicado em 18/12: Worker (smoke verde), admin (`a17dafe`, github.io conferido), agendar (domínio igual ao local).
- 18/12: Mensalidades virou aba de Dinheiro, em card. Conferido no Chrome com dados reais: 32 abas sem erro de JS.
- Financeiro descontinuado: redireciona pro admin #visao desde 17/12 (`f01849e` no candieiro-financeiro, Netlify), conferido no domínio em 18/12. Não vieram, por decisão do Hunter: Estoque e cupom fiscal por IA. Ficaram de fora sem decisão: os 3 gráficos (entradas, saídas, tendência); a Visão geral usa barras.
- Achados pra decidir: os 15 alunos de curso estão com valor 0 e as turmas custam R$ 150; o bot de cobrança precisa ser configurado de novo no admin (localStorage é por domínio).
