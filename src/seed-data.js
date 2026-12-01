// Documentos de exemplo: 3 corretoras fictícias (com plano, usuários, seguradoras, rótulos,
// carteira e faturas embutidos), seus clientes e o consumo de IA e mensagens.
// Todos os dados (CNPJ, CPF, telefones, e-mails, senhas) são inventados.
import { Decimal128, ObjectId } from "mongodb";
import { hashPassword } from "./passwords.js";

// Senha de todos os usuários de exemplo (só para a demonstração do login)
export const DEMO_PASSWORD = "Demo#2026";

const brl = (value) => Decimal128.fromString(value);
const at = (iso) => new Date(iso);

// Preços de exemplo (ilustrativos)
export const PRICES = {
  ai_tokens: "25.00", // R$ por 1 milhão de tokens
  message_sent: "0.08", // R$ por mensagem enviada
  message_received: "0.02", // R$ por mensagem recebida
};

// Calcula o preço com 2 casas, em centavos inteiros, para não errar arredondamento
function price(type, quantity) {
  const unitCents = Math.round(Number(PRICES[type]) * 100);
  const cents = type === "ai_tokens" ? Math.round((quantity / 1_000_000) * unitCents) : quantity * unitCents;
  return (cents / 100).toFixed(2);
}

function usage({ brokerageId, customerId, type, quantity, includedQuantity, usedAt }) {
  const overageQuantity = quantity - includedQuantity;
  const isAi = type === "ai_tokens";
  return {
    brokerageId,
    customerId,
    type,
    quantity,
    unit: isAi ? "per_1m_tokens" : "per_message",
    unitPrice: brl(PRICES[type]),
    totalPrice: brl(price(type, quantity)),
    includedQuantity,
    overageQuantity,
    overagePrice: brl(price(type, overageQuantity)),
    ...(isAi && { model: "llm-standard-v1" }),
    usedAt: at(usedAt),
  };
}

function user(name, email, phone, role, createdAt) {
  return {
    userId: new ObjectId(),
    name,
    email,
    phone,
    role,
    passwordHash: hashPassword(DEMO_PASSWORD),
    createdAt: at(createdAt),
  };
}

function label(name, color) {
  return { labelId: new ObjectId(), name, color };
}

function invoice(fields) {
  return { invoiceId: new ObjectId(), ...fields, amount: brl(fields.amount) };
}

const PLANS = {
  starter: { planName: "starter", monthlyPrice: brl("197.00"), includedAiTokens: 500_000, includedMessages: 300, maxUsers: 2 },
  pro: { planName: "pro", monthlyPrice: brl("497.00"), includedAiTokens: 2_000_000, includedMessages: 1_000, maxUsers: 5 },
  business: { planName: "business", monthlyPrice: brl("997.00"), includedAiTokens: 10_000_000, includedMessages: 5_000, maxUsers: 20 },
};

