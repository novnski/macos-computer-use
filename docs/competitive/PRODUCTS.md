# Product profiles (2026-10-16)

Companion to the [competitive report](README.md). Each profile lists what the product
does, how it does it, and what is worth copying or avoiding. "Primary" marks vendor
documentation, a repository README or a tool schema read directly; everything else is
a third-party write-up and is marked as such. Star counts and versions change quickly.

## First-party desktop agents

### Claude computer use (Anthropic): Claude Desktop, Cowork, Claude Code CLI

Primary: [Claude Code computer use docs](https://code.claude.com/docs/en/computer-use),
[Desktop docs](https://code.claude.com/docs/en/desktop),
[Cowork safety article](https://support.claude.com/en/articles/14128542-let-claude-use-your-computer-in-cowork),
and the `mcp__computer-use__*` tool schemas loaded in a Claude Code desktop session on
2026-10-16 (the tool descriptions quoted below come from those schemas).

- **Availability.** Research preview/beta on Pro and Max; macOS and Windows in the Desktop
  app, macOS only in the CLI. Background mode on macOS 15+ shipped 2–3 September 2026
  ([9to5Mac](https://9to5mac.com/2026/09/02/anthropic-upgrades-claude-codes-computer-use-to-run-in-the-background-on-mac/)).
  Not available with `claude -p`, Bedrock, Vertex or Foundry.
- **Two scopes.** Background `app_*` tools act on one window without raising it;
  display-scope tools (`computer_batch` with screenshot/left_click/…) take over the screen and
  need a separate per-session "full control" approval. `release_full_control` drops back.
  The two cannot mix within a turn; `app_release` frees per-app locks first.
- **Tool surface (background).** `app_screenshot` (image plus a compact summary of
  interactive elements with `[N]` indices; works for visible, minimized, hidden and
  off-Space windows; `scale` 0.1–1), `app_zoom` (region at full pixel density, reading aid
  only), `app_ax_find` (search last capture by role/title), `app_click` (coordinate,
  `element_index` or `target: "focused"`; left/right; count), `app_type` (`mode:
  insert|replace`, `disable_substitutions` to suspend autocorrect/Text Replacement,
  `overwrite_existing` guard that returns up to 500 chars of the replaced content),
  `app_key`, `app_scroll` (dy in ~5 % scroll-range units through the scroll bar),
  `app_drag` (straight or `path` of 2–20 points), `app_focus` (move keyboard focus without
  clicking), `app_menu` (list or press menu-bar paths), `app_list_windows`,
  `app_bring_to_current_space`, `app_batch` (sequence against one window; stops on error
  or "unsupported"; "ineffective" does not stop it; typed text "Not confirmed" does).
  Every mutating call carries an `action_summary` ("Sends the drafted reply to …").
- **Result vocabulary.** `unsupported(canvas)` (retry by element), `ineffective` (write
  accepted, no visible response yet), `Not confirmed` (typed text not verified),
  `would_replace_content`. Menu-presenting controls and context menus are refused in the
  background; for a web page's dropdown the refusal explains how to choose without opening it.
- **Consent.** `request_access` shows one dialog per set of apps, with optional
  `clipboardRead`, `clipboardWrite` and `systemKeyCombos` flags. Approval lasts the
  session (30 minutes for Dispatch-spawned sessions). Fixed tiers: browsers and trading
  platforms view-only, terminals and IDEs click-only, everything else full. Sentinel
  warnings for terminals/IDEs ("equivalent to shell access"), Finder ("can read or write
  any file") and System Settings. A configurable denied-apps list. Investment/crypto apps
  are blocked by default.
- **Presence and stop.** macOS notification "Claude is using your computer · press Esc to
  stop"; global Esc aborts and is consumed so injected content cannot use it; a second
  notification when done. In full control, other apps are hidden and unhidden after the
  turn; the terminal is excluded from screenshots.
- **One session at a time.** A lock taken at the first action, released when the session
  exits.
- **Teach mode.** `request_teach_access`, `teach_step`, `teach_batch`: a full-screen tooltip
  overlay that explains a step, waits for the user's Next, then performs the actions.
- **Prompt-injection hygiene.** App lists and menu titles are labelled as data, not
  instructions. Anthropic classifiers scan screenshots for injection.
- **Routing.** Claude prefers connectors/MCP, then Bash, then Claude in Chrome, then the
  iOS Simulator pane, and uses screen control last.
- **API (for comparison).** `computer_toolset_20260801`: 17 member tools including `zoom`,
  `hold_key`, `left_mouse_down/up`; batches of tool_use blocks that must stop at the first
  failure; image limit 2576 px long edge / ~4,784 visual tokens for 2026 models, oversized
  images rejected rather than downscaled; guidance to end every batch with a screenshot
  and to put instructions before images
  ([API docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool)).

Worth copying: scale/zoom, element search, batch semantics and result vocabulary,
`action_summary`, autocorrect suppression, overwrite guard, consent tiers and sentinels,
global consumed Esc, teach mode, data-not-instructions labelling.
Weaknesses: one session at a time; context menus/hover need full screen takeover; no
lock-screen operation; closed source; plan-gated.

### Codex / ChatGPT Work computer use (OpenAI, built from Sky)

Primary: [Computer Use docs](https://learn.chatgpt.com/docs/computer-use.md) (the former
developers.openai.com page redirects there),
[openai/codex#33471](https://github.com/openai/codex/issues/33471).
Secondary: [MacStories](https://www.macstories.net/notes/openais-new-codex-app-has-the-best-computer-use-feature-ive-ever-tested/),
[Daniel Vaughan (April)](https://codex.danielvaughan.com/2026/04/17/codex-app-computer-use-macos-background-gui-automation/),
[Daniel Vaughan (May, Windows)](https://codex.danielvaughan.com/2026/05/30/codex-computer-use-windows-desktop-automation-qa-testing-workflows/).

This is the reference this project reconstructs (see [PARITY.md](../PARITY.md)); this
profile records only what the public product now does.

- **Availability.** Codex app 26.415 (16 April 2026) on macOS; Windows from 26.527 (29 May
  2026) in the foreground only; now also in ChatGPT Work. Not in the EEA, UK or Switzerland
  at launch.
- **Approach.** AX tree first; screenshots, coordinates and occasional AppleScript as
  fallbacks (MacStories). Parallel agents with their own cursors in different apps; two
  agents should not share one app (Vaughan).
- **Cursor as a design system.** The cursor wiggles while the model thinks, follows
  playful paths and takes its color from the desktop wallpaper. MacStories calls the
  permission onboarding the best of any third-party Mac app.
- **Consent.** Per-app prompt with Always allow / Allow once / Deny; "Always-allowed apps"
  listed in settings; may also ask before sensitive or disruptive actions. Administrators
  can restrict apps, forbid saved approvals or disable the feature (`requirements.toml`).
- **Hard limits.** Cannot automate terminal apps or itself, authenticate as an
  administrator, or approve security and privacy prompts.
- **Locked use (macOS).** An Apple authorization plug-in joins the unlock flow so a task
  started from another device can continue after the Mac locks; unlock only for active
  trusted turns within a short window; every display is covered while unlocked; local
  input relocks and pauses automatic unlock. openai/codex#33471 (open, unanswered since 16 July
  2026): the overlay "ChatGPT is Using Your Mac — Press any key or click to unlock" ignores
  Screen Sharing, ToDesk and AnyDesk input, leaving headless Macs reachable only via SSH or
  a hard reboot.
- **Routing.** `@Computer`, `@AppName`, or inference; prefers a dedicated plugin (for
  example `@Slack`) over GUI control. Scheduled thread automations can run computer use.
- **Speed.** Slower than a practiced human; fast mode and Spark models are "dramatically
  faster" than Sky (MacStories).

Worth copying: cursor design and parallel cursors, the always/once/deny model with admin
policy, plugin-first routing, locked use (with a better escape hatch than openai/codex#33471).
Weaknesses: no same-app parallelism, Windows takes over the desktop, no separate browser
profile for computer use, regional gating.

### Perplexity Personal Computer (Mac)

Secondary: [MacRumors, April](https://www.macrumors.com/2026/04/16/perplexity-personal-computer-for-mac/),
[MacRumors, May](https://www.macrumors.com/2026/05/07/perplexity-mac-app-personal-computer/),
[Perplexity blog](https://www.perplexity.ai/hub/blog/personal-computer-is-available-to-all-mac-users).

- Launched 16 April 2026 for Max ($200/month), extended to all paid Mac users 7 May 2026 in a
  native app. Pressing both ⌘ keys summons it; text or voice; iPhone control.
- Works on files, Messages, Mail, Calendar, Notes and the web; "always-on" positioning on a
  dedicated Mac mini; monitoring triggers; approvals for sensitive actions, an audit trail
  and a kill switch (one report). A "personal orchestrator" routing across ~20 models.
- MacStories found it leans on screen recording plus AppleScript and stopped short of
  pressing Play in Music where Codex succeeded.

Worth copying: a summon hotkey and voice entry, an audit trail, triggers. Weakness:
AppleScript-bound depth.

### Microsoft: Copilot Actions / Agent Workspace, Copilot Studio, Fara-7B

Primary: [Windows Insider post](https://blogs.windows.com/windows-insider/2025/11/17/copilot-on-windows-copilot-actions-begins-rolling-out-to-windows-insiders/),
[Experimental agentic features](https://support.microsoft.com/en-us/windows/ai/ai-features/experimental-agentic-features),
[Fara-7B](https://www.microsoft.com/en-us/research/publication/fara-7b-an-efficient-agentic-model-for-computer-use).

- Agent Workspace runs the agent under a separate agent account in a separate desktop
  session ("contained, policy-controlled and auditable"), off by default.
- Copilot Studio computer-using agents are GA for enterprise UI automation.
- Fara-7B: an open-weight 7B screenshot-to-action model meant to run locally for latency and
  privacy; pauses at checkout, payment and authentication.

Worth copying: the isolation model (our Agent Desk is the macOS analogue) and an optional
local "System 1" model for cheap steps.

### Google: Gemini Computer Use API, Project Mariner

Primary: [Gemini API changelog](https://ai.google.dev/gemini-api/docs/changelog),
[Gemini 2.5 Computer Use announcement](https://blog.google/innovation-and-ai/models-and-research/google-deepmind/gemini-computer-use-model/).

- 24 June 2026: public preview in Gemini 3.5 Flash with "simplified actions with intents",
  built-in browser, mobile and desktop environments, configurable safety policies and
  prompt-injection detection. No first-party macOS desktop agent found.

Worth copying: intent-level actions and configurable safety policies.

## Open-source and independent macOS tools

### Cua Driver and the Cua platform (trycua)

Primary: [cua-driver README](https://github.com/trycua/cua/tree/main/libs/cua-driver),
[trycua/cua](https://github.com/trycua/cua), [cua.ai/cua-driver](https://cua.ai/cua-driver),
[Show HN thread](https://news.ycombinator.com/item?id=47936312),
[Hermes Agent computer-use docs](https://hermes-agent.nousresearch.com/docs/user-guide/features/computer-use)
(Hermes embeds cua-driver).

- ~30k stars on the monorepo (MIT; Spaces and Driver Bench FSL-1.1-MIT). Rust
  `cua-driver-rs` is now canonical; macOS, Linux, Windows preview; CLI, MCP and typed SDKs
  (Python, TypeScript, Swift, Kotlin) through UniFFI; signed, notarized `CuaDriver.app`
  holding the TCC identity; `cua-driver doctor` / `health_report` (bundle identity, TCC
  grants, AX and capture capability; exit codes 0/1/2; `--json`).
- Background input through SkyLight `SLEventPostToPid` (Chromium accepts it as trusted),
  yabai-style focus-without-raise and an off-screen primer click; the author argues the
  addressing mode must be per app: AX for native apps, AX plus screenshots for Chromium,
  pixels for Blender/CAD. Electron apps drop useful AX trees when occluded.
- Tools include `screenshot`, `click`, `type_text`, `get_window_state`, `list_apps`,
  `list_windows`; Hermes exposes `capture` modes `som` and `ax`, `capture_after=True`,
  opaque `element_token`s that flag stale references; background events cost ~5–20 ms.
- Permission modes fixed at launch: `standard`, `bounded` (a reviewed capability manifest;
  everything else fails closed) and `unrestricted` (`--dangerously-bypass-approvals`).
  Hermes adds per-action grants keyed by action and background/foreground mode, refusal
  instead of auto-approval when nobody can answer, blocked key combos (empty trash, force
  delete, lock screen, log out) and blocked typing patterns (`curl | bash`).
- `cua-perception`: parses a retained window capture into text and icon regions; region
  clicks must carry the observation's one-use `capture_id`. Its OmniParser icon detector is
  AGPL-3.0.
- Computer History (preview): encrypted, local, metadata-only action history with
  read-only tools; no screenshots, typed text, titles or URLs.
- Platform: Lume VMs (Virtualization.framework), Cua Spaces (shared desktops with
  per-participant cursors, "teleport" a signed-in app into a VM), Cua Bench (tasks,
  evaluation, trajectory export), CUA-S1 small "System 1" models for bounded decisions.
- Criticism on HN: telemetry on by default (opt-out); the author defended it as
  anonymous and command-level only. Hermes disables it.

Worth copying: doctor with exit codes, capability manifests, one-use capture ids, stale
element tokens, metadata-only history, per-app addressing strategy, skills install.
Avoid: default-on telemetry; AGPL components in the default path.

### Peekaboo (openclaw/Peekaboo, by Peter Steinberger)

Primary: [README](https://github.com/openclaw/Peekaboo),
[releases](https://github.com/openclaw/Peekaboo/releases),
[OpenClaw bridge docs](https://docs.openclaw.ai/platforms/mac/peekaboo).

- 5.3k stars, MIT, 3,841 commits, v4.9.4 (15 October 2026). macOS 15+. CLI, menu-bar app
  and MCP server; signed and notarized DMG, Homebrew tap, npm package; shell completions.
- Commands: `see` (capture with structured UI map and element annotation), `click`, `type`,
  `press`, `scroll`, `drag`, `set-value`, `action`, `app`, `window`, `menu`, `menubar`,
  `dock`, `dialog`, `space`, `capture`, `agent` (natural-language runs with hosted or local
  providers), `browser`, `clipboard`.
- Background input when the target process resolves; raw chords only with an exact window
  selector; foreground needs explicit consent (`--allow-foreground`). A Bridge host lets the
  CLI reuse the app's permissions; OpenClaw's node exposes `computer.act` through embedded
  Peekaboo services.
- Recent releases: background drag, text selection and coordinate scrolling, background
  rich paste and Safari scrolling (4.8.0); menu-bar extra clicks, file dialogs tied to their
  parent and visualizer overlays from a hidden companion (4.9.0); refusal of unattended
  clipboard reads that would trigger privacy prompts (4.7.0); macOS 27 renamed
  Accessibility and Event Synthesizing rows (4.9.4).

Worth copying: CLI parity with MCP, annotated `see`, dialog/space verbs, release
engineering (notarized CI behind an approval gate), the background rich-paste claim (verify).

### Open Computer Use (iFurySt/open-codex-computer-use) and forks

Primary: [README](https://github.com/iFurySt/open-codex-computer-use),
[QwenLM fork](https://github.com/QwenLM/open-computer-use/).

- 2.5k stars, MIT, macOS 14+; an open take on Codex computer use with the same shape as
  ours: `cua` bindings with `nodeRepl.write`, `ocu js` and `ocu repl`, nine native tools
  (`list_apps`, `get_app_state`, `click`, `drag`, `scroll`, `type_text`, `press_key`,
  `set_value`, `perform_secondary_action`) plus macOS `query` (find controls by text or
  role without a screenshot).
- Installers for Codex, Claude Code, Gemini CLI, opencode and DeepSeek Harness; `npx skills
  add`; `doctor --json`; `config set image.format jpg`; `call --calls-file` sequences.
- Tests include `make agent-smoke` against real agents (claude, codex, hermes).
- Companion "Cursor Motion" project reproduces the Sky cursor from public information.
  QwenLM's fork adds Windows (UI Automation) and Linux (AT-SPI); one fork blocks control
  while locked unless an env var opts in.

Worth copying: one-command installers, `query`, image format config, real-agent smoke tests.

### Macuse (closed source)

Secondary: [Product Hunt](https://www.producthunt.com/products/macuse),
[ModelPiper roundup](https://modelpiper.com/blog/best-macos-mcp-servers-2026).

- Native Mac app with a local MCP server; 72 tools across Calendar, Mail, Notes, Reminders,
  Messages, Contacts, Shortcuts, Stickies and Maps, returning structured objects; background
  computer use for other apps that asks before driving a new app; one-click setup for 20+
  clients; a "Low Context Mode" for small context windows (per ModelPiper). Paid tiers.

Worth copying: structured Apple-app integrations next to GUI control, client setup, a low-context mode.

### Other MCP servers

- **macOS-MCP (CursorTouch)**, ~200 stars: AX snapshot tools plus HTTP/SSE transport with
  bearer-token auth for driving a remote Mac.
- **mcp-remote-macos-use (baryhuang)**: drives a remote Mac over VNC from Docker.
- **macos-automator-mcp (steipete)**: AppleScript/JXA with 200+ recipes; the fallback when
  nothing else reaches an app.
- **computer-use-mcp (domdomegg)**: one pixel-based `computer` tool mirroring Anthropic's
  API on nut.js; simplest setup, warns it is risky.
- **Windows-MCP (CursorTouch)**, ~5–7k stars: UI Automation snapshots with a `use_dom` mode
  for browser content, multi-monitor inventory, tool filtering, stdio/SSE/HTTP with auth
  key, IP allowlist, TLS and OAuth ([releases](https://github.com/CursorTouch/Windows-MCP/releases)).
- **Terminator (mediar-ai)**: "Playwright for desktop", accessibility-first, Windows-first.

Sources: [Pinggy roundup](https://pinggy.io/amp/blog/best_computer_use_mcp_servers/),
[ModelPiper roundup](https://modelpiper.com/blog/best-macos-mcp-servers-2026).

## Vision-first agents and research frameworks

- **UI-TARS Desktop / Agent TARS (ByteDance)**, 39k stars, Apache-2.0: screenshot and visual
  grounding with UI-TARS and Seed VL models; local, remote-computer and browser operators;
  event-stream viewer; single monitor only; last tagged release November 2025
  ([repo](https://github.com/bytedance/UI-TARS-desktop)).
- **Agent S3 and Simular** ([repo](https://github.com/simular-ai/Agent-S),
  [research](https://www.simular.ai/research)): 72.6 % on OSWorld with best-of-N
  trajectory selection; Simular Pro is a native Mac app with human-in-the-loop correction;
  the company argues for "neuro-symbolic" agents where the LLM writes code that then replays
  deterministically and auditably
  ([TechCrunch](https://techcrunch.com/2025/12/02/simular-releases-mac-os-ai-agent-raises-21-5m-from-felicis-with-windows-coming-soon)).
  Hosted successor Sai runs on cloud computers or the user's Mac.
- **OmniParser V2 (Microsoft)**: YOLOv8 icon detection plus Florence-2 captions, ~0.6–0.8 s
  per frame on a datacenter GPU, 39.6 % on ScreenSpot-Pro
  ([Microsoft Research](https://www.microsoft.com/en-us/research/articles/omniparser-v2-turning-any-llm-into-a-computer-use-agent/)).
- **OpenClaw**: personal assistant with a macOS node that can use embedded Peekaboo services,
  Codex computer use or cua-driver; no per-action confirmation by default
  ([Simular comparison](https://www.simular.ai/alternatives/ai-agents-that-control-your-mouse-and-keyboard)).

## Browser agents and browser MCP servers

- **Claude in Chrome**: natural-language `find`, `read_page` with interactive filter and
  `ref_id` focus, GIF recording with click indicators, drag paths, action labels and a
  progress bar, recorded workflows saved as shortcuts, scheduled tasks, planning mode,
  multi-tab workflows; Chrome only
  ([getting started](https://support.claude.com/en/articles/12012173-getting-started-with-claude-in-chrome),
  tool schemas loaded on 2026-10-16).
- **ChatGPT Atlas agent mode**: logged-out mode that ignores existing cookies, pauses on
  sensitive sites until the user watches, no code execution, downloads or extensions
  ([help](https://help.openai.com/en/articles/12628199-chatgpt-atlas-agent-mode)).
- **Playwright MCP** (~34–38k stars): accessibility snapshots with refs; snapshots later
  moved to disk behind resource links to cut tokens
  ([Checkly](https://www.checklyhq.com/blog/mcp-vs-cli-token-efficiency/)).
- **Chrome DevTools MCP** (~50k stars): performance traces, network and console; a full
  snapshot measured ~10k tokens versus ~1.9k for a viewport screenshot on one article
  ([write-up](https://www.heyuan110.com/posts/ai/2026-07-21-claude-code-screenshot-mcp-frontend-debugging/)).
- **agent-browser (Vercel Labs)**: Rust CLI plus daemon; compact snapshots with `@e1` refs,
  claimed ~90 % fewer tokens than Playwright MCP
  ([write-up](https://www.heyuan110.com/posts/ai/2026-01-13-vercel-agent-browser/)).
- **Stagehand (Browserbase)**: `act`/`extract`/`observe`; cached actions replay without LLM
  calls and self-heal or fall back to inference when a selector breaks
  ([docs](https://docs.stagehand.dev/v3/basics/act)).
- **Browser Use CLI 3.0**: agents run Python inside the browser and sync the real profile
  ([changelog](https://browser-use.com/changelog/22-3-2026)).

## Platform signals

- **Apple, WWDC26** ([macOS guide](https://developer.apple.com/wwdc26/guides/macos/)): App
  Intents entity schemas (Spotlight semantic index) and intent schemas (natural language
  without phrases), a View Annotations API that maps on-screen views to entities, and
  `AppIntentsTesting`. Foundation Models gains multimodal prompts, on-device Vision tools
  (OCR, barcodes) and works with third-party models. No system MCP layer was confirmed;
  Xcode exposes an MCP server (`xcrun mcpbridge`).
- **macOS 27** renamed privacy rows (Peekaboo 4.9.4 changed its guidance for the renamed
  Accessibility and Event Synthesizing rows).

## Benchmarks

- **OSWorld-Verified**: saturated; aggregators list ~86–90 % at the top in 2026
  ([Presenc](https://presenc.ai/research/osworld-computer-use-leaderboard-2026)).
- **OSWorld 2.0** ([arXiv 2606.29537](https://arxiv.org/abs/2606.29537)): 108 long workflows,
  median 1.6 human-hours, ~318 tool calls per task; best binary completion 20.6 % (Claude
  Opus 4.8, max thinking, batched tool calls). Failures come from losing constraints,
  missing mid-task information, guessing instead of asking, skipping verification and
  hidden state, not from basic GUI control.
- **macOSWorld** ([arXiv 2506.04135](https://arxiv.org/html/2506.04135v3)): 202 tasks, 30
  apps, five languages; proprietary agents >30 %; ~70 % distracted by deceptive pop-ups in
  the safety subset.
- **MacArena (MacPaw)** ([project](https://research.macpaw.com/projects/macarena)): 421
  tasks on 50 apps in resettable Apple Silicon VMs (UTM), screenshot plus optional AX tree,
  execution-based scoring; OpenAI CUA 31.8 % overall and 36.7 % on new macOS-native tasks;
  rankings flip between ported and native tasks.
- **ScreenSpot-Pro**: high-resolution grounding; aggregators list ~85–88 % for frontier
  models ([BenchLM](https://benchlm.ai/benchmarks/screenSpotPro)).
