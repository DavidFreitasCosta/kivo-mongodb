// A4 — The Kivo graph in Neo4j.
//
//   npm run graph:setup            -> creates the graph from MongoDB (+ sample conversations); keeps what exists
//   npm run graph:setup -- --reset -> deletes the Kivo graph and creates everything again
//
// Why a graph: the AI agent needs CONTEXT. "Who is this customer? Which insurer? What did we already
// talk about?" are questions about CONNECTIONS, and connections are what a graph database is made for.
//
// Vertices (labels)                          Relationships
//   Brokerage  corretora                       (User)-[:WORKS_AT]->(Brokerage)
//   User       corretor/atendente              (Customer)-[:CLIENT_OF]->(Brokerage)
//   Customer   cliente final                   (Brokerage)-[:WORKS_WITH {status}]->(Insurer)
//   Insurer    seguradora                      (User)-[:STARTED]->(Conversation)
//   Topic      assunto (boleto, sinistro...)   (Conversation)-[:HAS_MESSAGE]->(Message)
//   Conversation  conversa com o agente        (Message)-[:NEXT]->(Message)       ordem das mensagens
//   Message    uma mensagem                    (Message)-[:MENTIONS]->(Topic | Insurer | Customer)
//                                              (Conversation)-[:ABOUT]->(Customer)
import { randomUUID } from "node:crypto";
import { AppError, connectMongo, connectNeo4j, isMain, runCli, title } from "./config.js";

export const LABELS = ["Brokerage", "User", "Customer", "Insurer", "Topic", "Conversation", "Message"];

// Topics the agent recognizes, with the words that point to each one (without accents, lower case)
export const TOPICS = {
  boleto: { label: "2ª via de boleto", words: ["boleto", "2a via", "segunda via", "pagamento", "fatura", "parcela"] },
  sinistro: { label: "Sinistro", words: ["sinistro", "batida", "bateu", "acidente", "colisao", "roubo", "furto"] },
  guincho: { label: "Guincho / assistência", words: ["guincho", "reboque", "pane", "assistencia", "pneu"] },
  apolice: { label: "Apólice e coberturas", words: ["apolice", "cobertura", "franquia", "segurado"] },
  renovacao: { label: "Renovação", words: ["renovacao", "renovar", "vencimento", "vence", "vencer"] },
  cotacao: { label: "Cotação", words: ["cotacao", "cotar", "orcamento", "seguro novo", "simulacao"] },
};

