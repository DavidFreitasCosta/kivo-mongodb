// A5 — Graph analysis in Neo4j (pure Cypher: works on AuraDB Free, which has no GDS plugin).
//
//   npm run graph:analysis                                   -> the 4 analyses
//   npm run graph:analysis -- --de="Pedro" --para="Porto"    -> picks the two ends of the shortest path
//
// 1. Centrality (degree)   -> which topics, insurers and customers are most mentioned; which users talk most
// 2. Shortest path         -> how two things are connected in the graph (shortestPath)
// 3. Recommendation        -> collaborative filtering: "conversations like this one also talked about..."
//                             (the AI agent uses this one to suggest the next step)
// 4. Community of topics   -> which topics appear together in the same conversations (co-occurrence)
import { AppError, barChart, connectNeo4j, isMain, runCli, title } from "./config.js";

// ---------------------------------------------------------------------------------------------
// 1. Degree centrality: the more relationships a node has, the more "central" it is
// ---------------------------------------------------------------------------------------------
export async function mostMentioned(driver, limit = 10) {
  const { records } = await driver.executeQuery(
    `MATCH (n) WHERE n:Topic OR n:Insurer OR n:Customer
     OPTIONAL MATCH (n)<-[r:MENTIONS]-(:Message)
     WITH n, count(r) AS mentions WHERE mentions > 0
     RETURN labels(n)[0] AS type, coalesce(n.label, n.name) AS name, mentions
     ORDER BY mentions DESC, name LIMIT toInteger($limit)`,
    { limit }
  );
  return records.map((r) => r.toObject());
}

export async function mostActiveUsers(driver) {
  const { records } = await driver.executeQuery(
    `MATCH (u:User)-[:WORKS_AT]->(b:Brokerage)
     OPTIONAL MATCH (u)-[:STARTED]->(c:Conversation)
     OPTIONAL MATCH (c)-[:ABOUT]->(cu:Customer)
     WITH u, b, count(DISTINCT c) AS conversations, count(DISTINCT cu) AS customers
     WHERE conversations > 0
     RETURN u.name AS user, b.name AS brokerage, conversations, customers
     ORDER BY conversations DESC, customers DESC, user`
  );
  return records.map((r) => r.toObject());
}

// ---------------------------------------------------------------------------------------------
// 2. Shortest path between two nodes found by name (any direction, up to 8 hops)
// ---------------------------------------------------------------------------------------------
export async function shortestPathBetween(driver, from, to) {
  const { records } = await driver.executeQuery(
    `MATCH (a) WHERE (a:Customer OR a:User OR a:Brokerage OR a:Insurer OR a:Topic)
       AND toLower(coalesce(a.name, "")) CONTAINS toLower($from)
     WITH a LIMIT 1
     MATCH (b) WHERE (b:Customer OR b:User OR b:Brokerage OR b:Insurer OR b:Topic)
       AND toLower(coalesce(b.name, "")) CONTAINS toLower($to) AND b <> a
     WITH a, b LIMIT 1
     MATCH p = shortestPath((a)-[*..8]-(b))
     RETURN [n IN nodes(p) | labels(n)[0] + ": " + coalesce(n.label, n.name, left(n.text, 45) + "...", n.id)] AS nodes,
            [r IN relationships(p) | type(r)] AS relationships, length(p) AS hops`,
    { from, to }
  );
  return records[0]?.toObject() ?? null;
}

// ---------------------------------------------------------------------------------------------
// 3. Recommendation (collaborative filtering)
//    a) topics of this conversation  b) other conversations that share those topics (the more shared, the
//    more similar)  c) the topics THOSE conversations had that this one has not had yet, weighted by similarity
// ---------------------------------------------------------------------------------------------
export async function recommendTopics(driver, conversationId, limit = 3) {
  const { records } = await driver.executeQuery(
    `MATCH (c:Conversation {id: $conversationId})-[:HAS_MESSAGE]->(:Message)-[:MENTIONS]->(t:Topic)
     WITH c, collect(DISTINCT t) AS mine
     MATCH (other:Conversation)-[:HAS_MESSAGE]->(:Message)-[:MENTIONS]->(shared:Topic)
     WHERE other <> c AND shared IN mine
     WITH mine, other, count(DISTINCT shared) AS similarity
     MATCH (other)-[:HAS_MESSAGE]->(:Message)-[:MENTIONS]->(next:Topic)
     WHERE NOT next IN mine
     RETURN next.name AS topic, next.label AS label, sum(similarity) AS score, count(DISTINCT other) AS conversations
     ORDER BY score DESC, label LIMIT toInteger($limit)`,
    { conversationId, limit }
  );
  return records.map((r) => r.toObject());
}

