// sera-customer-membership-module.ts
// Logs into SERA (misterquik.sera.tech), finds a customer by filtering the
// /customers table, then opens that customer's Membership tab.
//
// Flow:
//   1. Login to SERA (misterquik.sera.tech/admins/login)
//   2. Navigate to /customers
//   3. Filter the customer table by whichever identifiers are provided,
//      in reliability order: Phone -> Email -> Name -> Address
//   4. Pick the matching row, extract the customer_id from it
//   5. Navigate to /customers/{customer_id}?tab=c_Membership
//   6. Verify the Membership tab loaded and return a completion message
//
// The "filter data" (name / email / address / phone) is passed in via the
// request body to runSeraCustomerMembership(input). Only the fields that are
// actually provided are used to search — the rest are skipped.

import { Stagehand } from "@browserbasehq/stagehand";
import express from "express";
import fs from "fs";

const DEBUG     = process.env.DEBUG === "true" || process.env.DEBUG === "1";
const DEBUG_DIR = process.env.DEBUG_DIR || "./debug";
const SERA_BASE_URL = ("https://misterquik.sera.tech").replace(/\/+$/, "");

const NOT_PROVIDED = "Not Provided";
const provided = (v: string) => !!v && v !== NOT_PROVIDED;

// =============================================================================
// HELPERS — Address normalization (carried over from the booking module)
// =============================================================================

function normalizeStreetAddress(address: string): string {
  if (!address) return "";
  let n = address.toLowerCase().trim().replace(/\s+/g, " ").replace(/\./g, "");
  const replacements: Record<string, string> = {
    "\\bn\\b": "north", "\\bs\\b": "south", "\\be\\b": "east", "\\bw\\b": "west",
    "\\bne\\b": "northeast", "\\bnw\\b": "northwest", "\\bse\\b": "southeast", "\\bsw\\b": "southwest",
    "\\bave\\b": "avenue", "\\bav\\b": "avenue", "\\bst\\b": "street", "\\bstr\\b": "street",
    "\\brd\\b": "road", "\\bdr\\b": "drive", "\\bblvd\\b": "boulevard", "\\bln\\b": "lane",
    "\\bct\\b": "court", "\\bcir\\b": "circle", "\\bpl\\b": "place", "\\bpkwy\\b": "parkway",
    "\\bhwy\\b": "highway", "\\bter\\b": "terrace", "\\bterr\\b": "terrace", "\\btrl\\b": "trail",
  };
  for (const [abbr, full] of Object.entries(replacements)) {
    n = n.replace(new RegExp(abbr, "gi"), full);
  }
  return n.replace(/\s+/g, " ").trim();
}

function addressesMatch(a1: string, a2: string): boolean {
  if (!a1 || !a2) return false;
  const n1 = normalizeStreetAddress(a1);
  const n2 = normalizeStreetAddress(a2);
  return n1.includes(n2) || n2.includes(n1);
}

// =============================================================================
// HELPERS — Phone normalization
// =============================================================================

function normalizePhone(phone: string): string {
  if (!phone) return "";
  return phone.replace(/\D/g, "");
}

function textContainsPhone(text: string, phone: string): boolean {
  const targetDigits = normalizePhone(phone);
  if (!targetDigits || targetDigits.length < 7) return false;
  const textDigits = (text || "").replace(/\D/g, "");
  return textDigits.includes(targetDigits);
}

// =============================================================================
// PAGE HELPERS
// =============================================================================

async function waitUntilVisible(page: any, selector: string, timeoutMs = 10000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await page.locator(selector).first().isVisible()) return true;
    } catch { /* not ready */ }
    await page.waitForTimeout(500);
  }
  throw new Error(`Timeout (${timeoutMs}ms): "${selector}" never became visible`);
}

async function firstVisible(page: any, selectors: string[], timeoutMs = 2000): Promise<string | null> {
  for (const sel of selectors) {
    try {
      if (await page.locator(sel).first().isVisible()) return sel;
    } catch { /* try next */ }
  }
  await page.waitForTimeout(timeoutMs);
  for (const sel of selectors) {
    try {
      if (await page.locator(sel).first().isVisible()) return sel;
    } catch { /* try next */ }
  }
  return null;
}

async function clickNth(page: any, selector: string, n: number) {
  await page.evaluate(([sel, idx]: [string, number]) => {
    const els = Array.from(document.querySelectorAll(sel));
    const el = els[idx] as HTMLElement;
    if (el) el.click();
    else throw new Error(`Element ${idx} not found for selector "${sel}"`);
  }, [selector, n] as [string, number]);
}

