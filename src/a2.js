// A2 — mostra as 2 funcionalidades no terminal.
//
//   npm run a2                                  -> as duas, mês mais recente
//   npm run a2 -- --mes=2026-10                 -> escolhe o mês da funcionalidade 1
//   npm run a2 -- --funcionalidade=2            -> só uma delas (1 ou 2)
//   npm run a2 -- --passo-a-passo               -> mostra o resultado depois de CADA etapa do pipeline
import { AppError, barChart, connectMongo, isMain, money, number, runCli, title, toPlain } from "./config.js";

// ============================================================================================
// Os pipelines
// ============================================================================================
// A2 — Duas funcionalidades com pipelines de agregação bem diferentes.
//
// Um pipeline é uma "linha de montagem": os documentos entram na primeira etapa, cada etapa
// transforma o que recebeu e passa adiante. Aqui cada etapa vem com um título e uma explicação,
// usados pelo modo passo a passo (npm run a2 -- --passo-a-passo).
//
// Funcionalidade 1 — Fechamento de consumo do mês   (coleção usage)
//   $match -> $group -> $group -> $lookup -> $unwind -> $project -> $sort (decrescente)
// Funcionalidade 2 — Risco financeiro das corretoras (coleção brokerages, arrays embutidos)
//   $unwind -> $match -> $group -> $project ($filter/$map) -> $set ($switch) -> $sort (decrescente)

// Cada etapa tem: title e explanation (texto do modo passo a passo), stage (a etapa de verdade)
// e, opcionalmente, show (quais campos mostrar no passo a passo, para não imprimir o documento inteiro).

// "2026-10" -> { start: 1º de outubro, end: 1º de novembro } (em UTC)
export function parseMonth(month) {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(month ?? ""));
  if (!match) {
    throw new AppError("INVALID_MONTH", `Mês inválido: "${month}".`, { hint: "Use o formato AAAA-MM, ex.: 2026-10" });
  }
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  return { start: new Date(Date.UTC(year, monthIndex, 1)), end: new Date(Date.UTC(year, monthIndex + 1, 1)) };
}

// Percentual com 1 casa; devolve null se o total for 0 (evita divisão por zero)
const percent = (part, total) => ({
  $cond: [{ $gt: [total, 0] }, { $round: [{ $multiply: [{ $divide: [part, total] }, 100] }, 1] }, null],
});

