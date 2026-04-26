// WhatsApp Bridge — Baileys (pairing code nativo, sem Chromium)
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage } = require("@whiskeysockets/baileys");
const qrcodeTerminal = require("qrcode-terminal");
const QRCode = require("qrcode");
const express = require("express");
const cors = require("cors");
const { createClient } = require("@supabase/supabase-js");
const pino = require("pino");
const fs = require("fs");
const path = require("path");

const PORT = 3333;
const AUTH_DIR = "./baileys_auth";
const WEBHOOK_URL = process.env.WEBHOOK_URL || "https://leilaohub-production.up.railway.app/api/post-auction/webhook";

// Supabase para salvar respostas
const supabase = createClient(
  "https://gwcymcpdqoyryilnazgy.supabase.co",
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imd3Y3ltY3BkcW95cnlpbG5hemd5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQ5MTY3MjEsImV4cCI6MjA5MDQ5MjcyMX0.Gk0iknM-ku8nim-gli9YYVMYeCeneLylEQJ26rfPaC8"
);

// ============================================
// Estado global
// ============================================
let sock = null;
let isConnected = false;
let qrCodeData = null;
let pairingCodeRequested = null; // { phone, code } quando solicitado
let pendingPairPhone = null; // numero a pedir pairing assim que socket abrir
let clientInfo = { number: null, name: null };

// Toll logger (Baileys e verboso por padrão)
const logger = pino({ level: "warn" });

