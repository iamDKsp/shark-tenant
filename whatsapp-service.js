const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  makeCacheableSignalKeyStore,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  Browsers,
} = require("@whiskeysockets/baileys");
const http = require("http");
const QRCode = require("qrcode");
const path = require("path");
const fs = require("fs");

/**
 * Baileys Multi-Tenant WhatsApp Service
 *
 * Cada tenant possui sua própria pasta de credenciais em:
 *   /app/auth_info_baileys/<tenantId>/
 * E sua própria conexão de socket WhatsApp isolada e independente.
 */

const BASE_AUTH_DIR = path.join(__dirname, "auth_info_baileys");

// Cache da versão do WhatsApp Web para evitar erro 405 (versão defasada no pacote Baileys)
let cachedWaVersion = null;
let cachedWaVersionAt = 0;
const WA_VERSION_TTL_MS = 60 * 60 * 1000; // 1 hora
const ACTIVE_POLL_WINDOW_MS = 90 * 1000; // 90s de atividade recente na tela de QR

async function getLatestWaVersion(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedWaVersion && now - cachedWaVersionAt < WA_VERSION_TTL_MS) {
    return cachedWaVersion;
  }
  try {
    const waWeb = await fetchLatestWaWebVersion();
    if (waWeb && Array.isArray(waWeb.version)) {
      cachedWaVersion = waWeb.version;
      cachedWaVersionAt = now;
      console.log(`[Baileys] Versão WA Web obtida: ${cachedWaVersion.join(".")}`);
      return cachedWaVersion;
    }
  } catch (err) {
    console.warn("[Baileys] Falha em fetchLatestWaWebVersion:", err.message);
  }
  try {
    const baileysVer = await fetchLatestBaileysVersion();
    if (baileysVer && Array.isArray(baileysVer.version)) {
      cachedWaVersion = baileysVer.version;
      cachedWaVersionAt = now;
      console.log(`[Baileys] Versão Baileys obtida: ${cachedWaVersion.join(".")}`);
      return cachedWaVersion;
    }
  } catch (err) {
    console.warn("[Baileys] Falha em fetchLatestBaileysVersion:", err.message);
  }
  return cachedWaVersion;
}

// Map<tenantId, SessionState>
const sessions = new Map();

function sanitizeTenantId(id) {
  if (!id || typeof id !== "string") return "default";
  const clean = id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return clean || "default";
}

function getTenantAuthDir(tenantId) {
  const tid = sanitizeTenantId(tenantId);
  return path.join(BASE_AUTH_DIR, tid);
}

function hasPairedCreds(tenantId) {
  const credsPath = path.join(getTenantAuthDir(tenantId), "creds.json");
  if (!fs.existsSync(credsPath)) return false;
  try {
    const raw = fs.readFileSync(credsPath, "utf8");
    const creds = JSON.parse(raw);
    return Boolean(creds?.me?.id || creds?.registered);
  } catch (_) {
    return false;
  }
}

function createEmptySession(tid) {
  return {
    tenantId: tid,
    sock: null,
    connectionStatus: "disconnected",
    lastQr: null,
    qrUpdatedAt: null,
    isResetting: false,
    isConnecting: false,
    isRegistered: hasPairedCreds(tid),
    reconnectTimer: null,
    reconnectDelay: 3000,
    lastStatusPollAt: 0,
    lastConnectAttemptAt: 0,
    saveQueue: Promise.resolve(),
    userInfo: null,
  };
}

function getOrCreateSession(tenantId) {
  const tid = sanitizeTenantId(tenantId);
  let session = sessions.get(tid);
  if (!session) {
    session = createEmptySession(tid);
    sessions.set(tid, session);
  }
  return session;
}

function clearReconnectTimer(session) {
  if (session && session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
}

function destroyTenantSocket(tenantId) {
  const tid = sanitizeTenantId(tenantId);
  const session = sessions.get(tid);
  if (session) {
    clearReconnectTimer(session);
    if (session.sock) {
      const oldSock = session.sock;
      session.sock = null;
      try {
        oldSock.ev.removeAllListeners();
        oldSock.end(undefined);
      } catch (_) {}
    }
  }
}

function clearTenantAuthFiles(tenantId) {
  const authDir = getTenantAuthDir(tenantId);
  if (fs.existsSync(authDir)) {
    const entries = fs.readdirSync(authDir);
    for (const entry of entries) {
      const fullPath = path.join(authDir, entry);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile()) {
          fs.unlinkSync(fullPath);
        }
      } catch (e) {
        console.error(`[${tenantId}] Error removing auth file:`, fullPath, e.message);
      }
    }
  }
}

