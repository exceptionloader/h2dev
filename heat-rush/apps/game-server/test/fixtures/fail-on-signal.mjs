/**
 * Wird im Test vor main.ts geladen (node --import). Auf das Signal SIGUSR2 hin wirft dieses
 * Modul eine Ausnahme, die niemand fängt: So lässt sich von außen nachstellen, was ein
 * unentdeckter Fehler irgendwo im Server auslösen würde.
 */
process.on('SIGUSR2', () => {
  throw new Error('Testfehler aus fail-on-signal');
});
