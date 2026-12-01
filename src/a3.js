// A3 — demonstração do Redis: cache de login + estatísticas probabilísticas.
//
//   npm run a3               -> demonstração completa (precisa de REDIS_URL e MONGODB_URI no .env)
//   npm run a3 -- --sem-redis -> mostra o login funcionando SEM Redis (degradação suave)
import { randomBytes } from "node:crypto";
import {
  AppError, checkProbabilisticSupport, connectMongo, connectRedis, deleteByPrefix, explainError, hashPassword,
  isMain, number, requireRedisUrl, runCli, title, verifyPassword,
} from "./config.js";
import { DEMO_PASSWORD } from "./seed-data.js";

// ============================================================================================
// Estatísticas (stats)
// ============================================================================================
// A3 — Estatísticas de uso com estruturas de dados PROBABILÍSTICAS no Redis.
//
// "Probabilística" = responde com uma margem de erro pequena e conhecida, em troca de gastar
// MUITO menos memória do que guardar tudo.
//
//   HyperLogLog (PFADD / PFCOUNT / PFMERGE)
//     Conta quantos itens DIFERENTES apareceram (usuários únicos por dia, clientes únicos).
//     Usa no máximo ~12 KB por contador, não importa se são 100 ou 100 milhões; erro ~0,81%.
//
//   Count-min sketch (CMS.INITBYPROB / CMS.INCRBY / CMS.QUERY)
//     Conta QUANTAS VEZES cada coisa aconteceu (quantos logins, quantas 2ª vias...).
//     Pode errar para MAIS (nunca para menos), dentro do erro configurado.
//
//   Bloom Filter (BF.RESERVE / BF.MADD / BF.EXISTS)
//     Responde "esse item já apareceu?". "Não" é certeza; "sim" pode ser falso positivo (~1%).
//     Aqui: "esse WhatsApp já é cliente de alguma corretora?" (o de e-mails fica no auth.js).

export const DAY_TTL_SECONDS = 40 * 24 * 3600; // estatística diária fica guardada 40 dias
export const CMS_ERROR = 0.001; // erro de até 0,1% do total de eventos do dia
export const CMS_PROBABILITY = 0.01; // com 99% de confiança
export const BF_ERROR_RATE = 0.01; // 1% de falso positivo

export const dayKey = (date = new Date()) => date.toISOString().slice(0, 10);

