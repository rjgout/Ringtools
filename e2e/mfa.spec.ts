import { test, expect } from "@playwright/test";
import { prisma } from "../src/lib/prisma";
import { createMagicLinkToken } from "../src/lib/auth";
import { regenerateRecoveryCodes } from "../src/lib/mfa";
import { createE2eUser } from "./helpers/data";
import { loginAsAdmin, loginWithMagicLink, addVirtualAuthenticator, logoutFromApp } from "./helpers/mfa";

test("een ongeldige TOTP-code wordt afgewezen bij het inloggen", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("button", { name: "Beheerder" }).click();
  await page.getByLabel("Gebruikersnaam").fill("webmin");
  await page.getByLabel("Wachtwoord").fill("e2e-test-wachtwoord-123");
  await page.getByRole("button", { name: "Inloggen", exact: true }).click();
  await expect(page).toHaveURL(/\/mfa\/totp/);

  await page.locator("#code").fill("000000");
  await page.locator('form button[type="submit"]').first().click();

  await expect(page.getByText("Ongeldige code.")).toBeVisible();
  await expect(page).toHaveURL(/\/mfa\/totp/);
});

test("een magic link alleen geeft geen toegang: de passkey-stap is verplicht", async ({ page }) => {
  const { user } = await createE2eUser("HOGERAAD", `Alleen link ${Date.now()}`, { mfaEnabled: true });
  const { rawToken } = await createMagicLinkToken(user.id);

  await page.goto(`/auth/magic/${rawToken}`);
  await page.getByRole("button", { name: "Inloggen" }).click();
  await expect(page).toHaveURL(/\/mfa\/passkey/);

  await page.goto("/app");
  await expect(page).toHaveURL(/\/login/);
});

test("met alleen de eerste factor kun je geen extra passkey inschrijven en de login niet afronden", async ({ page }) => {
  const { user } = await createE2eUser("HOGERAAD", `Bypass ${Date.now()}`, { mfaEnabled: true });
  await prisma.webAuthnCredential.create({ data: { userId: user.id, credentialId: `bypass-${Date.now()}`, publicKey: Buffer.from([1, 2, 3]) } });
  const { rawToken } = await createMagicLinkToken(user.id);

  await page.goto(`/auth/magic/${rawToken}`);
  await page.getByRole("button", { name: "Inloggen" }).click();
  await expect(page).toHaveURL(/\/mfa\/passkey/);

  // De wachtende sessie mag geen tweede factor "erbij" registreren...
  const options = await page.request.post("/api/webauthn/register/options");
  expect(options.status()).toBe(403);
  const verify = await page.request.post("/api/webauthn/register/verify", { data: { response: {} } });
  expect(verify.status()).toBe(403);

  // ...en blijft buiten de beveiligde pagina's.
  await page.goto("/app");
  await expect(page).toHaveURL(/\/login/);
});

test("passkeyregistratie en een latere passkeylogin werken met user verification", async ({ page }) => {
  const { user } = await createE2eUser("HOGERAAD", `Passkey ${Date.now()}`, { mfaEnabled: true });

  const { rawToken: firstToken } = await createMagicLinkToken(user.id);
  await loginWithMagicLink(page, `/auth/magic/${firstToken}`);
  await expect(page).toHaveURL(/\/app/);
  expect(await prisma.webAuthnCredential.count({ where: { userId: user.id } })).toBe(1);

  await logoutFromApp(page);

  // Tweede login: nu al een passkey geregistreerd, dus geen registratieknop
  // meer nodig — het verificatiepaneel start de ceremonie zelf.
  // De tussenstap /mfa/passkey is niet betrouwbaar waarneembaar: met de virtuele authenticator start het paneel de ceremonie automatisch en kan
  // de browser binnen milliseconden doorlopen naar /app. Daarom controleren we het resultaat: een volledige sessie ontstaat pas na een door de
  // server verwerkte passkey-assertion, en er is geen tweede passkey geregistreerd (geen registratiestap nodig).
  const before = await prisma.webAuthnCredential.findFirstOrThrow({ where: { userId: user.id } });
  const sessionsBefore = await prisma.session.count({ where: { userId: user.id, mfaAt: { not: null } } });
  const { rawToken: secondToken } = await createMagicLinkToken(user.id);
  await page.goto(`/auth/magic/${secondToken}`);
  await page.getByRole("button", { name: "Inloggen" }).click();
  await expect(page).toHaveURL(/\/app/);
  const after = await prisma.webAuthnCredential.findFirstOrThrow({ where: { userId: user.id } });
  expect(after.lastUsedAt).not.toBeNull();
  expect(after.lastUsedAt!.getTime()).toBeGreaterThan(before.lastUsedAt?.getTime() ?? 0);
  expect(await prisma.webAuthnCredential.count({ where: { userId: user.id } })).toBe(1);
  expect(await prisma.session.count({ where: { userId: user.id, mfaAt: { not: null } } })).toBeGreaterThan(sessionsBefore);
});

