// Shared pieces used by every command (setup, reports, login-stats, graph, agent):
//   1. configuration (.env) and the MongoDB connection
//   2. error handling
//   3. the Redis connection
//   4. passwords (scrypt hash)
//   5. terminal output (R$, tables, bar chart)
//   6. the Neo4j connection
import dns from "node:dns";
import { randomBytes, scrypt as scryptCallback, scryptSync, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { MongoClient } from "mongodb";
import neo4j from "neo4j-driver";
import { createClient } from "redis";

// ============================================================================================
// 1. Configuration and MongoDB
// ============================================================================================
// Settings and connections.
// The URLs come from the .env file (loaded by Node with --env-file-if-exists).
// The database name is part of the connection string itself (e.g. ...mongodb.net/kivo).

// On some networks (corporate/VPN) the local DNS refuses the SRV lookup that Atlas's
// "mongodb+srv://" address needs. Trying public DNS servers first avoids that error.
dns.setServers(["8.8.8.8", "1.1.1.1", ...dns.getServers()]);

function requireEnv(name, hint) {
  const value = process.env[name]?.trim();
  if (!value) throw new AppError("CONFIG_MISSING", `${name} não configurada no arquivo .env.`, { hint });
  return value;
}

export function requireMongoUri() {
  return requireEnv("MONGODB_URI", "Cole a connection string do Atlas: MONGODB_URI=mongodb+srv://.../kivo");
}

export function requireRedisUrl() {
  return requireEnv("REDIS_URL", "Cole a URL do Redis Cloud: REDIS_URL=redis://default:SENHA@HOST:PORTA");
}

// Connects to MongoDB and gives up after 10 s (instead of hanging) if the server can't be reached.
export async function connectMongo(uri = requireMongoUri()) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  return client;
}

// true when the file was run directly (node src/file.js), not imported by another one
export function isMain(moduleUrl) {
  return Boolean(process.argv[1]) && moduleUrl === pathToFileURL(process.argv[1]).href;
}

// ============================================================================================
// 2. Error handling
// ============================================================================================
// Project error handling.
//
// AppError  -> an "expected" error of our system (invalid input, wrong password, locked account...),
//              with a fixed code (so the program can decide what to do) and a Portuguese message.
// explainError -> turns ANY error (ours, MongoDB's, Redis's, network) into a sentence that is easy
//                 to understand and says what to do.
// runCli    -> runs a terminal command inside try/catch: if something fails, prints the explanation
//              and exits with code 1 (the failure signal for the caller).

export class AppError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
  }
}

// Reads the "errInfo" MongoDB returns when a document fails the $jsonSchema
// and lists which fields failed.
export function describeValidationFailure(errInfo) {
  const problems = [];

  function walk(node, path) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, path));
      return;
    }
    if (node.missingProperties) {
      for (const field of node.missingProperties) problems.push(`${path}${field}: campo obrigatório faltando`);
    }
    if (node.additionalProperties) {
      for (const field of node.additionalProperties) problems.push(`${path}${field}: campo não permitido`);
    }
    if (node.propertyName && node.details) {
      for (const detail of node.details) {
        if (detail.reason && !detail.details && !detail.propertiesNotSatisfied) {
          problems.push(`${path}${node.propertyName}: ${detail.reason} (operador ${detail.operatorName})`);
        }
      }
      walk(node.details, `${path}${node.propertyName}.`);
      return;
    }
    for (const value of Object.values(node)) walk(value, path);
  }

  walk(errInfo?.details, "");
  return problems.length > 0 ? problems : ["o documento não segue as regras da coleção"];
}

