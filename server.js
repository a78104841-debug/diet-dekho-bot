require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { generateGeminiReply } = require('./gemini');
const { sendWhatsAppMessage } = require('./whatsapp');
const { pushLeadToNeoDove } = require('./neodove');
const { scheduleFollowup, cancelFollowup, checkAndExecuteDueFollowups } = require('./followup');
const { getISTTimeInfo, cleanHumanName, stripEmojis, getSuggestedCallSlots, extractVitalsDeterministically, handleDeterministicFallback, detectCustomerLanguage, normalizePhone10, parseCsvContacts, convertGoogleUrlToCsv } = require('./utils');

const app = express();
app.use(express.json({ limit: '50mb' }));
// Serve optimized transformation photos
app.use('/media', express.static(path.join(__dirname, 'public/media')));

// File-backed session persistence so user details are NEVER lost on restart
const DATA_DIR = path.join(__dirname, 'data');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// In-memory cache synced with disk
const sessions = new Map();

function loadSessionsFromDisk() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      const data = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
      for (const [phone, session] of Object.entries(data)) {
        sessions.set(phone, session);
      }
      console.log(`[Persistence] Loaded ${sessions.size} sessions from disk.`);
      // Check if any follow-up became due while restarting
      setTimeout(() => {
        checkAndExecuteDueFollowups(sessions, saveSessionsToDisk).catch(e => {});
      }, 5000);
    }
  } catch (err) {
    console.error('[Persistence] Error loading sessions:', err.message);
  }
}

function saveSessionsToDisk() {
  try {
    const obj = {};
    for (const [phone, session] of sessions.entries()) {
      obj[phone] = session;
    }
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (err) {
    console.error('[Persistence] Error saving sessions:', err.message);
  }
}

loadSessionsFromDisk();

// File-backed Uploaded Contacts (Finbite CSV Import) persistence
const CONTACTS_FILE = path.join(DATA_DIR, 'contacts.json');
const uploadedContacts = new Map();

function loadContactsFromDisk() {
  try {
    if (fs.existsSync(CONTACTS_FILE)) {
      const data = JSON.parse(fs.readFileSync(CONTACTS_FILE, 'utf8'));
      for (const [phone10, name] of Object.entries(data)) {
        uploadedContacts.set(phone10, name);
      }
      console.log(`[Contacts] Loaded ${uploadedContacts.size} CSV contacts from disk.`);
    }
  } catch (err) {
    console.error('[Contacts] Error loading contacts:', err.message);
  }
}

function saveContactsToDisk() {
  try {
    const obj = {};
    for (const [phone10, name] of uploadedContacts.entries()) {
      obj[phone10] = name;
    }
    fs.writeFileSync(CONTACTS_FILE, JSON.stringify(obj), 'utf8');
  } catch (err) {
    console.error('[Contacts] Error saving contacts:', err.message);
  }
}

loadContactsFromDisk();

// Admin Authentication Middleware (Protects /upload-contacts, /api/contacts/*, /api/leads, /debug)
// Set ADMIN_PASSWORD in Render Environment Variables! Fallback is WEBHOOK_VERIFY_TOKEN.
function requireAdminAuth(req, res, next) {
  const secret = process.env.ADMIN_PASSWORD || process.env.WEBHOOK_VERIFY_TOKEN || 'dietdekho_secure_token_123';

  // 1. Check x-admin-password header or ?key= query param
  const headerKey = req.headers['x-admin-password'] || req.query.key;
  if (headerKey && headerKey === secret) {
    return next();
  }

  // 2. Check HTTP Basic Auth (Username can be anything e.g. "admin", Password must match secret)
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
      const colonIdx = decoded.indexOf(':');
      const pass = colonIdx !== -1 ? decoded.slice(colonIdx + 1) : decoded;
      if (pass === secret) {
        return next();
      }
    } catch (e) {}
  }

  res.setHeader('WWW-Authenticate', 'Basic realm="Diet Dekho Admin (Enter Admin Password)"');
  return res.status(401).json({ status: 'unauthorized', error: 'Password required to access this page.' });
}

// Helper: Download and import CSV from a Google Sheet / Google Drive / CSV URL
async function syncContactsFromGoogleUrl(rawUrl, replaceExisting = false) {
  const csvUrl = convertGoogleUrlToCsv(rawUrl);
  console.log(`[Contacts Google Sync] Fetching CSV from ${csvUrl}...`);
  const response = await axios.get(csvUrl, {
    timeout: 30000,
    maxContentLength: 50 * 1024 * 1024,
    maxBodyLength: 50 * 1024 * 1024,
    responseType: 'text',
    headers: { 'User-Agent': 'Mozilla/5.0' }
  });
  const csvText = typeof response.data === 'string' ? response.data : String(response.data || '');
  if (!csvText || csvText.trim().startsWith('<!DOCTYPE html') || csvText.trim().startsWith('<html')) {
    throw new Error('Google link returned an HTML login page instead of CSV. Please set Google Sheet sharing to "Anyone with the link can view" or use "File -> Share -> Publish to web -> CSV".');
  }
  const parsed = parseCsvContacts(csvText);
  if (replaceExisting) {
    uploadedContacts.clear();
  }
  for (const c of parsed.contacts) {
    uploadedContacts.set(c.phone10, { name: c.name, email: c.email || null, city: c.city || null });
    for (const [sessPhone, sess] of sessions.entries()) {
      if (normalizePhone10(sessPhone) === c.phone10) {
        sess.leadData = sess.leadData || {};
        sess.leadData.csvName = c.name;
        sess.leadData.name = c.name;
        if (c.email) sess.leadData.email = c.email;
        if (c.city) sess.leadData.city = c.city;
        sess.leadData.confirmedNameInChat = true;
      }
    }
  }
  saveContactsToDisk();
  saveSessionsToDisk();
  console.log(`✅ [Contacts Google Sync] Imported ${parsed.contacts.length} contacts (Total: ${uploadedContacts.size})`);
  return parsed;
}

// Auto-sync on startup if GOOGLE_SHEET_CSV_URL is configured in Render Environment Variables
if (process.env.GOOGLE_SHEET_CSV_URL) {
  setTimeout(() => {
    syncContactsFromGoogleUrl(process.env.GOOGLE_SHEET_CSV_URL, false).catch(err => {
      console.error('[Contacts Startup Sync Error]:', err.message);
    });
  }, 3000);
}

