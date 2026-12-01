# Tratamento de erros

Código: [`src/errors.js`](../src/errors.js).

## Como funciona

1. **`AppError`**: erros **esperados** do sistema (senha errada, mês inválido, conta bloqueada…). Cada um tem:
   - um **código fixo** (ex.: `ACCOUNT_LOCKED`), que o programa usa para decidir o que fazer;
   - uma **mensagem em português**;
   - às vezes uma **dica**.
2. **`explainError(erro)`**: recebe **qualquer** erro (nosso, do MongoDB, do Redis ou da rede) e devolve uma frase que explica o problema e o que fazer.
3. **`runCli(main)`**: todo comando (`setup`, `a2`, `a3`) roda dentro de um `try/catch`. Se der erro:
   - mostra `❌` e a explicação;
   - termina com **código de saída 1**, o sinal de "falhou" para o terminal e para scripts;
   - com `DEBUG=1` mostra também o erro técnico completo.
4. Todo comando fecha as conexões num `finally`, mesmo quando dá erro.
5. As conexões têm **tempo limite**: MongoDB 10 s, Redis 5 s e no máximo 3 tentativas de reconexão. O programa não fica travado para sempre.

## Erros de configuração e conexão

| Situação | Mensagem |
|---|---|
| `MONGODB_URI` ou `REDIS_URL` faltando no `.env` | "… não configurada no arquivo .env", com o formato esperado |
| URI do MongoDB mal escrita | "A MONGODB_URI está em formato inválido…" |
| DNS da rede bloqueando o Atlas | "Não consegui encontrar o endereço do MongoDB Atlas (DNS)…". O código também usa DNS públicos para evitar isso. |
| IP não liberado no Atlas (erro TLS "alert 80") | "O IP desta máquina não está liberado. Network Access → Add Current IP Address" |
| Usuário ou senha do Atlas errados | "O MongoDB Atlas recusou o usuário ou a senha…" |
| Atlas não responde em 10 s | "Não consegui conectar no MongoDB Atlas a tempo…" |
| Senha do Redis errada | "O Redis recusou a senha…" |
| Redis sem Bloom/CMS | "Este Redis não tem Bloom Filter / Count-min sketch…" |
| Redis fora do ar / timeout | "Não consegui falar com o servidor…" |

## Erros de dados (MongoDB)

| Situação | Mensagem |
|---|---|
| Documento fora do `$jsonSchema` (código **121**) | Lista **quais campos** falharam e por quê. Ex.: `taxId: regular expression did not match (operador pattern)` e `users: array did not match specified length (operador minItems)` |
| Valor duplicado em índice único (código **11000**) | "Já existe um registro com {chave}. Esse valor precisa ser único." |
| Fatura de plano sem `planName` | Recusada pelo validador (`anyOf`) |
| Consumo com unidade que não combina com o tipo | Recusado pelo validador (`$or` / `$expr`) |

## Erros de entrada (A2)

| Situação | Mensagem |
|---|---|
| `--mes=2026-13` ou `--mes=outubro` | `Mês inválido… Use o formato AAAA-MM` |
| Opção desconhecida | "Opção desconhecida…", com as opções válidas |
| Mês sem dados | "Nenhum consumo encontrado em …" (não é erro, só aviso) |
| Banco vazio | "A coleção usage está vazia. Rode npm run setup" |

## Erros de login (A3)

| Código | Quando | O que o usuário vê |
|---|---|---|
| `INVALID_EMAIL` | E-mail sem formato válido | "E-mail em formato inválido" |
| `INVALID_INPUT` | Senha vazia | "Informe a senha." |
| `INVALID_CREDENTIALS` | E-mail não existe **ou** senha errada | "E-mail ou senha incorretos." — a **mesma** mensagem nos dois casos, para não revelar quais e-mails existem |
| `ACCOUNT_LOCKED` | 5 senhas erradas em 15 min | "Conta bloqueada… tente de novo em X min" |
| `BROKERAGE_INACTIVE` | Corretora suspensa ou cancelada | "A corretora … está suspended" |
| `WEAK_PASSWORD` | Nova senha com menos de 8 caracteres | "A nova senha precisa ter pelo menos 8 caracteres" |
| `USER_NOT_FOUND` | Troca de senha de e-mail inexistente | "Usuário … não encontrado" |
| Redis cai no meio do login | (aviso) | "Redis indisponível… seguindo sem cache, direto pelo MongoDB". O login continua. |
| Estatística não grava | (aviso) | "estatística não gravada". O login **não** falha por causa disso. |

## Testes que comprovam

`npm test` confere, entre outros:
- o erro 121 dizendo os campos `taxId` e `users`;
- o erro 11000 com "Já existe";
- mês inválido;
- senha errada, e-mail inválido e senha vazia;
- bloqueio depois de 5 erros;
- troca de senha fraca;
- o login funcionando sem Redis.
