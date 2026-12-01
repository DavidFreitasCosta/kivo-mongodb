// Definition of the 3 collections of the "kivo" database.
//
//   brokerages -> the brokerage with EVERYTHING it owns embedded: plan, plan history, users,
//                 connected insurers, labels, wallet and invoices (small lists, read together)
//   customers  -> end customers (can be thousands per brokerage: kept separate)
//   usage      -> AI and message consumption events (grow without limit: kept separate)
//
// Each collection has:
//   - validator: rules ($jsonSchema) MongoDB checks before accepting a document;
//   - indexes: for fast lookups and to guarantee unique values.

// ---------- Small shortcuts for writing the schemas ----------
const objectId = { bsonType: "objectId" };
const string = { bsonType: "string", minLength: 1 };
const date = { bsonType: "date" };
const dateOrNull = { bsonType: ["date", "null"] };
const money = { bsonType: "decimal" }; // Decimal128: money without rounding errors
const count = { bsonType: "int", minimum: 0 };
const oneOf = (...values) => ({ bsonType: "string", enum: values });
const pattern = (regex) => ({ bsonType: "string", pattern: regex });

const E164_PHONE = "^\\+[1-9][0-9]{7,14}$"; // e.g. +5534999990000
const EMAIL = "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$";
const HEX_COLOR = "^#[0-9A-Fa-f]{6}$";

// Subdocument (lives inside another document)
function subdocument(required, properties) {
  return { bsonType: "object", required, properties, additionalProperties: false };
}

// List of subdocuments
function arrayOf(item, { minItems = 0 } = {}) {
  return { bsonType: "array", minItems, items: item };
}

// Top-level document of the collection (includes _id)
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

// Plan: used by the current plan and by the history
const planFields = {
  planName: oneOf("starter", "pro", "business"),
  monthlyPrice: money,
  includedAiTokens: count, // monthly AI token allowance
  includedMessages: count, // monthly message allowance
  maxUsers: { bsonType: "int", minimum: 1 },
  startedAt: date,
};

// ---------- The collections ----------
export const collections = [
  {
    name: "brokerages",
    validator: document(
      [
        "legalName", "tradeName", "taxId", "segments", "address", "contact", "status",
        "plan", "planHistory", "users", "insurers", "labels", "wallet", "invoices", "createdAt",
      ],
      {
        // --- registration ---
        legalName: string,
        tradeName: string,
        taxId: pattern("^[0-9]{14}$"), // CNPJ, digits only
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

        // --- current plan + history ---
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

        // --- dashboard users (owner, admin, agent) ---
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

        // --- insurer connections ---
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

        // --- labels to organize customers ---
        labels: arrayOf(
          subdocument(["labelId", "name", "color"], {
            labelId: objectId,
            name: string,
            color: pattern(HEX_COLOR),
          })
        ),

        // --- wallet: balance and overdraft limit ---
        wallet: subdocument(["balance", "overdraftLimit", "currency", "status", "updatedAt"], {
          balance: money, // may go negative, down to the overdraftLimit
          overdraftLimit: money, // how far below zero the brokerage may go
          currency: oneOf("BRL"),
          status: oneOf("ok", "negative", "blocked"),
          updatedAt: date,
        }),

        // --- invoices: plan subscription and wallet top-ups ---
        invoices: arrayOf({
          ...subdocument(
            ["invoiceId", "type", "description", "amount", "paymentMethod", "status", "dueDate", "paidAt", "createdAt"],
            {
              invoiceId: objectId,
              type: oneOf("plan", "wallet_top_up"),
              planName: planFields.planName, // only when type = "plan"
              description: string,
              amount: money,
              paymentMethod: oneOf("pix", "boleto", "credit_card"),
              status: oneOf("pending", "paid", "overdue", "canceled"),
              dueDate: date,
              paidAt: dateOrNull,
              createdAt: date,
            }
          ),
          // a plan invoice HAS planName; a top-up does NOT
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
      // login finds the brokerage by the embedded user's e-mail
      { key: { "users.email": 1 }, name: "unique_user_email", unique: true },
    ],
  },

  {
    name: "customers",
    validator: document(["brokerageId", "name", "whatsappNumber", "labels", "createdAt"], {
      brokerageId: objectId,
      name: string,
      whatsappNumber: pattern(E164_PHONE),
      taxId: pattern("^[0-9]{11}$"), // CPF, digits only
      email: pattern(EMAIL),
      // copy of the label (id, name, color) so it can be shown without loading the brokerage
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
    // All consumption (AI + messages) with the price of each.
    // Pricing rules:
    //   AI:        totalPrice = quantity / 1,000,000 x unitPrice  (unitPrice is per 1 million tokens)
    //   Messages:  totalPrice = quantity x unitPrice              (unitPrice is per message)
    //   quantity = includedQuantity (plan allowance) + overageQuantity (overage)
    //   overagePrice = price of the overage only, charged to the wallet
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
          model: string, // AI only
          usedAt: date,
        }
      ),
      // The unit must match the type, and allowance + overage must add up to the quantity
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

// Collections from the first version (9 collections) that are now embedded in brokerages.
// setup --reset drops them if they still exist.
export const LEGACY_COLLECTIONS = ["plans", "users", "insurers", "labels", "wallet", "invoices"];
