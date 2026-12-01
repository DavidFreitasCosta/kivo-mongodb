// Testa as 2 funcionalidades da A2 (pipelines de agregação).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import {
  financialRiskReport, financialRiskSteps, latestUsageMonth, monthlyUsageReport, monthlyUsageSteps, parseMonth,
} from "../src/pipelines.js";
import { startTestDatabase, toNumber } from "./helpers.js";

let database;
let db;

before(async () => {
  database = await startTestDatabase();
  db = database.db;
});
after(() => database?.stop());

const operators = (steps) => steps.map((step) => Object.keys(step.stage)[0]);

test("funcionalidade 1: fechamento de outubro, ordenado pelo excedente (decrescente)", async () => {
  const rows = await monthlyUsageReport(db, "2026-10");
  assert.deepEqual(rows.map((row) => row.brokerage), ["Cerrado Seguros", "Horizonte Seguros", "Ipe Seguros"]);
  assert.deepEqual(rows.map((row) => toNumber(row.overageCharged).toFixed(2)), ["13.87", "2.58", "0.00"]);
  assert.deepEqual(rows.map((row) => toNumber(row.totalPrice).toFixed(2)), ["13.87", "4.26", "25.46"]);

  const cerrado = rows[0];
  assert.equal(cerrado.aiTokens, 550_000);
  assert.equal(cerrado.aiAllowanceUsedPercent, 110); // 550 mil de 500 mil
  assert.equal(toNumber(cerrado.availableBalance).toFixed(2), "26.13"); // -3,87 + 30,00
  assert.equal(cerrado.byType.length, 3);
  assert.ok(!("_id" in cerrado), "$project esconde o _id");
});

test("funcionalidade 1: mês sem consumo devolve lista vazia; mês inválido é recusado", async () => {
  assert.deepEqual(await monthlyUsageReport(db, "2025-01"), []);
  assert.throws(() => parseMonth("2026-13"), { code: "INVALID_MONTH" });
  assert.throws(() => parseMonth("outubro"), { code: "INVALID_MONTH" });
  assert.equal(await latestUsageMonth(db), "2026-11");
});

test("funcionalidade 2: risco financeiro, ordenado do maior risco para o menor", async () => {
  const rows = await financialRiskReport(db);
  assert.deepEqual(
    rows.map((row) => [row.brokerage, row.riskLevel, toNumber(row.openAmount).toFixed(2)]),
    [
      ["Cerrado Seguros", "high", "297.00"],
      ["Horizonte Seguros", "medium", "497.00"],
      ["Ipe Seguros", "low", "100.00"],
    ]
  );
  assert.deepEqual(rows[0].insurerProblems, ["Tokio Marine (error)"]);
  assert.equal(rows[0].overdueInvoices, 1);
  assert.deepEqual(rows[2].insurerProblems, ["SulAmerica (disconnected)"]);
});

test("os dois pipelines são bem diferentes e têm $group, $project e $sort decrescente", () => {
  const usageOps = operators(monthlyUsageSteps("2026-10"));
  const riskOps = operators(financialRiskSteps());
  assert.deepEqual(usageOps, ["$match", "$group", "$group", "$lookup", "$unwind", "$project", "$sort"]);
  assert.deepEqual(riskOps, ["$unwind", "$match", "$group", "$project", "$set", "$set", "$sort"]);
  for (const steps of [monthlyUsageSteps("2026-10"), financialRiskSteps()]) {
    const sort = steps.at(-1).stage.$sort;
    assert.ok(Object.values(sort).every((direction) => direction === -1), "ordenação decrescente");
    assert.ok(steps.every((step) => step.title && step.explanation), "toda etapa tem explicação");
  }
});
