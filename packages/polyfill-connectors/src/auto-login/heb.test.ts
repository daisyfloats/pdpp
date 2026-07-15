import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Locator, Page } from "playwright";

import type { InteractionRequest, InteractionResponse } from "../connector-runtime.ts";
import { ensureHebSession, probeHebSession } from "./heb.ts";

const ORDERS_URL = "https://www.heb.com/my-account/your-orders";
const SIGNIN_URL = "https://accounts.heb.com/oidc/auth?prompt=login";

interface InteractionHarness {
  requests: InteractionRequest[];
  sendInteraction: (req: InteractionRequest) => Promise<InteractionResponse>;
}

const LIVE_HTML = readFileSync(new URL("../../connectors/heb/__fixtures__/orders-list.html", import.meta.url), "utf8");
const SIGNIN_HTML = readFileSync(
  new URL("../../connectors/heb/__fixtures__/sign-in-page.html", import.meta.url),
  "utf8"
);
const OPTIONAL_LOGIN_HTML = readFileSync(
  new URL("../../connectors/heb/__fixtures__/sign-in-page-with-optional-passkey.html", import.meta.url),
  "utf8"
);
const INCAPSULA_HTML = readFileSync(
  new URL("../../connectors/heb/__fixtures__/incapsula-block.html", import.meta.url),
  "utf8"
);
const PASSKEY_HTML = readFileSync(
  new URL("../../connectors/heb/__fixtures__/passkey-page.html", import.meta.url),
  "utf8"
);
const VERIFICATION_HTML = readFileSync(
  new URL("../../connectors/heb/__fixtures__/verification-code-page.html", import.meta.url),
  "utf8"
);
const CAPTCHA_HTML = readFileSync(
  new URL("../../connectors/heb/__fixtures__/captcha-page.html", import.meta.url),
  "utf8"
);
const UNKNOWN_HTML = readFileSync(
  new URL("../../connectors/heb/__fixtures__/unknown-ui-page.html", import.meta.url),
  "utf8"
);
const PASSKEY_MSG_RE = /passkey/i;
const VERIFICATION_MSG_RE = /verification code|security code/i;
const CAPTCHA_MSG_RE = /captcha/i;
const INCAPSULA_MSG_RE = /Incapsula/i;
const SECURE_BROWSER_MSG_RE = /secure browser/i;

function makeInteractionHarness({
  makeSessionLiveOnManualAction = true,
}: {
  makeSessionLiveOnManualAction?: boolean;
} = {}): InteractionHarness {
  const requests: InteractionRequest[] = [];
  return {
    requests,
    sendInteraction(req: InteractionRequest): Promise<InteractionResponse> {
      requests.push(req);
      if (makeSessionLiveOnManualAction && req.kind === "manual_action") {
        state.live = true;
        state.url = ORDERS_URL;
        state.html = LIVE_HTML;
        state.forms = [];
      }
      return Promise.resolve({
        request_id: req.request_id ?? "test_interaction",
        status: "success",
        type: "INTERACTION_RESPONSE",
      });
    },
  };
}

type PageStateKind = "live" | "login" | "incapsula" | "passkey" | "verification" | "captcha" | "unknown";
type ControlKind = "email" | "password" | "submit";

interface FakeControlState {
  enabled: boolean;
  filledValue?: string;
  visible: boolean;
}

interface FakeFormState {
  emailControls: FakeControlState[];
  enabled: boolean;
  passwordControls: FakeControlState[];
  submitControls: FakeControlState[];
  values: {
    email?: string;
    password?: string;
  };
  visible: boolean;
}

interface FakePageState {
  forms: FakeFormState[];
  html: string;
  live: boolean;
  loginHtml: string;
  submitClicks: number;
  url: string;
  view: PageStateKind;
}

let state: FakePageState;

function createControl(visible: boolean, enabled = visible): FakeControlState {
  return { enabled, visible };
}

function createForm({
  emailControls = [createControl(true)],
  enabled = true,
  passwordControls = [createControl(true)],
  submitControls = [createControl(true)],
  visible = true,
}: Partial<FakeFormState> = {}): FakeFormState {
  return {
    enabled,
    emailControls,
    passwordControls,
    submitControls,
    visible,
    values: {},
  };
}

function assertNever(value: never): never {
  throw new Error(`unexpected value: ${String(value)}`);
}

function defaultLoginForms(): FakeFormState[] {
  return [createForm()];
}

