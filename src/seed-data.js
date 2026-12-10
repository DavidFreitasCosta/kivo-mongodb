// Dados de exemplo (tudo fictício): 3 corretoras, 5 clientes e o consumo deles.
import { Decimal128, ObjectId } from "mongodb";
import { hashPassword } from "./config.js";

export const DEMO_PASSWORD = "Demo#2026"; // senha de todos os usuários de exemplo

// ---------- Atalhos para escrever menos ----------
const id = () => new ObjectId();
const brl = (value) => Decimal128.fromString(value); // dinheiro sem erro de arredondamento
const date = (text) => new Date(text);
const label = (name, color) => ({ name, color });
const insurer = (insurerName, status) => ({ insurerName, status });

const user = (name, email, role) => ({ userId: id(), name, email, role, passwordHash: hashPassword(DEMO_PASSWORD) });

const invoice = (type, description, amount, status, dueDate) => ({
  type, description, amount: brl(amount), status, dueDate: date(dueDate),
});

const PLANS = {
  starter: { planName: "starter", monthlyPrice: brl("197.00"), includedAiTokens: 500_000, includedMessages: 300 },
  pro: { planName: "pro", monthlyPrice: brl("497.00"), includedAiTokens: 2_000_000, includedMessages: 1_000 },
  business: { planName: "business", monthlyPrice: brl("997.00"), includedAiTokens: 10_000_000, includedMessages: 5_000 },
};

// Preço por 1 milhão de tokens de IA, ou por mensagem
const PRICES = { ai_tokens: "25.00", message_sent: "0.08", message_received: "0.02" };