// ---------------------------------------------------------------------------------------------
// Funcionalidade 1 — Fechamento de consumo do mês
// "Quanto cada corretora consumiu de IA e de mensagens no mês, quanto foi além da franquia
//  (excedente) e quanto foi cobrado da carteira." Ordenado do maior excedente para o menor.
// ---------------------------------------------------------------------------------------------
export function monthlyUsageSteps(month) {
  const { start, end } = parseMonth(month);
  return [
    {
      title: "$match — filtra só o consumo do mês",
      explanation: `Fica só com os eventos com usedAt entre ${month}-01 e o 1º dia do mês seguinte. Filtrar primeiro deixa o resto mais rápido (usa o índice).`,
      stage: { $match: { usedAt: { $gte: start, $lt: end } } },
    },
    {
      title: "$group — soma por corretora E por tipo",
      explanation: "Junta os eventos que têm a mesma corretora e o mesmo type (ai_tokens, message_sent, message_received) e soma quantidade, preço e excedente. Muitos eventos viram uma linha por (corretora, tipo).",
      stage: {
        $group: {
          _id: { brokerageId: "$brokerageId", type: "$type" },
          events: { $sum: 1 },
          quantity: { $sum: "$quantity" },
          overageQuantity: { $sum: "$overageQuantity" },
          totalPrice: { $sum: "$totalPrice" },
          overagePrice: { $sum: "$overagePrice" },
        },
      },
    },
    {
      title: "$group — junta os tipos de cada corretora",
      explanation: "Agrupa de novo, agora só pela corretora. $push monta a lista com o detalhe de cada tipo; $cond separa o que é token de IA do que é mensagem na hora de somar.",
      stage: {
        $group: {
          _id: "$_id.brokerageId",
          byType: {
            $push: {
              type: "$_id.type",
              quantity: "$quantity",
              overageQuantity: "$overageQuantity",
              totalPrice: "$totalPrice",
              overagePrice: "$overagePrice",
            },
          },
          aiTokens: { $sum: { $cond: [{ $eq: ["$_id.type", "ai_tokens"] }, "$quantity", 0] } },
          messages: { $sum: { $cond: [{ $eq: ["$_id.type", "ai_tokens"] }, 0, "$quantity"] } },
          totalPrice: { $sum: "$totalPrice" },
          overageCharged: { $sum: "$overagePrice" },
        },
      },
    },
    {
      title: "$lookup — busca a corretora (nome, plano e carteira)",
      explanation: "Faz a \"junção\" com a coleção brokerages pelo _id. Só traz os campos necessários (sub-pipeline com $project). O resultado vem como uma lista no campo brokerage.",
      stage: {
        $lookup: {
          from: "brokerages",
          localField: "_id",
          foreignField: "_id",
          as: "brokerage",
          pipeline: [{ $project: { tradeName: 1, plan: 1, wallet: 1 } }],
        },
      },
      show: ["_id", "aiTokens", "messages", "overageCharged", "brokerage.tradeName", "brokerage.plan.planName", "brokerage.wallet.balance"],
    },
    {
      title: "$unwind — tira a corretora de dentro da lista",
      explanation: "O $lookup sempre devolve uma lista. Como cada consumo tem exatamente uma corretora, o $unwind transforma a lista de 1 item num objeto simples.",
      stage: { $unwind: "$brokerage" },
      show: ["_id", "aiTokens", "messages", "overageCharged", "brokerage.tradeName", "brokerage.plan.planName", "brokerage.wallet.balance"],
    },
    {
      title: "$project — monta o relatório final",
      explanation: "Escolhe e calcula os campos que vão aparecer: % da franquia de IA e de mensagens usada, saldo da carteira e saldo disponível (saldo + limite de negativado). Esconde o _id.",
      stage: {
        $project: {
          _id: 0,
          brokerage: "$brokerage.tradeName",
          plan: "$brokerage.plan.planName",
          aiTokens: 1,
          aiAllowanceUsedPercent: percent("$aiTokens", "$brokerage.plan.includedAiTokens"),
          messages: 1,
          messageAllowanceUsedPercent: percent("$messages", "$brokerage.plan.includedMessages"),
          totalPrice: 1,
          overageCharged: 1,
          walletBalance: "$brokerage.wallet.balance",
          availableBalance: { $add: ["$brokerage.wallet.balance", "$brokerage.wallet.overdraftLimit"] },
          byType: 1,
        },
      },
    },
    {
      title: "$sort — do maior excedente para o menor (decrescente)",
      explanation: "-1 = decrescente. Quem mais pagou de excedente aparece primeiro; empate é desfeito pelo valor total consumido, também decrescente.",
      stage: { $sort: { overageCharged: -1, totalPrice: -1 } },
    },
  ];
}

