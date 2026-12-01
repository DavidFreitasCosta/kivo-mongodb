// Cria o banco "kivo", as 3 coleções (com validação e índices) e insere os documentos de exemplo.
//
//   npm run setup        -> cria o que falta; coleções que já têm dados não são mexidas
//   npm run setup:reset  -> apaga as coleções (inclusive as 9 da versão antiga) e cria tudo de novo
import { collections, LEGACY_COLLECTIONS } from "./collections.js";
import { buildSeedData } from "./seed-data.js";
import { connectMongo, isMain } from "./config.js";
import { runCli } from "./errors.js";

export async function setupDatabase(db, { reset = false, log = () => {} } = {}) {
  const existing = new Set(
    (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name)
  );

  if (reset) {
    for (const name of [...collections.map((c) => c.name), ...LEGACY_COLLECTIONS]) {
      if (existing.has(name)) {
        await db.collection(name).drop();
        log(`  apagada: ${name}`);
      }
    }
    existing.clear();
  } else {
    const legacy = LEGACY_COLLECTIONS.filter((name) => existing.has(name));
    if (legacy.length > 0) {
      log(`  aviso: ainda existem coleções da versão antiga (${legacy.join(", ")}). Rode "npm run setup:reset".`);
    }
  }

  // 1) Coleções + regras de validação + índices
  for (const { name, validator, indexes } of collections) {
    if (!existing.has(name)) {
      await db.createCollection(name, {
        validator,
        validationLevel: "strict", // vale para inserir e para alterar
        validationAction: "error", // documento fora da regra é recusado
      });
      log(`  criada: ${name}`);
    }
    await db.collection(name).createIndexes(indexes);
  }

  // 2) Documentos de exemplo (só em coleções vazias)
  const seed = buildSeedData();
  const summary = [];
  for (const { name } of collections) {
    const collection = db.collection(name);
    if ((await collection.estimatedDocumentCount()) === 0) {
      await collection.insertMany(seed[name]);
    }
    summary.push({ collection: name, documents: await collection.countDocuments() });
  }
  return summary;
}

async function main() {
  const reset = process.argv.includes("--reset");
  const client = await connectMongo();
  try {
    const db = client.db(); // banco definido na connection string
    console.log(`Conectado. Preparando o banco "${db.databaseName}"${reset ? " (reset)" : ""}...`);
    const summary = await setupDatabase(db, { reset, log: console.log });
    console.table(summary);
    console.log("Pronto! Confira no Atlas em Database -> Browse Collections.");
  } finally {
    await client.close();
  }
}

if (isMain(import.meta.url)) runCli(main);
