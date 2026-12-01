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
import { AppError } from "./errors.js";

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
