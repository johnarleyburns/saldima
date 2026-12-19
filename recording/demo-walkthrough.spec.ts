// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Recorded demo walkthrough for OpenAI/Claude marketplace review:
 *  - opens the public Saldima demo book (no credentials on camera; read-only
 *    pages, no mutations),
 *  - then drives the Saldima custom plugin in the user's signed-in ChatGPT
 *    using the review prompts from `marketplace/openai/saldima/plugin.json`,
 *  - saves a Playwright video (WebM, plus MP4 when ffmpeg is available).
 *
 * Chrome 152 refuses remote debugging on its *default* profile, and
 * Playwright-launched Chrome can be rejected by provider login pages, so
 * this starts the user's normal Google Chrome binary with a dedicated
 * profile at `~/.config/saldima-recording-chrome` and a local CDP port. The
 * first run opens that normal Chrome window and waits for the user to sign
 * in to ChatGPT there (up to 5 minutes); Playwright then copies the
 * signed-in session state into a temporary recorded context. Later runs
 * reuse the dedicated profile. Override the profile/path/URLs with env vars
 * documented in `marketplace/openai/README.md`.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  type BrowserContext,
  chromium,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";

const PROFILE_DIR =
  process.env.RECORDING_CHROME_PROFILE ??
  path.join(os.homedir(), ".config", "saldima-recording-chrome");
const VIDEO_PATH =
  process.env.DEMO_VIDEO_PATH ??
  path.join(os.homedir(), "Videos", "saldima-demo-walkthrough.webm");
const CHATGPT_URL = process.env.CHATGPT_URL ?? "https://chatgpt.com/";
const DEMO_BOOK_URL =
  process.env.SALDIMA_DEMO_URL ?? "https://demo.saldima.com/app/demo";
const PLUGIN_NAME = process.env.SALDIMA_PLUGIN_NAME ?? "Saldima";
const WEB_ONLY = process.env.RECORD_DEMO_WEB_ONLY === "1";
const SKIP_WEB_INTRO = process.env.RECORD_DEMO_SKIP_WEB_INTRO === "1";
const VIDEO_SIZE = { width: 1280, height: 720 } as const;

const DEMO_PROMPTS = [
  "List my Saldima accounts and show my trial balance.",
  "Show my income statement for this year.",
  "Find transactions matching Harbor Coffee.",
  "Preview creating a Petty Cash asset account of type CASH using dry_run so it does not change my books.",
] as const;

async function hold(page: Page, milliseconds: number): Promise<void> {
  await page.waitForTimeout(milliseconds);
}

async function installVisualCursor(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      if (document.getElementById("__saldima_demo_cursor")) return;
      const cursor = document.createElement("div");
      cursor.id = "__saldima_demo_cursor";
      Object.assign(cursor.style, {
        position: "fixed",
        left: "0",
        top: "0",
        width: "18px",
        height: "18px",
        borderRadius: "50%",
        background: "rgba(79, 70, 229, 0.82)",
        border: "2px solid #fff",
        boxShadow: "0 2px 8px rgba(0, 0, 0, 0.35)",
        pointerEvents: "none",
        transform: "translate(-50%, -50%)",
        transition: "width 120ms ease, height 120ms ease, background 120ms ease",
        zIndex: "2147483647",
      });
      document.documentElement.appendChild(cursor);
      const move = (event: MouseEvent) => {
        cursor.style.left = `${event.clientX}px`;
        cursor.style.top = `${event.clientY}px`;
      };
      window.addEventListener("mousemove", move, true);
      window.addEventListener(
        "mousedown",
        () => {
          cursor.style.width = "28px";
          cursor.style.height = "28px";
          cursor.style.background = "rgba(79, 70, 229, 0.35)";
        },
        true,
      );
      window.addEventListener(
        "mouseup",
        () => {
          cursor.style.width = "18px";
          cursor.style.height = "18px";
          cursor.style.background = "rgba(79, 70, 229, 0.82)";
        },
        true,
      );
    })
    .catch(() => {});
}

async function visualClick(page: Page, target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded().catch(() => {});
  const box = await target.boundingBox().catch(() => null);
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
      steps: 14,
    });
    await hold(page, 250);
  }
  await target.click();
  await hold(page, 300);
}

async function composerLocator(page: Page): Promise<Locator> {
  const byId = page.locator("#prompt-textarea").first();
  if (await byId.isVisible().catch(() => false)) return byId;
  const editable = page.locator('[contenteditable="true"]').first();
  await editable.waitFor({ state: "visible", timeout: 30_000 });
  return editable;
}

