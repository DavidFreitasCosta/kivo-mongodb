# Kivo — MongoDB + Redis

Repositório acadêmico com:

1. a **descrição do sistema Kivo**;
2. o **código que cria o banco, as coleções e documentos de exemplo** no MongoDB online (MongoDB Atlas) — **A1**;
3. **duas funcionalidades com pipelines de agregação bem diferentes** — **A2**;
4. **Redis** para **cache de login** e **estatísticas de uso** com Bloom Filter, HyperLogLog e Count-min sketch — **A3**.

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

### Por que MongoDB + Redis
- **MongoDB** é o arquivo oficial. Tem documentos flexíveis: tudo que é da corretora fica **embutido** nela, e uma consulta traz tudo. Faz relatórios com *aggregation pipeline* e valida os dados com `$jsonSchema`.
- **Redis** é a mesa de trabalho. Guarda tudo na memória RAM e responde muito rápido. Serve para o cache do login, as sessões, o bloqueio de senha errada e as estatísticas probabilísticas.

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

## 5. Tratamento de erros

Todo erro vira uma mensagem em português dizendo o que fazer (`src/config.js`, parte 2):
- falta de `.env`, IP bloqueado no Atlas, senha do banco errada, DNS;
- documento recusado pela validação (mostra **qual campo**), registro duplicado;
- mês inválido, opção desconhecida, conta bloqueada, Redis fora do ar.

As conexões têm tempo limite e sempre são fechadas, e o comando termina com código de saída 1 quando falha.

---

## 6. Estrutura do repositório

```
kivo-mongodb/
├── README.md
├── package.json
└── src/
    ├── config.js       # .env, conexões (MongoDB e Redis), tratamento de erros, senhas e exibição
    ├── collections.js  # as 3 coleções: validação ($jsonSchema) e índices
    ├── seed-data.js    # documentos de exemplo (3 corretoras fictícias)
    ├── setup.js        # cria o banco, as coleções, os índices e insere os exemplos
    ├── reports.js      # A2: os 2 pipelines e a tela no terminal
    └── login-stats.js  # A3: login com cache, estatísticas e demonstração
```

---

## 7. Como rodar

### 7.1 Pré-requisitos
- [Node.js](https://nodejs.org) 22.9 ou mais novo
- Conta gratuita no [MongoDB Atlas](https://www.mongodb.com/cloud/atlas/register)
- Conta gratuita no [Redis Cloud](https://redis.io/try-free/)

### 7.2 MongoDB Atlas
1. **Create** → cluster gratuito **M0 (Free)** → região **São Paulo (sa-east-1)**.
2. Crie o **usuário do banco** e guarde a senha.
3. Em **Network Access**, clique em **Add Current IP Address**. Refaça isso se o seu IP mudar.
4. Em **Connect → Drivers**, copie a connection string e troque `<db_password>` pela senha.

### 7.3 Redis Cloud
1. Crie um banco **Free (30 MB)**. Ele já vem com Bloom Filter e Count-min sketch.
2. Em **Connect**, copie a URL no formato `redis://default:SENHA@HOST:PORTA`.

### 7.4 Configurar e executar
Crie um arquivo `.env` na pasta do projeto com duas linhas:

```
MONGODB_URI=<connection string do Atlas, terminando em /kivo>
REDIS_URL=<URL do Redis Cloud>
```

Depois rode:

```bash
npm install
npm run setup:reset
npm run reports -- --mes=2026-10
npm run login-stats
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

Usuários de exemplo (todos com a senha **`Demo#2026`**, só para a demonstração):
- `ana@horizonte.example`, `bruno@horizonte.example`, `carla@horizonte.example`;
- `carla@cerrado.example`, `diego@cerrado.example`;
- `eduardo@ipe.example`, `fabiana@ipe.example`.

> Todos os dados de exemplo (empresas, CNPJs, CPFs, telefones, e-mails, senhas) são **fictícios**.