function migrateLegacyAuthIfNeeded() {
  if (!fs.existsSync(BASE_AUTH_DIR)) {
    fs.mkdirSync(BASE_AUTH_DIR, { recursive: true });
    return;
  }
  const legacyCreds = path.join(BASE_AUTH_DIR, "creds.json");
  if (fs.existsSync(legacyCreds)) {
    const defaultDir = path.join(BASE_AUTH_DIR, "default");
    if (!fs.existsSync(defaultDir)) {
      fs.mkdirSync(defaultDir, { recursive: true });
    }
    const files = fs.readdirSync(BASE_AUTH_DIR);
    for (const file of files) {
      const full = path.join(BASE_AUTH_DIR, file);
      if (fs.statSync(full).isFile()) {
        fs.renameSync(full, path.join(defaultDir, file));
      }
    }
    console.log("[Baileys Multi-Tenant] Migradas credenciais legacy para auth_info_baileys/default/");
  }
}

async function connectTenant(tenantId, options = {}) {
  const { preserveAuth = false } = options;
  const tid = sanitizeTenantId(tenantId);
  const session = getOrCreateSession(tid);

  if (session.isResetting || session.isConnecting) return session;
  if (session.connectionStatus === "connected" || session.connectionStatus === "qr") {
    return session;
  }

  session.isConnecting = true;
  session.lastConnectAttemptAt = Date.now();
  session.connectionStatus = "connecting";
  destroyTenantSocket(tid);

  const authDir = getTenantAuthDir(tid);
  if (!fs.existsSync(authDir)) {
    fs.mkdirSync(authDir, { recursive: true });
  }

  // Se houver gravação pendente (ex.: logo após pair-success antes do restart 515), aguarda concluir
  try {
    await session.saveQueue;
  } catch (_) {}

  // Se não há sessão pareada salva e não estamos no meio de um restart pós-pareamento,
  // limpa arquivos parciais antigos para garantir chaves/advSecretKey novos no QR Code.
  const pairedOnDisk = hasPairedCreds(tid);
  if (!preserveAuth && !pairedOnDisk) {
    clearTenantAuthFiles(tid);
    session.isRegistered = false;
  } else if (pairedOnDisk) {
    session.isRegistered = true;
  }

  try {
    const [{ state, saveCreds }, version] = await Promise.all([
      useMultiFileAuthState(authDir),
      getLatestWaVersion(),
    ]);

    if (state.creds?.me?.id || state.creds?.registered) {
      session.isRegistered = true;
    }

    const sockConfig = {
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys),
      },
      browser: Browsers.macOS("Chrome"),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      defaultQueryTimeoutMs: undefined,
    };
    if (version) {
      sockConfig.version = version;
    }

    const sock = makeWASocket(sockConfig);
    session.sock = sock;
    session.isConnecting = false;

    const enqueueSaveCreds = (credsUpdate) => {
      if (credsUpdate?.me?.id || credsUpdate?.registered) {
        session.isRegistered = true;
      }
      session.saveQueue = session.saveQueue
        .then(() => saveCreds())
        .catch((err) => {
          console.error(`[${tid}] Erro ao salvar credenciais:`, err?.message || err);
        });
    };

    sock.ev.on("creds.update", enqueueSaveCreds);

    sock.ev.on("connection.update", async (update) => {
      // Ignora eventos de sockets antigos ou durante reset manual
      if (session.isResetting || session.sock !== sock) return;

      const { connection, lastDisconnect, qr, isNewLogin } = update;

      if (qr) {
        session.connectionStatus = "qr";
        session.reconnectDelay = 3000;
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 320 });
          if (session.isResetting || session.sock !== sock) return;
          session.lastQr = qrDataUrl;
          session.qrUpdatedAt = Date.now();
          console.log(`[${tid}] QR Code gerado/atualizado com sucesso.`);
        } catch (err) {
          console.error(`[${tid}] Failed to generate QR data URL:`, err);
        }
      }

      if (isNewLogin) {
        session.isRegistered = true;
        session.connectionStatus = "connecting";
        session.lastQr = null;
        console.log(`[${tid}] Pareamento confirmado (isNewLogin). Finalizando autenticação...`);
      }

      if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = lastDisconnect?.error?.message || "unknown";
        const isRestartRequired = statusCode === DisconnectReason.restartRequired; // 515
        const isLoggedOut = statusCode === DisconnectReason.loggedOut; // 401
        const isQrTimeout = statusCode === DisconnectReason.timedOut && !session.isRegistered; // 408
        const recentlyPolled = Date.now() - (session.lastStatusPollAt || 0) < ACTIVE_POLL_WINDOW_MS;

        console.log(
          `[${tid}] Connection closed (code=${statusCode}, reason="${reason}", registered=${session.isRegistered}, activePoll=${recentlyPolled})`
        );

        if (session.isResetting || session.sock !== sock) return;

        // Desacopla socket encerrado
        session.sock = null;
        try {
          sock.ev.removeAllListeners();
        } catch (_) {}
        clearReconnectTimer(session);
        session.lastQr = null;

        // 1. Código 515 (restartRequired): WhatsApp exige reconexão IMEDIATA após pareamento via QR
        if (isRestartRequired) {
          session.connectionStatus = "connecting";
          session.reconnectDelay = 3000;
          console.log(`[${tid}] Reinício obrigatório pós-pareamento (515). Reconectando em 500ms...`);
          session.reconnectTimer = setTimeout(() => {
            session.reconnectTimer = null;
            connectTenant(tid, { preserveAuth: true });
          }, 500);
          return;
        }

        // 2. Versão defasada (405): força refresh da versão do WA Web
        if (statusCode === 405) {
          getLatestWaVersion(true).catch(() => {});
        }

        // 3. Logout explícito (401): limpa credenciais e só gera novo QR se alguém estiver na tela
        if (isLoggedOut) {
          session.connectionStatus = "disconnected";
          session.userInfo = null;
          session.isRegistered = false;
          session.reconnectDelay = 3000;
          console.log(`[${tid}] Logged out from WhatsApp (401). Limpando credenciais.`);
          clearTenantAuthFiles(tid);
          if (recentlyPolled) {
            session.reconnectTimer = setTimeout(() => {
              session.reconnectTimer = null;
              connectTenant(tid);
            }, 1500);
          }
          return;
        }

        // 4. Timeout de QR (408) sem usuário conectado
        if (isQrTimeout) {
          session.connectionStatus = "disconnected";
          session.reconnectDelay = 3000;
          clearTenantAuthFiles(tid);
          if (recentlyPolled) {
            console.log(`[${tid}] QR expirou com usuário na tela. Gerando novo QR em 1.5s...`);
            session.reconnectTimer = setTimeout(() => {
              session.reconnectTimer = null;
              connectTenant(tid);
            }, 1500);
          } else {
            console.log(`[${tid}] QR expirou sem usuário ativo. Pausando sessão até próximo acesso.`);
          }
          return;
        }

        // 5. Outros erros de rede/servidor (503, 428, 500, etc.)
        session.connectionStatus = "disconnected";

        // Se não estiver pareado e ninguém estiver vendo o QR, fica em repouso em vez de entrar em loop
        if (!session.isRegistered && !recentlyPolled) {
          session.reconnectDelay = 3000;
          console.log(`[${tid}] Sessão não pareada e inativa. Aguardando próximo acesso ao /status.`);
          return;
        }

        const delay = session.reconnectDelay;
        const maxDelay = session.isRegistered ? 30000 : 10000;
        session.reconnectDelay = Math.min(session.reconnectDelay * 2, maxDelay);
        session.reconnectTimer = setTimeout(() => {
          session.reconnectTimer = null;
          connectTenant(tid, { preserveAuth: session.isRegistered });
        }, delay);
      } else if (connection === "open") {
        clearReconnectTimer(session);
        session.reconnectDelay = 3000;
        session.connectionStatus = "connected";
        session.isRegistered = true;
        session.lastQr = null;
        session.userInfo = sock.user || null;
        console.log(`[${tid}] WhatsApp conectado com sucesso! Número: ${sock.user?.id || "desconhecido"}`);
      } else if (connection === "connecting") {
        if (session.lastQr) {
          session.connectionStatus = "qr";
        } else {
          session.connectionStatus = "connecting";
        }
      }
    });
  } catch (err) {
    console.error(`[${tid}] Erro ao conectar ao WhatsApp:`, err.message);
    session.isConnecting = false;
    session.connectionStatus = "disconnected";
  }

  return session;
}