function emptyLocator(): Locator {
  const locator: Pick<
    Locator,
    "click" | "count" | "fill" | "first" | "inputValue" | "isEnabled" | "isVisible" | "locator" | "nth"
  > = {
    click: (): Promise<void> => Promise.resolve(),
    count: async (): Promise<number> => 0,
    fill: (): Promise<void> => Promise.resolve(),
    first(): Locator {
      return locator as Locator;
    },
    inputValue: async (): Promise<string> => "",
    isEnabled: async (): Promise<boolean> => false,
    isVisible: async (): Promise<boolean> => false,
    locator(): Locator {
      return emptyLocator();
    },
    nth(): Locator {
      return locator as Locator;
    },
  };
  return locator as Locator;
}

function controlKindFromSelector(selector: string): ControlKind | null {
  if (selector.includes("email") || selector.includes("username")) {
    return "email";
  }
  if (selector.includes("password")) {
    return "password";
  }
  if (selector.includes("submit")) {
    return "submit";
  }
  return null;
}

function controlListFor(form: FakeFormState, kind: ControlKind): FakeControlState[] {
  switch (kind) {
    case "email":
      return form.emailControls;
    case "password":
      return form.passwordControls;
    case "submit":
      return form.submitControls;
    default:
      return assertNever(kind as never);
  }
}

function controlLocator(form: FakeFormState, _formIndex: number, kind: ControlKind, controlIndex: number): Locator {
  const control = controlListFor(form, kind)[controlIndex];
  if (!control) {
    return emptyLocator();
  }
  const locator: Pick<
    Locator,
    "click" | "count" | "fill" | "first" | "inputValue" | "isEnabled" | "isVisible" | "locator" | "nth"
  > = {
    click: (): Promise<void> => {
      if (kind === "submit") {
        state.submitClicks += 1;
        if (form.values.email && form.values.password && process.env.HEB_LOGIN_SHOULD_SUCCEED !== "0") {
          state.live = true;
          state.url = ORDERS_URL;
          state.html = LIVE_HTML;
          state.view = "live";
          state.forms = [];
        }
      }
      return Promise.resolve();
    },
    count: async (): Promise<number> => 1,
    fill: (value: string): Promise<void> => {
      control.filledValue = value;
      if (kind === "email") {
        form.values.email = value;
      } else if (kind === "password") {
        form.values.password = value;
      }
      return Promise.resolve();
    },
    first(): Locator {
      return locator as Locator;
    },
    inputValue: async (): Promise<string> => control.filledValue ?? "",
    isEnabled: async (): Promise<boolean> => control.enabled,
    isVisible: async (): Promise<boolean> => control.visible,
    locator(): Locator {
      return emptyLocator();
    },
    nth(): Locator {
      return locator as Locator;
    },
  };
  return locator as Locator;
}

function controlListLocator(form: FakeFormState, formIndex: number, kind: ControlKind): Locator {
  const controls = controlListFor(form, kind);
  const locator: Pick<
    Locator,
    "click" | "count" | "fill" | "first" | "inputValue" | "isEnabled" | "isVisible" | "locator" | "nth"
  > = {
    click: (): Promise<void> => Promise.resolve(),
    count: async (): Promise<number> => controls.length,
    fill: (): Promise<void> => Promise.resolve(),
    first(): Locator {
      return locator as Locator;
    },
    inputValue: async (): Promise<string> => "",
    isEnabled: async (): Promise<boolean> => controls.some((control) => control.enabled && control.visible),
    isVisible: async (): Promise<boolean> => controls.some((control) => control.visible),
    locator(): Locator {
      return emptyLocator();
    },
    nth(index: number): Locator {
      return controlLocator(form, formIndex, kind, index);
    },
  };
  return locator as Locator;
}

function formLocator(form: FakeFormState, formIndex: number): Locator {
  const locator: Pick<
    Locator,
    "click" | "count" | "fill" | "first" | "inputValue" | "isEnabled" | "isVisible" | "locator" | "nth"
  > = {
    click: (): Promise<void> => Promise.resolve(),
    count: async (): Promise<number> => 1,
    fill: (): Promise<void> => Promise.resolve(),
    first(): Locator {
      return locator as Locator;
    },
    inputValue: async (): Promise<string> => "",
    isEnabled: async (): Promise<boolean> => form.enabled,
    isVisible: async (): Promise<boolean> => form.visible,
    locator(selector: string): Locator {
      const kind = controlKindFromSelector(selector);
      return kind ? controlListLocator(form, formIndex, kind) : emptyLocator();
    },
    nth(): Locator {
      return locator as Locator;
    },
  };
  return locator as Locator;
}

