// Creates the "kivo" database, the 3 collections (with validation and indexes) and inserts the sample documents.
//
//   npm run setup        -> creates what is missing; collections that already have data are left alone
//   npm run setup:reset  -> drops the collections (including the 9 from the old version) and recreates everything
import { collections, LEGACY_COLLECTIONS } from "./collections.js";
import { buildSeedData } from "./seed-data.js";
import { connectMongo, isMain, runCli } from "./config.js";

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

  // 1) Collections + validation rules + indexes
  for (const { name, validator, indexes } of collections) {
    if (!existing.has(name)) {
      await db.createCollection(name, {
        validator,
        validationLevel: "strict", // applies to inserts and updates
        validationAction: "error", // a document that breaks the rules is rejected
      });
      log(`  criada: ${name}`);
    }
    await db.collection(name).createIndexes(indexes);
  }

  // 2) Sample documents (only into empty collections)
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
    const db = client.db(); // database taken from the connection string
    console.log(`Conectado. Preparando o banco "${db.databaseName}"${reset ? " (reset)" : ""}...`);
    const summary = await setupDatabase(db, { reset, log: console.log });
    console.table(summary);
    console.log("Pronto! Confira no Atlas em Database -> Browse Collections.");
  } finally {
    await client.close();
  }
}

if (isMain(import.meta.url)) runCli(main);
