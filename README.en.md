# ZiMiaoYuan (紫喵园)

[English](README.en.md) · [中文](README.md)

![Shen Xiao Li](logo.jpg)

ZiMiaoYuan is a non-profit mini program dedicated to campus stray cat management. Users can photograph campus cats, build digital profiles, mark spay/neuter and vaccination status, rate each cat's friendliness, and attach sticky notes to share observations. It supports filtering by coat color/gender/age, a statistics dashboard, and an admin review mechanism, facilitating scientific campus TNR (Trap-Neuter-Return) management.

On top of that, "Cat Detective" (猫探长) puts those profiles to work: a photo becomes a draft profile, plain language finds cats, every cat can speak for itself, and adoption posters are one tap away.

## ✨ Features

### Cat Profiles & Community

- **Login guidance** — First-time setup of nickname and avatar, with identity verification before publishing
- **Cat profiles** — Browse the campus cat gallery; the search bar and filter bar stay pinned to the top, filter by coat color, gender, and age
- **Today's picks** — The home page randomly recommends 2 cats, refreshed on every visit
- **Discover a cat** — Upload photos of a new cat with basic info (including spay/neuter & vaccination status) for review
- **Cat detail** — View a cat's full profile: photo carousel, info, health status, Chinese age labels, vaccination notes
- **Edit proposals** — Users submit corrections to cat info, effective after admin review
- **Discovery records** — Upload new photos (up to 3) for an existing cat, recording the encounter moment
- **Cat feed** — The "Feed" tab shows all reviewed discovery records school-wide in a waterfall layout, with pull-to-refresh and load-more
- **Record detail** — Enter from the "Discovery records" card on the cat detail page to browse all discovery records for that cat in a Moments-style waterfall
- **Sticky notes** — Attach text notes to a cat to share your observations and thoughts
- **Friendliness rating** — Rate a cat's friendliness from 1–5 stars, one vote per user per cat, showing the real-time average and vote count
- **Cat relationships** — Supports 7 relationship types (partner / parent-child / siblings / ex-partner / good friends / rivals / other); parent-child relationships auto-display as mother-daughter / father-son / mother-son / father-daughter based on gender; the detail page shows relationship details, and the edit page proposes additions and removals
- **Special status** — Cats can be marked as adopted / crossed the rainbow bridge / missing, admin-only; status labels appear on the detail page and cards
- **Statistics** — Number of cats on campus, spay/neuter rate, naming rate, coat color/gender/age distribution charts, daily visits; adopted / rainbow bridge / missing counts listed separately at the bottom
- **Image cache** — Cloud images are cached locally for instant viewing; view the cache size and clear it in one tap on the profile page
- **Profile** — User info, contribution stats, my submissions; tap avatar/nickname to edit personal info; ICP filing displayed
- **My submissions** — View the review status (pending / approved / rejected) of your submitted cats, records, and edit proposals; approved cards link to the cat detail page
- **Review notifications** — After a submission is approved or rejected, notify the user via WeChat subscription messages
- **Admin review** — Admins review new cats, edit proposals, and discovery records, with full cat info and photos available during review
- **Web admin console** — A standalone Vue3 + Element Plus web console (CloudBase static hosting) sharing the cloud development backend with the mini program: review cats/edit proposals/records, edit cat content and photos, download photo archives, record management, user management (roles/bans), AI poster management, sub-admin management (multi-admin with a super-admin tier), data dashboard; account password + token login

### AI Capabilities (Cat Detective)

- **Cat Detective chat** — Ask in plain language: "any friendly orange cats?" or "recommend a cat for adoption". The agent decides which tools to call and how many rounds, then answers **with citable data** — it never invents names or counts
- **Cat persona chat** — Tap "chat with it" on a cat's detail page and the AI becomes *that* cat. The persona is not hardcoded: it is projected from database fields — name, coat color, age, gender, plus the school-wide friendliness score (which decides whether it "rubs against everyone" or "bolts when it sees you") and the sticky notes students wrote
- **AI profile drafting** — Snap a photo on the upload page and coat color / gender / age / spay-neuter / vaccination are recognized and pre-filled. Two-stage vision (triage + original-image verification) keeps cost down; duplicate detection also surfaces likely existing profiles with the comparison basis
- **AI adoption poster** — One tap for a 1056×1568 vertical poster: AI illustration as the main visual, with name, basic info, a one-line description and a cat-specific mini program code composited client-side. Save and share directly
- **Global AI switch** — Admins can turn off every AI entry from the console. When off: entries hidden in the UI, AI pages blocked before render, cloud functions reject calls, and the scheduled worker skips consumption

