# Kivo — MongoDB + Redis + Neo4j

Repositório acadêmico do **Kivo**, um sistema que coloca um **agente de IA no WhatsApp** de corretoras de seguros.

## 1. O sistema

**Problema:** as corretoras respondem todo dia às mesmas perguntas no WhatsApp: *"me manda a 2ª via do boleto"*, *"e o meu sinistro?"*, *"preciso de guincho"*.

**Solução:** a corretora se cadastra, escolhe um plano, conecta as seguradoras e cadastra a equipe. A IA atende os clientes 24 horas e passa para um humano quando precisa.

**Cobrança:** uma mensalidade com **franquia** de tokens de IA e de mensagens. O que passa da franquia (**excedente**) sai de uma carteira pré-paga.

**Três bancos, cada um com seu papel:**
- **MongoDB**: guarda os dados oficiais.
- **Redis**: fica na memória e é muito rápido. Faz cache, sessão e estatísticas.
- **Neo4j**: guarda as ligações entre conversas, clientes, assuntos e seguradoras.

## 2. As entregas

| Entrega | O que faz | Arquivo | Comando |
|---|---|---|---|
| **A1** | Cria as 3 coleções no MongoDB, com regras, índices e exemplos | `collections.js`, `seed-data.js`, `setup.js` | `npm run setup:reset` |
| **A2** | 2 relatórios com aggregation pipeline | `reports.js` | `npm run reports` |
| **A3** | Login com cache e estatísticas no Redis | `login-stats.js` | `npm run login-stats` |
| **A4** | Monta o grafo das conversas no Neo4j | `graph.js` | `npm run graph:setup -- --reset` |
| **A5** | 4 análises do grafo | `graph-analysis.js` | `npm run graph:analysis` |
| **Agente** | Chat com memória no Neo4j e cache no Redis | `agent-chat.js` | `npm run agent` |

As conexões com os três bancos ficam em `config.js`.

### A1 — Coleções
- `brokerages`: a corretora, com plano, usuários, seguradoras, carteira e faturas no mesmo documento.
- `customers`: os clientes finais. Ficam separados porque podem ser milhares.
- `usage`: o consumo de IA e mensagens. Fica separado porque cresce sem parar.

### A2 — Relatórios
1. **Consumo do mês:** `$match → $group → $group → $lookup → $unwind → $project → $sort`
2. **Risco financeiro:** `$unwind → $match → $group → $project → $set → $sort`

### A3 — Redis
- **Cache:** os dados do usuário ficam 15 minutos no Redis. A troca de senha apaga o cache.
- **Sessão:** dura 12 horas.
- **Bloqueio:** 5 senhas erradas bloqueiam por 15 minutos.
- **Bloom Filter:** diz se um e-mail ou WhatsApp existe, sem consultar o MongoDB.
- **HyperLogLog:** conta usuários diferentes por dia e por semana.
- **Count-min sketch:** conta quantas vezes cada coisa aconteceu.
- **Sem Redis:** se ele estiver fora do ar, o login funciona só com o MongoDB.

### A4 — Grafo
| Relacionamento | Significado |
|---|---|
| `(User)-[:WORKS_AT]->(Brokerage)` | o corretor trabalha na corretora |
| `(Customer)-[:CLIENT_OF]->(Brokerage)` | o cliente é da corretora |
| `(Brokerage)-[:WORKS_WITH]->(Insurer)` | a corretora usa a seguradora |
| `(User)-[:STARTED]->(Conversation)` | o corretor abriu a conversa |
| `(Conversation)-[:HAS_MESSAGE]->(Message)` | mensagens da conversa |
| `(Message)-[:NEXT]->(Message)` | ordem das mensagens |
| `(Message)-[:MENTIONS]->(Topic, Insurer ou Customer)` | o que o corretor citou |
| `(Conversation)-[:ABOUT]->(Customer)` | o cliente da conversa |

### A5 — Análises
1. **Centralidade:** o que é mais citado e quem mais conversa.
2. **Caminho mais curto:** como o cliente Pedro se liga à Porto Seguro.
3. **Recomendação:** conversas parecidas também falaram de quê?
4. **Comunidade:** quais assuntos aparecem juntos.

### Agente de IA
A cada mensagem: salva a pergunta no Neo4j → busca o contexto no grafo → responde → salva a resposta. Pergunta repetida vem do cache do Redis. Sem a chave da Anthropic, a resposta é simulada.

## 3. Como rodar

**Precisa de:** [Node.js](https://nodejs.org) 22.9 ou mais novo e contas gratuitas no [MongoDB Atlas](https://www.mongodb.com/cloud/atlas/register), no [Redis Cloud](https://redis.io/try-free/) e no [Neo4j AuraDB](https://neo4j.com/product/auradb/).

Crie um arquivo `.env` na pasta do projeto:

```
MONGODB_URI=<endereço do Atlas, terminando em /kivo>
REDIS_URL=redis://default:SENHA@HOST:PORTA
NEO4J_URI=neo4j+s://xxxx.databases.neo4j.io
NEO4J_USER=neo4j
NEO4J_PASSWORD=<senha do AuraDB>
# opcional: sem ela, o agente dá respostas simuladas
ANTHROPIC_API_KEY=<chave da Anthropic>
```

Rode nesta ordem:

```bash
npm install
npm run setup:reset
npm run reports
npm run login-stats
npm run graph:setup -- --reset
npm run graph:analysis
npm run agent
```

Opções:
- `npm run reports -- --mes=2026-11` escolhe o mês.
- `npm run login-stats -- --sem-redis` e `npm run agent -- --sem-redis` rodam sem o Redis.
- No chat: `/contexto` mostra o que o grafo sabe, `/nova` começa outra conversa e `/sair` encerra.

**Se der erro de conexão:** no Atlas, libere o seu IP em *Network Access*. No AuraDB, veja se a instância está *Running*.

Usuário de exemplo: `ana@horizonte.example`, senha `Demo#2026`. Todos os dados são **fictícios**.
