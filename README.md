# Kivo — MongoDB + Redis + Neo4j

Repositório acadêmico com:

1. a **descrição do sistema Kivo**;
2. o **código que cria o banco, as coleções e documentos de exemplo** no MongoDB online (MongoDB Atlas) — **A1**;
3. **duas funcionalidades com pipelines de agregação bem diferentes** — **A2**;
4. **Redis** para **cache de login** e **estatísticas de uso** com Bloom Filter, HyperLogLog e Count-min sketch — **A3**;
5. **Neo4j**: o **grafo das conversas** do agente de IA com o corretor (7 tipos de vértice, 8 de relacionamento) — **A4**;
6. **análise do grafo**: centralidade, caminho mais curto, recomendação e comunidade de assuntos — **A5**;
7. o **agente de IA** que conversa com o corretor, guarda a memória no Neo4j e usa o Redis como cache.

---

## 1. Descrição do sistema

O **Kivo** é um **SaaS** (software vendido por assinatura) que coloca um **Agente de Inteligência Artificial no WhatsApp** de **corretoras de seguros**.

### O problema
Corretoras recebem todos os dias as mesmas perguntas dos clientes no WhatsApp: *"me manda a 2ª via do boleto"*, *"qual a situação do meu sinistro?"*, *"preciso de guincho"*. Responder isso manualmente toma o tempo da equipe e o cliente fica esperando, principalmente fora do horário comercial.

### A solução
Cada corretora:

1. **se cadastra** no Kivo (dados da empresa, endereço, contato e os segmentos em que atua: auto, vida, saúde, residencial, empresarial…);
2. **escolhe um plano** (Starter, Pro ou Business), que inclui uma franquia mensal de uso da IA e de mensagens;
3. **conecta as seguradoras** com que trabalha (Porto Seguro, Allianz, Tokio Marine…), para a IA consultar boletos, apólices e sinistros direto na fonte;
4. **cadastra a equipe** (dono, administradores e atendentes) que entra no painel com e-mail e senha;
5. deixa a **IA atender os clientes 24h** no pós-venda. Quando precisa, a conversa passa para um atendente humano.

### Como o Kivo cobra
- **Mensalidade do plano**, com uma **franquia** de tokens de IA e de mensagens.
- **Carteira pré-paga**: o que passa da franquia (**excedente**) é descontado do saldo da carteira. A corretora recarrega a carteira por Pix, boleto ou cartão. A carteira pode ficar negativa até um **limite de negativado**.
- Preços de consumo:
  - **IA**: preço por **1 milhão de tokens** (`preço = tokens ÷ 1.000.000 × preço unitário`);
  - **Mensagens**: preço por **mensagem enviada** e por **mensagem recebida**.

### Multi-empresa (multi-tenant)
Muitas corretoras usam o mesmo sistema, mas uma nunca vê os dados da outra. Por isso **todo documento de negócio carrega o `brokerageId`** (a corretora dona dele).

### Por que MongoDB + Redis + Neo4j
- **MongoDB** é o arquivo oficial. Tem documentos flexíveis: tudo que é da corretora fica **embutido** nela, e uma consulta traz tudo. Faz relatórios com *aggregation pipeline* e valida os dados com `$jsonSchema`.
- **Redis** é a mesa de trabalho. Guarda tudo na memória RAM e responde muito rápido. Serve para o cache do login, as sessões, o bloqueio de senha errada e as estatísticas probabilísticas.
- **Neo4j** é o mapa das ligações. Guarda as conversas do agente de IA como um grafo (quem falou, sobre qual cliente, qual assunto, qual seguradora) e é de onde o agente tira o contexto.

---

## 2. O banco de dados (MongoDB) — 3 coleções

| Coleção | O que guarda |
|---|---|
| `brokerages` | **Corretora com tudo embutido**: cadastro, segmentos, endereço, contato, **plano** (e histórico), **usuários**, **seguradoras conectadas**, **rótulos**, **carteira** e **faturas** |
| `customers` | **Clientes finais** que falam com a corretora pelo WhatsApp (ficam separados: podem ser milhares) |
| `usage` | **Consumo** de IA e de mensagens enviadas e recebidas, com preço, franquia e excedente (fica separado: cresce sem parar) |

Por que assim: o que é pequeno e lido junto com a corretora fica **embutido** nela (uma consulta traz tudo); o que cresce sem limite fica separado, porque um documento do MongoDB tem no máximo 16 MB. As regras de cada campo ($jsonSchema) e os índices estão em `src/collections.js`.

## 3. A2 — Funcionalidades com pipelines

| Funcionalidade | Coleção | Etapas |
|---|---|---|
| **1. Fechamento de consumo do mês**: consumo, excedente e cobrança por corretora | `usage` | `$match → $group → $group → $lookup → $unwind → $project → $sort(-1)` |
| **2. Risco financeiro**: faturas em aberto, saldo e seguradoras com problema | `brokerages` | `$unwind → $match → $group → $project → $set($switch) → $sort(-1)` |

Cada etapa tem um título e uma explicação dentro do código (`src/reports.js`); o modo `--passo-a-passo` mostra o resultado depois de cada uma.

