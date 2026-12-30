const fs = require("fs");
const path = require("path");
const express = require("express");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require("@whiskeysockets/baileys");

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// CORS middleware so browser/local HTML testers can call the API
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,x-api-key");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

const PORT = Number(process.env.PORT || 8000);
const API_KEY = process.env.API_KEY || "change-this-secret-key";
const RATE_LIMIT_SECONDS = Number(process.env.RATE_LIMIT_SECONDS || 20);
const DRY_RUN = String(process.env.DRY_RUN || "false").toLowerCase() === "true";
const AUTH_DIR = path.resolve("./auth_info");

let sock = null;
let isConnected = false;
let isStarting = false;
let reconnectTimer = null;
let lastDisconnectInfo = null;
const lastSentMap = new Map();

function cleanNumber(num) {
  return String(num || "").replace(/\D/g, "");
}

function clearAuthDir() {
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    console.log("Cleared auth session directory:", AUTH_DIR);
  } catch (err) {
    console.error("Failed to clear auth directory:", err.message);
  }
}

function getReasonLabel(code) {
  const entry = Object.entries(DisconnectReason).find(([, v]) => v === code);
  return entry ? entry[0] : "unknown";
}

function scheduleReconnect(delayMs, reasonLabel) {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  console.log(`Scheduling WhatsApp reconnect in ${delayMs}ms (reason: ${reasonLabel})`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp().catch((err) => console.error("Reconnect failed:", err.message));
  }, delayMs);
}

function verifyApiKey(req, res, next) {
  const key = req.headers["x-api-key"];
  if (!key || key !== API_KEY) {
    return res.status(401).json({ error: "Unauthorized - Invalid API_KEY" });
  }
  next();
}

async function startWhatsApp() {
  if (isStarting) return;
  isStarting = true;

  try {
    if (sock) {
      try {
        sock.ev.removeAllListeners();
        sock.end?.(new Error("Replacing socket"));
      } catch (_) {}
      sock = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    const nextSock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      browser: ["Ubuntu", "Chrome", "20.0.04"],
      markOnlineOnConnect: false,
      syncFullHistory: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 15000,
    });

    sock = nextSock;
    nextSock.ev.on("creds.update", saveCreds);

    nextSock.ev.on("connection.update", (update) => {
      if (sock !== nextSock) return;

      const { connection, lastDisconnect, isNewLogin } = update;

      if (isNewLogin) {
        console.log("WhatsApp new login detected; saving credentials.");
      }

      if (connection === "open") {
        isConnected = true;
        lastDisconnectInfo = null;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        console.log("WhatsApp Connected!");
        return;
      }

      if (connection === "close") {
        isConnected = false;
        const boomErr = lastDisconnect?.error;
        const statusCode = boomErr?.output?.statusCode ?? boomErr?.data?.statusCode ?? null;
        const reasonLabel = getReasonLabel(statusCode);
        const message = boomErr?.message || "unknown";

        lastDisconnectInfo = {
          statusCode,
          reason: reasonLabel,
          message,
          at: new Date().toISOString(),
        };

        console.error(
          `Connection closed | statusCode=${statusCode} | reason=${reasonLabel} | message=${message}`
        );

        if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
          console.warn("Session logged out (401). Clearing auth_info; pair again via /pair.");
          clearAuthDir();
          sock = null;
          return;
        }

        if (statusCode === DisconnectReason.connectionReplaced || statusCode === 440) {
          console.warn("Session replaced by another client (440). Stopping auto-reconnect.");
          return;
        }

        if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
          scheduleReconnect(500, "restartRequired_515");
          return;
        }

        scheduleReconnect(4000, reasonLabel);
      }
    });
  } finally {
    isStarting = false;
  }
}

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "whatsapp-otp-service",
    whatsapp_connected: isConnected,
    dry_run: DRY_RUN,
    last_disconnect: lastDisconnectInfo,
  });
});

