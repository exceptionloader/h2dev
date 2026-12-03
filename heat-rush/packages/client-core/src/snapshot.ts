import {
  EntityField,
  ProtocolError,
  SelfField,
  VehicleField,
  applyEntityRecord,
  applyVehicleRecord,
  emptySelfState,
  fullSelfMask,
  isTeamSlot,
  mergeSelf,
  type EntityState,
  type ObjectRecord,
  type SelfState,
  type SnapshotMessage,
  type TeamMarker,
  type VehicleRecordState,
} from '@heatrush/protocol';

/** Eine Entität, deren Stand ein Snapshot geändert hat. */
export interface EntityUpdate {
  /** Handle oder Team-Platz. */
  handle: number;
  /** Stand nach dem Snapshot, in Leitungs-Einheiten. Wird danach nicht mehr verändert. */
  state: EntityState;
  /**
   * true: voller Datensatz. Die Entität ist neu, wieder übertragen oder wurde versetzt. Die
   * Darstellung zeigt sie sofort an dieser Stelle und gleitet nicht vom alten Ort herüber.
   */
  full: boolean;
}

/** Seit M5: ein Fahrzeug, dessen Stand ein Snapshot geändert hat (wie EntityUpdate). */
export interface VehicleUpdate {
  handle: number;
  state: VehicleRecordState;
  /** Neu, wieder übertragen oder versetzt: sofort an dieser Stelle zeigen. */
  full: boolean;
}

/** Was ein Snapshot am Stand geändert hat. */
export interface SnapshotChanges {
  /**
   * Vom Server entfernte Handles und Team-Plätze, seit M4 auch Taschen und Hubschrauber, seit
   * M5 auch Fahrzeuge.
   */
  removed: readonly number[];
  updated: readonly EntityUpdate[];
  /** Seit M5: Fahrzeuge mit neuem Stand. */
  vehicles: readonly VehicleUpdate[];
  /** Türen und Container mit neuem Zustand. */
  objects: readonly ObjectRecord[];
}

/**
 * Der Stand, den ein Client aus den Delta-Snapshots des Servers aufbaut (docs/design/M3.md
 * 2.3): eigener Zustand, fremde Entitäten nach Handle, Türen und Container, Team-Marker.
 *
 * Jeder Snapshot ändert nur, was er nennt. Alles andere bleibt, wie es war: Eine Figur, zu der
 * kein Datensatz kommt, steht still oder war in diesem Tick nicht an der Reihe. Ein voller
 * Datensatz ersetzt den Stand einer Entität, "Removed" entfernt sie ohne Nachbild. Die Klasse
 * kennt weder Zeit noch Darstellung.
 */
export class SnapshotState {
  /** Tick des letzten angewendeten Snapshots, 0 vor dem ersten. */
  tick = 0;
  /** Stand jeder übertragenen Entität nach Handle oder Team-Platz. */
  readonly entities = new Map<number, EntityState>();
  /** Zuletzt gemeldeter Zustand der Welt-Objekte nach Objekt-ID (seit M4 auch Taschen). */
  readonly objects = new Map<number, ObjectRecord>();
  /** Teammitglieder ohne Sichtkontakt nach Team-Platz. */
  readonly team = new Map<number, TeamMarker>();
  /** Seit M5: Stand jedes übertragenen Fahrzeugs nach Handle (nie zugleich unter entities). */
  readonly vehicles = new Map<number, VehicleRecordState>();
  private selfState: SelfState | null = null;
  // Restzeit des Status, wie der Server sie zuletzt gesendet hat, und der Tick dazu.
  private statusTicks = 0;
  private statusTick = 0;

  /** Eigener Zustand nach dem letzten Snapshot, null vor dem ersten. */
  get self(): SelfState | null {
    return this.selfState;
  }

