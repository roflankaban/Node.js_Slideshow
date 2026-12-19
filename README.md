# Node.js Slideshow

Local multi-device synchronized media slideshow server built with **Node.js**, **Express**, **EJS**, **Socket.IO**, and **FFmpeg**. Designed for smooth triptych presentation across desktops and mobile browsers on a local network, with two isolated PIN-protected rooms, balanced non-repeating playback, a server-blurred login backdrop, and a live ANSI/UTF-8 terminal dashboard.

## Features

- **Two Isolated Rooms**
  - PIN-based login routes viewers to Room 1 (`/slideshow`) or Room 2 (`/slideshow2`).
  - Session authentication is enforced independently per room on both static media HTTP routes (`mediaAuth1` / `mediaAuth2`) and Socket.IO room joins.
- **Balanced 50/50 Queue Without Repeats**
  - Scans configured folders and separates static photos (`.png`, `.jpg`, `.jpeg`) from videos/GIFs (`.gif`, `.mp4`, `.webm`, `.ogg`).
  - Strictly alternates 50/50 between photos and videos/GIFs until the smaller pool empties so large photo collections do not drown out videos.
  - Persists played history per room: Room 1 uses `shownFiles_s1.json`, while **Room 2** uses double-protected encrypted history (`shownFiles_s2.enc`: one-way keyed `HMAC-SHA256` per path + `AES-256-GCM` via `scrypt` with random salt/IV per save, automatically migrating and wiping any legacy `shownFiles_s2.json`). Reshuffles only after the full library has been played.
- **Cross-Device Sync & Adaptive Timers**
  - All connected devices in a room stay synchronized on the same media and timeline (using elapsed offsets to avoid clock skew).
  - Triptych side panels mirror the single `<video>` via `<canvas>`, avoiding parallel video stream desync.
  - Short videos loop until the room slide timer ends; long videos play in full; playback pauses automatically when the last viewer disconnects.
  - Continuous circular-aware drift correction and double-tap / scrubber seeking across all clients in the room.
- **Server-Blurred Login Backdrop & Dynamic Favicon**
  - Renders a blurred JPEG backdrop (`ffmpeg` `gblur`) in memory from Room 1 media and serves it via rotating short-lived tokens (`/login-bg/:token`), keeping original files protected even against DevTools edits or page zoom.
  - Includes a stealth SVG triptych fallback (`/favicon.svg`) and a live blurred tab favicon (`public/favicon.js`) that updates on each slide.
- **Room Controls, Audio & Moderation**
  - **Room 1**: video audio enabled by default without volume sliders; bottom hover dock with clickable progress bar and fullscreen toggle.
  - **Room 2**: bottom hover dock with interactive scrubber, floating time preview, quick mute/unmute toggle, and fullscreen toggle.
  - **Both Rooms**: hover-activated floating slide timer panel (`15s` / `30s` / `60s` presets + custom seconds) and a simple 2-step **Delete** button with inline confirmation (scoped strictly to the authenticated room session).
- **Graphical Console Dashboard (`console_ui.js`)**
  - Live ANSI/UTF-8 terminal UI displaying server status, directory health, room progress bars, viewer counts, active media progress, login backdrop status, 4K upscaler stats, and a color-coded event log (falls back cleanly to timestamped logs in non-TTY environments or with `NO_TUI=1`).
- **Optional ComfyUI 4K Upscaler (`upscaler.js`)**
  - Automatically upscales static photos below 4K using a local ComfyUI instance: **Room 1** uses `RealESRGAN_x4plus_anime_6B.pth` (illustrations/drawings) and **Room 2** uses `4x-UltraSharp.pth` (photos).
  - Keeps results in a bounded in-memory LRU RAM cache (8 items) with zero permanent disk writes and leaves original files untouched (`PreviewImage` + single overwritten temp input file).
  - Respects shared ComfyUI usage by checking `/queue` before submitting (skips silently if another project is running, never calls `/free` or `/interrupt`). Prefetches the next queued photo in the background and seamlessly hot-swaps current slides via `media_upscaled` when finished.