export function explainError(error) {
  if (error instanceof AppError) {
    return error.details?.hint ? `${error.message}\n   Dica: ${error.details.hint}` : error.message;
  }

  const message = String(error?.message ?? error);

  // ----- MongoDB -----
  if (error?.code === 121) {
    const problems = describeValidationFailure(error.errInfo);
    return `O MongoDB recusou o documento (validação $jsonSchema):\n   - ${problems.join("\n   - ")}`;
  }
  if (error?.code === 11000) {
    const key = error.keyValue ? JSON.stringify(error.keyValue) : "a chave única";
    return `Já existe um registro com ${key}. Esse valor precisa ser único.`;
  }
  if (/querySrv|ENOTFOUND|EAI_AGAIN/.test(message) && /mongodb/.test(message)) {
    return "Não consegui encontrar o endereço do MongoDB Atlas (DNS). Confira a internet/VPN e a connection string no .env.";
  }
  if (/bad auth|Authentication failed/i.test(message)) {
    return "O MongoDB Atlas recusou o usuário ou a senha. Confira MONGODB_URI no .env (senha sem <db_password>).";
  }
  if (/tlsv1 alert internal error|SSL alert number 80/i.test(message)) {
    return "O MongoDB Atlas recusou a conexão: o IP desta máquina não está liberado. No Atlas: SECURITY -> Network Access -> Add Current IP Address.";
  }
  if (error?.name === "MongoServerSelectionError" || /Server selection timed out/i.test(message)) {
    return "Não consegui conectar no MongoDB Atlas a tempo. Confira se o seu IP está liberado em Network Access e se a internet está ok.";
  }
  if (error?.name === "MongoParseError" || /Invalid scheme|Protocol and host list/i.test(message)) {
    return "A MONGODB_URI do .env está em formato inválido. Ela deve começar com mongodb+srv://";
  }

  // ----- Neo4j -----
  if (/Neo\.ClientError\.Security\.(Unauthorized|AuthenticationRateLimit)/.test(error?.code ?? "")) {
    return "O Neo4j recusou o usuário ou a senha. Confira NEO4J_USER e NEO4J_PASSWORD no .env.";
  }
  if (error?.code === "ServiceUnavailable" || /Could not perform discovery|Failed to connect to server/i.test(message)) {
    return "Não consegui conectar no Neo4j. Confira NEO4J_URI no .env e se a instância do AuraDB está ligada (Running).";
  }
  if (/Neo\.ClientError\.Statement/.test(error?.code ?? "")) {
    return `O Neo4j recusou a consulta Cypher: ${message}`;
  }

  // ----- Redis -----
  if (/WRONGPASS|NOAUTH|invalid username-password/i.test(message)) {
    return "O Redis recusou a senha. Confira REDIS_URL no .env.";
  }
  if (/unknown command .?(BF|CMS)\./i.test(message)) {
    return "Este Redis não tem Bloom Filter / Count-min sketch. Use um banco Redis Cloud (Redis 8 / Redis Stack).";
  }
  if (/ECONNREFUSED|ETIMEDOUT|ECONNRESET|Connection timeout|Socket closed|The client is closed/i.test(message)) {
    return `Não consegui falar com o servidor (${message}). Confira a internet e a URL no .env.`;
  }

  return `Erro inesperado: ${message}`;
}

export async function runCli(main) {
  try {
    await main();
  } catch (error) {
    console.error(`\n❌ ${explainError(error)}`);
    if (process.env.DEBUG) console.error(error);
    process.exitCode = 1;
  }
}

// ============================================================================================
// 3. Redis
// ============================================================================================
// Redis connection (Redis Cloud).
// Redis keeps everything in RAM: very fast, ideal for caches and counters.

export async function connectRedis(url = requireRedisUrl()) {
  const client = createClient({
    url,
    socket: {
      connectTimeout: 5_000, // give up connecting after 5 s
      // retry at most 3 times (0.2 s, 0.4 s, 0.6 s), then give up
      reconnectStrategy: (retries, cause) => (retries >= 3 ? cause : (retries + 1) * 200),
    },
  });
  // Without this listener, a network error would crash the whole program.
  // Errors still reach each command, where they are handled.
  client.on("error", () => {});
  await client.connect();
  return client;
}