## 4. A3 — Redis

- **Cache de login** (*cache-aside*):
  - dados do usuário no Redis por 15 min;
  - sessão de 12 h;
  - bloqueio depois de 5 senhas erradas;
  - invalidação do cache na troca de senha;
  - funciona mesmo se o Redis cair.
- **Bloom Filter**: barra login de e-mail inexistente sem consultar o MongoDB; responde "esse WhatsApp já é cliente?".
- **HyperLogLog**: usuários únicos por dia e por semana.
- **Count-min sketch**: quantas vezes cada ação aconteceu e mensagens por cliente.

Tudo explicado nos comentários de `src/login-stats.js`.

## 5. A4 — O grafo no Neo4j

O agente de IA precisa de **contexto**: quem é o cliente, qual seguradora, o que já foi conversado. Essas perguntas são sobre **ligações**, e é para isso que serve um banco de grafos. O `npm run graph:setup` lê corretoras, usuários, seguradoras e clientes do MongoDB e monta o grafo (com conversas de exemplo).

| Vértice | O que é | | Relacionamento | Significado |
|---|---|---|---|---|
| `Brokerage` | corretora | | `(User)-[:WORKS_AT]->(Brokerage)` | o corretor trabalha na corretora |
| `User` | corretor / atendente | | `(Customer)-[:CLIENT_OF]->(Brokerage)` | cliente da corretora |
| `Customer` | cliente final | | `(Brokerage)-[:WORKS_WITH {status}]->(Insurer)` | seguradora conectada (e o status da integração) |
| `Insurer` | seguradora | | `(User)-[:STARTED]->(Conversation)` | o corretor abriu a conversa com o agente |
| `Topic` | assunto (boleto, sinistro, guincho…) | | `(Conversation)-[:HAS_MESSAGE]->(Message)` | mensagens da conversa |
| `Conversation` | conversa com o agente | | `(Message)-[:NEXT]->(Message)` | ordem das mensagens |
| `Message` | uma mensagem | | `(Message)-[:MENTIONS]->(Topic / Insurer / Customer)` | do que a mensagem fala |
| | | | `(Conversation)-[:ABOUT]->(Customer)` | cliente da conversa |

Código em `src/graph.js`.

## 6. O agente de IA (Neo4j + Redis)

`npm run agent` abre um chat no terminal. A cada mensagem do corretor:

1. **Login** com o mesmo serviço da A3: o **token da sessão fica no Redis** (`kivo:session:<token>`, 12 h).
2. A mensagem é **gravada no Neo4j** e ligada à anterior (`NEXT`) e ao que ela cita (`MENTIONS`: assunto, seguradora, cliente).
3. O **contexto** vem do grafo: últimas mensagens + cliente + seguradoras (com status) + conversas antigas do mesmo cliente + sugestão (A5). A parte mais pesada fica em **cache no Redis** (`kivo:agent:facts:<conversa>`, 10 min) e é apagada quando a mensagem cita algo novo.
4. A **resposta** vem do cache do Redis (`kivo:agent:answer:<hash>`, 1 h) se a mesma pergunta já foi feita com o mesmo contexto; senão do **Claude** (com `ANTHROPIC_API_KEY` no `.env`) ou de uma **resposta simulada** montada a partir do grafo (funciona sem chave).
5. A resposta também é **gravada no Neo4j**, então a próxima mensagem já tem esse contexto.
6. Os **tokens usados** são somados no Redis (`kivo:agent:tokens:<corretora>:<dia>`) e os assuntos entram no Count-min sketch da A3.

A conversa atual fica guardada no Redis (`kivo:agent:conversation:<usuário>`): rodando de novo, o agente **continua de onde parou**. Código em `src/agent-chat.js`.

## 7. A5 — Análise do grafo

`npm run graph:analysis` (só Cypher, funciona no AuraDB Free, que não tem o plugin GDS):

| Análise | Pergunta que responde |
|---|---|
| **Centralidade de grau** | Quais assuntos, seguradoras e clientes são mais citados? Quais corretores conversam mais? |
| **Caminho mais curto** (`shortestPath`) | Como dois pontos do grafo se ligam? (ex.: o cliente Pedro e a Porto Seguro) |
| **Recomendação** (filtragem colaborativa) | Conversas parecidas com esta também falaram de quê? O agente usa isso para sugerir o próximo passo. |
| **Comunidade de assuntos** | Quais assuntos aparecem juntos nas mesmas conversas? |

Código em `src/graph-analysis.js`.

## 8. Tratamento de erros

Todo erro vira uma mensagem em português dizendo o que fazer (`src/config.js`, parte 2):
- falta de `.env`, IP bloqueado no Atlas, senha do banco errada, DNS;
- documento recusado pela validação (mostra **qual campo**), registro duplicado;
- mês inválido, opção desconhecida, conta bloqueada, Redis fora do ar.

As conexões têm tempo limite e sempre são fechadas, e o comando termina com código de saída 1 quando falha.

---

## 9. Estrutura do repositório

