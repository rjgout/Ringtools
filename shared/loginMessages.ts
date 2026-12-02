/**
 * Teksten voor het inloggen en zelf registreren. Server én clients gebruiken dezelfde tekst, zodat het antwoord op een aanvraag nooit verraadt of een
 * e-mailadres al een account heeft (geen account-enumeratie): dezelfde melding voor een bestaand adres, een nieuw adres en een adres dat niets ontvangt.
 */
export const LOGIN_REQUEST_MESSAGE =
  "Als je met dit e-mailadres kunt inloggen of een account kunt aanmaken, ontvang je binnen enkele minuten een e-mail met een inlogcode. Controleer ook je spammap. Ontvang je niets, probeer het dan over een paar minuten opnieuw.";

/** Uitleg boven het e-mailveld wanneer zelfregistratie (declaratiemodule) aan staat. */
export const LOGIN_INTRO_WITH_REGISTRATION =
  "Heb je al een account? Vul je e-mailadres in om in te loggen. Ben je nieuw als kerklid? Vul dan ook je e-mailadres in: je ontvangt een eenmalige code en maakt zo zelf een account aan.";

/** Uitleg boven het e-mailveld zonder zelfregistratie. */
export const LOGIN_INTRO_DEFAULT = "Vul je e-mailadres in om in te loggen met een eenmalige code.";