// Checks that this Redis has Bloom Filter and Count-min sketch (Redis 8 / Redis Stack do)
export async function checkProbabilisticSupport(client) {
  try {
    await client.bf.exists("kivo:probe:bf", "probe");
    await client.sendCommand(["CMS.INFO", "kivo:probe:cms"]).catch((error) => {
      // "key does not exist" is fine (the command exists); "unknown command" is not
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

// Deletes every key that starts with a prefix (e.g. "kivo:demo:")
export async function deleteByPrefix(client, prefix) {
  let deleted = 0;
  for await (const batch of client.scanIterator({ MATCH: `${prefix}*`, COUNT: 200 })) {
    const keys = Array.isArray(batch) ? batch : [batch];
    if (keys.length > 0) deleted += await client.del(keys);
  }
  return deleted;
}

// ============================================================================================
// 4. Passwords
// ============================================================================================
// Passwords are never stored as text: we store a "hash" (a fingerprint of the password).
// We use Node's built-in scrypt: slow on purpose, to make guessing passwords harder.
// Stored format: scrypt$<salt in hex>$<hash in hex>

const scrypt = promisify(scryptCallback);
const KEY_LENGTH = 32;

export function hashPassword(password) {
  const salt = randomBytes(16); // "salt": makes the hash different even for equal passwords
  const hash = scryptSync(password, salt, KEY_LENGTH);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export async function verifyPassword(password, storedHash) {
  const [algorithm, saltHex, hashHex] = String(storedHash ?? "").split("$");
  if (algorithm !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scrypt(String(password), Buffer.from(saltHex, "hex"), expected.length);
  // Constant-time comparison: response time does not leak how many characters matched
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ============================================================================================
// 5. Terminal output
// ============================================================================================
// Helpers to print results in the terminal in an easy-to-read way.

const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const NUMBER = new Intl.NumberFormat("pt-BR");

export function toNumber(value) {
  if (value === null || value === undefined) return 0;
  return Number(value?._bsontype === "Decimal128" ? value.toString() : value);
}

export const money = (value) => BRL.format(toNumber(value));
export const number = (value) => NUMBER.format(toNumber(value));

// Converts MongoDB types (Decimal128, Date, ObjectId) into plain text, at any depth
export function toPlain(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (value._bsontype === "Decimal128") return value.toString();
  if (value._bsontype === "ObjectId") return `ObjectId(${value.toHexString().slice(-6)})`;
  if (Array.isArray(value)) return value.map(toPlain);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, toPlain(inner)]));
  }
  return value;
}

// Text bar chart: one line per item, bar proportional to the largest value
export function barChart(rows, { label, value, format = number, width = 30 }) {
  const values = rows.map((row) => toNumber(value(row)));
  const max = Math.max(...values, 0);
  const labelWidth = Math.max(...rows.map((row) => label(row).length), 0);
  return rows
    .map((row, index) => {
      const size = max > 0 ? Math.round((values[index] / max) * width) : 0;
      const bar = "█".repeat(size) || "▏";
      return `  ${label(row).padEnd(labelWidth)} │ ${bar} ${format(values[index])}`;
    })
    .join("\n");
}

export function title(text) {
  console.log(`\n${"═".repeat(text.length + 4)}\n  ${text}\n${"═".repeat(text.length + 4)}`);
}

// ============================================================================================
// 6. Neo4j
// ============================================================================================
// Neo4j connection (Neo4j AuraDB Free or a local Neo4j).
// Neo4j stores a GRAPH: nodes (vertices) connected by relationships (edges). Queries use Cypher.
// .env: NEO4J_URI=neo4j+s://xxxx.databases.neo4j.io  NEO4J_USER=neo4j  NEO4J_PASSWORD=...

export function requireNeo4jConfig() {
  return {
    uri: requireEnv("NEO4J_URI", "Cole o endereço do AuraDB: NEO4J_URI=neo4j+s://xxxx.databases.neo4j.io"),
    user: process.env.NEO4J_USER?.trim() || "neo4j",
    password: requireEnv("NEO4J_PASSWORD", "Cole a senha mostrada quando você criou a instância no AuraDB"),
  };
}

// Connects to Neo4j and checks the connection right away (gives up after 10 s)
export async function connectNeo4j(config = requireNeo4jConfig()) {
  const driver = neo4j.driver(config.uri, neo4j.auth.basic(config.user, config.password), {
    connectionTimeout: 10_000,
    disableLosslessIntegers: true, // counts come back as normal JS numbers (not neo4j.Integer)
  });
  try {
    await driver.verifyConnectivity();
  } catch (error) {
    await driver.close();
    throw error;
  }
  return driver;
}
