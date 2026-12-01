// Sobe um MongoDB temporário em memória com os dados de exemplo (não usa o Atlas)
import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoClient } from "mongodb";
import { setupDatabase } from "../src/setup.js";

export async function startTestDatabase() {
  const server = await MongoMemoryServer.create();
  const client = await MongoClient.connect(server.getUri());
  const db = client.db("kivo_test");
  await setupDatabase(db);
  return {
    db,
    async stop() {
      await client.close();
      await server.stop();
    },
  };
}

export const toNumber = (decimal) => Number(decimal.toString());
