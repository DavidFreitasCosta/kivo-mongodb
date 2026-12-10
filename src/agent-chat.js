// Agente de IA: conversa com o corretor, guarda a memória no Neo4j e usa o Redis como cache.
//   npm run agent                  -> continua a última conversa
//   npm run agent -- --sem-redis   -> sem cache
import { createHash } from "node:crypto";
import { createInterface } from "node:readline/promises";
import Anthropic from "@anthropic-ai/sdk";
import { connectMongo, connectNeo4j, connectRedis, cypher, run } from "./config.js";
import { lastConversation, recentMessages, saveMessage, simplify, startConversation } from "./graph.js";
import { recommendTopics } from "./graph-analysis.js";
import { countEvent, day, login } from "./login-stats.js";
import { DEMO_PASSWORD } from "./seed-data.js";

const EMAIL = "ana@horizonte.example"; // troque aqui para entrar como outro usuário
const MODEL = "claude-opus-5-5";

const INSTRUCTIONS = `Você é o agente de IA do Kivo e ajuda corretores de seguros.
Responda em português, em até 3 frases, dizendo o próximo passo.
Se uma seguradora estiver com status "error" ou "disconnected", avise que a consulta automática não funciona.
Não invente número de apólice, valor ou data.`;

// ============ Contexto: o que o grafo sabe desta conversa ============
async function readContext(driver, conversationId, brokerageId) {
  const mentions = await cypher(driver,
    `MATCH (:Conversation {id: $conversationId})-[:HAS_MESSAGE]->()-[:MENTIONS]->(n)
     RETURN DISTINCT labels(n)[0] AS type, n.name AS name ORDER BY name`, { conversationId });
  const insurers = await cypher(driver,
    `MATCH (:Conversation {id: $conversationId})-[:HAS_MESSAGE]->()-[:MENTIONS]->(i:Insurer)
     MATCH (:Brokerage {id: $brokerageId})-[w:WORKS_WITH]->(i)
     RETURN DISTINCT i.name AS name, w.status AS status ORDER BY name`, { conversationId, brokerageId });
  const past = await cypher(driver,
    `MATCH (c:Conversation {id: $conversationId})-[:ABOUT]->(:Customer)<-[:ABOUT]-(old:Conversation)
     MATCH (old)-[:HAS_MESSAGE]->()-[:MENTIONS]->(t:Topic)
     WHERE old <> c
     RETURN DISTINCT t.name AS name ORDER BY name`, { conversationId });

  return {
    clientes: mentions.filter((m) => m.type === "Customer").map((m) => m.name),
    assuntos: mentions.filter((m) => m.type === "Topic").map((m) => m.name),
    seguradoras: insurers.map((i) => `${i.name} (${i.status})`),
    assuntosAntigos: past.map((t) => t.name),
    sugestoes: await recommendTopics(driver, conversationId),
  };
}

// O contexto fica 10 minutos no Redis. Se a mensagem citou algo, busca de novo no Neo4j.
async function getContext(driver, redis, conversationId, brokerageId, mentionedSomething) {
  const key = `kivo:agent:facts:${conversationId}`;
  const saved = redis && !mentionedSomething && (await redis.get(key));
  if (saved) return JSON.parse(saved);

  const context = await readContext(driver, conversationId, brokerageId);
  if (redis) await redis.set(key, JSON.stringify(context), { EX: 10 * 60 });
  return context;
}

// ============ Resposta ============
// Com a chave da Anthropic: quem responde é o Claude
async function askClaude(context, messages) {
  const history = messages.map((m) => ({ role: m.role === "agent" ? "assistant" : "user", content: m.text }));
  if (history[0].role === "assistant") history.shift(); // a conversa precisa começar pelo usuário

  const response = await new Anthropic().beta.messages.create({
    model: MODEL,
    max_tokens: 2000,
    output_config: { effort: "low" }, // respostas rápidas
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default", // se o modelo recusar, a API tenta outro
    system: `${INSTRUCTIONS}\n\nContexto: ${JSON.stringify(context)}`,
    messages: history,
  });
  const text = response.content.filter((block) => block.type === "text").map((block) => block.text).join("");
  return {
    text: text || "Não consigo responder a isso. Pode reformular?",
    tokens: response.usage.input_tokens + response.usage.output_tokens,
  };
}

