-- Ledger von HEAT RUSH (Entwurf M4, Abschnitt 5.3). Prompt 8.6: doppelte Buchführung, Idempotenz,
-- eindeutige Item-IDs, Absturz-Regel. Die Datenbank ist die letzte Verteidigungslinie gegen einen
-- fehlerhaften oder kompromittierten Shard: Grenzen und Übergänge stehen deshalb hier als
-- Constraint oder Trigger und nicht nur im TypeScript.

-- Spieler-Konten. city_round: Die Figur ist in dieser Runde in der Stadt (8.5: kein Verkauf dann).
CREATE TABLE accounts (
  id bigserial PRIMARY KEY,
  discord_uid text NOT NULL UNIQUE CHECK (length(discord_uid) BETWEEN 1 AND 64),
  session_epoch integer NOT NULL DEFAULT 0 CHECK (session_epoch >= 0),
  city_round uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE rounds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shard_id text NOT NULL CHECK (length(shard_id) BETWEEN 1 AND 64),
  build text NOT NULL CHECK (length(build) <= 64),
  state text NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'closed', 'aborted')),
  started_at timestamptz NOT NULL,
  heartbeat_at timestamptz NOT NULL,
  closed_at timestamptz NULL,
  CHECK ((state = 'running') = (closed_at IS NULL))
);
-- Höchstens eine laufende Runde pro Shard: Ein Neustart muss die alte erst abbrechen (5.5).
CREATE UNIQUE INDEX rounds_one_running ON rounds (shard_id) WHERE state = 'running';
CREATE INDEX rounds_running_heartbeat ON rounds (heartbeat_at) WHERE state = 'running';

ALTER TABLE accounts ADD CONSTRAINT accounts_city_round_fk FOREIGN KEY (city_round) REFERENCES rounds (id);
CREATE INDEX accounts_city_round ON accounts (city_round) WHERE city_round IS NOT NULL;

-- Teilnehmerliste: Die Seite gilt für die ganze Runde (Kapitel 4). salary_minutes hält das schon
-- bezahlte Gehalt fest, damit leave und closeRound zusammen höchstens 40 Minuten zahlen.
CREATE TABLE round_players (
  round_id uuid NOT NULL REFERENCES rounds (id),
  account_id bigint NOT NULL REFERENCES accounts (id),
  side text NOT NULL CHECK (side IN ('crew', 'police')),
  entered_at timestamptz NOT NULL,
  salary_minutes integer NOT NULL DEFAULT 0 CHECK (salary_minutes BETWEEN 0 AND 40),
  PRIMARY KEY (round_id, account_id)
);
CREATE INDEX round_players_account ON round_players (account_id);

CREATE TABLE ledger_accounts (
  id bigserial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('player', 'mint', 'sink')),
  owner bigint NULL REFERENCES accounts (id),
  name text NOT NULL UNIQUE,
  CHECK ((kind = 'player') = (owner IS NOT NULL))
);
CREATE UNIQUE INDEX ledger_accounts_owner ON ledger_accounts (owner) WHERE owner IS NOT NULL;

-- Systemkonten zuerst: Sie bekommen die kleinsten IDs. Alle Buchungen sperren Salden in
-- aufsteigender Reihenfolge, so gibt es keine Verklemmung zwischen Spieler- und Systemkonten.
INSERT INTO ledger_accounts (kind, name) VALUES
  ('mint', 'mint:fence'),
  ('mint', 'mint:bounty'),
  ('mint', 'mint:salary'),
  ('mint', 'mint:rep'),
  ('mint', 'mint:compensation'),
  ('sink', 'sink:shop');

