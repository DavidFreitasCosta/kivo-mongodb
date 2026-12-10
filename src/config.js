// Peças usadas por todos os comandos: conexões com os bancos, senha e erro.
import dns from "node:dns";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { MongoClient } from "mongodb";
import neo4j from "neo4j-driver";
import { createClient } from "redis";

// Algumas redes bloqueiam o endereço do Atlas. Usar um DNS público resolve.
dns.setServers(["8.8.8.8", "1.1.1.1", ...dns.getServers()]);

const openConnections = []; // tudo que for aberto aqui é fechado no final, pela função run

// Lê um valor do arquivo .env
function env(name) {
  if (!process.env[name]) throw new Error(`Falta ${name} no arquivo .env`);
  return process.env[name].trim();
}

// ---------- Conexões ----------
export async function connectMongo() {
  const client = new MongoClient(env("MONGODB_URI"), { serverSelectionTimeoutMS: 10_000 });
  openConnections.push(client);
  await client.connect();
  return client.db(); // o nome do banco vem no próprio endereço (.../kivo)
}

// Se o Redis estiver fora do ar, devolve null e o sistema segue sem ele
export async function connectRedis() {
  if (process.argv.includes("--sem-redis")) return null;
  try {
    const redis = createClient({ url: env("REDIS_URL"), socket: { connectTimeout: 5_000, reconnectStrategy: false } });
    redis.on("error", () => {}); // sem isto, uma queda do Redis derruba o programa
    await redis.connect();
    openConnections.push(redis);
    return redis;
  } catch (error) {
    console.log(`⚠️  Sem Redis (${error.message}). Continuando sem ele.`);
    return null;
  }
}

export async function connectNeo4j() {
  const login = neo4j.auth.basic(process.env.NEO4J_USER || "neo4j", env("NEO4J_PASSWORD"));
  const driver = neo4j.driver(env("NEO4J_URI"), login, { disableLosslessIntegers: true });
  openConnections.push(driver);
  await driver.verifyConnectivity();
  return driver;
}

// Roda uma consulta no Neo4j e devolve uma lista de objetos simples
export async function cypher(driver, query, params = {}) {
  const { records } = await driver.executeQuery(query, params);
  return records.map((record) => record.toObject());
}

// ---------- Senha ----------
// A senha nunca é guardada. Guardamos só o "hash", uma impressão digital dela.
export function hashPassword(password) {
  const salt = randomBytes(16).toString("hex"); // texto aleatório: senhas iguais geram hashes diferentes
  return `scrypt$${salt}$${scryptSync(password, salt, 32).toString("hex")}`;
}

export function verifyPassword(password, savedHash) {
  const [, salt, hash] = savedHash.split("$");
  return timingSafeEqual(scryptSync(password, salt, 32), Buffer.from(hash, "hex"));
}

// ---------- Rodar um comando ----------
// Só roda se o arquivo foi chamado direto. No fim, fecha as conexões.
export async function run(fileUrl, main) {
  if (fileUrl !== pathToFileURL(process.argv[1]).href) return;
  try {
    await main();
  } catch (error) {
    console.error(`\n❌ ${error.message}`);
    process.exitCode = 1;
  }
  for (const connection of openConnections) await connection.close().catch(() => {});
}