function formsLocator(): Locator {
  const locator: Pick<
    Locator,
    "click" | "count" | "fill" | "first" | "inputValue" | "isEnabled" | "isVisible" | "locator" | "nth"
  > = {
    click: (): Promise<void> => Promise.resolve(),
    count: async (): Promise<number> => state.forms.length,
    fill: (): Promise<void> => Promise.resolve(),
    first(): Locator {
      return locator as Locator;
    },
    inputValue: async (): Promise<string> => "",
    isEnabled: async (): Promise<boolean> => state.forms.some((form) => form.enabled && form.visible),
    isVisible: async (): Promise<boolean> => state.forms.some((form) => form.visible),
    locator(): Locator {
      return emptyLocator();
    },
    nth(index: number): Locator {
      const form = state.forms[index];
      return form ? formLocator(form, index) : emptyLocator();
    },
  };
  return locator as Locator;
}

function makePage(initial: Partial<FakePageState> = {}): Page {
  state = {
    forms: initial.forms ?? (initial.view === "login" ? defaultLoginForms() : []),
    html: initial.html ?? UNKNOWN_HTML,
    live: initial.live ?? false,
    loginHtml: initial.html ?? SIGNIN_HTML,
    submitClicks: 0,
    url: initial.url ?? SIGNIN_URL,
    view: initial.view ?? "unknown",
  };

  const page: Partial<Page> = {
    content: (): Promise<string> => Promise.resolve(state.html),
    goto: (url: string): Promise<null> => {
      if (url === ORDERS_URL) {
        if (state.live) {
          state.url = ORDERS_URL;
          state.html = LIVE_HTML;
          state.view = "live";
          state.forms = [];
        } else if (state.view === "incapsula") {
          state.url = SIGNIN_URL;
          state.html = INCAPSULA_HTML;
        } else if (state.view === "passkey") {
          state.url = SIGNIN_URL;
          state.html = PASSKEY_HTML;
        } else if (state.view === "verification") {
          state.url = SIGNIN_URL;
          state.html = VERIFICATION_HTML;
        } else if (state.view === "captcha") {
          state.url = SIGNIN_URL;
          state.html = CAPTCHA_HTML;
        } else if (state.view === "login") {
          state.url = SIGNIN_URL;
          state.html = state.loginHtml;
        } else {
          state.url = SIGNIN_URL;
          state.html = UNKNOWN_HTML;
        }
      } else {
        state.url = url;
      }
      return Promise.resolve(null);
    },
    locator: (selector: string): Locator => {
      if (selector === "form") {
        return formsLocator();
      }
      return emptyLocator();
    },
    url: (): string => state.url,
    waitForTimeout: (): Promise<void> => Promise.resolve(),
  };
  return page as Page;
}

async function withHebCredentials(run: () => Promise<void>): Promise<void> {
  const priorUsername = process.env.HEB_USERNAME;
  const priorPassword = process.env.HEB_PASSWORD;
  const priorLoginShouldSucceed = process.env.HEB_LOGIN_SHOULD_SUCCEED;
  process.env.HEB_USERNAME = "owner@example.com";
  process.env.HEB_PASSWORD = "synthetic-password";
  process.env.HEB_LOGIN_SHOULD_SUCCEED = "1";
  try {
    await run();
  } finally {
    if (priorUsername === undefined) {
      delete process.env.HEB_USERNAME;
    } else {
      process.env.HEB_USERNAME = priorUsername;
    }
    if (priorPassword === undefined) {
      delete process.env.HEB_PASSWORD;
    } else {
      process.env.HEB_PASSWORD = priorPassword;
    }
    if (priorLoginShouldSucceed === undefined) {
      delete process.env.HEB_LOGIN_SHOULD_SUCCEED;
    } else {
      process.env.HEB_LOGIN_SHOULD_SUCCEED = priorLoginShouldSucceed;
    }
  }
}

test("probeHebSession returns true when the persisted profile already reaches orders", async () => {
  const page = makePage({ html: LIVE_HTML, live: true, url: ORDERS_URL, view: "live" });
  assert.equal(await probeHebSession(page), true);
});

test("probeHebSession returns false when orders redirects to a sign-in form", async () => {
  const page = makePage({ html: SIGNIN_HTML, live: false, url: SIGNIN_URL, view: "login" });
  assert.equal(await probeHebSession(page), false);
});