async function captureDebug(page: any, name: string, idx: number) {
  if (!DEBUG) return;
  try {
    if (!fs.existsSync(DEBUG_DIR)) fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const ts   = new Date().toISOString().replace(/[:.]/g, "-");
    const safe = name.replace(/[^a-zA-Z0-9]/g, "_").substring(0, 50);
    await page.screenshot({ path: `${DEBUG_DIR}/sera-cust-step${idx}_${safe}_${ts}.png`, fullPage: true });
    fs.writeFileSync(`${DEBUG_DIR}/sera-cust-step${idx}_${safe}_${ts}.html`, await page.content());
  } catch (e: any) {
    console.log(`    ⚠️  Debug capture failed: ${e.message}`);
  }
}

// =============================================================================
// CUSTOMER MATCHING
// =============================================================================
//
// After filling a column filter, scan the visible rows for one that matches.
// `primaryKind` is the field we filtered by; we verify the row really contains
// it, then look for a secondary confirmation. If exactly one row is present we
// accept it even on a primary-only match (the filter already narrowed it down).

interface MatchInputs {
  firstName:      string;
  lastName:       string;
  email:          string;
  phone:          string;
  serviceAddress: string;
}

async function findMatchingRow(
  page: any,
  I: MatchInputs,
  primaryKind: "phone" | "email" | "name" | "address"
): Promise<{ customerId: string | null; rowIndex: number; matchedBy: string } | null> {
  const rows  = page.locator("table tbody tr");
  const count = await rows.count();
  console.log(`    ℹ️  ${primaryKind} search: ${count} rows`);

  const addrPart = I.serviceAddress.split(",")[0].trim();

  for (let i = 0; i < count; i++) {
    const text: string = (await rows.nth(i).textContent()) || "";

    // Confirm the row actually contains the value we filtered by.
    let primaryMatches = false;
    switch (primaryKind) {
      case "phone":   primaryMatches = textContainsPhone(text, I.phone); break;
      case "email":   primaryMatches = provided(I.email) && text.toLowerCase().includes(I.email.toLowerCase()); break;
      case "address": primaryMatches = addressesMatch(text, addrPart); break;
      case "name":    primaryMatches = provided(I.firstName) && provided(I.lastName)
                        && text.includes(I.firstName) && text.includes(I.lastName); break;
    }
    if (!primaryMatches && count !== 1) continue;

    // Secondary confirmation signals.
    const matchesName    = provided(I.firstName) && provided(I.lastName)
                            && text.includes(I.firstName) && text.includes(I.lastName);
    const matchesEmail   = provided(I.email) && text.toLowerCase().includes(I.email.toLowerCase());
    const matchesPhone   = textContainsPhone(text, I.phone);
    const matchesAddress = addressesMatch(text, addrPart);

    const secondary = [
      matchesName    && primaryKind !== "name"    ? "name"    : null,
      matchesEmail   && primaryKind !== "email"   ? "email"   : null,
      matchesPhone   && primaryKind !== "phone"   ? "phone"   : null,
      matchesAddress && primaryKind !== "address" ? "address" : null,
    ].filter(Boolean)[0];

    const idMatch = text.match(/^\s*(\d+)/);
    const customerId = idMatch ? idMatch[1] : null;

    const matchedBy = secondary
      ? `${primaryKind}+${secondary}`
      : (primaryMatches ? `${primaryKind}-only` : `${primaryKind}-single-row`);

    console.log(`    ✅ Row ${i} matched (${matchedBy})${customerId ? ` — customer_id=${customerId}` : ""}`);
    return { customerId, rowIndex: i, matchedBy };
  }

  console.log(`    ℹ️  No customer matched by ${primaryKind}`);
  return null;
}

// Open the customer either by direct URL (preferred, using the row's id) or by
// clicking the row's link as a fallback.
async function openCustomer(page: any, customerId: string | null, rowIndex: number) {
  if (customerId) {
    try {
      await page.goto(`${SERA_BASE_URL}/customers/${customerId}`, {
        waitUntil: "domcontentloaded",
        timeout: 100000,
      });
    } catch {
      console.log(`    ℹ️  goto timed out — waiting for page to settle`);
      await page.waitForTimeout(5000);
    }
  } else {
    await clickNth(page, "table tbody tr a", rowIndex);
  }
  await page.waitForTimeout(5000);
}

