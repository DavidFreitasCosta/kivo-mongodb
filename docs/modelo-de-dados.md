# Modelo de dados — banco `kivo` (3 coleções)

O código que cria tudo está em [`src/collections.js`](../src/collections.js) e os exemplos em [`src/seed-data.js`](../src/seed-data.js).

## A ideia: embutir o que é da corretora, separar o que cresce sem parar

No MongoDB dá para guardar um documento **dentro** de outro (embutir) ou guardar só o `_id` dele (referenciar).

**Analogia:** a corretora é uma **pasta**. O que é pequeno e sempre consultado junto (contrato do plano, lista da equipe, seguradoras, carteira, boletos do plano) fica **dentro da pasta**. O que é enorme e cresce todo dia (milhares de clientes, milhões de eventos de consumo) fica num **arquivo à parte**, com uma etiqueta dizendo de qual pasta é (`brokerageId`).

Regra usada:
- **Embutir** quando a lista é **pequena** e é **lida junto** com o dono.
- **Separar** quando a lista **cresce sem limite**. Um documento do MongoDB tem no máximo **16 MB**.

```mermaid
erDiagram
    brokerages {
        ObjectId _id
        string tradeName
        object plan "embutido"
        array planHistory "embutido"
        array users "embutido"
        array insurers "embutido"
        array labels "embutido"
        object wallet "embutido"
        array invoices "embutido"
    }
    customers {
        ObjectId _id
        ObjectId brokerageId
        string whatsappNumber
        array labels "cópia do rótulo"
    }
    usage {
        ObjectId _id
        ObjectId brokerageId
        ObjectId customerId
        string type
        decimal totalPrice
        decimal overagePrice
    }
    brokerages ||--o{ customers : "brokerageId"
    brokerages ||--o{ usage : "brokerageId"
    customers ||--o{ usage : "customerId"
```

### Antes (A1) x agora

| A1 (9 coleções) | Agora (3 coleções) |
|---|---|
| `brokerages` | `brokerages` |
| `plans` | → `brokerages.plan` + `brokerages.planHistory[]` |
| `users` | → `brokerages.users[]` |
| `insurers` | → `brokerages.insurers[]` |
| `labels` | → `brokerages.labels[]` (e uma cópia em `customers.labels[]`) |
| `wallet` | → `brokerages.wallet` |
| `invoices` | → `brokerages.invoices[]` |
| `customers` | `customers` |
| `usage` | `usage` |

Vantagem: ler uma corretora agora é **1 consulta**, sem juntar 7 coleções. O login acha o usuário buscando `users.email` dentro das corretoras.

---

## `brokerages` — a corretora com tudo dela

| Campo | Tipo | Descrição |
|---|---|---|
| `legalName` / `tradeName` | string | Razão social / nome fantasia |
| `taxId` | string (14 dígitos) | CNPJ — **único** |
| `segments` | array | Ramos em que atua: `auto`, `life`, `health`, `home`, `business`, `travel` |
| `address` | objeto | `street`, `number`, `complement`, `district`, `city`, `state`, `zipCode` |
| `contact` | objeto | `email`, `phone`, `whatsapp` |
| `status` | string | `active`, `suspended`, `canceled` |
| `plan` | objeto | **Plano atual**: `planName`, `monthlyPrice`, `includedAiTokens`, `includedMessages`, `maxUsers`, `startedAt`, `renewsAt` |
| `planHistory` | array | Planos anteriores: `planName`, `monthlyPrice`, `startedAt`, `endedAt` |
| `users` | array (mín. 1) | **Equipe**: `userId`, `name`, `email` (**único em todo o banco**), `phone`, `role` (`owner`/`admin`/`agent`), `passwordHash` (scrypt), `createdAt` |
| `insurers` | array | **Seguradoras conectadas**: `insurerName`, `status` (`connected`/`disconnected`/`error`), `capabilities`, `connectedAt`, `lastSyncAt`, `lastError` |
| `labels` | array | **Rótulos**: `labelId`, `name`, `color` |
| `wallet` | objeto | **Carteira**: `balance` (pode ser negativo), `overdraftLimit` (limite de negativado), `currency`, `status`, `updatedAt` |
| `invoices` | array | **Faturas**: `invoiceId`, `type` (`plan` ou `wallet_top_up`), `planName` (só em fatura de plano), `description`, `amount`, `paymentMethod`, `status` (`pending`/`paid`/`overdue`/`canceled`), `dueDate`, `paidAt`, `createdAt` |
| `createdAt` | date | |