// ============================================
// Inicializa conexao
// ============================================
async function startSock() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ["Ubuntu", "Chrome", "22.04.4"],
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });

  sock.ev.on("creds.update", saveCreds);

  // Se tem pedido de pairing pendente, envia logo que o socket tem connecting state
  // Baileys recomenda solicitar pairing ASSIM que o socket seja criado (antes do QR)
  if (pendingPairPhone && !sock.authState.creds.registered) {
    // Aguarda 3s pro socket se estabilizar no WA servers
    setTimeout(async () => {
      try {
        if (!sock || sock.authState.creds.registered || isConnected) return;
        const phone = pendingPairPhone;
        const code = await sock.requestPairingCode(phone);
        const formatted = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
        pairingCodeRequested = { phone, code: formatted };
        pendingPairPhone = null;
        console.log("\n╔══════════════════════════════════════╗");
        console.log("║  CODIGO DE PAREAMENTO WHATSAPP       ║");
        console.log("╠══════════════════════════════════════╣");
        console.log(`║  Numero: ${phone.padEnd(28)}║`);
        console.log(`║  Codigo: ${formatted.padEnd(28)}║`);
        console.log("╚══════════════════════════════════════╝");
        console.log("  Use em: WhatsApp > Dispositivos conectados");
        console.log("          > Conectar com numero de telefone");
        console.log("  ⚠  Voce tem ~1 minuto para usar o codigo!\n");
      } catch (e) {
        console.log(`  ⚠ Falha pairing automatico: ${e.message}`);
      }
    }, 3000);
  }

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrCodeData = qr;
      console.log("\n========================================");
      console.log("  ESCANEIE O QR CODE NO WHATSAPP");
      console.log("========================================");
      qrcodeTerminal.generate(qr, { small: true });
      console.log("\n  Ou use pairing code: http://localhost:" + PORT + "/pair\n");
    }

    if (connection === "close") {
      isConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      // Nao reconecta se: logout, 401 (auth invalida), ou conflito
      const badCodes = [DisconnectReason.loggedOut, 401, DisconnectReason.connectionReplaced, DisconnectReason.badSession];
      const shouldReconnect = !badCodes.includes(statusCode);
      console.log(`❌ Desconectado (status=${statusCode}). Reconectar: ${shouldReconnect}`);

      // Se auth invalida, limpa pasta para proxima tentativa
      if (statusCode === 401 || statusCode === DisconnectReason.loggedOut || statusCode === DisconnectReason.badSession) {
        try {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          console.log("   → Auth invalida, pasta baileys_auth removida. Acesse /pair para tentar novamente.");
        } catch {}
        sock = null;
      } else if (shouldReconnect) {
        setTimeout(() => startSock(), 3000);
      }
    } else if (connection === "open") {
      isConnected = true;
      qrCodeData = null;
      pairingCodeRequested = null;
      clientInfo = {
        number: sock.user?.id?.split(":")[0]?.split("@")[0] || null,
        name: sock.user?.name || null,
      };
      console.log("\n✅ WhatsApp conectado!");
      console.log("   Numero:", clientInfo.number);
      console.log("   Nome:", clientInfo.name);
      console.log("   Servidor: http://localhost:" + PORT + "\n");
    }
  });

  // Mensagens recebidas → salva no Supabase + chama IA
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      // Ignora mensagens do proprio usuario, de grupos e sem texto
      if (msg.key.fromMe) continue;
      if (msg.key.remoteJid?.endsWith("@g.us")) continue;
      if (msg.key.remoteJid === "status@broadcast") continue;

      const text = msg.message?.conversation
        || msg.message?.extendedTextMessage?.text
        || "";
      if (!text || text.trim().length === 0) continue;

      const phone = msg.key.remoteJid?.replace("@s.whatsapp.net", "") || "";
      console.log(`📩 Mensagem de ${phone}: ${text.substring(0, 80)}`);

      try {
        // Busca buyer
        const lastDigits = phone.replace(/\D/g, "").slice(-8);
        const { data: buyers } = await supabase
          .from("buyers")
          .select("id, name")
          .or(`whatsapp.ilike.%${lastDigits}%,phone.ilike.%${lastDigits}%`)
          .limit(1);

        const buyer = buyers?.[0] || null;
        const buyerId = buyer?.id || null;

        let auctionId = null;
        let purchaseIds = [];
        if (buyerId) {
          const { data: purchases } = await supabase
            .from("purchases")
            .select("id, auction_id")
            .eq("buyer_id", buyerId)
            .eq("paid", true)
            .eq("shipping_status", "requested");
          if (purchases && purchases.length > 0) {
            auctionId = purchases[0].auction_id;
            purchaseIds = purchases.map(p => p.id);
          }
        }

        // Ignora se ja tem endereco confirmado
        if (buyerId) {
          const { data: existing } = await supabase
            .from("buyer_responses")
            .select("id, extracted_address, extracted_cep")
            .eq("buyer_id", buyerId)
            .in("status", ["confirmed"])
            .limit(1);
          if (existing?.[0]?.extracted_address && existing[0].extracted_cep) {
            console.log(`  ⏭ ${buyer.name}: endereco ja confirmado.`);
            continue;
          }
        }

        const { data: response } = await supabase
          .from("buyer_responses")
          .insert({
            buyer_id: buyerId,
            auction_id: auctionId,
            phone: phone.replace(/\D/g, ""),
            raw_message: text,
            status: "pending",
          })
          .select("id")
          .single();

        console.log(`  💾 Salvo: buyer=${buyer?.name || "?"}, response_id=${response?.id}`);

        if (buyerId && response?.id) {
          fetch(WEBHOOK_URL.replace("/webhook", "/process-response"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              response_id: response.id,
              buyer_id: buyerId,
              message: text,
              purchase_ids: purchaseIds,
              auction_id: auctionId,
            }),
          })
            .then(r => r.json())
            .then(d => console.log(`  ✅ IA: found=${d.found_address}, confidence=${d.confidence}`))
            .catch(e => console.log(`  ⚠ IA: ${e.message}`));
        }
      } catch (e) {
        console.log(`  ❌ Erro: ${e.message}`);
      }
    }
  });
}

// ============================================
// Express API
// ============================================
const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));

app.get("/status", (req, res) => {
  res.json({
    connected: isConnected,
    hasQR: !!qrCodeData,
    number: clientInfo.number,
    name: clientInfo.name,
  });
});

// QR code como pagina HTML
app.get("/qr", async (req, res) => {
  if (isConnected) {
    return res.send(`<html><body style="display:flex;align-items:center;justify-content:center;height:100vh;font-family:sans-serif;background:#f0f9f0">
      <div style="text-align:center"><h1 style="color:#22c55e">✅ WhatsApp Conectado!</h1>
      <p>Numero: ${clientInfo.number || "?"}</p>
      <p>Pode fechar esta pagina.</p></div></body></html>`);
  }
  if (!qrCodeData) {
    return res.send(`<html><body style="display:flex;align-items:center;justify-content:center;height:100vh;font-family:sans-serif">
      <div style="text-align:center"><h2>Aguardando QR Code...</h2>
      <p>Recarregue em alguns segundos.</p>
      <script>setTimeout(()=>location.reload(),3000)</script></div></body></html>`);
  }
  const qrImage = await QRCode.toDataURL(qrCodeData, { width: 400 });
  res.send(`<html><body style="display:flex;align-items:center;justify-content:center;height:100vh;font-family:sans-serif;background:#1a1a2e">
    <div style="text-align:center;color:white">
      <h2>Escaneie com o WhatsApp</h2>
      <img src="${qrImage}" style="border-radius:16px;border:4px solid white;margin:20px 0" />
      <p style="color:#888">Menu &gt; Dispositivos Conectados &gt; Conectar</p>
      <p style="color:#888;font-size:12px;margin-top:20px">Ou use codigo: <a href="/pair" style="color:#22c55e">/pair</a></p>
      <script>setTimeout(()=>location.reload(),20000)</script>
    </div></body></html>`);
});