// "Sinistro da Joâo" -> "sinistro da joao" (so the word search ignores accents and case)
export const normalizeText = (text) => String(text ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

// ============================================================================================
// Graph structure
// ============================================================================================

// Unique id per label (also creates the index used by every MATCH ... {id: ...})
export async function createConstraints(driver) {
  for (const label of LABELS) {
    const key = label === "Insurer" || label === "Topic" ? "name" : "id";
    await driver.executeQuery(`CREATE CONSTRAINT ${label.toLowerCase()}_${key} IF NOT EXISTS FOR (n:${label}) REQUIRE n.${key} IS UNIQUE`);
  }
}

export async function resetGraph(driver) {
  await driver.executeQuery(`MATCH (n) WHERE any(label IN labels(n) WHERE label IN $labels) DETACH DELETE n`, { labels: LABELS });
}

// Reads brokerages and customers from MongoDB and writes them as nodes + relationships.
// MERGE = "create if it does not exist yet", so running it twice does not duplicate anything.
export async function importFromMongo(driver, db) {
  const brokerages = await db.collection("brokerages").find({}, { projection: { tradeName: 1, users: 1, insurers: 1 } }).toArray();
  const customers = await db.collection("customers").find({}, { projection: { brokerageId: 1, name: 1, whatsappNumber: 1 } }).toArray();

  await driver.executeQuery(
    `UNWIND $topics AS topic MERGE (t:Topic {name: topic.name}) SET t.label = topic.label`,
    { topics: Object.entries(TOPICS).map(([name, { label }]) => ({ name, label })) }
  );

  for (const brokerage of brokerages) {
    await driver.executeQuery(
      `MERGE (b:Brokerage {id: $id}) SET b.name = $name
       WITH b
       UNWIND $users AS member
         MERGE (u:User {id: member.id}) SET u.name = member.name, u.email = member.email, u.role = member.role
         MERGE (u)-[:WORKS_AT]->(b)`,
      {
        id: brokerage._id.toHexString(),
        name: brokerage.tradeName,
        users: brokerage.users.map((u) => ({ id: u.userId.toHexString(), name: u.name, email: u.email, role: u.role })),
      }
    );
    await driver.executeQuery(
      `MATCH (b:Brokerage {id: $id})
       UNWIND $insurers AS insurer
         MERGE (i:Insurer {name: insurer.name})
         MERGE (b)-[r:WORKS_WITH]->(i) SET r.status = insurer.status`,
      { id: brokerage._id.toHexString(), insurers: brokerage.insurers.map((i) => ({ name: i.insurerName, status: i.status })) }
    );
  }

  await driver.executeQuery(
    `UNWIND $customers AS customer
       MATCH (b:Brokerage {id: customer.brokerageId})
       MERGE (c:Customer {id: customer.id}) SET c.name = customer.name, c.whatsapp = customer.whatsapp
       MERGE (c)-[:CLIENT_OF]->(b)`,
    {
      customers: customers.map((c) => ({
        id: c._id.toHexString(), brokerageId: c.brokerageId.toHexString(), name: c.name, whatsapp: c.whatsappNumber,
      })),
    }
  );
  return { brokerages: brokerages.length, customers: customers.length };
}

// ============================================================================================
// Conversations (used by the AI agent: npm run agent)
// ============================================================================================

// Creates a conversation started by a user (corretor)
export async function startConversation(driver, userId) {
  const id = randomUUID();
  await driver.executeQuery(
    `MATCH (u:User {id: $userId})
     CREATE (u)-[:STARTED]->(:Conversation {id: $id, startedAt: datetime(), messageCount: 0})`,
    { userId, id }
  );
  return id;
}

// The user's most recent conversation (to continue where it stopped)
export async function lastConversation(driver, userId) {
  const { records } = await driver.executeQuery(
    `MATCH (:User {id: $userId})-[:STARTED]->(c:Conversation)
     RETURN c.id AS id ORDER BY c.startedAt DESC LIMIT 1`,
    { userId }
  );
  return records[0]?.get("id") ?? null;
}

// Which topics, insurers and customers (of this brokerage) a message talks about
export async function detectMentions(driver, brokerageId, text) {
  const normalized = normalizeText(text);
  const topics = Object.entries(TOPICS)
    .filter(([, { words }]) => words.some((word) => normalized.includes(word)))
    .map(([name]) => name);

  const { records } = await driver.executeQuery(
    `MATCH (b:Brokerage {id: $brokerageId})
     OPTIONAL MATCH (b)-[:WORKS_WITH]->(i:Insurer)
     WITH b, collect(i.name) AS insurers
     OPTIONAL MATCH (c:Customer)-[:CLIENT_OF]->(b)
     RETURN insurers, collect({id: c.id, name: c.name, whatsapp: c.whatsapp}) AS customers`,
    { brokerageId }
  );
  const row = records[0];
  const insurers = (row?.get("insurers") ?? []).filter((name) => normalized.includes(normalizeText(name.split(" ")[0])));
  // a customer is mentioned by WhatsApp number or by first name
  const digits = normalized.replace(/\D/g, "");
  const customers = (row?.get("customers") ?? [])
    .filter((c) => c.id)
    .filter((c) => (digits.length >= 8 && c.whatsapp.replace(/\D/g, "").includes(digits.slice(-8))) ||
      new RegExp(`\\b${normalizeText(c.name.split(" ")[0])}\\b`).test(normalized))
    .map((c) => c.id);
  return { topics, insurers, customers };
}

// Saves one message at the end of the conversation and links it to what it mentions.
// role: "broker" (o corretor escreveu) or "agent" (a IA respondeu)
export async function saveMessage(driver, { conversationId, brokerageId, role, text }) {
  const mentions = await detectMentions(driver, brokerageId, text);
  const session = driver.session();
  try {
    // One transaction: either everything is saved or nothing is
    return await session.executeWrite(async (tx) => {
      const result = await tx.run(
        `MATCH (c:Conversation {id: $conversationId})
         SET c.messageCount = c.messageCount + 1, c.updatedAt = datetime()
         CREATE (c)-[:HAS_MESSAGE]->(m:Message {id: randomUUID(), seq: c.messageCount, role: $role, text: $text, at: datetime()})
         WITH c, m
         OPTIONAL MATCH (c)-[:HAS_MESSAGE]->(previous:Message {seq: m.seq - 1})
         FOREACH (ignored IN CASE WHEN previous IS NULL THEN [] ELSE [1] END | CREATE (previous)-[:NEXT]->(m))
         RETURN m.id AS id, m.seq AS seq`,
        { conversationId, role, text }
      );
      if (result.records.length === 0) throw new AppError("CONVERSATION_NOT_FOUND", `Conversa ${conversationId} não existe no Neo4j.`);
      const messageId = result.records[0].get("id");
      await tx.run(`MATCH (m:Message {id: $messageId}) UNWIND $topics AS name MATCH (t:Topic {name: name}) MERGE (m)-[:MENTIONS]->(t)`, { messageId, topics: mentions.topics });
      await tx.run(`MATCH (m:Message {id: $messageId}) UNWIND $insurers AS name MATCH (i:Insurer {name: name}) MERGE (m)-[:MENTIONS]->(i)`, { messageId, insurers: mentions.insurers });
      await tx.run(
        `MATCH (m:Message {id: $messageId}), (c:Conversation {id: $conversationId})
         UNWIND $customers AS customerId MATCH (cu:Customer {id: customerId})
         MERGE (m)-[:MENTIONS]->(cu) MERGE (c)-[:ABOUT]->(cu)`,
        { messageId, conversationId, customers: mentions.customers }
      );
      return { messageId, seq: result.records[0].get("seq"), mentions };
    });
  } finally {
    await session.close();
  }
}

// The last messages of the conversation, in order (oldest first)
export async function recentMessages(driver, conversationId, limit = 10) {
  const { records } = await driver.executeQuery(
    `MATCH (:Conversation {id: $conversationId})-[:HAS_MESSAGE]->(m:Message)
     RETURN m.role AS role, m.text AS text, m.seq AS seq ORDER BY m.seq DESC LIMIT toInteger($limit)`,
    { conversationId, limit }
  );
  return records.map((r) => r.toObject()).reverse();
}

// Facts the graph knows about this conversation: customer, topics, insurers and earlier conversations
// about the same customer (that is the "memory" the agent did not see in this chat)
export async function conversationFacts(driver, conversationId) {
  const { records } = await driver.executeQuery(
    `MATCH (u:User)-[:STARTED]->(c:Conversation {id: $conversationId}), (u)-[:WORKS_AT]->(b:Brokerage)
     OPTIONAL MATCH (c)-[:HAS_MESSAGE]->(:Message)-[:MENTIONS]->(t:Topic)
     WITH u, b, c, collect(DISTINCT t.label) AS topics
     OPTIONAL MATCH (c)-[:HAS_MESSAGE]->(:Message)-[:MENTIONS]->(i:Insurer)
     OPTIONAL MATCH (b)-[w:WORKS_WITH]->(i)
     WITH u, b, c, topics, collect(DISTINCT i.name + " (" + coalesce(w.status, "?") + ")") AS insurers
     OPTIONAL MATCH (c)-[:ABOUT]->(cu:Customer)
     OPTIONAL MATCH (cu)<-[:ABOUT]-(old:Conversation)-[:HAS_MESSAGE]->(:Message)-[:MENTIONS]->(oldTopic:Topic)
       WHERE old <> c
     WITH u, b, topics, insurers, cu, collect(DISTINCT oldTopic.label) AS history
     RETURN u.name AS user, b.name AS brokerage, topics, insurers,
            collect(DISTINCT CASE WHEN cu IS NULL THEN null ELSE {name: cu.name, whatsapp: cu.whatsapp, pastTopics: history} END) AS customers`,
    { conversationId }
  );
  return records[0]?.toObject() ?? null;
}

// ============================================================================================
// Sample conversations (so A5 has data to analyze)
// ============================================================================================
const SAMPLE_CONVERSATIONS = [
  { email: "ana@horizonte.example", messages: [
    ["broker", "O João (+5534988881111) pediu a 2ª via do boleto da Porto Seguro."],
    ["agent", "Certo! Vou gerar a 2ª via do boleto da Porto Seguro para o João e mando no WhatsApp dele."],
    ["broker", "Ele também quer saber da renovação, a apólice vence mês que vem."],
    ["agent", "Anotado: renovação da apólice do João. Posso pedir a cotação de renovação na Porto Seguro."],
  ] },
  { email: "bruno@horizonte.example", messages: [
    ["broker", "A Maria bateu o carro ontem, precisa abrir sinistro na Allianz."],
    ["agent", "Vou orientar a Maria a abrir o sinistro na Allianz e acompanhar o status."],
    ["broker", "Ela também precisa de guincho agora."],
    ["agent", "Acionando a assistência 24h: guincho para a Maria."],
  ] },
  { email: "carla@horizonte.example", messages: [
    ["broker", "O João quer cotação de seguro novo para a casa."],
    ["agent", "Vou montar a cotação residencial para o João."],
  ] },
  { email: "diego@cerrado.example", messages: [
    ["broker", "O Pedro quer o boleto da Tokio Marine, mas a integração está com erro."],
    ["agent", "A conexão com a Tokio Marine está com erro. Vou avisar o suporte e mandar o boleto manualmente."],
    ["broker", "E o sinistro do Pedro, já saiu?"],
    ["agent", "Sem integração com a Tokio Marine não consigo ver o sinistro agora; abro um chamado."],
  ] },
  { email: "fabiana@ipe.example", messages: [
    ["broker", "A Fernanda quer saber a franquia e as coberturas da apólice da Bradesco Seguros."],
    ["agent", "Vou consultar a apólice da Fernanda na Bradesco Seguros e explico a franquia."],
  ] },
  { email: "eduardo@ipe.example", messages: [
    ["broker", "O Lucas precisa da 2ª via do boleto da SulAmerica."],
    ["agent", "A SulAmerica está desconectada; vou reconectar e envio o boleto do Lucas."],
    ["broker", "Ele também quer renovar e fazer uma cotação nova."],
    ["agent", "Certo: renovação e cotação para o Lucas."],
  ] },
];

export async function createSampleConversations(driver) {
  let total = 0;
  for (const sample of SAMPLE_CONVERSATIONS) {
    const { records } = await driver.executeQuery(
      `MATCH (u:User {email: $email})-[:WORKS_AT]->(b:Brokerage) RETURN u.id AS userId, b.id AS brokerageId`,
      { email: sample.email }
    );
    if (records.length === 0) continue;
    const { userId, brokerageId } = records[0].toObject();
    const conversationId = await startConversation(driver, userId);
    for (const [role, text] of sample.messages) await saveMessage(driver, { conversationId, brokerageId, role, text });
    total++;
  }
  return total;
}

// How many nodes and relationships of each type exist (to show A4 has >= 2 of each)
export async function graphSummary(driver) {
  const nodes = await driver.executeQuery(
    `MATCH (n) WHERE any(l IN labels(n) WHERE l IN $labels) RETURN labels(n)[0] AS tipo, count(*) AS total ORDER BY total DESC`,
    { labels: LABELS }
  );
  const relationships = await driver.executeQuery(`MATCH ()-[r]->() RETURN type(r) AS tipo, count(*) AS total ORDER BY total DESC`);
  return { nodes: nodes.records.map((r) => r.toObject()), relationships: relationships.records.map((r) => r.toObject()) };
}

// ============================================================================================
// Terminal (npm run graph:setup)
// ============================================================================================
async function main() {
  const unknown = process.argv.slice(2).filter((arg) => arg !== "--reset");
  if (unknown.length > 0) throw new AppError("INVALID_ARGUMENT", `Opção desconhecida: ${unknown.join(" ")}`, { hint: "Use npm run graph:setup ou npm run graph:setup -- --reset" });
  const reset = process.argv.includes("--reset");

  const driver = await connectNeo4j();
  const mongo = await connectMongo();
  try {
    title(`Montando o grafo do Kivo no Neo4j${reset ? " (reset)" : ""}`);
    if (reset) {
      await resetGraph(driver);
      console.log("  grafo antigo apagado");
    }
    await createConstraints(driver);
    const imported = await importFromMongo(driver, mongo.db());
    console.log(`  importado do MongoDB: ${imported.brokerages} corretoras (com usuários e seguradoras) e ${imported.customers} clientes`);

    const { records } = await driver.executeQuery(`MATCH (c:Conversation) RETURN count(c) AS total`);
    if (records[0].get("total") === 0) {
      console.log(`  conversas de exemplo criadas: ${await createSampleConversations(driver)}`);
    } else {
      console.log("  já existem conversas: os exemplos não foram criados de novo (use --reset para recriar)");
    }

    const summary = await graphSummary(driver);
    console.log("\nVértices (nós) por tipo:");
    console.table(summary.nodes);
    console.log("Relacionamentos por tipo:");
    console.table(summary.relationships);
    console.log("Pronto! No Neo4j Browser/Explore rode: MATCH p=(:User)-[:STARTED]->(:Conversation)-[:HAS_MESSAGE]->(:Message)-[:MENTIONS]->() RETURN p LIMIT 50");
  } finally {
    await mongo.close();
    await driver.close();
  }
}

if (isMain(import.meta.url)) runCli(main);
