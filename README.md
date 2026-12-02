# A Loja d'Ele: marcações online para uma barbearia

Site e sistema de marcações feitos à medida de uma barbearia em Torres Novas. Está em uso real desde outubro de 2026 em **[alojadele.com](https://alojadele.com)**.

Os clientes marcam sozinhos, a qualquer hora, sem criar conta: escolhem os serviços, o dia e uma hora livre, e a marcação fica logo confirmada. O barbeiro gere tudo numa app no telemóvel: agenda, clientes, faltas, produtos, avaliações e faturação. Também é ele que gere a página inicial do site.

<p>
  <img src="docs/imagens/marcar.jpg" width="260" alt="Página de marcação: escolha do serviço">
  <img src="docs/imagens/agenda.jpg" width="260" alt="Gestão: agenda do dia (clientes fictícios)">
</p>

<sub>A agenda mostra clientes fictícios.</sub>

## O que o site faz

**Para os clientes**
- **Marcação em poucos toques:** até dois serviços (por exemplo, corte e barba), um calendário só com os dias que têm vagas e as horas realmente livres. As pausas, os bloqueios, o intervalo entre clientes e as marcações já feitas são descontados.
- **Email de confirmação e lembrete,** com botões para guardar no calendário Apple ou Google.
- **Gerir a marcação:** um link pessoal permite mudar ou cancelar sem telefonar.
- **Página inicial:** vídeo, serviços e preços, avaliações, mapa e loja de produtos. Os produtos reservam-se online e pagam-se ao levantar.
- **Pedido de avaliação no Google:** um único email, algumas horas depois do serviço, com opção de deixar de receber.

**Para o barbeiro (app de gestão instalável no telemóvel)**
- **Agenda em grelha horária:** vistas próximas, dia, semana e mês. Marcações manuais para quem liga, com aviso se a hora estiver ocupada.
- **Avisos e mensagens:** uma notificação no telemóvel a cada marcação online (Web Push) e botões de WhatsApp com a confirmação ou o lembrete já escritos.
- **Clientes:** historial de cada um e registo de faltas.
- **Faturação:** resumo por período, gráficos e exportação CSV para o contabilista.
- **Gestão do site:** produtos, reservas, stock, avaliações em destaque e fotos da página inicial, sem mexer em código.
- **Configuração:** serviços (com ordem e preços), horário, bloqueios e férias, e textos das mensagens.
- **Conta protegida** com palavra-passe e verificação em dois passos.

## Tecnologia

| | |
|---|---|
| **Backend** | Node.js 20, Express 5, libSQL (`@libsql/client`), `node-cron` |
| **Frontend** | HTML, CSS e JavaScript sem framework, PWA instalável, tipos de letra servidos pelo próprio site |
| **Alojamento** | Netlify (páginas estáticas e o mesmo Express numa função com `serverless-http`), uma função agendada a cada 15 minutos para emails e limpezas, e base de dados Turso na mesma região |
| **Serviços** | Resend (emails a partir do domínio próprio, com SPF e DKIM) e Web Push |
| **Testes** | 155 testes com `node:test`, incluindo percursos completos do cliente e do barbeiro de ponta a ponta |

### Decisões técnicas
- **O mesmo código corre num servidor normal e no Netlify:** o Express é embrulhado numa função e as tarefas agendadas passam para uma função agendada. A base de dados pode ser um ficheiro local ou o Turso, sem alterar o código.
- **Plano gratuito:** o site corre no plano gratuito do Netlify e do Turso. As publicações são juntas para poupar os créditos mensais.
- **Sem dupla marcação:** um teste com 8 threads a marcar a mesma hora ao mesmo tempo confirma que só 1 entra.
- **Datas em UTC, mostradas na hora de Lisboa:** as mudanças de hora de verão e inverno estão cobertas por testes.
- **Pedidos de avaliação sem repetições:** cada envio é reservado de forma atómica, nunca sai duas vezes, recupera depois de uma falha e respeita uma janela de 48 horas.
- **Segurança:** bcrypt e TOTP (chave cifrada com AES-256-GCM e códigos de recuperação guardados só como hash), CSRF, CSP restritiva, limites anti-abuso, honeypot e IPs apagados ao fim de 30 dias (RGPD). Em produção, o servidor recusa arrancar com uma configuração insegura.

## Correr localmente

```bash
npm install
cp .env.example .env     # preencher SESSION_SECRET e ADMIN_PASSWORD_HASH (npm run hash-password)
npm run seed             # serviços e horário
npm start                # http://localhost:3000
npm test
```

Sem chaves de email ou WhatsApp configuradas, nada é enviado: as mensagens aparecem na consola. O manual completo (serviços externos, painel, cópias de segurança e publicação no Netlify) está em [`docs/MANUAL.md`](docs/MANUAL.md).

## Autor

Feito por **Pedro Razões** ([razoes.dev](https://razoes.dev)): proposta ao barbeiro, desenho, desenvolvimento, publicação, domínio e acompanhamento.
