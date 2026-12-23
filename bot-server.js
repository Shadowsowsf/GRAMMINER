"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBAPP_URL = process.env.WEBAPP_URL;
const BOT_USERNAME = (process.env.BOT_USERNAME || "").replace(/^@/, "");
const ADMIN_IDS = new Set((process.env.ADMIN_IDS || "")
  .split(",")
  .map(value => Number(value.trim()))
  .filter(value => Number.isSafeInteger(value) && value > 0));
const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 3000);
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "gram-miner-data.json");
const TAP_REWARD = 0.00000050;
const TAP_COOLDOWN_MS = 1_000;
const TAP_WINDOW_MS = 60_000;
const MAX_TAPS_PER_WINDOW = 60;
const TAP_LOCKOUTS_MS = [3_000, 15_000, 60_000];
const DAILY_RATES = [0.25, 0.5, 1, 3];
const LEVEL_PRICES = [0, 150, 600, 1200];
const INVOICE_TTL = 30 * 60 * 1000;
const MIN_WITHDRAWAL = 5;
const REQUIRED_REFERRALS = 15;

if (require.main === module && (!BOT_TOKEN || !WEBAPP_URL)) {
  console.error("Set BOT_TOKEN and WEBAPP_URL before starting the server.");
  process.exit(1);
}
if (require.main === module && !BOT_USERNAME) {
  console.error("Set BOT_USERNAME (without @) before starting the server.");
  process.exit(1);
}
if (require.main === module && ADMIN_IDS.size === 0) {
  console.warn("ADMIN_IDS is empty; use /myid, then restart with your numeric Telegram ID.");
}
if (WEBAPP_URL && new URL(WEBAPP_URL).protocol !== "https:") {
  throw new Error("WEBAPP_URL must use HTTPS.");
}

let store = fs.existsSync(DATA_FILE)
  ? JSON.parse(fs.readFileSync(DATA_FILE, "utf8"))
  : { accounts: {}, pendingInvoices: {}, referrals: {}, withdrawals: {}, nextWithdrawalId: 1 };
store.accounts ||= {};
store.pendingInvoices ||= {};
store.referrals ||= {};
store.withdrawals ||= {};
store.nextWithdrawalId ||= 1;

function persist() {
  const tempFile = DATA_FILE + ".tmp";
  fs.writeFileSync(tempFile, JSON.stringify(store), { mode: 0o600 });
  fs.renameSync(tempFile, DATA_FILE);
}

function dailyRate(level) {
  return DAILY_RATES[level - 1] || DAILY_RATES[0];
}

function getAccount(userId) {
  const key = String(userId);
  if (!store.accounts[key]) {
    store.accounts[key] = {
      level: 1,
      balance: 0,
      clicks: 0,
      lastAt: Date.now(),
      lastTapAt: 0,
      tapHistory: [],
      tapViolations: 0,
      lastTapViolationAt: 0,
      tapBlockedUntil: 0
    };
  }
  const account = store.accounts[key];
  account.lastTapAt ||= 0;
  account.tapHistory = Array.isArray(account.tapHistory)
    ? account.tapHistory.filter(Number.isFinite).slice(-MAX_TAPS_PER_WINDOW)
    : [];
  account.tapViolations = Number.isSafeInteger(account.tapViolations) && account.tapViolations > 0
    ? account.tapViolations
    : 0;
  account.lastTapViolationAt ||= 0;
  account.tapBlockedUntil ||= 0;
  const now = Date.now();
  const elapsed = Math.max(0, now - account.lastAt);
  account.balance += dailyRate(account.level) * elapsed / 86_400_000;
  account.lastAt = now;
  return account;
}

function registerTap(account, now) {
  if (account.tapBlockedUntil > now) {
    return {
      retryAfterMs: account.tapBlockedUntil - now,
      error: "Слишком частые клики. Аккаунт временно заблокирован."
    };
  }

  account.tapHistory = account.tapHistory.filter(timestamp =>
    timestamp > now - TAP_WINDOW_MS && timestamp <= now
  );
  if (account.tapHistory.length >= MAX_TAPS_PER_WINDOW) {
    return {
      retryAfterMs: account.tapHistory[0] + TAP_WINDOW_MS - now,
      error: "Достигнут лимит: не более 60 кликов в минуту."
    };
  }

  if (account.lastTapAt && now - account.lastTapAt < TAP_COOLDOWN_MS) {
    if (now - account.lastTapViolationAt > TAP_WINDOW_MS) {
      account.tapViolations = 0;
    }
    account.tapViolations += 1;
    account.lastTapViolationAt = now;
    const lockout = TAP_LOCKOUTS_MS[
      Math.min(account.tapViolations - 1, TAP_LOCKOUTS_MS.length - 1)
    ];
    account.tapBlockedUntil = now + lockout;
    return {
      retryAfterMs: lockout,
      error: "Слишком частые клики. Подожди перед следующей попыткой."
    };
  }

  account.lastTapAt = now;
  account.tapHistory.push(now);
  return null;
}

