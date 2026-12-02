import { sendInvitationLoginCode } from "./invitationLogin";
import { sendRegistrationCode } from "./registration";
import { env } from "./env";
import { LOGIN_REQUEST_MESSAGE } from "@shared/loginMessages";
import type { User } from "@prisma/client";
import { createMagicLinkToken, findUserByLoginEmail } from "./auth";
import { rateLimit } from "./rateLimit";
import { sendMail, magicLinkEmail, loginCodeEmail } from "./mailer";

export type LoginMailResult = { ok: boolean; message: string };

/**
 * Stuurt de inlogmail (link + 8-cijferige code) naar een bekend adres. Gedeeld door de
 * webapp en de native app. Geeft bewust hetzelfde antwoord voor onbekende, inactieve en
 * beheerdersadressen (voorkomt account enumeration); de beheerder logt nooit via e-mail in.
 */
export async function sendLoginMail(email: string, redirectTo: string | null, options: { codeOnly?: boolean } = {}): Promise<LoginMailResult> {
  const generic: LoginMailResult = {
    ok: true,
    message: LOGIN_REQUEST_MESSAGE,
  };

  const { allowed } = rateLimit(`magic:${email}`, 5, 15 * 60 * 1000);
  if (!allowed) {
    return { ok: false, message: "Te veel aanvragen voor dit e-mailadres. Probeer het later opnieuw." };
  }

  const user = await findUserByLoginEmail(email);
  if (!user) {
    if (!(await sendInvitationLoginCode(email))) await sendRegistrationCode(email);
    return generic;
  }
  if (!user.active || user.accountKind !== "NORMAL" || user.role === "ADMIN") {
    return generic;
  }

  // Een mislukte verzending krijgt bewust hetzelfde antwoord als een gelukte of een onbekend adres: een afwijkende melding zou verraden dat het
  // adres een account heeft. De reden (zonder adres of code) staat in de serverlog; de gebruiker kan het later opnieuw proberen.
  if (!(await deliverLoginMail(user, redirectTo, options))) console.warn("[auth] Geen inlogmail verstuurd voor een bestaand account: verzending mislukt of geblokkeerd.");
  return generic;
}

/**
 * Maakt een inlogcode + link en verstuurt die uitsluitend naar het geregistreerde adres van het account. Geeft `false` bij
 * een mislukte verzending. Logt nooit de code, de link of de mailinhoud: alleen het type fout.
 */
export async function deliverLoginMail(user: Pick<User, "id" | "name" | "email">, redirectTo: string | null, options: { codeOnly?: boolean } = {}): Promise<boolean> {
  try {
    const { rawToken, code } = await createMagicLinkToken(user.id, { withCode: true });
    const link = redirectTo
      ? `${env.appBaseUrl}/auth/magic/${rawToken}?redirect=${encodeURIComponent(redirectTo)}`
      : `${env.appBaseUrl}/auth/magic/${rawToken}`;
    const { subject, text } = options.codeOnly ? loginCodeEmail(user.name, code!) : magicLinkEmail(user.name, link, code);
    await sendMail({ to: user.email.trim(), subject, text });
    return true;
  } catch (err) {
    const kind = err instanceof Error ? `${err.name}${(err as { code?: string }).code ? ` ${(err as { code?: string }).code}` : ""}` : "onbekend";
    console.error(`[auth] Versturen inloglink mislukt (${kind}).`);
    return false;
  }
}
