# STPL Mega Auction

Live player auction board for the Student Tribe Premier League (200 lots, 10 teams, RTM cards, purse tracking, CSV/JSON export) with real-time syncing between the Admin portal and all 10 team dashboards.

## Run Live Locally (This Computer & Same Wi-Fi)

```bash
npm install
npm start
```

Open `http://localhost:3000` on the admin laptop. Share the printed **Same Wi-Fi/LAN** address (for example `http://192.168.1.10:3000`) with teams on the same network.

- **First Admin login:** Choose a password of 2 to 12 letters or numbers. (Or set the `ADMIN_PASSWORD` environment variable before starting the server.)
- **Default Team PINs:** Each team's code (`CSK`, `MI`, `RCB`, `KKR`, `SRH`, `DC`, `PBKS`, `RR`, `GT`, `LSG`). You can change them in **Teams & budget**.
- **Saved data:** Stored automatically in `data/auction-state.json` and `data/auth.json`.
- **Offline mode:** Opening `STPL Auction (4).html` directly still works offline in a single browser using `localStorage`.

## Go Live on the Internet

Deploy this folder to a Node.js host that supports persistent processes (such as **Render**, **Railway**, or **Fly.io**):

1. Push this folder to a GitHub repository.
2. Create a new Web Service connected to the repo:
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/api/health`
3. Set environment variables:
   - `ADMIN_PASSWORD` — your admin password (recommended for public hosting)
   - `DATA_DIR` — path to a persistent disk/volume (for example `/var/data`) so auction state survives restarts
4. Share the generated HTTPS URL with the 10 teams.

For a quick one-off event from your laptop without deploying, run `npm start` and expose port `3000` with a tunnel such as Cloudflare Tunnel (`cloudflared tunnel --url http://localhost:3000`) or ngrok (`ngrok http 3000`).
