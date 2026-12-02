import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { LOGIN_REQUEST_MESSAGE } from "@shared/loginMessages";
import { resetDatabase, createTestUser, createTestRing } from "./setup";

// Regressietests voor de volledige keten van inloggen en zelf registreren, met de ECHTE mailer (alleen het SMTP-transport is vervangen),
// zodat ook de development-allowlist (DEV_MAIL_ALLOWLIST), SMTP-fouten en rate limiting worden meegenomen.
const transport = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: (...a: unknown[]) => transport.send(...a) }) } }));
const { handleApi } = await import("@/lib/api/router");
const { requestRegistrationCode } = await import("@/lib/registration");

let ip = 0;
async function call(method: string, path: string, body: unknown = {}) {
  const url = new URL(`http://localhost/api/mobile/v1${path}`);
  const res = await handleApi(new Request(url, { method, headers: { "Content-Type": "application/json", "x-forwarded-for": `10.7.0.${++ip}` }, body: method === "GET" ? undefined : JSON.stringify(body) }), url.pathname.replace("/api/mobile/v1/", "").split("/").filter(Boolean));
  return { status: res.status, body: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const saved = { env: process.env.APP_ENVIRONMENT, list: process.env.DEV_MAIL_ALLOWLIST, decl: process.env.DECLARATIONS_ENABLED };
let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
const logged = () => JSON.stringify([...warn.mock.calls, ...error.mock.calls]);
const sentTo = () => transport.send.mock.calls.map((c) => String((c[0] as { to: string }).to));
const lastCode = () => /(\d{8})/.exec(String((transport.send.mock.calls.at(-1)![0] as { text: string }).text))![1];

beforeEach(async () => {
  await resetDatabase();
  await prisma.ringInvitation.deleteMany();
  await prisma.smtpSettings.create({ data: { id: 1, host: "smtp.test.invalid", port: 25, security: "NONE", username: "", fromAddress: "ringtools@test.nl", fromName: "Ringtools" } });
  transport.send.mockReset();
  transport.send.mockResolvedValue({});
  process.env.DECLARATIONS_ENABLED = "true";
  delete process.env.APP_ENVIRONMENT;
  delete process.env.DEV_MAIL_ALLOWLIST;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  error.mockRestore();
  for (const [k, v] of [["APP_ENVIRONMENT", saved.env], ["DEV_MAIL_ALLOWLIST", saved.list], ["DECLARATIONS_ENABLED", saved.decl]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe("bestaand account en nieuw adres: zelfde antwoord, verschillende uitkomst", () => {
  it("bestaand account krijgt een inlogmail; nieuw adres een registratiecode; onbekend adres met module uit niets; antwoord identiek", async () => {
    const ring = await createTestRing("Ring");
    await createTestUser("RINGSECRETARIS", "Bestaand", { ringId: ring.id, email: "bestaand@example.nl" });
    const a = await call("POST", "/auth/request-code", { email: "bestaand@example.nl" });
    const b = await call("POST", "/auth/request-code", { email: "nieuw@example.nl" });
    process.env.DECLARATIONS_ENABLED = "false";
    const c = await call("POST", "/auth/request-code", { email: "ander-nieuw@example.nl" });
    expect(sentTo()).toEqual(["bestaand@example.nl", "nieuw@example.nl"]);
    expect(await prisma.invitationLoginCode.count({ where: { purpose: "registration" } })).toBe(1);
    for (const r of [a, b, c]) { expect(r.status).toBe(200); expect(r.body).toEqual({ ok: true, message: LOGIN_REQUEST_MESSAGE }); }
    expect(LOGIN_REQUEST_MESSAGE).not.toMatch(/bekend is bij Ringtools/);
  });

  it("account ontstaat pas na verificatie, met rol Kerklid en zonder ring; een foute code maakt niets aan", async () => {
    await call("POST", "/auth/request-code", { email: "Declaratie@Example.nl" });
    expect(await prisma.user.count({ where: { email: "declaratie@example.nl" } })).toBe(0); // alleen een aanvraag: nog geen account
    expect((await call("POST", "/auth/login", { email: "declaratie@example.nl", code: "00000000" })).status).toBe(401);
    expect(await prisma.user.count({ where: { email: "declaratie@example.nl" } })).toBe(0);
    const ok = await call("POST", "/auth/login", { email: "declaratie@example.nl", code: lastCode() });
    expect(ok.status).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: "declaratie@example.nl" } });
    expect(user.role).toBe("KERKLID");
    expect(await prisma.ringMembership.count({ where: { userId: user.id } })).toBe(0);
  });

  it("een bestaand account kan niet via zelfregistratie worden overgenomen en krijgt geen registratiecode", async () => {
    const ring = await createTestRing("Ring");
    await createTestUser("RINGSECRETARIS", "Bestaand", { ringId: ring.id, email: "bestaand@example.nl" });
    expect(await requestRegistrationCode("Bestaand@Example.nl")).toBe("account-bestaat");
    expect(await prisma.invitationLoginCode.count({ where: { purpose: "registration" } })).toBe(0);
  });
});

describe("development-allowlist en SMTP: geen stille mislukking zonder spoor", () => {
  beforeEach(() => { process.env.APP_ENVIRONMENT = "development"; });

  it("adres op de allowlist (volledig adres of domein) ontvangt een code; de code is bruikbaar", async () => {
    process.env.DEV_MAIL_ALLOWLIST = "tester@example.nl, @ringapeldoorn.nl";
    expect(await requestRegistrationCode("declaratie@ringapeldoorn.nl")).toBe("sent");
    expect(await requestRegistrationCode("tester@example.nl")).toBe("sent");
    expect(sentTo()).toEqual(["declaratie@ringapeldoorn.nl", "tester@example.nl"]);
  });

  it("adres buiten de allowlist: geen mail, geen blijvende code, geen verbruikte aanvraaglimiet; reden in de log zonder adres", async () => {
    process.env.DEV_MAIL_ALLOWLIST = "alleen-deze@example.nl";
    for (let i = 0; i < 6; i++) expect(await requestRegistrationCode("declaratie@ringapeldoorn.nl")).toBe("niet-toegestaan-dev");
    expect(transport.send).not.toHaveBeenCalled();
    expect(await prisma.invitationLoginCode.count()).toBe(0);
    expect(logged()).toMatch(/niet-toegestaan-dev/);
    expect(logged()).not.toContain("declaratie@ringapeldoorn.nl");
    // Na het corrigeren van de allowlist werkt het meteen: de mislukte pogingen hebben de limiet (3 per uur) niet opgebruikt.
    process.env.DEV_MAIL_ALLOWLIST = "@ringapeldoorn.nl";
    expect(await requestRegistrationCode("declaratie@ringapeldoorn.nl")).toBe("sent");
  });

  it("lege allowlist is fail-closed (niets verlaat de omgeving), met herkenbare reden", async () => {
    expect(await requestRegistrationCode("iemand@example.nl")).toBe("niet-toegestaan-dev");
    expect(transport.send).not.toHaveBeenCalled();
  });

  it("SMTP-storing: reden in de log (alleen type fout), code verwijderd, aanvraaglimiet niet verbruikt, antwoord blijft gelijk", async () => {
    process.env.DEV_MAIL_ALLOWLIST = "@example.nl";
    transport.send.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED 10.0.0.1 secret-wachtwoord"), { name: "SmtpDown" }));
    const r = await call("POST", "/auth/request-code", { email: "nieuw@example.nl" });
    expect(r.body).toEqual({ ok: true, message: LOGIN_REQUEST_MESSAGE });
    expect(await prisma.invitationLoginCode.count()).toBe(0);
    expect(logged()).toMatch(/smtp-fout \(SmtpDown\)/);
    expect(logged()).not.toMatch(/nieuw@example\.nl|secret-wachtwoord|ECONNREFUSED/);
    transport.send.mockResolvedValue({});
    expect(await requestRegistrationCode("nieuw@example.nl")).toBe("sent");
  });

  it("SMTP niet geconfigureerd wordt herkenbaar gelogd", async () => {
    process.env.DEV_MAIL_ALLOWLIST = "@example.nl";
    await prisma.smtpSettings.deleteMany();
    expect(await requestRegistrationCode("nieuw@example.nl")).toBe("smtp-niet-geconfigureerd");
    expect(logged()).toMatch(/smtp-niet-geconfigureerd/);
  });

  it("module uit wordt herkenbaar gelogd (DECLARATIONS_ENABLED niet doorgegeven aan de container)", async () => {
    process.env.DECLARATIONS_ENABLED = "false";
    process.env.DEV_MAIL_ALLOWLIST = "@example.nl";
    expect(await requestRegistrationCode("nieuw@example.nl")).toBe("module-uit");
    expect(logged()).toMatch(/module-uit/);
  });
});

describe("rate limiting en veilige logs", () => {
  it("per adres maximaal 3 codes per uur; de vierde krijgt hetzelfde antwoord maar geen mail en laat een reden in de log achter", async () => {
    const answers: string[] = [];
    for (let i = 0; i < 4; i++) answers.push(JSON.stringify(await requestRegistrationCode("spam@example.nl").then(() => call("POST", "/auth/request-code", { email: `x${i}@example.nl` }))));
    expect(new Set(answers).size).toBe(1);
    transport.send.mockClear();
    const out: string[] = [];
    for (let i = 0; i < 5; i++) out.push(await requestRegistrationCode("limiet@example.nl"));
    expect(out).toEqual(["sent", "sent", "sent", "ratelimit-adres", "ratelimit-adres"]);
    expect(transport.send).toHaveBeenCalledTimes(3);
    expect(logged()).toMatch(/ratelimit-adres/);
    expect(logged()).not.toContain("limiet@example.nl");
  });

  it("de logs bevatten nooit een e-mailadres, code of token", async () => {
    process.env.APP_ENVIRONMENT = "development";
    process.env.DEV_MAIL_ALLOWLIST = "@toegestaan.nl";
    await requestRegistrationCode("geheim@geblokkeerd.nl");
    transport.send.mockRejectedValue(new Error("boem"));
    await requestRegistrationCode("geheim@toegestaan.nl");
    const ring = await createTestRing("Ring");
    await createTestUser("RINGSECRETARIS", "Bestaand", { ringId: ring.id, email: "bestaand@toegestaan.nl" });
    await call("POST", "/auth/request-code", { email: "bestaand@toegestaan.nl" });
    expect(logged()).not.toMatch(/geheim@|bestaand@|\d{8}/);
  });
});