function referralCount(userId) {
  return Object.values(store.referrals).filter(referrerId => referrerId === userId).length;
}

function currentWithdrawal(userId) {
  return Object.values(store.withdrawals)
    .filter(withdrawal => withdrawal.userId === userId && withdrawal.status === "pending")
    .sort((a, b) => b.id - a.id)[0] || null;
}

function publicAccount(account, userId) {
  return {
    level: account.level,
    balance: account.balance,
    clicks: account.clicks,
    dailyRate: dailyRate(account.level),
    referrals: referralCount(userId),
    inviteUrl: BOT_USERNAME ? "https://t.me/" + BOT_USERNAME + "?start=ref_" + userId : null,
    withdrawal: currentWithdrawal(userId)
      ? { id: currentWithdrawal(userId).id, amount: currentWithdrawal(userId).amount, status: "pending" }
      : null
  };
}

function registerReferral(userId, startPayload) {
  getAccount(userId);
  const match = /^ref_(\d+)$/.exec(startPayload);
  if (match) {
    const inviterId = Number(match[1]);
    if (Number.isSafeInteger(inviterId) && inviterId > 0 && inviterId !== userId &&
        !store.referrals[String(userId)]) {
      getAccount(inviterId);
      store.referrals[String(userId)] = inviterId;
    }
  }
  persist();
}

function verifyInitData(initData, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!initData || typeof initData !== "string" || !BOT_TOKEN) {
    throw new Error("Telegram authorization is required.");
  }
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  const authDate = Number(params.get("auth_date"));
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash) || !Number.isFinite(authDate) ||
      authDate > nowSeconds + 60 || nowSeconds - authDate > 86_400) {
    throw new Error("Telegram authorization has expired or is invalid.");
  }

  const dataCheckString = [...params.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value)
    .join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const expected = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest();
  const supplied = Buffer.from(hash, "hex");
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    throw new Error("Telegram authorization signature is invalid.");
  }

  let user;
  try {
    user = JSON.parse(params.get("user") || "");
  } catch {
    throw new Error("Telegram user data is invalid.");
  }
  if (!Number.isSafeInteger(user.id) || user.id <= 0) {
    throw new Error("Telegram user ID is invalid.");
  }
  return user;
}

async function telegram(method, params) {
  const response = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error("Telegram " + method + " failed: " + (result.description || response.statusText));
  }
  return result.result;
}

function sendJson(response, status, value, extraHeaders = {}) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders
  });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 8_192) throw new Error("Request body is too large.");
  }
  return JSON.parse(body || "{}");
}

function authorizedUser(request) {
  return verifyInitData(request.headers["x-telegram-init-data"]);
}

function expireInvoices() {
  const now = Date.now();
  for (const [payload, invoice] of Object.entries(store.pendingInvoices)) {
    if (invoice.expiresAt <= now) delete store.pendingInvoices[payload];
  }
}