// Pairing code (Baileys — nativo e estavel)
// Fluxo: armazena numero, reinicia socket, o socket gera pairing apos abrir
app.get("/pair", async (req, res) => {
  if (isConnected) {
    return res.send(`<html><body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;background:#f0f9f0">
      <div style="text-align:center"><h1 style="color:#22c55e">✅ Ja conectado!</h1>
      <p>Numero: ${clientInfo.number || "?"}</p></div></body></html>`);
  }

  const phone = (req.query.phone || "").toString().replace(/\D/g, "");

  if (!phone) {
    return res.send(`<html><body style="font-family:sans-serif;padding:40px;background:#1a1a2e;color:white">
      <div style="max-width:500px;margin:auto">
        <h2>Login por codigo de pareamento</h2>
        <p style="color:#888">Digite seu numero com DDI+DDD+numero, so digitos:</p>
        <form method="GET" action="/pair" style="display:flex;gap:8px;margin-top:20px">
          <input name="phone" placeholder="5521999999999" style="flex:1;padding:12px;border-radius:8px;border:none;font-size:16px" required>
          <button type="submit" style="padding:12px 24px;background:#22c55e;color:white;border:none;border-radius:8px;font-size:16px;cursor:pointer">Gerar</button>
        </form>
      </div></body></html>`);
  }

  // Se ja tem codigo pronto para esse numero, mostra
  if (pairingCodeRequested?.phone === phone) {
    const formatted = pairingCodeRequested.code;
    return res.send(`<html><body style="font-family:sans-serif;padding:40px;background:#1a1a2e;color:white;text-align:center">
      <div style="max-width:500px;margin:auto">
        <h2>Seu codigo de pareamento:</h2>
        <div style="font-size:48px;letter-spacing:8px;font-weight:bold;margin:30px 0;padding:20px;background:#22c55e;border-radius:12px;font-family:monospace">
          ${formatted}
        </div>
        <p style="font-size:14px;line-height:1.8;text-align:left">
          1. Abra o WhatsApp no celular<br>
          2. Menu &gt; <b>Dispositivos conectados</b><br>
          3. Toque em <b>Conectar um dispositivo</b><br>
          4. Toque em <b>Conectar com numero de telefone</b><br>
          5. Digite o codigo acima
        </p>
        <p style="color:#888;font-size:12px;margin-top:20px">Codigo valido por ~1 min. Nao recarregue — espere parear.</p>
      </div></body></html>`);
  }

  // Caso contrario: armazena numero, limpa auth, reinicia socket
  pendingPairPhone = phone;
  pairingCodeRequested = null;

  // Fecha socket atual
  if (sock) {
    try { sock.ev.removeAllListeners(); sock.end(undefined); } catch {}
    sock = null;
  }

  // Limpa credenciais antigas (evita 401 de sessoes anteriores invalidas)
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    console.log("   → Pasta baileys_auth limpa para novo pairing");
  } catch {}

  // Inicia novo socket (async, vai pedir pairing automaticamente)
  startSock().catch(e => console.error("Erro startSock:", e));

  // Pagina de espera que faz polling ate o codigo aparecer
  return res.send(`<html><body style="font-family:sans-serif;padding:40px;background:#1a1a2e;color:white;text-align:center">
    <div style="max-width:500px;margin:auto">
      <h2>Gerando codigo para ${phone}...</h2>
      <p style="color:#888">Aguarde ~5 segundos</p>
      <div style="margin:40px auto;width:40px;height:40px;border:4px solid #333;border-top-color:#22c55e;border-radius:50%;animation:spin 1s linear infinite"></div>
      <style>@keyframes spin{to{transform:rotate(360deg)}}</style>
      <p style="color:#888;font-size:12px">A pagina vai atualizar automaticamente...</p>
      <script>
        const check = async () => {
          const r = await fetch("/pair/code?phone=${phone}");
          const d = await r.json();
          if (d.code) location.reload();
          else setTimeout(check, 1500);
        };
        setTimeout(check, 2000);
      </script>
    </div></body></html>`);
});

