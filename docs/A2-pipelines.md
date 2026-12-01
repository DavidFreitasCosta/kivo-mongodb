# A2 — Duas funcionalidades com pipelines de agregação

Código: [`src/pipelines.js`](../src/pipelines.js) (os pipelines) e [`src/a2.js`](../src/a2.js) (a tela no terminal).

```bash
npm run a2 -- --mes=2026-10                 # as duas funcionalidades
npm run a2 -- --funcionalidade=1 --passo-a-passo
npm run a2 -- --funcionalidade=2 --passo-a-passo
```

## O que é um pipeline de agregação

É uma **linha de montagem**. Os documentos de uma coleção entram na primeira etapa. Cada etapa faz **uma** transformação (filtrar, agrupar, juntar, calcular, ordenar) e entrega o resultado para a próxima.

```
documentos → [$match] → [$group] → [$lookup] → [$project] → [$sort] → resultado
```

O modo `--passo-a-passo` roda o pipeline "cortado": primeiro só a etapa 1, depois as etapas 1 e 2, e assim por diante. Depois de cada etapa ele mostra **quantos documentos saíram** e **como eles ficaram**. É a melhor forma de ver o que cada etapa faz.

## As etapas usadas

| Etapa | O que faz | Analogia |
|---|---|---|
| `$match` | Filtra: deixa passar só quem atende à condição | Peneira |
| `$unwind` | "Abre" um array: 1 documento com 4 faturas vira 4 documentos, um por fatura | Desempacotar uma caixa e pôr cada item na esteira |
| `$group` | Junta documentos com a mesma chave (`_id`) e calcula `$sum`, `$min`, `$first`, `$push`, `$addToSet` | Separar as notas fiscais por cliente e somar cada pilha |
| `$lookup` | Busca dados em outra coleção (parecido com o JOIN do SQL) | Ir no arquivo buscar a pasta da corretora |
| `$project` | Escolhe quais campos saem, renomeia e cria campos calculados (`0` esconde o campo) | Montar o relatório só com as colunas que importam |
| `$set` | Acrescenta campos novos e mantém os outros | Carimbar uma informação a mais |
| `$sort` | Ordena: `1` = crescente, **`-1` = decrescente** | Pôr em fila do maior para o menor |

Operadores usados dentro das etapas:
- `$sum`: soma.
- `$cond`: se/então/senão.
- `$switch`: vários "se".
- `$filter`: filtra um array.
- `$map`: transforma cada item de um array.
- `$add`: adição.
- `$divide` / `$multiply` / `$round`: contas.
- `$concat`: junta textos.

---

## Funcionalidade 1 — Fechamento de consumo do mês

**Pergunta de negócio:** no fim do mês, quanto cada corretora consumiu de IA e de mensagens, quanto passou da franquia do plano (excedente) e quanto foi cobrado da carteira. Quem mais pagou de excedente aparece primeiro.

**Coleção:** `usage`.
**Etapas:** `$match → $group → $group → $lookup → $unwind → $project → $sort`.

| # | Etapa | Entra → sai (outubro/2026) | O que acontece |
|---|---|---|---|
| 1 | `$match` | 21 → **15** | Fica só com os eventos de outubro (`usedAt` ≥ 01/10 e < 01/11). Filtrar primeiro é mais rápido e usa o índice. |
| 2 | `$group` por **corretora + tipo** | 15 → **9** | 3 corretoras × 3 tipos. Soma quantidade, preço e excedente de cada par. |
| 3 | `$group` por **corretora** | 9 → **3** | Junta os 3 tipos de cada corretora. `$push` guarda o detalhe numa lista (`byType`); `$cond` separa tokens de IA de mensagens na soma. |
| 4 | `$lookup` em `brokerages` | 3 → 3 | Traz nome, plano e carteira de cada corretora para o campo `brokerage` (uma lista). |
| 5 | `$unwind` | 3 → 3 | Transforma a lista `brokerage` (de 1 item) num objeto simples. |
| 6 | `$project` | 3 → 3 | Monta o relatório: % da franquia usada (`$divide`, `$multiply`, `$round`), saldo disponível (`$add`: saldo + limite) e esconde o `_id`. |
| 7 | `$sort` `{ overageCharged: -1, totalPrice: -1 }` | 3 → 3 | **Decrescente** pelo excedente cobrado; o empate é decidido pelo consumo total. |

Exemplo do que sai da etapa 2:

```json
{ "_id": { "brokerageId": "…", "type": "ai_tokens" }, "events": 2, "quantity": 550000,
  "overageQuantity": 550000, "totalPrice": "13.75", "overagePrice": "13.75" }
```

Resultado final:

| Corretora | Plano | Tokens IA | % franquia IA | Consumo total | **Excedente cobrado** | Saldo disponível |
|---|---|---|---|---|---|---|
| Cerrado Seguros | starter | 550.000 | **110%** | R$ 13,87 | **R$ 13,87** | R$ 26,13 |
| Horizonte Seguros | pro | 162.400 | 8,1% | R$ 4,26 | **R$ 2,58** | R$ 247,42 |
| Ipe Seguros | business | 1.000.000 | 10% | R$ 25,46 | **R$ 0,00** | R$ 150,00 |

Leitura: a Cerrado passou 10% da franquia de IA e pagou tudo como excedente, por isso está negativada. A Ipe consumiu mais, mas o plano Business cobre.

---

## Funcionalidade 2 — Risco financeiro das corretoras

**Pergunta de negócio:** quais corretoras têm faturas em aberto, quanto devem, se a carteira aguenta e se alguma seguradora está com problema. Do maior risco para o menor.

**Coleção:** `brokerages`, trabalhando nos arrays **embutidos** (`invoices`, `insurers`, `wallet`).
**Etapas:** `$unwind → $match → $group → $project → $set → $set → $sort`.

| # | Etapa | Entra → sai | O que acontece |
|---|---|---|---|
| 1 | `$unwind` `invoices` | 3 → **13** | Cada corretora vira uma linha por fatura (5 + 4 + 4 = 13). Os dados da corretora se repetem em cada linha. |
| 2 | `$match` status `pending`/`overdue` | 13 → **4** | Saem as faturas pagas. Ficam 4 em aberto. |
| 3 | `$group` por corretora | 4 → **3** | `$sum` do valor em aberto, contagem de faturas e de vencidas (`$cond`), tipos sem repetir (`$addToSet`), vencimento mais próximo (`$min`). `$first` guarda carteira e seguradoras. |
| 4 | `$project` | 3 → 3 | Saldo disponível (`$add`). `$filter` pega as seguradoras que **não** estão conectadas e `$map` deixa só o nome e o status delas. |
| 5 | `$set` com `$switch` | 3 → 3 | Classifica o risco (regra abaixo). |
| 6 | `$set` com `$switch` | 3 → 3 | Transforma o risco em número (alto = 3, médio = 2, baixo = 1) para ordenar. |
| 7 | `$sort` `{ riskScore: -1, openAmount: -1 }` | 3 → 3 | **Decrescente**: maior risco primeiro; o empate é decidido pelo maior valor em aberto. |

Regra do risco (`$switch`):
- **ALTO**: tem fatura vencida **ou** o saldo disponível acabou (≤ 0).
- **MÉDIO**: o valor em aberto é maior que o saldo disponível.
- **BAIXO**: nos outros casos.

Exemplo do que sai da etapa 1 (só os campos que importam):

```json
{ "tradeName": "Cerrado Seguros", "invoices": { "description": "Starter plan - November 2026", "status": "overdue", "amount": "197.00" } }
```

Resultado final:

| Corretora | Risco | Em aberto | Vencidas | Saldo disponível | Seguradoras com problema |
|---|---|---|---|---|---|
| Cerrado Seguros | 🔴 ALTO | R$ 297,00 | 1 | R$ 26,13 | Tokio Marine (error) |
| Horizonte Seguros | 🟡 MÉDIO | R$ 497,00 | 0 | R$ 247,42 | - |
| Ipe Seguros | 🟢 BAIXO | R$ 100,00 | 0 | R$ 150,00 | SulAmerica (disconnected) |

---

## Por que os dois pipelines são "bem diferentes"

| | Funcionalidade 1 | Funcionalidade 2 |
|---|---|---|
| Coleção | `usage` (eventos separados) | `brokerages` (arrays embutidos) |
| Começa com | `$match` (filtro por data) | `$unwind` (abre o array de faturas) |
| Agrupamento | **dois** `$group` seguidos (corretora + tipo, depois só corretora) | **um** `$group` que desfaz o `$unwind` |
| Busca em outra coleção | `$lookup` em `brokerages` | não precisa: os dados já estão embutidos |
| Cálculo | percentuais e somas | classificação com `$switch`, `$filter` e `$map` |
| Ordena por | excedente cobrado (−1) | risco e valor em aberto (−1) |

## Tratamento de erros nesta parte

| Situação | O que acontece |
|---|---|
| Mês em formato errado (`--mes=2026-13`) | `Mês inválido… Use o formato AAAA-MM` |
| Opção desconhecida | Lista as opções válidas |
| Mês sem consumo | "Nenhum consumo encontrado em …" (não quebra) |
| Coleção `usage` vazia | "Rode `npm run setup`" |
| Divisão por zero no % da franquia | `$cond` devolve `null` e a tabela mostra "-" |
| Atlas fora do ar ou IP bloqueado | Mensagem explicando o que fazer (ver [tratamento-de-erros.md](tratamento-de-erros.md)) |