export function createStatsService({ redis, prefix = "kivo:", warn = () => {} }) {
  const keys = {
    activeUsers: (day) => `${prefix}hll:active-users:${day}`,
    activeCustomers: (brokerageId, day) => `${prefix}hll:active-customers:${brokerageId}:${day}`,
    events: (day) => `${prefix}cms:events:${day}`,
    customersFilter: () => `${prefix}bf:customers:whatsapp`,
  };

  function requireRedis() {
    if (!redis) throw new AppError("REDIS_UNAVAILABLE", "As estatísticas precisam do Redis, que não está conectado.");
  }

  // Gravar estatística nunca pode derrubar o login: se o Redis falhar, só avisa
  async function safeRecord(operation) {
    if (!redis) return false;
    try {
      await operation();
      return true;
    } catch (error) {
      warn(`⚠️  estatística não gravada (${error.message})`);
      return false;
    }
  }

  // Cria o Count-min sketch do dia na primeira vez que for usado
  async function ensureSketch(key) {
    if (await redis.exists(key)) return;
    try {
      await redis.cms.initByProb(key, CMS_ERROR, CMS_PROBABILITY);
      await redis.expire(key, DAY_TTL_SECONDS);
    } catch (error) {
      if (!/exists/i.test(error.message)) throw error; // outro processo criou ao mesmo tempo: ok
    }
  }

  return {
    keys,

    recordEvent(event, count = 1, date = new Date()) {
      return safeRecord(async () => {
        const key = keys.events(dayKey(date));
        await ensureSketch(key);
        await redis.cms.incrBy(key, { item: event, incrementBy: count });
      });
    },

    recordLogin(userId, date = new Date()) {
      return safeRecord(async () => {
        const key = keys.activeUsers(dayKey(date));
        await redis.pfAdd(key, String(userId));
        await redis.expire(key, DAY_TTL_SECONDS);
        const sketch = keys.events(dayKey(date));
        await ensureSketch(sketch);
        await redis.cms.incrBy(sketch, { item: "login", incrementBy: 1 });
      });
    },

    recordCustomerContact(brokerageId, customerId, date = new Date()) {
      return safeRecord(async () => {
        const key = keys.activeCustomers(String(brokerageId), dayKey(date));
        await redis.pfAdd(key, String(customerId));
        await redis.expire(key, DAY_TTL_SECONDS);
      });
    },

    // Usuários únicos num dia
    async activeUsers(day) {
      requireRedis();
      return redis.pfCount(keys.activeUsers(day));
    },

    // Usuários únicos num período: PFMERGE junta os contadores diários num só (sem contar repetido)
    async activeUsersInPeriod(days) {
      requireRedis();
      if (days.length === 0) return 0;
      const destination = `${prefix}hll:active-users:period:${days[0]}_${days.at(-1)}`;
      await redis.pfMerge(destination, days.map(keys.activeUsers));
      await redis.expire(destination, 24 * 3600);
      return redis.pfCount(destination);
    },

    // Quantas vezes cada evento aconteceu no dia, do mais frequente para o menos frequente
    async eventCounts(day, events) {
      requireRedis();
      const key = keys.events(day);
      if (!(await redis.exists(key))) return events.map((event) => ({ event, count: 0 }));
      const counts = await redis.cms.query(key, events);
      return events.map((event, i) => ({ event, count: Number(counts[i]) })).sort((a, b) => b.count - a.count);
    },

    // Bloom Filter com o WhatsApp de todos os clientes (lido do MongoDB)
    async rebuildCustomerFilter(db) {
      requireRedis();
      const numbers = (await db.collection("customers").find({}, { projection: { whatsappNumber: 1 } }).toArray()).map(
        (customer) => customer.whatsappNumber
      );
      const key = keys.customersFilter();
      await redis.del(key);
      await redis.bf.reserve(key, BF_ERROR_RATE, Math.max(1_000, numbers.length * 2));
      if (numbers.length > 0) await redis.bf.mAdd(key, numbers);
      return numbers.length;
    },

    // "Esse número já é cliente?" -> false = certeza que não; true = provavelmente sim
    async isKnownCustomer(whatsappNumber) {
      requireRedis();
      return Boolean(await redis.bf.exists(keys.customersFilter(), whatsappNumber));
    },
  };
}

// ============================================================================================
// Login com cache (auth)
// ============================================================================================
// A3 — Login de usuário com cache no Redis.
//
// Fluxo do login (padrão "cache-aside": olha o cache primeiro, e só vai no banco se não achar):
//   1. confere o formato do e-mail e se a senha foi informada
//   2. a conta está bloqueada por excesso de tentativas?        -> Redis: login:fail:<email>
//   3. Bloom Filter: esse e-mail existe?  ("não" = certeza)      -> Redis: bf:users:emails
//   4. dados do usuário no cache?                               -> Redis: cache:user:<email> (15 min)
//      se não: busca no MongoDB (brokerages.users) e guarda no cache
//   5. confere a senha (scrypt)
//   6. cria a sessão                                            -> Redis: session:<token> (12 h)
//
// Se o Redis cair, o login CONTINUA funcionando direto pelo MongoDB (só fica mais lento),
// e a sessão vai para a memória do programa. É a "degradação suave".

export const USER_CACHE_TTL_SECONDS = 15 * 60;
export const SESSION_TTL_SECONDS = 12 * 3600;
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_SECONDS = 15 * 60;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function normalizeEmail(email) {
  const normalized = String(email ?? "").trim().toLowerCase();
  if (!EMAIL.test(normalized)) {
    throw new AppError("INVALID_EMAIL", `E-mail em formato inválido: "${email}".`);
  }
  return normalized;
}

// Mensagem igual para "e-mail não existe" e "senha errada": não revela quais e-mails existem
function invalidCredentials(reason, extra = {}) {
  return new AppError("INVALID_CREDENTIALS", "E-mail ou senha incorretos.", { reason, ...extra });
}