// ---------------------------------------------------------------------------------------------
// Funcionalidade 2 — Risco financeiro das corretoras
// "Quais corretoras têm faturas em aberto, quanto devem, se a carteira aguenta e se alguma
//  seguradora está com problema." Ordenado do maior risco para o menor.
// Trabalha em cima dos arrays EMBUTIDOS na corretora (invoices, insurers, wallet).
// ---------------------------------------------------------------------------------------------
export function financialRiskSteps() {
  return [
    {
      title: "$unwind — abre a lista de faturas",
      explanation: "Cada corretora tem um array invoices. O $unwind cria um documento para CADA fatura (a corretora se repete em cada um). 3 corretoras com 13 faturas viram 13 documentos.",
      stage: { $unwind: "$invoices" },
      show: ["tradeName", "invoices.description", "invoices.status", "invoices.amount"],
    },
    {
      title: "$match — fica só com as faturas em aberto",
      explanation: "Mantém só as faturas pendentes (pending) ou vencidas (overdue). As pagas e canceladas saem.",
      stage: { $match: { "invoices.status": { $in: ["pending", "overdue"] } } },
      show: ["tradeName", "invoices.description", "invoices.status", "invoices.amount"],
    },
    {
      title: "$group — volta a juntar por corretora",
      explanation: "Agrupa as faturas em aberto de cada corretora: soma o valor ($sum), conta quantas são e quantas estão vencidas ($cond), lista os tipos sem repetir ($addToSet), pega o vencimento mais próximo ($min). $first guarda dados da corretora que são iguais em todas as linhas.",
      stage: {
        $group: {
          _id: "$_id",
          brokerage: { $first: "$tradeName" },
          wallet: { $first: "$wallet" },
          insurers: { $first: "$insurers" },
          openAmount: { $sum: "$invoices.amount" },
          openInvoices: { $sum: 1 },
          overdueInvoices: { $sum: { $cond: [{ $eq: ["$invoices.status", "overdue"] }, 1, 0] } },
          invoiceTypes: { $addToSet: "$invoices.type" },
          nextDueDate: { $min: "$invoices.dueDate" },
        },
      },
      show: ["brokerage", "openAmount", "openInvoices", "overdueInvoices", "invoiceTypes", "nextDueDate", "wallet", "insurers.insurerName", "insurers.status"],
    },
    {
      title: "$project — calcula saldo disponível e seguradoras com problema",
      explanation: "Calcula o saldo disponível (saldo + limite de negativado). Com $filter pega só as seguradoras que não estão conectadas e com $map fica só com o nome delas. Esconde o _id.",
      stage: {
        $project: {
          _id: 0,
          brokerage: 1,
          openAmount: 1,
          openInvoices: 1,
          overdueInvoices: 1,
          invoiceTypes: 1,
          nextDueDate: 1,
          walletBalance: "$wallet.balance",
          availableBalance: { $add: ["$wallet.balance", "$wallet.overdraftLimit"] },
          insurerProblems: {
            $map: {
              input: { $filter: { input: "$insurers", as: "insurer", cond: { $ne: ["$$insurer.status", "connected"] } } },
              as: "insurer",
              in: { $concat: ["$$insurer.insurerName", " (", "$$insurer.status", ")"] },
            },
          },
        },
      },
    },
    {
      title: "$set — classifica o risco com $switch",
      explanation: "Regra: ALTO se tem fatura vencida ou se o saldo disponível já acabou; MÉDIO se o valor em aberto é maior que o saldo disponível; senão BAIXO. riskScore (3, 2, 1) serve para ordenar.",
      stage: {
        $set: {
          riskLevel: {
            $switch: {
              branches: [
                { case: { $or: [{ $gt: ["$overdueInvoices", 0] }, { $lte: ["$availableBalance", 0] }] }, then: "high" },
                { case: { $gt: ["$openAmount", "$availableBalance"] }, then: "medium" },
              ],
              default: "low",
            },
          },
        },
      },
    },
    {
      title: "$set — transforma o risco em número",
      explanation: "high = 3, medium = 2, low = 1. Ordenar por número é mais confiável que ordenar por texto.",
      stage: {
        $set: {
          riskScore: {
            $switch: {
              branches: [
                { case: { $eq: ["$riskLevel", "high"] }, then: 3 },
                { case: { $eq: ["$riskLevel", "medium"] }, then: 2 },
              ],
              default: 1,
            },
          },
        },
      },
    },
    {
      title: "$sort — do maior risco para o menor (decrescente)",
      explanation: "-1 = decrescente. Primeiro pelo risco; empate é desfeito pelo maior valor em aberto.",
      stage: { $sort: { riskScore: -1, openAmount: -1 } },
    },
  ];
}

