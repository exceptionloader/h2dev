-- HEAT RUSH Ledger, Port Solano (docs/design/M5.md 5.2). Keine neue Tabelle, keine neue
-- Buchungsart: nur die Wertebereiche wachsen.
--
-- Delikt-Arten 7 (Taschendiebstahl) und 8 (Autodiebstahl). Die Nummern sind CrimeKind aus
-- @heatrush/protocol; validateOp prüft dieselbe Grenze (CRIME_KIND_MAX).
ALTER TABLE crime_events DROP CONSTRAINT crime_events_kind_check;
ALTER TABLE crime_events ADD CONSTRAINT crime_events_kind_check CHECK (kind BETWEEN 1 AND 8);

-- Item-Kategorie vehicle ist die 6 (nach 1 bis 5 aus M4, VEHICLE_CATEGORY im Shard). Sie braucht
-- keinen Eintrag hier: items.category erlaubt 0 bis 255, und fence_prices legt die Zeile einer
-- Kategorie beim ersten Bedarf pro Periode an. So bekommt vehicle einen eigenen Hehler-Faktor.
COMMENT ON COLUMN items.category IS
  'Item-Kategorie: 1 bis 5 seit M4, 6 = vehicle seit M5 (item_type 0x100 + Modell)';

-- Laden: zwei Fahrzeuge, je Konto höchstens eines pro Modell (SHOP_OFFERS in rules.ts).
ALTER TABLE inventory DROP CONSTRAINT inventory_sku_check;
ALTER TABLE inventory ADD CONSTRAINT inventory_sku_check
  CHECK (sku IN ('tool.prybar', 'tool.prybar.charge', 'vehicle.compact', 'vehicle.sedan'));
ALTER TABLE inventory ADD CONSTRAINT inventory_vehicle_max
  CHECK (sku NOT LIKE 'vehicle.%' OR qty <= 1);