-- Eine Zeile pro Buchung. idem_key erzeugt nur der Server (Shard: <roundId>:<opSeq>, API: pro Konto).
-- Auch Ablehnungen stehen hier mit ihrem Ergebnis: Eine Wiederholung liefert dasselbe (5.4).
CREATE TABLE ledger_tx (
  id bigserial PRIMARY KEY,
  idem_key text NOT NULL UNIQUE CHECK (length(idem_key) BETWEEN 1 AND 160),
  payload_hash bytea NOT NULL,
  kind text NOT NULL,
  round_id uuid NULL,
  actor bigint NULL,
  subject bigint NULL,
  rewarded boolean NOT NULL DEFAULT false,
  result jsonb NULL,
  created_at timestamptz NOT NULL
);
-- Paar-Grenze (Kapitel 6, 8.10a): belohnte Buchungen desselben Paars in 24 Stunden.
CREATE INDEX ledger_tx_pair ON ledger_tx (actor, subject, created_at);
CREATE INDEX ledger_tx_kind_created ON ledger_tx (kind, created_at);

CREATE TABLE ledger_entries (
  id bigserial PRIMARY KEY,
  tx_id bigint NOT NULL REFERENCES ledger_tx (id),
  account_id bigint NOT NULL REFERENCES ledger_accounts (id),
  asset text NOT NULL CHECK (asset IN ('cash', 'rep', 'rank')),
  amount bigint NOT NULL CHECK (amount <> 0)
);
CREATE INDEX ledger_entries_tx ON ledger_entries (tx_id);
CREATE INDEX ledger_entries_account ON ledger_entries (account_id, asset);

-- nonneg: Spielerkonten dürfen nie ins Minus (Prägekonten schon, sie sind die Gegenbuchung).
CREATE TABLE balances (
  account_id bigint NOT NULL REFERENCES ledger_accounts (id),
  asset text NOT NULL CHECK (asset IN ('cash', 'rep', 'rank')),
  amount bigint NOT NULL,
  nonneg boolean NOT NULL,
  PRIMARY KEY (account_id, asset),
  CHECK (NOT nonneg OR amount >= 0)
);

-- Delikt-Einträge: Ohne Eintrag gibt es keine Beute (8.6). factor_pct sind die sinkenden Erträge (8.5).
CREATE TABLE crime_events (
  id bigserial PRIMARY KEY,
  round_id uuid NOT NULL REFERENCES rounds (id),
  account_id bigint NOT NULL REFERENCES accounts (id),
  target_key text NOT NULL CHECK (length(target_key) BETWEEN 1 AND 64),
  kind smallint NOT NULL CHECK (kind BETWEEN 1 AND 6),
  tick integer NOT NULL CHECK (tick >= 0),
  factor_pct smallint NOT NULL CHECK (factor_pct BETWEEN 0 AND 100),
  reported boolean NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX crime_events_repeat ON crime_events (account_id, target_key, created_at);

CREATE TABLE items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_type integer NOT NULL CHECK (item_type BETWEEN 1 AND 65535),
  category smallint NOT NULL CHECK (category BETWEEN 0 AND 255),
  base_value integer NOT NULL CHECK (base_value BETWEEN 0 AND 50000),
  state text NOT NULL CHECK (state IN ('in_play', 'locker', 'sold', 'seized', 'void')),
  holder bigint NULL REFERENCES accounts (id),
  round_id uuid NULL REFERENCES rounds (id),
  crime_event_id bigint NOT NULL REFERENCES crime_events (id),
  created_at timestamptz NOT NULL,
  CHECK ((state = 'locker') = (holder IS NOT NULL)),
  CHECK ((state = 'in_play') = (round_id IS NOT NULL))
);
CREATE INDEX items_in_play ON items (round_id) WHERE state = 'in_play';
CREATE INDEX items_locker ON items (holder) WHERE state = 'locker';
CREATE INDEX items_crime ON items (crime_event_id);

-- Quelle und Ziel jeder Item-Bewegung (8.6). from_state ist NULL bei der Entstehung.
CREATE TABLE item_moves (
  id bigserial PRIMARY KEY,
  tx_id bigint NOT NULL REFERENCES ledger_tx (id),
  item_id uuid NOT NULL REFERENCES items (id),
  from_state text NULL,
  to_state text NOT NULL,
  from_holder bigint NULL,
  to_holder bigint NULL
);
CREATE INDEX item_moves_item ON item_moves (item_id, id);
CREATE INDEX item_moves_tx ON item_moves (tx_id);

