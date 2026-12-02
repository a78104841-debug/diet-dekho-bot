const axios = require('axios');
const { sendWhatsAppMessage, sendWhatsAppImage } = require('./whatsapp');
const { stripEmojis, detectCustomerLanguage } = require('./utils');

// 5 Curated, high-converting client transformation photos (~100 KB each)
const TRANSFORMATION_PHOTOS = [
  { file: 'transform_14kg.jpg', hook: '14 kg वज़न 3 महीने में घर के खाने से घटाया' },
  { file: 'transform_12kg.jpg', hook: '12 kg वज़न 3 महीने में घटाया' },
  { file: 'transform_19kg.jpg', hook: '19 kg वज़न 3 महीने में कम किया' },
  { file: 'transform_22kg.jpg', hook: '22 kg का अद्भुत ट्रांसफॉर्मेशन' },
  { file: 'transform_6kg.jpg', hook: '6 kg वज़न और बेहतरीन इंच लॉस किया' }
];

/**
 * Check if current time in IST is within active hours (09:00 AM to 09:30 PM)
 * @param {Date} date 
 * @returns {boolean}
 */
function isWithinActiveHours(date = new Date()) {
  const istOffset = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(date.getTime() + istOffset);
  const hours = istDate.getUTCHours();
  const minutes = istDate.getUTCMinutes();
  const totalMinutes = hours * 60 + minutes;

  // 09:00 AM = 540 min, 09:30 PM (21:30) = 1290 min
  return totalMinutes >= 540 && totalMinutes <= 1290;
}

/**
 * Calculate delay in milliseconds until a safe follow-up time.
 * If 45 mins from now falls in DND (night), delay until 09:30 AM IST tomorrow.
 * @returns {number} Delay in milliseconds
 */
function calculateFollowupDelayMs() {
  const now = new Date();
  const defaultDelayMs = 45 * 60 * 1000; // 45 minutes
  const targetDate = new Date(now.getTime() + defaultDelayMs);

  if (isWithinActiveHours(targetDate)) {
    return defaultDelayMs;
  }

  // Target falls during night DND! Postpone to 09:30 AM IST next morning.
  const istOffset = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(now.getTime() + istOffset);
  
  const istTomorrow = new Date(istNow);
  istTomorrow.setUTCDate(istTomorrow.getUTCDate() + 1);
  istTomorrow.setUTCHours(9, 30, 0, 0); // 09:30 AM IST

  const delayMs = istTomorrow.getTime() - istNow.getTime();
  console.log(`[Follow-up Scheduler] Target falls in DND night window. Postponed to next morning 09:30 AM IST (${Math.round(delayMs / 60000)} mins from now).`);
  return delayMs;
}

/**
 * Cancel pending follow-up when user replies
 */
function cancelFollowup(phone, session, saveSessionsToDisk) {
  if (session) {
    session.followupPending = false;
    session.followupDueAt = null;
    session.followupCount = 0; // Reset count on active reply
    if (saveSessionsToDisk) saveSessionsToDisk();
    console.log(`[Follow-up] Cancelled pending follow-up for ${phone}`);
  }
}

/**
 * Schedule a follow-up for a session
 */
function scheduleFollowup(phone, session, saveSessionsToDisk) {
  if (!session) return;

  // STRICT RULE: Only stop follow-ups if preferred_call_time is ALREADY booked!
  if ((session.leadData?.preferred_call_time && String(session.leadData.preferred_call_time).trim() !== '') || session.leadData?.lead_stage === 'appointment_booked') {
    console.log(`[Follow-up] Skipping: Call already booked for ${phone}`);
    session.followupPending = false;
    session.followupDueAt = null;
    return;
  }

  // Skip and kill if customer explicitly opted out, not interested, or unqualified
  const isUnqualifiedOrRejected = ['opted_out', 'not_interested', 'unqualified', 'disqualified'].includes(session.leadData?.lead_stage) ||
                                  session.leadData?.is_paid_comfortable === false;

  if (isUnqualifiedOrRejected) {
    console.log(`[Follow-up] Skipping & Cancelling: Lead is disqualified/not interested for ${phone}`);
    session.followupPending = false;
    session.followupDueAt = null;
    if (saveSessionsToDisk) saveSessionsToDisk();
    return;
  }

  // Max 2 follow-ups
  if ((session.followupCount || 0) >= 2) {
    console.log(`[Follow-up] Skipping: Max follow-ups (2) already sent for ${phone}`);
    session.followupPending = false;
    session.followupDueAt = null;
    return;
  }

  const delayMs = calculateFollowupDelayMs();
  session.followupPending = true;
  session.followupDueAt = Date.now() + delayMs;
  if (saveSessionsToDisk) saveSessionsToDisk();

  console.log(`[Follow-up Scheduled] For ${phone} in ${(delayMs / 60000).toFixed(1)} mins (Due at: ${new Date(session.followupDueAt).toISOString()})`);
}

/**
 * Check and execute any due follow-ups across all sessions
 */
