// Conexão com o Redis (Redis Cloud).
// O Redis é um banco que guarda tudo na memória RAM: muito rápido, ideal para cache e contadores.
import { createClient } from "redis";
import { requireRedisUrl } from "./config.js";
import { AppError } from "./errors.js";

export async function connectRedis(url = requireRedisUrl()) {
  const client = createClient({
    url,
    socket: {
      connectTimeout: 5_000, // desiste de conectar em 5 s
      // tenta reconectar no máximo 3 vezes (0,2 s, 0,4 s, 0,6 s) e depois desiste
      reconnectStrategy: (retries, cause) => (retries >= 3 ? cause : (retries + 1) * 200),
    },
  });
  // Sem esse "ouvinte", um erro de rede derrubaria o programa inteiro.
  // Os erros continuam chegando em cada comando, onde são tratados.
  client.on("error", () => {});
  await client.connect();
  return client;
}

// Confere se este Redis tem Bloom Filter e Count-min sketch (Redis 8 / Redis Stack têm)
export async function checkProbabilisticSupport(client) {
  try {
    await client.bf.exists("kivo:probe:bf", "probe");
    await client.sendCommand(["CMS.INFO", "kivo:probe:cms"]).catch((error) => {
      // "chave não existe" é ok (o comando existe); "unknown command" não é
      if (/unknown command/i.test(error.message)) throw error;
    });
  } catch (error) {
    if (/unknown command/i.test(error.message)) {
      throw new AppError("REDIS_MODULES_MISSING", "Este Redis não tem Bloom Filter / Count-min sketch.", {
        hint: "Crie o banco no Redis Cloud (Redis 8 ou Redis Stack), que já vem com essas estruturas.",
      });
    }
    throw error;
  }
}

// Apaga todas as chaves que começam com um prefixo (ex.: "kivo:demo:")
export async function deleteByPrefix(client, prefix) {
  let deleted = 0;
  for await (const batch of client.scanIterator({ MATCH: `${prefix}*`, COUNT: 200 })) {
    const keys = Array.isArray(batch) ? batch : [batch];
    if (keys.length > 0) deleted += await client.del(keys);
  }
  return deleted;
}
