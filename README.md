# A Loja d'Ele — Marcações online

Sistema web de marcações para barbearia: os clientes marcam no telemóvel começando pelos
seus dados num cartão flutuante e depois Serviço → Dia → Hora → Confirmação (com uma seta no
topo para voltar atrás, que também responde ao botão "voltar" do telemóvel), o barbeiro recebe um WhatsApp por cada marcação
online, gere a agenda num painel protegido e, umas horas depois de cada serviço, o cliente
recebe um email a pedir uma avaliação no Google.

- **Stack:** Node.js 20+, Express 5, SQLite/libSQL (`@libsql/client`: ficheiro local ou Turso na
  nuvem), HTML/CSS/JS sem framework, `node-cron`, Resend (email), CallMeBot (WhatsApp), Web Push.
- **Alojamento:** Netlify (plano gratuito) + Turso (base de dados), ou qualquer servidor Node.js.
- **Fuso horário:** tudo em `Europe/Lisbon`. As datas são guardadas em UTC na base de dados e
  convertidas para a hora de Lisboa (com as mudanças de hora de verão/inverno tratadas).
- **Idioma:** português de Portugal, datas `dd/mm/aaaa`, horas em formato 24 h.

---

## 1. Instalação

```bash
npm install
cp .env.example .env        # no Windows: copy .env.example .env
npm run hash-password       # gera o ADMIN_PASSWORD_HASH para o .env
npm run seed                # serviços de exemplo + horário por defeito
npm start                   # http://localhost:3000
```

Depois de `npm run hash-password`, cole a linha gerada no `.env` **com aspas simples**
(o hash bcrypt tem caracteres `$`). Preencha também o `SESSION_SECRET` com um texto aleatório
longo:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

O seed cria os serviços e preços da tabela da barbearia (com as durações confirmadas pelo
barbeiro) e o horário: terça, quinta e sexta 14:00–19:00, quarta 14:00–18:00, sábado 09:00–18:00,
domingo e segunda fechado. Tudo ajustável em Definições. Pode correr várias vezes: não apaga nem duplica nada.

> O `@libsql/client` já inclui binários pré-compilados para Windows, macOS e Linux.

### Modo de desenvolvimento

Sem `CALLMEBOT_APIKEY`/`BARBER_WHATSAPP` e sem `RESEND_API_KEY`, nada é enviado: as mensagens
de WhatsApp e os emails são **escritos na consola** do servidor. O servidor avisa no arranque o
que falta configurar, mas não falha. `npm run dev` reinicia o servidor quando altera ficheiros.

### Testes

```bash
npm test
```

Cobrem: cálculo de slots (pausas, fecho, duração, grelha de 15 min), sobreposições,
antecedência mínima/máxima, mudanças de hora, concorrência real (8 threads a marcar o mesmo
slot ao mesmo tempo sobre o mesmo ficheiro SQLite → exatamente 1 sucesso), job de review
(atraso de X horas, idempotência, reinícios, janela de 48 h, opt-out, falhas) com relógio
simulado, WhatsApp e email simulados, e a API HTTP (CSRF, login, honeypot, privacidade).

---

## 2. Configuração dos serviços externos

### WhatsApp ao barbeiro (CallMeBot)

Sempre que um cliente faz uma marcação **online**, o barbeiro recebe, por exemplo:

> Nova marcação: João Silva (912345678) - Corte + Barba - sexta 16/10 às 15:30 (45 min).

Para ativar:

1. Siga as instruções da página oficial:
   <https://www.callmebot.com/blog/free-api-whatsapp-messages/>. Em resumo: adicione o número
   do bot (indicado nessa página, pode mudar) aos contactos do telemóvel do barbeiro e envie-lhe
   pelo WhatsApp a mensagem `I allow callmebot to send me messages`.
2. O bot responde com a sua **apikey**.
3. No `.env`:
   ```
   BARBER_WHATSAPP=+351912345678
   CALLMEBOT_APIKEY=1234567
   ```
4. Reinicie o servidor e faça uma marcação de teste.

**Atenção:** o CallMeBot é um serviço **gratuito e não oficial**, sem garantias e com limites de
utilização (mensagens podem atrasar ou falhar). Por isso o envio nunca bloqueia nem faz falhar
a marcação: faz até 2 tentativas e, se falhar, regista o erro na consola e na tabela
`notification_log` (visível no painel em *Agenda → Registo de notificações*). Para algo mais
robusto pode migrar depois para a **API oficial do WhatsApp Business (Cloud API)**: todo o
código está isolado em `src/notifiers/whatsapp.js`; basta reimplementar a função
`sendBarberWhatsApp(text)` mantendo o mesmo retorno.