async function resolveWhatsAppJid(sock, phone) {
  let clean = (phone || "").replace(/\D/g, "");
  if (!clean.startsWith("55") && (clean.length === 10 || clean.length === 11)) {
    clean = "55" + clean;
  }

  if (!clean.startsWith("55") || clean.length < 12 || clean.length > 13) {
    return clean + "@s.whatsapp.net";
  }

  const ddd = clean.slice(2, 4);
  const rest = clean.slice(4);
  const candidates = [];

  if (rest.length === 9 && rest.startsWith("9")) {
    candidates.push(clean); // com 9 dígitos
    candidates.push(`55${ddd}${rest.slice(1)}`); // sem 9 dígitos
  } else if (rest.length === 8) {
    candidates.push(`55${ddd}9${rest}`); // com 9 dígitos
    candidates.push(clean); // sem 9 dígitos
  } else {
    candidates.push(clean);
  }

  if (sock && typeof sock.onWhatsApp === "function") {
    try {
      const results = await sock.onWhatsApp(...candidates);
      if (Array.isArray(results) && results.length > 0) {
        const found = results.find((r) => r.exists && r.jid);
        if (found) {
          return found.jid;
        }
      }
    } catch (err) {
      console.warn(`[WhatsApp] Falha ao consultar onWhatsApp para ${phone}:`, err.message);
    }
  }

  return candidates[0] + "@s.whatsapp.net";
}