async function handleApi(request, response, pathname) {
  try {
    const user = authorizedUser(request);
    if (request.method === "GET" && pathname === "/api/me") {
      const account = getAccount(user.id);
      persist();
      return sendJson(response, 200, publicAccount(account, user.id));
    }

    if (request.method === "POST" && pathname === "/api/tap") {
      const account = getAccount(user.id);
      const now = Date.now();
      const tapError = registerTap(account, now);
      if (tapError) {
        persist();
        return sendJson(
          response,
          429,
          { error: tapError.error, retryAfterMs: tapError.retryAfterMs },
          { "retry-after": String(Math.ceil(tapError.retryAfterMs / 1_000)) }
        );
      }
      account.balance += TAP_REWARD;
      account.clicks += 1;
      persist();
      return sendJson(response, 200, publicAccount(account, user.id));
    }

    if (request.method === "POST" && pathname === "/api/invoice") {
      const body = await readJson(request);
      const level = body.level;
      if (!Number.isInteger(level) || level < 2 || level > 4) {
        return sendJson(response, 400, { error: "Недопустимый уровень." });
      }
      const account = getAccount(user.id);
      if (level <= account.level) {
        persist();
        return sendJson(response, 409, { error: "Этот уровень уже открыт." });
      }

      expireInvoices();
      const existing = Object.values(store.pendingInvoices)
        .some(invoice => invoice.userId === user.id);
      if (existing) {
        persist();
        return sendJson(response, 409, { error: "Сначала заверши или дождись отмены текущего счёта." });
      }

      const payload = crypto.randomBytes(24).toString("hex");
      store.pendingInvoices[payload] = {
        userId: user.id,
        level,
        amount: LEVEL_PRICES[level - 1],
        expiresAt: Date.now() + INVOICE_TTL
      };
      persist();

      try {
        const invoiceLink = await telegram("createInvoiceLink", {
          title: "Уровень " + level,
          description: "Доступ к уровню " + level + " в Gram Miner",
          payload,
          provider_token: "",
          currency: "XTR",
          prices: [{ label: "Уровень " + level, amount: LEVEL_PRICES[level - 1] }]
        });
        return sendJson(response, 200, { invoiceLink });
      } catch (error) {
        delete store.pendingInvoices[payload];
        persist();
        throw error;
      }
    }

    if (request.method === "POST" && pathname === "/api/withdrawal") {
      const body = await readJson(request);
      const walletAddress = typeof body.walletAddress === "string" ? body.walletAddress.trim() : "";
      if (!/^[A-Za-z0-9:_=+\/-]{10,128}$/.test(walletAddress)) {
        return sendJson(response, 400, { error: "Введи корректный адрес кошелька без пробелов." });
      }
      if (currentWithdrawal(user.id)) {
        return sendJson(response, 409, { error: "У тебя уже есть заявка на вывод." });
      }

      const account = getAccount(user.id);
      const unmet = [];
      if (account.balance < MIN_WITHDRAWAL) unmet.push("баланс от 5 GRAM");
      if (account.level < 2) unmet.push("уровень 2+");
      if (referralCount(user.id) < REQUIRED_REFERRALS) unmet.push("15 приглашённых друзей");
      if (unmet.length) {
        persist();
        return sendJson(response, 400, { error: "Пока нельзя вывести: " + unmet.join(", ") + "." });
      }

      const amount = Math.floor(account.balance * 1_000_000) / 1_000_000;
      const id = store.nextWithdrawalId++;
      const withdrawal = {
        id,
        userId: user.id,
        amount,
        walletAddress,
        status: "pending",
        createdAt: Date.now()
      };
      account.balance -= amount;
      store.withdrawals[String(id)] = withdrawal;
      persist();

      for (const adminId of ADMIN_IDS) {
        telegram("sendMessage", {
          chat_id: adminId,
          text: "Заявка на вывод #" + id + "\nИгрок: " + user.id + "\nСумма: " +
            amount.toFixed(8) + " GRAM\nКошелёк: " + walletAddress +
            "\nОтметь выплату: /paid " + id + " TX_HASH"
        }).catch(error => console.error("Could not notify admin about withdrawal #" + id, error));
      }
      return sendJson(response, 201, { id, amount, status: "pending" });
    }

    return sendJson(response, 404, { error: "Not found." });
  } catch (error) {
    const status = error.message.includes("authorization") || error.message.includes("Telegram user")
      ? 401
      : error.message === "Unexpected end of JSON input" || error.message.includes("JSON")
        ? 400
        : 500;
    if (status === 500) console.error("API request failed:", error);
    return sendJson(response, status, { error: status === 500 ? "Сервер временно недоступен." : error.message });
  }
}