// Sem a chave: monta uma resposta pronta com o que veio do grafo
function simulatedAnswer(context) {
  let text = "Entendi.";
  if (context.clientes.length) text += ` Cliente: ${context.clientes.join(", ")}.`;
  if (context.assuntos.length) text += ` Assunto: ${context.assuntos.join(", ")}.`;
  if (context.seguradoras.length) text += ` Seguradora: ${context.seguradoras.join(", ")}.`;
  if (context.assuntosAntigos.length) text += ` Já falamos antes sobre: ${context.assuntosAntigos.join(", ")}.`;
  if (context.sugestoes.length) text += ` Sugestão: ${context.sugestoes[0]}.`;
  return { text, tokens: Math.ceil(text.length / 4) }; // 1 token = mais ou menos 4 letras
}

// ============ O caminho de cada mensagem ============
async function answer(driver, redis, user, conversationId, question) {
  // 1. Salva a pergunta no Neo4j
  const mentions = await saveMessage(driver, conversationId, user.brokerageId, "broker", question);

  // 2. Busca o contexto
  const context = await getContext(driver, redis, conversationId, user.brokerageId, mentions.length > 0);

  // 3. A mesma pergunta com o mesmo contexto já foi respondida? Usa o cache, e não gasta tokens.
  const hash = createHash("sha256").update(JSON.stringify([user.brokerageId, context, simplify(question)])).digest("hex");
  const answerKey = `kivo:agent:answer:${hash}`;
  let text = redis && (await redis.get(answerKey));
  let source = "cache Redis";
  let tokens = 0;

  // 4. Se não foi, gera a resposta e guarda por 1 hora
  if (!text) {
    const useClaude = Boolean(process.env.ANTHROPIC_API_KEY);
    source = useClaude ? "Claude" : "simulada";
    ({ text, tokens } = useClaude
      ? await askClaude(context, await recentMessages(driver, conversationId))
      : simulatedAnswer(context));
    if (redis) await redis.set(answerKey, text, { EX: 60 * 60 });
  }

  // 5. Salva a resposta no Neo4j
  await saveMessage(driver, conversationId, user.brokerageId, "agent", text);

  // 6. Conta os tokens e os assuntos do dia
  if (redis) {
    const tokensKey = `kivo:agent:tokens:${user.brokerageId}:${day()}`;
    await redis.incrBy(tokensKey, tokens);
    await redis.expire(tokensKey, 40 * 24 * 60 * 60); // guarda por 40 dias
    await countEvent(redis, "mensagem_agente");
    for (const m of mentions) if (m.type === "Topic") await countEvent(redis, `assunto_${m.name}`);
  }
  console.log(`🤖 ${text}\n   [resposta: ${source}, ${tokens} tokens]\n`);
}

async function main() {
  const db = await connectMongo();
  const redis = await connectRedis();
  const driver = await connectNeo4j();

  const { user } = await login(db, redis, EMAIL, DEMO_PASSWORD);
  console.log(`Olá, ${user.name} (${user.brokerageName})`);

  // Continua a última conversa ou começa uma nova
  let conversationId = (await lastConversation(driver, user.userId)) ?? (await startConversation(driver, user.userId));
  for (const m of await recentMessages(driver, conversationId)) {
    console.log(`${m.role === "agent" ? "🤖" : "🧑"} ${m.text}`);
  }

  console.log("\nEscreva sua mensagem. Comandos: /contexto, /nova, /sair\n");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  while (true) {
    const question = (await terminal.question("🧑 ")).trim();
    if (question === "/sair") break;
    if (question === "/nova") {
      conversationId = await startConversation(driver, user.userId);
      console.log("Nova conversa.\n");
    } else if (question === "/contexto") {
      console.log(await readContext(driver, conversationId, user.brokerageId));
    } else if (question) {
      await answer(driver, redis, user, conversationId, question);
    }
  }
  terminal.close();
}

run(import.meta.url, main);
