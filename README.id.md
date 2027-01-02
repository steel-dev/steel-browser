<br />
<p align="center">
<a href="https://steel.dev">
  <img src=".github/assets/steel-logo.svg" alt="Steel Logo" width="72">
</a>
</p>

<h3 align="center"><b>Steel</b></h3>
<p align="center">
    <b>API browser open-source untuk agen & aplikasi AI.</b> <br />
    Cara terbaik untuk membangun agen web langsung dan alat otomasi browser.
</p>

<div align="center">

[![Commit Activity](https://img.shields.io/github/commit-activity/m/steel-dev/steel-browser?color=yellow)](https://github.com/steel-dev/steel-browser/commits/main)
[![License](https://img.shields.io/github/license/steel-dev/steel-browser?color=yellow)](https://github.com/steel-dev/steel-browser/blob/main/LICENSE)
[![Discord](https://img.shields.io/discord/1285696350117167226?label=discord)](https://discord.gg/steel-dev)
[![Twitter Follow](https://img.shields.io/twitter/follow/steeldotdev)](https://twitter.com/steeldotdev)
[![GitHub stars](https://img.shields.io/github/stars/steel-dev/steel-browser)](https://github.com/steel-dev/steel-browser)
</div>

<h4 align="center">
    <a href="https://app.steel.dev/sign-up" target="_blank">
      Mulai
  </a>  ·
    <a href="https://docs.steel.dev/" target="_blank">
      Dokumentasi
  </a>  ·
    <a href="https://steel.dev/" target="_blank">
      Situs Web
  </a> ·
  <a href="https://github.com/steel-dev/steel-cookbook" target="_blank">
      Buku Resep
  </a>
</h4>

<p align="center">
  <img src=".github/assets/demo.gif" alt="Steel Demo" width="800">
</p>

## ✨ Sorotan

[Steel.dev](https://steel.dev) adalah API browser sumber terbuka yang memudahkan pembuatan aplikasi dan agen AI yang berinteraksi dengan web. Alih-alih membangun infrastruktur otomasi dari awal, Anda dapat fokus pada aplikasi AI Anda sementara Steel menangani kompleksitasnya.

Di balik layar, Steel mengelola sesi, halaman, dan proses browser, sehingga Anda dapat melakukan tugas penjelajahan yang kompleks secara terprogram tanpa kerumitan apa pun:
- **Kontrol Browser Penuh**: Menggunakan Puppeteer dan CDP untuk kontrol penuh atas instans Chrome -- memungkinkan Anda terhubung menggunakan Puppeteer, Playwright, atau Selenium.
- **Manajemen Sesi**: Mempertahankan status browser, cookie, dan penyimpanan lokal di seluruh permintaan
- **Dukungan Proxy**: Manajemen rantai proxy bawaan untuk rotasi IP
- **Dukungan Ekstensi**: Muat ekstensi Chrome kustom untuk fungsionalitas yang ditingkatkan
- **Alat Debugging**: Logging perm

> Steel is in public beta and evolving every day. Your suggestions, ideas, and reported bugs help us immensely. Do not hesitate to join in the conversation on [Discord](https://discord.gg/steel-dev) or raise a GitHub issue. We read everything, respond to most, and love you.

If you love open-source, AI, and dev tools, [we're hiring across the stack](https://jobs.ashbyhq.com/steel)!

### Make sure to give us a star ⭐

<img width="200" alt="Start us on Github!" src=".github/assets/star_img.png">

## 🛠️ Getting Started

The easiest way to get started with Steel is by creating a [Steel Cloud](https://app.steel.dev) account. Otherwise, you can deploy this Steel browser instance to a cloud provider or run it locally.

## ⚡ Quick Deploy

If you're looking to deploy to a cloud provider, we've got you covered.

| Deployment methods                         | Link                                                                                                                                                                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Image Docker Siap Pakai (API + UI gabungan) | [![Deploy with Github Container Registry](https://img.shields.io/badge/GHCR-478CFF?style=for-the-badge&labelColor=478CFF&logo=github&logoColor=white)](https://github.com/steel-dev/steel-browser/pkgs/container/steel-browser) |
| Deploy 1 klik ke Railway                  | [![Deploy on Railway](https://img.shields.io/badge/Railway-B039CB?style=for-the-badge&labelColor=B039CB&logo=railway&logoColor=white)](https://railway.app/deploy/steelbrowser)                                                 |
| Deploy 1 klik ke Render                   | [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy)                                                                                                                         |
## 💻 Menjalankan Secara Lokal

### Docker

Cara paling sederhana untuk men-deploy/menjalankan instans browser Steel secara lokal adalah dengan menjalankan image Docker yang sudah dibuat sebelumnya:

```bash
# Pull and run the Docker image
docker run -p 3000:3000 -p 9223:9223 ghcr.io/steel-dev/steel-browser
```

> [!WARNING]
> Port 3000 dan 9223 tidak memiliki autentikasi. Jangan mengeksposnya ke internet publik atau jaringan tidak tepercaya lainnya. Lihat [SECURITY.md](SECURITY.md).

Ini akan memulai server browser Steel pada port
```bash
DOCKER_DEFAULT_PLATFORM=linux/arm64 docker compose up
```

## Mulai Cepat untuk Kontributor

Saat mengembangkan secara lokal, Anda perlu menjalankan file [`docker-compose.dev.yml`](./docker-compose.dev.yml) alih-alih file [`docker-compose.yml`](./docker-compose.yml) default agar perubahan lokal Anda tercermin. Melakukan ini akan membangun image Docker dari direktori [`api`](./api) dan [`ui`](./ui) serta menjalankan server dan UI pada port 3000 dan 5173 secara berurutan.

```bash
docker compose -f docker-compose.dev.yml up
```

Anda juga perlu menjalankannya dengan `--build` untuk memastikan image Docker dibangun ulang setiap kali Anda melakukan perubahan:

```bash
docker compose -f docker-compose.dev.yml up --build
```

Jika Anda menjalankan pada host kustom, salin [`.env.example`](./.env.example) ke `.env` dan atur `DOMAIN` serta `CDP_DOMAIN` ke host Anda. Docker Compose membaca file `.env` secara otomatis.

### Node.js
Alternatifnya, jika Anda telah menginstal Node.js dan Chrome, Anda dapat menjalankan server dan UI secara langsung:

```bash
npm install
npm run dev
```

Ini juga akan memulai server Steel pada port 3000 dan UI pada port 5173.

Pastikan executable Chrome telah terinstal dan berada di salah satu path berikut:

- **Linux**:
  `/usr/bin/google-chrome`

- **MacOS**:
  `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`

- **Windows**:
  - `C:\Program Files\Google\Chrome\Application\chrome.exe` ATAU
  - `C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`

#### Executable Chrome Kustom

Jika Anda memiliki executable Chrome kustom atau path yang berbeda, Anda dapat mengatur variabel lingkungan `CHROME_EXECUTABLE_PATH` ke path executable Chrome Anda:

```bash
export CHROME_EXECUTABLE_PATH=/path/to/your/chrome
npm run dev
```

Untuk detail lebih lanjut tentang tempat pemeriksaannya, lihat [`api/src/utils/browser.ts`](./api/src/utils/browser.ts).
## 🏄🏽‍♂️ Penggunaan

> Jika Anda mencari contoh cepat tentang cara menggunakan Steel, lihat [Cookbook](https://github.com/steel-dev/steel-cookbook).
>
> Alternatifnya, Anda juga dapat mencoba [paket REPL](./repl/README.md) dengan `cd repl` dan `npm run start`

Ada tiga cara utama untuk berinteraksi dengan API browser Steel:

1. [Menggunakan Sesi](#sessions)
2. [Menggunakan Endpoint Quick Actions](#quick-actions-api)
3. [Menggunakan API Perintah](#commands-api)

Dalam contoh-contoh ini, kami mengasumsikan endpoint API Steel kustom Anda adalah `http://localhost:3000`.

Dokumentasi REST OpenAPI lengkap dapat ditemukan [di situs kami](https://docs.steel.dev/api-reference) dan pada instans Steel lokal Anda di `http://localhost:3000/documentation`.

#### Menggunakan SDK

Jika Anda lebih suka menggunakan SDK Python dan Node kami, Anda dapat menginstal paket `steel-sdk` untuk Node atau Python.

SDK ini dibangun di atas REST API dan menyediakan cara yang lebih nyaman untuk berinteraksi dengan API browser Steel. SDK ini sepenuhnya bertipe, dan kompatibel dengan Steel Cloud maupun instans Steel yang dihosting sendiri (dapat diubah menggunakan opsi `baseURL` pada Node dan `base_url` pada Python).
Untuk detail selengkapnya tentang cara menginstal dan menggunakan SDK, silakan lihat [Referensi SDK Node](https://github.com/steel-dev/steel-node/blob/main/api.md) dan [Referensi SDK Python](https://github.com/steel-dev/steel-python/blob/main/api.md).

### Sesi

Endpoint `/sessions` memungkinkan Anda meluncurkan ulang browser dengan opsi atau ekstensi kustom (misalnya dengan proxy kustom) dan juga mengatur ulang status browser. Cocok untuk alur kerja stateful yang kompleks yang membutuhkan kontrol terperinci.

Setelah Anda memiliki sesi, Anda dapat menggunakan ID sesi atau URL root untuk berinteraksi dengan browser. Untuk melakukannya, Anda perlu menggunakan Puppeteer atau Playwright. Anda dapat menemukan beberapa contoh cara menggunakan Puppeteer dan Playwright dengan Steel
<details open>
<summary><b>Membuat Sesi menggunakan Node SDK</b></summary>
<br>

```typescript
import Steel from "steel-sdk";

const client = new Steel({
  baseURL: "http://localhost:3000", // Custom API Base URL override
});

(async () => {
  try {
    // Create a new browser session with current API fields
    const session = await client.sessions.create({
      blockAds: true,
      proxyUrl: "user:pass@host:port", // optional
      dimensions: { width: 1280, height: 800 }, // optional
    });
    console.log("Created session with ID:", session.id);
  } catch (error) {
    console.error("Error creating session:", error);
  }
})();
```

</details>

<details>
<summary><b>Membuat Sesi menggunakan Python SDK</b></summary>
<br>

```python
import os
from steel import Steel

client = Steel(
    base_url="http://localhost:3000",  # Custom API Base URL override
)

try:
    # Create a new browser session with custom options
    session = client.sessions.create(
        block_ads=True,
        proxy_url="user:pass@host:port",  # optional
        dimensions={"width": 1280, "height": 800},  # optional
    )
    print("Created session with ID:", session.id)
except Exception as e:
    print("Error creating session:", e)
```
</details>

<details>
<summary><b>Membuat Sesi menggunakan Curl</b></summary>
<br>

```bash
# Launch a new browser session
curl -X POST http://localhost:3000/v1/sessions \
  -H "Content-Type: application/json" \
  -d '{
    "proxyUrl": "user:pass@host:port",
    "blockAds": true,
    "dimensions": { "width": 1280, "height": 800 }
  }'
```

</details>

#### Sesi Selenium

> **Catatan:** Integrasi ini tidak mendukung semua fitur API sesi browser berbasis CDP.

Bagi tim yang sudah memiliki alur kerja Selenium
<details>
<summary><b>Menggunakan Curl</b></summary>
<br>

```bash
# Launch a Selenium session
curl -X POST http://localhost:3000/v1/sessions \
  -H "Content-Type: application/json" \
  -d '{
    "isSelenium": true
  }'
```

</details>
<br>

API Selenium sepenuhnya kompatibel dengan protokol WebDriver Selenium, sehingga Anda dapat menggunakan klien Selenium yang sudah ada untuk terhubung ke browser Steel. **Untuk detail selengkapnya tentang penggunaan Selenium dengan Steel, lihat [Dokumentasi Selenium](https://docs.steel.dev/overview/guides/selenium).**

### API Tindakan Cepat

Endpoint `/scrape`, `/screenshot`, dan `/pdf` memungkinkan Anda mengekstrak data yang bersih dan terformat dengan baik secara cepat dari halaman web mana pun menggunakan server Steel yang sedang berjalan. Ideal untuk pekerjaan sederhana, hanya-baca, dan sesuai permintaan:

<details open>
<summary><b>Scrape Halaman Web</b></summary>
<br>

Ekstrak konten HTML dari halaman web.

```bash
# Example using the Actions API
curl -X POST http://0.0.0.0:3000/v1/scrape \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://example.com",
    "delay": 1000
  }'
```
</details>

<details>
<summary><b>Ambil Tangkapan Layar</b></summary>
<br>

Ambil tangkapan layar halaman web.

```bash
# Example using the Actions API
curl -X POST http://0.0.0.0:3000/v1/screenshot \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://example.com",
    "fullPage": true
  }' --output screenshot.png
```

</details>

<details>
<summary><b>Unduh PDF</b></summary>
<br>

Unduh PDF halaman web.

```bash
# Example using the Actions API
curl -X POST http://0.0.0.0:3000/v1/pdf \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://example.com"
  }' --output output.pdf
```

</details>

### Commands API

Endpoint `/sessions/{sessionId}/commands` mengendalikan browser sesi dengan perintah tingkat tinggi. Endpoint ini dibuat untuk agen AI: ambil snapshot halaman, lalu bertindak pada elemen berdasarkan ref dalam snapshot. Satu permintaan dapat menjalankan beberapa perintah dan mengembalikan status halaman yang
API commands bersifat eksperimental dan nonaktif secara default. Jalankan server dengan `ENABLE_COMMANDS_API=true` untuk mengaktifkannya.

```bash
curl -X POST http://localhost:3000/v1/sessions/$SESSION_ID/commands \
  -H "Content-Type: application/json" \
  -d '{
    "commands": [
      { "command": "navigate", "url": "https://example.com" },
      { "command": "snapshot", "interactive": true }
    ]
  }'
```

Respons berisi snapshot, misalnya `- link "Learn more" [ref=e1]`. Kirim `{ "command": "click", "target": "e1" }` untuk mengklik tautan. Lihat [dokumentasi Commands API](./docs/COMMANDS.md) untuk setiap perintah, format respons, dan kode error.

## Ikut terlibat

Steel browser adalah proyek sumber terbuka, dan kami menyambut kontribusi!

- Ada pertanyaan/ide/masukan? Bergabunglah di [Discord](https://discord.gg/steel-dev)
- Menemukan bug? Buka issue di [GitHub](https://github.com/steel-dev/steel-browser/issues)
## Lisensi

[Apache 2.0](./LICENSE)

---

Dibuat dengan ❤️ oleh tim Steel.
