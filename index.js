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
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    const nextSock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      browser: ["Ubuntu", "Chrome", "20.0.04"],
    });

    sock = nextSock;
    nextSock.ev.on("creds.update", saveCreds);

    nextSock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, isNewLogin } = update;

      if (isNewLogin) {
        console.log("WhatsApp new login detected; credentials updating.");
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

        // 401 (loggedOut): credentials are invalid/revoked -> wipe auth_info, do not loop
        if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
          console.warn("Session logged out (401). Clearing auth_info; pair again via /pair.");
          clearAuthDir();
          sock = null;
          return;
        }

        // 440 (connectionReplaced): another client took over -> stop auto-looping
        if (statusCode === DisconnectReason.connectionReplaced || statusCode === 440) {
          console.warn("Session replaced by another client (440). Stopping auto-reconnect.");
          return;
        }

        // 515 (restartRequired): expected after pairing/handshake -> reconnect immediately
        if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
          scheduleReconnect(250, "restartRequired_515");
          return;
        }

        // Transient errors (408, 428, 500, 503, unknown): short backoff
        scheduleReconnect(3000, reasonLabel);
      }
    });
  } finally {
    isStarting = false;
  }
}

// Health check for Koyeb
app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "whatsapp-otp-service",
    whatsapp_connected: isConnected,
    dry_run: DRY_RUN,
    last_disconnect: lastDisconnectInfo,
  });
});

// Simple Web UI to Generate Pair Code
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
              resEl.innerHTML = "Pair Code: <h2>" + data.code + "</h2>Open WhatsApp → Linked Devices → Link with phone number";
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

// Clear stale auth and restart socket cleanly
app.post("/reset-auth", verifyApiKey, async (req, res) => {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  isConnected = false;
  try {
    sock?.end?.(new Error("Manual auth reset"));
  } catch (_) {}
  sock = null;
  clearAuthDir();
  await startWhatsApp();
  res.json({ status: "auth_reset_and_restarted" });
});

// Generate 8-digit Pair Code
app.post("/pair", verifyApiKey, async (req, res) => {
  if (!sock) return res.status(503).json({ error: "Socket not ready yet" });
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

// Send OTP Endpoint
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
    return res.status(503).json({ error: "WhatsApp not connected", last_disconnect: lastDisconnectInfo });
  }

  const jid = `${phone}@s.whatsapp.net`;
  try {
    await sock.sendMessage(jid, {
      text: `Your OTP code is: *${otp}*\nDo not share this code with anyone.`,
    });
    lastSentMap.set(phone, now);
    res.json({ status: "sent", to: phone });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, "0.0.0.0", async () => {
  console.log(`Server running on port ${PORT}`);
  await startWhatsApp();
});