```
kivo-mongodb/
├── README.md
├── package.json
└── src/
    ├── config.js       # .env, conexões (MongoDB, Redis e Neo4j), tratamento de erros, senhas e exibição
    ├── collections.js  # as 3 coleções: validação ($jsonSchema) e índices
    ├── seed-data.js    # documentos de exemplo (3 corretoras fictícias)
    ├── setup.js        # cria o banco, as coleções, os índices e insere os exemplos
    ├── reports.js      # A2: os 2 pipelines e a tela no terminal
    ├── login-stats.js  # A3: login com cache, estatísticas e demonstração
    ├── graph.js        # A4: monta o grafo no Neo4j e grava/lê as conversas
    ├── graph-analysis.js # A5: centralidade, caminho mais curto, recomendação e comunidade
    └── agent-chat.js   # agente de IA: memória no Neo4j, cache no Redis
```

---

## 10. Como rodar

### 10.1 Pré-requisitos
- [Node.js](https://nodejs.org) 22.9 ou mais novo
- Conta gratuita no [MongoDB Atlas](https://www.mongodb.com/cloud/atlas/register)
- Conta gratuita no [Redis Cloud](https://redis.io/try-free/)
- Conta gratuita no [Neo4j AuraDB](https://neo4j.com/product/auradb/)
- (Opcional) chave da API da Anthropic, para o agente responder com o Claude

### 10.2 MongoDB Atlas
1. **Create** → cluster gratuito **M0 (Free)** → região **São Paulo (sa-east-1)**.
2. Crie o **usuário do banco** e guarde a senha.
3. Em **Network Access**, clique em **Add Current IP Address**. Refaça isso se o seu IP mudar.
4. Em **Connect → Drivers**, copie a connection string e troque `<db_password>` pela senha.

### 10.3 Redis Cloud
1. Crie um banco **Free (30 MB)**. Ele já vem com Bloom Filter e Count-min sketch.
2. Em **Connect**, copie a URL no formato `redis://default:SENHA@HOST:PORTA`.

### 10.4 Neo4j AuraDB
1. **Create instance** → **AuraDB Free**.
2. Baixe ou copie as credenciais que aparecem **uma vez só**: `NEO4J_URI` (começa com `neo4j+s://`), usuário (`neo4j`) e senha.
3. Espere a instância ficar **Running** (leva uns minutos).

### 10.5 Configurar e executar
Crie um arquivo `.env` na pasta do projeto:

```
MONGODB_URI=<connection string do Atlas, terminando em /kivo>
REDIS_URL=<URL do Redis Cloud>
NEO4J_URI=<neo4j+s://xxxx.databases.neo4j.io>
NEO4J_USER=neo4j
NEO4J_PASSWORD=<senha do AuraDB>
# opcional: sem ela o agente usa respostas simuladas
ANTHROPIC_API_KEY=<sua chave da Anthropic>
```

Depois rode:

```bash
npm install
npm run setup:reset
npm run reports -- --mes=2026-10
npm run login-stats
npm run graph:setup -- --reset
npm run graph:analysis
npm run agent
```

| Comando | O que faz |
|---|---|
| `npm run setup` | Cria o banco `kivo`, as 3 coleções, os índices e os exemplos (não mexe no que já existe) |
| `npm run setup:reset` | Apaga as coleções (inclusive as 9 da versão antiga) e cria tudo de novo |
| `npm run reports` | Mostra as 2 funcionalidades da A2 (mês mais recente) |
| `npm run reports -- --mes=2026-10` | Escolhe o mês da funcionalidade 1 |
| `npm run reports -- --funcionalidade=1 --passo-a-passo` | Mostra o resultado depois de **cada etapa** do pipeline |
| `npm run login-stats` | Demonstração do Redis: login com cache e estatísticas |
| `npm run login-stats -- --sem-redis` | Mostra o login funcionando sem Redis |
| `npm run graph:setup -- --reset` | A4: apaga o grafo e cria de novo a partir do MongoDB (com conversas de exemplo) |
| `npm run graph:analysis` | A5: as 4 análises do grafo |
| `npm run graph:analysis -- --de="Pedro" --para="Porto"` | Escolhe as pontas do caminho mais curto |
| `npm run agent` | Chat com o agente de IA (entra como `ana@horizonte.example`) e continua a última conversa |
| `npm run agent -- --mensagem="E o sinistro dele?"` | Manda **uma** mensagem e sai; rodando de novo, a conversa continua |
| `npm run agent -- --email=bruno@horizonte.example --nova` | Outro usuário, começando uma conversa nova |
| `npm run agent -- --sem-redis` | O agente funcionando sem Redis (sem cache) |

No chat: `/contexto` mostra o que o grafo sabe da conversa, `/nova` começa outra, `/sair` encerra.

Usuários de exemplo (todos com a senha **`Demo#2026`**, só para a demonstração):
- `ana@horizonte.example`, `bruno@horizonte.example`, `carla@horizonte.example`;
- `carla@cerrado.example`, `diego@cerrado.example`;
- `eduardo@ipe.example`, `fabiana@ipe.example`.

> Todos os dados de exemplo (empresas, CNPJs, CPFs, telefones, e-mails, senhas) são **fictícios**.