// ---------------------------------------------------------------------------------------------
// 4. Community of topics: pairs of topics that show up in the same conversation
// ---------------------------------------------------------------------------------------------
export async function topicPairs(driver, limit = 8) {
  const { records } = await driver.executeQuery(
    `MATCH (c:Conversation)-[:HAS_MESSAGE]->(:Message)-[:MENTIONS]->(t1:Topic),
           (c)-[:HAS_MESSAGE]->(:Message)-[:MENTIONS]->(t2:Topic)
     WHERE t1.name < t2.name
     RETURN t1.label AS topicA, t2.label AS topicB, count(DISTINCT c) AS conversations
     ORDER BY conversations DESC, topicA LIMIT toInteger($limit)`,
    { limit }
  );
  return records.map((r) => r.toObject());
}

// ============================================================================================
// Terminal (npm run graph:analysis)
// ============================================================================================
function parseArgs(argv) {
  const args = { from: "Pedro", to: "Porto Seguro" };
  for (const arg of argv) {
    if (arg.startsWith("--de=")) args.from = arg.slice(5);
    else if (arg.startsWith("--para=")) args.to = arg.slice(7);
    else throw new AppError("INVALID_ARGUMENT", `Opção desconhecida: ${arg}`, { hint: 'Use --de="Pedro" --para="Porto Seguro"' });
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const driver = await connectNeo4j();
  try {
    title("A5.1 — Centralidade de grau: o que é mais citado nas conversas");
    const central = await mostMentioned(driver);
    if (central.length === 0) throw new AppError("EMPTY_GRAPH", "O grafo não tem conversas.", { hint: "Rode antes: npm run graph:setup -- --reset" });
    console.log(barChart(central, { label: (r) => `${r.type}: ${r.name}`, value: (r) => r.mentions }));
    console.log("\nCorretores mais ativos (conversas iniciadas e clientes diferentes atendidos):");
    console.table(await mostActiveUsers(driver));

    title(`A5.2 — Caminho mais curto: "${args.from}" até "${args.to}"`);
    const path = await shortestPathBetween(driver, args.from, args.to);
    if (!path) {
      console.log("  Não achei caminho (ou um dos nomes não existe no grafo).");
    } else {
      console.log(`  ${path.hops} passos:`);
      path.nodes.forEach((node, i) => {
        console.log(`  ${i === 0 ? " " : "  "}${node}`);
        if (path.relationships[i]) console.log(`      │ ${path.relationships[i]}`);
      });
    }

    title("A5.3 — Recomendação: próximo assunto para cada conversa");
    const { records } = await driver.executeQuery(
      `MATCH (u:User)-[:STARTED]->(c:Conversation)
       OPTIONAL MATCH (c)-[:ABOUT]->(cu:Customer)
       RETURN c.id AS id, u.name AS user, collect(cu.name) AS customers ORDER BY c.startedAt`
    );
    const rows = [];
    for (const record of records) {
      const recommendation = await recommendTopics(driver, record.get("id"));
      rows.push({
        corretor: record.get("user"),
        cliente: record.get("customers").join(", ") || "-",
        "sugestão (score)": recommendation.map((r) => `${r.label} (${r.score})`).join(", ") || "-",
      });
    }
    console.table(rows);

    title("A5.4 — Comunidade de assuntos: quais andam juntos");
    console.table(await topicPairs(driver));
  } finally {
    await driver.close();
  }
}

if (isMain(import.meta.url)) runCli(main);
