// The insurer's AI agent talking with the corretor, with MEMORY in Neo4j and CACHE in Redis.
//
//   npm run agent                                         -> chat in the terminal (logs in as ana@horizonte.example)
//   npm run agent -- --email=bruno@horizonte.example      -> another user (password: --senha=..., default Demo#2026)
//   npm run agent -- --mensagem="E o sinistro dele?"      -> sends ONE message and exits (the conversation continues next time)
//   npm run agent -- --nova                               -> starts a new conversation instead of continuing the last one
//   npm run agent -- --sem-redis                          -> works without Redis (no cache, straight from Neo4j)
//
// What happens with each message:
//   1. login (already done)          -> Redis: kivo:session:<token> (12 h), same login of A3
//   2. save the corretor's message   -> Neo4j: (Conversation)-[:HAS_MESSAGE]->(Message)-[:NEXT]->... + [:MENTIONS]
//   3. build the context             -> Neo4j: last messages + customer, topics, insurers, past conversations
//                                       Redis: kivo:agent:facts:<conversationId> (cache of the slow part, 10 min)
//   4. answer                        -> Redis: kivo:agent:answer:<hash> (same question + same context = cached answer, 1 h)
//                                       otherwise Claude (ANTHROPIC_API_KEY in .env) or a simulated answer
//   5. save the answer               -> Neo4j, as a Message with role "agent"
//   6. count tokens                  -> Redis: kivo:agent:tokens:<brokerageId>:<day> + Count-min sketch of A3
import { createHash } from "node:crypto";
import { createInterface } from "node:readline/promises";
import Anthropic from "@anthropic-ai/sdk";
import { AppError, connectMongo, connectNeo4j, connectRedis, explainError, isMain, requireRedisUrl, runCli, title } from "./config.js";
import { conversationFacts, lastConversation, normalizeText, recentMessages, saveMessage, startConversation, TOPICS } from "./graph.js";
import { recommendTopics } from "./graph-analysis.js";
import { createAuthService, createStatsService, dayKey, SESSION_TTL_SECONDS } from "./login-stats.js";
import { DEMO_PASSWORD } from "./seed-data.js";

export const FACTS_TTL_SECONDS = 10 * 60;
export const ANSWER_TTL_SECONDS = 60 * 60;
export const MODEL = process.env.ANTHROPIC_MODEL?.trim() || "claude-opus-5-5";

const SYSTEM_PROMPT = `Você é o agente de IA do Kivo, que ajuda corretores de seguros no pós-venda
(2ª via de boleto, sinistro, guincho, apólice, renovação, cotação).
Responda em português do Brasil, curto (até 3 frases), dizendo o próximo passo concreto.
Use o CONTEXTO DO GRAFO abaixo: ele traz o cliente, as seguradoras (com o status da integração),
o que já foi conversado antes com esse cliente e uma sugestão de próximo assunto.
Se uma seguradora estiver com status "error" ou "disconnected", avise que a consulta automática não vai funcionar.
Não invente número de apólice, valor ou data.`;

