// Peças usadas por todos os comandos (setup, a2, a3):
//   1. configuração (.env) e conexão com o MongoDB
//   2. tratamento de erros
//   3. conexão com o Redis
//   4. senhas (hash scrypt)
//   5. exibição no terminal (R$, tabelas, gráfico de barras)
import dns from "node:dns";
import { randomBytes, scrypt as scryptCallback, scryptSync, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { MongoClient } from "mongodb";
import { createClient } from "redis";

// ============================================================================================
// 1. Configuração e MongoDB
// ============================================================================================
// Configurações e conexões.
// As URLs vêm do arquivo .env (carregado pelo Node com --env-file-if-exists).
// O nome do banco vem dentro da própria connection string (ex.: ...mongodb.net/kivo).

// Em algumas redes (empresa/VPN) o DNS local recusa a consulta SRV que o endereço
// "mongodb+srv://" do Atlas precisa. Usar DNS públicos primeiro evita esse erro.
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

// Conecta no MongoDB e desiste em 10 s (em vez de ficar travado) se não achar o servidor.
export async function connectMongo(uri = requireMongoUri()) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
  await client.connect();
  return client;
}

// true quando o arquivo foi executado direto (node src/arquivo.js), e não importado por outro
export function isMain(moduleUrl) {
  return Boolean(process.argv[1]) && moduleUrl === pathToFileURL(process.argv[1]).href;
}

// ============================================================================================
// 2. Tratamento de erros
// ============================================================================================
// Tratamento de erros do projeto.
//
// AppError  -> erro "esperado" do nosso sistema (entrada inválida, senha errada, conta bloqueada...),
//              com um código fixo (para o programa decidir o que fazer) e uma mensagem em português.
// explainError -> transforma QUALQUER erro (nosso, do MongoDB, do Redis, de rede) numa frase que dá
//                 para entender e diz o que fazer.
// runCli    -> roda um comando de terminal com try/catch: se algo der errado, mostra a explicação
//              e termina com código de saída 1 (sinal de falha para quem chamou).

export class AppError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
  }
}

// Lê o "errInfo" que o MongoDB devolve quando um documento não passa no $jsonSchema
// e lista quais campos falharam.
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
// Conexão com o Redis (Redis Cloud).
// O Redis é um banco que guarda tudo na memória RAM: muito rápido, ideal para cache e contadores.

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

// ============================================================================================
// 4. Senhas
// ============================================================================================
// Senhas nunca são guardadas como texto: guardamos um "hash" (uma impressão digital da senha).
// Usamos o scrypt do próprio Node: lento de propósito, para dificultar quem tenta adivinhar senhas.
// Formato guardado: scrypt$<sal em hex>$<hash em hex>

const scrypt = promisify(scryptCallback);
const KEY_LENGTH = 32;

export function hashPassword(password) {
  const salt = randomBytes(16); // "sal": deixa o hash diferente mesmo para senhas iguais
  const hash = scryptSync(password, salt, KEY_LENGTH);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export async function verifyPassword(password, storedHash) {
  const [algorithm, saltHex, hashHex] = String(storedHash ?? "").split("$");
  if (algorithm !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await scrypt(String(password), Buffer.from(saltHex, "hex"), expected.length);
  // Compara em tempo constante: não deixa "vazar" pelo tempo de resposta quantas letras acertou
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ============================================================================================
// 5. Exibição no terminal
// ============================================================================================
// Ajudantes para mostrar resultados no terminal de um jeito fácil de ler.

const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const NUMBER = new Intl.NumberFormat("pt-BR");

export function toNumber(value) {
  if (value === null || value === undefined) return 0;
  return Number(value?._bsontype === "Decimal128" ? value.toString() : value);
}

export const money = (value) => BRL.format(toNumber(value));
export const number = (value) => NUMBER.format(toNumber(value));

// Converte tipos do MongoDB (Decimal128, Date, ObjectId) em texto simples, em qualquer profundidade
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

// Gráfico de barras em texto: uma linha por item, barra proporcional ao maior valor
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