export function createAuthService({ db, redis, stats, prefix = "kivo:", warn = () => {} }) {
  const keys = {
    emailFilter: `${prefix}bf:users:emails`,
    userCache: (email) => `${prefix}cache:user:${email}`,
    session: (token) => `${prefix}session:${token}`,
    failures: (email) => `${prefix}login:fail:${email}`,
  };
  const memorySessions = new Map(); // só usado se o Redis estiver fora do ar
  let warnedRedisDown = false;

  // Executa um comando no Redis; se o Redis não existir ou falhar, devolve o valor reserva
  async function safeRedis(operation, fallback) {
    if (!redis) return fallback;
    try {
      return await operation(redis);
    } catch (error) {
      if (!warnedRedisDown) {
        warn(`⚠️  Redis indisponível (${error.message}). Seguindo sem cache, direto pelo MongoDB.`);
        warnedRedisDown = true;
      }
      return fallback;
    }
  }

  // Busca o usuário dentro do array users das corretoras. "users.$" traz só o usuário que bateu.
  async function findUserInDatabase(email) {
    const brokerage = await db
      .collection("brokerages")
      .findOne({ "users.email": email }, { projection: { tradeName: 1, status: 1, "users.$": 1 } });
    if (!brokerage) return null;
    const [user] = brokerage.users;
    // Hash do Redis só guarda texto: tudo vira string
    return {
      userId: user.userId.toHexString(),
      name: user.name,
      email: user.email,
      role: user.role,
      passwordHash: user.passwordHash,
      brokerageId: brokerage._id.toHexString(),
      brokerageName: brokerage.tradeName,
      brokerageStatus: brokerage.status,
    };
  }

  async function registerFailure(email) {
    return safeRedis(async (r) => {
      const failures = await r.incr(keys.failures(email));
      if (failures === 1) await r.expire(keys.failures(email), LOCK_SECONDS); // a janela começa no 1º erro
      return failures;
    }, null);
  }

  return {
    keys,

    async login(email, password) {
      const startedAt = performance.now();
      const normalized = normalizeEmail(email);
      if (typeof password !== "string" || password.length === 0) {
        throw new AppError("INVALID_INPUT", "Informe a senha.");
      }

      // 2) bloqueio por excesso de tentativas
      const failures = Number(await safeRedis((r) => r.get(keys.failures(normalized)), 0)) || 0;
      if (failures >= MAX_FAILED_ATTEMPTS) {
        const ttl = await safeRedis((r) => r.ttl(keys.failures(normalized)), LOCK_SECONDS);
        throw new AppError("ACCOUNT_LOCKED", `Conta bloqueada por excesso de tentativas. Tente de novo em ${Math.ceil(ttl / 60)} min.`, {
          retryInSeconds: ttl,
        });
      }

      // 3) Bloom Filter: se diz que NÃO existe, é certeza -> nem vai no MongoDB
      // (se o filtro ainda não foi montado, não dá para confiar nele: considera "talvez")
      const mayExist = await safeRedis(
        async (r) => ((await r.exists(keys.emailFilter)) ? r.bf.exists(keys.emailFilter, normalized) : true),
        true
      );
      if (!mayExist) {
        await stats?.recordEvent("login_unknown_email");
        throw invalidCredentials("bloom_filter_says_unknown");
      }

      // 4) cache -> se não tiver, MongoDB (e guarda no cache)
      let source = "cache";
      let user = await safeRedis(async (r) => {
        const cached = await r.hGetAll(keys.userCache(normalized));
        return Object.keys(cached).length > 0 ? cached : null;
      }, null);
      if (!user) {
        source = "database";
        user = await findUserInDatabase(normalized);
        if (!user) {
          // o Bloom disse "talvez" mas não existe: foi um falso positivo
          await registerFailure(normalized);
          throw invalidCredentials("not_found_bloom_false_positive");
        }
        await safeRedis(
          (r) => r.multi().hSet(keys.userCache(normalized), user).expire(keys.userCache(normalized), USER_CACHE_TTL_SECONDS).exec(),
          null
        );
      }

      if (user.brokerageStatus !== "active") {
        throw new AppError("BROKERAGE_INACTIVE", `A corretora ${user.brokerageName} está ${user.brokerageStatus}. Fale com o suporte.`);
      }

      // 5) senha
      if (!(await verifyPassword(password, user.passwordHash))) {
        const count = await registerFailure(normalized);
        await stats?.recordEvent("login_failed");
        if (count !== null && count >= MAX_FAILED_ATTEMPTS) {
          throw new AppError("ACCOUNT_LOCKED", `Senha errada ${count} vezes: conta bloqueada por ${LOCK_SECONDS / 60} min.`, {
            retryInSeconds: LOCK_SECONDS,
          });
        }
        throw invalidCredentials("wrong_password", {
          attemptsLeft: count === null ? null : MAX_FAILED_ATTEMPTS - count,
        });
      }

      // 6) sucesso: zera as tentativas e cria a sessão
      await safeRedis((r) => r.del(keys.failures(normalized)), null);
      const token = randomBytes(24).toString("hex");
      const session = {
        userId: user.userId,
        name: user.name,
        email: user.email,
        role: user.role,
        brokerageId: user.brokerageId,
        brokerageName: user.brokerageName,
        createdAt: new Date().toISOString(),
      };
      const savedInRedis = await safeRedis(async (r) => {
        await r.set(keys.session(token), JSON.stringify(session), { expiration: { type: "EX", value: SESSION_TTL_SECONDS } });
        return true;
      }, false);
      if (!savedInRedis) memorySessions.set(token, { session, expiresAt: Date.now() + SESSION_TTL_SECONDS * 1000 });
      await stats?.recordLogin(user.userId);

      return {
        token,
        user: session,
        source, // "cache" ou "database": de onde vieram os dados do usuário
        sessionStore: savedInRedis ? "redis" : "memory",
        elapsedMs: Math.round(performance.now() - startedAt),
      };
    },

    async getSession(token) {
      if (typeof token !== "string" || !/^[0-9a-f]{48}$/.test(token)) return null;
      const stored = await safeRedis((r) => r.get(keys.session(token)), null);
      if (stored) return JSON.parse(stored);
      const memory = memorySessions.get(token);
      if (memory && memory.expiresAt > Date.now()) return memory.session;
      memorySessions.delete(token);
      return null;
    },

    async logout(token) {
      memorySessions.delete(token);
      await safeRedis((r) => r.del(keys.session(token)), null);
    },

    // Troca a senha no MongoDB e INVALIDA o cache (senão o login usaria o hash antigo por até 15 min)
    async changePassword(email, newPassword) {
      const normalized = normalizeEmail(email);
      if (typeof newPassword !== "string" || newPassword.length < 8) {
        throw new AppError("WEAK_PASSWORD", "A nova senha precisa ter pelo menos 8 caracteres.");
      }
      const result = await db
        .collection("brokerages")
        .updateOne({ "users.email": normalized }, { $set: { "users.$.passwordHash": hashPassword(newPassword) } });
      if (result.matchedCount === 0) throw new AppError("USER_NOT_FOUND", `Usuário ${normalized} não encontrado.`);
      await safeRedis((r) => r.del(keys.userCache(normalized)), null);
    },

    // Libera uma conta bloqueada (uso administrativo / demonstração)
    async unlock(email) {
      await safeRedis((r) => r.del(keys.failures(normalizeEmail(email))), null);
    },

    // Monta o Bloom Filter com o e-mail de todos os usuários (lidos do MongoDB)
    async rebuildEmailFilter() {
      if (!redis) throw new AppError("REDIS_UNAVAILABLE", "O Bloom Filter precisa do Redis, que não está conectado.");
      const emails = (
        await db
          .collection("brokerages")
          .aggregate([{ $unwind: "$users" }, { $project: { _id: 0, email: "$users.email" } }])
          .toArray()
      ).map((row) => row.email);
      await redis.del(keys.emailFilter);
      await redis.bf.reserve(keys.emailFilter, BF_ERROR_RATE, Math.max(1_000, emails.length * 2));
      if (emails.length > 0) await redis.bf.mAdd(keys.emailFilter, emails);
      return emails.length;
    },
  };
}

// ============================================================================================
// Demonstração no terminal (npm run a3)
// ============================================================================================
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
