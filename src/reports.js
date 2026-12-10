// A2 — Dois relatórios feitos com aggregation pipeline.
// Pipeline é uma linha de montagem: cada etapa recebe os documentos da etapa anterior.
//   npm run reports                    -> outubro de 2026
//   npm run reports -- --mes=2026-11   -> outro mês
import { connectMongo, run } from "./config.js";

// Mostra dinheiro no formato R$ 0,00
const money = (value) => Number(value).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

// Conta de porcentagem dentro do pipeline
const percent = (part, total) => ({ $round: [{ $multiply: [{ $divide: [part, total] }, 100] }, 1] });

// ---------- Relatório 1: quanto cada corretora consumiu no mês ----------
function monthlyUsage(db, start, end) {
  return db.collection("usage").aggregate([
    // 1. Fica só com o consumo do mês
    { $match: { usedAt: { $gte: start, $lt: end } } },

    // 2. Soma por corretora e por tipo (IA ou mensagem)
    { $group: {
      _id: { brokerageId: "$brokerageId", type: "$type" },
      quantity: { $sum: "$quantity" },
      totalPrice: { $sum: "$totalPrice" },
      overagePrice: { $sum: "$overagePrice" },
    } },

    // 3. Junta os tipos: agora é uma linha por corretora
    { $group: {
      _id: "$_id.brokerageId",
      aiTokens: { $sum: { $cond: [{ $eq: ["$_id.type", "ai_tokens"] }, "$quantity", 0] } },
      messages: { $sum: { $cond: [{ $eq: ["$_id.type", "ai_tokens"] }, 0, "$quantity"] } },
      totalPrice: { $sum: "$totalPrice" },
      overagePrice: { $sum: "$overagePrice" },
    } },

    // 4. Busca os dados da corretora em outra coleção
    { $lookup: { from: "brokerages", localField: "_id", foreignField: "_id", as: "brokerage" } },

    // 5. O $lookup devolve uma lista; o $unwind tira a corretora de dentro dela
    { $unwind: "$brokerage" },

    // 6. Escolhe os campos do relatório
    { $project: {
      name: "$brokerage.tradeName",
      plan: "$brokerage.plan.planName",
      aiTokens: 1,
      aiPercent: percent("$aiTokens", "$brokerage.plan.includedAiTokens"),
      messages: 1,
      messagesPercent: percent("$messages", "$brokerage.plan.includedMessages"),
      totalPrice: 1,
      overagePrice: 1,
      available: { $add: ["$brokerage.wallet.balance", "$brokerage.wallet.overdraftLimit"] },
    } },

    // 7. Ordena: maior excedente primeiro
    { $sort: { overagePrice: -1, totalPrice: -1 } },
  ]).toArray();
}

// ---------- Relatório 2: risco financeiro das corretoras ----------
function financialRisk(db) {
  return db.collection("brokerages").aggregate([
    // 1. Abre a lista de faturas: um documento para cada fatura
    { $unwind: "$invoices" },

    // 2. Fica só com as faturas em aberto
    { $match: { "invoices.status": { $in: ["pending", "overdue"] } } },

    // 3. Volta a juntar por corretora, somando e contando
    { $group: {
      _id: "$_id",
      name: { $first: "$tradeName" },
      wallet: { $first: "$wallet" },
      insurers: { $first: "$insurers" },
      openAmount: { $sum: "$invoices.amount" },
      openInvoices: { $sum: 1 },
      overdueInvoices: { $sum: { $cond: [{ $eq: ["$invoices.status", "overdue"] }, 1, 0] } },
      nextDueDate: { $min: "$invoices.dueDate" },
    } },

    // 4. Calcula o saldo disponível e separa as seguradoras com problema
    { $project: {
      name: 1, openAmount: 1, openInvoices: 1, overdueInvoices: 1, nextDueDate: 1,
      available: { $add: ["$wallet.balance", "$wallet.overdraftLimit"] },
      badInsurers: { $filter: { input: "$insurers", cond: { $ne: ["$$this.status", "connected"] } } },
    } },

    // 5. Dá a nota de risco: 3 = alto, 2 = médio, 1 = baixo
    { $set: { risk: { $switch: {
      branches: [
        { case: { $or: [{ $gt: ["$overdueInvoices", 0] }, { $lte: ["$available", 0] }] }, then: 3 },
        { case: { $gt: ["$openAmount", "$available"] }, then: 2 },
      ],
      default: 1,
    } } } },

    // 6. Ordena: maior risco primeiro
    { $sort: { risk: -1, openAmount: -1 } },
  ]).toArray();
}

async function main() {
  // Mês escolhido: do dia 1 até o dia 1 do mês seguinte
  const option = process.argv.find((arg) => arg.startsWith("--mes="));
  const month = option ? option.replace("--mes=", "") : "2026-10";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error(`Mês inválido: ${month}. Use o formato 2026-10.`);
  const start = new Date(`${month}-01`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);

  const db = await connectMongo();

  console.log(`\nRelatório 1 — Consumo de ${month}`);
  console.table((await monthlyUsage(db, start, end)).map((row) => ({
    corretora: row.name,
    plano: row.plan,
    "tokens IA": row.aiTokens,
    "% franquia IA": row.aiPercent,
    mensagens: row.messages,
    "% franquia msg": row.messagesPercent,
    total: money(row.totalPrice),
    excedente: money(row.overagePrice),
    "saldo disponível": money(row.available),
  })));

  const riskNames = { 1: "BAIXO", 2: "MÉDIO", 3: "ALTO" };
  console.log("\nRelatório 2 — Risco financeiro");
  console.table((await financialRisk(db)).map((row) => ({
    corretora: row.name,
    risco: riskNames[row.risk],
    "em aberto": money(row.openAmount),
    faturas: row.openInvoices,
    vencidas: row.overdueInvoices,
    "próximo vencimento": row.nextDueDate.toISOString().slice(0, 10),
    "saldo disponível": money(row.available),
    "seguradoras com problema": row.badInsurers.map((item) => item.insurerName).join(", ") || "-",
  })));
}

run(import.meta.url, main);
