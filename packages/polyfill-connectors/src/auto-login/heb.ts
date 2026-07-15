/**
 * H-E-B automated session management.
 *
 * Strategy:
 *   1. Probe the live orders page first.
 *   2. If dead and stored sign-in details are present, fill the verified login
 *      form only, submit it, and probe again.
 *   3. If H-E-B shows passkey, verification-code, CAPTCHA, Incapsula, or any
 *      other unexpected UI, hand the browser to the owner and probe again.
 *
 * The runtime never logs or stores the provider password here. When the owner
 * has opted into credential capture, the connector receives it through the
 * existing connection-scoped secret injection path.
 */

import type { Locator, Page } from "playwright";
import { isIncapsulaBlocked, looksLoggedOut } from "../../connectors/heb/parsers.ts";
import { manualAction } from "../browser-handoff.ts";
import type { InteractionRequest, InteractionResponse, SessionCheckpointFn } from "../connector-runtime.ts";
import type { CaptureSession } from "../fixture-capture.ts";

const ORDERS_URL = "https://www.heb.com/my-account/your-orders";
const SESSION_PROBE_WAIT_MS = 2000;
const FIELD_TIMEOUT_MS = 15_000;
const EMAIL_SELECTOR =
  'input[name="email"], input[type="email"], input[autocomplete="username"], input[name="username"]';
const PASSWORD_SELECTOR = 'input[name="password"], input[type="password"], input[autocomplete="current-password"]';
const SUBMIT_SELECTOR = 'button[type="submit"], input[type="submit"]';
const PASSKEY_RE = /\bpasskey\b/i;
const VERIFICATION_CODE_RE = /\b(verification code|security code|one[- ]time code|code sent)\b/i;
const CAPTCHA_RE = /\b(captcha|verify you are human|security check)\b/i;

export type HebAuthSurface =
  | "live"
  | "login_form"
  | "passkey"
  | "verification_code"
  | "captcha"
  | "incapsula"
  | "unknown";

interface EnsureHebSessionArgs {
  capture?: CaptureSession | null;
  checkpoint?: SessionCheckpointFn;
  page: Page;
  sendInteraction: (req: InteractionRequest) => Promise<InteractionResponse>;
}

async function fillWhenVisible(
  page: Page,
  locator: Locator,
  value: string,
  { timeout = FIELD_TIMEOUT_MS }: { timeout?: number } = {}
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const count = await locator.count().catch((): number => 0);
    for (let i = 0; i < count; i++) {
      const candidate = locator.nth(i);
      if (await candidate.isVisible().catch((): boolean => false)) {
        await candidate.fill(value);
        return true;
      }
    }
    await page.waitForTimeout(200);
  }
  return false;
}

async function hasVisibleCandidate(locator: Locator): Promise<boolean> {
  const count = await locator.count().catch((): number => 0);
  for (let i = 0; i < count; i++) {
    if (
      await locator
        .nth(i)
        .isVisible()
        .catch((): boolean => false)
    ) {
      return true;
    }
  }
  return false;
}

async function clickWhenVisible(
  page: Page,
  locator: Locator,
  { timeout = FIELD_TIMEOUT_MS }: { timeout?: number } = {}
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const count = await locator.count().catch((): number => 0);
    for (let i = 0; i < count; i++) {
      const candidate = locator.nth(i);
      if (await candidate.isVisible().catch((): boolean => false)) {
        await candidate.click();
        return true;
      }
    }
    await page.waitForTimeout(200);
  }
  return false;
}

async function loginFormVisible(page: Page): Promise<boolean> {
  const email = page.locator(EMAIL_SELECTOR);
  const password = page.locator(PASSWORD_SELECTOR);
  const submit = page.locator(SUBMIT_SELECTOR);
  const [emailVisible, passwordVisible, submitVisible] = await Promise.all([
    hasVisibleCandidate(email),
    hasVisibleCandidate(password),
    hasVisibleCandidate(submit),
  ]);
  return emailVisible && passwordVisible && submitVisible;
}