async function handleUpdate(update) {
  const message = update.message;
  if (message && message.successful_payment) {
    const payment = message.successful_payment;
    const invoice = store.pendingInvoices[payment.invoice_payload];
    if (!invoice || invoice.userId !== message.from.id || invoice.expiresAt < Date.now() ||
        payment.currency !== "XTR" || payment.total_amount !== invoice.amount) {
      console.error("Ignoring unmatched or invalid Telegram Stars payment:", payment.invoice_payload);
      return;
    }
    const account = getAccount(message.from.id);
    account.level = Math.max(account.level, invoice.level);
    delete store.pendingInvoices[payment.invoice_payload];
    persist();
    await telegram("sendMessage", {
      chat_id: message.chat.id,
      text: "Оплата получена! Уровень " + account.level + " открыт. Вернись в приложение — уровень обновится автоматически."
    });
    return;
  }

  const query = update.pre_checkout_query;
  if (query) {
    const invoice = store.pendingInvoices[query.invoice_payload];
    const account = getAccount(query.from.id);
    const valid = invoice && invoice.userId === query.from.id &&
      invoice.expiresAt > Date.now() && query.currency === "XTR" &&
      query.total_amount === invoice.amount && account.level < invoice.level;
    await telegram("answerPreCheckoutQuery", {
      pre_checkout_query_id: query.id,
      ok: Boolean(valid),
      ...(!valid ? { error_message: "Счёт устарел. Открой приложение и создай новый." } : {})
    });
    persist();
    return;
  }

  if (!message || typeof message.text !== "string") return;
  const command = /^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(message.text.trim());
  if (!command) return;
  const name = command[1].toLowerCase();
  const args = (command[2] || "").trim();

  if (name === "myid") {
    await telegram("sendMessage", {
      chat_id: message.chat.id,
      text: "Твой Telegram ID: " + message.from.id + "\nДобавь этот номер в ADMIN_IDS на сервере, чтобы включить команды владельца."
    });
    return;
  }

  if (name === "start") {
    registerReferral(message.from.id, args.split(/\s+/)[0] || "");
    const inviteUrl = "https://t.me/" + BOT_USERNAME + "?start=ref_" + message.from.id;
    const count = referralCount(message.from.id);
    await telegram("sendMessage", {
      chat_id: message.chat.id,
      text: "Привет, " + (message.from.first_name || "друг") + "! 👋\n\n" +
        "Добро пожаловать в Gram Miner ⚡\n" +
        "Нажимай на кулер, копи GRAM и улучшай серверы за Telegram Stars.\n\n" +
        "👥 Приглашено друзей: " + count + "\n" +
        "Твоя ссылка:\n" + inviteUrl + "\n\n" +
        "Поддержка: @Shadowsow_sf\nКоманды: /help",
      reply_markup: {
        inline_keyboard: [[{ text: "Открыть Gram Miner", web_app: { url: WEBAPP_URL } }]]
      }
    });
    return;
  }

  if (name === "referrals") {
    const count = referralCount(message.from.id);
    const inviteUrl = "https://t.me/" + BOT_USERNAME + "?start=ref_" + message.from.id;
    await telegram("sendMessage", {
      chat_id: message.chat.id,
      text: "👥 Приглашено друзей: " + count + "\nДля условия вывода нужно: " +
        REQUIRED_REFERRALS + ".\nТвоя ссылка:\n" + inviteUrl
    });
    return;
  }

  if (name === "support") {
    await telegram("sendMessage", {
      chat_id: message.chat.id,
      text: "Напиши в поддержку: @Shadowsow_sf",
      reply_markup: {
        inline_keyboard: [[{ text: "Открыть поддержку", url: "https://t.me/Shadowsow_sf" }]]
      }
    });
    return;
  }

  if (!["help", "grant", "withdrawals", "paid", "reject"].includes(name)) return;
  if (name === "help") {
    const commands = [
      "/start — открыть приложение и получить ссылку",
      "/referrals — посмотреть число приглашённых друзей",
      "/support — написать создателю @Shadowsow_sf"
    ];
    if (ADMIN_IDS.has(message.from.id)) {
      commands.push(
        "",
        "Команды администратора:",
        "/grant <telegram_id> <уровень 1-4> — выдать уровень",
        "/withdrawals — список заявок на выплату",
        "/paid <номер_заявки> <tx_hash> — отметить отправленную выплату",
        "/reject <номер_заявки> <причина> — отклонить заявку и вернуть баланс"
      );
    }
    await telegram("sendMessage", { chat_id: message.chat.id, text: commands.join("\n") });
    return;
  }

  if (!ADMIN_IDS.has(message.from.id)) {
    await telegram("sendMessage", { chat_id: message.chat.id, text: "Эта команда доступна только администратору." });
    return;
  }

  if (name === "grant") {
    const match = /^(\d+)\s+([1-4])$/.exec(args);
    if (!match) {
      await telegram("sendMessage", { chat_id: message.chat.id, text: "Формат: /grant <telegram_id> <уровень 1-4>" });
      return;
    }
    const userId = Number(match[1]);
    const level = Number(match[2]);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      await telegram("sendMessage", { chat_id: message.chat.id, text: "Некорректный Telegram ID." });
      return;
    }
    const account = getAccount(userId);
    account.level = level;
    persist();
    await telegram("sendMessage", {
      chat_id: message.chat.id,
      text: "Игроку " + userId + " установлен уровень " + level + "."
    });
    await telegram("sendMessage", {
      chat_id: userId,
      text: "Администратор открыл тебе уровень " + level + " в Gram Miner."
    });
    return;
  }

  if (name === "withdrawals") {
    const pending = Object.values(store.withdrawals)
      .filter(withdrawal => withdrawal.status === "pending")
      .sort((a, b) => a.id - b.id)
      .slice(0, 20);
    const text = pending.length
      ? pending.map(item => "#" + item.id + " · " + item.amount.toFixed(8) + " GRAM · игрок " +
          item.userId + "\nКошелёк: " + item.walletAddress).join("\n\n")
      : "Ожидающих заявок нет.";
    await telegram("sendMessage", { chat_id: message.chat.id, text });
    return;
  }

  if (name === "paid") {
    const match = /^(\d+)\s+(\S{6,160})$/.exec(args);
    if (!match) {
      await telegram("sendMessage", { chat_id: message.chat.id, text: "Формат: /paid <номер_заявки> <tx_hash>" });
      return;
    }
    const withdrawal = store.withdrawals[match[1]];
    if (!withdrawal || withdrawal.status !== "pending") {
      await telegram("sendMessage", { chat_id: message.chat.id, text: "Ожидающая заявка с таким номером не найдена." });
      return;
    }
    withdrawal.status = "paid";
    withdrawal.txHash = match[2];
    withdrawal.paidAt = Date.now();
    persist();
    await telegram("sendMessage", {
      chat_id: withdrawal.userId,
      text: "Заявка #" + withdrawal.id + " отмечена как выплаченная.\nТранзакция: " + withdrawal.txHash
    });
    await telegram("sendMessage", { chat_id: message.chat.id, text: "Заявка #" + withdrawal.id + " отмечена выплаченной." });
    return;
  }

  if (name === "reject") {
    const match = /^(\d+)(?:\s+([\s\S]+))?$/.exec(args);
    if (!match) {
      await telegram("sendMessage", { chat_id: message.chat.id, text: "Формат: /reject <номер_заявки> <причина>" });
      return;
    }
    const withdrawal = store.withdrawals[match[1]];
    if (!withdrawal || withdrawal.status !== "pending") {
      await telegram("sendMessage", { chat_id: message.chat.id, text: "Ожидающая заявка с таким номером не найдена." });
      return;
    }
    const account = getAccount(withdrawal.userId);
    account.balance += withdrawal.amount;
    withdrawal.status = "rejected";
    withdrawal.reason = (match[2] || "Отклонено администратором").slice(0, 240);
    withdrawal.rejectedAt = Date.now();
    persist();
    await telegram("sendMessage", {
      chat_id: withdrawal.userId,
      text: "Заявка #" + withdrawal.id + " отклонена. Баланс возвращён.\nПричина: " + withdrawal.reason
    });
    await telegram("sendMessage", { chat_id: message.chat.id, text: "Заявка #" + withdrawal.id + " отклонена, баланс возвращён." });
  }
}