### Notificações na app do barbeiro (recomendado)

O site pode ser instalado no telemóvel como app. O barbeiro recebe então uma notificação a cada
marcação online, mesmo com a app fechada; ao tocar, abre a agenda nesse dia. Usa *Web Push*,
o sistema oficial dos browsers: é gratuito, fiável e não depende de serviços de terceiros.

1. Gere as chaves **uma única vez** e copie-as para o `.env`:
   ```bash
   npm run vapid-keys
   ```
   (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` e `VAPID_SUBJECT=mailto:o-seu-email`). Se trocar
   as chaves mais tarde, os telemóveis já registados têm de voltar a ativar.
2. O site tem de estar em **HTTPS** (em produção já é obrigatório; `localhost` serve para testes).
3. Instalar a app no telemóvel do barbeiro:
   - **Android (Chrome):** abrir o site → menu ⋮ → *Instalar app* / *Adicionar ao ecrã principal*.
   - **iPhone (iOS 16.4 ou mais recente):** abrir no **Safari** → *Partilhar* → *Adicionar ao
     ecrã principal*. No iPhone as notificações **só funcionam na app instalada**, não no Safari.
4. Abrir a app pelo ícone (instalada a partir de `/barbeiro`, abre logo na Gestão), entrar e, na **Agenda**, tocar em **Ativar**
   no cartão *Notificações neste telemóvel* e aceitar. O botão **Testar** envia uma notificação
   de teste. Pode ativar em vários telemóveis.

As notificações continuam a chegar mesmo que a sessão do painel expire. Dispositivos que
desinstalem a app são removidos automaticamente. O WhatsApp (CallMeBot) continua a funcionar em
paralelo se estiver configurado; para o desligar, basta apagar `CALLMEBOT_APIKEY` do `.env`.

### Email de pedido de review (Resend)

1. Crie conta em <https://resend.com> e gere uma **API key** → `RESEND_API_KEY`.
2. **Importante:** para enviar emails **para os clientes**, o Resend exige um **domínio
   verificado** (ex.: `alojadele.pt`). Em *Domains*, adicione o domínio e crie no seu fornecedor
   de DNS os registos que o Resend indicar (SPF/DKIM). Depois use, por exemplo:
   ```
   EMAIL_FROM=A Loja d'Ele <marcacoes@alojadele.pt>
   ```
3. **Sem domínio verificado** só é possível usar `EMAIL_FROM=onboarding@resend.dev` e o Resend
   **só entrega emails ao endereço do próprio dono da conta** (modo de teste). Serve para
   experimentar, não para clientes reais.

O job corre a cada minuto e envia o email `REVIEW_DELAY_HOURS` horas (por defeito 3) depois da
hora de **fim** da marcação. Garantias:

- nunca envia duas vezes (cada marcação é "reservada" de forma atómica antes do envio);
- se o servidor esteve desligado, envia os pendentes quando volta, **exceto** os que já têm
  mais de 48 h de atraso (esses são ignorados);
- não envia para marcações apagadas, marcações manuais sem email, nem emails que pediram para
  não receber (link de opt-out no rodapé de cada email, com token único);
- se o Resend falhar, tenta de novo no minuto seguinte, até 3 tentativas.

O logótipo aparece no cabeçalho do email quando o `BASE_URL` é `https://` (os clientes de
email não conseguem carregar imagens de `localhost`).

Para testar sem esperar 3 horas, simule a passagem do tempo:

```bash
npm run review:run -- --now=2026-10-16T19:30     # hora de Lisboa
npm run review:run -- --plus-hours=5             # agora + 5 horas
```

### Link de avaliação do Google

O `GOOGLE_REVIEW_URL` deve abrir diretamente a janela de avaliação. Duas formas de o obter:

- **Pelo Perfil da Empresa no Google:** pesquise o nome da barbearia no Google com a conta
  dona do perfil → *Pedir avaliações* → copie o link (`https://g.page/r/.../review`).
- **Pelo Place ID:** encontre o Place ID em
  <https://developers.google.com/maps/documentation/places/web-service/place-id> (Place ID
  Finder) e use `https://search.google.com/local/writereview?placeid=<PLACE_ID>`.

