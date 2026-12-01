# Arshiam (Arshnaz)

A personal planning app for tasks, notes, goals and calendar — built and used daily by its author, and designed from the start to be operable by AI agents as well as by hand.

**Live app:** https://arshnaz.vercel.app

## What it does

- **Tasks & folders** — organise work into folders and subfolders, with a pinned "master task" per goal.
- **Notes & memories** — long-form notes attached to the same workspace as the tasks they belong to.
- **Calendar** — events alongside tasks in one planning view.
- **Goals** — top-level goals broken down into concrete steps (tasks), with progress notes.
- **Agent API** — a token-authenticated API (`/api/v1/agent/...`) that lets an AI assistant read and write tasks, folders, memories and calendar items under scoped permissions, so planning work can be delegated to an agent and synced back.

## Tech stack

- **Frontend:** TypeScript, React, Vite, Radix UI; Capacitor for the Android build
- **Backend:** Vercel serverless functions (`api/`), Firebase Admin SDK, Zod validation
- **Data:** Cloud Firestore
- **Testing:** Vitest (API tests and Firestore rules tests)

## Repository layout

- `frontend/` — the web app
- `api/` — Vercel serverless functions, including the agent API and its test suites
- `docs/` — setup and implementation notes

## Author

Hamed Haramipour — pharmacist and researcher, Sydney, Australia.
