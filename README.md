# Gram Miner

Telegram Mini App and bot backend. The Node server serves `index.html` and the `/api` endpoints from the same HTTPS origin; GitHub Pages alone cannot run the bot or payment API.

Current game rates: level 1 earns 0.25 GRAM/day, level 2 earns 0.50 GRAM/day, and each tap earns 0.00000050 GRAM. The app displays balances to eight decimal places.

Tap rewards are rate-limited on the server to one tap per second and 60 taps per rolling minute. Repeated rapid requests trigger escalating temporary lockouts; the browser-side cooldown is only a convenience, not the security boundary.

## Run

Requires Node.js 18 or newer. No npm packages are required.

1. Create a bot with BotFather and deploy this repository to a Node.js host with HTTPS.
2. Start once with `BOT_TOKEN`, `BOT_USERNAME`, and `WEBAPP_URL` set. Use the public HTTPS address as `WEBAPP_URL`, for example `https://miner.example.com/`.
3. Message the bot `/myid`, copy your numeric Telegram ID, stop the server, then restart with `ADMIN_IDS` set to that ID.

Example:

```sh
HOST='0.0.0.0' \
PORT='8080' \
BOT_TOKEN='your-token' \
BOT_USERNAME='your_bot_username' \
WEBAPP_URL='https://miner.example.com/' \
ADMIN_IDS='123456789' \
npm start
```

Keep the bot token out of Git and back up `gram-miner-data.json`. Run one server instance so bot updates and account changes share the same data file.

Run the built-in checks with `npm test`.

## Bot commands

- `/start` — greeting, referral count, invite link, and app button.
- `/referrals` — referral count and personal invite link.
- `/support` — opens `@Shadowsow_sf`.
- `/help` — lists user commands; admins also see management commands.
- `/myid` — displays the caller's Telegram ID.
- `/grant <telegram_id> <level>` — admin-only manual level grant.
- `/withdrawals` — admin-only list of pending withdrawal requests.
- `/paid <request_id> <tx_hash>` — admin records a payout already sent from their wallet.
- `/reject <request_id> <reason>` — admin rejects a request and returns its reserved in-app balance.

Stars payments are processed by Telegram and credited to the bot's Stars balance. Withdrawals are manual: the bot queues requests but never holds wallet keys or sends blockchain transactions. Confirm the payout token and network with users before sending funds.
