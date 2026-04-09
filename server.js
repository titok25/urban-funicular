import express from 'express';
import cors from 'cors';
import bodyParser from 'body-parser';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import dotenv from 'dotenv';
import fs from 'fs';

// Carregar variáveis de ambiente
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(bodyParser.json({ limit: '10mb' }));
app.use(bodyParser.urlencoded({ limit: '10mb', extended: true }));

// Servir arquivos estáticos
app.use(express.static(join(__dirname, '.')));

/**
 * Converte qualquer valor monetário para centavos inteiros.
 * Aceita: string "8,82" / "8.82" / "R$ 8,82", number 8.82, number 882 (já em centavos).
 * Heurística: se o número não tem casas decimais e é >= 100, assume que já está em centavos.
 */
function toIntCents(value) {
  if (value == null) return null;

  // Se já for um número inteiro, assumimos que já está em centavos (ex: 882)
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value;
  }

  // Se for um número decimal (ex: 8.82), convertemos para centavos
  if (typeof value === 'number') {
    return Math.round(value * 100);
  }

  if (typeof value === 'string') {
    // Remove R$, espaços e pontos de milhar (ex: R$ 1.200,50 -> 1200,50)
    const cleaned = value.replace(/[R$\s]/g, '').replace(/\.(?=\d{3},)/g, '').trim();
    // Troca vírgula por ponto (ex: 1200,50 -> 1200.50)
    const normalized = cleaned.replace(',', '.');
    const parsed = parseFloat(normalized);
    if (isNaN(parsed)) return null;
    return Math.round(parsed * 100);
  }

  return null;
}

