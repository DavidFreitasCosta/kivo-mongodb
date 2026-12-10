// A4 — Neo4j: o grafo das conversas do agente de IA.
//   npm run graph:setup              -> cria o grafo a partir do MongoDB
//   npm run graph:setup -- --reset   -> apaga o grafo e cria de novo
//
// Vértices: Brokerage (corretora), User (corretor), Customer (cliente), Insurer (seguradora),
//           Topic (assunto), Conversation (conversa), Message (mensagem)
// Relações: (User)-[:WORKS_AT]->(Brokerage)            (Customer)-[:CLIENT_OF]->(Brokerage)
//           (Brokerage)-[:WORKS_WITH]->(Insurer)       (User)-[:STARTED]->(Conversation)
//           (Conversation)-[:HAS_MESSAGE]->(Message)   (Message)-[:NEXT]->(Message)
//           (Message)-[:MENTIONS]->(Topic, Insurer ou Customer)
//           (Conversation)-[:ABOUT]->(Customer)
import { connectMongo, connectNeo4j, cypher, run } from "./config.js";

// Assuntos e as palavras que indicam cada um
const TOPICS = {
  "2ª via de boleto": ["boleto", "2a via", "segunda via", "pagamento", "fatura", "parcela"],
  "Sinistro": ["sinistro", "batida", "bateu", "acidente", "colisao", "roubo", "furto"],
  "Guincho": ["guincho", "reboque", "pane", "assistencia", "pneu"],
  "Apólice": ["apolice", "cobertura", "franquia", "segurado"],
  "Renovação": ["renovacao", "renovar", "vencimento", "vence", "vencer"],
  "Cotação": ["cotacao", "cotar", "orcamento", "seguro novo", "simulacao"],
};

// Conversas de exemplo: quem abriu e as mensagens (uma do corretor, uma do agente...)
const SAMPLE_CONVERSATIONS = [
  ["ana@horizonte.example",
    "O João pediu a 2ª via do boleto da Porto Seguro.",
    "Vou gerar o boleto da Porto Seguro para o João.",
    "Ele também quer saber da renovação, a apólice vence mês que vem.",
    "Anotado: renovação da apólice do João."],
  ["bruno@horizonte.example",
    "A Maria bateu o carro ontem, precisa abrir sinistro na Allianz.",
    "Vou orientar a Maria a abrir o sinistro na Allianz.",
    "Ela também precisa de guincho agora.",
    "Acionando o guincho para a Maria."],
  ["carla@horizonte.example",
    "O João quer cotação de seguro novo para a casa.",
    "Vou montar a cotação para o João."],
  ["diego@cerrado.example",
    "O Pedro quer o boleto da Tokio Marine.",
    "A Tokio Marine está com erro. Vou mandar o boleto do Pedro manualmente.",
    "E o sinistro do Pedro, já saiu?",
    "Sem a Tokio Marine não consigo ver o sinistro agora."],
  ["fabiana@ipe.example",
    "A Fernanda quer saber a franquia da apólice da Bradesco Seguros.",
    "Vou consultar a apólice da Fernanda na Bradesco Seguros."],
  ["eduardo@ipe.example",
    "O Lucas precisa do boleto da SulAmerica.",
    "A SulAmerica está desconectada. Vou reconectar e enviar o boleto do Lucas.",
    "Ele também quer renovar e fazer uma cotação nova.",
    "Certo: renovação e cotação para o Lucas."],
];

// "João" -> "joao": tira acentos e maiúsculas, para facilitar a busca de palavras
export const simplify = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
const firstWord = (text) => simplify(text).split(" ")[0];

// ============ Montar o grafo ============
// MERGE = "crie, se ainda não existir". Rodar duas vezes não duplica nada.
async function importFromMongo(driver, db) {
  for (const [name, words] of Object.entries(TOPICS)) {
    await cypher(driver, `MERGE (t:Topic {name: $name}) SET t.words = $words`, { name, words });
  }

  for (const brokerage of await db.collection("brokerages").find().toArray()) {
    const brokerageId = brokerage._id.toString();
    await cypher(driver, `MERGE (b:Brokerage {id: $brokerageId}) SET b.name = $name`, { brokerageId, name: brokerage.tradeName });

    for (const user of brokerage.users) {
      await cypher(driver,
        `MATCH (b:Brokerage {id: $brokerageId})
         MERGE (u:User {id: $id}) SET u.name = $name, u.email = $email
         MERGE (u)-[:WORKS_AT]->(b)`,
        { brokerageId, id: user.userId.toString(), name: user.name, email: user.email });
    }

    for (const insurer of brokerage.insurers) {
      await cypher(driver,
        `MATCH (b:Brokerage {id: $brokerageId})
         MERGE (i:Insurer {name: $name}) SET i.words = $words
         MERGE (b)-[w:WORKS_WITH]->(i) SET w.status = $status`,
        { brokerageId, name: insurer.insurerName, words: [firstWord(insurer.insurerName)], status: insurer.status });
    }
  }

  for (const customer of await db.collection("customers").find().toArray()) {
    await cypher(driver,
      `MATCH (b:Brokerage {id: $brokerageId})
       MERGE (c:Customer {id: $id}) SET c.name = $name, c.words = $words
       MERGE (c)-[:CLIENT_OF]->(b)`,
      {
        brokerageId: customer.brokerageId.toString(),
        id: customer._id.toString(),
        name: customer.name,
        words: [firstWord(customer.name), customer.whatsappNumber],
      });
  }
}