async function checkAndExecuteDueFollowups(sessions, saveSessionsToDisk) {
  if (!sessions) return;
  const now = Date.now();

  for (const [phone, session] of sessions.entries()) {
    if (!session.followupPending || !session.followupDueAt) continue;

    // If call already booked in meantime, cancel
    if ((session.leadData?.preferred_call_time && String(session.leadData.preferred_call_time).trim() !== '') || session.leadData?.lead_stage === 'appointment_booked') {
      session.followupPending = false;
      session.followupDueAt = null;
      continue;
    }

    const isUnqualifiedOrRejected = ['opted_out', 'not_interested', 'unqualified', 'disqualified'].includes(session.leadData?.lead_stage) ||
                                    session.leadData?.is_paid_comfortable === false ||
                                    (session.followupCount || 0) >= 2;

    if (isUnqualifiedOrRejected) {
      session.followupPending = false;
      session.followupDueAt = null;
      if (saveSessionsToDisk) saveSessionsToDisk();
      continue;
    }

    // Is the follow-up due?
    if (now >= session.followupDueAt) {
      // Check active hours
      if (!isWithinActiveHours(new Date())) {
        console.log(`[Follow-up Check] Time is in night DND for ${phone}. Postponing to next morning 09:30 AM.`);
        session.followupDueAt = now + calculateFollowupDelayMs();
        if (saveSessionsToDisk) saveSessionsToDisk();
        continue;
      }

      console.log(`🔔 [Follow-up Triggered] Executing smart follow-up for ${phone}...`);
      session.followupPending = false;
      session.followupCount = (session.followupCount || 0) + 1;

      // CRO Master Strategy:
      // 1. Respect strict language mirroring (never switch an English customer to Hindi!).
      // 2. When stopped at Step 1 (awaiting vitals): send low-friction physical pain-point question.
      // 3. When stopped at booking: create urgency ("1 slot available today, would you like me to book it?") instead of falsely saying "slot is reserved".
      const isAwaitingHeightWeight = !session.leadData?.current_weight && !session.leadData?.height;
      const cleanName = session.leadData?.name || null;

      // Determine customer's language from session.leadData.language or recent user messages
      let lang = session.leadData?.language;
      if (!lang) {
        const userMsgs = (session.history || []).filter(m => m.role === 'user').map(m => m.text).join(' ');
        lang = detectCustomerLanguage(userMsgs);
      }
      if (!['en', 'hi', 'hinglish'].includes(lang)) lang = 'en';

      try {
        let outboundText = '';

        if (isAwaitingHeightWeight) {
          if (lang === 'en') {
            const greetingName = cleanName ? `Hi ${cleanName}!` : 'Hi!';
            outboundText = `${greetingName} Are you mainly looking to reduce stubborn belly fat, low energy/fatigue, or manage a health condition like Thyroid or PCOD?`;
          } else if (lang === 'hinglish') {
            const salutation = cleanName ? `${cleanName} ji` : 'ji';
            outboundText = `Namaste ${salutation}! Kya aap mainly belly fat (pet ki charbi), thakaan/low energy, ya kisi medical issue (jaise Thyroid/PCOD) ko theek karna chahte hain?`;
          } else {
            const salutation = cleanName ? `${cleanName} जी` : 'जी';
            outboundText = `नमस्ते ${salutation}! क्या आप मुख्य रूप से पेट की चर्बी (Belly Fat), वज़न बढ़ने की वजह से सुस्ती/थकान, या किसी खास मेडिकल परेशानी (जैसे थायरॉइड/PCOD) को ठीक करना चाहते हैं?`;
          }
        } else {
          // Urgency-driven available slot prompt (never falsely claim a slot is reserved)
          if (lang === 'en') {
            const greetingName = cleanName ? `Hi ${cleanName}!` : 'Hi!';
            outboundText = `${greetingName} We currently have 1 slot available today for your 10-minute free diet assessment call with our Senior Health Coach. Would you like me to book that slot for you?`;
          } else if (lang === 'hinglish') {
            const salutation = cleanName ? `${cleanName} ji` : 'ji';
            outboundText = `Namaste ${salutation}! Hamare Senior Health Coach ke sath 10-minute ki free diet assessment call ke liye abhi aaj ka ek slot available hai. Kya main yeh slot aapke liye book kar doon?`;
          } else {
            const salutation = cleanName ? `${cleanName} जी` : 'जी';
            outboundText = `नमस्ते ${salutation}! हमारे सीनियर हेल्थ कोच के साथ 10-मिनट की फ्री डाइट असेसमेंट कॉल के लिए अभी आज का एक स्लॉट उपलब्ध (Available) है। क्या मैं यह स्लॉट आपके लिए बुक कर दूँ?`;
          }
        }

        // Strict Zero-Emoji Filter
        outboundText = stripEmojis(outboundText);

        if (outboundText) {
          await sendWhatsAppMessage(phone, outboundText);
          console.log(`✅ [Follow-up Delivered] Sent (${lang}) to ${phone}: "${outboundText.substring(0, 80)}..."`);

          session.history.push({ role: 'model', text: outboundText });
          if (session.history.length > 20) session.history = session.history.slice(-20);
        }

        // If this was follow-up 1, schedule follow-up 2 for tomorrow morning / 12 hours later
        if (session.followupCount < 2) {
          session.followupPending = true;
          session.followupDueAt = now + (12 * 60 * 60 * 1000);
        }

        if (saveSessionsToDisk) saveSessionsToDisk();
      } catch (err) {
        console.error(`[Follow-up Error] Failed to execute follow-up for ${phone}:`, err.message);
      }
    }
  }
}

module.exports = {
  scheduleFollowup,
  cancelFollowup,
  checkAndExecuteDueFollowups,
  isWithinActiveHours,
  calculateFollowupDelayMs
};