export function buildSeedData() {
  const [horizonte, cerrado, ipe] = [id(), id(), id()];
  const [joao, maria, pedro, lucas, fernanda] = [id(), id(), id(), id(), id()];

  const urgent = label("Urgente", "#E5484D");
  const renewal = label("Renovação", "#3E63DD");
  const vip = label("VIP", "#FFB224");
  const newCustomer = label("Cliente novo", "#30A46C");

  // ---------- Corretoras ----------
  const brokerages = [
    {
      _id: horizonte,
      legalName: "Horizonte Corretora de Seguros Ltda",
      tradeName: "Horizonte Seguros",
      taxId: "12345678000190",
      segments: ["auto", "home", "life"],
      address: { street: "Avenida Rondon Pacheco, 1500", city: "Uberlândia", state: "MG", zipCode: "38405142" },
      contact: { email: "contact@horizonte.example", phone: "+553432100000", whatsapp: "+5534999990000" },
      status: "active",
      plan: PLANS.pro,
      planHistory: [{ planName: "starter", startedAt: date("2026-09-01"), endedAt: date("2026-09-30") }],
      users: [
        user("Ana Ribeiro", "ana@horizonte.example", "owner"),
        user("Bruno Lima", "bruno@horizonte.example", "agent"),
        user("Carla Souza", "carla@horizonte.example", "admin"),
      ],
      insurers: [insurer("Porto Seguro", "connected"), insurer("Allianz", "connected")],
      labels: [urgent, renewal],
      wallet: { balance: brl("197.42"), overdraftLimit: brl("50.00") },
      invoices: [
        invoice("plan", "Plano Starter - setembro", "197.00", "paid", "2026-09-05"),
        invoice("plan", "Plano Pro - outubro", "497.00", "paid", "2026-10-05"),
        invoice("plan", "Plano Pro - novembro", "497.00", "paid", "2026-11-05"),
        invoice("plan", "Plano Pro - dezembro", "497.00", "pending", "2026-12-05"),
        invoice("wallet_top_up", "Recarga da carteira", "200.00", "paid", "2026-10-02"),
      ],
      createdAt: date("2026-09-01"),
    },
    {
      _id: cerrado,
      legalName: "Cerrado Corretora de Seguros Ltda",
      tradeName: "Cerrado Seguros",
      taxId: "98765432000110",
      segments: ["auto", "health", "business"],
      address: { street: "Rua da Bahia, 820", city: "Belo Horizonte", state: "MG", zipCode: "30160011" },
      contact: { email: "hello@cerrado.example", phone: "+553130000000", whatsapp: "+5531988880000" },
      status: "active",
      plan: PLANS.starter,
      planHistory: [],
      users: [
        user("Carla Souza", "carla@cerrado.example", "owner"),
        user("Diego Martins", "diego@cerrado.example", "agent"),
      ],
      insurers: [insurer("Tokio Marine", "error")],
      labels: [vip],
      wallet: { balance: brl("-3.87"), overdraftLimit: brl("30.00") }, // saldo negativo
      invoices: [
        invoice("plan", "Plano Starter - outubro", "197.00", "paid", "2026-10-01"),
        invoice("plan", "Plano Starter - novembro", "197.00", "overdue", "2026-11-01"),
        invoice("wallet_top_up", "Recarga da carteira", "10.00", "paid", "2026-10-02"),
        invoice("wallet_top_up", "Recarga para cobrir o negativo", "100.00", "pending", "2026-12-02"),
      ],
      createdAt: date("2026-10-01"),
    },
    {
      _id: ipe,
      legalName: "Ipê Corretora de Seguros Ltda",
      tradeName: "Ipe Seguros",
      taxId: "45678912000133",
      segments: ["life", "health", "travel"],
      address: { street: "Avenida T-63, 1200", city: "Goiânia", state: "GO", zipCode: "74230100" },
      contact: { email: "team@ipe.example", phone: "+556232000000", whatsapp: "+5562977770000" },
      status: "active",
      plan: PLANS.business,
      planHistory: [],
      users: [
        user("Eduardo Alves", "eduardo@ipe.example", "owner"),
        user("Fabiana Rocha", "fabiana@ipe.example", "agent"),
      ],
      insurers: [insurer("Bradesco Seguros", "connected"), insurer("SulAmerica", "disconnected")],
      labels: [newCustomer],
      wallet: { balance: brl("50.00"), overdraftLimit: brl("100.00") },
      invoices: [
        invoice("plan", "Plano Business - outubro", "997.00", "paid", "2026-10-15"),
        invoice("plan", "Plano Business - novembro", "997.00", "paid", "2026-11-15"),
        invoice("wallet_top_up", "Recarga da carteira", "50.00", "paid", "2026-09-16"),
        invoice("wallet_top_up", "Recarga da carteira", "100.00", "pending", "2026-12-10"),
      ],
      createdAt: date("2026-09-15"),
    },
  ];

  // ---------- Clientes ----------
  const createdAt = date("2026-10-01");
  const customers = [
    { _id: joao, brokerageId: horizonte, name: "João Pereira", whatsappNumber: "+5534988881111", labels: [renewal], createdAt },
    { _id: maria, brokerageId: horizonte, name: "Maria Oliveira", whatsappNumber: "+5534988882222", labels: [urgent], createdAt },
    { _id: pedro, brokerageId: cerrado, name: "Pedro Santos", whatsappNumber: "+5531977773333", labels: [vip], createdAt },
    { _id: lucas, brokerageId: ipe, name: "Lucas Carvalho", whatsappNumber: "+5562966664444", labels: [newCustomer], createdAt },
    { _id: fernanda, brokerageId: ipe, name: "Fernanda Dias", whatsappNumber: "+5562966665555", labels: [], createdAt },
  ];

  // ---------- Consumo ----------
  // Colunas: corretora, cliente, tipo, quantidade, coberto pela franquia, preço total, preço do excedente, data
  const usage = [
    [horizonte, joao, "message_received", 1, 1, "0.02", "0.00", "2026-10-05"],
    [horizonte, joao, "ai_tokens", 12_400, 12_400, "0.31", "0.00", "2026-10-05"],
    [horizonte, joao, "message_sent", 1, 1, "0.08", "0.00", "2026-10-05"],
    [horizonte, maria, "message_received", 1, 1, "0.02", "0.00", "2026-10-29"],
    [horizonte, maria, "ai_tokens", 150_000, 50_000, "3.75", "2.50", "2026-10-29"], // a franquia acabou aqui
    [horizonte, maria, "message_sent", 1, 0, "0.08", "0.08", "2026-10-29"],
    [cerrado, pedro, "message_received", 2, 0, "0.04", "0.04", "2026-10-30"], // Cerrado: tudo é excedente
    [cerrado, pedro, "ai_tokens", 300_000, 0, "7.50", "7.50", "2026-10-30"],
    [cerrado, pedro, "ai_tokens", 250_000, 0, "6.25", "6.25", "2026-10-30"],
    [cerrado, pedro, "message_sent", 1, 0, "0.08", "0.08", "2026-10-30"],
    [ipe, lucas, "message_received", 3, 3, "0.06", "0.00", "2026-10-12"], // Ipê: tudo dentro da franquia
    [ipe, lucas, "ai_tokens", 400_000, 400_000, "10.00", "0.00", "2026-10-12"],
    [ipe, lucas, "message_sent", 3, 3, "0.24", "0.00", "2026-10-12"],
    [ipe, fernanda, "ai_tokens", 600_000, 600_000, "15.00", "0.00", "2026-10-20"],
    [ipe, fernanda, "message_sent", 2, 2, "0.16", "0.00", "2026-10-20"],
    [horizonte, joao, "ai_tokens", 80_000, 80_000, "2.00", "0.00", "2026-11-10"],
    [horizonte, joao, "message_sent", 1, 1, "0.08", "0.00", "2026-11-10"],
    [cerrado, pedro, "ai_tokens", 100_000, 100_000, "2.50", "0.00", "2026-11-12"],
    [cerrado, pedro, "message_sent", 1, 1, "0.08", "0.00", "2026-11-12"],
    [ipe, fernanda, "ai_tokens", 900_000, 900_000, "22.50", "0.00", "2026-11-18"],
    [ipe, fernanda, "message_sent", 4, 4, "0.32", "0.00", "2026-11-18"],
  ].map(([brokerageId, customerId, type, quantity, included, total, overage, usedAt]) => ({
    brokerageId,
    customerId,
    type,
    quantity,
    includedQuantity: included,
    overageQuantity: quantity - included,
    unitPrice: brl(PRICES[type]),
    totalPrice: brl(total),
    overagePrice: brl(overage),
    usedAt: date(usedAt),
  }));

  return { brokerages, customers, usage };
}