Enquanto o `GOOGLE_REVIEW_URL` não estiver definido, os pedidos ficam em espera (não se perdem,
dentro da janela de 48 h).

---

## 3. Como o barbeiro usa o painel

A área do barbeiro **não tem botão no site**: abre-se no endereço próprio, por defeito
`https://o-seu-dominio.pt/barbeiro` (mude-o em `ADMIN_PATH` no `.env` para algo só seu, ex.:
`/gestao-ld47`). Guarde-o nos favoritos ou instale-o como app (ver notificações). Depois de
entrar com a palavra-passe aparece diretamente a **Gestão**:

| Secção | Para que serve |
|---|---|
| **Agenda** | No topo, o cartão para ativar as notificações neste telemóvel. Vista do dia ou da semana com hora, duração, cliente, telefone, email, serviço e origem (*online* / *manual*). Em cada marcação: **WhatsApp: confirmação** e **WhatsApp: lembrete** abrem o WhatsApp com a mensagem já escrita para o cliente; **Apagar** cancela a marcação (pede confirmação, liberta o horário e nunca envia email de review). Em baixo, o registo das notificações enviadas/falhadas. |
| **Pedir avaliação** | No topo da Agenda, a lista **"Por pedir avaliação"** mostra os clientes atendidos nos últimos 7 dias. **Pedir no WhatsApp** abre o WhatsApp com a mensagem e o link do Google prontos (é só enviar) e tira o cliente da lista; **Dispensar** tira-o sem enviar (ex.: faltou). Quem recebe o pedido por WhatsApp não recebe também o email automático. Precisa do `GOOGLE_REVIEW_URL` no `.env`. |
| **Nova marcação** | Para quem liga ou aparece na loja. Só o nome é obrigatório. Mostra as horas livres do dia; se escolher uma hora ocupada, fora do horário ou bloqueada, o sistema avisa e deixa **forçar** depois de confirmar. |
| **Bloqueios** | Bloquear umas horas (almoço, consulta…) ou dias inteiros/intervalo de datas (folgas, férias). Avisa se já houver marcações nesse período. |
| **Serviços** | Criar, editar (nome, duração, preço) e desativar serviços. Alterar um serviço não mexe nas marcações já feitas. |
| **Horário** | Abertura, fecho e pausa por dia da semana, dias fechados, e as regras de marcação online (antecedência mínima em minutos, máxima em dias e **intervalo entre clientes**, por defeito 10 min: depois de cada marcação a cadeira fica livre esse tempo antes do cliente seguinte). |

A sessão expira ao fim de 12 horas (configurável com `SESSION_HOURS`). **Sair** termina-a logo.

### Conta: palavra-passe e verificação em dois passos

Em **Gestão → Conta**:

- **Mudar palavra-passe:** pede a atual e a nova (mínimo 10 caracteres). Os outros dispositivos
  com sessão iniciada têm de voltar a entrar. A partir daqui a palavra-passe fica na base de dados
  (o `ADMIN_PASSWORD_HASH` do `.env` só serve para o primeiro acesso).
- **Verificação em dois passos (recomendado):** carregar em **Ativar**, ler o código QR com uma app
  autenticadora (Google Authenticator, Microsoft Authenticator ou a app Palavras-passe do iPhone),
  escrever o código de 6 dígitos e **guardar os 10 códigos de recuperação** que aparecem (só são
  mostrados uma vez). A partir daí o login pede a palavra-passe e o código da app. Pode marcar
  *Lembrar este dispositivo durante 30 dias*.
- **Terminar sessão nos outros dispositivos:** útil se entrou num telemóvel ou computador alheio.
  Também faz os dispositivos "lembrados" voltarem a pedir o código.

**Recuperação (no servidor):**

```bash
npm run reset-password    # esqueceu a palavra-passe: define uma nova e termina todas as sessões
npm run reset-2fa         # perdeu o telemóvel e os códigos de recuperação: desliga a 2FA
```

---

## 4. Backup da base de dados

**No Netlify (Turso):** o Turso guarda cópias automáticas e permite repor a base de dados
num momento anterior (painel do Turso → a base de dados → *Restore*). Para uma cópia própria:

```bash
turso db shell <nome-da-bd> .dump > backup-AAAA-MM-DD.sql
```