// Auto-restore apenas de sessões efetivamente pareadas em disco
function autoRestoreSavedSessions() {
  migrateLegacyAuthIfNeeded();
  if (fs.existsSync(BASE_AUTH_DIR)) {
    const entries = fs.readdirSync(BASE_AUTH_DIR);
    for (const entry of entries) {
      const full = path.join(BASE_AUTH_DIR, entry);
      try {
        if (fs.statSync(full).isDirectory()) {
          if (hasPairedCreds(entry)) {
            console.log(`[Baileys Multi-Tenant] Auto-restaurando sessão pareada para tenant: '${entry}'...`);
            connectTenant(entry, { preserveAuth: true }).catch((err) => {
              console.error(`[${entry}] Falha no auto-restore:`, err.message);
            });
          } else {
            console.log(`[Baileys Multi-Tenant] Ignorando pasta sem pareamento concluído: '${entry}'`);
          }
        }
      } catch (_) {}
    }
  }
}

autoRestoreSavedSessions();

// Servidor HTTP Multi-Tenant
const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-tenant-id");

  if (req.method === "OPTIONS") {
    res.writeHead(200);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname.replace(/\/+/g, "/");

  // Helper para obter tenantId da requisição (Query > Header > 'default')
  function extractTenantId(req, url) {
    const q = url.searchParams.get("tenantId") || url.searchParams.get("tenant_id");
    if (q) return sanitizeTenantId(q);
    const h = req.headers["x-tenant-id"];
    if (h) return sanitizeTenantId(h);
    return "default";
  }

  // Health check
  if (pathname === "/health" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        status: "ok",
        activeSessions: sessions.size,
        tenants: Array.from(sessions.keys()),
        waVersion: cachedWaVersion ? cachedWaVersion.join(".") : null,
        timestamp: Date.now(),
      })
    );
    return;
  }

  // Listar todas as sessões ativas (para o Super Admin no Sys-Init)
  if ((pathname === "/sessions" || pathname === "/tenants") && req.method === "GET") {
    const list = Array.from(sessions.values()).map((s) => ({
      tenantId: s.tenantId,
      status: s.connectionStatus,
      hasQr: !!s.lastQr,
      qrUpdatedAt: s.qrUpdatedAt,
      registered: !!s.isRegistered,
      user: s.userInfo,
    }));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ sessions: list }));
    return;
  }

  // Status de um tenant específico: GET /status?tenantId=xxx
  if (pathname === "/status" && req.method === "GET") {
    const tid = extractTenantId(req, url);
    let session = getOrCreateSession(tid);
    session.lastStatusPollAt = Date.now();

    // Se estiver desconectado e não conectando/resetando, inicia a conexão para gerar o QR imediatamente
    const canWakeLongBackoff =
      session.reconnectTimer &&
      !session.isRegistered &&
      Date.now() - (session.lastConnectAttemptAt || 0) > 4000;

    if (
      session.connectionStatus === "disconnected" &&
      !session.isConnecting &&
      !session.isResetting &&
      (!session.reconnectTimer || canWakeLongBackoff)
    ) {
      if (canWakeLongBackoff) {
        clearReconnectTimer(session);
        session.reconnectDelay = 3000;
      }
      session = await connectTenant(tid);
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        tenantId: tid,
        status: session.connectionStatus,
        qr: session.lastQr,
        qrUpdatedAt: session.qrUpdatedAt,
        user: session.userInfo,
      })
    );
    return;
  }

  // Desconectar/Logout de um tenant específico: POST /logout
  if (pathname === "/logout" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", async () => {
      try {
        let tid = extractTenantId(req, url);
        if (body) {
          try {
            const data = JSON.parse(body);
            if (data.tenantId || data.tenant_id) {
              tid = sanitizeTenantId(data.tenantId || data.tenant_id);
            }
          } catch (_) {}
        }

        const session = getOrCreateSession(tid);
        session.lastStatusPollAt = Date.now();
        session.isResetting = true;
        session.isConnecting = false;
        session.isRegistered = false;
        session.connectionStatus = "disconnected";
        session.lastQr = null;
        session.qrUpdatedAt = null;
        session.userInfo = null;

        destroyTenantSocket(tid);
        try {
          await session.saveQueue;
        } catch (_) {}
        await new Promise((resolve) => setTimeout(resolve, 400));
        clearTenantAuthFiles(tid);

        session.reconnectDelay = 3000;
        session.isResetting = false;

        session.reconnectTimer = setTimeout(() => {
          session.reconnectTimer = null;
          connectTenant(tid);
        }, 400);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, tenantId: tid }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Enviar mensagens: POST /send
  if (pathname === "/send" && req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", async () => {
      try {
        const data = JSON.parse(body || "{}");
        const tid = sanitizeTenantId(data.tenantId || data.tenant_id || extractTenantId(req, url));
        const { messages } = data;

        if (!messages || !Array.isArray(messages)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid payload format. Expected 'messages' array." }));
          return;
        }

        const session = sessions.get(tid);
        if (!session || session.connectionStatus !== "connected" || !session.sock) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: `WhatsApp não está conectado para este tenant (${tid}). Escaneie o QR Code nas configurações.`,
              tenantId: tid,
              status: session?.connectionStatus || "disconnected",
            })
          );
          return;
        }

        const logs = [];
        for (const item of messages) {
          const jid = await resolveWhatsAppJid(session.sock, item.phone);
          console.log(`[${tid}] Enviando mensagem para: ${jid}`);

          if (item.document) {
            const docBuffer = Buffer.isBuffer(item.document)
              ? item.document
              : Buffer.from(item.document, "base64");
            await session.sock.sendMessage(jid, {
              document: docBuffer,
              mimetype: item.mimetype || "application/pdf",
              fileName: item.fileName || "cronograma.pdf",
              caption: item.caption || item.text || undefined,
            });
          } else {
            await session.sock.sendMessage(jid, { text: item.text });
          }

          logs.push({ phone: item.phone, jid, status: "sent" });
          // Delay de 2s para evitar restrições de anti-spam do WhatsApp
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, tenantId: tid, logs }));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not Found" }));
});

const PORT = process.env.PORT || 3529;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`[Baileys Multi-Tenant] Servidor rodando em 0.0.0.0:${PORT}`);
});
