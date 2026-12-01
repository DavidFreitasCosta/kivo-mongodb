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
import { randomBytes } from "node:crypto";
import { AppError } from "./errors.js";
import { hashPassword, verifyPassword } from "./passwords.js";
import { BF_ERROR_RATE } from "./stats.js";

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