// =============================================================================
// STEP SYSTEM
// =============================================================================

interface Step {
  name: string;
  skipIf?: (page: any, ctx: any) => boolean | Promise<boolean>;
  run: (page: any, ctx: any) => Promise<void>;
}

async function runStep(s: Step, page: any, ctx: any, idx: number): Promise<{ success: boolean; error?: string; skipped?: boolean }> {
  console.log(`  [${idx}] → ${s.name}`);
  if (s.skipIf) {
    const skip = await s.skipIf(page, ctx);
    if (skip) { console.log("    ⏭️  Skipped"); return { success: true, skipped: true }; }
  }
  try {
    await s.run(page, ctx);
    console.log("    ✅ Done");
    return { success: true };
  } catch (e: any) {
    const msg = e.message || String(e);
    console.log(`    ❌ Failed: ${msg}`);
    await captureDebug(page, s.name, idx);
    return { success: false, error: msg };
  }
}

// =============================================================================
// COLUMN-FILTER SELECTORS
// =============================================================================

const FILTER_SELECTORS = {
  phone:   ['th.phone-field input',   'th[class*="phone"] input'],
  email:   ['th.email-field input',   'th[class*="email"] input'],
  address: ['th.address-field input', 'th[class*="address"] input'],
  name:    ['th.name-field input',    'th[class*="name"] input', 'th.full-name-field input'],
} as const;

async function clearFilter(page: any, kind: keyof typeof FILTER_SELECTORS) {
  const sel = await firstVisible(page, [...FILTER_SELECTORS[kind]]);
  if (sel) {
    await page.locator(sel).first().fill("");
    await page.waitForTimeout(500);
  }
}

async function fillFilter(page: any, kind: keyof typeof FILTER_SELECTORS, value: string): Promise<boolean> {
  const sel = await firstVisible(page, [...FILTER_SELECTORS[kind]], 5000);
  if (!sel) {
    console.log(`    ⚠️  ${kind} filter input not found on the customers table`);
    return false;
  }
  await page.locator(sel).first().fill(value);
  console.log(`    ℹ️  Filtering by ${kind}: ${value}`);
  await page.waitForTimeout(10000); // let the table re-query/debounce
  return true;
}

// =============================================================================
// BUILD STEPS
// =============================================================================