test("zonder user verification door de authenticator wordt de passkey geweigerd", async ({ page }) => {
  const { user } = await createE2eUser("HOGERAAD", `GeenUV ${Date.now()}`, { mfaEnabled: true });
  const { rawToken } = await createMagicLinkToken(user.id);

  await page.goto(`/auth/magic/${rawToken}`);
  await addVirtualAuthenticator(page, { isUserVerified: false });
  await page.getByRole("button", { name: "Inloggen" }).click();
  await expect(page).toHaveURL(/\/mfa\/passkey/);
  await page.getByRole("button", { name: "Passkey registreren" }).click();

  // userVerification=required: de browser/authenticator kan dit niet
  // garanderen, dus de ceremonie mislukt vóórdat de server iets ziet — de
  // registratieknop blijft staan (geen navigatie, geen opgeslagen passkey).
  await expect(page.getByRole("button", { name: "Passkey registreren" })).toBeVisible({ timeout: 10000 });
  await expect(page).toHaveURL(/\/mfa\/passkey/);
  expect(await prisma.webAuthnCredential.count({ where: { userId: user.id } })).toBe(0);
});

test("een herstelcode logt de admin eenmalig in; een tweede keer wordt geweigerd", async ({ page }) => {
  // Zelfstandige, robuuste opzet: een nieuwe set herstelcodes rechtstreeks
  // aanmaken (zoals confirmTotpEnrollmentAction dat server-side ook doet),
  // zodat deze test niet afhankelijk is van wélke eerdere test het
  // adminaccount heeft ingeschreven, en zonder een extra (rate-gelimiteerde)
  // wachtwoordlogin alleen om de codes te verversen.
  const admin = await prisma.user.findFirstOrThrow({ where: { role: "ADMIN" } });
  const [recoveryCode] = await regenerateRecoveryCodes(admin.id);

  await page.goto("/login");
  await page.getByRole("button", { name: "Beheerder" }).click();
  await page.getByLabel("Gebruikersnaam").fill("webmin");
  await page.getByLabel("Wachtwoord").fill("e2e-test-wachtwoord-123");
  await page.getByRole("button", { name: "Inloggen", exact: true }).click();
  await expect(page).toHaveURL(/\/mfa\/totp/);
  await page.getByRole("button", { name: "Ik heb geen toegang tot mijn authenticator" }).click();
  await page.getByLabel("Herstelcode").fill(recoveryCode);
  await page.getByRole("button", { name: "Inloggen met herstelcode" }).click();
  await expect(page).toHaveURL(/\/dashboard/);

  await page.getByRole("button", { name: "Uitloggen" }).click();
  await page.goto("/login");
  await page.getByRole("button", { name: "Beheerder" }).click();
  await page.getByLabel("Gebruikersnaam").fill("webmin");
  await page.getByLabel("Wachtwoord").fill("e2e-test-wachtwoord-123");
  await page.getByRole("button", { name: "Inloggen", exact: true }).click();
  await expect(page).toHaveURL(/\/mfa\/totp/);
  await page.getByRole("button", { name: "Ik heb geen toegang tot mijn authenticator" }).click();
  await page.getByLabel("Herstelcode").fill(recoveryCode);
  await page.getByRole("button", { name: "Inloggen met herstelcode" }).click();
  await expect(page.getByText("Ongeldige of al gebruikte herstelcode.")).toBeVisible();
});

