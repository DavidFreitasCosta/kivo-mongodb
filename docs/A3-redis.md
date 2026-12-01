# A3 — Redis: cache de login e estatísticas probabilísticas

Código:
- [`src/auth.js`](../src/auth.js) — login com cache;
- [`src/stats.js`](../src/stats.js) — estatísticas;
- [`src/redis.js`](../src/redis.js) — conexão;
- [`src/a3.js`](../src/a3.js) — demonstração.

```bash
npm run a3               # demonstração completa
npm run a3 -- --sem-redis  # login funcionando sem Redis
```

## O que é o Redis e por que usar

O Redis é um banco que guarda tudo **na memória RAM**. Por isso responde em menos de 1 milissegundo dentro do servidor. Ele não substitui o MongoDB: o MongoDB é o **arquivo oficial** (guarda para sempre), e o Redis é a **mesa de trabalho** (rápido, temporário).

- **Cache:** guardar uma cópia de algo que foi buscado no banco, para a próxima vez ser instantânea.
- **TTL (time to live):** prazo de validade de uma chave. Quando vence, o Redis apaga sozinho.

## Parte 1 — Cache de login

### Chaves usadas

| Chave | Tipo | Validade (TTL) | Para quê |
|---|---|---|---|
| `kivo:cache:user:<email>` | HASH | 15 min | Cópia dos dados do usuário (nome, papel, corretora, hash da senha) |
| `kivo:session:<token>` | STRING (JSON) | 12 h | Sessão de quem está logado |
| `kivo:login:fail:<email>` | STRING (contador) | 15 min | Tentativas de senha errada |
| `kivo:bf:users:emails` | Bloom Filter | — | "Esse e-mail existe?" |

### Fluxo do login (padrão *cache-aside*)

```mermaid
flowchart TD
    A[email + senha] --> B{formato do e-mail ok?}
    B -- não --> X1[INVALID_EMAIL]
    B -- sim --> C{login:fail >= 5?}
    C -- sim --> X2[ACCOUNT_LOCKED]
    C -- não --> D{Bloom Filter: e-mail existe?}
    D -- "com certeza não" --> X3[E-mail ou senha incorretos<br/>sem tocar no MongoDB]
    D -- talvez --> E{cache:user no Redis?}
    E -- sim --> G[usa o cache]
    E -- não --> F[busca no MongoDB<br/>brokerages.users.email<br/>e guarda no cache 15 min]
    F --> G
    G --> H{senha confere? scrypt}
    H -- não --> I[INCR login:fail<br/>INVALID_CREDENTIALS]
    H -- sim --> J[apaga login:fail<br/>cria session:token 12 h<br/>registra estatísticas]
```

Cada passo explicado:

1. **Validação da entrada.** O e-mail é normalizado (sem espaços, minúsculo) e precisa ter formato válido. A senha não pode ser vazia.
2. **Bloqueio por força bruta.** Cada senha errada faz `INCR kivo:login:fail:<email>`. Na primeira, o contador ganha `EXPIRE` de 15 min. Com **5 erros**, a conta fica bloqueada até a chave vencer. Isso impede alguém de testar milhares de senhas.
3. **Bloom Filter.** Se ele responde "não existe", é **certeza**: o login é recusado sem consultar o MongoDB. Isso protege o banco de quem tenta e-mails aleatórios. Se ele responde "talvez", o login segue.
4. **Cache.** O sistema procura `kivo:cache:user:<email>` (`HGETALL`).
   - **Achou** (*cache hit*): não consulta o MongoDB.
   - **Não achou** (*cache miss*): busca no MongoDB e guarda no Redis com `HSET` + `EXPIRE 900`, numa transação (`MULTI`).
5. **Senha.** Comparada com o hash `scrypt` usando `timingSafeEqual`, que gasta o mesmo tempo com qualquer senha e não deixa pistas.
6. **Sessão.** Um token aleatório de 48 caracteres. `SET kivo:session:<token> … EX 43200` (12 h). O **logout** faz `DEL` da sessão.
7. **Troca de senha** atualiza o MongoDB e faz `DEL` do cache. Sem isso, o login usaria a senha antiga por até 15 minutos. Esse cuidado se chama **invalidação de cache**.

### Se o Redis cair: degradação suave

Todo comando no Redis passa por `safeRedis()`. Se o Redis falhar, o sistema avisa **uma vez** e continua:
- sem cache, sempre pelo MongoDB;
- sem Bloom Filter, considera "talvez";
- sem bloqueio por tentativas;
- com a sessão guardada na memória do programa.

O login **nunca para** por causa do Redis. Para ver isso funcionando: `npm run a3 -- --sem-redis`.