export function buildSeedData() {
  const horizonte = new ObjectId();
  const cerrado = new ObjectId();
  const ipe = new ObjectId();

  const horizonteLabels = { urgent: label("Urgent", "#E5484D"), renewal: label("Renewal", "#3E63DD") };
  const cerradoLabels = { vip: label("VIP", "#FFB224") };
  const ipeLabels = { newCustomer: label("New customer", "#30A46C") };

  // ---------- Corretoras (com tudo embutido) ----------
  const brokerages = [
    {
      _id: horizonte,
      legalName: "Horizonte Insurance Brokerage Ltd",
      tradeName: "Horizonte Seguros",
      taxId: "12345678000190",
      segments: ["auto", "home", "life"],
      address: {
        street: "Avenida Rondon Pacheco", number: "1500", complement: "Room 302",
        district: "Tibery", city: "Uberlandia", state: "MG", zipCode: "38405142",
      },
      contact: { email: "contact@horizonte.example", phone: "+553432100000", whatsapp: "+5534999990000" },
      status: "active",
      // começou no Starter e mudou para o Pro
      plan: { ...PLANS.pro, startedAt: at("2026-10-01T00:00:00Z"), renewsAt: at("2026-12-01T00:00:00Z") },
      planHistory: [
        { planName: "starter", monthlyPrice: PLANS.starter.monthlyPrice, startedAt: at("2026-09-01T10:00:00Z"), endedAt: at("2026-09-30T23:59:59Z") },
      ],
      users: [
        user("Ana Ribeiro", "ana@horizonte.example", "+5534999991111", "owner", "2026-09-01T10:00:00Z"),
        user("Bruno Lima", "bruno@horizonte.example", "+5534999992222", "agent", "2026-09-05T09:00:00Z"),
        user("Carla Souza", "carla@horizonte.example", "+5531999993333", "admin", "2026-09-10T08:00:00Z"),
      ],
      insurers: [
        {
          insurerName: "Porto Seguro", status: "connected",
          capabilities: ["bank_slip_copy", "policy_lookup", "claim_status", "roadside_assistance"],
          connectedAt: at("2026-09-02T11:00:00Z"), lastSyncAt: at("2026-11-28T06:00:00Z"),
        },
        {
          insurerName: "Allianz", status: "connected", capabilities: ["bank_slip_copy", "policy_lookup"],
          connectedAt: at("2026-09-03T15:20:00Z"), lastSyncAt: at("2026-11-28T06:05:00Z"),
        },
      ],
      labels: Object.values(horizonteLabels),
      // 200,00 de recarga - 2,58 de excedente = 197,42
      wallet: {
        balance: brl("197.42"), overdraftLimit: brl("50.00"), currency: "BRL", status: "ok",
        updatedAt: at("2026-10-29T18:20:06Z"),
      },
      invoices: [
        invoice({ type: "plan", planName: "starter", description: "Starter plan - September 2026", amount: "197.00", paymentMethod: "boleto", status: "paid", dueDate: at("2026-09-05T00:00:00Z"), paidAt: at("2026-09-04T16:00:00Z"), createdAt: at("2026-09-01T10:00:00Z") }),
        invoice({ type: "plan", planName: "pro", description: "Pro plan - October 2026", amount: "497.00", paymentMethod: "pix", status: "paid", dueDate: at("2026-10-05T00:00:00Z"), paidAt: at("2026-10-01T09:30:00Z"), createdAt: at("2026-10-01T00:00:00Z") }),
        invoice({ type: "plan", planName: "pro", description: "Pro plan - November 2026", amount: "497.00", paymentMethod: "pix", status: "paid", dueDate: at("2026-11-05T00:00:00Z"), paidAt: at("2026-11-03T10:00:00Z"), createdAt: at("2026-11-01T00:00:00Z") }),
        invoice({ type: "plan", planName: "pro", description: "Pro plan - December 2026", amount: "497.00", paymentMethod: "pix", status: "pending", dueDate: at("2026-12-05T00:00:00Z"), paidAt: null, createdAt: at("2026-11-28T00:00:00Z") }),
        invoice({ type: "wallet_top_up", description: "Wallet top-up", amount: "200.00", paymentMethod: "pix", status: "paid", dueDate: at("2026-10-02T00:00:00Z"), paidAt: at("2026-10-01T09:35:00Z"), createdAt: at("2026-10-01T09:34:00Z") }),
      ],
      createdAt: at("2026-09-01T10:00:00Z"),
    },
    {
      _id: cerrado,
      legalName: "Cerrado Insurance Brokerage Ltd",
      tradeName: "Cerrado Seguros",
      taxId: "98765432000110",
      segments: ["auto", "health", "business"],
      address: {
        street: "Rua da Bahia", number: "820", district: "Centro",
        city: "Belo Horizonte", state: "MG", zipCode: "30160011",
      },
      contact: { email: "hello@cerrado.example", phone: "+553130000000", whatsapp: "+5531988880000" },
      status: "active",
      plan: { ...PLANS.starter, startedAt: at("2026-10-01T14:30:00Z"), renewsAt: at("2026-12-01T14:30:00Z") },
      planHistory: [],
      users: [
        user("Carla Souza", "carla@cerrado.example", "+5531999994444", "owner", "2026-10-01T14:30:00Z"),
        user("Diego Martins", "diego@cerrado.example", "+5531999995555", "agent", "2026-10-02T08:00:00Z"),
      ],
      insurers: [
        {
          insurerName: "Tokio Marine", status: "error", capabilities: ["bank_slip_copy", "claim_status"],
          connectedAt: at("2026-10-02T10:00:00Z"), lastSyncAt: null,
          lastError: "Invalid credentials: the insurer rejected the API key",
        },
      ],
      labels: Object.values(cerradoLabels),
      // 10,00 de recarga - 13,87 de excedente = -3,87 (negativada, dentro do limite de 30,00)
      wallet: {
        balance: brl("-3.87"), overdraftLimit: brl("30.00"), currency: "BRL", status: "negative",
        updatedAt: at("2026-10-30T09:05:11Z"),
      },
      invoices: [
        invoice({ type: "plan", planName: "starter", description: "Starter plan - October 2026", amount: "197.00", paymentMethod: "credit_card", status: "paid", dueDate: at("2026-10-01T14:30:00Z"), paidAt: at("2026-10-01T14:31:00Z"), createdAt: at("2026-10-01T14:30:00Z") }),
        invoice({ type: "plan", planName: "starter", description: "Starter plan - November 2026", amount: "197.00", paymentMethod: "boleto", status: "overdue", dueDate: at("2026-11-01T14:30:00Z"), paidAt: null, createdAt: at("2026-10-28T00:00:00Z") }),
        invoice({ type: "wallet_top_up", description: "Wallet top-up", amount: "10.00", paymentMethod: "pix", status: "paid", dueDate: at("2026-10-02T00:00:00Z"), paidAt: at("2026-10-01T15:00:00Z"), createdAt: at("2026-10-01T14:59:00Z") }),
        invoice({ type: "wallet_top_up", description: "Wallet top-up to clear negative balance", amount: "100.00", paymentMethod: "boleto", status: "pending", dueDate: at("2026-12-02T00:00:00Z"), paidAt: null, createdAt: at("2026-11-27T09:10:00Z") }),
      ],
      createdAt: at("2026-10-01T14:30:00Z"),
    },
    {
      _id: ipe,
      legalName: "Ipe Insurance Brokerage Ltd",
      tradeName: "Ipe Seguros",
      taxId: "45678912000133",
      segments: ["life", "health", "travel"],
      address: {
        street: "Avenida T-63", number: "1200", district: "Setor Bueno",
        city: "Goiania", state: "GO", zipCode: "74230100",
      },
      contact: { email: "team@ipe.example", phone: "+556232000000", whatsapp: "+5562977770000" },
      status: "active",
      plan: { ...PLANS.business, startedAt: at("2026-09-15T12:00:00Z"), renewsAt: at("2026-12-15T12:00:00Z") },
      planHistory: [],
      users: [
        user("Eduardo Alves", "eduardo@ipe.example", "+5562999996666", "owner", "2026-09-15T12:00:00Z"),
        user("Fabiana Rocha", "fabiana@ipe.example", "+5562999997777", "agent", "2026-09-16T09:00:00Z"),
      ],
      insurers: [
        {
          insurerName: "Bradesco Seguros", status: "connected", capabilities: ["policy_lookup", "claim_status"],
          connectedAt: at("2026-09-16T10:00:00Z"), lastSyncAt: at("2026-11-28T06:10:00Z"),
        },
        {
          insurerName: "SulAmerica", status: "disconnected", capabilities: ["bank_slip_copy"],
          connectedAt: at("2026-09-20T10:00:00Z"), lastSyncAt: at("2026-10-15T06:00:00Z"),
        },
      ],
      labels: Object.values(ipeLabels),
      // 50,00 de recarga - 0,00 de excedente = 50,00
      wallet: {
        balance: brl("50.00"), overdraftLimit: brl("100.00"), currency: "BRL", status: "ok",
        updatedAt: at("2026-09-15T12:05:00Z"),
      },
      invoices: [
        invoice({ type: "plan", planName: "business", description: "Business plan - October 2026", amount: "997.00", paymentMethod: "pix", status: "paid", dueDate: at("2026-10-15T00:00:00Z"), paidAt: at("2026-10-14T10:00:00Z"), createdAt: at("2026-10-10T00:00:00Z") }),
        invoice({ type: "plan", planName: "business", description: "Business plan - November 2026", amount: "997.00", paymentMethod: "pix", status: "paid", dueDate: at("2026-11-15T00:00:00Z"), paidAt: at("2026-11-13T10:00:00Z"), createdAt: at("2026-11-10T00:00:00Z") }),
        invoice({ type: "wallet_top_up", description: "Wallet top-up", amount: "50.00", paymentMethod: "pix", status: "paid", dueDate: at("2026-09-16T00:00:00Z"), paidAt: at("2026-09-15T12:05:00Z"), createdAt: at("2026-09-15T12:04:00Z") }),
        invoice({ type: "wallet_top_up", description: "Wallet top-up", amount: "100.00", paymentMethod: "boleto", status: "pending", dueDate: at("2026-12-10T00:00:00Z"), paidAt: null, createdAt: at("2026-11-29T00:00:00Z") }),
      ],
      createdAt: at("2026-09-15T12:00:00Z"),
    },
  ];

  // ---------- Clientes ----------
  const joao = new ObjectId();
  const maria = new ObjectId();
  const pedro = new ObjectId();
  const lucas = new ObjectId();
  const fernanda = new ObjectId();
  const customers = [
    { _id: joao, brokerageId: horizonte, name: "Joao Pereira", whatsappNumber: "+5534988881111", taxId: "11122233344", labels: [horizonteLabels.renewal], createdAt: at("2026-09-15T13:00:00Z") },
    { _id: maria, brokerageId: horizonte, name: "Maria Oliveira", whatsappNumber: "+5534988882222", taxId: "55566677788", email: "maria.oliveira@mail.example", labels: [horizonteLabels.urgent], createdAt: at("2026-10-03T08:45:00Z") },
    { _id: pedro, brokerageId: cerrado, name: "Pedro Santos", whatsappNumber: "+5531977773333", labels: [cerradoLabels.vip], createdAt: at("2026-10-05T17:10:00Z") },
    { _id: lucas, brokerageId: ipe, name: "Lucas Carvalho", whatsappNumber: "+5562966664444", labels: [ipeLabels.newCustomer], createdAt: at("2026-10-07T10:00:00Z") },
    { _id: fernanda, brokerageId: ipe, name: "Fernanda Dias", whatsappNumber: "+5562966665555", email: "fernanda.dias@mail.example", labels: [], createdAt: at("2026-10-08T11:30:00Z") },
  ];

  // ---------- Consumo (IA + mensagens) ----------
  const usageDocs = [
    // Horizonte, outubro: dentro da franquia...
    usage({ brokerageId: horizonte, customerId: joao, type: "message_received", quantity: 1, includedQuantity: 1, usedAt: "2026-10-05T12:00:00Z" }),
    usage({ brokerageId: horizonte, customerId: joao, type: "ai_tokens", quantity: 12_400, includedQuantity: 12_400, usedAt: "2026-10-05T12:00:03Z" }),
    usage({ brokerageId: horizonte, customerId: joao, type: "message_sent", quantity: 1, includedQuantity: 1, usedAt: "2026-10-05T12:00:04Z" }),
    // ...e a franquia de IA acabou no meio desta resposta (50 mil na franquia, 100 mil de excedente)
    usage({ brokerageId: horizonte, customerId: maria, type: "message_received", quantity: 1, includedQuantity: 1, usedAt: "2026-10-29T18:20:00Z" }),
    usage({ brokerageId: horizonte, customerId: maria, type: "ai_tokens", quantity: 150_000, includedQuantity: 50_000, usedAt: "2026-10-29T18:20:05Z" }),
    usage({ brokerageId: horizonte, customerId: maria, type: "message_sent", quantity: 1, includedQuantity: 0, usedAt: "2026-10-29T18:20:06Z" }),
    // Horizonte, novembro (franquia nova)
    usage({ brokerageId: horizonte, customerId: joao, type: "ai_tokens", quantity: 80_000, includedQuantity: 80_000, usedAt: "2026-11-10T09:00:00Z" }),
    usage({ brokerageId: horizonte, customerId: joao, type: "message_sent", quantity: 1, includedQuantity: 1, usedAt: "2026-11-10T09:00:02Z" }),
    // Cerrado, outubro: a franquia de IA e a de mensagens já acabaram, tudo é excedente
    usage({ brokerageId: cerrado, customerId: pedro, type: "message_received", quantity: 2, includedQuantity: 0, usedAt: "2026-10-30T09:00:00Z" }),
    usage({ brokerageId: cerrado, customerId: pedro, type: "ai_tokens", quantity: 300_000, includedQuantity: 0, usedAt: "2026-10-30T09:00:04Z" }),
    usage({ brokerageId: cerrado, customerId: pedro, type: "ai_tokens", quantity: 250_000, includedQuantity: 0, usedAt: "2026-10-30T09:05:10Z" }),
    usage({ brokerageId: cerrado, customerId: pedro, type: "message_sent", quantity: 1, includedQuantity: 0, usedAt: "2026-10-30T09:05:11Z" }),
    // Ipe, outubro: plano grande, tudo dentro da franquia
    usage({ brokerageId: ipe, customerId: lucas, type: "message_received", quantity: 3, includedQuantity: 3, usedAt: "2026-10-12T14:00:00Z" }),
    usage({ brokerageId: ipe, customerId: lucas, type: "ai_tokens", quantity: 400_000, includedQuantity: 400_000, usedAt: "2026-10-12T14:00:05Z" }),
    usage({ brokerageId: ipe, customerId: lucas, type: "message_sent", quantity: 3, includedQuantity: 3, usedAt: "2026-10-12T14:00:06Z" }),
    usage({ brokerageId: ipe, customerId: fernanda, type: "ai_tokens", quantity: 600_000, includedQuantity: 600_000, usedAt: "2026-10-20T16:30:00Z" }),
    usage({ brokerageId: ipe, customerId: fernanda, type: "message_sent", quantity: 2, includedQuantity: 2, usedAt: "2026-10-20T16:30:02Z" }),
    // Cerrado e Ipe, novembro: franquia nova, tudo dentro dela
    usage({ brokerageId: cerrado, customerId: pedro, type: "ai_tokens", quantity: 100_000, includedQuantity: 100_000, usedAt: "2026-11-12T10:00:00Z" }),
    usage({ brokerageId: cerrado, customerId: pedro, type: "message_sent", quantity: 1, includedQuantity: 1, usedAt: "2026-11-12T10:00:02Z" }),
    usage({ brokerageId: ipe, customerId: fernanda, type: "ai_tokens", quantity: 900_000, includedQuantity: 900_000, usedAt: "2026-11-18T15:00:00Z" }),
    usage({ brokerageId: ipe, customerId: fernanda, type: "message_sent", quantity: 4, includedQuantity: 4, usedAt: "2026-11-18T15:00:03Z" }),
  ];

  return { brokerages, customers, usage: usageDocs };
}