**Num servidor próprio (ficheiro local):** os dados estão em `data/barbearia.db` (ou `DB_FILE`).

```bash
npm run backup                     # cria backups/barbearia-AAAA-MM-DD_HHMM.db
npm run backup -- /mnt/disco/backups
```

O script usa `VACUUM INTO`, por isso é seguro correr com o servidor ligado. **Não copie
apenas o `.db` com o servidor a correr** (o modo WAL também usa os ficheiros `-wal`/`-shm`).
Para restaurar: pare o servidor, substitua o ficheiro (e apague os `-wal`/`-shm` antigos) e arranque.

---

## 5. Publicar

Em produção defina sempre: `NODE_ENV=production`, `BASE_URL=https://o-seu-dominio.pt`,
um `SESSION_SECRET` forte (>= 32 caracteres, **novo**, não o de desenvolvimento),
`ADMIN_PASSWORD_HASH`, `ADMIN_PATH` e chaves VAPID novas (`npm run vapid-keys`).
Com configurações inseguras o site recusa arrancar.

### Opção recomendada — Netlify (gratuito) + Turso

O site (páginas, imagens, tipos de letra) é servido pela rede do Netlify; a API corre numa
função (`netlify/functions/api.js`, o mesmo Express) e os pedidos de avaliação/limpezas numa
função agendada a cada 15 minutos (`netlify/functions/tarefas.js`). Os dados ficam no Turso.

1. **Turso** (turso.tech, plano gratuito): crie uma base de dados na região **AWS us-east-2
   (Ohio)** — a mesma das funções do Netlify, para respostas rápidas. Copie o URL
   (`libsql://…turso.io`) e crie um token (*Create Token*, leitura e escrita).
2. **GitHub:** ponha o projeto num repositório **privado** (o `.env` e `data/` já estão no `.gitignore`).
3. **Netlify:** *Add new site → Import from Git* → escolha o repositório. O `netlify.toml` já
   define tudo (build `npm run build:netlify`, pasta `dist`, funções).
4. Em *Site configuration → Environment variables* defina: `NODE_ENV=production`, `BASE_URL`,
   `DATABASE_URL`, `DATABASE_AUTH_TOKEN`, `SESSION_SECRET`, `ADMIN_PASSWORD_HASH`, `ADMIN_PATH`,
   `BARBERSHOP_NAME`, `BARBERSHOP_CONTACT`, `BARBERSHOP_ADDRESS`, `GOOGLE_REVIEW_URL`,
   `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` e, se usar, `RESEND_API_KEY`,
   `EMAIL_FROM`, `BARBER_WHATSAPP`, `CALLMEBOT_APIKEY`. (`TRUST_PROXY` não é preciso: no Netlify
   o IP do cliente vem do cabeçalho próprio da Netlify.)
5. Publique (*Deploy site*). Na primeira execução as tabelas, os serviços e o horário são
   criados automaticamente.
6. **Domínio:** *Domain management → Add domain* (ex.: `alojadele.pt`) e siga as instruções de
   DNS; o HTTPS é ativado sozinho. Depois atualize `BASE_URL` e publique de novo.
7. No telemóvel do barbeiro: abrir `https://o-dominio/<ADMIN_PATH>`, instalar no ecrã inicial
   e voltar a ativar as notificações (Definições → Notificações).

> **Créditos do plano gratuito:** o Netlify dá 300 créditos/mês e **cada publicação gasta
> cerca de 15**. O tráfego de uma barbearia gasta muito pouco, mas evite publicar muitas vezes
> seguidas: junte as alterações e publique de uma vez. Se os créditos acabarem o site fica
> em pausa até ao mês seguinte. Pode desligar as publicações automáticas em
> *Deploys → Stop builds* e publicar só quando quiser.

Para experimentar a versão Netlify localmente: `npm run build:netlify` (gera `dist/`) e
`npx netlify-cli dev`.

### Alternativa — servidor próprio (VPS, Railway, Render…)

