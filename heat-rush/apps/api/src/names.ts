import { createHmac } from 'node:crypto';
import { assertSecret } from '@heatrush/session';

/**
 * Spielnamen: Auf einem Shard treffen sich Spieler aus vielen Discord-Servern. Discords
 * Gestaltungsrichtlinien verlangen dafür, dass Benutzernamen und Avatare standardmäßig
 * anonymisiert sind. Andere Spieler sehen deshalb nie den Discord-Namen, sondern ein Pseudonym.
 */

const words = (list: string): string[] => list.split(' ');

/** Wortstämme. Die Endung richtet sich nach dem Tier: "Flinker Fuchs", "Flinke Eule". */
export const NAME_ADJECTIVES: readonly string[] = words(
  'Flink Schlau Mutig Wild Still Schnell Frech Stolz Kühn Wach Zäh Klug Stark Listig Munter ' +
    'Tapfer Sanft Rasant Lässig Eisern Golden Silbern Wendig Ruhig Froh Heiter Pfiffig Gewitzt ' +
    'Emsig Fleißig Lustig Kernig Rastlos Furchtlos Wachsam Geschickt Clever Findig Hurtig Zackig',
);

const animals = (ending: string, list: string): { ending: string; noun: string }[] =>
  words(list).map((noun) => ({ ending, noun }));

export const NAME_ANIMALS: ReadonlyArray<{ ending: string; noun: string }> = [
  ...animals(
    'er',
    'Fuchs Wolf Dachs Luchs Falke Adler Otter Biber Igel Marder Rabe Tiger Panther Puma Bär ' +
      'Hirsch Habicht Kranich Specht Gepard Pinguin Delfin Waschbär Uhu',
  ),
  ...animals('e', 'Eule Katze Möwe Elster Krähe Amsel Meise Robbe Echse Libelle Lerche Gazelle'),
  ...animals(
    'es',
    'Reh Wiesel Frettchen Faultier Murmeltier Eichhörnchen Chamäleon Krokodil Nashorn Zebra ' +
      'Lama Känguru',
  ),
];

/**
 * Liefert zu einer User-ID immer denselben Spielnamen, z. B. "FlinkerFuchs-482".
 *
 * Der Name entsteht aus einem HMAC mit dem Server-Geheimnis. Ohne das Geheimnis lässt er sich
 * weder zur User-ID zurückrechnen noch für eine bekannte User-ID vorhersagen. Er ist nicht
 * eindeutig: Zwei Spieler können denselben Namen bekommen. Die Identität bleibt die uid.
 */
export function gameNameFor(uid: string, secret: string): string {
  assertSecret(secret);
  const digest = createHmac('sha256', secret).update(`heatrush-name-v1.${uid}`).digest();
  const adjective = NAME_ADJECTIVES[digest.readUInt32BE(0) % NAME_ADJECTIVES.length];
  const animal = NAME_ANIMALS[digest.readUInt32BE(4) % NAME_ANIMALS.length];
  if (adjective === undefined || animal === undefined) throw new Error('Namenslisten sind leer');
  const number = String(digest.readUInt32BE(8) % 1000).padStart(3, '0');
  return `${adjective}${animal.ending}${animal.noun}-${number}`;
}