// ============================================================================================
// The agent
// ============================================================================================
export function createAgent({ driver, redis, stats, session, warn = () => {} }) {
  const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;
  const keys = {
    currentConversation: `kivo:agent:conversation:${session.userId}`,
    facts: (conversationId) => `kivo:agent:facts:${conversationId}`,
    answer: (hash) => `kivo:agent:answer:${hash}`,
    tokens: (day) => `kivo:agent:tokens:${session.brokerageId}:${day}`,
  };

  // Same idea as the login: if Redis fails, keep going without it
  async function safeRedis(operation, fallback) {
    if (!redis) return fallback;
    try {
      return await operation(redis);
    } catch (error) {
      warn(`⚠️  Redis falhou (${error.message}); seguindo sem cache.`);
      return fallback;
    }
  }

  // Continue the conversation saved in Redis, or the last one in Neo4j, or start a new one
  async function openConversation({ forceNew = false } = {}) {
    let conversationId = null;
    let source = "nova";
    if (!forceNew) {
      conversationId = await safeRedis((r) => r.get(keys.currentConversation), null);
      if (conversationId) source = "Redis";
      else {
        conversationId = await lastConversation(driver, session.userId);
        if (conversationId) source = "Neo4j";
      }
    }
    if (!conversationId) conversationId = await startConversation(driver, session.userId);
    await safeRedis((r) => r.set(keys.currentConversation, conversationId, { expiration: { type: "EX", value: SESSION_TTL_SECONDS } }), null);
    return { conversationId, source };
  }

  // Context = facts (cached in Redis) + the latest messages (always fresh from Neo4j)
  async function buildContext(conversationId, { factsChanged }) {
    let factsSource = "cache Redis";
    if (factsChanged) await safeRedis((r) => r.del(keys.facts(conversationId)), null); // the message mentioned something new
    let facts = await safeRedis(async (r) => {
      const cached = await r.get(keys.facts(conversationId));
      return cached ? JSON.parse(cached) : null;
    }, null);
    if (!facts) {
      factsSource = "Neo4j";
      facts = {
        ...(await conversationFacts(driver, conversationId)),
        recommendation: await recommendTopics(driver, conversationId),
      };
      await safeRedis((r) => r.set(keys.facts(conversationId), JSON.stringify(facts), { expiration: { type: "EX", value: FACTS_TTL_SECONDS } }), null);
    }
    const messages = await recentMessages(driver, conversationId, 10);
    return { facts, messages, factsSource };
  }

  function contextText(facts) {
    const customers = facts.customers?.length
      ? facts.customers.map((c) => `${c.name} (${c.whatsapp}); já conversamos antes sobre: ${c.pastTopics.join(", ") || "nada"}`).join(" | ")
      : "nenhum cliente identificado ainda";
    return [
      `Corretor: ${facts.user} (${facts.brokerage})`,
      `Cliente: ${customers}`,
      `Assuntos desta conversa: ${facts.topics?.join(", ") || "nenhum"}`,
      `Seguradoras citadas (status da integração): ${facts.insurers?.join(", ") || "nenhuma"}`,
      `Sugestão do grafo (conversas parecidas também falaram de): ${facts.recommendation?.map((r) => r.label).join(", ") || "nada"}`,
    ].join("\n");
  }

  // Answer from Claude
  async function askClaude(facts, messages) {
    // The API needs the history to start with a "user" message
    const history = messages.map((m) => ({ role: m.role === "agent" ? "assistant" : "user", content: m.text }));
    while (history.length > 0 && history[0].role !== "user") history.shift();
    const response = await anthropic.beta.messages.create({
      model: MODEL,
      max_tokens: 1024, // short chat answers
      output_config: { effort: "low" }, // a simple chat does not need deep thinking
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default", // if the model declines, the API retries on a fallback model
      system: `${SYSTEM_PROMPT}\n\nCONTEXTO DO GRAFO:\n${contextText(facts)}`,
      messages: history,
    });
    if (response.stop_reason === "refusal") {
      return { text: "Não consigo responder a isso. Pode reformular?", tokens: response.usage.input_tokens + response.usage.output_tokens };
    }
    const text = response.content.filter((block) => block.type === "text").map((block) => block.text).join("").trim();
    return { text, tokens: response.usage.input_tokens + response.usage.output_tokens };
  }

  // Answer without AI (no key in .env): assembled from the graph context, so the demo works for free
  function simulatedAnswer(facts, lastText) {
    const normalized = normalizeText(lastText);
    const topicsNow = Object.entries(TOPICS).filter(([, t]) => t.words.some((w) => normalized.includes(w))).map(([, t]) => t.label);
    const customer = facts.customers?.[0];
    const parts = [];
    parts.push(customer ? `Entendi, é sobre ${customer.name}.` : "Entendi.");
    if (topicsNow.length) parts.push(`Assunto: ${topicsNow.join(" e ")}.`);
    else if (facts.topics?.length) parts.push(`Continuando o assunto: ${facts.topics.join(", ")}.`);
    const broken = (facts.insurers ?? []).filter((i) => /\((error|disconnected)\)/.test(i));
    if (broken.length) parts.push(`Atenção: ${broken.join(", ")} sem integração, a consulta automática não vai funcionar.`);
    else if (facts.insurers?.length) parts.push(`Vou consultar direto na ${facts.insurers[0].replace(/ \(.*\)$/, "")}.`);
    if (customer?.pastTopics?.length) parts.push(`Lembrando: já falamos com ${customer.name.split(" ")[0]} sobre ${customer.pastTopics.join(", ")}.`);
    if (facts.recommendation?.length) parts.push(`Sugestão: oferecer também ${facts.recommendation[0].label.toLowerCase()}.`);
    const text = parts.join(" ");
    return { text, tokens: Math.ceil((SYSTEM_PROMPT.length + contextText(facts).length + text.length) / 4) }; // ~4 characters per token
  }

  return {
    keys,
    openConversation,
    usesClaude: Boolean(anthropic),

    async send(conversationId, text) {
      const startedAt = performance.now();
      const saved = await saveMessage(driver, { conversationId, brokerageId: session.brokerageId, role: "broker", text });
      const mentionedSomething = Object.values(saved.mentions).some((list) => list.length > 0);
      const { facts, messages, factsSource } = await buildContext(conversationId, { factsChanged: mentionedSomething });

      // Same question with the same context -> same answer: reuse it (saves tokens = money)
      const hash = createHash("sha256").update(JSON.stringify([session.brokerageId, facts, normalizeText(text).trim()])).digest("hex").slice(0, 32);
      let answerSource = "cache Redis";
      let answer = await safeRedis(async (r) => {
        const cached = await r.get(keys.answer(hash));
        return cached ? { text: cached, tokens: 0 } : null;
      }, null);
      if (!answer) {
        answerSource = anthropic ? `Claude (${MODEL})` : "simulada";
        answer = anthropic ? await askClaude(facts, messages) : simulatedAnswer(facts, text);
        await safeRedis((r) => r.set(keys.answer(hash), answer.text, { expiration: { type: "EX", value: ANSWER_TTL_SECONDS } }), null);
      }

      await saveMessage(driver, { conversationId, brokerageId: session.brokerageId, role: "agent", text: answer.text });

      const tokensToday = await safeRedis(async (r) => {
        const total = await r.incrBy(keys.tokens(dayKey()), answer.tokens);
        await r.expire(keys.tokens(dayKey()), 40 * 24 * 3600);
        return total;
      }, null);
      await stats?.recordEvent("agent_message");
      for (const topic of saved.mentions.topics) await stats?.recordEvent(`agent_topic_${topic}`);

      return {
        text: answer.text,
        answerSource,
        factsSource,
        mentions: saved.mentions,
        tokens: answer.tokens,
        tokensToday,
        elapsedMs: Math.round(performance.now() - startedAt),
        facts,
      };
    },
  };
}