1. Node.js 20+, `npm ci --omit=dev`, crie o `.env` e arranque com `npm start` (pm2/systemd).
2. Atrás de um proxy HTTPS (Nginx + Let's Encrypt) defina `TRUST_PROXY=1`.
3. Base de dados: ficheiro local num **disco persistente** (`DB_FILE`) ou o Turso (`DATABASE_URL`).
   Em plataformas com disco efémero use o Turso, senão cada reinício apaga as marcações.

---

## 6. Segurança e privacidade (resumo)

Testado com uma bateria de ataques reais (ficheiros secretos, força bruta, CSRF, injeção SQL,
XSS, tipos de dados maliciosos, corpos gigantes, fuga de dados) e com testes automáticos.

- **Área do barbeiro escondida** (`ADMIN_PATH`), fora dos motores de busca (`noindex`).
  Isto só reduz tentativas casuais; a proteção real são os pontos seguintes.
- **Força bruta:** 10 tentativas falhadas por IP a cada 15 min e 100 por hora no total; com uma
  palavra-passe de 10+ caracteres e bcrypt, adivinhá-la é impraticável.
- **Verificação em dois passos** opcional (TOTP, RFC 6238): chave cifrada na BD (AES-256-GCM),
  cada código só serve uma vez, códigos de recuperação guardados só como hash. Exige um
  `SESSION_SECRET` fixo (se este mudar, use `npm run reset-2fa`).
- **Mudar a palavra-passe termina as outras sessões abertas.**
- Em produção o servidor **recusa arrancar** sem HTTPS, sem `SESSION_SECRET` forte ou sem
  palavra-passe configurada. Cookie de sessão com prefixo `__Host-` em HTTPS.
- Notificações só para serviços de push oficiais (impede usar o servidor contra terceiros).
- Limites anti-abuso nas marcações por IP, por email e por telemóvel; honeypot anti-bots.
- Nomes limpos de caracteres invisíveis (não dá para disfarçar texto na agenda).
- Os IPs das marcações são apagados ao fim de 30 dias (RGPD).
- No servidor: `.env` só legível pelo dono (`chmod 600 .env`), pasta `data/` fora do alcance
  web (já é), backups guardados noutro sítio, e sistema/Node atualizados (`npm audit`).


- Palavra-passe do barbeiro guardada apenas como hash bcrypt; sessão em cookie `httpOnly`,
  `SameSite=Lax`, `Secure` em HTTPS, com expiração; na BD só fica o HMAC do token.
- CSRF: verificação de origem em todos os pedidos que alteram dados + token CSRF por sessão nas
  rotas de gestão.
- `helmet` (CSP restritiva, sem scripts inline), limites de pedidos (mais apertados no login e
  na criação de marcações), body limitado a 10 KB, honeypot anti-spam, limite de 3 marcações
  futuras ativas e 5 por dia por email.
- Validação de todos os dados no servidor; tudo o que é mostrado no HTML é escapado.
- A API pública só devolve serviços e horas livres; nunca dados de outros clientes.
- Tipos de letra servidos pelo próprio site (sem pedidos ao Google Fonts).
- RGPD: consentimento explícito na marcação, opt-out dos emails de review. Lembre-se de
  apagar periodicamente dados antigos que já não precise e de ter uma política de privacidade.

## 7. Limitações conhecidas

- O cliente não consegue cancelar/alterar sozinho: contacta a barbearia e o barbeiro apaga no painel.
- Apagar uma marcação não avisa o cliente automaticamente (use o botão de WhatsApp).
- Pensado para **um barbeiro / uma cadeira** (sem várias agendas em paralelo).
- No Netlify o pedido de avaliação por email sai até 15 minutos depois da hora prevista
  (a função agendada corre a cada 15 minutos) e a primeira abertura depois de algum tempo
  parado pode demorar 1–2 segundos.
- CallMeBot sem garantias de entrega (ver acima).

## Estrutura

```
server.js                 arranque no servidor próprio (Express + cron)
netlify/functions/        api.js (API no Netlify) e tarefas.js (função agendada)
netlify.toml              configuração do Netlify
src/config.js             variáveis de ambiente e avisos
src/app.js                Express: segurança, limites, rotas, ficheiros estáticos
src/db/                   schema.js (tabelas), ligação libSQL, seed
src/lib/                  datas/fuso, validação, relógio simulável, sessões
src/services/             disponibilidade, marcações, gestão
src/notifiers/            whatsapp.js (CallMeBot), email.js (Resend), log
src/jobs/reviewEmail.js   job do pedido de review
src/routes/               API pública, gestão, opt-out
public/                   interface (HTML, CSS, JS, logótipo)
scripts/                  hash-password, review:run, backup, build-netlify, vapid-keys, reset-*
test/                     testes (node:test)
```