app.get("/", (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <title>WhatsApp OTP Pair</title>
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <style>
        body { font-family: system-ui, sans-serif; max-width: 420px; margin: 40px auto; padding: 20px; background: #0f172a; color: #f8fafc; }
        input, button { width: 100%; padding: 12px; margin: 8px 0; border-radius: 8px; border: 1px solid #334155; font-size: 15px; box-sizing: border-box; }
        input { background: #1e293b; color: #fff; }
        button { background: #22c55e; color: #052e16; font-weight: 700; border: none; cursor: pointer; }
        .box { background: #1e293b; padding: 14px; border-radius: 10px; margin-top: 14px; word-break: break-word; }
      </style>
    </head>
    <body>
      <h2>WhatsApp OTP Service</h2>
      <p>Status: <strong style="color:${isConnected ? "#22c55e" : "#f59e0b"}">${isConnected ? "Connected" : "Not Connected"}</strong></p>
      <form id="pairForm">
        <label>WhatsApp Number (e.g. 94771234567)</label>
        <input id="number" placeholder="94771234567" required />
        <label>API Key</label>
        <input id="apiKey" type="password" placeholder="Enter API_KEY" required />
        <button type="submit">Generate Pair Code</button>
      </form>
      <div class="box" id="result">Waiting...</div>
      <script>
        document.getElementById("pairForm").addEventListener("submit", async (e) => {
          e.preventDefault();
          const resEl = document.getElementById("result");
          resEl.textContent = "Generating...";
          try {
            const r = await fetch("/pair", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-api-key": document.getElementById("apiKey").value
              },
              body: JSON.stringify({ number: document.getElementById("number").value })
            });
            const data = await r.json();
            if (r.ok && data.code) {
              resEl.innerHTML = "Pair Code: <h2>" + data.code + "</h2>Open WhatsApp -> Linked Devices -> Link with phone number";
            } else {
              resEl.textContent = JSON.stringify(data, null, 2);
            }
          } catch (err) {
            resEl.textContent = "Error: " + err.message;
          }
        });
      </script>
    </body>
    </html>
  `);
});

app.get("/status", (req, res) => {
  res.json({
    connected: isConnected,
    dry_run: DRY_RUN,
    last_disconnect: lastDisconnectInfo,
  });
});

app.post("/reset-auth", verifyApiKey, async (req, res) => {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  isConnected = false;
  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end?.(new Error("Manual auth reset"));
    } catch (_) {}
    sock = null;
  }
  clearAuthDir();
  await startWhatsApp();
  res.json({ status: "auth_reset_and_restarted" });
});

app.post("/pair", verifyApiKey, async (req, res) => {
  if (!sock) {
    await startWhatsApp();
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (!sock) {
    return res.status(503).json({
      error: "Socket not ready yet",
      last_disconnect: lastDisconnectInfo,
    });
  }
  if (isConnected) return res.json({ status: "already_connected" });

  const phone = cleanNumber(req.body.number);
  if (phone.length < 9) {
    return res.status(400).json({ error: "Invalid phone number" });
  }

  try {
    const code = await sock.requestPairingCode(phone);
    res.json({ number: phone, code });
  } catch (err) {
    res.status(500).json({ error: err.message, last_disconnect: lastDisconnectInfo });
  }
});

app.post("/send-otp", verifyApiKey, async (req, res) => {
  const phone = cleanNumber(req.body.number);
  const otp = String(req.body.otp || "").trim();

  if (phone.length < 9 || !otp) {
    return res.status(400).json({ error: "number and otp are required" });
  }

  const now = Date.now();
  const last = lastSentMap.get(phone) || 0;
  if (now - last < RATE_LIMIT_SECONDS * 1000) {
    return res.status(429).json({
      error: `Wait ${RATE_LIMIT_SECONDS} seconds before sending again`,
    });
  }

  if (DRY_RUN) {
    lastSentMap.set(phone, now);
    return res.json({ status: "dry_run_sent", to: phone, otp_length: otp.length });
  }

  if (!isConnected || !sock) {
    return res.status(503).json({
      error: "WhatsApp not connected",
      last_disconnect: lastDisconnectInfo,
    });
  }

  let targetJid = `${phone}@s.whatsapp.net`;
  try {
    const results = await sock.onWhatsApp(phone);
    const exists = Array.isArray(results) ? results[0] : null;
    if (!exists || !exists.exists) {
      return res.status(400).json({ error: "Number is not registered on WhatsApp" });
    }
    targetJid = exists.jid || targetJid;
  } catch (lookupErr) {
    console.warn("onWhatsApp lookup failed, falling back to default JID:", lookupErr?.message);
  }

  const messageText = [
    "*Verification Code*",
    "",
    "Your one-time verification code is:",
    "",
    `*${otp}*`,
    "",
    "*Security Notice:* Never share this code with anyone. Our team will never ask you for your OTP.",
    "",
    "If you did not request this code, please ignore this message.",
  ].join("\n");

  try {
    await sock.sendMessage(targetJid, { text: messageText });
    lastSentMap.set(phone, now);
    res.json({ status: "sent", to: phone, jid: targetJid });
  } catch (err) {
    const statusCode = err?.output?.statusCode ?? err?.data?.statusCode ?? null;
    console.error("sendMessage failed:", statusCode, err?.message, err?.data || "");
    res.status(500).json({
      error: err?.message || "send-failed",
      statusCode,
      jid: targetJid,
    });
  }
});

app.listen(PORT, "0.0.0.0", async () => {
  console.log(`Server running on port ${PORT}`);
  await startWhatsApp();
});
