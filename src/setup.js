// A1 — Cria o banco: coleções, regras, índices e documentos de exemplo.
//   npm run setup        -> cria só o que falta
//   npm run setup:reset  -> apaga tudo e cria de novo
import { collections } from "./collections.js";
import { connectMongo, run } from "./config.js";
import { buildSeedData } from "./seed-data.js";

async function main() {
  const db = await connectMongo();
  const reset = process.argv.includes("--reset");
  const examples = buildSeedData();

  for (const { name, schema, indexes } of collections) {
    const collection = db.collection(name);
    if (reset) await collection.drop();

    // 1) Cria a coleção com as regras
    const exists = await db.listCollections({ name }).hasNext();
    if (!exists) await db.createCollection(name, { validator: { $jsonSchema: schema } });

    // 2) Insere os exemplos, se a coleção estiver vazia
    if ((await collection.countDocuments()) === 0) await collection.insertMany(examples[name]);

    // 3) Cria os índices (só em coleção nova: as antigas já têm os delas)
    if (!exists) await collection.createIndexes(indexes);

    console.log(`${name}: ${await collection.countDocuments()} documentos`);
  }
  console.log("Pronto!");
}

run(import.meta.url, main);