// ============================================================================================
// Terminal (npm run agent)
// ============================================================================================
function parseArgs(argv) {
  const args = { email: "ana@horizonte.example", password: DEMO_PASSWORD, message: null, forceNew: false, withoutRedis: false };
  for (const arg of argv) {
    if (arg.startsWith("--email=")) args.email = arg.slice(8);
    else if (arg.startsWith("--senha=")) args.password = arg.slice(8);
    else if (arg.startsWith("--mensagem=")) args.message = arg.slice(11);
    else if (arg === "--nova") args.forceNew = true;
    else if (arg === "--sem-redis") args.withoutRedis = true;
    else throw new AppError("INVALID_ARGUMENT", `Opção desconhecida: ${arg}`, { hint: 'Use --email=..., --senha=..., --mensagem="...", --nova ou --sem-redis' });
  }
  return args;
}

function printAnswer(result) {
  const found = [
    ...result.mentions.topics.map((t) => `assunto ${t}`),
    ...result.mentions.insurers.map((i) => `seguradora ${i}`),
    ...(result.mentions.customers.length ? [`${result.mentions.customers.length} cliente(s)`] : []),
  ];
  console.log(`\n🤖 ${result.text}`);
  console.log(
    `   [grafo: ${found.join(", ") || "nada novo"} | contexto: ${result.factsSource} | resposta: ${result.answerSource}` +
      ` | ${result.tokens} tokens${result.tokensToday !== null ? `, ${result.tokensToday} hoje na corretora` : ""} | ${result.elapsedMs} ms]\n`
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const redisUrl = args.withoutRedis ? null : requireRedisUrl(); // check .env before connecting to anything
  const mongo = await connectMongo();
  let driver = null;
  let redis = null;
  try {
    driver = await connectNeo4j();
    if (redisUrl) redis = await connectRedis(redisUrl);
    const stats = redis ? createStatsService({ redis, warn: console.warn }) : null;
    const auth = createAuthService({ db: mongo.db(), redis, stats, warn: console.warn });

    title("Agente de IA do Kivo — memória no Neo4j, cache no Redis");
    const login = await auth.login(args.email, args.password);
    console.log(`Olá, ${login.user.name} (${login.user.brokerageName}).`);
    console.log(`Sessão: token ${login.token.slice(0, 12)}... guardado ${login.sessionStore === "redis" ? `no Redis (kivo:session:<token>, expira em ${SESSION_TTL_SECONDS / 3600} h)` : "na memória (sem Redis)"}`);

    const agent = createAgent({ driver, redis, stats, session: login.user, warn: console.warn });
    let { conversationId, source } = await agent.openConversation({ forceNew: args.forceNew });
    console.log(`Conversa ${conversationId.slice(0, 8)} (${source === "nova" ? "nova" : `continuando, achada no ${source}`})`);
    console.log(`Respostas: ${agent.usesClaude ? `Claude (${MODEL})` : "simuladas (coloque ANTHROPIC_API_KEY no .env para usar o Claude)"}`);

    // Shows what was already said, so the conversation really "continues"
    const history = await recentMessages(driver, conversationId, 6);
    if (history.length) {
      console.log("\nÚltimas mensagens (lidas do Neo4j):");
      for (const m of history) console.log(`  ${m.role === "agent" ? "🤖" : "🧑"} ${m.text}`);
    }

    if (args.message) {
      console.log(`\n🧑 ${args.message}`);
      printAnswer(await agent.send(conversationId, args.message));
      return;
    }

    console.log("\nEscreva a mensagem e aperte Enter. Comandos: /contexto, /nova, /sair\n");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      for (;;) {
        const text = (await rl.question("🧑 ")).trim();
        if (!text) continue;
        if (text === "/sair") break;
        if (text === "/nova") {
          ({ conversationId } = await agent.openConversation({ forceNew: true }));
          console.log(`Nova conversa ${conversationId.slice(0, 8)}.\n`);
          continue;
        }
        if (text === "/contexto") {
          console.log(JSON.stringify(await conversationFacts(driver, conversationId), null, 2));
          continue;
        }
        try {
          printAnswer(await agent.send(conversationId, text));
        } catch (error) {
          console.log(`❌ ${explainError(error)}`); // one bad message does not end the chat
        }
      }
    } finally {
      rl.close();
    }
  } finally {
    await redis?.close().catch(() => {});
    await driver?.close();
    await mongo.close();
  }
}

if (isMain(import.meta.url)) runCli(main);