async function composerReady(page: Page): Promise<boolean> {
  if (page.isClosed()) return false;
  try {
    if (!page.url().startsWith("https://chatgpt.com")) return false;
    const byId = page.locator("#prompt-textarea").first();
    if (await byId.isVisible().catch(() => false)) return true;
    const editable = page.locator('[contenteditable="true"]').first();
    return await editable.isVisible().catch(() => false);
  } catch {
    return false;
  }
}

async function findLoggedInPage(context: BrowserContext): Promise<Page | null> {
  for (const page of context.pages()) {
    if (await composerReady(page)) return page;
  }
  return null;
}

async function clearComposer(page: Page): Promise<void> {
  const composer = await composerLocator(page);
  await visualClick(page, composer);
  await page.keyboard.press("Control+A").catch(() => {});
  await page.keyboard.press("Backspace").catch(() => {});
  await hold(page, 200);
}

function chromeBinary(): string {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const candidate of ["/usr/bin/google-chrome", "/opt/google/chrome/chrome"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "google-chrome";
}

async function freeCdpPort(): Promise<number> {
  if (process.env.RECORDING_CDP_PORT) {
    return Number(process.env.RECORDING_CDP_PORT);
  }
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 9223;
      server.close(() => resolve(port));
    });
  });
}

async function waitForCdp(port: number, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch {
      // Chrome still starting.
    }
    await sleep(300);
  }
  throw new Error(`Chrome did not expose its debugging endpoint on 127.0.0.1:${port}.`);
}

interface NormalChrome {
  readonly child: ChildProcess;
  readonly browser: Browser;
  readonly existingContext: BrowserContext;
}

/**
 * Start the user's real Google Chrome normally (no Playwright automation
 * flags, which provider login pages reject) with a dedicated profile and a
 * local CDP port. The user signs in to ChatGPT in that normal window; then
 * Playwright connects over CDP, copies the signed-in storage state into a
 * temporary recorded context, and records the demo there.
 */
async function startNormalChrome(): Promise<NormalChrome> {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const port = await freeCdpPort();
  const child = spawn(
    chromeBinary(),
    [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${port}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--ozone-platform=x11",
      "--disable-gpu",
      ...(WEB_ONLY ? ["about:blank"] : [CHATGPT_URL]),
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  try {
    await waitForCdp(port);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const existingContext = browser.contexts()[0] ?? (await browser.newContext());
    return { child, browser, existingContext };
  } catch (error) {
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // already exited
      }
    }
    throw error;
  }
}

async function stopNormalChrome(instance: NormalChrome): Promise<void> {
  await instance.browser.close().catch(() => {});
  if (instance.child.pid) {
    try {
      process.kill(-instance.child.pid, "SIGTERM");
    } catch {
      // already exited
    }
  }
  await sleep(300);
}

async function ensureChatGptLogin(context: BrowserContext): Promise<Page> {
  console.log(
    `Normal Chrome window ready with dedicated profile: ${PROFILE_DIR}. If ChatGPT asks you to log in, sign in there as usual.`,
  );
  const hasChatGptPage = context
    .pages()
    .some((page) => page.url().startsWith("https://chatgpt.com"));
  if (!hasChatGptPage) {
    const firstPage = context.pages()[0] ?? (await context.newPage());
    await firstPage.goto(CHATGPT_URL, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
  }
  await sleep(1500);
  let signedInPage = await findLoggedInPage(context);
  if (!signedInPage) {
    console.log(
      "Sign in to ChatGPT by clicking Log in in the opened Chrome window. The recording starts automatically once the chat composer appears (waiting up to 5 minutes)...",
    );
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline) {
      signedInPage = await findLoggedInPage(context);
      if (signedInPage) break;
      await sleep(2000);
    }
  }
  if (!signedInPage) {
    throw new Error(
      "ChatGPT sign-in was not completed in time. Re-run `pnpm record:demo` and finish signing in to the opened Chrome window.",
    );
  }
  return signedInPage;
}