test("een API-route geeft geen toegang zonder volledig afgeronde MFA", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("button", { name: "Beheerder" }).click();
  await page.getByLabel("Gebruikersnaam").fill("webmin");
  await page.getByLabel("Wachtwoord").fill("e2e-test-wachtwoord-123");
  await page.getByRole("button", { name: "Inloggen", exact: true }).click();
  await expect(page).toHaveURL(/\/mfa\/totp/);

  const origin = new URL(page.url()).origin;
  const res = await page.request.get("/api/mobile/v1/me", { headers: { "X-Ringtools-Web": "1", Origin: origin } });
  expect(res.status()).toBe(401);
  expect(JSON.stringify(await res.json())).not.toContain("webmin");
});

test("een admin kan de MFA van een gebruiker resetten; de gebruiker moet daarna opnieuw registreren", async ({ page }) => {
  const { user, ringId } = await createE2eUser("HOGERAAD", `Reset Mij ${Date.now()}`, { mfaEnabled: true });
  const { rawToken: enrollToken } = await createMagicLinkToken(user.id);
  await loginWithMagicLink(page, `/auth/magic/${enrollToken}`);
  await expect(page).toHaveURL(/\/app/);
  await logoutFromApp(page);

  await loginAsAdmin(page, "webmin", "e2e-test-wachtwoord-123");
  await page.goto(`/ringen/${ringId}`);
  const row = page.locator("details", { hasText: user.email });
  await row.locator("summary").first().click();

  await row.getByText("Verificatie resetten (noodprocedure)").click();
  await row.getByLabel(/Ik heb de identiteit/).check();
  await row.getByLabel(/Typ ter bevestiging/).fill(user.email);
  await row.getByRole("button", { name: "Verificatie resetten", exact: true }).click();
  await expect(row.getByText(/is gereset/)).toBeVisible();
  expect(await prisma.webAuthnCredential.count({ where: { userId: user.id } })).toBe(0);

  await page.getByRole("button", { name: "Uitloggen" }).click();

  const { rawToken: secondToken } = await createMagicLinkToken(user.id);
  await page.goto(`/auth/magic/${secondToken}`);
  await page.getByRole("button", { name: "Inloggen" }).click();
  await expect(page).toHaveURL(/\/mfa\/passkey/);
  await expect(page.getByRole("button", { name: "Passkey registreren" })).toBeVisible();
});

test("een ringbeheerder (geen webmin) ziet geen 'MFA resetten'-knop in gebruikersbeheer", async ({ page }) => {
  const { user: manager } = await createE2eUser("RINGSECRETARIS", `Manager ${Date.now()}`, { isRingManager: true });
  const { rawToken } = await createMagicLinkToken(manager.id);
  await loginWithMagicLink(page, `/auth/magic/${rawToken}`);
  await expect(page).toHaveURL(/\/app/);

  await page.goto("/app?to=%2Fbeheer%2Fgebruikers");
  await expect(page.getByRole("heading", { name: /Gebruikers/ }).first()).toBeVisible();
  await expect(page.getByText("Verificatie resetten")).toHaveCount(0);
});