export const stagesOf = (steps) => steps.map((step) => step.stage);

export async function monthlyUsageReport(db, month) {
  return db.collection("usage").aggregate(stagesOf(monthlyUsageSteps(month))).toArray();
}

export async function financialRiskReport(db) {
  return db.collection("brokerages").aggregate(stagesOf(financialRiskSteps())).toArray();
}

// Mês do consumo mais recente ("2026-11"), para usar como padrão
export async function latestUsageMonth(db) {
  const latest = await db.collection("usage").find({}, { projection: { usedAt: 1 } }).sort({ usedAt: -1 }).limit(1).next();
  if (!latest) {
    throw new AppError("NO_DATA", "A coleção usage está vazia.", { hint: "Rode npm run setup para inserir os exemplos." });
  }
  return latest.usedAt.toISOString().slice(0, 7);
}

// ============================================================================================
// Tela no terminal (npm run a2)
// ============================================================================================
const RISK_LABEL = { high: "🔴 ALTO", medium: "🟡 MÉDIO", low: "🟢 BAIXO" };
const TYPE_LABEL = { ai_tokens: "IA (tokens)", message_sent: "msg enviada", message_received: "msg recebida" };

function parseArgs(argv) {
  const args = { stepByStep: false, month: undefined, feature: undefined };
  for (const arg of argv) {
    if (arg === "--passo-a-passo") args.stepByStep = true;
    else if (arg.startsWith("--mes=")) args.month = arg.slice("--mes=".length);
    else if (arg.startsWith("--funcionalidade=")) args.feature = arg.slice("--funcionalidade=".length);
    else throw new AppError("INVALID_ARGUMENT", `Opção desconhecida: ${arg}`, { hint: "Use --mes=AAAA-MM, --funcionalidade=1|2 ou --passo-a-passo" });
  }
  if (args.feature !== undefined && !["1", "2"].includes(args.feature)) {
    throw new AppError("INVALID_ARGUMENT", `Funcionalidade inválida: ${args.feature}`, { hint: "Use --funcionalidade=1 ou --funcionalidade=2" });
  }
  if (args.month !== undefined) parseMonth(args.month); // valida cedo, antes de conectar
  return args;
}

// Copia só os campos pedidos (aceita caminhos como "invoices.status", inclusive dentro de listas)
function pickFields(doc, paths) {
  if (!paths) return doc;
  const result = {};
  for (const path of paths) {
    const [head, ...rest] = path.split(".");
    if (!(head in doc)) continue;
    const value = doc[head];
    if (rest.length === 0) result[head] = value;
    else if (Array.isArray(value)) {
      result[head] = value.map((item, i) => ({ ...(result[head]?.[i] ?? {}), ...pickFields(item, [rest.join(".")]) }));
    } else if (value && typeof value === "object" && !value._bsontype) {
      result[head] = { ...(result[head] ?? {}), ...pickFields(value, [rest.join(".")]) };
    }
  }
  return result;
}

const indent = (text) => text.split("\n").map((line) => `    ${line}`).join("\n");

// Roda o pipeline cortado: só a 1ª etapa, depois as 2 primeiras, depois as 3... e mostra o resultado de cada
async function runStepByStep(collection, steps, examples = 3) {
  for (let index = 0; index < steps.length; index++) {
    const { title: stepTitle, explanation, show } = steps[index];
    const result = await collection.aggregate(stagesOf(steps.slice(0, index + 1))).toArray();
    console.log(`\n▶ Etapa ${index + 1}/${steps.length}: ${stepTitle}`);
    console.log(`  ${explanation}`);
    console.log(`  → saem ${result.length} documento(s). ${result.length > examples ? `Os ${examples} primeiros` : "Todos"}${show ? " (só os campos que importam aqui)" : ""}:`);
    for (const doc of result.slice(0, examples)) {
      console.log(indent(JSON.stringify(toPlain(pickFields(doc, show)), null, 2)));
    }
  }
  console.log("\n▶ Resultado final:");
}

