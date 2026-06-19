# Smart Bookmarks — AI Organizer

A browser extension that uses an AI API of your choice to automatically categorize and
tag your saved bookmarks, with a popup for searching, filtering, and bulk cleanup.

It does **not** touch your folder structure — categories and tags are stored as metadata
inside the extension, layered on top of your existing bookmarks.

## What it does

- **Auto-categorizes new bookmarks** the moment you save them (optional, on by default).
- **"Categorize all"** runs through your whole library (or whatever you've filtered/searched
  to) in small batches, skipping anything already categorized.
- **Search and filter** by title, URL, or category, with quick-filter tabs for each category
  plus an "Uncategorized" tab.
- **Manual override**: click any category badge to reassign it or create a new category;
  manual edits are remembered and skipped by future bulk runs unless you force a re-categorize.
- **Bulk select** to re-categorize or delete many bookmarks at once.
- **Bring your own AI provider**: OpenAI, Anthropic, or any custom OpenAI-compatible
  chat-completions endpoint. Your API key is stored only in the browser's local extension
  storage and is sent directly from your browser to the provider you pick — never anywhere else.

## Install (Chrome / Edge)

1. Unzip this folder somewhere permanent (don't delete it after installing — unpacked
   extensions are loaded from disk).
2. Go to `chrome://extensions` (or `edge://extensions`).
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the `bookmark-ai-organizer` folder.
5. Click the extension's icon in the toolbar, then the gear icon to open **Settings**.
6. Pick a provider, paste in an API key, optionally click **Test connection**, then **Save**.

## Install (Firefox)

Firefox needs a slightly different manifest shape for its background script.

1. Inside the unzipped folder, **rename `manifest.json` to `manifest.chrome.json`**, then
   **rename `manifest.firefox.json` to `manifest.json`**.
2. Go to `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select the `manifest.json` file inside the folder.
4. Note: temporary add-ons are removed when Firefox restarts. For a permanent install you'd
   need to sign the extension through Mozilla's add-on developer hub.
5. Click the toolbar icon, open **Settings**, and configure your provider and API key as above.

Favicons next to each bookmark use a Chrome-only API and gracefully degrade to a plain
swatch in Firefox — everything else works the same in both browsers.

## Getting an API key

- **OpenAI**: create a key at platform.openai.com under API keys. Any current
  chat-completions-capable model works; `gpt-4o-mini` is a reasonable default if you leave
  the model field blank.
- **Anthropic**: create a key in the Anthropic Console. Leaving the model field blank
  defaults to a fast, low-cost Claude model.
- **Custom**: point it at any endpoint that accepts an OpenAI-style
  `{ model, messages }` POST body and returns an OpenAI-style `choices[0].message.content`
  response. You'll be asked to grant the extension permission to reach that specific domain.

## How categorization works

For each batch of bookmarks, the extension sends the title, URL, and folder path to your
chosen AI with a prompt asking for a short category (reusing existing categories where they
genuinely fit) plus up to three tags, and stores the result locally. Nothing about the page
content itself is fetched or sent — only what's already in your bookmark entry.

## Permissions, explained

- `bookmarks` — to read, organize, and delete bookmarks.
- `storage` / `unlimitedStorage` — to save your settings and per-bookmark category/tag data
  locally, even for very large bookmark collections.
- `favicon` (Chrome only) — to show each site's icon without making network requests.
- Host permissions for `api.openai.com` and `api.anthropic.com` — so the extension can call
  those APIs directly from the background script. A custom endpoint prompts for its own
  one-time permission grant.

## Limitations / things to know

- "Categorize all" only processes whatever's currently uncategorized in the filtered view
  you're looking at (clear filters first to run it over everything).
- It's a client-side tool: your API usage and any costs are billed directly by your chosen
  provider, on your own account.
- There's no cloud sync — settings and category data live in this browser profile only.
