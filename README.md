# un-ai

**Bilingual voice reception for clinics in Kazakhstan.**

un-ai helps patients find a doctor, check appointment availability, book a visit and cancel an appointment through a voice or text conversation. The current clinic demo is configured for **Ak-Zhol**. Staff manage schedules and appointments in the protected **Smart Reception** console.

**Live application:** https://un-ai.lovable.app

## Product

- **Neo-Audio Cockpit:** an interactive acoustic sphere, voice input, chat history and suggested requests.
- **Kazakh and Russian:** KZ / RU interface switching, assistant replies and neural voice output.
- **Appointment workflow:** availability is retrieved from the database; bookings require patient details and confirmation.
- **Overbooking protection:** booking and cancellation use atomic database functions.
- **Smart Reception:** doctor list, schedule calendar, appointment management and live slot updates.
- **Voice cost controls:** private MP3 caching, usage statistics, daily and monthly quotas, rate limiting and an administrator-controlled switch.

## Screenshots

Actual application captures; no patient records are shown.

### Desktop — Kazakh cockpit

![un-ai desktop cockpit with Kazakh chat and the KZ / RU language selector](docs/screenshots/cockpit-desktop.png)

### Mobile — Russian cockpit

<img src="docs/screenshots/cockpit-mobile.png" alt="un-ai mobile cockpit with Russian labels and chat" width="390" />

## Languages and device support

| Language | Interface label | Language code | Female voice | Male voice |
| --- | --- | --- | --- | --- |
| Kazakh | KZ | `kk-KZ` | Aigul Neural | Daulet Neural |
| Russian | RU | `ru-RU` | Svetlana Neural | Dmitry Neural |

Kazakh is the default patient-facing language. **Kyrgyz is not a supported application language.** Smart Reception currently uses Russian labels; it is not fully localized into Kazakh.

Voice input uses the browser's speech recognition service, so language support and microphone permissions depend on the device and browser. In particular, Kazakh voice input may be unavailable on iPhone browsers. Text input and suggested requests remain available, with Kazakh voice replies synthesized by Azure Speech. Open the application in Safari or Chrome rather than an embedded messenger browser, and interact with a control before expecting audio playback.

## Architecture

```text
Patient browser
  ├─ Neo-Audio Cockpit: voice input + text chat
  ├─ Assistant API → AI model + clinic tools
  │                    └─ PostgreSQL: availability and atomic booking
  └─ TTS API → quota checks + private MP3 cache → Azure Speech
       └─ MP3 playback through a reused HTMLAudioElement

Staff browser
  └─ Sign-in → staff authorization → Smart Reception
       ├─ Protected server functions → appointments
       └─ Live schedule-slot updates
```

| Layer | Technology |
| --- | --- |
| Application | React 19, TypeScript, TanStack Start and TanStack Router |
| UI | Tailwind CSS v4, shadcn/ui, Canvas acoustic visualization |
| Data access | TanStack Query, PostgreSQL, Lovable Cloud auth and storage |
| Assistant | AI SDK, Lovable AI gateway, tool-based clinic operations |
| Speech output | Azure Speech neural synthesis, private MP3 caching |
| Runtime | Vite development server; Cloudflare Worker deployment |
| Tests | Vitest and Testing Library |

### Main modules

| Path | Responsibility |
| --- | --- |
| `src/routes/index.tsx` | Patient cockpit, language selection and conversation |
| `src/routes/_authenticated/` | Staff-only reception console |
| `src/routes/api/public/` | Assistant, availability, booking, cancellation and TTS HTTP handlers |
| `src/lib/clinic.server.ts` | Clinic operations and database function calls |
| `src/lib/reception.functions.ts` | Staff-authorized server functions |
| `src/lib/i18n.ts` | Kazakh and Russian patient interface strings |
| `src/lib/tts.shared.ts` | Voice selection, SSML and text limits |
| `src/lib/tts.ts` | Browser audio playback and failure handling |
| `src/test/` | Routing, voice, playback and TTS regression tests |

HTTP handlers are TanStack Start server routes, not standalone Edge Functions.

### Data and security

The core entities are `doctors`, `schedule_slots`, `appointments` and `call_logs`. Booking and cancellation go through `book_slot` and `cancel_appointment`, keeping slot changes atomic. Patient records and dialogue logs are not anonymously readable. Reception access requires both sign-in and the protected `staff` role. Public appointment lookups verify the patient's name and phone; cancellation verifies the phone against the appointment.

Azure credentials stay on the server. Voice usage is reserved atomically before synthesis, and cached MP3 files are kept in private storage. Browser playback failures are handled separately from confirmed quota exhaustion.

The database retains a legacy doctor-specialty field named `specialty_ky`. This is a schema compatibility detail, **not an indication of Kyrgyz language support**. The current reception view displays `specialty_ru`.

## Local development

Use Bun with the project's configured Lovable Cloud environment.

```sh
bun install
bun run dev
```

Useful commands:

```sh
bun run test       # Regression tests
bun run lint       # Lint checks
bun run build      # Production build
```

Backend services and secrets must be configured separately for a new environment; installing dependencies alone does not provision the database.

### Configuration

| Variable | Scope | Purpose |
| --- | --- | --- |
| `AZURE_SPEECH_KEY` | Server secret | Azure Speech credential |
| `AZURE_SPEECH_REGION` | Server configuration | Region of the Speech resource |
| `LOVABLE_API_KEY` | Server secret | AI gateway access |
| `VITE_SUPABASE_URL` | Generated browser configuration | Cloud backend endpoint |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Generated browser configuration | Publishable client key |

Store private credentials in managed project secrets, never in source code or screenshots. Azure requests explicitly include `User-Agent` so synthesis works in the deployed Worker runtime as well as locally.

## Demo scope

This is a browser-based clinic reception application, not a telephone call-center integration or a medical diagnosis service. WhatsApp/SMS notifications and external clinic-system integrations are not included in the current implementation. Use representative test data for client demonstrations; production rollout requires the clinic's actual schedule, authorized staff accounts and an agreed patient-data handling process.
