# Roteiro da apresentação

Antes de começar:
- `.env` com `MONGODB_URI` e `REDIS_URL`;
- IP liberado no Atlas;
- rode `npm run setup:reset` para começar com os dados limpos.

## 1. O sistema (1 min)
O **Kivo** é um SaaS para corretoras de seguros. Uma IA atende os clientes no WhatsApp (2ª via de boleto, apólice, sinistro). A corretora paga um plano com franquia de IA e de mensagens, e o que passa da franquia sai de uma carteira pré-paga.

## 2. Modelo de dados — 3 coleções (2 min)
Abrir [modelo-de-dados.md](modelo-de-dados.md) e o Atlas (Browse Collections).
- "Tudo que é da corretora está **embutido** nela: plano, equipe, seguradoras, rótulos, carteira e faturas. Uma consulta traz tudo."
- "Ficaram separados só os **clientes** (milhares) e o **consumo** (cresce sem parar), por causa do limite de 16 MB por documento."
- Mostrar a validação: "o banco recusa documento errado" (`npm test` tem os casos).

## 3. A2 — pipelines (5 min)

```bash
npm run a2 -- --funcionalidade=1 --mes=2026-10 --passo-a-passo
```

Ir etapa por etapa:
- `$match` 21→15;
- `$group` 15→9 ("agrupa por corretora **e** tipo");
- `$group` 9→3;
- `$lookup` ("busca a corretora");
- `$unwind` ("tira da lista");
- `$project` ("escolhe e calcula os campos");
- `$sort -1` ("decrescente").

Terminar no gráfico de barras: a Cerrado estourou a franquia em 110%.

```bash
npm run a2 -- --funcionalidade=2 --passo-a-passo
```

Ir etapa por etapa:
- `$unwind` 3→13 ("cada fatura vira uma linha");
- `$match` 13→4 (em aberto);
- `$group` 4→3;
- `$project` com `$filter`/`$map`;
- `$switch` (risco);
- `$sort -1`.

Fechar com: "São bem diferentes: um começa filtrando eventos de outra coleção e usa `$lookup`; o outro abre arrays embutidos com `$unwind` e classifica com `$switch`." (tabela no fim de [A2-pipelines.md](A2-pipelines.md))

## 4. A3 — Redis (5 min)

```bash
npm run a3
```

Parte 1 — login:
- 1º login vem do **MongoDB** (mais lento); o 2º vem do **cache** (mais rápido), e a validade (TTL) aparece na tela;
- sessão e logout;
- 5 senhas erradas → **bloqueio**;
- e-mail inexistente barrado pelo **Bloom Filter** sem ir ao MongoDB;
- troca de senha **apaga o cache** (invalidação).

Parte 2 — estatísticas (simulação em volume):
- **HyperLogLog**: usuários únicos por dia e na semana (`PFMERGE`); erro < 1%; 12 KB contra megabytes de um Set comum;
- **Count-min sketch**: mensagens por cliente (nunca conta a menos) e ranking decrescente das ações;
- **Bloom Filter**: 0 falsos negativos, cerca de 1% de falsos positivos.

```bash
npm run a3 -- --sem-redis
```

"Se o Redis cair, o login continua pelo MongoDB" (degradação suave).

## 5. Tratamento de erros (1 min)
Mostrar [tratamento-de-erros.md](tratamento-de-erros.md) e rodar:

```bash
npm run a2 -- --mes=2026-13
```

Também dá para tirar o `REDIS_URL` do `.env` e rodar `npm run a3`: a mensagem explica o que falta.

## 6. Testes (30 s)

```bash
npm test
```

## Perguntas que o professor pode fazer

| Pergunta | Resposta curta |
|---|---|
| O que o `$unwind` faz? | Transforma um documento com um array de N itens em N documentos, um por item. |
| O que o `$group` faz? | Junta os documentos com o mesmo `_id` e calcula totais (`$sum`, `$min`, `$push`…). |
| Para que o `$project`? | Escolher, renomear e calcular os campos que saem; `0` esconde (ex.: `_id: 0`). |
| Como ordena decrescente? | `$sort` com `-1`. |
| Por que embutir e não referenciar? | Dados pequenos e lidos juntos: uma consulta só, sem `$lookup`. Separa só o que cresce sem limite. |
| Por que cache? | Ler da RAM (Redis) é muito mais rápido que ir ao banco; o TTL evita dado velho para sempre. |
| E se o dado mudar no banco? | A troca de senha apaga o cache (invalidação); o resto vence pelo TTL de 15 min. |
| O Bloom Filter pode errar? | Só no "sim" (falso positivo, ~1%). O "não" é sempre certo. No login, o falso positivo só custa uma consulta ao MongoDB. |
| HyperLogLog x Set? | O Set guarda cada usuário (cresce sem parar); o HLL usa no máximo 12 KB, com erro de ~0,81%. |
| Count-min sketch erra como? | Só para mais, nunca para menos; o erro é limitado pelo `CMS.INITBYPROB` (0,1% do total, 99% de confiança). |