  /**
   * Wendet einen Snapshot an und liefert, was sich geändert hat. Wirft ProtocolError, wenn der
   * Snapshot nicht zum gehaltenen Stand passt (ein Delta für eine unbekannte Entität, ein
   * erster Snapshot ohne alle eigenen Felder). Der Stand ist dann nicht mehr zu retten: Es gibt
   * keine Nachricht, die ihn neu anfordert, der Client muss sich neu verbinden.
   */
  apply(snapshot: SnapshotMessage): SnapshotChanges {
    // Seit M5 hängt "ganz" vom Sitz ab: Insassen haben kein State, nur der Fahrer hat Drive.
    if (this.selfState === null && snapshot.selfMask !== fullSelfMask(snapshot.self)) {
      throw new ProtocolError('Der erste Snapshot muss den ganzen eigenen Zustand tragen');
    }
    // Erst prüfen, dann ändern: Ein abgelehnter Snapshot lässt den Stand, wie er war.
    for (const record of snapshot.entities) {
      if ((record.mask & EntityField.Full) !== 0) continue;
      if (!this.entities.has(record.handle) || snapshot.removed.includes(record.handle)) {
        throw new ProtocolError('Delta für eine unbekannte Entität');
      }
    }
    for (const record of snapshot.vehicles) {
      if ((record.mask & VehicleField.Full) !== 0) continue;
      if (!this.vehicles.has(record.handle) || snapshot.removed.includes(record.handle)) {
        throw new ProtocolError('Delta für ein unbekanntes Fahrzeug');
      }
    }

    for (const handle of snapshot.removed) {
      this.entities.delete(handle);
      this.vehicles.delete(handle);
      // Seit M4 stehen hier auch Taschen und der Hubschrauber (isRemovableId). Ihre IDs
      // überschneiden sich nicht mit Handles: Eine sichergestellte Tasche darf weder gezeichnet
      // noch anvisiert werden. Kommt sie im selben Snapshot neu, setzt "objects" sie unten wieder.
      this.objects.delete(handle);
      // Ein Teammitglied, das die Welt verlassen hat, verschwindet auch als Marker.
      if (isTeamSlot(handle)) this.team.delete(handle);
    }
    const updated: EntityUpdate[] = [];
    for (const record of snapshot.entities) {
      const state = applyEntityRecord(this.entities.get(record.handle), record);
      this.entities.set(record.handle, state);
      // Ein Teammitglied mit Sichtkontakt braucht keinen Marker mehr.
      if (isTeamSlot(record.handle)) this.team.delete(record.handle);
      updated.push({
        handle: record.handle,
        state,
        full: (record.mask & EntityField.Full) !== 0,
      });
    }
    const vehicles: VehicleUpdate[] = [];
    for (const record of snapshot.vehicles) {
      const state = applyVehicleRecord(this.vehicles.get(record.handle), record);
      this.vehicles.set(record.handle, state);
      // Ein Handle steht nie zugleich unter entities und vehicles (docs/design/M5.md 2.3).
      this.entities.delete(record.handle);
      vehicles.push({
        handle: record.handle,
        state,
        full: (record.mask & VehicleField.Full) !== 0,
      });
    }
    for (const record of snapshot.objects) this.objects.set(record.id, record);
    for (const marker of snapshot.team) this.team.set(marker.slot, marker);

    // Der eigene Zustand kommt ebenfalls als Delta: Nur die Felder der Maske sind neu.
    const self = mergeSelf(this.selfState ?? emptySelfState(), snapshot.selfMask, snapshot.self);
    if ((snapshot.selfMask & SelfField.Status) !== 0) {
      this.statusTicks = self.statusTicks;
      this.statusTick = snapshot.tick;
    } else {
      // Die Restzeit des Status zählt der Client selbst herunter. Der Server sendet sie nur
      // bei einem Wechsel oder wenn sie von dieser Rechnung abweicht.
      self.statusTicks = Math.max(0, this.statusTicks - (snapshot.tick - this.statusTick));
    }
    this.selfState = self;
    this.tick = snapshot.tick;
    return { removed: snapshot.removed, updated, vehicles, objects: snapshot.objects };
  }

  /** Vergisst alles (neue Verbindung: Der Server beginnt wieder mit vollen Datensätzen). */
  clear(): void {
    this.tick = 0;
    this.entities.clear();
    this.objects.clear();
    this.team.clear();
    this.vehicles.clear();
    this.selfState = null;
    this.statusTicks = 0;
    this.statusTick = 0;
  }
}