async function featureMonthlyUsage(db, month, stepByStep) {
  title(`Funcionalidade 1 — Fechamento de consumo do mês ${month}`);
  const steps = monthlyUsageSteps(month);
  const collection = db.collection("usage");
  if (stepByStep) await runStepByStep(collection, steps);

  const rows = await collection.aggregate(stagesOf(steps)).toArray();
  if (rows.length === 0) {
    console.log(`\nNenhum consumo encontrado em ${month}. Tente outro mês com --mes=AAAA-MM.`);
    return;
  }

  console.log("\nResumo por corretora (ordenado pelo excedente cobrado, decrescente):");
  console.table(
    rows.map((row) => ({
      corretora: row.brokerage,
      plano: row.plan,
      "tokens IA": number(row.aiTokens),
      "% franquia IA": row.aiAllowanceUsedPercent === null ? "-" : `${row.aiAllowanceUsedPercent}%`,
      mensagens: number(row.messages),
      "% franquia msg": row.messageAllowanceUsedPercent === null ? "-" : `${row.messageAllowanceUsedPercent}%`,
      "consumo total": money(row.totalPrice),
      "excedente cobrado": money(row.overageCharged),
      "saldo carteira": money(row.walletBalance),
      "saldo disponível": money(row.availableBalance),
    }))
  );

  console.log("Detalhe por tipo de consumo:");
  console.table(
    rows.flatMap((row) =>
      row.byType.map((item) => ({
        corretora: row.brokerage,
        tipo: TYPE_LABEL[item.type] ?? item.type,
        quantidade: number(item.quantity),
        excedente: number(item.overageQuantity),
        preço: money(item.totalPrice),
        "preço excedente": money(item.overagePrice),
      }))
    )
  );

  console.log("Excedente cobrado da carteira:");
  console.log(barChart(rows, { label: (row) => row.brokerage, value: (row) => row.overageCharged, format: money }));
  console.log("\nConsumo total do mês:");
  console.log(barChart(rows, { label: (row) => row.brokerage, value: (row) => row.totalPrice, format: money }));
}

async function featureFinancialRisk(db, stepByStep) {
  title("Funcionalidade 2 — Risco financeiro das corretoras");
  const steps = financialRiskSteps();
  const collection = db.collection("brokerages");
  if (stepByStep) await runStepByStep(collection, steps);

  const rows = await collection.aggregate(stagesOf(steps)).toArray();
  if (rows.length === 0) {
    console.log("\nNenhuma corretora com fatura em aberto. 🎉");
    return;
  }

  console.log("\nCorretoras com faturas em aberto (ordenado pelo risco, decrescente):");
  console.table(
    rows.map((row) => ({
      corretora: row.brokerage,
      risco: RISK_LABEL[row.riskLevel],
      "em aberto": money(row.openAmount),
      faturas: row.openInvoices,
      vencidas: row.overdueInvoices,
      tipos: row.invoiceTypes.sort().join(", "),
      "próx. vencimento": toPlain(row.nextDueDate),
      "saldo disponível": money(row.availableBalance),
      "seguradoras com problema": row.insurerProblems.join(", ") || "-",
    }))
  );

  console.log("Valor em aberto:");
  console.log(barChart(rows, { label: (row) => `${row.brokerage} ${RISK_LABEL[row.riskLevel]}`, value: (row) => row.openAmount, format: money }));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const client = await connectMongo();
  try {
    const db = client.db();
    if (args.feature !== "2") {
      const month = args.month ?? (await latestUsageMonth(db));
      await featureMonthlyUsage(db, month, args.stepByStep);
    }
    if (args.feature !== "1") await featureFinancialRisk(db, args.stepByStep);
  } finally {
    await client.close();
  }
}

if (isMain(import.meta.url)) runCli(main);