test.describe("Mobiele interface", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("de passkey-inschrijving is op mobiel bruikbaar", async ({ page }) => {
    const { user } = await createE2eUser("HOGERAAD", `Mobiel MFA ${Date.now()}`, { mfaEnabled: true });
    const { rawToken } = await createMagicLinkToken(user.id);

    await page.goto(`/auth/magic/${rawToken}`);
    await addVirtualAuthenticator(page);
    await page.getByRole("button", { name: "Inloggen" }).click();
    await expect(page).toHaveURL(/\/mfa\/passkey/);
    await expect(page.getByRole("heading", { name: "Registreer een passkey" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Passkey registreren" })).toBeVisible();
  });
});

test("passkey-verificatie staat standaard uit: een magic link geeft meteen toegang", async ({ page }) => {
  const { user } = await createE2eUser("HOGERAAD", `Standaard uit ${Date.now()}`);
  expect(user.mfaEnabled).toBe(false);
  const { rawToken } = await createMagicLinkToken(user.id);

  await page.goto(`/auth/magic/${rawToken}`);
  await page.getByRole("button", { name: "Inloggen" }).click();
  await expect(page).toHaveURL(/\/app/);
  expect(await prisma.webAuthnCredential.count({ where: { userId: user.id } })).toBe(0);
});

test("een gebruiker kan passkey-verificatie zelf inschakelen; daarna is de passkeystap verplicht", async ({ page }) => {
  const { user } = await createE2eUser("HOGERAAD", `Optie ${Date.now()}`);
  const { rawToken } = await createMagicLinkToken(user.id);
  await loginWithMagicLink(page, `/auth/magic/${rawToken}`);
  await expect(page).toHaveURL(/\/app/);

  await page.goto("/profiel/beveiliging");
  await expect(page.getByRole("button", { name: "Verificatie inschakelen" })).toBeDisabled();
  await page.getByRole("button", { name: "Passkey toevoegen" }).click();
  await page.getByRole("button", { name: "Passkey registreren" }).click();
  await expect(page.getByRole("button", { name: "Verificatie inschakelen" })).toBeEnabled();
  await page.getByRole("button", { name: "Verificatie inschakelen" }).click();
  await expect.poll(async () => (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).mfaEnabled).toBe(true);

  await page.goto("/app");
  await logoutFromApp(page);
  // Tweede aanmelding in een pagina ZONDER virtuele authenticator: de passkeystap kan dan niet worden afgerond. Alleen zo is de
  // tussenstap betrouwbaar waarneembaar (met een authenticator start de pagina de ceremonie automatisch en kan de browser binnen
  // milliseconden doorlopen naar /app, waardoor een URL-controle op /mfa/passkey een race is).
  const { rawToken: second } = await createMagicLinkToken(user.id);
  const plain = await page.context().newPage();
  await plain.goto(`/auth/magic/${second}`);
  await plain.getByRole("button", { name: "Inloggen" }).click();
  await expect(plain).toHaveURL(/\/mfa\/passkey/);
  // Beveiligingsgrens: de sessie na alleen de magic link is een wachtsessie (geen mfaAt, geen bewezen factor) en geeft geen API-toegang.
  const pending = await prisma.session.findFirstOrThrow({ where: { userId: user.id }, orderBy: { createdAt: "desc" } });
  expect(pending.mfaAt).toBeNull();
  expect(pending.factorProvedAt).toBeNull();
  const denied = await plain.request.get("/api/mobile/v1/me", { headers: { "X-Ringtools-Web": "1" } });
  expect(denied.status()).toBeGreaterThanOrEqual(401);
  await plain.close();

  // Mét authenticator volgt een volledige sessie uitsluitend na een door de server geverifieerde passkey-assertion.
  const before = await prisma.webAuthnCredential.findFirstOrThrow({ where: { userId: user.id } });
  const { rawToken: third } = await createMagicLinkToken(user.id);
  await page.goto(`/auth/magic/${third}`);
  await page.getByRole("button", { name: "Inloggen" }).click();
  await expect(page).toHaveURL(/\/app/);
  const full = await prisma.session.findFirstOrThrow({ where: { userId: user.id, mfaAt: { not: null } }, orderBy: { createdAt: "desc" } });
  expect(full.id).not.toBe(pending.id); // een nieuwe, volledige sessie: de wachtsessie is nooit stilzwijgend "opgewaardeerd"
  const credential = await prisma.webAuthnCredential.findFirstOrThrow({ where: { userId: user.id } });
  expect(credential.lastUsedAt).not.toBeNull();
  expect(credential.lastUsedAt!.getTime()).toBeGreaterThan(before.lastUsedAt?.getTime() ?? 0); // de assertion is door de server verwerkt
});