Índices:
- `taxId` (único);
- `users.email` (único: o mesmo e-mail não pode estar em duas corretoras, e o login fica rápido).

Regra especial no validador: fatura de **plano** precisa ter `planName`, e fatura de **recarga** não pode ter (`anyOf` no `$jsonSchema`).

## `customers` — clientes finais

| Campo | Tipo | Descrição |
|---|---|---|
| `brokerageId` | ObjectId | Corretora dona do cliente |
| `name` | string | |
| `whatsappNumber` | string | Formato `+55…` |
| `taxId` | string (11 dígitos, opcional) | CPF |
| `email` | string (opcional) | |
| `labels` | array | Cópia dos rótulos aplicados (`labelId`, `name`, `color`): mostra a etiqueta sem precisar buscar a corretora |
| `createdAt` | date | |

Índice: `(brokerageId, whatsappNumber)` único.

**Por que separada:** uma corretora pode ter milhares de clientes, e a busca é sempre "qual cliente tem este WhatsApp?".

## `usage` — consumo de IA e mensagens

Um documento por evento de consumo. O `type` diz o que foi consumido.

| Campo | Tipo | Descrição |
|---|---|---|
| `brokerageId` / `customerId` | ObjectId | Corretora e cliente |
| `type` | string | `ai_tokens`, `message_sent`, `message_received` |
| `quantity` | int | Tokens ou mensagens |
| `unit` | string | `per_1m_tokens` (IA) ou `per_message` |
| `unitPrice` | Decimal128 | Preço por 1 milhão de tokens, ou por mensagem |
| `totalPrice` | Decimal128 | Preço de todo o consumo |
| `includedQuantity` | int | Parte que entrou na franquia do plano |
| `overageQuantity` | int | **Excedente**: parte que passou da franquia |
| `overagePrice` | Decimal128 | Preço do excedente — descontado da carteira |
| `model` | string | Modelo de IA (só quando `type = ai_tokens`) |
| `usedAt` | date | |

Fórmulas:

```
IA:        totalPrice = quantity / 1.000.000 × unitPrice
Mensagens: totalPrice = quantity × unitPrice
Sempre:    quantity   = includedQuantity + overageQuantity
```

Regras extras no validador:
- a `unit` combina com o `type`;
- `model` só existe na IA;
- `quantity = includedQuantity + overageQuantity` (checado com `$expr`).

Índice: `(brokerageId, type, usedAt)`.

**Por que separada:** cresce o tempo todo (cada mensagem gera um evento). É a base dos relatórios mensais da A2.

---

## Dados de exemplo

| | Horizonte Seguros | Cerrado Seguros | Ipe Seguros |
|---|---|---|---|
| Cidade | Uberlândia/MG | Belo Horizonte/MG | Goiânia/GO |
| Plano | Pro (antes Starter) | Starter | Business |
| Usuários | 3 | 2 | 2 |
| Seguradoras | 2 conectadas | 1 com erro | 1 conectada, 1 desconectada |
| Carteira | R$ 197,42 | **−R$ 3,87** (negativada) | R$ 50,00 |
| Faturas em aberto | R$ 497,00 | R$ 297,00 (uma **vencida**) | R$ 100,00 |
| Clientes | 2 | 1 | 2 |

São 21 eventos de consumo, em outubro e novembro de 2026.

A carteira bate com o resto dos dados (o teste automático confere): **saldo = recargas pagas − excedentes cobrados**.

Todos os usuários de exemplo têm a senha `Demo#2026`, só para a demonstração do login.
