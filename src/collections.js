// Definição das 3 coleções do banco "kivo".
//
//   brokerages -> a corretora com TUDO que é dela embutido: plano, histórico de planos, usuários,
//                 seguradoras conectadas, rótulos, carteira e faturas (listas pequenas, lidas juntas)
//   customers  -> clientes finais (podem ser milhares por corretora: ficam separados)
//   usage      -> eventos de consumo de IA e mensagens (crescem sem parar: ficam separados)
//
// Cada coleção tem:
//   - validator: regras ($jsonSchema) que o MongoDB confere antes de aceitar um documento;
//   - indexes: índices para buscas rápidas e para garantir valores únicos.

// ---------- Pequenos atalhos para escrever os schemas ----------
const objectId = { bsonType: "objectId" };
const string = { bsonType: "string", minLength: 1 };
const date = { bsonType: "date" };
const dateOrNull = { bsonType: ["date", "null"] };
const money = { bsonType: "decimal" }; // Decimal128: dinheiro sem erro de arredondamento
const count = { bsonType: "int", minimum: 0 };
const oneOf = (...values) => ({ bsonType: "string", enum: values });
const pattern = (regex) => ({ bsonType: "string", pattern: regex });

const E164_PHONE = "^\\+[1-9][0-9]{7,14}$"; // ex.: +5534999990000
const EMAIL = "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$";
const HEX_COLOR = "^#[0-9A-Fa-f]{6}$";

// Subdocumento (fica dentro de outro documento)
function subdocument(required, properties) {
  return { bsonType: "object", required, properties, additionalProperties: false };
}

// Lista de subdocumentos
function arrayOf(item, { minItems = 0 } = {}) {
  return { bsonType: "array", minItems, items: item };
}

// Documento principal da coleção (inclui o _id)
function document(required, properties) {
  return {
    $jsonSchema: {
      bsonType: "object",
      required,
      properties: { _id: objectId, ...properties },
      additionalProperties: false,
    },
  };
}

// Plano: usado no plano atual e no histórico
const planFields = {
  planName: oneOf("starter", "pro", "business"),
  monthlyPrice: money,
  includedAiTokens: count, // franquia de tokens de IA por mês
  includedMessages: count, // franquia de mensagens por mês
  maxUsers: { bsonType: "int", minimum: 1 },
  startedAt: date,
};