function manualLoginMessage(surface: Exclude<HebAuthSurface, "live">): string {
  switch (surface) {
    case "login_form":
      return "H-E-B did not finish signing in automatically. Complete the sign-in form in the secure browser, then continue. PDPP will re-check the session afterward.";
    case "passkey":
      return "H-E-B is asking for a passkey. Complete the prompt in the secure browser, then continue. PDPP will re-check the session afterward.";
    case "verification_code":
      return "H-E-B is asking for a verification code. Enter it in the secure browser, then continue. PDPP will re-check the session afterward.";
    case "captcha":
      return "H-E-B is showing a CAPTCHA. Complete it in the secure browser, then continue. PDPP will re-check the session afterward.";
    case "incapsula":
      return "H-E-B is showing an Imperva Incapsula challenge. Complete it in the secure browser, then continue. PDPP will re-check the session afterward.";
    default:
      return "H-E-B did not render the expected login form. Open the secure browser, sign in there, then continue. PDPP will re-check the session afterward.";
  }
}

async function inspectAuthSurface(page: Page): Promise<HebAuthSurface> {
  const url = page.url();
  const html = await page.content().catch((): string => "");
  if (!html) {
    return "unknown";
  }
  if (isIncapsulaBlocked(html)) {
    return "incapsula";
  }
  if (PASSKEY_RE.test(html) || PASSKEY_RE.test(url)) {
    return "passkey";
  }
  if (VERIFICATION_CODE_RE.test(html) || VERIFICATION_CODE_RE.test(url)) {
    return "verification_code";
  }
  if (CAPTCHA_RE.test(html) || CAPTCHA_RE.test(url)) {
    return "captcha";
  }
  if (looksLoggedOut(url, html)) {
    return (await loginFormVisible(page)) ? "login_form" : "unknown";
  }
  if (url === ORDERS_URL) {
    return "live";
  }
  return "unknown";
}

async function probeOrdersPage(page: Page): Promise<HebAuthSurface> {
  await page
    .goto(ORDERS_URL, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    })
    .catch((): undefined => undefined);
  await page.waitForTimeout(SESSION_PROBE_WAIT_MS);
  return inspectAuthSurface(page);
}

async function reProbeAfterManualAction(page: Page): Promise<boolean> {
  return (await probeOrdersPage(page)) === "live";
}

async function handOffToOwner({
  capture,
  page,
  sendInteraction,
  surface,
}: Pick<EnsureHebSessionArgs, "capture" | "page" | "sendInteraction"> & {
  readonly surface: Exclude<HebAuthSurface, "live">;
}): Promise<boolean> {
  await manualAction(
    {
      ...(capture ? { capture } : {}),
      message: manualLoginMessage(surface),
      page,
      reason: "login",
      timeoutSeconds: 1800,
    },
    sendInteraction
  );
  return reProbeAfterManualAction(page);
}

async function submitVerifiedLoginForm(page: Page, username: string, password: string): Promise<boolean> {
  const email = page.locator(EMAIL_SELECTOR);
  const pass = page.locator(PASSWORD_SELECTOR);
  const submit = page.locator(SUBMIT_SELECTOR);
  const emailFilled = await fillWhenVisible(page, email, username);
  if (!emailFilled) {
    return false;
  }
  const passwordFilled = await fillWhenVisible(page, pass, password);
  if (!passwordFilled) {
    return false;
  }
  const clicked = await clickWhenVisible(page, submit);
  return clicked;
}

export async function probeHebSession(page: Page): Promise<boolean> {
  return (await probeOrdersPage(page)) === "live";
}

export async function ensureHebSession({
  capture,
  checkpoint,
  page,
  sendInteraction,
}: EnsureHebSessionArgs): Promise<boolean> {
  await checkpoint?.("heb-auth-probe");
  if (await probeHebSession(page)) {
    await checkpoint?.("heb-session-already-live");
    return true;
  }

  const username = process.env.HEB_USERNAME;
  const password = process.env.HEB_PASSWORD;
  const surface = await inspectAuthSurface(page);

  if (username && password && surface === "login_form") {
    await checkpoint?.("heb-login-form-loaded");
    const submitted = await submitVerifiedLoginForm(page, username, password);
    if (submitted) {
      await checkpoint?.("heb-post-submit-recheck");
      if (await probeHebSession(page)) {
        return true;
      }
    }
  }

  await checkpoint?.("heb-manual-login-handoff");
  const repairSurface: Exclude<HebAuthSurface, "live"> = surface === "live" ? "unknown" : surface;
  const recovered = await handOffToOwner({
    ...(capture ? { capture } : {}),
    page,
    sendInteraction,
    surface: repairSurface,
  });
  if (recovered) {
    return true;
  }

  throw new Error("heb_login_unexpected_ui");
}