async function createSampleConversations(driver) {
  for (const [email, ...texts] of SAMPLE_CONVERSATIONS) {
    const [user] = await cypher(driver,
      `MATCH (u:User {email: $email})-[:WORKS_AT]->(b) RETURN u.id AS userId, b.id AS brokerageId`, { email });
    const conversationId = await startConversation(driver, user.userId);
    for (const [i, text] of texts.entries()) {
      const role = i % 2 === 0 ? "broker" : "agent"; // um fala, o outro responde
      await saveMessage(driver, conversationId, user.brokerageId, role, text);
    }
  }
}

// ============ Conversas (usadas pelo agente de IA) ============
export async function startConversation(driver, userId) {
  const [row] = await cypher(driver,
    `MATCH (u:User {id: $userId})
     CREATE (u)-[:STARTED]->(c:Conversation {id: randomUUID(), startedAt: datetime()})
     RETURN c.id AS id`, { userId });
  if (!row) throw new Error("Usuário não está no grafo. Rode: npm run graph:setup -- --reset");
  return row.id;
}

export async function lastConversation(driver, userId) {
  const [row] = await cypher(driver,
    `MATCH (:User {id: $userId})-[:STARTED]->(c:Conversation)
     RETURN c.id AS id ORDER BY c.startedAt DESC LIMIT 1`, { userId });
  return row?.id;
}

// Salva uma mensagem e devolve a lista do que ela cita (assuntos, seguradoras e clientes)
export async function saveMessage(driver, conversationId, brokerageId, role, text) {
  // 1. Cria a mensagem, com o número dela na conversa (seq)
  const [{ id }] = await cypher(driver,
    `MATCH (c:Conversation {id: $conversationId})
     WITH c, COUNT { (c)-[:HAS_MESSAGE]->() } + 1 AS seq
     CREATE (c)-[:HAS_MESSAGE]->(m:Message {id: randomUUID(), seq: seq, role: $role, text: $text})
     RETURN m.id AS id`, { conversationId, role, text });

  // 2. Liga a mensagem anterior a esta
  await cypher(driver,
    `MATCH (c:Conversation {id: $conversationId})-[:HAS_MESSAGE]->(m:Message {id: $id})
     MATCH (c)-[:HAS_MESSAGE]->(previous:Message {seq: m.seq - 1})
     MERGE (previous)-[:NEXT]->(m)`, { conversationId, id });

  // 3. Liga a mensagem do corretor ao que ela cita. "(n)--(b)" garante que é da mesma corretora.
  const mentions = await cypher(driver,
    `MATCH (m:Message {id: $id, role: "broker"}), (b:Brokerage {id: $brokerageId})
     MATCH (n:Topic|Insurer|Customer)
     WHERE (n:Topic OR (n)--(b)) AND any(word IN n.words WHERE $text CONTAINS word)
     MERGE (m)-[:MENTIONS]->(n)
     RETURN labels(n)[0] AS type, n.name AS name`, { id, brokerageId, text: simplify(text) });

  // 4. Se citou um cliente, a conversa é sobre ele
  await cypher(driver,
    `MATCH (c:Conversation {id: $conversationId}), (:Message {id: $id})-[:MENTIONS]->(customer:Customer)
     MERGE (c)-[:ABOUT]->(customer)`, { conversationId, id });

  return mentions;
}

// As últimas 10 mensagens, da mais antiga para a mais nova
export async function recentMessages(driver, conversationId) {
  const rows = await cypher(driver,
    `MATCH (:Conversation {id: $conversationId})-[:HAS_MESSAGE]->(m)
     RETURN m.role AS role, m.text AS text ORDER BY m.seq DESC LIMIT 10`, { conversationId });
  return rows.reverse();
}

// ============ Comando graph:setup ============
async function main() {
  const driver = await connectNeo4j();
  const db = await connectMongo();

  if (process.argv.includes("--reset")) {
    await cypher(driver, `MATCH (n:Brokerage|User|Customer|Insurer|Topic|Conversation|Message) DETACH DELETE n`);
  }

  await importFromMongo(driver, db);

  const [{ total }] = await cypher(driver, `MATCH (c:Conversation) RETURN count(c) AS total`);
  if (total === 0) await createSampleConversations(driver);

  console.log("Vértices:");
  console.table(await cypher(driver, `MATCH (n) RETURN labels(n)[0] AS tipo, count(*) AS total ORDER BY tipo`));
  console.log("Relações:");
  console.table(await cypher(driver, `MATCH ()-[r]->() RETURN type(r) AS tipo, count(*) AS total ORDER BY tipo`));
}

run(import.meta.url, main);
