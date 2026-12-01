// Senhas nunca são guardadas como texto: guardamos um "hash" (uma impressão digital da senha).
// Usamos o scrypt do próprio Node: lento de propósito, para dificultar quem tenta adivinhar senhas.
// Formato guardado: scrypt$<sal em hex>$<hash em hex>
import { randomBytes, scrypt as scryptCallback, scryptSync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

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
