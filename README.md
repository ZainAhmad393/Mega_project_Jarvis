---
title: JARVIS Assistant
emoji: 🤖
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
---

# 🤖 J.A.R.V.I.S Enterprise Command HUD & AI Assistant

Enterprise-ready personal AI assistant built with **Node.js / TypeScript**, **Express**, **WebSockets**, **Three.js** (`@pixiv/three-vrm`), **Google Gemini**, and **Groq** multi-key fallback.

## 🚀 Render Deployment Guide

This project runs on **Node.js** (not Python). If your Render service was previously configured for Python (`pip install -r requirements-cloud.txt`), update its settings or deploy via the included `render.yaml` Blueprint:

- **Runtime / Environment**: `Node` (Node 20+)
- **Build Command**: `npm install && npm run build`
- **Start Command**: `npm start`
- **Health Check Path**: `/api/health`

## 💻 Local Development

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and add your `GEMINI_API_KEY` / `GROQ_API_KEY`.
3. Start development server:
   ```bash
   npm run dev
   ```
4. Build & start production server:
   ```bash
   npm run build
   npm start
   ```
