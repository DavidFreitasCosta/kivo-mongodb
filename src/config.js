// Configurações e conexões.
// As URLs vêm do arquivo .env (carregado pelo Node com --env-file-if-exists).
// O nome do banco vem dentro da própria connection string (ex.: ...mongodb.net/kivo).
import dns from "node:dns";
import { pathToFileURL } from "node:url";
import { MongoClient } from "mongodb";
import { AppError } from "./errors.js";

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
