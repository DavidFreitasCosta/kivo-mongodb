// Testa o login. A primeira parte roda SEM Redis (degradação suave).
// A segunda parte usa o Redis de verdade e só roda quando REDIS_URL está no .env.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createAuthService, MAX_FAILED_ATTEMPTS } from "../src/auth.js";
import { createStatsService, dayKey } from "../src/stats.js";
import { connectRedis, deleteByPrefix } from "../src/redis.js";
import { DEMO_PASSWORD } from "../src/seed-data.js";
import { startTestDatabase } from "./helpers.js";

const ANA = "ana@horizonte.example";
let database;
let db;

before(async () => {
  database = await startTestDatabase();
  db = database.db;
});
after(() => database?.stop());

describe("login sem Redis (direto pelo MongoDB)", () => {
  const auth = () => createAuthService({ db, redis: null });

  test("senha certa entra, com sessão na memória", async () => {
    const service = auth();
    const result = await service.login("  ANA@Horizonte.example ", DEMO_PASSWORD);
    assert.equal(result.source, "database");
    assert.equal(result.sessionStore, "memory");
    assert.equal(result.user.brokerageName, "Horizonte Seguros");
    assert.equal((await service.getSession(result.token)).email, ANA);
    await service.logout(result.token);
    assert.equal(await service.getSession(result.token), null);
  });

  test("senha errada, e-mail inexistente e entradas inválidas são recusados", async () => {
    const service = auth();
    await assert.rejects(service.login(ANA, "errada"), { code: "INVALID_CREDENTIALS" });
    await assert.rejects(service.login("ninguem@kivo.example", "x"), { code: "INVALID_CREDENTIALS" });
    await assert.rejects(service.login("sem-arroba", "x"), { code: "INVALID_EMAIL" });
    await assert.rejects(service.login(ANA, ""), { code: "INVALID_INPUT" });
    assert.equal(await service.getSession("token-falso"), null);
  });

  test("troca de senha vale no próximo login", async () => {
    const service = auth();
    await service.changePassword(ANA, "OutraSenha#1");
    await assert.rejects(service.login(ANA, DEMO_PASSWORD), { code: "INVALID_CREDENTIALS" });
    assert.ok((await service.login(ANA, "OutraSenha#1")).token);
    await service.changePassword(ANA, DEMO_PASSWORD);
    await assert.rejects(service.changePassword(ANA, "curta"), { code: "WEAK_PASSWORD" });
    await assert.rejects(service.changePassword("ninguem@kivo.example", "SenhaBoa#1"), { code: "USER_NOT_FOUND" });
  });
});

describe("login e estatísticas com Redis", { skip: !process.env.REDIS_URL && "REDIS_URL não configurada" }, () => {
  const prefix = `kivo:test:${randomBytes(4).toString("hex")}:`;
  let redis;
  let auth;
  let stats;

  before(async () => {
    redis = await connectRedis();
    stats = createStatsService({ redis, prefix });
    auth = createAuthService({ db, redis, stats, prefix });
    await auth.rebuildEmailFilter();
  });
  after(async () => {
    if (!redis) return;
    await deleteByPrefix(redis, prefix);
    await redis.close();
  });

  test("1º login vem do MongoDB, o 2º vem do cache", async () => {
    assert.equal((await auth.login(ANA, DEMO_PASSWORD)).source, "database");
    const second = await auth.login(ANA, DEMO_PASSWORD);
    assert.equal(second.source, "cache");
    assert.equal(second.sessionStore, "redis");
    assert.equal((await auth.getSession(second.token)).name, "Ana Ribeiro");
  });

  test("Bloom Filter barra e-mail que não existe", async () => {
    const error = await auth.login("ninguem@kivo.example", "x").catch((e) => e);
    assert.equal(error.details.reason, "bloom_filter_says_unknown");
  });

  test(`${MAX_FAILED_ATTEMPTS} senhas erradas bloqueiam a conta`, async () => {
    const bruno = "bruno@horizonte.example";
    for (let i = 1; i < MAX_FAILED_ATTEMPTS; i++) {
      await assert.rejects(auth.login(bruno, "errada"), { code: "INVALID_CREDENTIALS" });
    }
    await assert.rejects(auth.login(bruno, "errada"), { code: "ACCOUNT_LOCKED" });
    await assert.rejects(auth.login(bruno, DEMO_PASSWORD), { code: "ACCOUNT_LOCKED" });
    await auth.unlock(bruno);
    assert.ok((await auth.login(bruno, DEMO_PASSWORD)).token);
  });

  test("troca de senha apaga o cache do usuário", async () => {
    await auth.login(ANA, DEMO_PASSWORD);
    assert.equal(await redis.exists(auth.keys.userCache(ANA)), 1);
    await auth.changePassword(ANA, DEMO_PASSWORD);
    assert.equal(await redis.exists(auth.keys.userCache(ANA)), 0);
  });

  test("HyperLogLog conta usuários únicos e Count-min sketch conta eventos", async () => {
    assert.ok((await stats.activeUsers(dayKey())) >= 2); // Ana e Bruno
    const counts = Object.fromEntries((await stats.eventCounts(dayKey(), ["login", "login_failed"])).map((r) => [r.event, r.count]));
    assert.ok(counts.login >= 3);
    assert.ok(counts.login_failed >= MAX_FAILED_ATTEMPTS);
  });

  test("Bloom Filter de clientes", async () => {
    assert.equal(await stats.rebuildCustomerFilter(db), 5);
    assert.equal(await stats.isKnownCustomer("+5534988881111"), true);
  });
});