// ---------- As coleções ----------
export const collections = [
  {
    name: "brokerages",
    validator: document(
      [
        "legalName", "tradeName", "taxId", "segments", "address", "contact", "status",
        "plan", "planHistory", "users", "insurers", "labels", "wallet", "invoices", "createdAt",
      ],
      {
        // --- cadastro ---
        legalName: string,
        tradeName: string,
        taxId: pattern("^[0-9]{14}$"), // CNPJ só com números
        segments: {
          bsonType: "array",
          minItems: 1,
          uniqueItems: true,
          items: oneOf("auto", "life", "health", "home", "business", "travel"),
        },
        address: subdocument(["street", "number", "district", "city", "state", "zipCode"], {
          street: string,
          number: string,
          complement: string,
          district: string,
          city: string,
          state: pattern("^[A-Z]{2}$"),
          zipCode: pattern("^[0-9]{8}$"),
        }),
        contact: subdocument(["email", "phone", "whatsapp"], {
          email: pattern(EMAIL),
          phone: pattern(E164_PHONE),
          whatsapp: pattern(E164_PHONE),
        }),
        status: oneOf("active", "suspended", "canceled"),

        // --- plano atual + histórico ---
        plan: subdocument(Object.keys(planFields).concat("renewsAt"), {
          ...planFields,
          renewsAt: date,
        }),
        planHistory: arrayOf(
          subdocument(["planName", "monthlyPrice", "startedAt", "endedAt"], {
            planName: planFields.planName,
            monthlyPrice: money,
            startedAt: date,
            endedAt: date,
          })
        ),

        // --- usuários do painel (dono, admin, atendente) ---
        users: arrayOf(
          subdocument(["userId", "name", "email", "phone", "role", "passwordHash", "createdAt"], {
            userId: objectId,
            name: string,
            email: pattern(EMAIL),
            phone: pattern(E164_PHONE),
            role: oneOf("owner", "admin", "agent"),
            passwordHash: pattern("^scrypt\\$[0-9a-f]+\\$[0-9a-f]+$"),
            createdAt: date,
          }),
          { minItems: 1 }
        ),

        // --- conexões com seguradoras ---
        insurers: arrayOf(
          subdocument(["insurerName", "status", "capabilities", "connectedAt", "lastSyncAt"], {
            insurerName: string,
            status: oneOf("connected", "disconnected", "error"),
            capabilities: {
              bsonType: "array",
              uniqueItems: true,
              items: oneOf("bank_slip_copy", "policy_lookup", "claim_status", "roadside_assistance"),
            },
            connectedAt: date,
            lastSyncAt: dateOrNull,
            lastError: string,
          })
        ),

        // --- rótulos para organizar os clientes ---
        labels: arrayOf(
          subdocument(["labelId", "name", "color"], {
            labelId: objectId,
            name: string,
            color: pattern(HEX_COLOR),
          })
        ),

        // --- carteira: saldo e limite de negativado ---
        wallet: subdocument(["balance", "overdraftLimit", "currency", "status", "updatedAt"], {
          balance: money, // pode ficar negativo, até o overdraftLimit
          overdraftLimit: money, // quanto a corretora pode ficar negativa
          currency: oneOf("BRL"),
          status: oneOf("ok", "negative", "blocked"),
          updatedAt: date,
        }),

        // --- faturas: mensalidade do plano e recarga da carteira ---
        invoices: arrayOf({
          ...subdocument(
            ["invoiceId", "type", "description", "amount", "paymentMethod", "status", "dueDate", "paidAt", "createdAt"],
            {
              invoiceId: objectId,
              type: oneOf("plan", "wallet_top_up"),
              planName: planFields.planName, // só quando type = "plan"
              description: string,
              amount: money,
              paymentMethod: oneOf("pix", "boleto", "credit_card"),
              status: oneOf("pending", "paid", "overdue", "canceled"),
              dueDate: date,
              paidAt: dateOrNull,
              createdAt: date,
            }
          ),
          // fatura de plano TEM planName; recarga NÃO tem
          anyOf: [
            { properties: { type: { enum: ["plan"] } }, required: ["planName"] },
            { properties: { type: { enum: ["wallet_top_up"] } }, not: { required: ["planName"] } },
          ],
        }),

        createdAt: date,
      }
    ),
    indexes: [
      { key: { taxId: 1 }, name: "unique_tax_id", unique: true },
      // o login procura a corretora pelo e-mail do usuário embutido
      { key: { "users.email": 1 }, name: "unique_user_email", unique: true },
    ],
  },

  {
    name: "customers",
    validator: document(["brokerageId", "name", "whatsappNumber", "labels", "createdAt"], {
      brokerageId: objectId,
      name: string,
      whatsappNumber: pattern(E164_PHONE),
      taxId: pattern("^[0-9]{11}$"), // CPF só com números
      email: pattern(EMAIL),
      // cópia do rótulo (id, nome e cor) para mostrar sem precisar buscar a corretora
      labels: arrayOf(
        subdocument(["labelId", "name", "color"], {
          labelId: objectId,
          name: string,
          color: pattern(HEX_COLOR),
        })
      ),
      createdAt: date,
    }),
    indexes: [
      {
        key: { brokerageId: 1, whatsappNumber: 1 },
        name: "unique_whatsapp_per_brokerage",
        unique: true,
      },
    ],
  },

  {
    // Consumo de tudo (IA + mensagens) com o preço de cada.
    // Regras de preço:
    //   IA:        totalPrice = quantity / 1.000.000 x unitPrice  (unitPrice é por 1 milhão de tokens)
    //   Mensagens: totalPrice = quantity x unitPrice              (unitPrice é por mensagem)
    //   quantity = includedQuantity (franquia do plano) + overageQuantity (excedente)
    //   overagePrice = preço só do excedente, que é descontado da carteira
    name: "usage",
    validator: {
      ...document(
        [
          "brokerageId", "customerId", "type", "quantity", "unit", "unitPrice", "totalPrice",
          "includedQuantity", "overageQuantity", "overagePrice", "usedAt",
        ],
        {
          brokerageId: objectId,
          customerId: objectId,
          type: oneOf("ai_tokens", "message_sent", "message_received"),
          quantity: { bsonType: "int", minimum: 1 },
          unit: oneOf("per_1m_tokens", "per_message"),
          unitPrice: money,
          totalPrice: money,
          includedQuantity: count,
          overageQuantity: count,
          overagePrice: money,
          model: string, // só para IA
          usedAt: date,
        }
      ),
      // A unidade tem que combinar com o tipo, e franquia + excedente tem que dar a quantidade
      $and: [
        {
          $or: [
            { type: "ai_tokens", unit: "per_1m_tokens", model: { $exists: true } },
            {
              type: { $in: ["message_sent", "message_received"] },
              unit: "per_message",
              model: { $exists: false },
            },
          ],
        },
        { $expr: { $eq: ["$quantity", { $add: ["$includedQuantity", "$overageQuantity"] }] } },
      ],
    },
    indexes: [{ key: { brokerageId: 1, type: 1, usedAt: 1 }, name: "brokerage_type_date" }],
  },
];

// Coleções da primeira versão (9 coleções) que agora estão embutidas em brokerages.
// O setup --reset apaga se ainda existirem.
export const LEGACY_COLLECTIONS = ["plans", "users", "insurers", "labels", "wallet", "invoices"];
