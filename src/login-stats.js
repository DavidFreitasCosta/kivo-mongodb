// A3 — Redis: login com cache e estatísticas de uso.
//   npm run login-stats                 -> demonstração completa
//   npm run login-stats -- --sem-redis  -> mostra o login funcionando sem Redis
//
// O Redis guarda tudo na memória, por isso é muito rápido. Aqui ele faz:
//   cache, sessão e bloqueio de senha errada, e também as estatísticas:
//   Bloom Filter     -> "esse e-mail existe?" O "não" é certeza; o "sim" é provável.
//   HyperLogLog      -> quantos usuários DIFERENTES entraram
//   Count-min sketch -> quantas VEZES cada coisa aconteceu
import { randomBytes } from "node:crypto";
import { connectMongo, connectRedis, hashPassword, run, verifyPassword } from "./config.js";
import { DEMO_PASSWORD } from "./seed-data.js";

// Tempos, em segundos
const MINUTES_15 = 15 * 60;
const HOURS_12 = 12 * 60 * 60;
const DAYS_40 = 40 * 24 * 60 * 60;

// Nomes das chaves no Redis
const EMAIL_FILTER = "kivo:bf:users:emails";
const CUSTOMER_FILTER = "kivo:bf:customers:whatsapp";
const cacheKey = (email) => `kivo:cache:user:${email}`;
const failKey = (email) => `kivo:login:fail:${email}`;
const sessionKey = (token) => `kivo:session:${token}`;
const usersKey = (day) => `kivo:hll:active-users:${day}`;
const eventsKey = (day) => `kivo:cms:events:${day}`;

// Dia no formato 2026-12-10 (0 = hoje, 1 = ontem...)
export const day = (daysAgo = 0) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);

// ============ Login ============
export async function login(db, redis, email, password) {
  // 1. Errou a senha 5 vezes? Está bloqueado.
  if (redis && Number(await redis.get(failKey(email))) >= 5) {
    throw new Error("Conta bloqueada por 15 minutos.");
  }

  // 2. O Bloom Filter diz que o e-mail não existe? Nem consulta o MongoDB.
  if (redis && (await redis.exists(EMAIL_FILTER)) && !(await redis.bf.exists(EMAIL_FILTER, email))) {
    await countEvent(redis, "email_desconhecido");
    throw new Error("E-mail ou senha incorretos.");
  }

  // 3. Busca o usuário: primeiro no cache (Redis), depois no banco (MongoDB)
  let source = "CACHE (Redis)";
  let user = redis && JSON.parse(await redis.get(cacheKey(email)));
  if (!user) {
    source = "BANCO (MongoDB)";
    user = await findUser(db, email);
    if (user && redis) await redis.set(cacheKey(email), JSON.stringify(user), { EX: MINUTES_15 });
  }

  // 4. Confere a senha
  if (!user || !verifyPassword(password, user.passwordHash)) {
    if (redis) {
      await redis.incr(failKey(email));
      await redis.expire(failKey(email), MINUTES_15, "NX"); // NX: o prazo conta a partir do 1º erro
      await countEvent(redis, "senha_errada");
    }
    throw new Error("E-mail ou senha incorretos.");
  }
  if (user.status !== "active") throw new Error("Esta corretora não está ativa.");

  // 5. Deu certo: cria a sessão
  const token = randomBytes(24).toString("hex");
  const { passwordHash, ...session } = user; // a sessão não leva o hash da senha
  if (redis) {
    await redis.del(failKey(email));
    await redis.set(sessionKey(token), JSON.stringify(session), { EX: HOURS_12 });
    await redis.pfAdd(usersKey(day()), user.userId); // HyperLogLog
    await redis.expire(usersKey(day()), DAYS_40);
    await countEvent(redis, "login");
  }
  return { token, user: session, source };
}

// O usuário fica dentro da corretora. "users.$" traz só o que tem esse e-mail.
async function findUser(db, email) {
  const brokerage = await db.collection("brokerages")
    .findOne({ "users.email": email }, { projection: { tradeName: 1, status: 1, "users.$": 1 } });
  if (!brokerage) return null;
  const user = brokerage.users[0];
  return {
    userId: user.userId.toString(),
    name: user.name,
    role: user.role,
    passwordHash: user.passwordHash,
    brokerageId: brokerage._id.toString(),
    brokerageName: brokerage.tradeName,
    status: brokerage.status,
  };
}

// Troca a senha no banco e apaga o cache, que ainda tem a senha antiga
async function changePassword(db, redis, email, newPassword) {
  await db.collection("brokerages")
    .updateOne({ "users.email": email }, { $set: { "users.$.passwordHash": hashPassword(newPassword) } });
  await redis.del(cacheKey(email));
}