-- Werkzeug im Server-Inventar. Obergrenzen je sku (Laden, Entwurf 5.1).
CREATE TABLE inventory (
  account_id bigint NOT NULL REFERENCES accounts (id),
  sku text NOT NULL CHECK (sku IN ('tool.prybar', 'tool.prybar.charge')),
  qty integer NOT NULL CHECK (qty >= 0),
  PRIMARY KEY (account_id, sku),
  CHECK (sku <> 'tool.prybar' OR qty <= 1),
  CHECK (sku <> 'tool.prybar.charge' OR qty <= 10)
);

CREATE TABLE fence_prices (
  period bigint NOT NULL,
  category smallint NOT NULL,
  factor_bp integer NOT NULL CHECK (factor_bp BETWEEN 8000 AND 12000),
  PRIMARY KEY (period, category)
);

-- Verknüpfte Konten (füllt M6). M4 liest nur: Prämien zwischen ihnen sind 0.
CREATE TABLE party_links (
  account_a bigint NOT NULL REFERENCES accounts (id),
  account_b bigint NOT NULL REFERENCES accounts (id),
  last_seen timestamptz NOT NULL,
  PRIMARY KEY (account_a, account_b),
  CHECK (account_a < account_b)
);

-- Nur INSERT auf Einträgen und Item-Bewegungen: Ein Fehler wird mit einer Gegenbuchung korrigiert,
-- nie durch Ändern der Geschichte.
CREATE FUNCTION hr_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Tabelle % ist nur zum Anfügen', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION hr_append_only();
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();
CREATE TRIGGER item_moves_append_only BEFORE UPDATE OR DELETE ON item_moves
  FOR EACH ROW EXECUTE FUNCTION hr_append_only();
CREATE TRIGGER item_moves_no_truncate BEFORE TRUNCATE ON item_moves
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();

-- Salden folgen nur aus Einträgen. SECURITY DEFINER: Die Rollen haben selbst kein Schreibrecht auf
-- balances, ein Shard kann sich also kein Guthaben eintragen.
CREATE FUNCTION hr_apply_entry() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path FROM CURRENT AS $$
DECLARE
  player boolean;
BEGIN
  -- Erst ändern, dann anlegen: INSERT ... ON CONFLICT prüft die CHECK-Bedingung schon an der neuen
  -- Zeile und würde jede Abbuchung von einem bestehenden Spielerkonto ablehnen.
  UPDATE balances SET amount = amount + NEW.amount
    WHERE account_id = NEW.account_id AND asset = NEW.asset;
  IF NOT FOUND THEN
    SELECT kind = 'player' INTO player FROM ledger_accounts WHERE id = NEW.account_id;
    BEGIN
      INSERT INTO balances (account_id, asset, amount, nonneg)
        VALUES (NEW.account_id, NEW.asset, NEW.amount, player);
    EXCEPTION WHEN unique_violation THEN
      UPDATE balances SET amount = amount + NEW.amount
        WHERE account_id = NEW.account_id AND asset = NEW.asset;
    END;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_entries_balance AFTER INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION hr_apply_entry();

-- Doppelte Buchführung: Pro Buchung und Posten ist die Summe beim Commit 0.
CREATE FUNCTION hr_check_tx_sum() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  total numeric;
BEGIN
  SELECT sum(amount) INTO total FROM ledger_entries WHERE tx_id = NEW.tx_id AND asset = NEW.asset;
  IF total <> 0 THEN
    RAISE EXCEPTION 'Buchung % ist für % nicht ausgeglichen (%)', NEW.tx_id, NEW.asset, total
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_entries_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION hr_check_tx_sum();

-- Das Ergebnis einer Buchung steht genau einmal fest. Eine Wiederholung liefert es unverändert.
CREATE FUNCTION hr_tx_result_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.result IS NOT NULL OR NEW.idem_key <> OLD.idem_key OR NEW.payload_hash <> OLD.payload_hash
     OR NEW.kind <> OLD.kind OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'Buchung % ist abgeschlossen', OLD.id USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_tx_result_once BEFORE UPDATE ON ledger_tx
  FOR EACH ROW EXECUTE FUNCTION hr_tx_result_once();