## 🛠 Tech Stack

| Category | Technology |
|------|------|
| Framework | WeChat Mini Program (native) + TypeScript |
| UI components | [Vant Weapp](https://vant-ui.github.io/vant-weapp/) |
| Backend | WeChat Cloud Development (CloudBase) |
| Database | Cloud Database (NoSQL document-based) |
| Storage | Cloud Storage (image upload) |
| Cloud functions | Node.js + wx-server-sdk |
| Web admin | Vue3 + Vite + Element Plus |
| LLM | DeepSeek `deepseek-flash` (text / vision / tool calling) |
| Image generation | Zhipu GLM-Image (isolated behind an adapter layer) |
| AI architecture | Cloud-function gateway + ReAct agent + async task queue (timer trigger) |

## 📁 Project Structure

```
SUATCat/
├── miniprogram/               # Mini program frontend
│   ├── app.ts                 # Entry: cloud init, login, visit tracking
│   ├── app.json               # Routes, tabBar (5 tabs)
│   ├── app.wxss               # Global styles
│   ├── config/
│   │   ├── index.js           # Global config (env ID, enums, constants)
│   │   └── ai.js              # AI-side config (age/gender labels, model params)
│   ├── utils/
│   │   ├── api.js             # Cloud function call wrapper (settings cache + fresh refresh)
│   │   ├── aiApi.js           # AI cloud function wrappers
│   │   ├── aiGate.js          # AI page admission (toggle check + loading state + bail out)
│   │   ├── aiPrefill.js       # Vision result → form patch mapping
│   │   ├── constants.js       # Routes, storage keys, cloud function names
│   │   ├── imageCache.js      # Image cache utility (download, cache, clear, size)
│   │   ├── scene.js           # Launch param parsing (mini program code scene / q / catId)
│   │   └── util.js            # Utility functions (incl. requireProfile identity check)
│   ├── styles/theme.wxss      # Theme colors, CSS variables, utility classes
│   ├── components/
│   │   └── cat-card/          # Cat card component (image cache, border + fill + radius)
│   ├── pages/
│   │   ├── index/             # Home: banner + 2 random picks + quick entries
│   │   ├── feed/              # Feed: reviewed discovery records waterfall
│   │   ├── cats/list/         # List: pinned search + coat color/gender/age filters
│   │   ├── cats/detail/       # Detail: photos, info, health, relationships, records, notes, AI entries
│   │   ├── cats/edit/         # Edit proposal: corrections + relationship add/remove
│   │   ├── cats/records/      # Full record / sticky note list
│   │   ├── upload/            # Upload: new cat / add record (with AI prefill + duplicate hint)
│   │   ├── profile/           # Profile: user info, contribution stats, cache, edit, ICP
│   │   │   └── submissions/   #   My submissions: status of what you submitted
│   │   ├── stats/             # Statistics: count, spay/neuter rate, distribution, visits
│   │   ├── login/             # Login guidance: set avatar and nickname
│   │   ├── admin/             # Admin panel: new cat / edit / record review + all cats + AI panel
│   │   ├── article/           # Article detail
│   │   ├── about/             # About ZiMiaoYuan
│   │   └── ai/
│   │       ├── chat/          # Cat Detective / cat persona chat (reasoning toggle)
│   │       └── poster/        # AI adoption poster: task polling + canvas composition + save
│   └── typings/index.d.ts     # TypeScript definitions
├── cloudfunctions/            # Cloud functions
│   ├── # ===== Profiles & records =====
│   ├── login/                 # Login and auto-registration
│   ├── getCats/               # Cat list (paging, filtering, search)
│   ├── getCatDetail/          # Cat detail + records + relationship graph
│   ├── addCat/                # Create cat profile (with health status)
│   ├── uploadRecord/          # Upload discovery record / sticky note
│   ├── getRecords/            # Admin record list (status filter)
│   ├── getAllRecords/         # Paginated reviewed records (feed)
│   ├── getCatRecords/         # Paginated reviewed records for one cat
│   ├── rateCat/               # Friendliness rating (1-5 stars, one vote per user)
│   ├── updateCatRelationship/ # Add/remove cat relationships
│   ├── getUserStats/          # User contribution stats
│   ├── getStats/              # Global stats (count, spay/neuter rate, distribution, visits)
│   ├── trackVisit/            # Daily visit counter
│   ├── updateUser/            # Update nickname and avatar
│   ├── # ===== Review flow =====
│   ├── adminUpdateCat/        # Approve, update, delete, review edit proposals, toggle status
│   ├── proposeEdit/           # Submit edit proposal (incl. relationship changes)
│   ├── getPendingEdits/       # Pending edit proposals
│   ├── getPendingRecords/     # Pending discovery records
│   ├── reviewRecord/          # Review records (approve/reject) + edit/delete
│   ├── getPendingCounts/      # Pending counts by type
│   ├── getMySubmissions/      # Current user's submissions and statuses
│   ├── getUsers/              # Admin user list
│   ├── adminUpdateUser/       # Change role / ban, unban
│   ├── # ===== Content & config =====
│   ├── getBanners/            # Read home banners
│   ├── manageBanners/         # Manage home banners (admin)
│   ├── getArticle/            # Article detail
│   ├── manageArticles/        # Manage articles (admin)
│   ├── getSettings/           # Global feature toggles (public read)
│   ├── manageSettings/        # Global feature toggles (admin write)
│   ├── # ===== Web console auth =====
│   ├── adminLogin/            # Password login (issues token)
│   ├── adminManageAdmins/     # Super admin manages console admins
│   ├── adminGetImages/        # Batch fileID → temp URL
│   ├── initAdmin/             # One-time console admin bootstrap
│   ├── # ===== Cat Detective AI =====
│   ├── common/ai/             # Single source of truth for the AI lib (prompts/config/http/db/billing)
│   ├── aiGateway/             # Sync chat entry: auth, budget, context assembly, bookkeeping
│   ├── aiAgent/               # ReAct agent: multi-step tool calling (5 read-only tools)
│   ├── aiVision/              # Vision drafting: two-stage recognition + duplicate detection
│   ├── aiTaskCreate/          # Create async task (image generation)
│   ├── aiTaskStatus/          # Task status / latest poster within 90 days
│   ├── aiTaskWorker/          # Timer trigger: atomic claim and execution
│   ├── aiPosterQr/            # Poster mini program code (three-level fallback)
│   └── managePosters/         # Admin AI poster management (list/delete/cleanup)
├── scripts/                   # Dev and self-check scripts (see "AI Self-check")
├── docs/                      # Design and evaluation docs
├── web-admin/                 # Web admin console (Vue3 + Element Plus)
│   ├── src/api.ts             # callFunction wrapper (anonymous login + token injection)
│   ├── src/auth.ts            # token storage in localStorage
│   ├── src/imageCache.ts      # fileID → temp URL (batch resolution for archive download)
│   ├── src/downloadCatPhotos.ts  # Photo archive download (JSZip, lazy-loaded)
│   ├── src/components/CloudImage.vue  # fileID → temp URL image component (with zoom preview)
│   └── src/views/             # Login, review, cat management, records, users, posters, dashboard
├── tsconfig.json
└── project.config.json        # WeChat DevTools config
```

## 🎨 Design

A warm, healing campus style. The palette centers on mint green `#7EC8A8`, paired with a creamy beige `#FFF8EC` background and warm orange `#F2A65A` accents. Cat cards use a white background with rounded borders and soft shadows, with a consistent 16rpx corner radius throughout.

## 🚀 Local Development

1. Clone the project and open the root directory in **WeChat DevTools**
2. Fill in your cloud environment ID in `miniprogram/config/index.js`
3. In the terminal, `cd miniprogram/` and run `npm install`
4. In DevTools: **Tools → Build npm**
5. Right-click each cloud function directory under `cloudfunctions/` and choose **Upload and Deploy**

> If you don't need AI features, skip the "AI Deployment" section below — everything else works without it.

### AI Deployment

Five things must be done, or you will hit an error on some code path:

1. **Set environment variables** (CloudBase console → Cloud Functions → Environment Variables)
   `DEEPSEEK_API_KEY`, `ZHIPU_API_KEY`; optional `AI_GLOBAL_DAILY_CNY` (school-wide daily spend circuit breaker, default ¥30)
2. **Sync the shared library**: `node scripts/sync-ai-common.js`
   `cloudfunctions/common/ai/` is the single source of truth; each AI function's `lib/` is a copy. Re-sync after editing the source — edits to copies get overwritten
3. **Declare the `undici` dependency**: this environment runs Nodejs16.13, which has no global `fetch`; `undici` is the fallback. The sync script adds it automatically, but remember it when adding functions by hand
4. **Configure a timer trigger for `aiTaskWorker`** (the timer in `config.json`, once per minute), otherwise poster tasks stay `pending` forever
5. **Grant openapi permissions to `aiPosterQr`**: `config.json` needs `wxacode.get` and `wxacode.getUnlimited`; without them it silently falls back to a static QR code

Deploy a single function (must pass `--install-dependency true`, or the cloud won't install deps):

```bash
tcb fn deploy aiAgent --force --install-dependency true -e <your-env-id>
```

## 📦 Cloud Development

### Database Collections

| Collection | Description |
|------|------|
| `users` | User info (openid, nickname, avatar, role) |
| `cats` | Cat profiles (name, photos, coat color, age, gender, health, status, location) |
| `records` | Discovery records & sticky notes (cat reference, photos, content, author) |
| `editProposals` | Edit proposals (cat reference, proposer, changes, review status) |
| `dailyVisits` | Daily visit counts (date, count; auto-created on first visit) |
| `ratings` | Cat rating records (cat ID, user ID, 1-5 rating) |
| `relationships` | Cat relationships (both cat IDs, relationship type, note) |
| `banners` | Home page banners |
| `articles` | Article content |
| `admins` | Web admin accounts (username, password hash, role: super/admin) |
| `adminTokens` | Web admin login tokens (7-day validity) |
| `settings` | Global feature toggles (feed / records / notes visibility, guest browsing, detail page actions, discover-a-cat entry, **global AI switch**) |
| `ai_sessions` | AI sessions (summary, turn count, type, related cat) |
| `ai_messages` | AI message log (role, content, reasoning, tool calls, usage) |
| `ai_tasks` | Async tasks (poster generation: state machine, progress, retries, output fileID) |
| `ai_usage` | Usage and cost ledger (tokens, cache hits, cost, scene) |
| `ai_knowledge` | Campus cat care knowledge base (TNR, feeding, medical guidance, FAQ) |

### User Identity Verification

The `requireProfile()` method in `util.js` checks whether the current user has set a nickname and avatar. The following actions trigger verification:

- Entering the "Profile" page
- Submitting a discovered cat / updating cat photos / editing cat info
- Posting a sticky note

If not set, the user is redirected to the login guidance page and resumes the action after setup.

### Image Cache Mechanism

`cloud://` cloud storage images must be converted to temporary HTTPS links before rendering. `imageCache.js` adds local persistent caching on top of that:

1. Check `imageCacheMap` (a `cloud://` → local path mapping table maintained in Storage)
2. Cache hit → use the local path directly, **no network request needed**
3. Cache miss → `getTempFileURL` conversion → `downloadFile` download → `saveFile` persist to `USER_DATA_PATH`
4. Users can view the cache size and clear it in one tap on the "Profile" page

### User Roles

- `student` (default) — browse, upload, record, write sticky notes
- `admin` — all of the above + review `new cats`, `info edits`, `discovery records`

Manually set the `role` field to `"admin"` in the `users` collection to gain admin privileges.

The web console uses a separate `admins` collection + token authentication, decoupled from the mini program user system (see `web-admin/README.en.md`).

## 🤖 AI Capabilities (Cat Detective)

### Architecture in One Sentence

The mini program never talks to any model service directly: every call goes through a cloud function, and model keys live only in cloud-side environment variables. The cloud functions own five things — **auth, orchestration, budget, observability, degradation**.

```
Mini program pages
   ↓ aiGate (toggle check; only a loading state until it passes)
cloudfunctions/
   ├── aiGateway   Sync chat: budget → context assembly → model call → bookkeeping
   ├── aiAgent     ReAct loop + 5 read-only tools (find / detail / records / stats / knowledge)
   ├── aiVision    Vision drafting: triage → re-verify low-confidence fields → duplicate check
   └── Async queue aiTaskCreate → aiTaskWorker (timer) → aiTaskStatus polling
                        ↓
              DeepSeek (text/vision/tools) · Zhipu GLM-Image (image generation)
```

### Sync vs Async

| Path | Scenario | Implementation |
|---|---|---|
| Sync | Single-turn chat, single-image recognition | `aiGateway` / `aiVision` return directly, target < 8s |
| Async | Poster generation (measured 48–55s) | `aiTaskCreate` writes a task → `aiTaskWorker` claims one per minute → client polls `aiTaskStatus` (2.5s) |

Two key async designs:

- **Atomic claim**: `where({status:'pending'}).update({status:'running'})`, decided by `stats.updated` — a re-entrant timer neither generates twice nor charges twice
- **One task per run**: prefer several short rounds over one timeout that burns a task into `failed`

### Three "Nevers"

| Boundary | Rule |
|---|---|
| **Never fabricate** | Names, IDs and counts must come from tool results. If it can't find it, it says so — no "maybe" or "probably" |
| **Never overreach** | All tools are read-only. The AI can never modify official data; writes must go through user submission + human review |
| **Never misdirect** | Profiles carry no location data, so it won't answer "which building is it near" — it says the field doesn't exist |

Also: health judgements are explicitly labeled as AI inference; any cat flagged `missing` must be described as "currently marked missing" and never recommended for adoption.

### Context and Caching

Prompts are ordered by change frequency, most stable first, to hit DeepSeek's disk prefix cache (hit price is roughly 1/50 of miss price):

```
Seg 1 System prompt (persona + rules)      ← global, never changes
Seg 2 Tool definitions (JSON)              ← global, order and wording frozen
Seg 3 Fixed knowledge entries              ← changes only on version bump
Seg 4 Cat profile card (bucketed by catId)
Seg 5 Chat history + current turn          ← the only part that changes
```

Discipline: no timestamps or random IDs in the prefix; dynamic content always goes last. `scripts/selftest.js` freezes the prefix hash, so an accidental edit fails loudly.

### Cost Control

Three gates:

1. **Per-user daily quota** (60k tokens by default)
2. **School-wide daily spend circuit breaker** (¥30 by default; everything stops if exceeded)
3. **Per-turn token budget**: when exhausted, converge and return the best current answer — never loop indefinitely

Measured: **¥0.0013–0.008** per chat, **¥0.0097** per recognition, **¥0.1** per poster; KV cache hit rate **82.5%**.

### Only One Switch Exposed to Users

The chat page has a single "show reasoning" toggle. Request counts, tokens, cache hit rate, spend and 7-day trends live in the **admin console's AI panel** — that's ops data, not something chat users should worry about.

### AI Self-check

```bash
bash scripts/verify.sh          # Full self-check: syntax + offline assertions + dry-run + config
```

Covers:

- **Offline assertions** (`selftest.js`): billing math, prompt prefix snapshot, vision normalization, context compression, poster prompt
- **Dry-run integration** (`e2e-*.js`): fake `wx-server-sdk` + scripted model responses call `main()` for real — testing auth, budget, sessions, bookkeeping and response shape, with no network and no spend
- **Tool tests**: search scope (are missing cats included), relationship graph (label rules / parent-child direction / dirty-data filtering)
- **Pre-deploy checks**: function dependencies, secret leakage, page-to-handler binding consistency

## 📝 Submission Review Flow

All user submissions require admin review:

```
User submits → pending
                  ↓
     admin approve → approved (publicly visible)
     admin reject  → rejected (with a reason)
```

Applies to: new cat profiles, discovery records, sticky notes, and cat info edit proposals.

Review results are sent to users via WeChat subscription messages.

> AI-generated profile drafts and posters **do not enter the database directly**: drafts still need user confirmation and go through the same review flow, while posters are regenerable display assets stored in `ai_tasks`.

## 🔮 Roadmap

- Voice chat (ASR / TTS — evaluated, parked for cost and noisy-environment reasons)
- Vector retrieval for the knowledge base (currently keyword + regex fallback; revisit once entries grow)
- Finding cats by area / campus zone (location fields exist, kept closed for privacy and accuracy)