// Desconecta/desloga (desvincula o dispositivo no WhatsApp e limpa auth)
app.get("/logout", async (req, res) => {
  try {
    if (sock && isConnected) {
      try { await sock.logout(); } catch {}
    }
    if (sock) {
      try { sock.ev.removeAllListeners(); sock.end(undefined); } catch {}
      sock = null;
    }
    isConnected = false;
    qrCodeData = null;
    pairingCodeRequested = null;
    pendingPairPhone = null;
    clientInfo = { number: null, name: null };

    try {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    } catch {}

    console.log("🔌 Logout feito. Auth limpo.");

    res.send(`<html><body style="font-family:sans-serif;padding:40px;background:#1a1a2e;color:white;text-align:center">
      <h1 style="color:#22c55e">✅ Desconectado!</h1>
      <p>Dispositivo desvinculado e sessao local apagada.</p>
      <p style="margin-top:30px"><a href="/pair" style="color:#22c55e">Conectar outro numero</a></p>
    </body></html>`);

    // Reinicia socket "limpo" para proxima conexao
    setTimeout(() => startSock().catch(console.error), 1000);
  } catch (e) {
    res.status(500).send(`<html><body style="font-family:sans-serif;padding:40px;background:#1a1a2e;color:white">
      <h2>Erro no logout</h2>
      <pre>${e.message}</pre>
    </body></html>`);
  }
});

// Endpoint JSON que informa se o codigo esta pronto (usado pelo polling)
app.get("/pair/code", (req, res) => {
  const phone = (req.query.phone || "").toString().replace(/\D/g, "");
  if (pairingCodeRequested?.phone === phone) {
    return res.json({ code: pairingCodeRequested.code });
  }
  res.json({ code: null });
});

// Helpers Baileys
function phoneToJid(number) {
  const clean = number.replace(/\D/g, "").replace(/^(?!55)/, "55");
  return `${clean}@s.whatsapp.net`;
}

async function fetchAsBuffer(url) {
  const r = await fetch(url);
  const ab = await r.arrayBuffer();
  return Buffer.from(ab);
}