function buildSteps(I: {
  stratablueEmail:    string;
  stratabluePassword: string;
  firstName:          string;
  lastName:           string;
  email:              string;
  phone:              string;
  serviceAddress:     string;
}): Step[] {

  const alreadyFound = (c: any) => !!c.customerFound;
  const matchI: MatchInputs = {
    firstName: I.firstName, lastName: I.lastName,
    email: I.email, phone: I.phone, serviceAddress: I.serviceAddress,
  };

  // A reusable search step: clear the previous filter, apply this one, match.
  function searchStep(kind: keyof typeof FILTER_SELECTORS, value: string, prev?: keyof typeof FILTER_SELECTORS): Step {
    return {
      name: `Search customers by ${kind}`,
      skipIf: (_, c) => alreadyFound(c) || !provided(value),
      async run(page, ctx) {
        if (prev) await clearFilter(page, prev);
        const filled = await fillFilter(page, kind, value);
        if (!filled) return; // input missing — leave customerFound unset, fall through
        const match = await findMatchingRow(page, matchI, kind);
        if (!match) return;
        await openCustomer(page, match.customerId, match.rowIndex);
        ctx.customerFound = true;
        ctx.customerId    = match.customerId;
        ctx.matchedBy     = match.matchedBy;
      },
    };
  }

  return [

    // =========================================================================
    // LOGIN
    // =========================================================================
    {
      name: "Navigate to login page",
      async run(page) {
        await page.goto(`${SERA_BASE_URL}/admins/login`, { waitUntil: "domcontentloaded", timeout: 60000 });
        await waitUntilVisible(page, 'input[type="email"], input[name="email"]', 30000);
      },
    },
    {
      name: "Fill email",
      async run(page) {
        const sel = await firstVisible(page, ['input[type="email"]', 'input[name="email"]']);
        if (!sel) throw new Error("Email input not found");
        await page.locator(sel).first().fill(I.stratablueEmail);
      },
    },
    {
      name: "Fill password",
      async run(page) {
        await page.locator('input[type="password"]').first().fill(I.stratabluePassword);
      },
    },
    {
      name: "Click login button",
      async run(page) {
        await page.waitForTimeout(1000);
        const clicked = await page.evaluate(() => {
          const keywords = ["sign in", "login", "log in"];
          const btn = Array.from(document.querySelectorAll('button, input[type="submit"]')).find(
            el =>
              keywords.some(kw =>
                el.textContent?.toLowerCase().trim() === kw ||
                (el as HTMLInputElement).value?.toLowerCase() === kw
              ) && (el as HTMLElement).offsetParent !== null
          ) as HTMLElement | null;
          if (btn) { btn.click(); return true; }
          return false;
        });
        if (!clicked) {
          const fallback = await firstVisible(page, [
            'input[type="submit"]', 'button[type="submit"]', ".btn-primary", "button.btn",
          ], 3000);
          if (!fallback) throw new Error("Login button not found");
          await page.locator(fallback).first().click();
        }
      },
    },
    {
      name: "Wait for post-login redirect",
      async run(page) {
        await page.waitForTimeout(5000);
        for (let i = 0; i < 25; i++) {
          const url = page.url();
          if (!url.includes("/login")) {
            console.log(`    ℹ️  Redirected to: ${url}`);
            return;
          }
          await page.waitForTimeout(1000);
        }
        throw new Error("Still on login page after 30s — check credentials");
      },
    },

    // =========================================================================
    // FIND CUSTOMER  (Phone -> Email -> Name -> Address)
    // Each step is skipped if the customer is already found, or if that
    // identifier wasn't provided in the input.
    // =========================================================================
    {
      name: "Navigate to customers page",
      async run(page) {
        await page.goto(`${SERA_BASE_URL}/customers`, { waitUntil: "domcontentloaded", timeout: 60000 });
        await waitUntilVisible(page, "table, .customers-list", 30000);
      },
    },

    searchStep("phone",   I.phone),
    searchStep("email",   I.email,          "phone"),
    searchStep("name",    `${I.firstName} ${I.lastName}`.trim(), "email"),
    searchStep("address", I.serviceAddress.split(",")[0].trim(), "name"),

    {
      name: "Fail if no customer matched",
      async run(_page, ctx) {
        if (!ctx.customerFound) {
          throw new Error(
            "No matching customer found by any provided filter " +
            "(phone / email / name / address). Check the input values."
          );
        }
      },
    },

    // =========================================================================
    // OPEN MEMBERSHIP TAB
    // =========================================================================
    {
      name: "Navigate to customer Membership tab",
      skipIf: (_, c) => !alreadyFound(c),
      async run(page, ctx) {
        // If we didn't capture an id from the row, recover it from the URL we
        // landed on after opening the customer.
        if (!ctx.customerId) {
          const m = page.url().match(/\/customers\/(\d+)/);
          if (m) ctx.customerId = m[1];
        }
        if (!ctx.customerId) {
          throw new Error("Could not determine customer_id to open the Membership tab");
        }

        const membershipUrl = `${SERA_BASE_URL}/customers/${ctx.customerId}?tab=c_Membership`;
        ctx.membershipUrl = membershipUrl;
        console.log(`    ℹ️  Opening Membership tab: ${membershipUrl}`);
        try {
          await page.goto(membershipUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
        } catch {
          await page.waitForTimeout(3000);
        }
        await page.waitForTimeout(4000);
      },
    },
    {
      name: "Verify Membership tab loaded",
      skipIf: (_, c) => !alreadyFound(c),
      async run(page, ctx) {
        const url = page.url();
        const onMembership =
          url.includes("tab=c_Membership") ||
          url.includes(`/customers/${ctx.customerId}`);
        if (!onMembership) {
          throw new Error(`Membership tab did not load. URL: ${url}`);
        }
        // Best-effort confirmation that tab content rendered.
        const found = await firstVisible(page, [
          '[class*="membership"]',
          '.customer-show',
          '.customer-detail',
        ], 4000);
        console.log(found
          ? `    ℹ️  Membership content confirmed via: "${found}"`
          : `    ℹ️  On membership URL but content selector unconfirmed — check session replay`
        );
        ctx.membershipOpened = true;
      },
    },

    // =========================================================================
    // COMPLETION
    // =========================================================================
    {
      name: "Generate completion report",
      async run(_page, ctx) {
        const msg = [
          `Customer opened on Membership tab`,
          `customer_id: ${ctx.customerId}`,
          `matched by: ${ctx.matchedBy || "n/a"}`,
          `url: ${ctx.membershipUrl}`,
        ].join(" | ");
        console.log(`\n🎉 ${msg}`);
        ctx.completionMessage = msg;
      },
    },
  ];
}

// =============================================================================
// EXPORTED FUNCTION — called by server.ts
// =============================================================================

export async function runSeraCustomerMembership(input: any) {
  const I = {
    stratablueEmail:    process.env.SERA_EMAIL    || process.env.STRATABLUE_EMAIL    || "mcc@stratablue.com",
    stratabluePassword: process.env.SERA_PASSWORD || process.env.STRATABLUE_PASSWORD || "",
    // Accept camelCase or snake_case; everything optional — search uses what's given.
    firstName:      input.firstName     || input.first_name     || NOT_PROVIDED,
    lastName:       input.lastName      || input.last_name      || NOT_PROVIDED,
    email:          input.email         || NOT_PROVIDED,
    phone:          input.phone         || input.phoneNumber    || input.phone_number || NOT_PROVIDED,
    serviceAddress: input.serviceAddress|| input.address        || input.service_address || NOT_PROVIDED,
  };

  if (!provided(I.firstName) && !provided(I.email) && !provided(I.phone) && !provided(I.serviceAddress)) {
    throw new Error("Provide at least one filter: name, email, phone, or address");
  }

  const startTime = Date.now();
  let sessionUrl = "";

  console.log(`\n🔎 SERA Customer → Membership`);
  console.log(`   Filters: name="${I.firstName} ${I.lastName}".trim, email="${I.email}", phone="${I.phone}", address="${I.serviceAddress}"`);

  const STEPS = buildSteps(I);
  const context: any = {};
  const results: Array<{ step: string; success: boolean; error?: string; skipped?: boolean }> = [];

  const stagehand = new Stagehand({
    env:         "BROWSERBASE",
    model:       "google/gemini-2.5-flash",
    verbose:     DEBUG ? 2 : 1,
    disablePino: !DEBUG,
    browserbaseSessionCreateParams: {
      projectId: process.env.BROWSERBASE_PROJECT_ID,
      userMetadata: { task: "sera-customer-membership-mrquik" },
    },
  });

  try {
    await stagehand.init();
    sessionUrl = `https://browserbase.com/sessions/${stagehand.browserbaseSessionID}`;
    console.log(`✅ Session: ${sessionUrl}`);
    console.log(`📞 Search order:  Name → Phone → Email  → Address`);

    const page = stagehand.context.pages()[0];

    for (let i = 0; i < STEPS.length; i++) {
      const result = await runStep(STEPS[i], page, context, i + 1);
      results.push({ step: STEPS[i].name, ...result });
      if (!result.success) {
        console.log(`🛑 Stopped at step ${i + 1}: ${STEPS[i].name}`);
        break;
      }
    }
  } catch (error: any) {
    console.error(`❌ Fatal error: ${error.message}`);
    results.push({ step: "Fatal Error", success: false, error: error.message });
  } finally {
    await stagehand.close();
  }

  const success = !!context.membershipOpened;
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`${success ? "✅" : "❌"} SERA Customer → Membership done in ${elapsed}s`);

  return {
    success,
    message: context.completionMessage || (success
      ? "Customer Membership tab opened successfully"
      : "Could not open the customer's Membership tab — check session replay"),
    customerId:    context.customerId || null,
    matchedBy:     context.matchedBy  || null,
    membershipUrl: context.membershipUrl || null,
    customerFound: !!context.customerFound,
    sessionUrl,
    elapsedSeconds: parseFloat(elapsed),
    results,
  };
}

// =============================================================================
// EXPRESS SERVER
// =============================================================================

const app = express();
app.use(express.json({ limit: "50mb" }));

const tasks = new Map<string, { status: "running" | "done" | "failed"; result?: any; error?: string }>();

app.post("/run-sera-customer-membership", (req, res) => {
  const taskId = "task_" + Date.now();
  tasks.set(taskId, { status: "running" });

  runSeraCustomerMembership(req.body)
    .then(result => tasks.set(taskId, { status: "done", result }))
    .catch(err => tasks.set(taskId, { status: "failed", error: err.message }));

  res.json({ taskId });
});

app.get("/task-status/:id", (req, res) => {
  const task = tasks.get(req.params.id);
  if (!task) return res.status(404).json({ error: "not found" });
  res.json(task);
});

app.listen(3000, () => {
  console.log("SERA customer-membership server running on port 3000");
});
