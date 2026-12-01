// Testa a criação do banco: coleções, índices, validação e coerência dos dados de exemplo.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Decimal128, ObjectId } from "mongodb";
import { collections } from "../src/collections.js";
import { setupDatabase } from "../src/setup.js";
import { explainError } from "../src/errors.js";
import { startTestDatabase, toNumber } from "./helpers.js";

let database;
let db;

before(async () => {
  database = await startTestDatabase();
  db = database.db;
});
after(() => database?.stop());

test("cria as 3 coleções com os documentos de exemplo", async () => {
  const names = (await db.listCollections().toArray()).map((c) => c.name).sort();
  assert.deepEqual(names, ["brokerages", "customers", "usage"]);
  assert.equal(await db.collection("brokerages").countDocuments(), 3);
  assert.equal(await db.collection("customers").countDocuments(), 5);
  assert.equal(await db.collection("usage").countDocuments(), 21);
});

test("tudo da corretora fica embutido nela", async () => {
  const horizonte = await db.collection("brokerages").findOne({ tradeName: "Horizonte Seguros" });
  for (const field of ["plan", "planHistory", "users", "insurers", "labels", "wallet", "invoices"]) {
    assert.ok(field in horizonte, `falta ${field}`);
  }
  assert.equal(horizonte.users.length, 3);
  assert.equal(horizonte.invoices.length, 5);
});

test("rodar de novo não duplica nada, e --reset recria (apagando também as coleções antigas)", async () => {
  await db.createCollection("plans"); // simula uma coleção da versão antiga
  const before = await setupDatabase(db);
  assert.deepEqual(await setupDatabase(db), before);
  assert.deepEqual(await setupDatabase(db, { reset: true }), before);
  const names = (await db.listCollections().toArray()).map((c) => c.name);
  assert.ok(!names.includes("plans"));
});

test("cria os índices", async () => {
  for (const { name, indexes } of collections) {
    const existing = (await db.collection(name).indexes()).map((i) => i.name);
    for (const index of indexes) assert.ok(existing.includes(index.name), `${name}.${index.name}`);
  }
});

test("o validador recusa documentos fora da regra e o erro diz qual campo", async () => {
  const brokerage = await db.collection("brokerages").findOne();
  const error = await db
    .collection("brokerages")
    .insertOne({ ...brokerage, _id: new ObjectId(), taxId: "123", users: [] })
    .catch((e) => e);
  assert.equal(error.code, 121);
  const message = explainError(error);
  assert.match(message, /taxId/);
  assert.match(message, /users/);
});

test("fatura de plano sem planName é recusada", async () => {
  const error = await db
    .collection("brokerages")
    .updateOne(
      { tradeName: "Ipe Seguros" },
      {
        $push: {
          invoices: {
            invoiceId: new ObjectId(), type: "plan", description: "x", amount: Decimal128.fromString("1.00"),
            paymentMethod: "pix", status: "pending", dueDate: new Date(), paidAt: null, createdAt: new Date(),
          },
        },
      }
    )
    .catch((e) => e);
  assert.equal(error.code, 121);
});

test("consumo com unidade errada é recusado", async () => {
  const brokerage = await db.collection("brokerages").findOne();
  const error = await db
    .collection("usage")
    .insertOne({
      brokerageId: brokerage._id, customerId: brokerage._id, type: "ai_tokens", quantity: 10,
      unit: "per_message", unitPrice: Decimal128.fromString("25.00"), totalPrice: Decimal128.fromString("0.00"),
      includedQuantity: 10, overageQuantity: 0, overagePrice: Decimal128.fromString("0.00"),
      model: "x", usedAt: new Date(),
    })
    .catch((e) => e);
  assert.equal(error.code, 121);
});

test("e-mail de usuário é único entre corretoras (e o erro é explicado)", async () => {
  const [horizonte, cerrado] = await db.collection("brokerages").find().sort({ tradeName: 1 }).toArray();
  const copiedUser = { ...horizonte.users[0], userId: new ObjectId() };
  const error = await db
    .collection("brokerages")
    .updateOne({ _id: cerrado._id }, { $push: { users: copiedUser } })
    .catch((e) => e);
  assert.equal(error.code, 11000);
  assert.match(explainError(error), /Já existe/);
});

test("saldo da carteira = recargas pagas - excedentes cobrados", async () => {
  for (const brokerage of await db.collection("brokerages").find().toArray()) {
    const topUps = brokerage.invoices
      .filter((invoice) => invoice.type === "wallet_top_up" && invoice.status === "paid")
      .reduce((sum, invoice) => sum + toNumber(invoice.amount), 0);
    const [overage] = await db
      .collection("usage")
      .aggregate([{ $match: { brokerageId: brokerage._id } }, { $group: { _id: null, total: { $sum: "$overagePrice" } } }])
      .toArray();
    assert.equal(toNumber(brokerage.wallet.balance).toFixed(2), (topUps - toNumber(overage.total)).toFixed(2), brokerage.tradeName);
  }
});
