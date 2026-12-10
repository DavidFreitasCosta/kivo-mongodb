// A5 — Quatro análises do grafo, cada uma com uma consulta.
//   npm run graph:analysis
import { connectNeo4j, cypher, run } from "./config.js";

// 1. Centralidade: quem recebe mais citações é mais importante
const MOST_MENTIONED = `
  MATCH (:Message)-[:MENTIONS]->(n)
  RETURN labels(n)[0] AS tipo, n.name AS nome, count(*) AS citacoes
  ORDER BY citacoes DESC, nome LIMIT 10`;

// 1b. Centralidade: quais corretores conversam mais
const MOST_ACTIVE_USERS = `
  MATCH (u:User)-[:STARTED]->(c:Conversation)
  RETURN u.name AS corretor, count(c) AS conversas
  ORDER BY conversas DESC, corretor`;

// 2. Caminho mais curto: como o cliente Pedro se liga à Porto Seguro?
const SHORTEST_PATH = `
  MATCH (a:Customer {name: "Pedro Santos"}), (b:Insurer {name: "Porto Seguro"})
  MATCH path = shortestPath((a)-[*..8]-(b))
  UNWIND nodes(path) AS n
  RETURN labels(n)[0] AS tipo, coalesce(n.name, n.text, n.id) AS nome`;

// 3. Recomendação: conversas parecidas com esta também falaram de quê?
const RECOMMENDATION = `
  MATCH (c:Conversation {id: $conversationId})-[:HAS_MESSAGE]->()-[:MENTIONS]->(t:Topic)
  WITH c, collect(DISTINCT t) AS mine
  MATCH (other:Conversation)-[:HAS_MESSAGE]->()-[:MENTIONS]->(shared:Topic)
  WHERE other <> c AND shared IN mine
  WITH mine, other, count(DISTINCT shared) AS similarity
  MATCH (other)-[:HAS_MESSAGE]->()-[:MENTIONS]->(next:Topic)
  WHERE NOT next IN mine
  RETURN next.name AS name, sum(similarity) AS score
  ORDER BY score DESC, name LIMIT 3`;

// 4. Comunidade: quais assuntos aparecem juntos na mesma conversa?
const TOPIC_PAIRS = `
  MATCH (a:Topic)<-[:MENTIONS]-()<-[:HAS_MESSAGE]-(c:Conversation)
  MATCH (c)-[:HAS_MESSAGE]->()-[:MENTIONS]->(b:Topic)
  WHERE a.name < b.name
  RETURN a.name AS assunto1, b.name AS assunto2, count(DISTINCT c) AS conversas
  ORDER BY conversas DESC, assunto1, assunto2`;

// O agente de IA também usa esta função
export async function recommendTopics(driver, conversationId) {
  const rows = await cypher(driver, RECOMMENDATION, { conversationId });
  return rows.map((row) => row.name);
}

async function main() {
  const driver = await connectNeo4j();

  console.log("\n1. Centralidade: o que é mais citado");
  console.table(await cypher(driver, MOST_MENTIONED));
  console.log("   Corretores que mais conversam");
  console.table(await cypher(driver, MOST_ACTIVE_USERS));

  console.log("\n2. Caminho mais curto entre Pedro e Porto Seguro");
  console.table(await cypher(driver, SHORTEST_PATH));

  console.log("\n3. Recomendação do próximo assunto de cada conversa");
  const conversations = await cypher(driver,
    `MATCH (u:User)-[:STARTED]->(c:Conversation) RETURN u.name AS corretor, c.id AS id ORDER BY corretor`);
  for (const { corretor, id } of conversations) {
    console.log(`   ${corretor}: ${(await recommendTopics(driver, id)).join(", ") || "-"}`);
  }

  console.log("\n4. Comunidade: assuntos que aparecem juntos");
  console.table(await cypher(driver, TOPIC_PAIRS));
}

run(import.meta.url, main);