// Enviar texto
app.post("/send/text", async (req, res) => {
  if (!isConnected || !sock) return res.status(400).json({ error: "WhatsApp nao conectado" });
  const { number, text } = req.body;
  try {
    const jid = number.includes("@") ? number : phoneToJid(number);
    await sock.sendMessage(jid, { text });
    res.json({ success: true, number });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Enviar imagem
app.post("/send/image", async (req, res) => {
  if (!isConnected || !sock) return res.status(400).json({ error: "WhatsApp nao conectado" });
  const { number, image_url, caption } = req.body;
  try {
    const jid = number.includes("@") ? number : phoneToJid(number);
    const buffer = await fetchAsBuffer(image_url);
    await sock.sendMessage(jid, { image: buffer, caption: caption || "" });
    res.json({ success: true, number });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Envio em massa — anti-ban: delays longos, typing, batches, abort em desconexao
// Baseado em melhores praticas 2024-2025 contra banimento do WhatsApp
app.post("/send/bulk", async (req, res) => {
  if (!isConnected || !sock) return res.status(400).json({ error: "WhatsApp nao conectado" });
  const { contacts, message, image_url } = req.body;

  let sent = 0, failed = 0, skipped = 0;
  const results = [];
  let mediaBuffer = null;
  let aborted = false;
  let abortReason = null;

  if (image_url) {
    try {
      mediaBuffer = await fetchAsBuffer(image_url);
    } catch (e) {
      console.log("Erro ao baixar imagem:", e.message);
    }
  }

  const randomDelay = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

  // ANTI-BAN CONFIG (baseado em pesquisa de boas praticas):
  // - Delay 10-25s entre mensagens (humaniza)
  // - Batch de 40 com pausa 2-4min entre batches
  // - Simular typing antes de cada mensagem
  // - Limite hard de 500 mensagens por chamada (previne banimento)
  const DELAY_MIN = 10000;  // 10s
  const DELAY_MAX = 25000;  // 25s
  const BATCH_SIZE = 40;
  const BATCH_PAUSE_MIN = 120000; // 2min
  const BATCH_PAUSE_MAX = 240000; // 4min
  const MAX_PER_CALL = 500;

  if (contacts.length > MAX_PER_CALL) {
    return res.status(400).json({
      error: `Maximo ${MAX_PER_CALL} contatos por envio para proteger seu numero. Divida em campanhas menores.`,
    });
  }

  console.log(`\n📤 Iniciando envio para ${contacts.length} contato(s)`);
  console.log(`   Delay: ${DELAY_MIN/1000}-${DELAY_MAX/1000}s | Batch: ${BATCH_SIZE} | Pausa entre batches: ${BATCH_PAUSE_MIN/1000}-${BATCH_PAUSE_MAX/1000}s`);
  const estimatedMin = Math.round((contacts.length * ((DELAY_MIN + DELAY_MAX) / 2) + Math.floor(contacts.length / BATCH_SIZE) * ((BATCH_PAUSE_MIN + BATCH_PAUSE_MAX) / 2)) / 60000);
  console.log(`   Tempo estimado: ~${estimatedMin} minuto(s)\n`);

  for (let i = 0; i < contacts.length; i++) {
    const contact = contacts[i];

    if (!sock || !isConnected) {
      aborted = true;
      abortReason = "WhatsApp desconectou durante o envio. Dispositivo pode ter sido desvinculado.";
      for (let j = i; j < contacts.length; j++) {
        const c = contacts[j];
        results.push({ number: c.number, name: c.name, status: "skipped", error: "Desconectado" });
        skipped++;
      }
      console.log(`\n⚠ ENVIO INTERROMPIDO: ${abortReason}`);
      console.log(`   Enviados: ${sent} | Falhas: ${failed} | Nao enviados: ${skipped}\n`);
      break;
    }

    try {
      const jid = phoneToJid(contact.number);
      const personalized = message.replace(/\{\{nome\}\}/g, contact.name.split(" ")[0]);

      // 1. Simula "digitando..." (composing presence) — 2-5s
      try {
        await sock.sendPresenceUpdate("composing", jid);
      } catch {}
      await new Promise(r => setTimeout(r, randomDelay(2000, 5000)));

      // 2. Para de digitar e envia
      try {
        await sock.sendPresenceUpdate("paused", jid);
      } catch {}

      if (mediaBuffer) {
        await sock.sendMessage(jid, { image: mediaBuffer, caption: personalized });
      } else {
        await sock.sendMessage(jid, { text: personalized });
      }

      sent++;
      results.push({ number: contact.number, name: contact.name, status: "sent" });
      console.log(`  ✓ ${sent}/${contacts.length} - ${contact.name}`);

      if (i < contacts.length - 1) {
        // Delay entre mensagens: 10-25s (humaniza)
        const d = randomDelay(DELAY_MIN, DELAY_MAX);
        await new Promise(r => setTimeout(r, d));

        // Pausa longa a cada BATCH_SIZE mensagens (simula sessao)
        if ((i + 1) % BATCH_SIZE === 0) {
          const longPause = randomDelay(BATCH_PAUSE_MIN, BATCH_PAUSE_MAX);
          console.log(`  ⏸ Pausa de ${Math.round(longPause / 1000)}s (fim do batch de ${BATCH_SIZE})...\n`);
          await new Promise(r => setTimeout(r, longPause));
        }
      }
    } catch (e) {
      failed++;
      results.push({ number: contact.number, name: contact.name, status: "failed", error: e.message });
      console.log(`  ✗ ${contact.name}: ${e.message}`);
    }
  }

  console.log(`\n✅ Envio finalizado: ${sent} enviadas, ${failed} falhas, ${skipped} nao enviadas\n`);
  res.json({ sent, failed, skipped, total: contacts.length, results, aborted, abortReason });
});

// ============================================
// Start
// ============================================
app.listen(PORT, () => {
  console.log("\n🚀 LeilaoHub WhatsApp Bridge (Baileys)");
  console.log(`   Servidor: http://localhost:${PORT}`);
  console.log("   Iniciando socket...\n");
  startSock().catch(e => {
    console.error("Erro ao iniciar:", e);
  });
});