// API: Criar PIX
app.post('/api/create-pix', async (req, res) => {
  try {
    console.log('📱 POST /api/create-pix recebido');
    console.log('Body recebido:', JSON.stringify(req.body, null, 2));

    const { amount, customer, items, metadata } = req.body;

    // Validações básicas
    if (amount == null || amount === '') {
      return res.status(400).json({ error: 'Amount is required' });
    }

    if (!customer || !customer.name || !customer.document || !customer.phone || !customer.email) {
      return res.status(400).json({ error: 'Customer data incomplete (name, document, phone, email required)' });
    }

    // Validar e-mail
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(customer.email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }

    // Validar CPF (remover caracteres especiais)
    const cpfClean = customer.document.replace(/\D/g, '');
    if (cpfClean.length !== 11) {
      return res.status(400).json({ error: 'Invalid CPF format' });
    }

    // Validar telefone
    const phoneClean = customer.phone.replace(/\D/g, '');
    if (phoneClean.length < 10 || phoneClean.length > 11) {
      return res.status(400).json({ error: 'Invalid phone format' });
    }

    const publicKey = process.env.FREEPAY_PUBLIC_KEY;
    const secretKey = process.env.FREEPAY_SECRET_KEY;
    // Converter amount para centavos
    let amountCents = toIntCents(amount);
    console.log(`💰 Amount recebido: ${amount} (tipo: ${typeof amount}) -> convertido para: ${amountCents} centavos`);

    // Se items foram fornecidos, calcular amount a partir deles
    let itemsFormatted = null;
    let sumFromItems = 0;
    
    if (items && Array.isArray(items) && items.length > 0) {
      itemsFormatted = items.map(it => {
        const unitCents = toIntCents(it.unit_price);
        const qty = Math.max(1, parseInt(it.quantity) || 1);
        console.log(`  📦 Item: ${it.name}, unit_price: ${it.unit_price} -> ${unitCents} centavos, qty: ${qty}`);
        return {
          name: it.name || 'Produto',
          quantity: qty,
          unit_price: unitCents,
          description: it.description
        };
      });
      // Calcular soma dos items
      sumFromItems = itemsFormatted.reduce((s, it) => s + (it.unit_price * it.quantity), 0);
      console.log(`  📊 Soma dos items: ${sumFromItems} centavos (R$ ${(sumFromItems / 100).toFixed(2)})`);
      
      // Se o amount fornecido não bate com a soma dos items, usar a soma (mais confiável)
      if (amountCents !== sumFromItems) {
        console.log(`  ⚠️ Ajuste: amount (${amountCents}) != soma dos items (${sumFromItems}). Usando soma dos items.`);
        amountCents = sumFromItems;
      }
    }

    if (!amountCents || amountCents <= 0) {
      return res.status(400).json({ error: 'Invalid amount value', details: { received: amount, converted: amountCents } });
    }

    console.log(`💰 Amount final em centavos: ${amountCents} (R$ ${(amountCents / 100).toFixed(2)})`);

    // Se as chaves não estão configuradas, retornar um mock para demonstração
    if (!publicKey || !secretKey) {
      console.warn('⚠️ Chaves Freepay não configuradas. Retornando PIX mock para demonstração.');

      const transactionId = 'txn_' + Math.random().toString(36).substring(2, 15);
      const amountStr = amountCents.toString();
      const pixCode = '00020126580014br.gov.bcb.pix0136' +
                      Math.random().toString(36).substring(2, 15) +
                      '5204000053039865406' +
                      amountStr +
                      '5802BR5913RAZOR LTDA6009SAO PAULO62070503***6304';

      return res.status(200).json({
        success: true,
        data: {
          transactionId: transactionId,
          pixCode: pixCode,
          amount: amountCents,
          customer: {
            name: customer.name,
            email: customer.email
          },
          status: 'pending',
          message: 'PIX gerado com sucesso (modo demonstração)'
        }
      });
    }

    // Integração real com Freepay
    const auth = Buffer.from(`${publicKey}:${secretKey}`).toString('base64');

    // Garantir que o telefone tenha o prefixo +55 se não tiver
    let phoneWithPrefix = phoneClean;
    // Se o telefone tem 10 ou 11 dígitos, é um número brasileiro sem o código do país 55
    if (phoneWithPrefix.length === 10 || phoneWithPrefix.length === 11) {
      phoneWithPrefix = '55' + phoneWithPrefix;
    }
    // Adicionar o símbolo + se não estiver presente
    if (!phoneWithPrefix.startsWith('+')) {
      phoneWithPrefix = '+' + phoneWithPrefix;
    }

    const fpPayload = {
      amount: amountCents,
      payment_method: 'pix',
      customer: {
        name: customer.name,
        email: customer.email,
        phone: phoneWithPrefix,
        document: {
          type: 'cpf',
          number: cpfClean
        }
      }
    };

    // Adicionar items se fornecidos
    if (itemsFormatted && itemsFormatted.length > 0) {
      fpPayload.items = itemsFormatted;
    }

    // Adicionar metadata
    if (metadata) {
      fpPayload.metadata = metadata;
    } else {
      fpPayload.metadata = {
        provider_name: 'Ranger Raptor',
        campaign_id: 'ranger-raptor-2025-0km'
      };
    }

    // Adicionar postback_url
    fpPayload.postback_url = process.env.FREEPAY_POSTBACK_URL || 'https://webhook.freepaybrasil.com';

    console.log('📤 Enviando para Freepay:', JSON.stringify(fpPayload, null, 2));
    console.log('📤 Payload resumido:', {
      amount: fpPayload.amount,
      payment_method: fpPayload.payment_method,
      customer: fpPayload.customer,
      items: fpPayload.items,
      postback_url: fpPayload.postback_url
    });

    const response = await fetch('https://api.freepaybrasil.com/v1/payment-transaction/create', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(fpPayload)
    });

    const responseText = await response.text();
    console.log('📥 Resposta Freepay (status):', response.status);
    console.log('📥 Resposta Freepay (body):', responseText);

    let data;
    try {
      data = JSON.parse(responseText);
    } catch (e) {
      data = { raw: responseText };
    }

    if (!response.ok) {
      return res.status(response.status).json({
        error: 'Freepay error',
        details: data
      });
    }

    // Normalizar resposta para o frontend
    if (data && data.data) {
      const d = data.data;
      // transactionId
      if (!d.transactionId && d.id) d.transactionId = d.id;
      // pixCode: buscar em diferentes locais da resposta
      if (!d.pixCode) {
        const pixObj = d.pix || d.payment || d.data || {};
        d.pixCode = pixObj.qr_code || pixObj.copy_and_paste || pixObj.qrcode || pixObj.code || pixObj.payload || null;
      }
      // calculatedAmount
      if (!d.calculatedAmount) d.calculatedAmount = d.amount || amountCents;
    }

    return res.status(200).json(data);

  } catch (error) {
    console.error('❌ Erro em /api/create-pix:', error);
    return res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Rota raiz - servir index.html
app.get('/', (req, res) => {
  res.sendFile(join(__dirname, 'index.html'));
});

// Catch-all para SPA
app.get('*', (req, res) => {
  res.sendFile(join(__dirname, 'index.html'));
});

// Iniciar servidor
app.listen(PORT, () => {
  console.log(`\n🚀 Servidor iniciado em http://localhost:${PORT}`);
  console.log(`📱 Acesse: http://localhost:${PORT}`);
  console.log(`🏥 Health check: http://localhost:${PORT}/health\n`);
});