// ============ Estatísticas ============
// Count-min sketch: soma 1 no contador do evento de hoje
export async function countEvent(redis, event) {
  const key = eventsKey(day());
  if (!(await redis.exists(key))) {
    await redis.cms.initByProb(key, 0.001, 0.01); // erro de 0,1%, com 99% de confiança
    await redis.expire(key, DAYS_40);
  }
  await redis.cms.incrBy(key, { item: event, incrementBy: 1 });
}

// Bloom Filter: recria o filtro com uma lista de valores
async function buildFilter(redis, key, values) {
  await redis.del(key);
  await redis.bf.reserve(key, 0.01, 1_000); // 1% de erro, para 1.000 itens
  await redis.bf.mAdd(key, values);
}

// ============ Demonstração ============
async function tryLogin(db, redis, text, email, password) {
  try {
    const result = await login(db, redis, email, password);
    console.log(`✅ ${text}: dados vieram do ${result.source}`);
    return result;
  } catch (error) {
    console.log(`❌ ${text}: ${error.message}`);
  }
}

async function main() {
  const db = await connectMongo();
  const redis = await connectRedis();
  const ana = "ana@horizonte.example";
  const bruno = "bruno@horizonte.example";

  if (!redis) {
    await tryLogin(db, null, "Login sem Redis", ana, DEMO_PASSWORD);
    await tryLogin(db, null, "Senha errada sem Redis", ana, "errada");
    return;
  }

  // Preparação: limpa testes antigos e monta os dois filtros
  await redis.del([cacheKey(ana), failKey(ana), cacheKey(bruno), failKey(bruno)]);
  await buildFilter(redis, EMAIL_FILTER, await db.collection("brokerages").distinct("users.email"));
  await buildFilter(redis, CUSTOMER_FILTER, await db.collection("customers").distinct("whatsappNumber"));

  console.log("\n--- Cache ---");
  await tryLogin(db, redis, "1º login da Ana", ana, DEMO_PASSWORD);
  await tryLogin(db, redis, "2º login da Ana", ana, DEMO_PASSWORD);

  console.log("\n--- Sessão ---");
  const { token } = await login(db, redis, ana, DEMO_PASSWORD);
  console.log("Depois do login:", await redis.get(sessionKey(token)));
  await redis.del(sessionKey(token)); // logout
  console.log("Depois do logout:", await redis.get(sessionKey(token)));

  console.log("\n--- Bloqueio ---");
  for (let i = 1; i <= 5; i++) await tryLogin(db, redis, `Bruno erra a senha (${i})`, bruno, "errada");
  await tryLogin(db, redis, "Bruno acerta, mas já está bloqueado", bruno, DEMO_PASSWORD);
  await redis.del(failKey(bruno)); // desbloqueia
  await tryLogin(db, redis, "Bruno depois de desbloqueado", bruno, DEMO_PASSWORD);

  console.log("\n--- Troca de senha ---");
  await changePassword(db, redis, ana, "NovaSenha#2026");
  await tryLogin(db, redis, "Ana com a senha nova", ana, "NovaSenha#2026"); // vem do banco: o cache foi apagado
  await tryLogin(db, redis, "Ana com a senha antiga", ana, DEMO_PASSWORD);
  await changePassword(db, redis, ana, DEMO_PASSWORD); // volta a senha original

  console.log("\n--- Bloom Filter ---");
  await tryLogin(db, redis, "E-mail que não existe", "ninguem@kivo.example", "qualquer");
  for (const phone of ["+5534988881111", "+5511900000000"]) {
    console.log(`${phone} é cliente?`, (await redis.bf.exists(CUSTOMER_FILTER, phone)) ? "provavelmente sim" : "com certeza não");
  }

  console.log("\n--- HyperLogLog: usuários diferentes ---");
  console.log("Hoje:", await redis.pfCount(usersKey(day())));
  const lastWeek = [0, 1, 2, 3, 4, 5, 6].map((daysAgo) => usersKey(day(daysAgo)));
  console.log("Na semana:", await redis.pfCount(lastWeek)); // junta os 7 dias sem repetir ninguém

  console.log("\n--- Count-min sketch: quantas vezes hoje ---");
  const events = ["login", "senha_errada", "email_desconhecido"];
  const counts = await redis.cms.query(eventsKey(day()), events);
  events.forEach((event, i) => console.log(`${event}: ${counts[i]}`));
}

run(import.meta.url, main);
