// A3 — demonstração do Redis: cache de login + estatísticas probabilísticas.
//
//   npm run a3               -> demonstração completa (precisa de REDIS_URL e MONGODB_URI no .env)
//   npm run a3 -- --sem-redis -> mostra o login funcionando SEM Redis (degradação suave)
import { connectMongo, isMain, requireRedisUrl } from "./config.js";
import { AppError, explainError, runCli } from "./errors.js";
import { number, title } from "./format.js";
import { createAuthService } from "./auth.js";
import { checkProbabilisticSupport, connectRedis, deleteByPrefix } from "./redis.js";
import { createStatsService, dayKey } from "./stats.js";
import { DEMO_PASSWORD } from "./seed-data.js";

const DEMO_PREFIX = "kivo:demo:"; // chaves da simulação, apagadas no começo e no fim

// Gerador de números "aleatórios" previsível (mesma sequência toda vez): a demonstração sempre dá igual
function randomGenerator(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Executa um passo da demonstração e mostra o resultado ou o erro tratado
async function step(label, action) {
  process.stdout.write(`\n• ${label}\n`);
  try {
    const result = await action();
    if (result !== undefined) console.log(`  ✅ ${result}`);
    return result;
  } catch (error) {
    const reason = error.details?.reason ? ` [motivo interno: ${error.details.reason}]` : "";
    const left = error.details?.attemptsLeft != null ? ` (restam ${error.details.attemptsLeft} tentativas)` : "";
    console.log(`  ❌ ${error.code ?? "ERRO"}: ${explainError(error)}${left}${reason}`);
    return undefined;
  }
}

async function chunked(items, size, action) {
  for (let i = 0; i < items.length; i += size) await action(items.slice(i, i + size));
}

async function memoryUsage(redis, key) {
  try {
    return Number(await redis.sendCommand(["MEMORY", "USAGE", key]));
  } catch {
    return null; // alguns planos não liberam esse comando
  }
}

const kb = (bytes) => (bytes === null ? "n/d" : `${number(Math.round(bytes / 1024))} KB`);
const errorPercent = (estimate, real) => `${(((estimate - real) / real) * 100).toFixed(2)}%`;

// ------------------------------------------------------------------------------------------
async function demoLogin({ db, redis, auth, stats }) {
  title("Parte 1 — Login com cache no Redis");

  await step("Montando o Bloom Filter com o e-mail de todos os usuários (lidos do MongoDB)", async () => {
    const total = await auth.rebuildEmailFilter();
    return `${total} e-mails no filtro ${auth.keys.emailFilter}`;
  });
  await step("Montando o Bloom Filter com o WhatsApp de todos os clientes", async () => {
    const total = await stats.rebuildCustomerFilter(db);
    return `${total} números no filtro ${stats.keys.customersFilter()}`;
  });

  const ana = "ana@horizonte.example";
  const bruno = "bruno@horizonte.example";
  await redis.del([auth.keys.userCache(ana), auth.keys.userCache(bruno)]); // começa com o cache vazio
  await auth.unlock(ana);
  await auth.unlock(bruno);

  const first = await step(`Login da ${ana} (1ª vez: cache vazio)`, async () => {
    const result = await auth.login(ana, DEMO_PASSWORD);
    return `dados vieram do ${result.source === "cache" ? "CACHE (Redis)" : "BANCO (MongoDB)"} em ${result.elapsedMs} ms — bem-vinda, ${result.user.name} (${result.user.brokerageName})`;
  });
  await step(`Login da ${ana} de novo (agora está no cache)`, async () => {
    const result = await auth.login(ana, DEMO_PASSWORD);
    const ttl = await redis.ttl(auth.keys.userCache(ana));
    return `dados vieram do ${result.source === "cache" ? "CACHE (Redis)" : "BANCO (MongoDB)"} em ${result.elapsedMs} ms — o cache expira em ${ttl} s`;
  });

  if (first) {
    const { token } = await auth.login(ana, DEMO_PASSWORD);
    await step("Conferindo a sessão pelo token (como o sistema faz em cada tela)", async () => {
      const session = await auth.getSession(token);
      const ttl = await redis.ttl(auth.keys.session(token));
      return `sessão de ${session.name}, papel ${session.role}, expira em ${Math.round(ttl / 3600)} h`;
    });
    await step("Logout: apaga a sessão", async () => {
      await auth.logout(token);
      return `sessão depois do logout: ${JSON.stringify(await auth.getSession(token))}`;
    });
  }

  for (let attempt = 1; attempt <= 5; attempt++) {
    await step(`Login do ${bruno} com senha ERRADA (tentativa ${attempt})`, () => auth.login(bruno, "senha-errada"));
  }
  await step(`Login do ${bruno} com a senha CERTA, mas a conta já está bloqueada`, () => auth.login(bruno, DEMO_PASSWORD));
  await auth.unlock(bruno);

  await step("Login com um e-mail que não existe (o Bloom Filter barra antes do MongoDB)", () =>
    auth.login("ninguem@kivo.example", "qualquer")
  );
  await step("Login com e-mail em formato inválido", () => auth.login("ana-sem-arroba", DEMO_PASSWORD));
  await step("Login sem senha", () => auth.login(ana, ""));

  await step("Troca de senha da Ana: grava no MongoDB e apaga o cache", async () => {
    await auth.changePassword(ana, "NovaSenha#2026");
    const cached = await redis.exists(auth.keys.userCache(ana));
    return `cache da Ana depois da troca: ${cached ? "ainda existe" : "apagado"}`;
  });
  await step("Login com a senha antiga (deve falhar)", () => auth.login(ana, DEMO_PASSWORD));
  await step("Login com a senha nova (busca de novo no MongoDB)", async () => {
    const result = await auth.login(ana, "NovaSenha#2026");
    return `ok, dados vieram do ${result.source === "cache" ? "CACHE" : "BANCO"}`;
  });
  await auth.changePassword(ana, DEMO_PASSWORD); // volta a senha da demonstração
  await auth.unlock(ana);

  await step("Bloom Filter de clientes: +5534988881111 já é cliente?", async () =>
    (await stats.isKnownCustomer("+5534988881111")) ? "provavelmente SIM" : "com certeza NÃO"
  );
  await step("Bloom Filter de clientes: +5511900000000 já é cliente?", async () =>
    (await stats.isKnownCustomer("+5511900000000")) ? "provavelmente SIM (falso positivo)" : "com certeza NÃO"
  );

  const today = dayKey();
  console.log(`\nEstatísticas reais de hoje (${today}), gravadas pelos logins acima:`);
  console.log(`  usuários únicos que entraram (HyperLogLog): ${await stats.activeUsers(today)}`);
  console.table(
    (await stats.eventCounts(today, ["login", "login_failed", "login_unknown_email"])).map((row) => ({
      evento: row.event,
      "vezes (Count-min sketch)": row.count,
    }))
  );
}

// ------------------------------------------------------------------------------------------
async function demoProbabilistic({ redis }) {
  title("Parte 2 — Estatísticas probabilísticas em volume (simulação)");
  console.log("Gerando dados falsos em volume para comparar a ESTIMATIVA do Redis com o valor REAL.");
  await deleteByPrefix(redis, DEMO_PREFIX);
  const demo = createStatsService({ redis, prefix: DEMO_PREFIX });
  const random = randomGenerator(2026);

  // ---------- HyperLogLog: usuários únicos por dia e na semana ----------
  console.log("\n[HyperLogLog] 7 dias, 30.000 logins por dia, sorteados entre 50.000 usuários:");
  const days = Array.from({ length: 7 }, (_, i) => `2026-11-${String(23 + i).padStart(2, "0")}`);
  const weekReal = new Set();
  const hllRows = [];
  for (const day of days) {
    const logins = Array.from({ length: 30_000 }, () => `user-${Math.floor(random() * 50_000)}`);
    const dayReal = new Set(logins);
    logins.forEach((id) => weekReal.add(id));
    await chunked([...dayReal], 5_000, (batch) => redis.pfAdd(demo.keys.activeUsers(day), batch));
    const estimate = await redis.pfCount(demo.keys.activeUsers(day));
    hllRows.push({ dia: day, "real (Set)": number(dayReal.size), "estimado (HLL)": number(estimate), erro: errorPercent(estimate, dayReal.size) });
  }
  const weekEstimate = await demo.activeUsersInPeriod(days);
  hllRows.push({ dia: "SEMANA (PFMERGE)", "real (Set)": number(weekReal.size), "estimado (HLL)": number(weekEstimate), erro: errorPercent(weekEstimate, weekReal.size) });
  console.table(hllRows);

  const setKey = `${DEMO_PREFIX}set:week-users`;
  await chunked([...weekReal], 5_000, (batch) => redis.sAdd(setKey, batch));
  const hllBytes = await memoryUsage(redis, demo.keys.activeUsers(days[0]));
  const setBytes = await memoryUsage(redis, setKey);
  console.log(`  memória: HyperLogLog de 1 dia = ${kb(hllBytes)}  x  Set com todos os usuários da semana = ${kb(setBytes)}`);
  await redis.del(setKey);

  // ---------- Count-min sketch: mensagens por cliente + ranking de ações ----------
  console.log("\n[Count-min sketch] 200.000 mensagens de 20.000 clientes (poucos clientes mandam muito):");
  const realCounts = new Map();
  for (let i = 0; i < 200_000; i++) {
    const customer = `customer-${Math.floor(20_000 * random() ** 3)}`; // ** 3 concentra nos primeiros
    realCounts.set(customer, (realCounts.get(customer) ?? 0) + 1);
  }
  const sketchKey = demo.keys.events("messages-per-customer");
  await redis.cms.initByProb(sketchKey, 0.001, 0.01);
  await chunked([...realCounts], 1_000, (batch) =>
    redis.cms.incrBy(sketchKey, batch.map(([item, count]) => ({ item, incrementBy: count })))
  );
  const heavy = [...realCounts].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const light = [...realCounts].filter(([, count]) => count <= 2).slice(0, 5);
  const sample = [...heavy, ...light];
  const estimates = await redis.cms.query(sketchKey, sample.map(([item]) => item));
  console.table(
    sample.map(([item, real], i) => ({
      cliente: item,
      "real": real,
      "estimado (CMS)": Number(estimates[i]),
      diferença: Number(estimates[i]) - real,
    }))
  );
  console.log("  (o CMS nunca conta a MENOS; quando erra, conta a mais — nos clientes pequenos o erro aparece mais)");
  console.log(`  memória: sketch = ${kb(await memoryUsage(redis, sketchKey))} para ${number(realCounts.size)} clientes diferentes`);

  console.log("\n[Count-min sketch] ranking das ações mais usadas no dia (decrescente):");
  const actions = { bank_slip_copy: 0.35, policy_lookup: 0.25, claim_status: 0.15, roadside_assistance: 0.1, human_handoff: 0.1, login: 0.05 };
  const actionReal = Object.fromEntries(Object.keys(actions).map((action) => [action, 0]));
  for (let i = 0; i < 50_000; i++) {
    let roll = random();
    const action = Object.keys(actions).find((name) => (roll -= actions[name]) < 0) ?? "login";
    actionReal[action]++;
  }
  for (const [event, count] of Object.entries(actionReal)) await demo.recordEvent(event, count, new Date("2026-11-30T12:00:00Z"));
  const ranking = await demo.eventCounts("2026-11-30", Object.keys(actions));
  console.table(ranking.map((row) => ({ ação: row.event, "real": actionReal[row.event], "estimado (CMS)": row.count })));

  // ---------- Bloom Filter: taxa de falso positivo ----------
  console.log("\n[Bloom Filter] 10.000 e-mails no filtro (erro configurado: 1%), testando 10.000 que NÃO estão:");
  const bloomKey = `${DEMO_PREFIX}bf:emails`;
  await redis.bf.reserve(bloomKey, 0.01, 10_000);
  const inside = Array.from({ length: 10_000 }, (_, i) => `user${i}@corretora.example`);
  const outside = Array.from({ length: 10_000 }, (_, i) => `outsider${i}@other.example`);
  await chunked(inside, 1_000, (batch) => redis.bf.mAdd(bloomKey, batch));
  let falseNegatives = 0;
  await chunked(inside, 1_000, async (batch) => {
    falseNegatives += (await redis.bf.mExists(bloomKey, batch)).filter((found) => !found).length;
  });
  let falsePositives = 0;
  await chunked(outside, 1_000, async (batch) => {
    falsePositives += (await redis.bf.mExists(bloomKey, batch)).filter(Boolean).length;
  });
  console.table([
    { teste: "e-mails que ESTÃO no filtro", total: 10_000, "respondeu 'não está'": falseNegatives, "taxa": "0% (nunca erra o 'não')" },
    { teste: "e-mails que NÃO estão", total: 10_000, "respondeu 'está' (falso positivo)": falsePositives, "taxa": `${((falsePositives / 10_000) * 100).toFixed(2)}%` },
  ]);
  console.log(`  memória: Bloom Filter = ${kb(await memoryUsage(redis, bloomKey))} para 10.000 e-mails`);

  await deleteByPrefix(redis, DEMO_PREFIX);
  console.log("\n(chaves da simulação apagadas)");
}

// ------------------------------------------------------------------------------------------
async function demoWithoutRedis({ db }) {
  title("Login SEM Redis (degradação suave)");
  console.log("Simulando o Redis fora do ar: o login tem que continuar funcionando, direto pelo MongoDB.");
  const auth = createAuthService({ db, redis: null, stats: null, warn: console.warn });
  const result = await step("Login da ana@horizonte.example", async () => {
    const login = await auth.login("ana@horizonte.example", DEMO_PASSWORD);
    return `ok — dados do ${login.source === "cache" ? "CACHE" : "BANCO (MongoDB)"} em ${login.elapsedMs} ms, sessão guardada na ${login.sessionStore === "memory" ? "MEMÓRIA do programa" : "Redis"}`;
  });
  if (result) await step("Senha errada continua sendo recusada", () => auth.login("ana@horizonte.example", "errada"));
}

async function main() {
  const withoutRedis = process.argv.includes("--sem-redis");
  const unknown = process.argv.slice(2).filter((arg) => arg !== "--sem-redis");
  if (unknown.length > 0) throw new AppError("INVALID_ARGUMENT", `Opção desconhecida: ${unknown.join(" ")}`, { hint: "Use npm run a3 ou npm run a3 -- --sem-redis" });

  const redisUrl = withoutRedis ? null : requireRedisUrl(); // confere o .env antes de conectar em qualquer coisa
  const mongo = await connectMongo();
  let redis = null;
  try {
    const db = mongo.db();
    if (withoutRedis) {
      await demoWithoutRedis({ db });
      return;
    }
    redis = await connectRedis(redisUrl);
    await checkProbabilisticSupport(redis);
    const stats = createStatsService({ redis, warn: console.warn });
    const auth = createAuthService({ db, redis, stats, warn: console.warn });
    await demoLogin({ db, redis, auth, stats });
    await demoProbabilistic({ redis });
  } finally {
    await redis?.close().catch(() => {});
    await mongo.close();
  }
}

if (isMain(import.meta.url)) runCli(main);