## Parte 2 — Estatísticas com estruturas probabilísticas

Estrutura **probabilística** = responde com uma **margem de erro pequena e conhecida** em troca de gastar **muito menos memória** do que guardar tudo.

### HyperLogLog (HLL): quantos itens *diferentes*

- **Pergunta:** quantos usuários **únicos** entraram hoje? E na semana?
- **Analogia:** em vez de anotar o nome de cada visitante, um porteiro esperto anota só um "resumo estatístico". Com ele dá para estimar quantas pessoas diferentes vieram, mesmo sem a lista de nomes.
- **Comandos:**
  - `PFADD kivo:hll:active-users:2026-11-30 <userId>` em cada login;
  - `PFCOUNT` para ler;
  - `PFMERGE` junta os 7 dias num contador da semana, sem contar a mesma pessoa duas vezes.
- **Custo:** no máximo **~12 KB por contador**, seja de 100 ou de 100 milhões de usuários.
- **Erro típico:** ~0,81%. Na simulação, mais de 22 mil usuários por dia são contados com erro bem abaixo de 1%. O HLL de 12 KB é comparado com um Set comum, que ocupa megabytes.
- Também usado em `kivo:hll:active-customers:<corretora>:<dia>` (clientes únicos que falaram com cada corretora).

### Count-min sketch (CMS): *quantas vezes* cada coisa aconteceu

- **Pergunta:** quantos logins, 2ª vias de boleto e consultas de sinistro houve hoje? Quais clientes mandam mais mensagens?
- **Analogia:** uma tabela de contadores em que cada item marca 1 em várias linhas, usando "funções de sorteio" (hash). Para saber o total de um item, pega o **menor** dos contadores dele. Às vezes dois itens caem no mesmo contador. Por isso o CMS pode contar **a mais**, mas **nunca a menos**.
- **Comandos:**
  - `CMS.INITBYPROB kivo:cms:events:<dia> 0.001 0.01`: erro de até 0,1% do total, com 99% de confiança;
  - `CMS.INCRBY` para somar;
  - `CMS.QUERY` para ler.
- **Uso no sistema:** eventos `login`, `login_failed` e `login_unknown_email` são gravados de verdade no login. A simulação mostra o ranking (decrescente) das ações mais usadas e as mensagens por cliente: 20 mil clientes cabem num sketch de poucos KB.

### Bloom Filter (BF): *esse item já apareceu?*

- **Pergunta:** esse e-mail é de algum usuário? Esse WhatsApp já é cliente?
- **Analogia:** uma fileira de lâmpadas. Cada item acende algumas lâmpadas (escolhidas por hash).
  - Se alguma lâmpada do item está **apagada**, ele **com certeza** nunca foi adicionado.
  - Se todas estão **acesas**, ele **provavelmente** foi, mas outros itens podem ter acendido as mesmas lâmpadas (**falso positivo**).
- **Comandos:**
  - `BF.RESERVE <chave> 0.01 <capacidade>`: 1% de falso positivo;
  - `BF.MADD` para adicionar;
  - `BF.EXISTS` / `BF.MEXISTS` para consultar.
- **Uso no sistema:**
  - `kivo:bf:users:emails` barra login de e-mail inexistente antes do MongoDB;
  - `kivo:bf:customers:whatsapp` responde "esse número já é cliente?".
- **Falso positivo no login:** o Bloom diz "talvez", o MongoDB não acha o usuário, e o login é recusado normalmente. O erro só custa uma consulta a mais, nunca deixa alguém entrar.
- **Na simulação:** 10 mil e-mails dentro do filtro dão **0** respostas "não está" (nunca erra o "não"), e 10 mil e-mails de fora dão cerca de **1%** de falsos positivos.

## Resumo dos comandos Redis usados

| Comando | Onde |
|---|---|
| `HSET`, `HGETALL`, `EXPIRE`, `MULTI/EXEC` | cache do usuário |
| `SET … EX`, `GET`, `DEL`, `TTL` | sessão e logout |
| `INCR`, `EXPIRE`, `GET`, `TTL` | bloqueio por tentativas |
| `BF.RESERVE`, `BF.MADD`, `BF.EXISTS`, `BF.MEXISTS` | Bloom Filter |
| `PFADD`, `PFCOUNT`, `PFMERGE` | HyperLogLog |
| `CMS.INITBYPROB`, `CMS.INCRBY`, `CMS.QUERY` | Count-min sketch |
| `SCAN` + `DEL` | limpar as chaves da simulação (`kivo:demo:*`) |
| `MEMORY USAGE` | comparar o tamanho das estruturas |