CREATE TRIGGER ledger_tx_no_delete BEFORE DELETE ON ledger_tx
  FOR EACH ROW EXECUTE FUNCTION hr_append_only();

-- Item-Übergänge (5.3): nur in_play → locker, seized, void und locker → sold. Ein Item entsteht nur
-- im Umlauf und verschwindet nie. Die Stammdaten (Art, Wert, Delikt) sind unveränderlich.
CREATE FUNCTION hr_item_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'in_play' THEN
      RAISE EXCEPTION 'Item % entsteht nicht im Umlauf', NEW.id USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Items werden nie gelöscht' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id <> OLD.id OR NEW.item_type <> OLD.item_type OR NEW.category <> OLD.category
     OR NEW.base_value <> OLD.base_value OR NEW.crime_event_id <> OLD.crime_event_id
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'Stammdaten von Item % sind unveränderlich', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NOT ((OLD.state = 'in_play' AND NEW.state IN ('locker', 'seized', 'void'))
       OR (OLD.state = 'locker' AND NEW.state = 'sold')) THEN
    RAISE EXCEPTION 'Übergang % → % für Item % ist verboten', OLD.state, NEW.state, OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER items_transition BEFORE INSERT OR UPDATE OR DELETE ON items
  FOR EACH ROW EXECUTE FUNCTION hr_item_transition();
CREATE TRIGGER items_no_truncate BEFORE TRUNCATE ON items
  FOR EACH STATEMENT EXECUTE FUNCTION hr_append_only();

-- Rollen (5.3). NOLOGIN: Die Anmelde-Benutzer im Betrieb sind Mitglieder dieser Rollen. Die
-- Zeitgrenzen setzt der Verbindungs-Pool (createLedgerPool), weil Einstellungen einer Gruppenrolle
-- nicht für ihre Mitglieder gelten. Mehrere Test-Datenbanken legen die Rollen gleichzeitig an.
DO $$
BEGIN
  CREATE ROLE hr_shard NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;
DO $$
BEGIN
  CREATE ROLE hr_api NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;

GRANT USAGE ON SCHEMA public TO hr_shard, hr_api;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO hr_shard, hr_api;

-- Shard: bucht Runden, Delikte, Beute. Kein UPDATE oder DELETE auf Einträgen und Bewegungen, kein
-- Schreiben auf Salden, keine Preise.
GRANT SELECT, INSERT, UPDATE ON accounts, rounds, round_players TO hr_shard;
GRANT SELECT, INSERT ON ledger_accounts, ledger_entries, item_moves, crime_events TO hr_shard;
-- SELECT ... FOR UPDATE verlangt ein Update-Recht auf mindestens einer Spalte. Nur das Merkmal
-- `reported` darf sich ändern (Alarm nach dem Öffnen), nie Faktor oder Konto.
GRANT UPDATE (reported) ON crime_events TO hr_shard;
GRANT SELECT, INSERT ON ledger_tx TO hr_shard;
GRANT UPDATE (result, rewarded) ON ledger_tx TO hr_shard;
GRANT SELECT, INSERT, UPDATE ON items TO hr_shard;
GRANT SELECT, UPDATE ON inventory TO hr_shard;
GRANT SELECT ON balances, party_links TO hr_shard;

-- API: Konten, Verkauf, Laden, Abbruch veralteter Runden. Sie legt nie Items an.
GRANT SELECT, INSERT, UPDATE ON accounts TO hr_api;
GRANT SELECT, UPDATE ON rounds TO hr_api;
GRANT SELECT ON round_players, crime_events, balances, party_links TO hr_api;
GRANT SELECT, INSERT ON ledger_accounts, ledger_entries, item_moves TO hr_api;
GRANT SELECT, INSERT ON ledger_tx TO hr_api;
GRANT UPDATE (result, rewarded) ON ledger_tx TO hr_api;
GRANT SELECT, UPDATE ON items TO hr_api;
GRANT SELECT, INSERT, UPDATE ON inventory, fence_prices TO hr_api;