- **Real-Time WebGL2 Video Upscaler & 60fps Frame Generation (`public/video_upscaler.js`)**
  - Lossless-Scaling-class zero-latency GPU shaders running directly in the browser: **Anime4K** (line darkening + bicubic edge sharpening) for **Room 1** drawings and **AMD FSR 1.0 (EASU + RCAS)** for **Room 2** real videos.
  - Includes optional **Optical-Flow Frame Generation to 60 fps** (`requestVideoFrameCallback` + 2-stage coarse-to-fine block matching with scene-cut fallback; auto-skips videos already ≥50 fps).
  - Controlled per device via compact **`4K`** and **`60`** toggle pills in the bottom dock (persisted in `localStorage`).

## Requirements

- **Node.js** v18+ (tested on Windows)
- **FFmpeg** (`ffmpeg` and `ffprobe` available in `PATH`)

## Quick Start

1. Clone the repository:
   ```bash
   git clone https://github.com/roflankaban/Node.js_Slideshow.git
   cd Node.js_Slideshow
   ```
2. Install dependencies:
   ```bash
   npm install
   ```
3. Create your local `passwords.js` from the example template:
   ```bash
   copy passwords.example.js passwords.js
   ```
   Edit `passwords.js` and set your own PINs for Room 1 (`PASSWORD`) and Room 2 (`SECOND_PASSWORD`). Optionally set `S2_HISTORY_KEY` for a dedicated Room 2 history encryption key (defaults to `SECOND_PASSWORD`).
4. Adjust the media directory paths in `server.js` (`BASE_DRIVE_PATH`, `BASE_DRIVE_PATH2`, and folder names) to match your local drives.
5. Start the server:
   ```bash
   node server.js
   ```
   Or double-click `Node slideshow server.bat` on Windows. Then open `http://localhost:5000` (or `http://<your-lan-ip>:5000` from phones/tablets on the same network).

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `5000` | HTTP and Socket.IO listening port |
| `SESSION_SECRET` | `slideshow_local_session_secret` | Express session signing secret |
| `NO_TUI` | unset | Set to `1` to disable the live TTY box dashboard and print plain timestamped logs |
| `COMFY_URL` | `http://127.0.0.1:8188` | Local ComfyUI API URL used for optional 4K image upscaling |
| `UPSCALE_ENABLED` | `1` | Set to `0` to disable automatic 4K image upscaling |
| `S2_HISTORY_KEY` | `SECOND_PASSWORD` | Optional dedicated secret key for encrypting Room 2 history (`shownFiles_s2.enc`) |

## Project Structure

- `server.js` — Express server, session auth, media routes, 50/50 queue manager, Socket.IO sync, and FFmpeg login backdrop pipeline
- `console_ui.js` — Zero-dependency ANSI/UTF-8 terminal dashboard and logger
- `upscaler.js` — Optional ComfyUI 4K image upscaler with RAM-only LRU cache and shared `/queue` etiquette
- `encrypted_history.js` — Room 2 double-protected history store (one-way keyed `HMAC-SHA256` + `AES-256-GCM` via `scrypt`, secure legacy wipe)
- `passwords.example.js` — Template for local `passwords.js` (ignored by Git)
- `views/login.ejs` — PIN login screen with blurred backdrop and mobile-friendly numeric keypad
- `views/slideshow.ejs` — Room 1 viewer interface
- `views/slideshow2.ejs` — Room 2 viewer interface with scrubber and mute toggle
- `public/style.css` — Dark glassmorphism UI and hover-reveal control styles
- `public/favicon.svg` & `public/favicon.js` — Stealth SVG fallback icon and dynamic blurred tab favicon updater
- `public/video_upscaler.js` — Real-time WebGL2 video upscaler (Anime4K / AMD FSR 1.0) and optical-flow 60fps frame generator
- `Node slideshow server.bat` — Windows UTF-8 launcher script
