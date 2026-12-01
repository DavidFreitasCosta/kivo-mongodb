// A2 — mostra as 2 funcionalidades no terminal.
//
//   npm run a2                                  -> as duas, mês mais recente
//   npm run a2 -- --mes=2026-10                 -> escolhe o mês da funcionalidade 1
//   npm run a2 -- --funcionalidade=2            -> só uma delas (1 ou 2)
//   npm run a2 -- --passo-a-passo               -> mostra o resultado depois de CADA etapa do pipeline
import { connectMongo, isMain } from "./config.js";
import { AppError, runCli } from "./errors.js";
import { barChart, money, number, title, toPlain } from "./format.js";
import { financialRiskSteps, latestUsageMonth, monthlyUsageSteps, parseMonth, stagesOf } from "./pipelines.js";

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
