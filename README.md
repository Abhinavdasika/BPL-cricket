# BPL — Boys Premium League (Zero-Error Free Online Deploy)

Works on **Node.js 18–26+** with zero bundlers and zero Windows CLI bugs!

## Deploy Free Online in 2 Minutes (Render.com — No Credit Card)
1. Go to **https://github.com/new** and create a free repository (e.g. `bpl-cricket`).
2. Click **"uploading an existing file"** and drag-and-drop all files from this folder (`package.json`, `server.mjs`, `render.yaml`, and the `public` folder) → click **Commit changes**.
3. Go to **https://render.com** (sign in with GitHub) → click **New + → Web Service** → select your `bpl-cricket` repo.
4. Set:
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Type**: **Free**
   - *(Optional)* Under **Environment Variables**, add `ADMIN_SECRET` = your custom secret PIN (default is `BPL-ADMIN-2026`).
5. Click **Create Web Service**.
6. In ~60 seconds, Render gives you a live link like `https://bpl-cricket.onrender.com`:
   - **Share with friends**: `https://bpl-cricket.onrender.com`
   - **Your Developer Admin Console**: `https://bpl-cricket.onrender.com/admin.html`

## Test Instantly on Your PC / Same Wi-Fi
Double-click **`RUN_LOCAL.bat`** to open BPL immediately at `http://localhost:3000`.