async function verifySaldimaMention(page: Page): Promise<void> {
  console.log("ChatGPT is signed in; verifying the Saldima plugin mention...");
  await page.goto(CHATGPT_URL, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await composerLocator(page);
  await hold(page, 1000);
  await clearComposer(page);
  const found = await selectSaldimaMention(page, { throwIfMissing: false });
  await clearComposer(page);
  if (!found) {
    throw new Error(
      `Could not find "${PLUGIN_NAME}" in ChatGPT's @ plugin menu. Install the Saldima custom MCP plugin in ChatGPT (or set SALDIMA_PLUGIN_NAME to its exact name), then re-run.`,
    );
  }
  console.log("Saldima plugin mention found.");
}

async function findVisibleOption(
  page: Page,
  pluginName: string,
): Promise<Locator | null> {
  const pattern = new RegExp(pluginName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const candidates = [
    page.getByRole("option", { name: pattern }).first(),
    page.getByRole("menuitem", { name: pattern }).first(),
    page.locator('[role="option"]').filter({ hasText: pattern }).first(),
    page.locator('[role="menuitem"]').filter({ hasText: pattern }).first(),
    page.locator('[role="listbox"]').getByText(pattern).first(),
    page.locator('[role="menu"]').getByText(pattern).first(),
    page.getByText(pluginName, { exact: true }).last(),
  ];
  for (const candidate of candidates) {
    if (await candidate.isVisible().catch(() => false)) return candidate;
  }
  return null;
}

async function selectSaldimaMention(
  page: Page,
  options: { readonly throwIfMissing: boolean } = { throwIfMissing: true },
): Promise<boolean> {
  const composer = await composerLocator(page);
  await visualClick(page, composer);
  await page.keyboard.type("@", { delay: 80 });
  let option: Locator | null = null;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    option = await findVisibleOption(page, PLUGIN_NAME);
    if (option) break;
    if (attempt === 5) {
      await page.keyboard.type(PLUGIN_NAME, { delay: 80 });
    }
    await hold(page, 300);
  }
  if (!option) {
    await page.keyboard.press("Escape").catch(() => {});
    await clearComposer(page);
    if (options.throwIfMissing) {
      throw new Error(
        `Could not find "${PLUGIN_NAME}" in ChatGPT's @ plugin menu. Make sure the Saldima custom MCP plugin is installed and named "${PLUGIN_NAME}".`,
      );
    }
    return false;
  }
  await visualClick(page, option);
  await hold(page, 500);
  await page.keyboard.press("End").catch(() => {});
  await hold(page, 200);
  return true;
}

async function recordDemoIntro(page: Page): Promise<void> {
  console.log("Recording Saldima public demo book intro...");
  await page.goto(DEMO_BOOK_URL, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await page.waitForLoadState("networkidle").catch(() => {});
  await installVisualCursor(page);
  await hold(page, 2600);

  const demoOrigin = new URL(page.url()).origin;
  await page.goto(`${demoOrigin}/app/accounts`, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await installVisualCursor(page);
  await hold(page, 1200);
  await page.mouse.move(640, 420, { steps: 18 });
  await hold(page, 1800);
  await page.mouse.wheel(0, 260);
  await hold(page, 1400);

  await page.goto(`${demoOrigin}/app/journal`, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await installVisualCursor(page);
  await hold(page, 1200);
  await page.mouse.move(560, 480, { steps: 16 });
  await hold(page, 1800);
  await page.mouse.wheel(0, 300);
  await hold(page, 1500);
}

async function waitForResponse(
  page: Page,
  previousAssistantCount: number,
): Promise<void> {
  const assistantMessages = page.locator('[data-message-author-role="assistant"]');
  await page.waitForFunction(
    ({ count }) =>
      document.querySelectorAll('[data-message-author-role="assistant"]').length >
        count ||
      Boolean(
        document.querySelector(
          '[data-testid="stop-button"], button[aria-label*="Stop generating" i]',
        ),
      ),
    { count: previousAssistantCount },
    { timeout: 120_000 },
  );

  let lastText = "";
  let stableTicks = 0;
  for (let tick = 0; tick < 180; tick += 1) {
    const texts = await assistantMessages.allInnerTexts().catch(() => []);
    const latest = (texts.at(-1) ?? "").trim();
    const stopVisible = await page
      .locator('[data-testid="stop-button"], button[aria-label*="Stop generating" i]')
      .first()
      .isVisible()
      .catch(() => false);
    if (latest && latest === lastText && !stopVisible) {
      stableTicks += 1;
    } else {
      lastText = latest;
      stableTicks = 0;
    }
    if ((await assistantMessages.count()) > previousAssistantCount && !stopVisible) {
      const newCount = await assistantMessages.count();
      if (latest && stableTicks >= 3 && newCount > previousAssistantCount) return;
    }
    await hold(page, 1000);
  }
  throw new Error(
    "ChatGPT did not finish responding within the recording timeout. Check the conversation and selectors.",
  );
}

async function recordChatGptDemo(page: Page): Promise<void> {
  console.log("Opening ChatGPT new conversation...");
  await page.goto(CHATGPT_URL, {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  await composerLocator(page);
  await installVisualCursor(page);
  await hold(page, 1800);

  // Prefer the sidebar "New chat" control when present; otherwise root is already a new chat.
  const newChat = page
    .getByRole("link", { name: /^new chat$/i })
    .or(page.getByRole("button", { name: /^new chat$/i }))
    .first();
  if (await newChat.isVisible().catch(() => false)) {
    await visualClick(page, newChat);
    await hold(page, 1500);
  }
  await clearComposer(page);

  for (const [index, prompt] of DEMO_PROMPTS.entries()) {
    console.log(`Recording prompt ${index + 1}/${DEMO_PROMPTS.length}...`);
    await selectSaldimaMention(page, { throwIfMissing: true });
    await page.keyboard.type(prompt, { delay: 13 });
    await hold(page, 700);
    const assistantMessages = page.locator('[data-message-author-role="assistant"]');
    const beforeCount = await assistantMessages.count();
    await page.keyboard.press("Enter");
    await waitForResponse(page, beforeCount);
    const lastAssistant = assistantMessages.last();
    await lastAssistant.scrollIntoViewIfNeeded().catch(() => {});
    await hold(page, 2200);
    await page.mouse.wheel(0, 480);
    await hold(page, 1800);
    await clearComposer(page);
  }
}

async function saveVideo(
  recordedPage: Page,
  rawVideoDir: string,
): Promise<{ readonly webm: string; readonly mp4: string | null }> {
  const video = recordedPage.video();
  const rawPath = await video?.path();
  if (!rawPath) throw new Error("Playwright did not produce a video file.");
  fs.mkdirSync(path.dirname(VIDEO_PATH), { recursive: true });
  fs.copyFileSync(rawPath, VIDEO_PATH);
  let mp4Path: string | null = null;
  const targetMp4 = `${VIDEO_PATH.replace(/\.[^.]+$/, "")}.mp4`;
  try {
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-i",
        rawPath,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        targetMp4,
      ],
      { stdio: "inherit" },
    );
    mp4Path = targetMp4;
  } catch {
    console.log(
      "ffmpeg not available or conversion failed; keeping the WebM recording.",
    );
  }
  fs.rmSync(rawVideoDir, { recursive: true, force: true });
  return { webm: VIDEO_PATH, mp4: mp4Path };
}

test("record the Saldima demo walkthrough with ChatGPT", async () => {
  const rawVideoDir = fs.mkdtempSync(path.join(os.tmpdir(), "saldima-demo-video-"));
  const chrome = await startNormalChrome();
  let recordContext: BrowserContext | null = null;
  let recordedPage: Page | null = null;
  try {
    let storageState: Awaited<ReturnType<BrowserContext["storageState"]>> | undefined;
    if (!WEB_ONLY) {
      const signedIn = await ensureChatGptLogin(chrome.existingContext);
      await verifySaldimaMention(signedIn);
      storageState = await chrome.existingContext.storageState();
    } else {
      console.log("RECORD_DEMO_WEB_ONLY=1: skipping ChatGPT login/plugin checks.");
    }

    recordContext = await chrome.browser.newContext({
      viewport: { ...VIDEO_SIZE },
      locale: "en-US",
      recordVideo: { dir: rawVideoDir, size: { ...VIDEO_SIZE } },
      ...(storageState ? { storageState } : {}),
    });
    const page = await recordContext.newPage();
    recordedPage = page;
    await page.setViewportSize({ ...VIDEO_SIZE });
    if (!SKIP_WEB_INTRO) await recordDemoIntro(page);
    if (!WEB_ONLY) await recordChatGptDemo(page);
    await hold(page, 1800);
  } finally {
    const pageForVideo = recordedPage;
    if (recordContext) await recordContext.close().catch(() => {});
    if (pageForVideo) {
      const saved = await saveVideo(pageForVideo, rawVideoDir);
      console.log(`Saved video: ${saved.webm}`);
      if (saved.mp4) console.log(`Saved MP4: ${saved.mp4}`);
    }
    await stopNormalChrome(chrome);
  }
  expect(fs.existsSync(VIDEO_PATH)).toBe(true);
});
