// Tratamento de erros do projeto.
//
// AppError  -> erro "esperado" do nosso sistema (entrada inválida, senha errada, conta bloqueada...),
//              com um código fixo (para o programa decidir o que fazer) e uma mensagem em português.
// explainError -> transforma QUALQUER erro (nosso, do MongoDB, do Redis, de rede) numa frase que dá
//                 para entender e diz o que fazer.
// runCli    -> roda um comando de terminal com try/catch: se algo der errado, mostra a explicação
//              e termina com código de saída 1 (sinal de falha para quem chamou).

export class AppError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
  }
}

// Lê o "errInfo" que o MongoDB devolve quando um documento não passa no $jsonSchema
// e lista quais campos falharam.
export function describeValidationFailure(errInfo) {
  const problems = [];

  function walk(node, path) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, path));
      return;
    }
    if (node.missingProperties) {
      for (const field of node.missingProperties) problems.push(`${path}${field}: campo obrigatório faltando`);
    }
    if (node.additionalProperties) {
      for (const field of node.additionalProperties) problems.push(`${path}${field}: campo não permitido`);
    }
    if (node.propertyName && node.details) {
      for (const detail of node.details) {
        if (detail.reason && !detail.details && !detail.propertiesNotSatisfied) {
          problems.push(`${path}${node.propertyName}: ${detail.reason} (operador ${detail.operatorName})`);
        }
      }
      walk(node.details, `${path}${node.propertyName}.`);
      return;
    }
    for (const value of Object.values(node)) walk(value, path);
  }

  walk(errInfo?.details, "");
  return problems.length > 0 ? problems : ["o documento não segue as regras da coleção"];
}

export function explainError(error) {
  if (error instanceof AppError) {
    return error.details?.hint ? `${error.message}\n   Dica: ${error.details.hint}` : error.message;
  }

  const message = String(error?.message ?? error);

  // ----- MongoDB -----
  if (error?.code === 121) {
    const problems = describeValidationFailure(error.errInfo);
    return `O MongoDB recusou o documento (validação $jsonSchema):\n   - ${problems.join("\n   - ")}`;
  }
  if (error?.code === 11000) {
    const key = error.keyValue ? JSON.stringify(error.keyValue) : "a chave única";
    return `Já existe um registro com ${key}. Esse valor precisa ser único.`;
  }
  if (/querySrv|ENOTFOUND|EAI_AGAIN/.test(message) && /mongodb/.test(message)) {
    return "Não consegui encontrar o endereço do MongoDB Atlas (DNS). Confira a internet/VPN e a connection string no .env.";
  }
  if (/bad auth|Authentication failed/i.test(message)) {
    return "O MongoDB Atlas recusou o usuário ou a senha. Confira MONGODB_URI no .env (senha sem <db_password>).";
  }
  if (/tlsv1 alert internal error|SSL alert number 80/i.test(message)) {
    return "O MongoDB Atlas recusou a conexão: o IP desta máquina não está liberado. No Atlas: SECURITY -> Network Access -> Add Current IP Address.";
  }
  if (error?.name === "MongoServerSelectionError" || /Server selection timed out/i.test(message)) {
    return "Não consegui conectar no MongoDB Atlas a tempo. Confira se o seu IP está liberado em Network Access e se a internet está ok.";
  }
  if (error?.name === "MongoParseError" || /Invalid scheme|Protocol and host list/i.test(message)) {
    return "A MONGODB_URI do .env está em formato inválido. Ela deve começar com mongodb+srv://";
  }

  // ----- Redis -----
  if (/WRONGPASS|NOAUTH|invalid username-password/i.test(message)) {
    return "O Redis recusou a senha. Confira REDIS_URL no .env.";
  }
  if (/unknown command .?(BF|CMS)\./i.test(message)) {
    return "Este Redis não tem Bloom Filter / Count-min sketch. Use um banco Redis Cloud (Redis 8 / Redis Stack).";
  }
  if (/ECONNREFUSED|ETIMEDOUT|ECONNRESET|Connection timeout|Socket closed|The client is closed/i.test(message)) {
    return `Não consegui falar com o servidor (${message}). Confira a internet e a URL no .env.`;
  }

  return `Erro inesperado: ${message}`;
}

export async function runCli(main) {
  try {
    await main();
  } catch (error) {
    console.error(`\n❌ ${explainError(error)}`);
    if (process.env.DEBUG) console.error(error);
    process.exitCode = 1;
  }
}