test("ensureHebSession fills the verified login form, submits, and re-probes to a live session", async () => {
  await withHebCredentials(async () => {
    const page = makePage({ html: SIGNIN_HTML, live: false, url: SIGNIN_URL, view: "login" });
    const harness = makeInteractionHarness();
    const ok = await ensureHebSession({
      page,
      sendInteraction: harness.sendInteraction,
    });
    assert.equal(ok, true);
    assert.equal(harness.requests.length, 0);
    assert.equal(state.submitClicks, 1);
    assert.equal(state.live, true);
    assert.equal(state.url, ORDERS_URL);
  });
});

test("ensureHebSession fills the live optional-passkey form instead of handing off before credentials are used", async () => {
  await withHebCredentials(async () => {
    const page = makePage({ html: OPTIONAL_LOGIN_HTML, live: false, url: SIGNIN_URL, view: "login" });
    const harness = makeInteractionHarness();
    const ok = await ensureHebSession({
      page,
      sendInteraction: harness.sendInteraction,
    });
    assert.equal(ok, true);
    assert.equal(harness.requests.length, 0);
    assert.equal(state.submitClicks, 1);
    assert.equal(state.live, true);
    assert.equal(state.url, ORDERS_URL);
  });
});

test("ensureHebSession hands off when multiple visible login roots are present", async () => {
  await withHebCredentials(async () => {
    const page = makePage({
      html: SIGNIN_HTML,
      live: false,
      forms: [createForm(), createForm()],
      url: SIGNIN_URL,
      view: "login",
    });
    const harness = makeInteractionHarness({ makeSessionLiveOnManualAction: false });
    await assert.rejects(
      ensureHebSession({
        page,
        sendInteraction: harness.sendInteraction,
      }),
      /heb_login_unexpected_ui/
    );
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.requests[0]?.kind, "manual_action");
    assert.doesNotMatch(harness.requests[0]?.message ?? "", /owner@example\.com|synthetic-password/);
  });
});

test("ensureHebSession ignores hidden and disabled distractors inside the chosen login root", async () => {
  await withHebCredentials(async () => {
    const page = makePage({
      html: OPTIONAL_LOGIN_HTML,
      live: false,
      forms: [
        createForm({
          emailControls: [createControl(false), createControl(true)],
          passwordControls: [createControl(false), createControl(true)],
          submitControls: [createControl(false), createControl(true)],
        }),
      ],
      url: SIGNIN_URL,
      view: "login",
    });
    const harness = makeInteractionHarness();
    const ok = await ensureHebSession({
      page,
      sendInteraction: harness.sendInteraction,
    });
    assert.equal(ok, true);
    assert.equal(harness.requests.length, 0);
    assert.equal(state.submitClicks, 1);
    assert.equal(state.live, true);
    assert.equal(state.url, ORDERS_URL);
  });
});

test("ensureHebSession hands off required passkey / verification-code / CAPTCHA / Incapsula / unknown UI to the secure browser", async () => {
  const cases: [string, PageStateKind, string][] = [
    [PASSKEY_HTML, "passkey", PASSKEY_MSG_RE.source],
    [VERIFICATION_HTML, "verification", VERIFICATION_MSG_RE.source],
    [CAPTCHA_HTML, "captcha", CAPTCHA_MSG_RE.source],
    [INCAPSULA_HTML, "incapsula", INCAPSULA_MSG_RE.source],
    [UNKNOWN_HTML, "unknown", SECURE_BROWSER_MSG_RE.source],
  ];
  for (const [html, view, pattern] of cases) {
    const page = makePage({ html, live: false, url: SIGNIN_URL, view });
    const harness = makeInteractionHarness();
    const ok = await ensureHebSession({
      page,
      sendInteraction: harness.sendInteraction,
    });
    assert.equal(ok, true);
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.requests[0]?.kind, "manual_action");
    assert.match(harness.requests[0]?.message ?? "", new RegExp(pattern, "i"));
    assert.doesNotMatch(harness.requests[0]?.message ?? "", /owner@example\.com|synthetic-password/);
  }
});

test("ensureHebSession falls back to manual action when the auto-login submit does not establish a session", async () => {
  await withHebCredentials(async () => {
    process.env.HEB_LOGIN_SHOULD_SUCCEED = "0";
    const page = makePage({ html: SIGNIN_HTML, live: false, url: SIGNIN_URL, view: "login" });
    const harness = makeInteractionHarness({ makeSessionLiveOnManualAction: false });
    await assert.rejects(
      ensureHebSession({
        page,
        sendInteraction: harness.sendInteraction,
      }),
      /heb_login_unexpected_ui/
    );
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.requests[0]?.kind, "manual_action");
  });
});
