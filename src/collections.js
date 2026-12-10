// A1 — As 3 coleções do banco: as regras que cada documento segue e os índices.

// Regras: todos os campos listados são obrigatórios e precisam ter o tipo indicado
function rules(fields) {
  const properties = {};
  for (const [name, type] of Object.entries(fields)) {
    properties[name] = typeof type === "string" ? { bsonType: type } : type;
  }
  return { bsonType: "object", required: Object.keys(fields), properties };
}

const list = (fields) => ({ bsonType: "array", items: rules(fields) }); // lista de objetos
const oneOf = (...values) => ({ enum: values }); // só aceita um destes valores

export const collections = [
  {
    // Corretora, com tudo que é dela dentro do mesmo documento
    name: "brokerages",
    schema: rules({
      legalName: "string",
      tradeName: "string",
      taxId: { bsonType: "string", pattern: "^[0-9]{14}$" }, // CNPJ: 14 números
      segments: "array",
      address: rules({ street: "string", city: "string", state: "string", zipCode: "string" }),
      contact: rules({ email: "string", phone: "string", whatsapp: "string" }),
      status: oneOf("active", "suspended", "canceled"),
      plan: rules({ planName: "string", monthlyPrice: "decimal", includedAiTokens: "int", includedMessages: "int" }),
      planHistory: "array",
      users: list({ name: "string", email: "string", role: oneOf("owner", "admin", "agent"), passwordHash: "string" }),
      insurers: list({ insurerName: "string", status: oneOf("connected", "disconnected", "error") }),
      labels: list({ name: "string", color: "string" }),
      wallet: rules({ balance: "decimal", overdraftLimit: "decimal" }),
      invoices: list({ type: oneOf("plan", "wallet_top_up"), amount: "decimal", status: oneOf("pending", "paid", "overdue", "canceled"), dueDate: "date" }),
      createdAt: "date",
    }),
    indexes: [
      { key: { taxId: 1 }, unique: true }, // não repete CNPJ
      { key: { "users.email": 1 }, unique: true }, // não repete e-mail de usuário
    ],
  },
  {
    // Clientes finais, que falam com a corretora pelo WhatsApp
    name: "customers",
    schema: rules({ brokerageId: "objectId", name: "string", whatsappNumber: "string", labels: "array", createdAt: "date" }),
    indexes: [{ key: { brokerageId: 1, whatsappNumber: 1 }, unique: true }], // não repete WhatsApp na mesma corretora
  },
  {
    // Consumo de IA e de mensagens
    name: "usage",
    schema: rules({
      brokerageId: "objectId",
      customerId: "objectId",
      type: oneOf("ai_tokens", "message_sent", "message_received"),
      quantity: "int", // total usado = franquia + excedente
      includedQuantity: "int", // coberto pela franquia do plano
      overageQuantity: "int", // excedente
      unitPrice: "decimal",
      totalPrice: "decimal",
      overagePrice: "decimal", // valor cobrado da carteira
      usedAt: "date",
    }),
    indexes: [{ key: { brokerageId: 1, type: 1, usedAt: 1 } }],
  },
];