// Password-Protected HTML Page for Syncing Google Sheet / CSV Contacts
app.get('/upload-contacts', requireAdminAuth, (req, res) => {
  res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Diet Dekho - Protected Contact Sync</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f6f8fa; color: #1f2328; margin: 0; padding: 32px 16px; }
    .card { max-width: 580px; margin: 0 auto; background: #fff; border: 1px solid #d0d7de; border-radius: 12px; padding: 28px; box-shadow: 0 4px 16px rgba(0,0,0,0.06); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    h2 { font-size: 15px; margin: 22px 0 8px; color: #1f2328; }
    p { font-size: 14px; color: #57606a; margin: 0 0 16px; line-height: 1.5; }
    .stat { background: #ddf4ff; border: 1px solid #54aeff; color: #0969da; padding: 10px 14px; border-radius: 8px; font-size: 14px; font-weight: 600; margin-bottom: 18px; }
    input[type="text"], input[type="file"] { display: block; width: 100%; padding: 11px 12px; border: 1px solid #afb8c1; border-radius: 8px; background: #f6f8fa; box-sizing: border-box; margin-bottom: 12px; font-size: 14px; }
    label { font-size: 13px; color: #57606a; display: flex; align-items: center; gap: 8px; margin-bottom: 14px; }
    button { background: #1f883d; color: #fff; border: none; padding: 11px 16px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; width: 100%; }
    button:hover { background: #1a7f37; }
    button.secondary { background: #0969da; }
    button.secondary:hover { background: #0550ae; }
    hr { border: none; border-top: 1px solid #d8dee4; margin: 22px 0; }
    .msg { margin-top: 16px; padding: 12px; border-radius: 8px; font-size: 14px; display: none; }
    .ok { background: #dafbe1; border: 1px solid #4ac26b; color: #116329; }
    .err { background: #ffebe9; border: 1px solid #ff8182; color: #cf222e; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Diet Dekho - Protected Contact Sync</h1>
    <p>This page is password-protected. Sync your <strong>Lead Name</strong> and <strong>Phone</strong> list from Google Sheets (recommended for large files) or upload a CSV file.</p>
    <div class="stat">Currently Stored Contacts: <span id="count">${uploadedContacts.size}</span></div>

    <h2>Option 1: Sync via Google Sheet / Drive Link (Best for Large Files)</h2>
    <input type="text" id="googleUrl" placeholder="Paste Google Sheet URL (e.g. https://docs.google.com/spreadsheets/d/...)" />
    <label><input type="checkbox" id="replaceGoogle" /> Replace all existing contacts</label>
    <button class="secondary" onclick="syncGoogle()">Sync from Google Link</button>

    <hr />

    <h2>Option 2: Upload Local CSV File</h2>
    <input type="file" id="csvFile" accept=".csv,text/csv" />
    <label><input type="checkbox" id="replaceMode" /> Replace all existing contacts</label>
    <button onclick="uploadCsv()">Upload & Sync CSV</button>

    <div id="statusMsg" class="msg"></div>
  </div>
  <script>
    async function syncGoogle() {
      const url = document.getElementById('googleUrl').value.trim();
      const msg = document.getElementById('statusMsg');
      if (!url) {
        msg.className = 'msg err'; msg.style.display = 'block'; msg.textContent = 'Please paste a Google Sheet or Google Drive link first.';
        return;
      }
      const replaceExisting = document.getElementById('replaceGoogle').checked;
      msg.className = 'msg ok'; msg.style.display = 'block'; msg.textContent = 'Syncing large file from Google... Please wait.';
      try {
        const res = await fetch('/api/contacts/sync-google', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, replaceExisting })
        });
        const data = await res.json();
        if (data.status === 'ok') {
          document.getElementById('count').textContent = data.totalStored;
          msg.className = 'msg ok';
          msg.textContent = 'Success! Synced ' + data.importedCount + ' contacts (Name col: ' + (data.detectedNameCol || 'N/A') + ', Phone col: ' + (data.detectedPhoneCol || 'N/A') + '). Total stored: ' + data.totalStored;
        } else {
          msg.className = 'msg err';
          msg.textContent = 'Error: ' + (data.error || 'Sync failed');
        }
      } catch (e) {
        msg.className = 'msg err';
        msg.textContent = 'Network error: ' + e.message;
      }
    }

    async function uploadCsv() {
      const fileInput = document.getElementById('csvFile');
      const msg = document.getElementById('statusMsg');
      if (!fileInput.files || !fileInput.files[0]) {
        msg.className = 'msg err'; msg.style.display = 'block'; msg.textContent = 'Please select a CSV file first.';
        return;
      }
      const csvText = await fileInput.files[0].text();
      const replaceExisting = document.getElementById('replaceMode').checked;
      msg.className = 'msg ok'; msg.style.display = 'block'; msg.textContent = 'Uploading...';
      try {
        const res = await fetch('/api/contacts/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ csvText, replaceExisting })
        });
        const data = await res.json();
        if (data.status === 'ok') {
          document.getElementById('count').textContent = data.totalStored;
          msg.className = 'msg ok';
          msg.textContent = 'Success! Imported ' + data.importedCount + ' contacts (Name col: ' + (data.detectedNameCol || 'N/A') + ', Phone col: ' + (data.detectedPhoneCol || 'N/A') + '). Total stored: ' + data.totalStored;
        } else {
          msg.className = 'msg err';
          msg.textContent = 'Error: ' + (data.error || 'Upload failed');
        }
      } catch (e) {
        msg.className = 'msg err';
        msg.textContent = 'Network error: ' + e.message;
      }
    }
  </script>
</body>
</html>`);
});

app.post('/api/contacts/sync-google', requireAdminAuth, async (req, res) => {
  try {
    const { url, replaceExisting } = req.body || {};
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ status: 'error', error: 'Google Sheet/Drive URL is required' });
    }
    const parsed = await syncContactsFromGoogleUrl(url, Boolean(replaceExisting));
    res.json({
      status: 'ok',
      importedCount: parsed.contacts.length,
      skippedRows: parsed.skippedRows,
      totalStored: uploadedContacts.size,
      detectedNameCol: parsed.detectedNameCol,
      detectedPhoneCol: parsed.detectedPhoneCol
    });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

app.post('/api/contacts/upload', requireAdminAuth, (req, res) => {
  try {
    const { csvText, replaceExisting } = req.body || {};
    if (!csvText || typeof csvText !== 'string') {
      return res.status(400).json({ status: 'error', error: 'csvText is required' });
    }
    const parsed = parseCsvContacts(csvText);
    if (replaceExisting) {
      uploadedContacts.clear();
    }
    for (const c of parsed.contacts) {
      uploadedContacts.set(c.phone10, { name: c.name, email: c.email || null, city: c.city || null });
      // Also update active session in memory if already chatting
      for (const [sessPhone, sess] of sessions.entries()) {
        if (normalizePhone10(sessPhone) === c.phone10) {
          sess.leadData = sess.leadData || {};
          sess.leadData.csvName = c.name;
          sess.leadData.name = c.name;
          if (c.email) sess.leadData.email = c.email;
          if (c.city) sess.leadData.city = c.city;
          sess.leadData.confirmedNameInChat = true;
        }
      }
    }
    saveContactsToDisk();
    saveSessionsToDisk();
    console.log(`[Contacts Upload] Imported ${parsed.contacts.length} contacts (Total: ${uploadedContacts.size})`);
    res.json({
      status: 'ok',
      importedCount: parsed.contacts.length,
      skippedRows: parsed.skippedRows,
      totalStored: uploadedContacts.size,
      detectedNameCol: parsed.detectedNameCol,
      detectedPhoneCol: parsed.detectedPhoneCol
    });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

app.get('/api/contacts', requireAdminAuth, (req, res) => {
  const lookup = req.query.phone ? normalizePhone10(req.query.phone) : null;
  if (lookup) {
    const entry = uploadedContacts.get(lookup);
    if (!entry) return res.json({ phone10: lookup, name: null, email: null, city: null });
    if (typeof entry === 'string') return res.json({ phone10: lookup, name: entry, email: null, city: null });
    return res.json({ phone10: lookup, name: entry.name || null, email: entry.email || null, city: entry.city || null });
  }
  res.json({ totalContacts: uploadedContacts.size });
});

// In-memory debug logs
const debugLogs = [];
function addDebugLog(msg, data = null) {
  const entry = { time: new Date().toISOString(), msg, data };
  debugLogs.push(entry);
  if (debugLogs.length > 50) debugLogs.shift();
  console.log(`[${entry.time}] ${msg}`, data ? JSON.stringify(data) : '');
}

app.get('/debug', requireAdminAuth, (req, res) => {
  res.json({
    status: 'online',
    totalSessions: sessions.size,
    recentLogs: debugLogs.slice(-20)
  });
});

// Comprehensive Lead Intelligence Endpoint
app.get('/api/leads', requireAdminAuth, (req, res) => {
  const allLeads = [];
  for (const [phone, sess] of sessions.entries()) {
    const lastMsg = sess.history && sess.history.length > 0 ? sess.history[sess.history.length - 1] : null;
    allLeads.push({
      phone,
      name: sess.leadData?.csvName || sess.leadData?.name || 'Unknown',
      stage: sess.leadData?.lead_stage || (sess.leadData?.preferred_call_time ? 'appointment_booked' : (sess.history.length > 2 ? 'discovery' : 'fresh_lead')),
      goal: sess.leadData?.goal || 'Weight Loss',
      age: sess.leadData?.age || null,
      height: sess.leadData?.height || null,
      current_weight: sess.leadData?.current_weight || null,
      target_weight: sess.leadData?.target_weight || null,
      start_timeline: sess.leadData?.start_timeline || null,
      medical_conditions: sess.leadData?.medical_conditions || null,
      call_time: sess.leadData?.preferred_call_time || null,
      is_paid_comfortable: sess.leadData?.is_paid_comfortable !== undefined ? sess.leadData?.is_paid_comfortable : null,
      followupPending: sess.followupPending || false,
      followupCount: sess.followupCount || 0,
      totalMessages: sess.history?.length || 0,
      lastMessage: lastMsg ? { role: lastMsg.role, text: lastMsg.text?.substring(0, 120) } : null,
      lastUpdated: sess.lastUpdated || null
    });
  }
  res.json({
    timestamp: new Date().toISOString(),
    totalLeads: allLeads.length,
    leads: allLeads
  });
});

// Deduplication cache for message IDs
const processedMessageIds = new Set();

function getSession(phone) {
  if (!sessions.has(phone)) {
    sessions.set(phone, {
      history: [],
      leadData: {},
      interactionId: null,
      lastUpdated: new Date()
    });
    saveSessionsToDisk();
  }
  return sessions.get(phone);
}

// 1. Health check & Ping endpoints
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'online',
    service: 'Diet Dekho WhatsApp AI Lead Bot (v3)',
    timestamp: new Date().toISOString()
  });
});

app.get('/ping', (req, res) => {
  res.status(200).send('pong');
});

// Follow-up Cron & Health Endpoint (hit by external pingers to keep alive & trigger follow-ups)
app.get('/cron/followup', async (req, res) => {
  try {
    await checkAndExecuteDueFollowups(sessions, saveSessionsToDisk);
    let pendingCount = 0;
    for (const s of sessions.values()) {
      if (s.followupPending) pendingCount++;
    }
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      activeSessions: sessions.size,
      pendingFollowups: pendingCount
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Webhook verification endpoint (GET)
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode && token) {
    if (token === (process.env.WEBHOOK_VERIFY_TOKEN || 'dietdekho_secure_token_123')) {
      console.log('[Webhook Verification] Successfully verified challenge.');
      return res.status(200).send(challenge);
    }
    return res.sendStatus(403);
  }

  res.status(200).send('Diet Dekho Webhook Endpoint is Ready.');
});

// 3. Webhook listener endpoint (POST)
app.post('/webhook', async (req, res) => {
  res.status(200).json({ status: 'received' });

  try {
    const body = req.body;
    addDebugLog('Incoming Webhook', body);

    // Handle Finbite Contact Sync Webhooks (contact_created / contact_updated / lead_created)
    const eventType = String(body.event || body.type || '').toLowerCase();
    if (['contact_created', 'contact_updated', 'lead_created'].includes(eventType)) {
      const cData = body.data?.contact || body.data || body;
      const rawPhone = cData.phone || cData.phoneNumber || cData.mobile || cData.whatsappNumber || cData.senderPhoneNumber || cData.number || '';
      const combinedName = cData.firstName && cData.lastName ? `${cData.firstName} ${cData.lastName}` : null;
      const rawName = cData.name || cData.fullName || cData.leadName || cData['Lead Name'] || combinedName || cData.firstName || '';

      const phone10 = normalizePhone10(rawPhone);
      const cleanCsvName = String(rawName).replace(/\s+/g, ' ').trim();

      if (phone10.length === 10 && cleanCsvName && cleanCsvName.toLowerCase() !== 'unknown') {
        uploadedContacts.set(phone10, cleanCsvName);
        saveContactsToDisk();

        for (const [sessPhone, sess] of sessions.entries()) {
          if (normalizePhone10(sessPhone) === phone10) {
            sess.leadData = sess.leadData || {};
            sess.leadData.csvName = cleanCsvName;
            sess.leadData.name = cleanCsvName;
            sess.leadData.confirmedNameInChat = true;
          }
        }
        saveSessionsToDisk();
        console.log(`📇 [Finbite Contact Sync] (${eventType}) Saved "${cleanCsvName}" for ${phone10}`);
      }
      return;
    }

    let senderPhone = null;
    let senderName = null;
    let incomingText = null;
    let messageId = null;

    if (body.data) {
      senderPhone = body.data.senderPhoneNumber;
      senderName = body.data.senderName || body.data.contact?.name || body.data.sender?.name || null;
      messageId = body.data.messageId;
      // Extract from all possible WhatsApp / Finbite message types (text, button, interactive buttonReply, listReply)
      incomingText = body.data.content?.text ||
                     body.data.content?.button?.text ||
                     body.data.content?.button?.payload ||
                     body.data.content?.buttonReply?.title ||
                     body.data.content?.buttonReply?.id ||
                     body.data.content?.interactive?.button_reply?.title ||
                     body.data.content?.interactive?.button_reply?.id ||
                     body.data.content?.interactive?.list_reply?.title ||
                     body.data.text ||
                     body.data.button?.text ||
                     body.data.button?.payload ||
                     '';
    } else if (body.entry?.[0]?.changes?.[0]?.value?.messages?.[0]) {
      const msg = body.entry[0].changes[0].value.messages[0];
      const contact = body.entry[0].changes[0].value.contacts?.[0];
      senderPhone = msg.from;
      senderName = contact?.profile?.name || null;
      messageId = msg.id;
      incomingText = msg.text?.body ||
                     msg.button?.text ||
                     msg.button?.payload ||
                     msg.interactive?.button_reply?.title ||
                     msg.interactive?.button_reply?.id ||
                     msg.interactive?.list_reply?.title ||
                     '';
    } else if (body.sender || body.from || body.phone) {
      senderPhone = body.sender || body.from || body.phone;
      senderName = body.senderName || body.name || null;
      messageId = body.messageId || `${senderPhone}_${Date.now()}`;
      incomingText = body.text ||
                     body.message ||
                     body.content?.text ||
                     body.content?.button?.text ||
                     body.content?.buttonReply?.title ||
                     body.button?.text ||
                     '';
    }

    if (!senderPhone || !incomingText || incomingText.trim() === '') {
      return;
    }

    if (messageId && processedMessageIds.has(messageId)) {
      console.log(`[Webhook] Duplicate messageId ${messageId} ignored.`);
      return;
    }
    if (messageId) {
      processedMessageIds.add(messageId);
      setTimeout(() => processedMessageIds.delete(messageId), 10 * 60 * 1000);
    }

    addDebugLog(`Message Received from ${senderPhone}: "${incomingText}"`);
    const session = getSession(senderPhone);
    session.leadData = session.leadData || {};

    // Track customer's preferred language strictly:
    // Start as 'en' (English first message). Only switch to 'hi' or 'hinglish' if customer writes in Hindi/Hinglish or requests Hindi.
    const detectedLang = detectCustomerLanguage(incomingText);
    if (!session.leadData.language) {
      session.leadData.language = 'en';
    }
    if (detectedLang === 'hi' || detectedLang === 'hinglish') {
      session.leadData.language = detectedLang;
    }

    // Name Resolution Priority:
    // 1. Uploaded Finbite CSV Contact Name (HIGHEST PRIORITY - overrides WhatsApp senderName)
    // 2. Confirmed name given by customer in chat
    // 3. NEVER use WhatsApp senderName in NeoDove CRM or bot replies
    const phone10 = normalizePhone10(senderPhone);
    const rawCsvEntry = uploadedContacts.get(phone10);
    const csvUploadedName = typeof rawCsvEntry === 'string' ? rawCsvEntry : rawCsvEntry?.name;
    const csvUploadedEmail = typeof rawCsvEntry === 'object' ? rawCsvEntry?.email : null;
    const csvUploadedCity = typeof rawCsvEntry === 'object' ? rawCsvEntry?.city : null;

    if (csvUploadedName) {
      session.leadData.csvName = csvUploadedName;
      session.leadData.name = csvUploadedName;
      if (csvUploadedEmail) session.leadData.email = csvUploadedEmail;
      if (csvUploadedCity) session.leadData.city = csvUploadedCity;
      session.leadData.confirmedNameInChat = true;
      console.log(`📋 [CSV Name Matched] Using uploaded Finbite CSV name "${csvUploadedName}" for ${senderPhone}`);
    } else if (senderName && typeof senderName === 'string' && senderName.trim().length > 0) {
      // Keep raw senderName only for internal debug logging, NEVER send to NeoDove or greet with it
      session.leadData.finbiteRawName = senderName.trim();
      if (!session.leadData.confirmedNameInChat) {
        session.leadData.name = null;
      }
    }

    cancelFollowup(senderPhone, session, saveSessionsToDisk);

    // Re-opt-in Guard: If an opted-out user replies "START", reactivate and send Step 1 welcome
    const normalizedInput = incomingText.trim().toLowerCase();
    if (normalizedInput === 'start' && session.leadData?.lead_stage === 'opted_out') {
      console.log(`✅ [Re-Opt-In START] User ${senderPhone} replied START. Reactivating session.`);
      session.leadData.lead_stage = 'fresh_lead';
      session.history = [];
    }

    // Native Opt-Out Guard: Only treat "NO" as opt-out on initial broadcast button click or turn 0.
    // If user is already chatting (e.g. answering "Do you have medical conditions? -> No"), do NOT suppress!
    const isExplicitOptOut = normalizedInput === 'stop' || normalizedInput === 'unsubscribe';
    const isBroadcastNo = (normalizedInput === 'no' || normalizedInput === 'nahi') &&
                          (body.data?.messageType === 'button' || session.history.length === 0);

    if (isExplicitOptOut || isBroadcastNo) {
      console.log(`[Opt-Out] User ${senderPhone} replied "${incomingText}". Sending official unsubscribe + WhatsApp Channel message.`);
      session.leadData = session.leadData || {};
      session.leadData.lead_stage = 'opted_out';
      session.followupPending = false;
      session.followupDueAt = null;

      const optOutMsg = `You have been *unsubscribed* from Diet Dekho messages.\nYou will no longer receive updates from us.\nIf you wish to receive messages again in the future, reply *START*.\n\nYou may still choose to follow our official WhatsApp Channel for general health tips and updates:- https://whatsapp.com/channel/0029VbA0kswFcowDebUt2t0r\n\nThank you.`;

      session.history.push({ role: 'user', text: incomingText });
      session.history.push({ role: 'model', text: optOutMsg });
      session.lastUpdated = new Date();

      await sendWhatsAppMessage(senderPhone, optOutMsg);
      saveSessionsToDisk();
      return;
    }

    // WhatsApp Business Automated Away / Auto-Reply Guard:
    // Prevents auto-responders like "Thank you for your message. We're unavailable right now..." from triggering "right now" call booking or NeoDove CRM push!
    const isWhatsAppAutoReply = /thank you for (your message|contacting)|we['’]?re unavailable|currently unavailable|away right now|not available right now|will respond as soon as possible|get back to you (as soon as possible|soon)|out of office|auto[- ]?reply|automated message|unable to take your/i.test(normalizedInput);
    if (isWhatsAppAutoReply) {
      console.log(`🤖 [Auto-Reply Ignored] User ${senderPhone} sent automated WhatsApp away message: "${incomingText}". Suppressing reply and skipping CRM booking.`);
      session.followupPending = false;
      saveSessionsToDisk();
      return;
    }

    // Call Booked Guard: Once call is booked, any affirmative reply ("Yes", "Ok", "Haan", etc.) confirms appointment and NEVER restarts funnel
    const isCallAlreadyBooked = Boolean(
      (session.leadData?.preferred_call_time && String(session.leadData.preferred_call_time).trim() !== '') ||
      session.leadData?.lead_stage === 'appointment_booked'
    );

    // Missed Call / Telecaller SLA Complaint Guard:
    // If user complains about not receiving a call ("Mujhe call nahi aya", "call nahi kiya", "nobody called", etc.)
    const missedCallPatterns = /call nahi (aaya|aya|aayi|ayi|kiya|kia|lagi|mili)|phone nahi (aaya|aya|kiya|kia)|kisi ne call nahi|nobody called|call nahi hua|call nahi mila|waiting for call|call kyu nahi (aaya|aya|kiya)|call nhi aaya/i;
    const isMissedCallComplaint = missedCallPatterns.test(incomingText) || 
      (isCallAlreadyBooked && (normalizedInput === '1baje' || normalizedInput === '1 baje' || normalizedInput === 'call'));

    if (isMissedCallComplaint) {
      console.log(`🚨 [MISSED CALL COMPLAINT] User ${senderPhone} complained: "${incomingText}". Triggering priority apology and escalation.`);
      
      const clientName = session.leadData?.name ? `${session.leadData.name} जी` : 'जी';
      const apologyReply = `नमस्ते ${clientName}! समय पर कॉल न पहुँच पाने के लिए हम दिल से माफ़ी चाहते हैं। हमारी कॉलिंग टीम में तकनीकी समस्या के कारण यह देरी हुई।\n\nमैंने आपकी प्रोफ़ाइल को हमारे सीनियर हेल्थ एक्सपर्ट के पास 'अर्जेंट प्रायोरिटी' पर भेज दिया है। क्या अगले 10 मिनट में आपसे बात करना संभव होगा, या आप कोई दूसरा समय पसंद करेंगे?`;

      session.leadData.lead_stage = 'urgent_callback';
      session.leadData.lead_temperature = 'hot';
      session.history.push({ role: 'user', text: incomingText });
      session.history.push({ role: 'model', text: apologyReply });
      session.lastUpdated = new Date();

      await sendWhatsAppMessage(senderPhone, apologyReply);
      await pushLeadToNeoDove({
        ...session.leadData,
        lead_stage: 'urgent_callback',
        lead_temperature: 'hot',
        summary: `URGENT: Customer complained on WhatsApp: "${incomingText}". Missed scheduled call. Immediate callback required.`
      }, senderPhone, true);

      saveSessionsToDisk();
      return;
    }

    // "Tum AI ho kya" / Bot Detection Guard:
    const isAiQuery = /tum ai ho|are you (an )?ai|bot ho ky[aq]|robot ho ky[aq]|machine ho ky[aq]|ai ho ky[aq]/i.test(incomingText);
    if (isAiQuery) {
      console.log(`🤖 [AI Query Guard] User ${senderPhone} asked "${incomingText}". Responding with human assistant empathy.`);
      const clientName = session.leadData?.name ? `${session.leadData.name} जी` : 'जी';
      const aiReply = `जी ${clientName}, मैं डाइट देखो की डिजिटल असिस्टेंट आन्या हूँ। आपकी डाइट और पूरा मील प्लान हमारे हॉस्पिटल-अनुभवी सीनियर क्लीनिकल डाइटिशियंस ही बनाते हैं। आपसे हुई किसी भी असुविधा के लिए मैं माफ़ी चाहती हूँ। क्या मैं सीधे हमारे सीनियर हेल्थ एक्सपर्ट को बोलूँ कि वे आपसे अभी कॉल पर बात करें?`;

      session.history.push({ role: 'user', text: incomingText });
      session.history.push({ role: 'model', text: aiReply });
      session.lastUpdated = new Date();

      await sendWhatsAppMessage(senderPhone, aiReply);
      saveSessionsToDisk();
      return;
    }

    // Call Booked Guard: Once call is booked, NEVER restart discovery or ask for vitals again!
    if (isCallAlreadyBooked) {
      // A. Check for Cancellation / Rejection
      const isRejectionOrCancel = /\b(not interested|cancel|nahi chahiye|nhi chahiye|mat karna|rehnedo|rehne do)\b/i.test(normalizedInput);
      if (isRejectionOrCancel) {
        session.leadData.lead_stage = 'not_interested';
        session.leadData.is_paid_comfortable = false;
        session.followupPending = false;
        session.followupDueAt = null;
        const cancelReply = `ठीक है, कोई बात नहीं! हमने आपकी कॉल रिक्वेस्ट कैंसिल कर दी है। भविष्य में कभी भी स्वस्थ घर के खाने से वेट लॉस के लिए आप हमें संपर्क कर सकते हैं।`;
        session.history.push({ role: 'user', text: incomingText });
        session.history.push({ role: 'model', text: cancelReply });
        session.lastUpdated = new Date();
        await sendWhatsAppMessage(senderPhone, cancelReply);
        await pushLeadToNeoDove(session.leadData, senderPhone, true);
        saveSessionsToDisk();
        return;
      }

      // B. Check for Reschedule Request OR Explicit New Time (e.g. "5pm", "change to 5:30")
      const isReschedule = /change|badal|dusra time|reschedule|koi aur time|dusre time|agli baar|agle din/i.test(normalizedInput);
      const isDirectNewTime = /^(\d{1,2}(?::\d{2})?\s*(?:am|pm|baje)|(?:kal|aaj)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm|baje)?)$/i.test(normalizedInput);
      const slotMatch = normalizedInput.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm|baje)?|subah|dopahar|shaam|kal|aaj)/i);
      if ((isReschedule || isDirectNewTime) && slotMatch) {
        const newSlot = incomingText.trim();
        session.leadData.preferred_call_time = newSlot;
        const lang = session.leadData.language || 'en';
        const rescheduleReply = lang === 'en'
          ? `Got it! I have updated your 10-minute consultation call to ${newSlot}. Our Senior Health Expert will call you at that time.`
          : `ज़रूर! मैंने आपकी कॉल का समय बदलकर ${newSlot} कर दिया है। हमारे सीनियर हेल्थ एक्सपर्ट आपसे इसी समय पर बात करेंगे।`;
        session.history.push({ role: 'user', text: incomingText });
        session.history.push({ role: 'model', text: rescheduleReply });
        session.lastUpdated = new Date();
        await sendWhatsAppMessage(senderPhone, rescheduleReply);
        await pushLeadToNeoDove(session.leadData, senderPhone, true);
        saveSessionsToDisk();
        return;
      }

      // C. Check for Pricing / Charges / Fees Questions:
      const isPricingQuery = /\b(charges?|fees?|price|pricing|cost|kitna lagega|kitne paise|kitna charge|kitni fees|plan price|rate|subscription|package)\b/i.test(normalizedInput);
      if (isPricingQuery) {
        console.log(`💰 [Booked Lead Pricing Query] User ${senderPhone} asked about charges: "${incomingText}". Providing official 12-plans explanation.`);
        const callTime = session.leadData.preferred_call_time || 'scheduled time';
        const lang = session.leadData.language || detectCustomerLanguage(incomingText);

        let pricingReply;
        if (lang === 'en') {
          pricingReply = `Diet Dekho has 12 different diet plans, and each one is customized to your health profile and goals. When our team calls you (${callTime}), they will guide you on which plan suits you best, what benefits you can expect, and the pricing. If you like everything, you can join right away.`;
        } else if (lang === 'hinglish') {
          pricingReply = `Diet Dekho me 12 alag-alag diet plans hote hain, aur har plan aapki health profile aur goals ke hisab se customize hota hai. Jab hamari team aapko call karegi (${callTime}), to wo aapko acche se guide karenge ki aapke liye kaun sa plan suitable hai, usme aapko kya benefits milenge aur uske prices kya hain. Agar aapko sab kuch pasand aaye, to aap usi samay join bhi kar sakte hain.`;
        } else {
          pricingReply = `Diet Dekho में 12 अलग-अलग डाइट प्लान्स होते हैं, और हर प्लान आपकी हेल्थ प्रोफाइल और गोल्स के हिसाब से कस्टमाइज़ होता है। जब हमारी टीम आपको कॉल करेगी (${callTime}), तो वे आपको अच्छे से गाइड करेंगे कि आपके लिए कौन सा प्लान सूटेबल है, उसमें आपको क्या बेनिफिट्स मिलेंगे और उसके प्राइसेज़ क्या हैं। अगर आपको सब कुछ पसंद आए, तो आप उसी समय ज्वाइन भी कर सकते हैं।`;
        }

        const cleanReply = stripEmojis(pricingReply);
        session.history.push({ role: 'user', text: incomingText });
        session.history.push({ role: 'model', text: cleanReply });
        session.lastUpdated = new Date();

        await sendWhatsAppMessage(senderPhone, cleanReply);
        saveSessionsToDisk();
        return;
      }

      // D. Silent Acknowledgment Guard:
      // Once a call is already booked and confirmed, NEVER spam or repeat the confirmation message on "ok", "ok mam", "pm", "waiting", "no issues", "thanks", etc.!
      const isSimpleAckOrClosing = /^(ok+|okay|ok\s*mam|ok\s*sir|ok\s*fine.*|fine|waiting.*|i'?m waiting.*|no issues?.*|pm|am|yes|haan|ha|ji|sure|theek hai|done|thanks|thank you|shukriya|bilkul|alright|got it|noted|👍+|👌+)$/i.test(normalizedInput);
      if (isSimpleAckOrClosing) {
        console.log(`🤫 [Call Already Booked - Silent Ack] User ${senderPhone} sent acknowledgment "${incomingText}". Suppressing duplicate reply.`);
        session.history.push({ role: 'user', text: incomingText });
        session.lastUpdated = new Date();
        saveSessionsToDisk();
        return;
      }

      // E. For any other non-trivial message after booking, reply ONCE in their exact language and suppress further repeats
      if (session.leadData.postBookingReplySent) {
        console.log(`🤫 [Call Already Booked - Suppress Repeat] Already reassured ${senderPhone}. Staying silent on "${incomingText}".`);
        session.history.push({ role: 'user', text: incomingText });
        session.lastUpdated = new Date();
        saveSessionsToDisk();
        return;
      }

      const callTime = session.leadData.preferred_call_time || 'your scheduled time';
      const lang = session.leadData.language || 'en';
      console.log(`📞 [Call Already Booked Reassurance] User ${senderPhone} sent: "${incomingText}". Reassuring once (${lang}).`);

      let bookedReassuranceReply;
      if (lang === 'en') {
        const engName = session.leadData?.name ? `${session.leadData.name}` : '';
        bookedReassuranceReply = `Hi ${engName}! Your 10-minute customized consultation call is scheduled for ${callTime}. Our Senior Health Expert will call you directly at that time. If you wish to reschedule, please let us know your preferred time.`;
      } else if (lang === 'hinglish') {
        const clientName = session.leadData?.name ? `${session.leadData.name} ji` : 'ji';
        bookedReassuranceReply = `Namaste ${clientName}! Aapki 10-minute customized consultation call ${callTime} ke liye scheduled hai. Hamare Senior Health Expert aapse theek samay par phone par baat karenge. Agar aap time change karna chahte hain, to kripya naya time bata dein.`;
      } else {
        const clientName = session.leadData?.name ? `${session.leadData.name} जी` : 'जी';
        bookedReassuranceReply = `नमस्ते ${clientName}! आपकी 10-मिनट की कस्टमाइज़्ड कंसल्टेशन कॉल ${callTime} के लिए शेड्यूल्ड है। हमारे सीनियर हेल्थ एक्सपर्ट आपसे ठीक समय पर सीधे फ़ोन पर बात करेंगे। यदि आप समय बदलना चाहते हैं, तो कृपया नया समय बता दें।`;
      }

      session.leadData.postBookingReplySent = true;
      session.history.push({ role: 'user', text: incomingText });
      session.history.push({ role: 'model', text: bookedReassuranceReply });
      session.lastUpdated = new Date();

      await sendWhatsAppMessage(senderPhone, bookedReassuranceReply);
      saveSessionsToDisk();
      return;
    }

    // Fast-Path: ONLY when user clicks/types "YES" to the initial broadcast at Step 1 (NO call booked, NO vitals shared, NO active history)
    const hasAlreadySharedVitals = Boolean(session.leadData?.current_weight || session.leadData?.height || session.leadData?.age);
    const hasActiveHistory = Array.isArray(session.history) && session.history.length > 0;

    if ((normalizedInput === 'yes' || normalizedInput === 'haan' || normalizedInput === 'start') && !isCallAlreadyBooked && !hasAlreadySharedVitals && !hasActiveHistory) {
      console.log(`⚡ [Fast-Path YES] Initial broadcast response asking for Age, Weight & Height for ${senderPhone}...`);
      session.leadData = session.leadData || {};
      session.leadData.goal = 'Weight Loss';
      session.leadData.is_qualified = false;

      const istTime = getISTTimeInfo();
      const cleanName = session.leadData.name ? cleanHumanName(session.leadData.name) : null;

      let fastReply;
      if (cleanName) {
        fastReply = `Hi ${cleanName}! I am Aanya, Assistant at Diet Dekho.\n\nWe help you lose weight 100% naturally with homemade kitchen food—strictly zero supplements, zero protein powders, and zero starvation.\n\nTo help our Senior Health Coach customize your personal assessment, please share these 3 quick details:\n\n1. Your Age?\n2. Your Current Weight (in kg)?\n3. Your Height (in feet/inches or cm)?`;
      } else {
        fastReply = `Hi! I am Aanya, Assistant at Diet Dekho.\n\nWe help you lose weight 100% naturally with homemade kitchen food—strictly zero supplements, zero protein powders, and zero starvation.\n\nTo help our Senior Health Coach customize your personal assessment, please share these 3 quick details:\n\n1. Your Age?\n2. Your Current Weight (in kg)?\n3. Your Height (in feet/inches or cm)?`;
      }

      session.history.push({ role: 'user', text: incomingText });
      session.history.push({ role: 'model', text: fastReply });
      session.lastUpdated = new Date();

      await sendWhatsAppMessage(senderPhone, fastReply);

      // Register Fresh Lead in NeoDove immediately with CSV name or fallback (NEVER senderName)
      if (!session.leadData.alreadyCreatedInCrm) {
        await pushLeadToNeoDove({
          ...session.leadData,
          name: session.leadData.csvName || session.leadData.name || null,
          lead_stage: 'fresh_lead',
          lead_temperature: 'warm',
          is_qualified: false,
          summary: 'Tapped YES on 15kg broadcast campaign - awaiting age/weight/height.'
        }, senderPhone, false);
        session.leadData.alreadyCreatedInCrm = true;
      }

      saveSessionsToDisk();
      scheduleFollowup(senderPhone, session, saveSessionsToDisk);
      return;
    }

    // Deterministic Medical Answer Guard:
    // If previous bot message asked about health conditions and user answers "No" / "None" / "Nahi":
    const lastBotMessage = [...session.history].reverse().find(m => m.role === 'model')?.text || '';
    const isMedicalQuestionPending = /health conditions|thyroid|pcod|diabetes|bp|acidity|bimari/i.test(lastBotMessage);
    if (isMedicalQuestionPending && (!session.leadData.medical_conditions || session.leadData.medical_conditions === 'None')) {
      const lower = normalizedInput;
      if (['no', 'nahi', 'none', 'na', 'nothing', 'no disease', 'no issue', 'fit', 'normal', 'nhi', 'not yet', 'no problems', 'sab theek'].includes(lower)) {
        session.leadData.medical_conditions = 'None';
        console.log(`🩺 [Deterministic Medical Match] Explicitly set medical_conditions to "None" for ${senderPhone}`);
      }
    }

    // Deterministic Immediate Call Intent Guard ("Abhi", "Right now", "Abhi kar sakte hain", "Call me now"):
    // Never trigger on negated phrases ("unavailable right now", "not right now", "abhi nahi", "busy right now")
    // AND only book when they explicitly ask for a call now OR when a slot prompt is already pending!
    const isNegatedNow = /(unavailable|not available|not|busy|nahi|nhi|baad)\s*(right now|abhi|now)/i.test(normalizedInput) ||
                         /(right now|abhi)\s*(nahi|nhi|busy|unavailable)/i.test(normalizedInput);
    const lastBotMsgForImmediate = [...session.history].reverse().find(m => m.role === 'model')?.text || '';
    const isWaitingForSlotChoice = /समय सही रहेगा|slot|call.*time|time.*call|time window|कॉल सेट कर सकते हैं|समय चुनें/i.test(lastBotMsgForImmediate);
    const isExplicitCallNow = /\b(call now|call me now|abhi call|call right now|turant call)\b/i.test(normalizedInput);
    const isSlotImmediateReply = isWaitingForSlotChoice && /\b(abhi|right now|turant|abhi kar)\b/i.test(normalizedInput);

    if (!isNegatedNow && (isExplicitCallNow || isSlotImmediateReply)) {
      session.leadData.preferred_call_time = 'Immediately (अगले 5-10 मिनट में)';
      session.leadData.lead_stage = 'appointment_booked';
      session.leadData.lead_temperature = 'hot';
      session.leadData.is_qualified = true;
      console.log(`🚨 [Immediate Call Requested] User ${senderPhone} asked for immediate call. Set preferred_call_time to Immediately.`);
    }

    // Deterministic 10 Baje / Ambiguous Time Slot Guard:
    // If previous bot message asked for call slot and user replies "10baje", "10 baje", "10:00", "10 am"
    const isTenBajeRequest = /^(10\s*baje|10baje|10:00|10\s*am|10\s*pm|10)\b/i.test(normalizedInput);
    const lastBotMessageForSlot = [...session.history].reverse().find(m => m.role === 'model')?.text || '';
    const isSlotPromptPending = /समय सही रहेगा|slot|call.*time|time.*call|3:00|5:30|1:00|4:30|4:45|6:15|6:30|11:30|कॉल सेट कर सकते हैं|समय चुनें/i.test(lastBotMessageForSlot);

    if (isTenBajeRequest && isSlotPromptPending) {
      const istTime = getISTTimeInfo();
      // If after 10:00 AM IST (totalMinutes >= 600), 10 AM today is past, so it means tomorrow morning 10:00 AM
      const resolvedSlot = istTime.totalMinutes >= 600 ? 'कल सुबह 10:00 AM' : 'आज सुबह 10:00 AM';
      session.leadData = session.leadData || {};
      session.leadData.preferred_call_time = resolvedSlot;
      session.leadData.lead_stage = 'appointment_booked';
      session.leadData.lead_temperature = 'hot';
      session.leadData.is_qualified = true;
      console.log(`⏰ [Deterministic 10 Baje Match] User ${senderPhone} replied "${incomingText}". Assigned slot: ${resolvedSlot}`);
    }

    // Deterministic Rejection / Unqualified Guard ("mehnga hai", "paid nahi chahiye", "free chahiye", "no budget", "not interested", etc.)
    const isBudgetObjection = /\b(mehnga|mehenga|expensive|budget nahi|budget issue|free chahiye|free me|free plan|paid nahi|paise nahi|afford nahi|no budget|fees nahi|charges nahi)\b/i.test(normalizedInput);
    const isHardRejection = /\b(nhi chahiye|nahi chahiye|not interested|nahi lena|nhi lena)\b/i.test(normalizedInput);
    const isRejectionOrUnqualified = isBudgetObjection || isHardRejection;

    if (isRejectionOrUnqualified) {
      session.leadData = session.leadData || {};
      session.leadData.lead_stage = 'not_interested';
      session.leadData.is_paid_comfortable = false;
      session.leadData.is_qualified = false;
      session.leadData.lead_temperature = 'cold';
      session.followupPending = false;
      session.followupDueAt = null;
      cancelFollowup(senderPhone, session, saveSessionsToDisk);
      console.log(`🛑 [Deterministic Rejection Match] User ${senderPhone} signaled rejection: "${incomingText}". Set stage to not_interested and permanently killed follow-up.`);

      // Language detection for reply
      const hasDevanagari = /[\u0900-\u097F]/.test(incomingText || '');
      const hasHinglish = /\b(haan|nahi|nhi|theek|mehnga|mehenga|paise|chahiye|lena|mujhe|hai|hain|kuch|aaj|kal|koi)\b/i.test(normalizedInput);
      const isHindi = hasDevanagari;
      const isHinglish = !hasDevanagari && hasHinglish;
      const isEnglish = !isHindi && !isHinglish;

      const WA_CHANNEL_URL = 'https://whatsapp.com/channel/0029VbA0kswFcowDebUt2t0r';
      let closeReply;
      if (isBudgetObjection && !isHardRejection) {
        if (isEnglish) {
          closeReply = `No problem at all, I completely understand! Our 10-minute health assessment call is completely free with zero obligation to join. If you would like free basic guidance on your routine, feel free to let us know—otherwise, you can join our official WhatsApp Channel (${WA_CHANNEL_URL}) and follow @dietdekho on Instagram for free daily home-cooked diet tips and recipes. Have a wonderful day!`;
        } else if (isHinglish) {
          closeReply = `Koi baat nahi ji, main aapki baat bilkul samajhti hoon. Waise hamari 10-minute ki health assessment call bilkul free hai—isme join karne ka koi pressure nahi hota. Agar aap chahein to free guidance ke liye call le sakte hain, warna aap hamare official WhatsApp Channel (${WA_CHANNEL_URL}) aur Instagram @dietdekho par daily free home diet tips aur recipes follow kar sakte hain. Have a great day!`;
        } else {
          closeReply = `कोई बात नहीं जी, मैं आपकी बात बिल्कुल समझती हूँ। वैसे हमारी 10-मिनट की हेल्थ असेसमेंट कॉल पूरी तरह निःशुल्क (Free) है—इसमें प्लान जॉइन करने की कोई ज़बरदस्ती नहीं होती। अगर आप चाहें तो फ्री गाइडेंस के लिए कॉल पर बात कर सकते हैं, वरना आप हमारे आधिकारिक WhatsApp Channel (${WA_CHANNEL_URL}) और Instagram @dietdekho पर रोज़ाना फ्री होम डाइट टिप्स और रेसिपीज फॉलो कर सकते हैं। आपका दिन शुभ रहे!`;
        }
      } else {
        if (isEnglish) {
          closeReply = `No problem at all! You can join our official WhatsApp Channel (${WA_CHANNEL_URL}) and follow @dietdekho on Instagram for daily healthy home recipes and wellness tips. Have a wonderful day!`;
        } else {
          closeReply = `बिल्कुल, कोई बात नहीं जी! आप हमारे आधिकारिक WhatsApp Channel (${WA_CHANNEL_URL}) और Instagram @dietdekho पर फ्री डाइट टिप्स और घर के खाने की हेल्दी रेसिपीज फॉलो कर सकते हैं। आपका दिन शुभ रहे।`;
        }
      }

      const cleanCloseReply = stripEmojis(closeReply);
      session.history.push({ role: 'user', text: incomingText });
      session.history.push({ role: 'model', text: cleanCloseReply });
      session.lastUpdated = new Date();

      await sendWhatsAppMessage(senderPhone, cleanCloseReply);
      await pushLeadToNeoDove(session.leadData, senderPhone, Boolean(session.leadData.alreadyCreatedInCrm));
      if (!session.leadData.alreadyCreatedInCrm) {
        session.leadData.alreadyCreatedInCrm = true;
      }
      saveSessionsToDisk();
      return;
    }

    // Deterministic Payment Intent Guard:
    // When customer asks about payment, UPI, bank transfer, payment link, or wants to pay now
    const isPaymentQuery = /\b(payment|pay|upi|gpay|phonepe|paytm|bank transfer|account number|scanner|qr code|kahan pay|kaise pay|bhejo link|payment link|paise kaise du|fees kaise du|bhugtan|kisko bheju|bhejo upi)\b/i.test(normalizedInput);
    if (isPaymentQuery) {
      console.log(`💳 [Deterministic Payment Guard] User ${senderPhone} asked about payment: "${incomingText}". Enforcing counselor payment policy.`);
      const callTime = session.leadData?.preferred_call_time;
      let paymentReply;
      if (callTime) {
        paymentReply = `डाइट देखो में भुगतान (Payment) की आधिकारिक प्रक्रिया और पेमेंट लिंक हमारे सीनियर हेल्थ काउंसलर 10-मिनट की कंसल्टेशन कॉल पर ही सुरक्षित रूप से साझा करते हैं।\n\nआपकी कॉल ${callTime} के लिए शेड्यूल्ड है, उसी समय काउंसलर आपको प्लान फाइनल करके आधिकारिक पेमेंट लिंक प्रदान करेंगे।`;
      } else {
        const slotInfo = getSuggestedCallSlots();
        paymentReply = `डाइट देखो में भुगतान (Payment) की आधिकारिक प्रक्रिया और पेमेंट लिंक हमारे सीनियर हेल्थ काउंसलर 10-मिनट की कंसल्टेशन कॉल पर आपकी ज़रूरत समझने के बाद ही सुरक्षित रूप से साझा करते हैं।\n\n${slotInfo.slotTextHindi}`;
      }

      const cleanReply = stripEmojis(paymentReply);
      session.history.push({ role: 'user', text: incomingText });
      session.history.push({ role: 'model', text: cleanReply });
      session.lastUpdated = new Date();

      await sendWhatsAppMessage(senderPhone, cleanReply);
      saveSessionsToDisk();
      return;
    }

    // Deterministic General Pricing / Charges Guard:
    // When customer asks about price, charges, fees, or cost at any time
    const isGeneralPricingQuery = !isRejectionOrUnqualified && /\b(charges?|fees?|price|pricing|cost|kitna lagega|kitne paise|kitna charge|kitni fees|plan price|rate|subscription|package)\b/i.test(normalizedInput);
    if (isGeneralPricingQuery) {
      console.log(`💰 [General Pricing Query] User ${senderPhone} asked about price: "${incomingText}". Providing official 12-plans explanation.`);
      const callTime = session.leadData?.preferred_call_time;
      const slotInfo = getSuggestedCallSlots();

      const hasDevanagari = /[\u0900-\u097F]/.test(incomingText || '');
      const hasHinglish = /\b(haan|nahi|nhi|theek|baje|subah|shaam|dopahar|mera|meri|mujhe|hai|hain|kuch|pet|chabi|wazan|vajan|saal|aaj|kal|turant|kitna|kaise|batao)\b/i.test(normalizedInput);
      const isHindi = hasDevanagari;
      const isHinglish = !hasDevanagari && hasHinglish;
      const isEnglish = !isHindi && !isHinglish;

      let pricingReply;
      if (callTime) {
        if (isEnglish) {
          pricingReply = `Diet Dekho has 12 different diet plans, and each one is customized to your health profile and goals. When our team calls you (${callTime}), they will guide you on which plan suits you best, what benefits you can expect, and the pricing. If you like everything, you can join right away.`;
        } else if (isHinglish) {
          pricingReply = `Diet Dekho me 12 alag-alag diet plans hote hain, aur har plan aapki health profile aur goals ke hisab se customize hota hai. Jab hamari team aapko call karegi (${callTime}), to wo aapko acche se guide karenge ki aapke liye kaun sa plan suitable hai, usme aapko kya benefits milenge aur uske prices kya hain. Agar aapko sab kuch pasand aaye, to aap usi samay join bhi kar sakte hain.`;
        } else {
          pricingReply = `Diet Dekho में 12 अलग-अलग डाइट प्लान्स होते हैं, और हर प्लान आपकी हेल्थ प्रोफाइल और गोल्स के हिसाब से कस्टमाइज़ होता है। जब हमारी टीम आपको कॉल करेगी (${callTime}), तो वे आपको अच्छे से गाइड करेंगे कि आपके लिए कौन सा प्लान सूटेबल है, उसमें आपको क्या बेनिफिट्स मिलेंगे और उसके प्राइसेज़ क्या हैं। अगर आपको सब कुछ पसंद आए, तो आप उसी समय ज्वाइन भी कर सकते हैं।`;
        }
      } else {
        if (isEnglish) {
          pricingReply = `Diet Dekho has 12 different diet plans, and each one is customized to your health profile and goals. When our team calls you, they will guide you on which plan suits you best, what benefits you can expect, and the pricing. If you like everything, you can join right away.\n\nWhich time window works best for your 10-minute consultation call:\n${slotInfo.slotTextEnglish}`;
        } else if (isHinglish) {
          pricingReply = `Diet Dekho me 12 alag-alag diet plans hote hain, aur har plan aapki health profile aur goals ke hisab se customize hota hai. Jab hamari team aapko call karegi, to wo aapko acche se guide karenge ki aapke liye kaun sa plan suitable hai, usme aapko kya benefits milenge aur uske prices kya hain. Agar aapko sab kuch pasand aaye, to aap usi samay join bhi kar sakte hain.\n\n10-minute ki is free consultation call ke liye kaun sa samay aapke liye best rahega?\n${slotInfo.slotTextHindi}`;
        } else {
          pricingReply = `Diet Dekho में 12 अलग-अलग डाइट प्लान्स होते हैं, और हर प्लान आपकी हेल्थ प्रोफाइल और गोल्स के हिसाब से कस्टमाइज़ होता है। जब हमारी टीम आपको कॉल करेगी, तो वे आपको अच्छे से गाइड करेंगे कि आपके लिए कौन सा प्लान सूटेबल है, उसमें आपको क्या बेनिफिट्स मिलेंगे और उसके प्राइसेज़ क्या हैं। अगर आपको सब कुछ पसंद आए, तो आप उसी समय ज्वाइन भी कर सकते हैं।\n\n10-मिनट की इस फ्री कंसल्टेशन कॉल के लिए कौन सा समय आपके लिए सबसे सही रहेगा?\n${slotInfo.slotTextHindi}`;
        }
      }

      const cleanReply = stripEmojis(pricingReply);
      session.history.push({ role: 'user', text: incomingText });
      session.history.push({ role: 'model', text: cleanReply });
      session.lastUpdated = new Date();

      await sendWhatsAppMessage(senderPhone, cleanReply);
      saveSessionsToDisk();
      return;
    }

    // Deterministic Vitals Pre-Parser (e.g. Pravin Yadav "48\n75kgd\n5 feet"):
    // Guarantees age, weight, and height are saved immediately into leadData even before AI call
    const detectedVitals = extractVitalsDeterministically(incomingText);
    if (detectedVitals) {
      session.leadData = session.leadData || {};
      if (detectedVitals.age && !session.leadData.age) session.leadData.age = detectedVitals.age;
      if (detectedVitals.weight && !session.leadData.current_weight) session.leadData.current_weight = detectedVitals.weight;
      if (detectedVitals.height && !session.leadData.height) session.leadData.height = detectedVitals.height;
      console.log(`🩺 [Deterministic Vitals Pre-Parsed] Extracted vitals for ${senderPhone}:`, detectedVitals);
    }

    // Call AI Engine with resilient fallback wrapper
    let replyText = '';
    let leadData = null;
    let interactionId = null;

    try {
      const aiResponse = await generateGeminiReply(
        session.history,
        incomingText,
        session.leadData,
        session.interactionId
      );
      replyText = aiResponse.replyText;
      leadData = aiResponse.leadData;
      interactionId = aiResponse.interactionId;
    } catch (aiError) {
      console.error(`⚠️ [AI Engine Fallback Triggered] AI failed for ${senderPhone}: ${aiError.message}. Executing resilient deterministic fallback...`);
      const fallbackResult = handleDeterministicFallback(session, incomingText);
      replyText = fallbackResult.replyText;
      leadData = fallbackResult.leadData;
    }

    // Safety: If AI reply is somehow empty or blank, execute fallback
    if (!replyText || replyText.trim() === '') {
      console.warn(`⚠️ [AI Empty Reply Safety] AI returned empty text for ${senderPhone}. Running fallback.`);
      const fallbackResult = handleDeterministicFallback(session, incomingText);
      replyText = fallbackResult.replyText;
      leadData = fallbackResult.leadData;
    }

    if (interactionId) session.interactionId = interactionId;

    // Strict Zero-Emoji Sanitization on outgoing model reply
    let cleanReplyText = stripEmojis(replyText);

    // Unbreakable Post-Generation Payment Safety Filter:
    // If AI ever hallucinates asking customer for their UPI ID, bank transfer details, or payment link
    const forbiddenPaymentPhrases = [
      'अपना upi', 'apna upi', 'bank transfer विवरण', 'बैंक ट्रांसफर',
      'payment link चाहते हैं', 'upi id bhejo', 'upi id', 'भुगतान प्रक्रिया तुरंत शुरू'
    ];
    if (forbiddenPaymentPhrases.some(phrase => cleanReplyText.toLowerCase().includes(phrase))) {
      console.warn(`⚠️ [Payment Hallucination Filter Triggered] AI asked customer for UPI/bank details. Neutralizing.`);
      const callTime = session.leadData?.preferred_call_time;
      cleanReplyText = callTime
        ? `डाइट देखो में भुगतान (Payment) की आधिकारिक प्रक्रिया और पेमेंट लिंक हमारे सीनियर हेल्थ काउंसलर 10-मिनट की कंसल्टेशन कॉल पर ही सुरक्षित रूप से साझा करते हैं। आपकी कॉल ${callTime} के लिए शेड्यूल्ड है, उसी समय काउंसलर आपको आधिकारिक लिंक प्रदान करेंगे।`
        : `डाइट देखो में भुगतान (Payment) की आधिकारिक प्रक्रिया और पेमेंट लिंक हमारे सीनियर हेल्थ काउंसलर 10-मिनट की कंसल्टेशन कॉल पर ही सुरक्षित रूप से साझा करते हैं। क्या आज का समय सही रहेगा?`;
    }

    // Append WhatsApp Channel invite whenever appointment is newly booked
    const WA_CHANNEL_LINK = 'https://whatsapp.com/channel/0029VbA0kswFcowDebUt2t0r';
    const isNewlyBooked = Boolean(
      (leadData?.lead_stage === 'appointment_booked' || session.leadData?.lead_stage === 'appointment_booked' || leadData?.preferred_call_time) &&
      !session.leadData?.channelInviteSent
    );
    if (isNewlyBooked && cleanReplyText && !cleanReplyText.includes('whatsapp.com/channel')) {
      const lang = session.leadData?.language || 'en';
      const channelInviteLine = lang === 'en'
        ? `\n\nMeanwhile, feel free to join our official WhatsApp Channel for daily healthy home recipes and tips: ${WA_CHANNEL_LINK}`
        : `\n\nकॉल से पहले आप हमारे आधिकारिक WhatsApp Channel से जुड़कर रोज़ाना घर के खाने की हेल्दी रेसिपीज़ पा सकते हैं: ${WA_CHANNEL_LINK}`;
      cleanReplyText += channelInviteLine;
      session.leadData.channelInviteSent = true;
    }

    // Update conversation history
    session.history.push({ role: 'user', text: incomingText });
    session.history.push({ role: 'model', text: cleanReplyText });

    // Keep history manageable (last 20 messages)
    if (session.history.length > 20) {
      session.history = session.history.slice(-20);
    }

    session.lastUpdated = new Date();

    // Send AI reply back to WhatsApp user
    if (cleanReplyText) {
      await sendWhatsAppMessage(senderPhone, cleanReplyText);
    }

    // Merge and persist lead data (never overwrite existing values with null/empty)
    if (leadData && typeof leadData === 'object') {
      console.log(`[Lead Data Extracted for ${senderPhone}]:`, JSON.stringify(leadData));
      
      // If customer provided a confirmed name in chat, validate and save
      if (leadData.name && typeof leadData.name === 'string' && leadData.name.trim().length > 1) {
        const validName = cleanHumanName(leadData.name.trim());
        if (validName) {
          session.leadData.name = validName;
          session.leadData.confirmedNameInChat = true;
          console.log(`👤 [CONFIRMED NAME] Customer shared real name in chat: "${validName}" for ${senderPhone}`);
        }
      }

      for (const [key, val] of Object.entries(leadData)) {
        if (key === 'name') continue; // Handled above
        if (val !== null && val !== undefined && val !== '') {
          session.leadData[key] = val;
        }
      }

      // If AI extracted not_interested or is_paid_comfortable === false, enforce rejection state
      if (leadData.lead_stage === 'not_interested' || leadData.is_paid_comfortable === false) {
        session.leadData.lead_stage = 'not_interested';
        session.leadData.is_paid_comfortable = false;
        session.leadData.is_qualified = false;
        session.leadData.lead_temperature = 'cold';
        session.followupPending = false;
        session.followupDueAt = null;
        cancelFollowup(senderPhone, session, saveSessionsToDisk);
      }
    }

    // 1. Fresh Lead Registration: Register on NeoDove on very first inbound contact
    if (!session.leadData.alreadyCreatedInCrm) {
      console.log(`📥 [NEODOVE FRESH LEAD] Creating initial lead for ${senderPhone} (Name: ${session.leadData.csvName || session.leadData.name || 'Lead'})...`);
      const freshLeadPayload = {
        ...session.leadData,
        name: session.leadData.csvName || session.leadData.name || null,
        lead_stage: 'fresh_lead',
        lead_temperature: 'warm',
        is_qualified: false,
        summary: `Fresh broadcast reply. First message: "${incomingText.substring(0, 100)}"`
      };
      const created = await pushLeadToNeoDove(freshLeadPayload, senderPhone, false);
      if (created) {
        session.leadData.alreadyCreatedInCrm = true;
      }
    } else {
      // 2. Real-Time NeoDove CRM Sync: Update as soon as name, call time, health stats, or rejection arrive
      const hasConfirmedName = Boolean(session.leadData.confirmedNameInChat && leadData?.name);
      const hasCallTime = Boolean(session.leadData.preferred_call_time);
      const hasStats = Boolean(leadData?.current_weight || leadData?.height || leadData?.age || leadData?.start_timeline || leadData?.medical_conditions || leadData?.is_paid_comfortable !== undefined);
      const isRejectionSync = Boolean(session.leadData.is_paid_comfortable === false || session.leadData.lead_stage === 'not_interested');

      if (hasConfirmedName || hasCallTime || hasStats || isRejectionSync) {
        if (hasCallTime && session.leadData.is_paid_comfortable !== false && session.leadData.lead_stage !== 'not_interested') {
          session.leadData.lead_stage = 'appointment_booked';
          session.leadData.lead_temperature = 'hot';
          session.leadData.is_qualified = true;
        } else if (session.leadData.is_paid_comfortable === false || session.leadData.lead_stage === 'not_interested') {
          session.leadData.lead_stage = 'not_interested';
          session.leadData.lead_temperature = 'cold';
          session.leadData.is_qualified = false;
        } else if (session.leadData.is_paid_comfortable) {
          session.leadData.lead_stage = 'qualified';
          session.leadData.lead_temperature = 'hot';
        }

        console.log(`🔄 [NEODOVE SYNC] Updating lead in NeoDove CRM for ${senderPhone} (Name: ${session.leadData.name}, Stage: ${session.leadData.lead_stage})...`);
        await pushLeadToNeoDove(session.leadData, senderPhone, true);
      }
    }

    // Save session to disk immediately
    saveSessionsToDisk();

    // Schedule smart 45-min follow-up (persisted to disk) - ONLY if lead is NOT disqualified
    const isUnqualified = ['opted_out', 'not_interested', 'unqualified', 'disqualified'].includes(session.leadData?.lead_stage) ||
                          session.leadData?.is_paid_comfortable === false;

    if (!isUnqualified) {
      scheduleFollowup(senderPhone, session, saveSessionsToDisk);
    } else {
      session.followupPending = false;
      session.followupDueAt = null;
      saveSessionsToDisk();
      console.log(`[Follow-up Skipped] ${senderPhone} is disqualified/not interested. No follow-up scheduled.`);
    }

  } catch (error) {
    addDebugLog('Webhook Processing Error', error.message || String(error));
  }
});

// Periodic background follow-up worker (runs every 60 seconds)
setInterval(() => {
  checkAndExecuteDueFollowups(sessions, saveSessionsToDisk).catch(err => {
    console.error('[Follow-up Loop Error]:', err.message);
  });
}, 60 * 1000);

// Keep-alive self ping every 8 minutes
setInterval(() => {
  const url = process.env.RENDER_EXTERNAL_URL || 'https://diet-dekho-bot.onrender.com';
  axios.get(`${url}/ping`).catch(() => {});
}, 8 * 60 * 1000);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Diet Dekho WhatsApp Bot Server running on port ${PORT}`);
  console.log(`📍 Webhook URL path: /webhook`);
});
