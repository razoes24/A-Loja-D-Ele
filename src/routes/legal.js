'use strict';
// Termos e política de privacidade (ligados na caixa "Aceito os termos…" da marcação).
const express = require('express');
const { config } = require('../config');
const { esc, page } = require('../lib/simplePage');

const router = express.Router();

router.get('/privacidade', (req, res) => {
  const shop = esc(config.shopName);
  const contact = config.shopContact
    ? `pelo contacto <strong>${esc(config.shopContact)}</strong> ou diretamente na barbearia`
    : 'diretamente na barbearia';
  res.set('Cache-Control', 'public, max-age=3600');
  res.send(page('Termos e privacidade', `
    <p class="muted small">Ao fazer uma marcação online aceita estes termos e o tratamento dos seus dados descrito abaixo.</p>

    <h2>Quem trata os seus dados</h2>
    <p><strong>${shop}</strong>, responsável pelas marcações. Para qualquer questão sobre os seus dados contacte-nos ${contact}.</p>

    <h2>Que dados guardamos</h2>
    <ul>
      <li>Nome, email e telemóvel que indicar na marcação.</li>
      <li>Os dados da marcação: serviço, dia e hora.</li>
      <li>Por segurança, o endereço IP de onde a marcação foi feita, apagado automaticamente ao fim de 30 dias.</li>
    </ul>

    <h2>Para que usamos</h2>
    <ul>
      <li>Gerir a sua marcação: confirmá-la, lembrá-la e entrar em contacto consigo se for preciso alterar ou cancelar (por telemóvel, WhatsApp ou email).</li>
      <li>Depois do serviço, enviar-lhe <strong>um único pedido de avaliação</strong> no Google, por email ou WhatsApp. Pode recusar a qualquer momento: cada email tem um link para deixar de os receber.</li>
    </ul>
    <p>Não enviamos publicidade e <strong>não vendemos nem partilhamos os seus dados com terceiros para fins comerciais</strong>. Usamos apenas serviços técnicos necessários (alojamento do site e da base de dados, e envio de email), só para estes fins. Alguns destes prestadores (Netlify, Turso, Resend) guardam ou processam dados em servidores nos Estados Unidos, ao abrigo das cláusulas contratuais-tipo aprovadas pela Comissão Europeia.</p>

    <h2>Durante quanto tempo</h2>
    <p>Enquanto forem necessários para gerir as marcações e o histórico de clientes. Pode pedir a qualquer momento que sejam apagados.</p>

    <h2>Os seus direitos</h2>
    <p>Pode pedir para consultar, corrigir ou apagar os seus dados, opor-se ao seu tratamento ou retirar o consentimento, ${contact}. Tem ainda o direito de apresentar reclamação à Comissão Nacional de Proteção de Dados (<a class="link" href="https://www.cnpd.pt" rel="noopener noreferrer" target="_blank">www.cnpd.pt</a>).</p>

    <h2>Termos das marcações</h2>
    <ul>
      <li>As marcações online estão sujeitas à disponibilidade da agenda e são confirmadas no ecrã ao concluir.</li>
      <li>Se não puder comparecer, avise a barbearia com a maior antecedência possível.</li>
      <li>A barbearia pode, por motivo imprevisto, alterar ou cancelar uma marcação, entrando em contacto consigo para combinar outra hora.</li>
      <li>Os preços indicados são os praticados na barbearia e pagam-se no local.</li>
    </ul>`, { className: 'legal-page' }));
});

module.exports = router;