async function pollBot() {
  let offset = 0;
  try {
    await telegram("setMyCommands", {
      commands: [
        { command: "start", description: "Открыть Gram Miner" },
        { command: "referrals", description: "Посмотреть приглашённых друзей" },
        { command: "support", description: "Связаться с поддержкой" },
        { command: "help", description: "Список команд" },
        { command: "myid", description: "Узнать свой Telegram ID" }
      ]
    });
  } catch (error) {
    console.error("Could not register Telegram bot commands:", error.message);
  }
  while (true) {
    try {
      const updates = await telegram("getUpdates", {
        offset,
        timeout: 30,
        allowed_updates: ["message", "pre_checkout_query"]
      });
      for (const update of updates) {
        offset = update.update_id + 1;
        await handleUpdate(update);
      }
    } catch (error) {
      console.error("Telegram polling error:", error.message);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
}

function createServer() {
  return http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) {
      await handleApi(request, response, url.pathname);
      return;
    }
    if (request.method === "GET" &&
        (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/gram-miner.html")) {
      const html = fs.readFileSync(path.join(__dirname, "index.html"));
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'self' https://telegram.org; script-src 'self' https://telegram.org 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://api.telegram.org; frame-ancestors https://web.telegram.org https://*.telegram.org; base-uri 'none'; form-action 'self'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer"
      });
      response.end(html);
      return;
    }
    if (request.method === "GET" && url.pathname === "/healthz") {
      return sendJson(response, 200, { ok: true });
    }
    sendJson(response, 404, { error: "Not found." });
  });
}

if (require.main === module) {
  const server = createServer();
  server.listen(PORT, HOST, () => console.log("Gram Miner server listening on " + HOST + ":" + PORT));
  pollBot();
}

module.exports = {
  createServer,
  verifyInitData,
  getAccount,
  publicAccount,
  handleUpdate,
  registerTap
};
